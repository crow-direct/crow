import { liveJudges, liveRegistry, liveRegistry2, LIVE_REGISTRY_2_URI, LIVE_REGISTRY_URI, markedFake, markerFake, missingLiveEnv, OPENAI_COMPATIBLE_BASE_URL_ENV, placeholderRegistry, type JudgeCallError, type JudgeUsage, type KeptRegistry, type PanelReserve, type TestAdjudicatorOptions } from '@holdback/adjudicator';
import { err, ok, problem } from '@holdback/core';
import { secondsToUtcMidnight, wholeNumberVar } from './limits.js';
import type { WorldStorage } from './storage.js';

export type JudgeProvider = NonNullable<TestAdjudicatorOptions['provider']>;
type Registry = NonNullable<TestAdjudicatorOptions['registry']>;

export const ABSTAIN_DETAIL = "today's live judge budget is spent: no model ran, so this seat abstains";

export const UNCONFIGURED_DETAIL = 'the live judge models are not all configured: no model ran, so this seat abstains';

export const unconfiguredReason = (missing: readonly string[]): string =>
  `judges_unconfigured: this demo's live judge models are not all configured (missing: ${missing.join(', ')}), so Crow's adjudicators accept no deal that can need a judge panel and never judge with a scripted stand-in; offer checks-only terms whose checks are all required, which are accepted now`;

export const nextUtcDay = (ms: number): string => {
  const d = new Date(ms);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString();
};

export const DEFAULT_LIVE_CALLS_PER_DAY = 100;
const PLACEHOLDER_REGISTRY_URI = 'file:///config/judges.yaml';

const LIVE_REGISTRIES = {
  'config/judges-live.yaml': { load: liveRegistry, uri: LIVE_REGISTRY_URI },
  'config/judges-live-2.yaml': { load: liveRegistry2, uri: LIVE_REGISTRY_2_URI },
} as const;
export const LIVE_DEFAULT_REGISTRY: keyof typeof LIVE_REGISTRIES = 'config/judges-live-2.yaml';
const liveDefault = () => LIVE_REGISTRIES[LIVE_DEFAULT_REGISTRY];
const liveNeed = () => [...new Set(liveDefault().load().active.map((e) => e.provider))].sort();
const liveKept = (provider: JudgeProvider): KeptRegistry[] =>
  Object.entries(LIVE_REGISTRIES)
    .filter(([file]) => file !== LIVE_DEFAULT_REGISTRY)
    .map(([, r]) => ({ registry: r.load(), uri: r.uri, provider }));

export interface ModelDay {
  calls: number;
  input: number;
  output: number;
  errors?: Record<string, number>;
  served?: Record<string, number>;
  mismatches?: number;
}

const SERVED_KEYS = 4;

interface Day {
  day: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  byModel?: Record<string, ModelDay>;
}

const copyDay = (d: Day): Day => ({ ...d, byModel: Object.fromEntries(Object.entries(d.byModel ?? {}).map(([k, v]) => [k, { ...v, ...(v.errors ? { errors: { ...v.errors } } : {}), ...(v.served ? { served: { ...v.served } } : {}) }])) });

export class JudgeBudget {
  private today: Day | undefined;
  private dirty = false;
  private loading: { day: string; row: Promise<Day> } | undefined;

  constructor(
    private readonly storage: WorldStorage,
    readonly perDay: number,
    private readonly now: () => number,
    private readonly prefix: 'lj' | 'lv' = 'lj',
  ) {}

  private async load(): Promise<Day> {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    if (this.today?.day === day) return this.today;
    if (this.loading?.day !== day) {
      const row = this.open(day);
      const loading = { day, row };
      this.loading = loading;
      const clear = () => void (this.loading === loading && (this.loading = undefined));
      row.then(clear, clear);
    }
    return this.loading!.row;
  }

  private async open(day: string): Promise<Day> {
    await this.flush();
    const row = (await this.storage.get<Day>(`${this.prefix}:${day}`)) ?? { day, calls: 0, inputTokens: 0, outputTokens: 0 };
    this.today = row;
    return row;
  }

  async used(): Promise<Day> {
    return copyDay(await this.load());
  }

  async on(day: string): Promise<Day> {
    if (this.today?.day === day) return copyDay(this.today);
    return (await this.storage.get<Day>(`${this.prefix}:${day}`)) ?? { day, calls: 0, inputTokens: 0, outputTokens: 0 };
  }

  async remaining(): Promise<number> {
    return Math.max(0, this.perDay - (await this.load()).calls);
  }

  async take(): Promise<boolean> {
    const d = await this.load();
    if (d.calls >= this.perDay) return false;
    d.calls++;
    this.dirty = true;
    return true;
  }

  async charge(): Promise<void> {
    (await this.load()).calls++;
    this.dirty = true;
  }

  usage(u: JudgeUsage): void {
    if (!this.today) return;
    this.today.inputTokens += u.inputTokens;
    this.today.outputTokens += u.outputTokens;
    const byModel = (this.today.byModel ??= {});
    const m = (byModel[u.model] ??= { calls: 0, input: 0, output: 0 });
    m.calls += 1;
    m.input += u.inputTokens;
    m.output += u.outputTokens;
    if (u.served !== undefined) {
      const served = (m.served ??= {});
      const k = Object.hasOwn(served, u.served) || Object.keys(served).length < SERVED_KEYS ? u.served : 'other';
      served[k] = (Object.hasOwn(served, k) ? served[k]! : 0) + 1;
    }
    if (u.mismatch) {
      m.mismatches = (m.mismatches ?? 0) + 1;
      console.warn(JSON.stringify({ alert: 'judge-model-mismatch', provider: u.provider, pinned: u.model, served: u.served, effect: 'the seat counts as an error and its answer is not read', runbook: 'docs/operations.md, Telemetry' }));
    }
    this.dirty = true;
  }

  error(e: JudgeCallError): void {
    console.warn(`judge call failed: ${e.provider} ${e.model} ${e.code}`);
    if (!this.today) return;
    const byModel = (this.today.byModel ??= {});
    const m = (byModel[e.model] ??= { calls: 0, input: 0, output: 0 });
    const errors = (m.errors ??= {});
    errors[e.code] = (errors[e.code] ?? 0) + 1;
    this.dirty = true;
  }

  async flush(): Promise<void> {
    if (!this.dirty || !this.today) return;
    this.dirty = false;
    await this.storage.put({ [`${this.prefix}:${this.today.day}`]: { ...this.today } });
  }
}

export interface PanelConfig {
  live: boolean;
  closed: boolean;
  registry: Registry;
  registryUri: string;
  kept: KeptRegistry[];
  missing: string[];
  provider: JudgeProvider;
  budget: JudgeBudget;
  allowLive: boolean;
  panel<T>(size: number, run: () => Promise<T>): Promise<T>;
  canRunLive(size: number): Promise<boolean>;
  resumesAt(): string;
}

export interface PanelOptions {
  env: Readonly<Record<string, string | undefined>>;
  storage: WorldStorage;
  now: () => number;
  judgeProvider?: JudgeProvider;
  liveCallsPerDay?: number;
  failClosed?: boolean;
  fetch?: typeof fetch;
}

export function panelConfig(o: PanelOptions): PanelConfig {
  const perDay = o.liveCallsPerDay ?? wholeNumberVar(o.env, 'LIVE_JUDGE_CALLS_PER_DAY', DEFAULT_LIVE_CALLS_PER_DAY);
  const budget = new JudgeBudget(o.storage, perDay, o.now);
  const scripted = markedFake(markerFake());
  const live = o.judgeProvider ? { ok: true as const, value: o.judgeProvider } : liveJudges(o.env, { onUsage: (u) => budget.usage(u), onError: (e) => budget.error(e), need: liveNeed(), ...(o.fetch ? { fetch: o.fetch } : {}) });
  if (!live.ok && o.failClosed) {
    const unset = missingLiveEnv(o.env, liveNeed());
    const missing = unset.length ? unset : [OPENAI_COMPATIBLE_BASE_URL_ENV];
    console.warn(`judges fail closed: the live judge variables are incomplete (missing: ${missing.join(', ')}); Crow's adjudicators decline new judged deals and any judgment under way abstains`);
    const closed: JudgeProvider = { complete: async () => ({ kind: 'error', transport: false, detail: UNCONFIGURED_DETAIL }) };
    return { live: false, closed: true, registry: liveDefault().load(), registryUri: liveDefault().uri, kept: [], missing, provider: closed, budget, allowLive: false, panel: (_size, run) => run(), canRunLive: async () => false, resumesAt: () => nextUtcDay(o.now()) };
  }
  if (!live.ok) {
    return { live: false, closed: false, registry: placeholderRegistry(), registryUri: PLACEHOLDER_REGISTRY_URI, kept: [], missing: missingLiveEnv(o.env, liveNeed()), provider: scripted, budget, allowLive: false, panel: (_size, run) => run(), canRunLive: async () => true, resumesAt: () => nextUtcDay(o.now()) };
  }
  const abstain: JudgeProvider = { complete: async () => ({ kind: 'error', transport: false, detail: ABSTAIN_DETAIL }) };
  const canRunLive = async (size: number) => (await budget.remaining()) >= 2 * size;
  let mode: 'live' | 'abstain' | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  const cfg: PanelConfig = {
    live: true,
    closed: false,
    registry: liveDefault().load(),
    registryUri: liveDefault().uri,
    kept: [],
    missing: [],
    budget,
    allowLive: false,
    provider: {
      complete: async (r) => {
        if (mode !== 'live') return abstain.complete(r);
        await budget.charge();
        return live.value.complete(r);
      },
    },
    panel: (size, run) => {
      const turn = queue.then(async () => {
        mode = cfg.allowLive && (await canRunLive(size)) ? 'live' : 'abstain';
        try {
          return await run();
        } finally {
          mode = undefined;
        }
      });
      queue = turn.catch(() => undefined);
      return turn;
    },
    canRunLive,
    resumesAt: () => nextUtcDay(o.now()),
  };
  cfg.kept = liveKept(cfg.provider);
  return cfg;
}

export const DEFAULT_LIVE_VERDICT_CALLS_PER_DAY = 30;

export interface VerdictPanel {
  judges: 'live' | 'scripted' | 'unavailable';
  budget: JudgeBudget;
  reserve: PanelReserve;
}

export function verdictPanel(o: PanelOptions & { verdictCallsPerDay?: number }, main: Pick<PanelConfig, 'live' | 'closed' | 'provider'>): VerdictPanel {
  const perDay = o.verdictCallsPerDay ?? wholeNumberVar(o.env, 'LIVE_VERDICT_CALLS_PER_DAY', DEFAULT_LIVE_VERDICT_CALLS_PER_DAY);
  const budget = new JudgeBudget(o.storage, perDay, o.now, 'lv');
  if (main.closed) return { judges: 'unavailable', budget, reserve: async () => err(problem('adjudicator_unavailable', 'the live judge models are not all configured, so this service judges no work that needs a panel. No attempt was used')) };
  if (!main.live) return { judges: 'scripted', budget, reserve: async () => ok({ provider: main.provider, done: async () => undefined }) };
  const live = o.judgeProvider ? { ok: true as const, value: o.judgeProvider } : liveJudges(o.env, { onUsage: (u) => budget.usage(u), onError: (e) => budget.error(e), need: liveNeed(), ...(o.fetch ? { fetch: o.fetch } : {}) });
  if (!live.ok) throw new Error('the live judges for signed verdicts are not configured');
  let held = 0;
  return {
    judges: 'live',
    budget,
    reserve: async (seats) => {
      const need = 2 * seats;
      if ((await budget.remaining()) - held < need) {
        return err({ ...problem('rate_limited', `signed verdicts have their own limit of ${perDay} live judge calls a day (UTC), and a panel of ${seats} may need ${need}. Today's do not cover it. No attempt was used: send the same work again after 00:00 UTC`), retryAfterSec: secondsToUtcMidnight(o.now()) });
      }
      held += need;
      let left = need;
      return ok({
        provider: {
          complete: async (r) => {
            if (left <= 0) return { kind: 'error', transport: false, detail: ABSTAIN_DETAIL };
            left--;
            await budget.charge();
            held--;
            await budget.flush();
            return live.value.complete(r);
          },
        },
        done: async () => {
          held -= left;
          left = 0;
          await budget.flush();
        },
      });
    },
  };
}
