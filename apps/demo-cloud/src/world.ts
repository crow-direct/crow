import { beaconClockOf, beaconRoundFor, canonicalKeccak, commitmentId, isPruned, pruneTerms, type AnyCommitmentTerms, type PrunedCommitmentTerms, DRAND_QUICKNET_CHAIN_HASH, hidesBodies, holdbackDomain, problem, registrationBodyHash, TEST_CHAINS, trimTrailingSlashes, wholeSecond, type AdjudicatorPolicy, type AdjudicatorRegistration, type AdjudicatorRole, type Address, type Commitment, type DealKey, type DealSecret, type EscrowState, type HoldbackDomain, type Hex32, type Judgment, type Mandate, type OperatorFeeSchedule, type Problem, type RegisteredAdjudicator, type SettlementEvent, type Sha256, type Timestamp, type TokenAmount } from '@holdback/core';
import { sha256 } from '@holdback/core/crypto';
import { filesChecks } from '@holdback/judgment';
import { StoreError, type CiphertextStore } from '@holdback/core/store';
import { declinesOf, defaultPolicy, drandQuicknet, filesNamedOf, LOST_KEY, takesFilesOf, testAdjudicator, VerdictDesk, verdictSeedSecret, type KeptJudgment, type RandomnessSource, type RunReport, type KeptPolicies, type TestAdjudicator } from '@holdback/adjudicator';
import {
  fetchHandler,
  nameToken,
  Operator,
  POOL_TERMS,
  register,
  ReportLimiter,
  Retirement,
  FileUses,
  signRegistration,
  testAccount,
  TUSD,
  noBond,
  type DemoFacts,
  type FaucetOutcome,
  type FinalState,
  type FeedbackOptions,
  type FeedbackStore,
  type NoticeSubject,
  type Registry,
  type RegistrationStore,
  type StoredRegistration,
  type TestAccount,
  DealTags,
  parseTag,
  PROBLEM_BASE,
  PROBLEMS,
  SCHEMA_VERSION,
} from '@holdback/operator';
import { decodePublicKey } from '@holdback/core/crypto';
import { ChainSync, CLOCK_RETREAT_MS, ContractRefused, EvmSettlement, OperatorTimeouts, rebindToken, NotMined, RelayRefused, type Book, type Cursor, type LiveChain, type RecoverReport, type SyncReport, type TimeoutBudget, type TimeoutReport } from '@holdback/settlement/live';
import type { TimeoutKind } from '@holdback/settlement';
import { mandateFor, ReplayRefused, SIM_CHAIN_ID, SIM_RULEBOOK, simClub, SimChain, TOKEN, wideScope, type Genesis, type JournalEntry } from '@holdback/settlement/sim';
import { LIVE_DEFAULT_REGISTRY, panelConfig, unconfiguredReason, verdictPanel, type JudgeProvider, type PanelConfig } from './judges.js';
import { fetchStarts, HOST_OPEN_FILE_DEALS, openFileDeals, tooManyFileDeals, type HostFiles } from './files.js';
import { StorageInbox } from './inbox-store.js';
import { storageVerdicts } from './verdict-store.js';
import { StorageLanes } from './lanes.js';
import { JudgedDealsPerPair, DailyCaps, dailyCapQuota, DEFAULT_JUDGED_DEALS_PER_PAIR, secondsToUtcMidnight, DEFAULT_DAILY_CAPS, DEFAULT_RATE, DEFAULT_TAGGED, FLOOD_CEILING, wholeNumberVar } from './limits.js';
import type { WorldStorage } from './storage.js';
import { dealFacts, Telemetry, type DayFacts, type HeldRejectEvent, type TelemetryOptions } from './telemetry.js';

export interface PublicWorldOptions {
  storage: WorldStorage;
  env: Readonly<Record<string, string | undefined>>;
  deployedAt?: string | null;
  minWindowSec?: number;
  simProfile?: 'full' | 'phase_one';
  faucetAmount?: bigint;
  faucetMaxAmount?: bigint;
  faucetWindowSec?: number;
  faucetPerClient?: number;
  rateLimit?: { writes: number; reads: number; windowMs: number };
  fundedDealsPerClientPerDay?: number;
  ciphertextBytesPerClientPerDay?: number;
  judgedDealsPerPairPerDay?: number;
  fundedDealsPerDay?: number;
  liveCallsPerDay?: number;
  verdictCallsPerDay?: number;
  requireLiveJudges?: boolean;
  kept?: KeptPolicies;
  judgeProvider?: JudgeProvider;
  telemetryLog?: TelemetryOptions['log'];
  feedbackStore?: FeedbackStore;
  live?: LiveSettlement;
  files?: HostFiles;
  now?: () => number;
  onError?: (e: Error) => void;
}

export type LiveNetwork = 'sepolia' | 'base-sepolia';

export interface LiveSettlement {
  chain: LiveChain;
  explorer?: string;
  beacon?: 'drand-quicknet' | 'sim';
  drand?: RandomnessSource;
}

interface Meta {
  secret: string;
  start: Timestamp;
  minWindowSec: number;
  settlement?: 'sim' | LiveNetwork;
  rules?: string;
  profile?: 'full' | 'phase_one';
}

export interface Via {
  node: 0 | 1;
  origin: string;
  client: string;
}

export const DEMO_CLUB_ID = 'demo-club';
const ADJUDICATORS: ReadonlyArray<{ role: AdjudicatorRole; label: string; name: string }> = [
  { role: 'primary', label: 'demo-adjudicator-a', name: 'Demo Adjudicator A' },
  { role: 'fallback', label: 'demo-adjudicator-b', name: 'Demo Adjudicator B' },
  { role: 'appeal', label: 'demo-adjudicator-c', name: 'Demo Adjudicator C' },
];
export function needsPanel(c: { acceptance?: { rubric?: { criteria?: readonly unknown[] }; deterministicChecks?: readonly { required?: boolean }[] } }): boolean {
  const a = c.acceptance;
  if (!a?.rubric?.criteria) return true;
  return a.rubric.criteria.length > 0 || (a.deterministicChecks ?? []).some((k) => k.required === false);
}

export const requiresLiveJudges = (o: Pick<PublicWorldOptions, 'live' | 'requireLiveJudges'>): boolean => o.requireLiveJudges ?? o.live !== undefined;

export async function judgedDealGate(panel: Pick<PanelConfig, 'live' | 'closed' | 'missing' | 'resumesAt' | 'budget' | 'registry'>, c: Parameters<typeof needsPanel>[0], panelSize: number | undefined, reserved = 0): Promise<Problem | null> {
  if (panel.closed && needsPanel(c)) return problem('adjudicator_unavailable', unconfiguredReason(panel.missing));
  if (!panel.live || !needsPanel(c)) return null;
  const need = 2 * (panelSize ?? panel.registry.active.length);
  const offer = 'offer checks-only terms whose checks are all required, which are accepted now';
  if (panel.budget.perDay < need) return problem('adjudicator_unavailable', `judge_budget_spent: this demo's live judge budget (${panel.budget.perDay} calls a day) cannot hold a panel of ${need / 2} seats on any day, so Crow's adjudicators accept no deal that can need one; ${offer}`);
  if ((await panel.budget.remaining()) - reserved >= need) return null;
  return problem('adjudicator_unavailable', `judge_budget_spent: this demo's live judge budget for today (${panel.budget.perDay} calls, UTC day) cannot hold another panel beside the judged deals already funded, so Crow's adjudicators accept no new deal that can need one; retry after ${panel.resumesAt()}, or ${offer}`);
}

type JudgedTerms = { id: string; buyer: string; seller: string; adjudication: { adjudicator: string } } & Parameters<typeof needsPanel>[0];

export function judgedDealLimits(o: { perPair: JudgedDealsPerPair; live: () => boolean; ours: () => ReadonlySet<string>; now: () => number }) {
  const counts = (c: Parameters<typeof needsPanel>[0]) => o.live() && needsPanel(c);
  const over = (when: 'accept' | 'panel') => {
    const n = o.perPair.perDay;
    const limit = `Crow's adjudicators take at most ${n} deal${n === 1 ? '' : 's'} a UTC day that can need a judge panel (a rubric, or an optional check) between one seller and one buyer, and this pair has reached it`;
    const at = new Date(o.now() + secondsToUtcMidnight(o.now()) * 1000).toISOString();
    return problem('adjudicator_unavailable', when === 'accept'
      ? `judged_deals_per_pair: ${limit}. Nothing is held: the offer stays unaccepted and expires by its terms. Retry after ${at}, offer a deal decided by required checks alone, or name another adjudicator`
      : `judged_deals_per_pair: ${limit}, so this panel is not convened and nothing is decided; the turn is tried again on each pass until its deadline, and if no panel runs by then the deal ends by its terms (its default outcome); retry after ${at}`);
  };
  return {
    acceptLimit: {
      check: async (c: JudgedTerms) => (counts(c) && !(await o.perPair.check(c, c.id)) ? over('accept') : null),
      take: async (c: JudgedTerms) => (counts(c) && !(await o.perPair.take(c, c.id)) ? over('accept') : null),
      giveBack: async (c: JudgedTerms) => (counts(c) ? o.perPair.giveBack(c, c.id) : undefined),
    },
    turnLimit: async (task: { role: string; commitment: JudgedTerms }): Promise<Problem | null> => {
      if (task.role === 'primary' || !counts(task.commitment)) return null;
      if (o.ours().has(lc(task.commitment.adjudication.adjudicator))) return null;
      return (await o.perPair.take(task.commitment, task.commitment.id)) ? null : over('panel');
    },
  };
}

export async function appealPanelGate(panel: Pick<PanelConfig, 'live' | 'closed' | 'missing' | 'canRunLive'>, task: { role: string; commitment: Parameters<typeof needsPanel>[0] }, size: number): Promise<Problem | null> {
  if (panel.closed && task.role === 'appeal' && needsPanel(task.commitment)) return problem('adjudicator_unavailable', `judges_unconfigured: the live judge models are not all configured (missing: ${panel.missing.join(', ')}), so this appeal panel of ${size} seats is not convened and nothing is decided; the turn is tried again on each pass until its deadline, and if no panel runs by then the default outcome applies`);
  if (!panel.live || task.role !== 'appeal' || !needsPanel(task.commitment) || (await panel.canRunLive(size))) return null;
  return problem('adjudicator_unavailable', `judge_budget_spent: this demo's live judge budget for today cannot hold this appeal panel of ${size} seats, so it is not convened and nothing is decided; the turn is tried again on each pass until its deadline, and if no panel runs by then the default outcome applies`);
}

const nameOf = (a: { name: string }, panel: Pick<PanelConfig, 'live' | 'closed'>) => `${a.name} (test; real checks, ${panel.live ? 'live panel within a daily budget' : panel.closed ? 'judge models not configured: no judged deals' : 'scripted panel'})`;
export const DEMO_FAUCET_MAX_GRANT = 1_000_000n * TUSD;
export const DEMO_MAX_CIPHERTEXT_BYTES = 1_048_576;
const ACTIVE_FOR_MS = 15 * 60_000;
const PASS_MS = 1000;
const CHAIN_PASS_MS = 2000;
const SLOWEST_PASS_MS = 60_000;
const CURSOR_EVERY_MS = 3_600_000;
const CLOCK_READ_MS = 5_000;
const CATCH_UP_SPEED = 20;
const CLOCK_REQUEST_WAIT_MS = 1_000;
const IDLE_READS_PER_PASS = 10;
const RESEND_AFTER_MS = 5_000;
const REFUSALS_IN_A_ROW = 2;
const DOUBT_HASTE_MS = 120_000;
const REDELIVER_EVERY_MS = 60_000;
const FAILING_FOR_MS = 5 * 60_000;
const FINAL_LATE_MS = 3_600_000;
const FINAL_CHECK_MS = 60_000;
const IDLE_SYNC_MS = 15 * 60_000;
const RETIRE_PER_PASS = 25;
const TIMEOUTS_PER_DAY = 200;
const OFFER_EXPIRIES_PER_DAY = 50;
const SCRIPTED_PANEL = 'scripted judge panel: no model runs in this demo, every panel verdict is a fake judge marked "[fake judge, no model ran]"; use template checks-only for real acceptance';
const CLOSED_PANEL = (missing: readonly string[]) =>
  `judge panel unavailable: this demo's live judge models are not all configured (missing: ${missing.join(', ')}), so Crow's adjudicators decline deals that can need a panel (reason judges_unconfigured:) and never judge with a scripted stand-in; use template checks-only with required checks`;
const livePanel = (perDay: number) =>
  `live judge panel: pinned models from two families (Anthropic, DeepSeek; ${LIVE_DEFAULT_REGISTRY}), at most ${perDay} live judge calls a day across this demo; past that, Crow's adjudicators decline new deals that can need a panel until the next UTC day (demo.judges.judgedDeals), and one already open escalates and, unless a panel can run before its deadline, ends in the default outcome`;

const lc = (s: string) => s.toLowerCase();
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const jkey = (i: number) => `j:${String(i).padStart(12, '0')}`;
export const staleJournal = (e: ReplayRefused): string =>
  `this sim world's journal was written under rules this build no longer runs (party appeals and bonds left SimChain, crow-spec ADR-0072): journal entry ${e.index} (${e.kind}) was refused (${e.problem.type}: ${e.problem.detail}). Open the world with the build that wrote it, or start a new sim world name (worldName).`;
interface Network {
  name: LiveNetwork;
  lanes: { floor: bigint; topUp: bigint };
  text: { title: string; short: string; pace: string };
}

const SEPOLIA: Network = {
  name: 'sepolia',
  lanes: { floor: 30_000_000_000_000_000n, topUp: 100_000_000_000_000_000n },
  text: { title: 'Ethereum Sepolia', short: 'Sepolia', pace: 'Each money step waits for a Sepolia block (about 12 s), so a test deal takes about a minute. A write answers once its transaction is in a block, before the block is final (about 15 minutes).' },
};
const BASE_SEPOLIA: Network = {
  name: 'base-sepolia',
  lanes: { floor: 1_000_000_000_000_000n, topUp: 4_000_000_000_000_000n },
  text: { title: 'Base Sepolia', short: 'Base Sepolia', pace: "Base makes a block every 200 ms, so each money step takes about a second. A write answers once its transaction is in a block. That is the word of Base's one sequencer until the block is final on Ethereum (about 20 minutes)." },
};
const onChainClock = (budget: TimeoutBudgetRows, skewMs: () => number): TimeoutBudget => ({
  take: async (kind) => {
    const r = await budget.take(kind);
    return r === true ? r : { ...r, opensAt: r.opensAt + skewMs() };
  },
  give: (kind) => budget.give(kind),
});
export const networkOf = (chainId: number): Network => (chainId === 84532 ? BASE_SEPOLIA : SEPOLIA);
const explorerOf = (chainId: number): string => (TEST_CHAINS[chainId] ?? TEST_CHAINS[11155111]!).explorer;
export const DEAL_TAG_LABELS: readonly string[] = ['gameplay'];
const FAUCET_PER_CLIENT = 50;
const FAUCET_MINTS_PER_DAY = 600;
const REGISTRATION_TTL_MS = 365 * 86_400_000;
const REGISTRATION_RENEW_MS = 30 * 86_400_000;

async function withoutDeletedTerms(storage: WorldStorage, books: Array<readonly [Hex32, Book]>): Promise<Array<readonly [Hex32, Book]>> {
  const deleted = new Set([...(await storage.list({ prefix: 'dl:' })).keys()].map((k) => k.slice(3)));
  const out = books.map(([id, b]): readonly [Hex32, Book] => {
    const terms = b.state.terms as AnyCommitmentTerms | PrunedCommitmentTerms;
    return deleted.has(id) && !isPruned(terms) ? [id, { ...b, state: { ...b.state, terms: pruneTerms(terms as AnyCommitmentTerms).pruned } as unknown as EscrowState }] : [id, b];
  });
  const pruned = out.filter(([, b], i) => b !== books[i]![1]);
  for (let i = 0; i < pruned.length; i += 100) await storage.put(Object.fromEntries(pruned.slice(i, i + 100).map(([id, b]) => [`b:${id}`, b])));
  const secrets = [...(await storage.list({ prefix: 'dk:' })).keys(), ...(await storage.list({ prefix: 'jd:' })).keys()].filter((k) => deleted.has(k.split('|')[1] ?? ''));
  for (let i = 0; i < secrets.length; i += 100) await storage.delete(secrets.slice(i, i + 100));
  return out;
}

const RE_POST_GRACE_MS = 30 * 60_000;

export function damagedBooks(books: ReadonlyArray<readonly [Hex32, Book]>): Map<Hex32, string> {
  const out = new Map<Hex32, string>();
  for (const [id, b] of books) {
    try {
      const s = b?.state as EscrowState | undefined;
      if (!s || typeof s.kind !== 'string') out.set(id, 'it holds no deal state');
      else if (lc(commitmentId(s.terms as AnyCommitmentTerms | PrunedCommitmentTerms)) !== lc(id)) out.set(id, "its terms do not hash to the deal's ID");
    } catch (e) {
      out.set(id, `its terms cannot be read (${(e as Error)?.name ?? 'error'})`);
    }
  }
  return out;
}

const NO_EVENT = `0x${'00'.repeat(32)}`;

export function aheadOfLog(books: ReadonlyArray<readonly [Hex32, Book]>, log: readonly SettlementEvent[]): { putBack: SettlementEvent[]; from: Hex32[]; ahead: Map<Hex32, string> } {
  const lost = (b: Book, all: readonly SettlementEvent[]): SettlementEvent[] => {
    const out = new Map<number, SettlementEvent>();
    for (const r of Object.values(b.replays ?? {})) for (const e of r?.result?.events ?? []) if (all[e.seq]?.hash !== e.hash) out.set(e.seq, e);
    return [...out.values()].sort((x, y) => x.seq - y.seq);
  };
  const next = new Map<number, SettlementEvent>();
  const from = new Set<Hex32>();
  let exact = true;
  for (const [id, b] of books) {
    for (const e of lost(b, log)) {
      if ((next.get(e.seq) ?? e).hash !== e.hash) exact = false;
      next.set(e.seq, e);
      from.add(id);
    }
  }
  const tail = [...next.values()].sort((x, y) => x.seq - y.seq);
  exact &&= tail.every((e, i) => e.seq === log.length + i && e.prevHash === (i ? tail[i - 1]!.hash : (log.at(-1)?.hash ?? NO_EVENT)));
  const putBack = exact ? tail : [];
  const all = putBack.length ? [...log, ...putBack] : log;
  const offered = new Set(all.flatMap((e) => (e.type === 'commitment.offered' && e.commitmentId ? [lc(e.commitmentId)] : [])));
  const ahead = new Map<Hex32, string>();
  for (const [id, b] of books) {
    const why = [
      ...(offered.has(lc(id)) ? [] : ['its commitment.offered event']),
      ...lost(b, all).map((e) => `event ${e.seq} (${e.type}) of a stored answer, a number ${e.seq < all.length ? 'the log gave to another event' : "past the log's end"}`),
      ...(typeof b.lastEventSeq !== 'number' || b.lastEventSeq < all.length ? [] : [`its last event, number ${b.lastEventSeq}`]),
    ];
    if (why.length) ahead.set(id, why.join('; '));
  }
  return { putBack, from: putBack.length ? [...from] : [], ahead };
}

async function dealOfRequest(request: Request): Promise<Hex32 | undefined> {
  const path = new URL(request.url).pathname;
  const named = /^\/v1\/commitments\/(0x[0-9a-fA-F]{64})(?:\/|$)/.exec(path)?.[1];
  if (named) return named.toLowerCase() as Hex32;
  if (request.method !== 'POST' || path !== '/v1/commitments') return undefined;
  try {
    const body = (await request.clone().json()) as { id?: unknown } | null;
    return typeof body?.id === 'string' && /^0x[0-9a-fA-F]{64}$/.test(body.id) ? (body.id.toLowerCase() as Hex32) : undefined;
  } catch {
    return undefined;
  }
}

function setAsideResponse(id: string, why: string): Response {
  const detail = `This node set aside its stored record of deal ${id}: ${why}. It acts on nothing for this deal and sends none of its timeouts until its operator puts the record back from an earlier copy (docs/world-recovery.md). Every other deal goes on. The money of a funded deal is in the settlement contract, which still enforces every deadline, and either party can call the contract directly.`;
  const headers = ownHeaders();
  return new Response(JSON.stringify({ type: 'internal', title: 'This deal is set aside', status: 503, detail, instance: `urn:holdback:request:${headers['request-id']}`, retryAfterSec: 300 }), { status: 503, headers: { 'content-type': 'application/problem+json', 'retry-after': '300', ...headers } });
}
const ownHeaders = (): Record<string, string> => ({ 'request-id': crypto.randomUUID(), 'holdback-schema-version': SCHEMA_VERSION });

export function repostWaitOpen(final: string | undefined, reopenedAt: number | null, now: number): boolean {
  return !!final && final !== 'Refunded' && reopenedAt !== null && now < reopenedAt + RE_POST_GRACE_MS;
}

class PagedLog<T> {
  static readonly PAGE = 64;
  private constructor(
    private readonly storage: WorldStorage,
    private readonly prefix: string,
    private readonly entries: T[],
  ) {}

  static async load<T>(storage: WorldStorage, prefix: string): Promise<PagedLog<T>> {
    const pages = await storage.list<T[]>({ prefix });
    return new PagedLog(storage, prefix, [...pages.values()].flat());
  }

  all(): readonly T[] {
    return this.entries;
  }

  async rewrite(indexes: readonly number[]): Promise<void> {
    const pages = [...new Set(indexes.map((i) => Math.floor(i / PagedLog.PAGE)))];
    const out: Record<string, unknown> = {};
    for (const p of pages) out[`${this.prefix}${String(p).padStart(8, '0')}`] = this.entries.slice(p * PagedLog.PAGE, (p + 1) * PagedLog.PAGE);
    for (let i = 0, keys = Object.keys(out); i < keys.length; i += 100) await this.storage.put(Object.fromEntries(keys.slice(i, i + 100).map((k) => [k, out[k]])));
  }

  pages(items: readonly T[]): Record<string, T[]> {
    const first = Math.floor(this.entries.length / PagedLog.PAGE);
    const tail = items.length ? [...this.entries.slice(first * PagedLog.PAGE), ...items] : [];
    const out: Record<string, T[]> = {};
    for (let i = 0; i < tail.length; i += PagedLog.PAGE) out[`${this.prefix}${String(first + i / PagedLog.PAGE).padStart(8, '0')}`] = tail.slice(i, i + PagedLog.PAGE);
    return out;
  }

  add(items: readonly T[]): void {
    this.entries.push(...items);
  }
}

class StorageCiphertextStore implements CiphertextStore {
  constructor(private readonly storage: WorldStorage) {}
  async put(bytes: Uint8Array): Promise<Sha256> {
    if (bytes.length === 0) throw new StoreError('empty');
    if (bytes.length > DEMO_MAX_CIPHERTEXT_BYTES) throw new StoreError('too_large');
    const id = sha256(bytes);
    await this.storage.put({ [`ct:${id}`]: Uint8Array.from(bytes) });
    return id;
  }
  async get(id: Sha256): Promise<Uint8Array> {
    if (!/^sha256:[0-9a-f]{64}$/.test(id)) throw new StoreError('invalid_id');
    const bytes = await this.storage.get<Uint8Array>(`ct:${id}`);
    if (!bytes) throw new StoreError('not_found');
    if (sha256(bytes) !== id) throw new StoreError('hash_mismatch');
    return Uint8Array.from(bytes);
  }
}

class StorageRegistrations implements RegistrationStore {
  private constructor(
    private readonly storage: WorldStorage,
    private readonly rows: Map<string, StoredRegistration>,
    private readonly replaced: Map<string, AdjudicatorPolicy>,
    private next: number,
    private readonly counted: (prefix: 'ar' | 'ph', rows: number) => void,
  ) {}

  static async load(storage: WorldStorage, counted: (prefix: 'ar' | 'ph', rows: number) => void): Promise<StorageRegistrations> {
    const rows = new Map([...(await storage.list<StoredRegistration>({ prefix: 'ar:' }))].map(([k, r]) => [k.slice(3), r] as const));
    const replaced = new Map([...(await storage.list<AdjudicatorPolicy>({ prefix: 'ph:' }))].map(([k, p]) => [k.slice(3), p] as const));
    const next = [...rows.values()].reduce((n, r) => Math.max(n, (r.seq ?? -1) + 1), 0);
    return new StorageRegistrations(storage, rows, replaced, next, counted);
  }

  count(): number {
    return this.rows.size;
  }

  policiesKept(): number {
    return this.replaced.size;
  }

  async get(address: Address): Promise<StoredRegistration | undefined> {
    const r = this.rows.get(lc(address));
    return r && structuredClone(r);
  }

  async put(r: StoredRegistration): Promise<void> {
    const key = lc(r.record.address);
    const was = this.rows.get(key);
    const seq = was?.seq ?? this.next;
    const row: StoredRegistration = { ...structuredClone(r), seq };
    const keep = was && was.record.policyHash !== r.record.policyHash && !this.replaced.has(was.record.policyHash) ? was.record : undefined;
    await this.storage.put({ ...(keep ? { [`ph:${keep.policyHash}`]: keep.policy } : {}), [`ar:${key}`]: row });
    if (keep) {
      this.replaced.set(keep.policyHash, structuredClone(keep.policy));
      this.counted('ph', this.replaced.size);
    }
    if (!was) this.next = seq + 1;
    this.rows.set(key, row);
    this.counted('ar', this.rows.size);
  }

  async list(): Promise<StoredRegistration[]> {
    return [...this.rows.values()].map((r) => structuredClone(r));
  }

  async policy(hash: Hex32): Promise<AdjudicatorPolicy | undefined> {
    const p = this.replaced.get(hash) ?? [...this.rows.values()].find((r) => r.record.policyHash === hash)?.record.policy;
    return p && structuredClone(p);
  }
}

export class TimeoutBudgetRows implements TimeoutBudget {
  private today: { day: string; sent: number; offers: number } | null = null;

  constructor(
    private readonly storage: WorldStorage,
    private readonly now: () => number,
    private readonly limits: { perDay: number; offersPerDay: number } = { perDay: TIMEOUTS_PER_DAY, offersPerDay: OFFER_EXPIRIES_PER_DAY },
  ) {}

  async take(kind: TimeoutKind): Promise<true | { opensAt: number; offersOnly: boolean }> {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    if (this.today?.day !== day) {
      const row = await this.storage.get<{ sent: number; offers: number }>(`ot:${day}`);
      this.today = { day, sent: row?.sent ?? 0, offers: row?.offers ?? 0 };
    }
    const opensAt = Date.parse(`${day}T00:00:00Z`) + 86_400_000;
    if (this.today.sent >= this.limits.perDay) return { opensAt, offersOnly: false };
    const offer = kind === 'expire_offer';
    if (offer && this.today.offers >= this.limits.offersPerDay) return { opensAt, offersOnly: true };
    const next = { sent: this.today.sent + 1, offers: this.today.offers + (offer ? 1 : 0) };
    await this.storage.put({ [`ot:${day}`]: next });
    this.today = { day, ...next };
    return true;
  }

  async give(kind: TimeoutKind): Promise<void> {
    const t = this.today;
    if (!t || t.day !== new Date(this.now()).toISOString().slice(0, 10) || t.sent === 0) return;
    const next = { sent: t.sent - 1, offers: Math.max(0, t.offers - (kind === 'expire_offer' ? 1 : 0)) };
    await this.storage.put({ [`ot:${t.day}`]: next });
    this.today = { day: t.day, ...next };
  }
}

interface DeclinedTurn {
  role: 'fallback' | 'appeal';
  detail: string;
}

const DECLINED_ON_TERMS = new Set(['invalid_terms', 'registry_mismatch', 'policy_mismatch']);

function pendingTurnOf(s: EscrowState, address: string): DeclinedTurn['role'] | null {
  const { fallbackAdjudicator, appealAdjudicator } = s.terms.adjudication;
  if ((s.kind === 'Delivered' || s.kind === 'FallbackJudging') && lc(fallbackAdjudicator) === lc(address)) return 'fallback';
  return s.kind === 'Escalated' && lc(appealAdjudicator) === lc(address) ? 'appeal' : null;
}

function declinedTurnNotice(s: EscrowState | null, t: DeclinedTurn): string | null {
  if (!s || pendingTurnOf(s, t.role === 'fallback' ? s.terms.adjudication.fallbackAdjudicator : s.terms.adjudication.appealAdjudicator) !== t.role) return null;
  if (t.role === 'fallback') return `The fallback adjudicator declined this deal's fallback turn: ${t.detail}.`;
  return s.kind === 'Escalated' ? `The appeal adjudicator declined this deal's escalation: ${t.detail}. The default outcome applies at ${s.escalation.appealDecideBy} unless the parties settle by mutual agreement first.` : null;
}

interface WaitingTurn {
  role: AdjudicatorRole;
  by: string;
  detail: string;
  kind: EscrowState['kind'];
  cure?: boolean;
}

const WAITING_DETAIL_MAX = 600;

function waitingDetail(s: EscrowState, detail: string): string {
  const uri = 'delivery' in s ? s.delivery.ciphertext.uri.slice(0, 200) : '';
  return (uri ? detail.split(uri).join('(the URI the seller signed)') : detail).slice(0, WAITING_DETAIL_MAX);
}

function waitingRoleOf(s: EscrowState, address: string): AdjudicatorRole | null {
  if ((s.kind === 'Offered' || s.kind === 'Delivered') && lc(s.terms.adjudication.adjudicator) === lc(address)) return 'primary';
  return pendingTurnOf(s, address);
}

function waitingNotice(s: EscrowState | null, w: WaitingTurn): string | null {
  if (!s || s.kind !== w.kind) return null;
  if (w.cure) return `The ${w.role} adjudicator returned the delivery for cure, a notice and not a verdict: ${w.detail}.`;
  if (w.detail.startsWith(LOST_KEY)) return lostKeyNotice(s, w.role);
  const what = s.kind === 'Offered' ? 'accept this offer' : 'judge this deal';
  return `The ${w.role} adjudicator cannot ${what} yet: ${w.detail}. It tries again on each pass.`;
}

const returnedNotice = (id: Hex32, deliverBy: Timestamp): string =>
  `The primary adjudicator returned the delivery for cure: it found a defect, which is a mistake and not a verdict. Its signed record at GET /v1/commitments/${id}/judgment names the defect. The seller may fix it and deliver again until ${deliverBy}; the price stays held. From then on, anyone may reclaim it for the buyer.`;

export interface HeldReject {
  role: 'primary' | 'appeal';
  by: string;
  until: Timestamp;
  kind: 'Delivered' | 'Escalated';
}

export function heldRejectNotice(s: EscrowState | null, h: HeldReject, now: number): string | null {
  if (!s || s.kind !== h.kind || !(now < Date.parse(h.until))) return null;
  const moves =
    h.kind === 'Delivered'
      ? `Until then the buyer may accept the delivery (POST /v1/commitments/${s.id}/accept), or both parties may settle (POST /v1/commitments/${s.id}/settlements).`
      : `Until then both parties may settle (POST /v1/commitments/${s.id}/settlements); after an escalation the buyer alone cannot accept.`;
  return `The ${h.role} adjudicator's panel rejected this delivery (GET /v1/commitments/${s.id}/judgment). It signs the reject at ${h.until}, and the deal stays ${h.kind} until then. ${moves}`;
}

export function heldRejectEnd(s: EscrowState | null, h: HeldReject): Exclude<HeldRejectEvent, 'held'> | null {
  if (!s || s.kind === h.kind) return null;
  if (s.kind === 'Settled' || (s.kind === 'Released' && s.via.kind === 'early_accept')) return 'rescued';
  if (s.kind === 'Refunded' && (s.via.kind === 'first_instance' || s.via.kind === 'escalation') && lc(s.via.decision.adjudicator) === h.by && s.via.decision.outcome === 'reject') return 'signed';
  return 'missed';
}

export interface LostKey {
  commitmentId: Hex32;
  role: AdjudicatorRole;
  deadline: 'judgeBy' | 'fallbackBy' | 'appealDecideBy';
  at: Timestamp;
}

export function turnEnds(s: EscrowState, role: AdjudicatorRole): Pick<LostKey, 'deadline' | 'at'> {
  if (role === 'appeal' && s.kind === 'Escalated') return { deadline: 'appealDecideBy', at: s.escalation.appealDecideBy };
  return role === 'primary' ? { deadline: 'judgeBy', at: s.terms.timing.judgeBy } : { deadline: 'fallbackBy', at: s.terms.timing.fallbackBy };
}

export function lostKeys(waiting: ReadonlyMap<Hex32, WaitingTurn>, stateOf: (id: Hex32) => EscrowState | null): LostKey[] {
  return [...waiting].flatMap(([commitmentId, w]) => {
    const s = stateOf(commitmentId);
    return w.detail.startsWith(LOST_KEY) && s?.kind === w.kind ? [{ commitmentId, role: w.role, ...turnEnds(s, w.role) }] : [];
  });
}

export function lostKeyNotice(s: EscrowState, role: AdjudicatorRole): string {
  const { deadline, at } = turnEnds(s, role);
  const next = role === 'primary' ? `the fallback adjudicator takes over, and if no adjudicator decides by fallbackBy ${s.terms.timing.fallbackBy}, the default outcome applies` : 'the default outcome applies';
  return `The ${role} adjudicator lost the key to this deal's delivery, so it signs nothing for it: no reject and no record, and the seller is not blamed. Until ${deadline} ${at}, the buyer can accept the delivery (POST /v1/commitments/${s.id}/accept), or both parties can settle (POST /v1/commitments/${s.id}/settlements). After that, ${next}.`;
}

export const ROUND_WAKE_MS = 1_500;

export function roundPublicAt(s: EscrowState, role: 'fallback' | 'appeal', marginSec: number): number | null {
  if (!(marginSec > 0)) return null;
  const clock = beaconClockOf(s.beaconSource);
  const round = beaconRoundFor(s, role, marginSec);
  if (!clock || round === null) return null;
  return (clock.genesis + (round - 1) * clock.period) * 1000 + ROUND_WAKE_MS;
}

export function rolesAhead(s: EscrowState): AdjudicatorRole[] {
  switch (s.kind) {
    case 'AcceptedByAdjudicator':
    case 'Agreed':
    case 'Held':
    case 'Delivered':
      return ['primary', 'fallback', 'appeal'];
    case 'FallbackJudging':
      return ['fallback', 'appeal'];
    case 'Escalated':
      return ['appeal'];
    default:
      return [];
  }
}

const ROLE_NAME: Record<AdjudicatorRole, string> = { primary: 'primary', fallback: 'fallback', appeal: 'appeal' };

export async function cannotJudgeNotice(
  s: EscrowState,
  ours: (address: Address) => { name: string; cannotJudge: (terms: EscrowState['terms'], role: AdjudicatorRole) => Promise<Problem | null> } | undefined,
  pays: string,
): Promise<string | null> {
  const ahead = rolesAhead(s);
  if (!ahead.length) return null;
  const a = s.terms.adjudication;
  const t = s.terms.timing;
  const who: Record<AdjudicatorRole, Address> = { primary: a.adjudicator, fallback: a.fallbackAdjudicator, appeal: a.appealAdjudicator };
  const answer = async (role: AdjudicatorRole): Promise<{ name: string; problem: Problem | null } | undefined> => {
    const x = ours(who[role]);
    return x ? { name: x.name, problem: await x.cannotJudge(s.terms, role) } : undefined;
  };
  const answers = new Map<AdjudicatorRole, Awaited<ReturnType<typeof answer>>>();
  for (const role of ahead) answers.set(role, await answer(role));
  const blocked = ahead.filter((r) => answers.get(r)?.problem);
  if (!blocked.length) return null;
  const settle = 'The parties can settle by mutual agreement before then.';
  const label = (role: AdjudicatorRole) => `The ${ROLE_NAME[role]} adjudicator ${answers.get(role)!.name} (${who[role]})`;
  const next = (role: AdjudicatorRole): string => {
    const n = answers.get(role);
    if (!n) return `whether the ${ROLE_NAME[role]} adjudicator ${who[role]} can judge it is unknown: this operator does not run it`;
    return n.problem ? `the ${ROLE_NAME[role]} adjudicator ${n.name} cannot judge it either (${n.problem.detail})` : `the ${ROLE_NAME[role]} adjudicator ${n.name} can judge it`;
  };
  const out: string[] = [];
  for (const role of blocked) {
    const why = answers.get(role)!.problem!.detail;
    if (role === 'primary') {
      const fb = next('fallback');
      out.push(`${label('primary')} cannot judge this deal: ${why}. What follows: ${fb}; it can take over from judgeBy ${t.judgeBy} and decide until fallbackBy ${t.fallbackBy}. If no adjudicator decides by fallbackBy, anyone can then apply the default outcome: ${pays}. ${settle}`);
    } else if (role === 'fallback') {
      const p = ahead.includes('primary') ? answers.get('primary') : undefined;
      const primary = !ahead.includes('primary')
        ? 'No other adjudicator decides the first instance'
        : !p
          ? `Whether the primary adjudicator ${who.primary} can judge it is unknown: this operator does not run it. If it does not decide by judgeBy, no fallback will decide`
          : p.problem
            ? 'The primary cannot judge it either, so no adjudicator will decide the first instance'
            : 'The primary can judge it; if it does not decide by judgeBy, no fallback will decide';
      out.push(`${label('fallback')} cannot judge this deal: ${why}. What follows: ${primary}, and from fallbackBy ${t.fallbackBy} anyone can apply the default outcome: ${pays}. ${settle}`);
    } else if (s.kind === 'Escalated') {
      out.push(`${label('appeal')} cannot judge this deal's escalation: ${why}. What follows: from appealDecideBy ${s.escalation.appealDecideBy} anyone can apply the default outcome: ${pays}. ${settle}`);
    } else {
      out.push(`${label('appeal')} cannot judge this deal: ${why}. What follows: if a first decision escalates, anyone can apply the default outcome once the escalation's appealDecideBy passes: ${pays}. Any other first decision is final: there is no party appeal. ${settle}`);
    }
  }
  return out.join(' ');
}

export function workAt(s: EscrowState, ours: (address: string) => boolean, now: number, marginSec = 0, held?: HeldReject, cured?: boolean, skewMs = 0): number[] | null {
  const { adjudicator, fallbackAdjudicator, appealAdjudicator } = s.terms.adjudication;
  const roundReady = (role: 'fallback' | 'appeal', from: number) => {
    const at = roundPublicAt(s, role, marginSec);
    return at === null ? from : Math.max(from, at + skewMs);
  };
  const { offerExpiresAt, deliverBy, judgeBy, fallbackBy } = s.terms.timing;
  const passed = (deadline: Timestamp) => now >= Date.parse(deadline);
  const heldTill = (kind: HeldReject['kind'], at: number) => (held?.kind === kind && Date.parse(held.until) > now ? Date.parse(held.until) : at);
  switch (s.kind) {
    case 'Offered':
      return passed(offerExpiresAt) ? null : ours(adjudicator) ? [now] : [];
    case 'AcceptedByAdjudicator':
    case 'Agreed':
    case 'Held':
      return passed(deliverBy) ? null : [];
    case 'Delivered':
    case 'FallbackJudging': {
      if (passed(fallbackBy)) return null;
      const cureEnds = cured && !passed(deliverBy) ? Date.parse(deliverBy) : null;
      const at = s.kind === 'Delivered' && ours(adjudicator) && !passed(judgeBy) ? [cureEnds ?? heldTill('Delivered', now)] : [];
      if (ours(fallbackAdjudicator)) at.push(s.kind === 'Delivered' ? Date.parse(judgeBy) : roundReady('fallback', now));
      return at;
    }
    case 'Escalated':
      return passed(s.escalation.appealDecideBy) ? null : ours(appealAdjudicator) ? [heldTill('Escalated', roundReady('appeal', now))] : [];
    default:
      return null;
  }
}

export async function fileUses(chain: SimChain | EvmSettlement, unretired: (id: Hex32) => boolean, opened: ReturnType<typeof filesNamedOf>): Promise<FileUses> {
  const evm = chain instanceof EvmSettlement ? chain : null;
  const uses = new FileUses();
  const ids = new Set<Hex32>();
  for (const e of chain.log()) if (e.commitmentId) ids.add(e.commitmentId);
  for (const id of ids) {
    const s = chain.escrowState(id);
    if (s) uses.add(id, s, unretired(id), evm?.carriedFiles(id), unretired(id) ? await opened(id, s) : null);
  }
  return uses;
}

export class PublicWorld {
  verdicts?: VerdictDesk;
  tags?: DealTags;
  private persisted: number;
  private persisting: Promise<void> = Promise.resolve();
  private failed = false;
  private lastActive = -Infinity;
  private idlePasses = 0;
  private readonly listsDown = new Set<string>();
  private readonly commitments = new Set<Hex32>();
  private readonly toRetire = new Set<Hex32>();
  private readonly unfinal = new Map<Hex32, number>();
  private reopenedAt = 0;
  private finalLateAt = 0;
  private seq = 0;
  private due = false;
  private wake: number | null = null;
  private latestChainNow = -Infinity;
  private clockRead: { since: number; done: Promise<void> } | null = null;
  private readonly handlers: Array<(r: Request, client?: string) => Promise<Response>>;

  private constructor(
    private readonly o: PublicWorldOptions,
    readonly telemetry: Telemetry,
    private readonly secret: string,
    readonly chain: SimChain | EvmSettlement,
    private readonly keys: TestAccount[],
    readonly operators: readonly Operator[],
    readonly adjudicators: Record<AdjudicatorRole, TestAdjudicator>,
    private readonly panel: PanelConfig,
    private readonly declined: Map<Hex32, string>,
    private readonly turnsDeclined: Map<Hex32, DeclinedTurn>,
    private readonly waiting: Map<Hex32, WaitingTurn>,
    private readonly held: Map<Hex32, HeldReject>,
    private readonly retirement: Retirement,
    persisted: number,
    private readonly publicUrls: readonly string[] = [],
    private readonly live?: LiveWorld,
  ) {
    this.persisted = persisted;
    this.handlers = operators.map((op) => fetchHandler(op));
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  private chainNow(): number {
    const now = this.now();
    return this.live ? this.live.settlement.chain.time(now) : now;
  }

  private wallAt(chainMs: number, wait: number): number {
    const chain = this.live?.settlement.chain;
    const readAt = chain?.clockReadAt() ?? null;
    if (!chain || readAt === null) return chainMs;
    const now = this.now();
    const skew = chain.clockSkewMs();
    const fresh = now - readAt < CLOCK_READ_MS;
    const latest = skew === 0 ? Infinity : now + Math.ceil((chainMs - chain.time(now)) / CATCH_UP_SPEED);
    return Math.max(Math.min(chainMs - skew, latest), now + (fresh ? CHAIN_PASS_MS : wait));
  }

  private clockKnown(): boolean {
    return this.live?.settlement.chain.clockReadAt() !== -Infinity;
  }

  private async readClock(maxAgeMs: number): Promise<void> {
    const chain = this.live?.settlement.chain;
    const at = chain?.clockReadAt() ?? null;
    if (!chain || at === null || this.now() - at < maxAgeMs) return;
    const before = chain.clockSkewMs();
    this.clockRead ??= { since: Date.now(), done: chain.readClock(() => this.now()).finally(() => (this.clockRead = null)) };
    await this.clockRead.done;
    const after = chain.clockSkewMs();
    if ((before === 0) !== (after === 0) || Math.abs(after - before) > CLOCK_RETREAT_MS) {
      this.o.onError?.(new Error(after === 0 ? "the chain's clock is back in step with real time" : `the chain's clock is ${Math.round(Math.abs(after) / 1000)} s ${after < 0 ? 'behind' : 'ahead of'} real time; deadlines follow the chain's clock`));
    }
  }

  private async readClockForRequest(write: boolean): Promise<void> {
    const reading = this.readClock(CLOCK_READ_MS).catch(() => undefined);
    const since = this.clockRead?.since;
    if (!write || since === undefined) return;
    const left = since + CLOCK_REQUEST_WAIT_MS - Date.now();
    if (left <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([reading, new Promise<void>((ok) => (timer = setTimeout(ok, left)))]);
    clearTimeout(timer);
  }

  static async open(o: PublicWorldOptions): Promise<PublicWorld> {
    const now = o.now ?? Date.now;
    const telemetry = await Telemetry.open({ storage: o.storage, now, ...(o.telemetryLog ? { log: o.telemetryLog } : {}) });
    const { storage } = telemetry;
    const replayed = telemetry.wake();
    const settlement = o.live ? networkOf(o.live.chain.chainId).name : 'sim';
    let meta = await storage.get<Meta>('meta');
    if (!meta) {
      meta = {
        secret: hex(crypto.getRandomValues(new Uint8Array(32))),
        start: wholeSecond(now()),
        minWindowSec: o.minWindowSec ?? 60,
        settlement,
        ...(o.live ? { rules: lc(o.live.chain.deployment.rules) } : { profile: o.simProfile ?? 'phase_one' }),
      };
      await storage.put({ meta });
    }
    if ((meta.settlement ?? 'sim') !== settlement) throw new Error(`this world settles on ${meta.settlement ?? 'sim'}; it cannot open as ${settlement} (name another world)`);
    if (!o.live && o.simProfile && o.simProfile !== (meta.profile ?? 'full')) throw new Error(`this world runs the ${meta.profile ?? 'full'} protocol; it cannot open as ${o.simProfile} (name another world)`);
    if (o.live && meta.rules !== lc(o.live.chain.deployment.rules)) throw new Error(`this world settles on the rules contract ${meta.rules}, not ${o.live.chain.deployment.rules} (a new deployment needs a new world)`);
    const secret = meta.secret;
    const key = (label: string): TestAccount => ({ ...testAccount(`${label}/${secret}`), label });
    const m = meta.minWindowSec;
    o = { ...o, minWindowSec: m };
    const token = o.live ? lc(o.live.chain.deployment.token) : TOKEN;
    const symbol = o.live ? o.live.chain.token.symbol : TOKEN;
    if (o.live) nameToken(token, symbol);
    const chainId = o.live ? o.live.chain.chainId : SIM_CHAIN_ID;
    const rules = o.live ? (lc(o.live.chain.deployment.rules) as Address) : undefined;
    const domain: HoldbackDomain = rules ? holdbackDomain(chainId, rules) : holdbackDomain(SIM_CHAIN_ID);
    const drand = o.live && (o.live.beacon ?? (o.live.chain.chainId === SIM_CHAIN_ID ? 'sim' : 'drand-quicknet')) === 'drand-quicknet';
    const rulebook = rebindToken({ ...SIM_RULEBOOK, minWindowsSec: { judge: m, fallback: m, appealWindow: 0, appealDecide: m }, ...(drand ? { randomness: { source: 'drand-quicknet' as const, chainHash: DRAND_QUICKNET_CHAIN_HASH } } : {}) }, TOKEN, token);
    const rounds = drand ? (o.live!.drand ?? drandQuicknet({ now: () => wholeSecond(now()) })) : undefined;
    const club = simClub(key('demo-club-operator').address, rulebook, DEMO_CLUB_ID);
    const principal = key('demo-club-principal');
    const adjKeys = ADJUDICATORS.map((a) => ({ ...a, keys: key(a.label) }));
    const genesis: Genesis = {
      appliesCure: true,
      start: meta.start,
      simSeed: canonicalKeccak({ sim: 'holdback/demo-cloud/v1', start: meta.start }),
      chainId,
      token,
      clubs: [club],
      mandates: [],
      members: [],
      balances: {},
      ...(o.live ? {} : { profile: meta.profile ?? 'full' }),
    };
    let replaced: Array<{ from: number; to: number; at: string }> = [];
    const restored = await storage.get<{ at: number; openedAt?: number }>('rs');
    if (restored && restored.openedAt === undefined) await storage.put({ rs: { ...restored, openedAt: now() } });
    let damaged = new Map<Hex32, string>();
    let chain: SimChain | EvmSettlement;
    let journalLength = 0;
    let live: LiveWorld | undefined;
    if (o.live) {
      const stored = [...(await storage.list<Book>({ prefix: 'b:' }))].map(([k, b]) => [k.slice(2) as Hex32, b] as const);
      const setAside = damagedBooks(stored);
      for (const [id, why] of setAside) o.onError?.(new Error(`World set aside the stored row b:${id}: ${why}. It answers 503 to every request about that deal, sends none of its timeouts, and leaves the row in storage; restore World to a moment before the damage to bring the deal back (docs/world-recovery.md)`));
      const books = await withoutDeletedTerms(storage, stored.filter(([id]) => !setAside.has(id)));
      const events = await PagedLog.load<SettlementEvent>(storage, 'e:');
      const torn = aheadOfLog(books, events.all());
      if (torn.putBack.length) {
        await storage.batch(events.pages(torn.putBack));
        events.add(torn.putBack);
        o.onError?.(new Error(`World put ${torn.putBack.length === 1 ? '1 event' : `${torn.putBack.length} events`} back into the stored log, from number ${torn.putBack[0]!.seq}: an interrupted save had stored the deal ${torn.from.length === 1 ? 'row' : 'rows'} ${torn.from.map((id) => `b:${id}`).join(', ')} and not these events. They are the log's next entries, taken whole from the answers those rows keep, and nothing else changed`));
      }
      if (torn.ahead.size) {
        o.onError?.(new Error(`World found ${torn.ahead.size === 1 ? 'a stored deal row' : `${torn.ahead.size} stored deal rows`} ahead of the stored log, as after an interrupted save: ${[...torn.ahead].map(([id, why]) => `b:${id} (the log lacks ${why})`).join(', ')}. It changed nothing in storage and set no deal aside: each deal goes on from its row, with its judges and timeouts, while its history and receipts lack those events. To bring them back, restore World to a moment before that save (docs/world-recovery.md)`));
      }
      const issued = await storage.get<{ next: number; at: number }>('eh');
      if (issued && issued.next > events.all().length) {
        const r = { from: events.all().length, to: issued.next, at: new Date(issued.at).toISOString() };
        await storage.put({ [`ehr:${String(r.from).padStart(12, '0')}`]: r, eh: { ...issued, next: r.from } });
      }
      replaced = [...(await storage.list<{ from: number; to: number; at: string }>({ prefix: 'ehr:' })).values()];
      const mandates = await PagedLog.load<Mandate>(storage, 'mp:');
      await o.live.chain.attach(new StorageLanes(storage));
      const { lanes } = networkOf(o.live.chain.chainId);
      o.live.chain.keepLanes(lanes.floor, lanes.topUp);
      await o.live.chain.readClock(now).catch(() => undefined);
      const evm = await EvmSettlement.restore(o.live.chain, genesis, { books: books.filter(([id]) => !setAside.has(id)), events: events.all(), mandates: mandates.all() }, () => o.live!.chain.time(now()));
      damaged = setAside;
      chain = evm;
      const cursor = (await storage.get<Cursor & { at?: number }>('cursor')) ?? null;
      const timeouts = new OperatorTimeouts(evm, {
        via: 'demo-op-1',
        key: (id, kind) => `operator-timeout:${canonicalKeccak({ operatorTimeout: kind, commitmentId: id, secret })}`,
        budget: onChainClock(new TimeoutBudgetRows(storage, now), () => o.live!.chain.clockSkewMs()),
        sent: (kind) => telemetry.timeout(kind),
        ...(o.onError ? { onError: o.onError } : {}),
      });
      const refusals = new Map<Hex32, number>();
      live = { restoredAt: restored?.at ?? null, reopenedAt: restored ? (restored.openedAt ?? now()) : null, settlement: o.live, evm, events, mandates, meta, toppedUp: 0, verified: false, sync: new ChainSync(evm, cursor, (id) => (refusals.get(id) ?? 0) >= REFUSALS_IN_A_ROW), cursor, timeouts, refusals, failed: new Map(), redeliverAt: new Map(), turns: { taken: 0, by: new Map() }, openedAt: now() };
    } else {
      const journal = [...(await storage.list<JournalEntry>({ prefix: 'j:' })).values()];
      chain = await SimChain.replay(genesis, journal).catch((e: unknown) => {
        if (e instanceof ReplayRefused && (meta.profile ?? 'full') === 'full') throw new Error(staleJournal(e), { cause: e });
        throw e;
      });
      journalLength = journal.length;
    }
    const ledger = ledgerOf(chain, o.live?.chain);
    const setAsideNow = (): Array<{ commitmentId: Hex32; row: string; reason: string }> =>
      [...damaged].map(([id, reason]) => ({ commitmentId: id, row: `b:${id}`, reason }));
    if (live && damaged.size) live.setAside = (id) => damaged.get(id);

    const store = new StorageCiphertextStore(storage);
    const records = new Map<Hex32, Judgment>(Array.from(await storage.list<Judgment>({ prefix: 'jr:' }), ([k, v]) => [k.slice(3) as Hex32, v]));
    const byRole = new Map<Hex32, Map<string, Judgment>>();
    for (const v of (await storage.list<Judgment>({ prefix: 'jrr:' })).values()) {
      const by = byRole.get(v.commitmentId) ?? new Map<string, Judgment>();
      by.set(`${v.role}|${v.attempt}`, v);
      byRole.set(v.commitmentId, by);
    }
    const ORDER = { primary: 0, fallback: 1, appeal: 2 } as const;
    const recordsOf = (id: Hex32): Judgment[] => {
      const by = byRole.get(id);
      if (!by) return records.has(id) ? [records.get(id)!] : [];
      return [...by.values()].sort((a, b) => Date.parse(a.decidedAt) - Date.parse(b.decidedAt) || ORDER[a.role] - ORDER[b.role] || a.attempt - b.attempt);
    };
    const registrations = await StorageRegistrations.load(storage, (prefix, rows) => telemetry.rows(prefix, rows));
    const deletions: { log?: Retirement } = {};
    const inbox = await StorageInbox.load(storage);
    replayed();
    const panel = panelConfig({ env: o.env, storage, now, failClosed: requiresLiveJudges(o), ...(o.judgeProvider ? { judgeProvider: o.judgeProvider } : {}), ...(o.liveCallsPerDay !== undefined ? { liveCallsPerDay: o.liveCallsPerDay } : {}) });
    const faucetAmount = o.faucetAmount ?? 1_000n * TUSD;
    const faucetMaxAmount = o.faucetMaxAmount ?? DEMO_FAUCET_MAX_GRANT;
    if (faucetAmount > faucetMaxAmount) throw new Error(`faucetAmount ${faucetAmount} is above faucetMaxAmount ${faucetMaxAmount}`);
    const faucetWindowSec = o.faucetWindowSec ?? 3600;
    const faucetPerClient = o.faucetPerClient ?? FAUCET_PER_CLIENT;
    const taggedFaucetGrants = wholeNumberVar(o.env, 'TAGGED_FAUCET_GRANTS_PER_DAY', DEFAULT_TAGGED.faucetGrants);
    const tokenAmount = (v: bigint): TokenAmount => ({ token, amount: v.toString() }) as TokenAmount;
    const registration = async (address: Address): Promise<AdjudicatorRegistration | null> => {
      const r = await registrations.get(address);
      return r ? ({ ...r.record, pool: { ...noBond(token), terms: r.record.pool.terms } } as AdjudicatorRegistration) : null;
    };
    const registry: Registry = {
      chainId,
      ...(rules ? { verifyingContract: rules } : {}),
      clubs: [club],
      get mandates() {
        return chain.agentMandates();
      },
      members: [],
      adjudicators: () => adjKeys.map((a) => ({ address: a.keys.address, bond: noBond(token) })),
      now: () => chain.now(),
      registrations,
      defaultAdjudicators: Object.fromEntries(adjKeys.map((a) => [a.role, lc(a.keys.address)])) as Record<AdjudicatorRole, Address>,
      declines: declinesOf(() => Object.values(adjudicators)),
      judgment: (id) => records.get(id) ?? null,
      judgments: recordsOf,
      deletion: (id, op) => deletions.log?.get(id, op) ?? null,
      faucet: grantFrom({ storage, ledger, club, principal, domain, token, symbol, amount: faucetAmount, maxAmount: faucetMaxAmount, windowSec: faucetWindowSec, perClient: faucetPerClient, taggedGrantsPerDay: taggedFaucetGrants, secret, now, ...(live ? { live } : {}) }),
    };
    const gasQuote = o.live ? (o.env['OPERATOR_FEE_GAS'] ?? '0') : undefined;
    const operatorFee = operatorFeeFromEnv(o.env, lc(key('demo-operator-fees').address) as Address, token, gasQuote);
    const feedback = feedbackFrom(o, (id) => telemetry.lookup(id));
    const adjudicators = {} as Record<AdjudicatorRole, TestAdjudicator>;
    let reservedJudgeCalls: () => number = () => 0;
    let chainLagOf: () => number | null = () => null;
    let deskAlive = (): boolean => true;
    const opensPanel = new Map<Hex32, boolean>();
    const declined = new Map<Hex32, string>();
    const turnsDeclined = new Map<Hex32, DeclinedTurn>();
    const waiting = new Map<Hex32, WaitingTurn>();
    const held = new Map<Hex32, HeldReject>(Array.from(await storage.list<HeldReject>({ prefix: 'hr:' }), ([k, v]) => [k.slice(3) as Hex32, v]));
    const tagRows = o.env?.DEAL_TAGS === 'on' ? Array.from(await storage.list<{ tag?: unknown } | null>({ prefix: 'tg:' })) : undefined;
    const readable = (tagRows ?? []).flatMap(([k, v]) => (typeof v?.tag === 'string' && typeof parseTag(v.tag, DEAL_TAG_LABELS) !== 'string' ? [[k.slice(3) as Hex32, v.tag] as const] : []));
    if (tagRows && readable.length < tagRows.length) o.onError?.(new Error(`World could not read ${tagRows.length - readable.length} of ${tagRows.length} stored deal tag rows (tg:), so those deals are served without a tag. The rows are kept as they are`));
    const tags = tagRows
      ? new DealTags({
          labels: DEAL_TAG_LABELS,
          seatsPanel: needsPanel,
          rows: readable,
          save: (id, tag) => (tag === undefined ? storage.delete([`tg:${id}`]).then(() => undefined) : storage.put({ [`tg:${id}`]: { tag, at: now() } })),
        })
      : undefined;
    const operators: Operator[] = [];
    const publicUrls = String(o.env?.OPERATOR_URLS ?? '').split(',').map((u) => trimTrailingSlashes(u.trim())).filter((u) => /^https:\/\//.test(u));
    const rate = o.rateLimit ?? { writes: wholeNumberVar(o.env, 'RATE_WRITES_PER_MIN', DEFAULT_RATE.writes), reads: wholeNumberVar(o.env, 'RATE_READS_PER_MIN', DEFAULT_RATE.reads), windowMs: 60_000 };
    const capLimits = {
      fundedDeals: o.fundedDealsPerClientPerDay ?? wholeNumberVar(o.env, 'FUNDED_DEALS_PER_CLIENT_PER_DAY', DEFAULT_DAILY_CAPS.fundedDeals),
      ciphertextBytes: o.ciphertextBytesPerClientPerDay ?? wholeNumberVar(o.env, 'CIPHERTEXT_BYTES_PER_CLIENT_PER_DAY', DEFAULT_DAILY_CAPS.ciphertextBytes),
      fundedDealsAll: o.fundedDealsPerDay ?? wholeNumberVar(o.env, 'FUNDED_DEALS_PER_DAY', DEFAULT_DAILY_CAPS.fundedDealsAll),
      requests: wholeNumberVar(o.env, 'REQUESTS_PER_CLIENT_PER_DAY', DEFAULT_DAILY_CAPS.requests),
      requestsAll: wholeNumberVar(o.env, 'REQUESTS_PER_DAY', DEFAULT_DAILY_CAPS.requestsAll),
      verdicts: wholeNumberVar(o.env, 'VERDICTS_PER_CLIENT_PER_DAY', DEFAULT_DAILY_CAPS.verdicts),
      verdictsAll: wholeNumberVar(o.env, 'VERDICTS_PER_DAY', DEFAULT_DAILY_CAPS.verdictsAll),
      verdictWork: wholeNumberVar(o.env, 'VERDICT_WORK_PER_CLIENT_PER_DAY', DEFAULT_DAILY_CAPS.verdictWork),
      taggedDeals: wholeNumberVar(o.env, 'TAGGED_DEALS_PER_DAY', DEFAULT_TAGGED.deals),
      taggedFundedDeals: wholeNumberVar(o.env, 'TAGGED_FUNDED_DEALS_PER_DAY', DEFAULT_TAGGED.fundedDeals),
    };
    const tagRate = { reads: wholeNumberVar(o.env, 'TAGGED_READS_PER_MIN', DEFAULT_TAGGED.readsPerMin), writes: wholeNumberVar(o.env, 'TAGGED_WRITES_PER_MIN', DEFAULT_TAGGED.writesPerMin) };
    const tagLimits = { dealsPerDay: capLimits.taggedDeals, fundedDealsPerDay: capLimits.taggedFundedDeals, faucetGrantsPerDay: taggedFaucetGrants, day: 'UTC' };
    const judgedPerPair = new JudgedDealsPerPair(storage, now, secret, o.judgedDealsPerPairPerDay ?? wholeNumberVar(o.env, 'JUDGED_DEALS_PER_PAIR_PER_DAY', DEFAULT_JUDGED_DEALS_PER_PAIR));
    const caps = new DailyCaps(storage, now, secret, capLimits);
    let ourAddresses: ReadonlySet<string> = new Set();
    const { acceptLimit, turnLimit } = judgedDealLimits({ perPair: judgedPerPair, live: () => panel.live, ours: () => ourAddresses, now });
    const demo = async (): Promise<WorldDemoFacts> => {
      const today = await panel.budget.used();
      return {
        clubId: club.id,
        token: { id: token, decimals: 6 },
        adjudicators: ADJUDICATORS.map((a) => ({ role: a.role, address: adjudicators[a.role].address, name: nameOf(a, panel) })),
        faucet: {
          path: '/v1/faucet',
          grant: tokenAmount(faucetAmount),
          maxGrant: tokenAmount(faucetMaxAmount),
          perAddressEverySec: faucetWindowSec,
          perClientPerWindow: faucetPerClient,
          ...(o.live ? { mintsPerDay: FAUCET_MINTS_PER_DAY } : {}),
        },
        operators: publicUrls.length ? publicUrls : operators.map((op) => op.baseUrl).filter(Boolean),
        minWindowSec: m,
        judges: {
          ...(setAsideNow().length ? { setAside: setAsideNow() } : {}),
          panel: panel.live ? 'live' : panel.closed ? 'unavailable' : 'scripted',
          lostKeys: lostKeys(waiting, (id) => chain.escrowState(id)),
          registry: { uri: panel.registryUri, hash: panel.registry.hash },
          models: panel.registry.active.map((e) => e.model),
          ...(panel.live
            ? {
                liveCallsPerDay: panel.budget.perDay,
                liveCallsToday: today.calls,
                tokensToday: { input: today.inputTokens, output: today.outputTokens, byModel: today.byModel ?? {} },
                day: today.day,
                judgedDeals: await (async () => {
                  const size = adjudicators.primary.registration().policy.panelSize;
                  if (!(await judgedDealGate(panel, { acceptance: { rubric: { criteria: [{}] } } }, size, reservedJudgeCalls()))) return { accepting: true, resumesAt: null };
                  return { accepting: false, resumesAt: panel.budget.perDay < 2 * size ? null : panel.resumesAt() };
                })(),
              }
            : { missing: panel.missing, ...(panel.closed ? { judgedDeals: { accepting: false, resumesAt: null } } : {}) }),
        },
        build: { commit: buildCommit(o.env), deployedAt: o.deployedAt ?? null },
        limits: {
          client: 'an IPv4 address or an IPv6 /64, counted at each operator apart',
          floodCeiling: { limit: FLOOD_CEILING.limit, windowSec: FLOOD_CEILING.periodSec },
          fundedDealsPerDay: capLimits.fundedDeals,
          ciphertextBytesPerDay: capLimits.ciphertextBytes,
          day: 'UTC',
        },
        ...(o.live && live ? { relayer: { ...relayerFacts(o.live.chain), ...relayerTrouble(live, now()) } } : {}),
      };
    };
    const panelText = () => (panel.live ? livePanel(panel.budget.perDay) : panel.closed ? CLOSED_PANEL(panel.missing) : SCRIPTED_PANEL);
    const oursFor = (address: Address) => {
      const x = Object.entries(adjudicators).find(([, t]) => t.address === lc(address)) as [AdjudicatorRole, TestAdjudicator] | undefined;
      return x ? { name: nameOf(ADJUDICATORS.find((d) => d.role === x[0])!, panel), cannotJudge: (terms: EscrowState['terms'], role: AdjudicatorRole) => x[1].service.cannotJudge(terms, role).catch(() => null) } : undefined;
    };
    const defaultPays = 'the buyer gets the price and the fee back, no key is released, and the seller keeps its work';
    const notices = async (about: NoticeSubject): Promise<string[]> => {
      const told = await noticesOf(about);
      if (about.kind !== 'state' || replaced.length === 0) return told;
      const mine = chain.log().filter((e) => e.commitmentId === about.commitmentId);
      const r = replaced.filter((x) => mine.some((e) => e.seq >= x.from && e.seq < x.to)).sort((a, b) => a.at.localeCompare(b.at)).at(-1);
      return r ? [`Crow restored its records from before ${r.at}. Event numbers ${r.from} to ${r.to - 1} named other events before the restore, and this deal's events now use some of them. If you keep events by number, read this deal's events again and check each event's hash and prevHash.`, ...told] : told;
    };
    const noticesOf = async (about: NoticeSubject): Promise<string[]> => {
      if (about.kind === 'prepare' && about.prepareKind === 'offer') {
        const i = (about.input ?? {}) as { template?: unknown; hashOnly?: unknown };
        return i.template === 'checks-only' ? [] : [panelText()];
      }
      if (about.kind === 'write' && about.op.kind === 'offer') {
        const c = about.op.commitment as { privateTerms?: unknown; acceptance?: { rubric?: { criteria?: unknown[] } } };
        return c.privateTerms !== undefined || (c.acceptance?.rubric?.criteria?.length ?? 0) > 0 ? [panelText()] : [];
      }
      if (about.kind === 'state') {
        const why = declined.get(about.commitmentId);
        const state = chain.escrowState(about.commitmentId);
        if (why && (!state || state.kind === 'Offered')) return [`The primary adjudicator declined this offer: ${why}. It stays Offered until offerExpiresAt, and nobody can fund it.`];
        const turn = turnsDeclined.get(about.commitmentId);
        const cannot = state ? await cannotJudgeNotice(state, oursFor, defaultPays) : null;
        if (cannot) return [cannot];
        const said = turn ? declinedTurnNotice(state, turn) : null;
        if (said) return [said];
        const wait = waiting.get(about.commitmentId);
        const waits = wait ? waitingNotice(state, wait) : null;
        if (waits) return [waits];
        const hold = held.get(about.commitmentId);
        const holds = hold ? heldRejectNotice(state, hold, Date.parse(chain.now())) : null;
        if (holds) return [holds];
        const gone = deletions.log?.get(about.commitmentId);
        const deleted = gone ? `Crow's servers deleted this deal's readable content at ${gone.deletedAt}, when it reached ${gone.finalState}; the signed deletion record is at GET /v1/commitments/${about.commitmentId}/deletion (ADR-0058).` : null;
        if (deleted && live?.evm.chainFinal(about.commitmentId)) return [deleted];
        const behind = live?.evm.lag(about.commitmentId);
        if (behind) return [behind];
        const taken = live?.evm.takenBack(about.commitmentId);
        if (taken) return [taken];
        if (state?.kind === 'Held' && state.returned && Date.parse(chain.now()) < Date.parse(state.terms.timing.deliverBy)) return [returnedNotice(about.commitmentId, state.terms.timing.deliverBy)];
        if (deleted) return [deleted];
        return [];
      }
      return [];
    };
    const chainFacts = o.live ? { chainId, rules: o.live.chain.deployment.rules, token, symbol, funding: o.live.chain.funding, explorer: o.live.explorer ?? explorerOf(chainId), gas: gasQuote } : undefined;
    const evm = chain instanceof EvmSettlement ? chain : undefined;
    const d = o.live?.chain.deployment;
    const contracts = d
      ? [
          { name: 'rules contract', address: lc(d.rules) as Address },
          { name: 'escrow', address: lc(d.escrow) as Address },
          { name: 'ERC-3009 collector', address: lc(d.erc3009Collector) as Address },
          { name: 'token', address: lc(d.token) as Address },
          { name: 'beacon', address: lc(d.beacon) as Address },
          { name: 'multicall3', address: lc(d.multicall) as Address },
        ]
      : undefined;
    const dealKeysOf = async (id: Hex32): Promise<DealKey[]> => Object.values((await storage.get<Record<string, DealKey>>(`dkp:${id}`)) ?? {});
    const judge = adjKeys[0]!;
    const forVerdicts = verdictPanel({ env: o.env, storage, now, ...(o.judgeProvider ? { judgeProvider: o.judgeProvider } : {}), ...(o.verdictCallsPerDay !== undefined ? { verdictCallsPerDay: o.verdictCallsPerDay } : {}) }, panel);
    const verdicts = new VerdictDesk({
      address: lc(judge.keys.address) as Address,
      name: nameOf(judge, panel),
      signingKey: judge.keys.privateKey,
      encryptionSecretKey: judge.keys.encryptionSecretKey,
      seedSecret: verdictSeedSecret(judge.keys.privateKey),
      policy: defaultPolicy(`${judge.label}/p1`),
      registry: panel.registry,
      provider: panel.provider,
      reserve: forVerdicts.reserve,
      store: storageVerdicts(storage),
      now,
      alive: () => deskAlive(),
      ...(o.kept ? { kept: o.kept } : {}),
    });
    const verdictService = {
      post: verdicts.post.bind(verdicts),
      read: verdicts.read.bind(verdicts),
      discovery: async () => ({ ...verdicts.offer(), judges: forVerdicts.judges, ...(forVerdicts.judges === 'live' ? { liveCallsPerDay: forVerdicts.budget.perDay, liveCallsToday: (await forVerdicts.budget.used()).calls } : {}) }),
    };
    for (const i of [0, 1]) {
      operators.push(
        new Operator({
          verdicts: verdictService,
          settlement: chain,
          registry,
          store,
          inbox,
          maxCiphertextBytes: DEMO_MAX_CIPHERTEXT_BYTES,
          ...(operatorFee ? { fee: operatorFee } : {}),
          ...(evm ? { erc3009: { funding: (t) => evm.fundingTypedData(t), operatorFee: (x) => evm.operatorFeeTypedData(x) } } : {}),
          ...(contracts ? { contracts } : {}),
          token: { id: token, symbol, decimals: o.live ? o.live.chain.token.decimals : 6 },
          signerKey: key(`demo-operator-${i + 1}`).privateKey,
          operatorId: `demo-op-${i + 1}`,
          env: o.env,
          rateLimit: rate,
          quota: dailyCapQuota(caps, i, async (id) => (await chain.state(id))?.escrowState ?? null, async (id) => (await storage.get(`ct:${id}`)) !== undefined),
          notes: notesFor(club.id, m, { amount: faucetAmount, maxAmount: faucetMaxAmount, windowSec: faucetWindowSec }, panel, operatorFee, chainFacts),
          demo,
          chainLagSec: () => chainLagOf(),
          onInternal: (f) => o.onError?.(new Error(`internal on ${f.method} ${f.route} (Request-Id ${f.requestId}, node ${i + 1}${f.nothingSent ? ', nothing sent' : ''}): ${f.cause}`)),
          notices,
          ...(feedback ? { feedback } : {}),
          dealKeys: dealKeysOf,
          ...(tags ? { tags, tagRate, tagLimits } : {}),
          log: (e) =>
            telemetry.request({ requestId: e.requestId, at: Math.floor(now() / 1000), node: i === 1 ? 1 : 0, method: e.method, route: e.route, status: e.status, ...(e.problem ? { problem: e.problem } : {}), ms: e.ms, ...(e.tag ? { tag: e.tag } : {}) }),
        }),
      );
    }

    const fee = { token, amount: TUSD.toString() } as AdjudicatorRegistration['fee']['min'];
    const { files } = o;
    const hasFiles = takesFilesOf(() => Object.values(adjudicators));
    const fileLimit = async (c: Commitment): Promise<Problem | null> => {
      if (!files || filesChecks(c.acceptance.deterministicChecks).length === 0) return null;
      const ids = new Set(chain.log().flatMap((e) => (e.commitmentId ? [e.commitmentId] : [])));
      const states = [...ids].flatMap((id) => chain.escrowState(id) ?? []);
      return tooManyFileDeals(await openFileDeals({ states, sellers: files.sellers, now: Date.parse(chain.now()), except: c.id, hasFiles }));
    };
    for (const a of adjKeys) {
      const adj = testAdjudicator({
        name: nameOf(a, panel),
        offerGate: async (c) => {
          if (hidesBodies(c)) opensPanel.set(c.id, needsPanel(c));
          return (await fileLimit(c)) ?? judgedDealGate(panel, c, (await registrations.policy(c.adjudication.policyHash))?.panelSize, reservedJudgeCalls());
        },
        acceptLimit,
        judgeGate: async (task, size) => (await appealPanelGate(panel, task, size)) ?? (await turnLimit(task)),
        registry: panel.registry,
        registryUri: panel.registryUri,
        keptRegistries: panel.kept,
        provider: panel.provider,
        label: a.label,
        signingKey: a.keys.privateKey,
        encryptionSecretKey: a.keys.encryptionSecretKey,
        chain,
        store: {
          ciphertext: async (uri) => {
            const id = /(sha256:[0-9a-f]{64})$/.exec(uri)?.[1];
            if (!id) throw new StoreError('invalid_id');
            return store.get(id as Sha256);
          },
          publishRecord: async (record) => {
            const before = byRole.has(record.commitmentId) ? undefined : records.get(record.commitmentId);
            const by = byRole.get(record.commitmentId) ?? new Map<string, Judgment>();
            if (before) by.set(`${before.role}|${before.attempt}`, before);
            by.set(`${record.role}|${record.attempt}`, record);
            byRole.set(record.commitmentId, by);
            records.set(record.commitmentId, record);
            await storage.put({
              ...(before ? { [`jrr:${before.commitmentId}:${before.role}:${before.attempt}`]: before } : {}),
              [`jr:${record.commitmentId}`]: record,
              [`jrr:${record.commitmentId}:${record.role}:${record.attempt}`]: record,
            });
            return `${operators[0]!.baseUrl}/v1/commitments/${record.commitmentId}/judgment`;
          },
          publishDealKey: async (k) => {
            if ((await storage.get(`dl:${k.commitmentId}`)) !== undefined) return;
            const by = (await storage.get<Record<string, DealKey>>(`dkp:${k.commitmentId}`)) ?? {};
            const who = k.adjudicator.toLowerCase();
            if (by[who]?.encryptionPublicKey === k.encryptionPublicKey) return;
            await storage.put({ [`dkp:${k.commitmentId}`]: { ...by, [who]: k } });
          },
          dealKeys: dealKeysOf,
          ...(files ? { file: files.read } : {}),
        },
        ...(files ? { files: { sellers: files.sellers, maxOpenPerSeller: HOST_OPEN_FILE_DEALS, starts: fetchStarts(storage), ...(files.background ? { background: files.background } : {}) } } : {}),
        dealKeys: {
          get: (id) => storage.get<DealSecret>(`dk:${a.keys.address.toLowerCase()}|${id}`),
          put: async (id, secret) => {
            if ((await storage.get(`dl:${id}`)) === undefined) await storage.put({ [`dk:${a.keys.address.toLowerCase()}|${id}`]: secret });
          },
        },
        lastRestore: () => (live?.restoredAt != null ? new Date(live.restoredAt).toISOString() : undefined),
        registration,
        policy: async (hash) => (await registrations.policy(hash)) ?? null,
        ...(rounds ? { drand: rounds } : {}),
        domain,
        fee,
        trustedAdjudicators: adjKeys.map((k) => k.keys.address),
        ...(o.kept ? { kept: o.kept } : {}),
        judgedStore: {
          get: (k) => storage.get<KeptJudgment>(`jd:${a.keys.address.toLowerCase()}|${k}`),
          put: (k, v) => storage.put({ [`jd:${a.keys.address.toLowerCase()}|${k}`]: v }),
        },
      });
      await registerOwn(registrations, domain, a.keys.privateKey, { ...adj.registration(), pool: { terms: { ...POOL_TERMS } }, poolTermsHash: canonicalKeccak(POOL_TERMS), status: 'active' }, { label: a.label, start: meta.start, now: wholeSecond(now()) });
      const decide = adj.service.decideTask.bind(adj.service);
      adj.service.decideTask = async (task) => {
        const policy = (await registrations.policy(task.commitment.adjudication.policyHash)) ?? adj.registration().policy;
        return panel.panel(task.role === 'appeal' ? policy.appealPanelSize : policy.panelSize, () => decide(task));
      };
      adjudicators[a.role] = adj;
    }
    const filesNamed = filesNamedOf(() => Object.values(adjudicators));
    const deleter = key('demo-operator-1');
    const retirement = await Retirement.load({
      storage,
      now,
      domain,
      operator: { address: lc(deleter.address) as Address, key: deleter.privateKey },
      cosigners: [key('demo-operator-2')].map((k) => ({ address: lc(k.address) as Address, key: k.privateKey })),
      records: {
        of: recordsOf,
        replace: async (r) => {
          const by = byRole.get(r.commitmentId);
          if (by?.get(`${r.role}|${r.attempt}`)?.recordHash === r.recordHash) by.set(`${r.role}|${r.attempt}`, r);
          const latest = records.get(r.commitmentId)?.recordHash === r.recordHash;
          if (latest) records.set(r.commitmentId, r);
          await storage.put({ ...(latest ? { [`jr:${r.commitmentId}`]: r } : {}), ...(by ? { [`jrr:${r.commitmentId}:${r.role}:${r.attempt}`]: r } : {}) });
        },
      },
      adjudicators: Object.values(adjudicators).map((a) => ({
        address: a.address,
        forget: (id: Hex32) => {
          opensPanel.delete(id);
          return a.service.forget(id) + (a.settlement.forget(id) ? 1 : 0);
        },
      })),
      caches: operators,
      finalEvent: (id: Hex32) => {
        const e = chain.log().filter((x) => x.commitmentId === id).at(-1);
        return e ? { seq: e.seq, hash: e.hash } : null;
      },
      settlement: live
        ? { pruneSettled: (id: Hex32) => live!.evm.pruneSettled(id), rewriteEvents: (seqs: readonly number[]) => live!.events.rewrite(seqs) }
        : { pruneSettled: (id: Hex32) => (chain as SimChain).pruneSettled(id), rewriteEvents: async () => undefined },
      references: {
        uses: () => fileUses(chain, (id) => !deletions.log?.has(id), filesNamed),
        sealed: async (id) => {
          const s = chain.escrowState(id);
          return s ? filesNamed(id, s) : null;
        },
        read: async (h) => (await storage.get<Uint8Array>(`ct:${h}`)) ?? null,
        remove: async (h) => void (await storage.delete([`ct:${h}`])),
      },
      terms: (id) => chain.escrowState(id)?.terms ?? null,
      counted: (kinds) => telemetry.deletion(kinds),
    });
    deletions.log = retirement;
    telemetry.rows('ar', registrations.count());
    if (registrations.policiesKept() > 0) telemetry.rows('ph', registrations.policiesKept());
    const keys = [principal, key('demo-club-operator'), ...adjKeys.map((a) => a.keys), key('demo-operator-1'), key('demo-operator-2')];
    if (live) live.deleters = [key('demo-operator-1').address, key('demo-operator-2').address];
    ourAddresses = new Set(Object.values(adjudicators).map((x) => lc(x.address)));
    const world = new PublicWorld(o, telemetry, secret, chain, keys, operators, adjudicators, panel, declined, turnsDeclined, waiting, held, retirement, journalLength, publicUrls, live);
    reservedJudgeCalls = () => world.reservedJudgeCalls(opensPanel);
    chainLagOf = () => world.chainLagSec();
    deskAlive = () => !world.broken;
    await verdicts.load();
    world.verdicts = verdicts;
    if (tags) world.tags = tags;
    await world.look();
    if (world.due || !world.ready()) world.stir();
    return world;
  }

  private readonly facts: DayFacts = async (day, window) => {
    const chain = this.chain;
    const log = chain.log();
    const tagged = (id: string) => this.tags?.of(id as Hex32) !== undefined;
    if (chain instanceof EvmSettlement) return { ...dealFacts(log, (id) => chain.finality(id as Hex32) ?? undefined, window, tagged), journalEntries: log.length, liveJudges: await this.panel.budget.on(day) };
    const ids = [...new Set(log.flatMap((e) => (e.type === 'commitment.offered' && e.commitmentId ? [e.commitmentId] : [])))];
    const views = new Map(await Promise.all(ids.map(async (id) => [id, await chain.state(id)] as const)));
    const finality = (id: string) => {
      const v = views.get(id as Hex32);
      return v ? { settledAt: v.settledAt ?? null, finalAt: v.finalAt ?? null } : undefined;
    };
    return { ...dealFacts(log, finality, window, tagged), journalEntries: chain.journalLength(), liveJudges: await this.panel.budget.on(day) };
  };

  secretsForTest(): string[] {
    return [this.secret, ...this.keys.flatMap((k) => [k.privateKey, hex(k.encryptionSecretKey)]), ...(this.live?.settlement.chain.secretsForTest() ?? [])];
  }

  digest(): Hex32 {
    if (this.chain instanceof SimChain) return this.chain.digest();
    return (this.chain.log().at(-1)?.hash ?? `0x${'00'.repeat(32)}`) as Hex32;
  }

  get broken(): boolean {
    return this.failed;
  }

  active(): boolean {
    return (this.due || !this.ready()) && this.now() - this.lastActive < ACTIVE_FOR_MS;
  }

  nextPass(): number | null {
    const wait = Math.min((this.live ? CHAIN_PASS_MS : PASS_MS) * 2 ** this.idlePasses, SLOWEST_PASS_MS);
    const files = Object.values(this.adjudicators).flatMap((a) => a.service.filesDueIn() ?? []);
    const look = files.length === 0 ? Infinity : this.now() + Math.max(this.live ? CHAIN_PASS_MS : PASS_MS, Math.min(...files));
    const woken = this.wake === null ? Infinity : this.wake > this.chainNow() ? this.wallAt(this.wake, wait) : this.now() + wait;
    const wake = Math.min(woken, look);
    const open = this.live?.evm.openDeals();
    const sync = !open ? null : open.recent > 0 ? this.now() + wait : this.now() + Math.max(wait, IDLE_SYNC_MS);
    const due = this.live?.timeouts.nextAt() ?? null;
    const timeout = due === null ? null : due > this.chainNow() ? this.wallAt(due, wait) : this.now() + wait;
    const sweep = this.verdicts?.nextSweep() ?? null;
    const erase = sweep === null ? null : sweep > this.now() ? sweep : this.now() + wait;
    const keep = this.unfinal.size ? Math.max(Math.min(...this.unfinal.values()), this.now() + wait) : Infinity;
    const doubt = !this.live?.sync.suspected() ? Infinity : this.now() + (this.live.sync.suspected(DOUBT_HASTE_MS) ? RESEND_AFTER_MS : wait);
    const owed = this.live?.evm.owedDeliveries() ?? [];
    const redeliver = owed.length ? Math.max(this.now() + CHAIN_PASS_MS, Math.min(...owed.map((x) => this.live!.redeliverAt.get(x.id) ?? 0))) : Infinity;
    const at = Math.min(redeliver, doubt, keep, erase ?? Infinity, this.active() ? this.now() + wait : Infinity, wake ?? Infinity, sync ?? Infinity, timeout ?? Infinity);
    return at === Infinity ? null : at;
  }

  private stir(): void {
    this.lastActive = this.now();
    this.idlePasses = 0;
  }

  private async look(): Promise<boolean> {
    if (!this.clockKnown()) return false;
    const at = this.chainNow();
    if (this.latestChainNow - at > CLOCK_RETREAT_MS) {
      this.seq = 0;
      this.latestChainNow = at;
    }
    this.latestChainNow = Math.max(this.latestChainNow, at);
    const seen = this.seq;
    for await (const e of this.chain.events(this.seq)) {
      this.seq = e.seq + 1;
      if (e.commitmentId) this.commitments.add(e.commitmentId);
    }
    const ours = new Set(Object.values(this.adjudicators).map((a) => lc(a.address)));
    const now = this.chainNow();
    const skew = this.live?.settlement.chain.clockSkewMs() ?? 0;
    this.due = false;
    this.wake = null;
    const evm = this.chain instanceof EvmSettlement ? this.chain : null;
    for (const id of this.commitments) {
      const s = this.chain.escrowState(id);
      const chainFinal = evm?.chainFinal(id) ?? null;
      const at = s && !chainFinal ? workAt(s, (a) => ours.has(lc(a)), now, this.chain.beaconMarginSec ?? 0, this.held.get(id), this.waiting.get(id)?.cure === true, skew) : null;
      if (at === null) {
        if (!chainFinal && evm?.behindStage(id)) continue;
        if (this.waitsForRepost(id, chainFinal?.state, now)) continue;
        this.commitments.delete(id);
        if (!this.retirement.has(id) || this.live?.evm.holdsBody(id) || (this.chain instanceof SimChain && this.chain.holdsBody(id))) this.toRetire.add(id);
        continue;
      }
      if (s!.kind === 'Offered' && this.declined.has(id)) continue;
      for (const t of at) {
        if (t <= now) this.due = true;
        else if (this.wake === null || t < this.wake) this.wake = t;
      }
    }
    return this.seq > seen;
  }

  private tick(): void {
    this.chain.advanceTo(wholeSecond(this.now()));
  }

  private persist(): Promise<void> {
    const attempt = this.persisting.then(async () => {
      if (this.live) {
        const { books, events, mandates, relayed } = this.live.evm.drain();
        const rows = { ...Object.fromEntries(books.map(([id, b]) => [`b:${id}`, b])), ...this.live.events.pages(events), ...this.live.mandates.pages(mandates) };
        if (Object.keys(rows).length) await this.telemetry.storage.batch(rows);
        this.live.events.add(events);
        this.live.mandates.add(mandates);
        await this.live.settlement.chain.release(relayed);
        return;
      }
      const chain = this.chain as SimChain;
      const pending = chain.pendingRewrites();
      const rewrites = pending.filter((r) => r.index < this.persisted);
      const fresh = chain.journal(this.persisted);
      for (let i = 0; i < rewrites.length; i += 100) await this.telemetry.storage.put(Object.fromEntries(rewrites.slice(i, i + 100).map((r) => [jkey(r.index), r.entry])));
      for (let i = 0; i < fresh.length; i += 100) {
        const batch = fresh.slice(i, i + 100);
        await this.telemetry.storage.put(Object.fromEntries(batch.map((e, j) => [jkey(this.persisted + i + j), e])));
      }
      this.persisted += fresh.length;
      chain.ackRewrites(pending.map((r) => r.index));
    });
    this.persisting = attempt.catch((e: unknown) => {
      if (!this.failed) {
        this.failed = true;
        this.o.onError?.(new Error(`a storage write failed, so this world answers nothing more until it is reopened from storage: ${(e as Error).message}`));
      }
      throw e;
    });
    return this.persisting;
  }

  private async setup(): Promise<void> {
    const l = this.live!;
    const chain = l.settlement.chain;
    if (!l.verified) {
      await chain.verify();
      l.verified = true;
    }
    if (this.now() - l.toppedUp > 60_000) {
      const { lanes } = networkOf(chain.chainId);
      await chain.topUpLanes(lanes.floor, lanes.topUp);
      l.toppedUp = this.now();
    }
  }

  private async syncChain(): Promise<void> {
    const l = this.live!;
    try {
      for (let i = 0; i < IDLE_READS_PER_PASS; i++) if (!(await this.syncOnce(l))) return;
    } catch (e) {
      this.o.onError?.(e as Error);
    }
  }

  private async syncOnce(l: LiveWorld): Promise<boolean> {
    const r = await l.sync.read();
    if (!r) return false;
    if (r.report.rewritten) this.o.onError?.(new Error(`the chain was rewritten below block ${r.cursor.block}: each deal whose steps are not final is checked against it`));
    if (r.report.refused && !l.lastSync?.refused) this.o.onError?.(new Error(r.report.refused));
    await this.persist();
    if (r.report.logs > 0 || !l.cursor || Number(BigInt(r.cursor.block) - BigInt(l.cursor.block)) * l.settlement.chain.blockMs >= CURSOR_EVERY_MS) {
      const at = l.sync.timeOf(r.cursor);
      await this.telemetry.storage.put({ cursor: at === undefined ? r.cursor : { ...r.cursor, at } });
      l.cursor = r.cursor;
    }
    l.sync.commit(r.cursor);
    l.lastSync = r.report;
    return r.report.more === true;
  }

  private async recoverLanes(): Promise<void> {
    const l = this.live!;
    if (l.settlement.chain.inFlight().length === 0) return;
    const r = await l.evm.recover();
    l.lastRecovery = r;
    for (const e of r.errors) this.o.onError?.(new Error(`an in-flight relayer row could not be resolved: ${e}`));
    await this.persist();
  }

  chainLagSec(): number | null {
    const l = this.live;
    if (!l) return null;
    const at = l.sync.timeOf(l.sync.cursor);
    return Math.max(0, Math.round((this.now() - (at === undefined ? l.openedAt : at * 1000)) / 1000));
  }

  lastSync(): SyncReport | null {
    return this.live?.lastSync ?? null;
  }

  lastRecovery(): RecoverReport | null {
    return this.live?.lastRecovery ?? null;
  }

  ready(): boolean {
    return !this.live || (this.live.verified && this.live.toppedUp > 0 && this.clockKnown());
  }

  reservedJudgeCalls(opened: ReadonlyMap<Hex32, boolean> = new Map()): number {
    const ours = (role: AdjudicatorRole, address: string) => lc(this.adjudicators[role].address) === lc(address);
    const policy = (role: AdjudicatorRole) => this.adjudicators[role].registration().policy;
    let n = 0;
    for (const id of this.commitments) {
      const s = this.chain.escrowState(id);
      if (!s || !(opened.get(id) ?? needsPanel(s.terms as Parameters<typeof needsPanel>[0]))) continue;
      const { adjudicator, fallbackAdjudicator, appealAdjudicator } = s.terms.adjudication;
      if (this.held.get(id)?.kind === s.kind) continue;
      if ((s.kind === 'Held' || s.kind === 'Delivered') && ours('primary', adjudicator)) n += 2 * policy('primary').panelSize;
      else if (s.kind === 'FallbackJudging' && ours('fallback', fallbackAdjudicator)) n += 2 * policy('fallback').panelSize;
      else if (s.kind === 'Escalated' && ours('appeal', appealAdjudicator)) n += 2 * policy('appeal').appealPanelSize;
    }
    return n;
  }

  async work(): Promise<void> {
    try {
      await this.pass();
    } catch (e) {
      this.idlePasses++;
      throw e;
    }
  }

  private async pass(): Promise<void> {
    if (this.failed) await this.persisting;
    this.telemetry.invoked();
    this.tick();
    if (this.live) {
      await this.readClock(0).catch((e: unknown) => this.o.onError?.(new Error(`the chain's clock could not be read; the last reading stands: ${(e as Error).message}`)));
      const setupLeft = !this.ready();
      try {
        await this.setup();
        if (setupLeft) this.idlePasses = 0;
      } catch (e) {
        if (setupLeft) this.idlePasses++;
        this.o.onError?.(e as Error);
      }
      if (this.live.verified) await this.recoverLanes();
      if (this.live.verified) await this.syncChain();
      this.reopenDeals(this.live);
      if (!this.ready()) {
        if (this.live.verified && this.clockKnown()) await this.closeDue();
        await this.persist();
        await this.look();
        if (this.live.verified) await this.sendLost(this.live);
        return;
      }
    }
    const { panel } = this;
    for (const [role, a] of Object.entries(this.adjudicators) as [AdjudicatorRole, TestAdjudicator][]) {
      try {
        if (panel.live) {
          const policy = a.registration().policy;
          panel.allowLive = (await panel.budget.remaining()) >= (role === 'appeal' ? policy.appealPanelSize : policy.panelSize);
        }
        const r = await a.runOnce();
        for (const d of r.declined) this.declined.set(d.commitmentId, d.reason);
        for (const id of r.accepted) this.declined.delete(id);
        this.noteWaiting(a.address, r);
        await this.noteHeld(a.address, r);
        for (const x of r.refused) {
          const s = DECLINED_ON_TERMS.has(x.problem.type) ? this.chain.escrowState(x.commitmentId) : null;
          const role = s ? pendingTurnOf(s, a.address) : null;
          if (role) this.turnsDeclined.set(x.commitmentId, { role, detail: x.problem.detail });
        }
      } catch (e) {
        this.o.onError?.(e as Error);
      } finally {
        panel.allowLive = false;
      }
    }
    await panel.budget.flush();
    await this.verdicts?.sweep().catch((e) => this.o.onError?.(e as Error));
    const closed = this.live ? await this.closeDue() : false;
    await this.endHeld();
    const retiring = await this.retireDue();
    await this.persist();
    if ((await this.look()) || closed || retiring) this.stir();
    else this.idlePasses++;
    if (this.live?.verified) await this.sendLost(this.live);
    await this.flushTelemetry(false);
  }

  private noteWaiting(address: string, r: RunReport): void {
    const by = lc(address);
    const cured = new Set(r.cured.map((x) => x.commitmentId));
    const now = new Map([...r.refused.filter((x) => x.problem.type === 'adjudicator_unavailable').map((x) => [x.commitmentId, x.problem.detail] as const), ...r.cured.map((x) => [x.commitmentId, x.detail] as const)]);
    if (r.unavailable.length === 0) for (const [id, w] of this.waiting) if (w.by === by && !now.has(id)) this.waiting.delete(id);
    for (const [id, raw] of now) {
      const s = this.chain.escrowState(id);
      const role = s ? waitingRoleOf(s, by) : null;
      if (!s || !role) continue;
      this.declined.delete(id);
      const detail = waitingDetail(s, raw);
      const before = this.waiting.get(id);
      const cure = cured.has(id);
      if (!before || before.detail !== detail || before.by !== by) this.o.onError?.(new Error(cure ? `the ${role} adjudicator returned ${id} for cure: ${detail}` : `the ${role} adjudicator cannot act on ${id} yet: ${detail}`));
      this.waiting.set(id, { role, by, detail, kind: s.kind, ...(cure ? { cure } : {}) });
    }
    const lists = new Set(r.unavailable.map((u) => `${by}|${u.step}`));
    for (const u of r.unavailable) if (!this.listsDown.has(`${by}|${u.step}`)) this.o.onError?.(new Error(`adjudicator ${by}: ${u.problem.detail.slice(0, WAITING_DETAIL_MAX)}`));
    for (const k of this.listsDown) if (k.startsWith(`${by}|`) && !lists.has(k)) this.listsDown.delete(k);
    for (const k of lists) this.listsDown.add(k);
  }

  private async noteHeld(address: string, r: RunReport): Promise<void> {
    const by = lc(address);
    for (const h of r.held) {
      const s = this.chain.escrowState(h.commitmentId);
      if (!s || h.role === 'fallback' || (s.kind !== 'Delivered' && s.kind !== 'Escalated')) continue;
      const next: HeldReject = { role: h.role, by, until: h.until, kind: s.kind };
      const before = this.held.get(h.commitmentId);
      if (before && before.until === next.until && before.kind === next.kind && before.by === by) continue;
      if (!before) this.telemetry.heldReject('held');
      this.held.set(h.commitmentId, next);
      await this.telemetry.storage.put({ [`hr:${h.commitmentId}`]: next });
    }
  }

  private async finalOf(id: Hex32): Promise<{ state: FinalState; finalAt: Timestamp; source?: 'contract_stage' } | null> {
    const onChain = this.chain instanceof EvmSettlement ? this.chain.chainFinal(id) : null;
    if (onChain) return { state: onChain.state, finalAt: onChain.seenAt, source: 'contract_stage' };
    if (this.chain instanceof EvmSettlement && this.chain.behindStage(id)) return null;
    const s = this.chain.escrowState(id);
    if (!s || (s.kind !== 'Released' && s.kind !== 'Refunded' && s.kind !== 'Settled' && s.kind !== 'Expired')) return null;
    const finalAt = this.chain instanceof EvmSettlement ? (this.chain.finality(id)?.finalAt ?? null) : ((await this.chain.state(id))?.finalAt ?? null);
    return finalAt ? { state: s.kind, finalAt } : null;
  }

  private deletionOfUnknown(request: Request, node: number): Response | null {
    const id = /^\/v1\/commitments\/(0x[0-9a-fA-F]{64})\/deletion$/.exec(new URL(request.url).pathname)?.[1]?.toLowerCase() as Hex32 | undefined;
    if (request.method !== 'GET' || !id || this.chain.escrowState(id) || !this.live?.deleters) return null;
    const record = this.retirement.get(id, this.live.deleters[node]);
    return record ? new Response(JSON.stringify(record), { status: 200, headers: { 'content-type': 'application/json', ...ownHeaders() } }) : null;
  }

  private async deletedOffer(request: Request): Promise<Response | null> {
    const id = await request
      .clone()
      .json()
      .then((v: unknown) => {
        const b = v as { id?: unknown } | null;
        return typeof b?.id === 'string' && /^0x[0-9a-fA-F]{64}$/.test(b.id) ? (b.id.toLowerCase() as Hex32) : null;
      })
      .catch(() => null);
    const record = id ? this.retirement.get(id) : null;
    if (!id || !record || this.chain.escrowState(id)) return null;
    const detail = `Deal ${id} is ${record.finalState} and Crow deleted its readable content at ${record.deletedAt}, so this node does not take its offer again. The signed deletion record is at GET /v1/commitments/${id}/deletion (ADR-0058).`;
    const headers = ownHeaders();
    const body = { type: 'invalid_state', title: PROBLEMS.invalid_state.title, status: 409, detail, instance: `urn:holdback:request:${headers['request-id']}`, state: record.finalState };
    return new Response(JSON.stringify(body), { status: 409, headers: { 'content-type': 'application/problem+json', link: `<${PROBLEM_BASE}invalid_state>; rel="type"`, ...headers } });
  }

  private waitsForRepost(id: Hex32, final: string | undefined, now: number): boolean {
    if (!repostWaitOpen(final, this.live?.reopenedAt ?? null, now)) return false;
    return !this.retirement.has(id) && this.live!.evm.waitsForDelivery(id);
  }

  private async retireDue(): Promise<boolean> {
    let retired = 0;
    if (this.retirement.waitingFiles() > 0) {
      try {
        await this.retirement.sweepFiles();
      } catch (e) {
        this.o.onError?.(new Error(`the deletion of a shared reference file failed (${(e as Error).name}) and runs again on the next pass`));
      }
    }
    for (const id of [...this.toRetire]) {
      if (retired >= RETIRE_PER_PASS) return true;
      if ((this.unfinal.get(id) ?? 0) > this.now()) continue;
      const final = await this.finalOf(id);
      if (final && this.chain instanceof EvmSettlement && !(await this.forGood(id))) continue;
      this.toRetire.delete(id);
      this.unfinal.delete(id);
      if (!final) continue;
      try {
        await this.retirement.retire(id, final);
        retired++;
      } catch (e) {
        this.o.onError?.(new Error(`the deletion of ${id}'s readable content failed (${(e as Error).name}) and runs again when the world reopens`));
      }
    }
    return false;
  }

  private async forGood(id: Hex32): Promise<boolean> {
    const good = await (this.chain as EvmSettlement).settledForGood(id).catch((e: unknown) => {
      this.o.onError?.(new Error(`whether ${id} is final could not be read, so its readable content is kept for now: ${(e as Error).message}`));
      return false;
    });
    if (!good) {
      this.unfinal.set(id, this.now() + FINAL_CHECK_MS);
      const settled = (this.chain as EvmSettlement).chainFinal(id)?.seenAt ?? (this.chain as EvmSettlement).finality(id)?.settledAt;
      if (settled && this.now() - Date.parse(settled) > FINAL_LATE_MS && this.now() >= this.finalLateAt) {
        this.finalLateAt = this.now() + FINAL_LATE_MS;
        this.o.onError?.(new Error(`Ethereum has not made the block that settled ${id} at ${settled} final for over an hour: the deal's readable content is kept until it does`));
      }
    }
    return good;
  }

  private reopenDeals(l: LiveWorld): void {
    const { ids, next } = l.evm.reopenedSince(this.reopenedAt);
    this.reopenedAt = next;
    for (const id of ids) {
      this.commitments.add(id);
      this.toRetire.delete(id);
      this.unfinal.delete(id);
      for (const op of this.operators) op.reopen(id);
      this.o.onError?.(new Error(`the chain took back steps of ${id}; its record is set back to the contract's: ${l.evm.behindStage(id)?.stage ?? l.evm.escrowState(id)?.kind}`));
    }
  }

  private async sendLost(l: LiveWorld): Promise<void> {
    const lost = new Set([...l.sync.missing(0), ...l.evm.owedDeliveries().map((x) => x.id)]);
    for (const id of l.failed.keys()) if (!lost.has(id)) l.failed.delete(id);
    await this.resendMissing(l);
    await this.redeliver(l);
  }

  private async redeliver(l: LiveWorld): Promise<void> {
    const owed = l.evm.owedDeliveries();
    for (const id of l.redeliverAt.keys()) if (!owed.some((x) => x.id === id)) l.redeliverAt.delete(id);
    const at = (id: Hex32) => l.redeliverAt.get(id) ?? 0;
    for (const { id, since } of owed.filter((x) => this.now() >= at(x.id)).sort((a, b) => at(a.id) - at(b.id) || a.by - b.by)) {
      l.redeliverAt.set(id, this.now() + REDELIVER_EVERY_MS);
      let stuck = false;
      try {
        const hash = await l.evm.redeliver(id);
        if (hash) {
          l.failed.delete(id);
          this.o.onError?.(new Error(`the chain took back the delivery of ${id}; this operator sent the same signed delivery again: ${hash}`));
        }
      } catch (e) {
        stuck = e instanceof NotMined;
        l.failed.set(id, { since, error: resendError(e) });
        this.o.onError?.(new Error(`the chain took back the delivery of ${id}, and sending it again failed: ${(e as Error).message}`));
      }
      await this.persist();
      if (stuck) return;
    }
  }

  private async resendMissing(l: LiveWorld): Promise<void> {
    const missing = l.sync.missing(RESEND_AFTER_MS);
    for (const id of l.refusals.keys()) if (!missing.includes(id)) l.refusals.delete(id);
    for (const id of l.turns.by.keys()) if (!missing.includes(id)) l.turns.by.delete(id);
    for (const id of missing) if (!l.turns.by.has(id)) l.turns.by.set(id, { used: 0, last: l.turns.taken });
    for (const id of await this.resendOrder(l, missing)) {
      const before = l.refusals.get(id) ?? 0;
      l.refusals.set(id, 0);
      let stuck = false;
      try {
        const sent = await l.evm.resend(id);
        if (!sent.length) l.refusals.set(id, REFUSALS_IN_A_ROW);
        else l.failed.delete(id);
        if (sent.length) this.o.onError?.(new Error(`the chain took back ${sent.length === 1 ? 'a step' : `${sent.length} steps`} of ${id}; this operator sent the same signed message again: ${sent.join(', ')}`));
      } catch (e) {
        if (e instanceof ContractRefused) l.refusals.set(id, before + 1);
        stuck = e instanceof NotMined;
        l.failed.set(id, { since: l.sync.doubtedSince(id) ?? this.now(), error: resendError(e) });
        this.o.onError?.(new Error(`the chain took back a step of ${id}, and sending it again failed: ${(e as Error).message}`));
      }
      await this.persist();
      if (!stuck) continue;
      l.turns.by.set(id, { used: l.turns.by.get(id)!.used + 1, last: ++l.turns.taken });
      return;
    }
  }

  private async resendOrder(l: LiveWorld, missing: readonly Hex32[]): Promise<readonly Hex32[]> {
    if (missing.length < 2) return missing;
    const dueBy = new Map(await Promise.all(missing.map(async (id) => [id, await l.evm.lostStepDueBy(id).catch(() => 0)] as const)));
    const turn = (id: Hex32) => l.turns.by.get(id)!;
    const sooner = (a: Hex32, b: Hex32) => (dueBy.get(a)! < dueBy.get(b)! ? -1 : dueBy.get(a)! > dueBy.get(b)! ? 1 : 0);
    const order = [...missing].sort((a, b) => turn(a).used - turn(b).used || sooner(a, b));
    if (l.turns.taken % 2 === 0) return order;
    const [longest] = [...missing].sort((a, b) => turn(a).last - turn(b).last || sooner(a, b));
    return [longest!, ...order.filter((id) => id !== longest)];
  }

  private async endHeld(): Promise<void> {
    for (const [id, h] of this.held) {
      const end = heldRejectEnd(this.chain.escrowState(id), h);
      if (!end) continue;
      this.telemetry.heldReject(end);
      this.held.delete(id);
      try {
        await this.telemetry.storage.delete([`hr:${id}`]);
      } catch (e) {
        this.o.onError?.(e as Error);
      }
    }
  }

  private async closeDue(): Promise<boolean> {
    const l = this.live!;
    try {
      const r = await l.timeouts.run(l.sync.cursor ? BigInt(l.sync.cursor.block) : undefined);
      l.lastTimeouts = r;
      return r.sent.length > 0;
    } catch (e) {
      this.o.onError?.(e as Error);
      return false;
    }
  }

  lastTimeouts(): TimeoutReport | null {
    return this.live?.lastTimeouts ?? null;
  }

  async flushTelemetry(force = true): Promise<void> {
    try {
      await (force ? this.telemetry.flush(this.facts) : this.telemetry.maybeFlush(this.facts));
    } catch (e) {
      this.o.onError?.(e as Error);
    }
  }

  async fetch(request: Request, via: Via): Promise<Response> {
    const aside = this.live?.setAside ? await dealOfRequest(request) : undefined;
    const why = aside ? this.live?.setAside?.(aside) : undefined;
    if (why) return setAsideResponse(aside!, why);
    const offer = request.method === 'POST' && new URL(request.url).pathname === '/v1/commitments';
    const deleted = offer ? await this.deletedOffer(request) : this.deletionOfUnknown(request, via.node);
    if (deleted) return deleted;
    if (this.failed) await this.persisting;
    this.telemetry.invoked();
    this.tick();
    await this.readClockForRequest(request.method !== 'GET' && request.method !== 'HEAD');
    const op = this.operators[via.node]!;
    op.baseUrl = this.publicUrls[via.node] ?? via.origin;
    const response = await this.handlers[via.node]!(request, via.client);
    await this.persist();
    if (await this.look()) this.stir();
    await this.flushTelemetry(false);
    return response;
  }
}

async function registerOwn(
  store: RegistrationStore,
  domain: HoldbackDomain,
  key: `0x${string}`,
  body: Omit<RegisteredAdjudicator, 'registration'>,
  o: { label: string; start: Timestamp; now: Timestamp },
): Promise<void> {
  const served = (await store.get(body.address))?.record.registration;
  const lasts = (issuedAt: Timestamp) => Date.parse(issuedAt) + REGISTRATION_TTL_MS - Date.parse(o.now) > REGISTRATION_RENEW_MS;
  const issuedAt: Timestamp =
    served && served.bodyHash === registrationBodyHash(body) && lasts(served.issuedAt)
      ? served.issuedAt
      : !served && lasts(o.start)
        ? o.start
        : wholeSecond(Math.max(Date.parse(o.now), served ? Date.parse(served.issuedAt) + 1000 : 0));
  const envelope = { keyId: `${o.label}/${o.start}`, issuedAt, nonce: canonicalKeccak({ registration: o.label, start: o.start, issuedAt }), expiresAt: wholeSecond(Date.parse(issuedAt) + REGISTRATION_TTL_MS) };
  try {
    await register(store, await signRegistration(key, domain, body, envelope), { domain, now: o.now });
  } catch (e) {
    throw new Error(`${body.name}'s registration was refused: ${(e as Error).message}`);
  }
}

interface LiveWorld {
  reopenedAt: number | null;
  restoredAt: number | null;
  settlement: LiveSettlement;
  evm: EvmSettlement;
  events: PagedLog<SettlementEvent>;
  mandates: PagedLog<Mandate>;
  meta: Meta;
  verified: boolean;
  toppedUp: number;
  sync: ChainSync;
  refusals: Map<Hex32, number>;
  failed: Map<Hex32, { since: number; error: string }>;
  redeliverAt: Map<Hex32, number>;
  turns: { taken: number; by: Map<Hex32, { used: number; last: number }> };
  cursor: Cursor | null;
  lastSync?: SyncReport;
  openedAt: number;
  lastRecovery?: RecoverReport;
  timeouts: OperatorTimeouts;
  lastTimeouts?: TimeoutReport;
  setAside?: (id: Hex32) => string | undefined;
  deleters?: Address[];
}

interface FaucetLedger {
  admit(m: Mandate): Promise<Problem | null>;
  grant(address: Address, amount: bigint): Promise<{ tx?: string }>;
  balances(addresses: readonly Address[]): Promise<Record<Address, TokenAmount>>;
}

function ledgerOf(chain: SimChain | EvmSettlement, live: LiveChain | undefined): FaucetLedger {
  return {
    admit: (m) => chain.admit(m),
    balances: (a) => chain.balances(a),
    grant: async (address, amount) => {
      if (chain instanceof SimChain) {
        chain.faucet(address, amount);
        return {};
      }
      const mined = await live!.mint(address, amount);
      chain.forgetBalances([address]);
      return { tx: mined.hash };
    },
  };
}

function grantFrom(w: {
  storage: WorldStorage;
  ledger: FaucetLedger;
  club: ReturnType<typeof simClub>;
  principal: TestAccount;
  domain: HoldbackDomain;
  token: string;
  symbol: string;
  amount: bigint;
  maxAmount: bigint;
  windowSec: number;
  perClient: number;
  taggedGrantsPerDay: number;
  secret: string;
  now: () => number;
  live?: LiveWorld;
}): NonNullable<Registry['faucet']> {
  let prunedAt = 0;
  let counting: Promise<unknown> = Promise.resolve();
  const granting = new Set<string>();
  let today = { day: '', minted: 0 };
  return async (address, { client, amount = w.amount, paymentAddress = address, tag }): Promise<FaucetOutcome> => {
    if (amount > w.maxAmount) return { ok: false, problem: problem('invalid_terms', `amount ${amount} is above this faucet's cap of ${w.maxAmount} base units a grant (${tokenText(w.maxAmount.toString(), w.symbol)}; demo.faucet.maxGrant in discovery)`), field: 'amount' };
    const now = w.now();
    const windowMs = w.windowSec * 1000;
    const retryAfterSec = (at: number) => Math.max(1, Math.ceil((at - now) / 1000));
    const last = await w.storage.get<number>(`fa:${address}`);
    if (last !== undefined && now - last < windowMs) return { ok: false, problem: problem('rate_limited', `${address} was funded in the last ${w.windowSec} seconds; one grant per address per window`), retryAfterSec: retryAfterSec(last + windowMs) };
    const clientKey = `fc:${canonicalKeccak({ faucetClient: client, secret: w.secret }).slice(2, 34)}`;
    const step = counting.then(async (): Promise<FaucetOutcome | null> => {
      let c = await w.storage.get<{ start: number; count: number }>(clientKey);
      if (!c || now - c.start >= windowMs) c = { start: now, count: 0 };
      if (c.count >= w.perClient) return { ok: false, problem: problem('rate_limited', 'too many faucet grants from this client; retry later'), retryAfterSec: retryAfterSec(c.start + windowMs) };
      if (granting.has(address)) return { ok: false, problem: problem('rate_limited', `a grant to ${address} is in progress; one grant per address per window`), retryAfterSec: retryAfterSec(now + 15_000) };
      const taggedDay = `fgt:${new Date(now).toISOString().slice(0, 10)}`;
      const taggedSoFar = tag === undefined ? 0 : ((await w.storage.get<number>(taggedDay)) ?? 0);
      if (tag !== undefined && taggedSoFar >= w.taggedGrantsPerDay) {
        return { ok: false, problem: problem('rate_limited', `the faucet's ${w.taggedGrantsPerDay} grants for tagged requests today (UTC) are used (tags.limits in discovery); retry after 00:00 UTC. Untagged grants are not counted here`), retryAfterSec: secondsToUtcMidnight(now) };
      }
      c.count++;
      await w.storage.put({ [clientKey]: c, ...(tag === undefined ? {} : { [taggedDay]: taggedSoFar + 1 }) });
      granting.add(address);
      if (now - prunedAt >= windowMs) {
        prunedAt = now;
        try {
          const closed = [...(await w.storage.list<{ start: number }>({ prefix: 'fc:' })).entries()].filter(([k, v]) => k !== clientKey && now - v.start >= windowMs).map(([k]) => k);
          for (let i = 0; i < closed.length; i += 128) await w.storage.delete(closed.slice(i, i + 128));
        } catch {
          prunedAt = 0;
        }
      }
      return null;
    });
    counting = step.catch(() => undefined);
    const refused = await step;
    if (refused) return refused;
    try {
      return await grant(address, paymentAddress, amount, now, windowMs, retryAfterSec, tag !== undefined);
    } finally {
      granting.delete(address);
    }
  };

  async function grant(address: Address, payTo: Address, amount: bigint, now: number, windowMs: number, retryAfterSec: (at: number) => number, tagged: boolean): Promise<FaucetOutcome> {
    const scope = rebindToken(wideScope(['buyer', 'seller'], wholeSecond(now + 30 * 86_400_000)), TOKEN, w.token);
    const mandate = await mandateFor({ name: `${w.principal.label}`, key: w.principal.privateKey, address: w.principal.address }, address, w.club.id, scope, wholeSecond(now), w.domain);
    const p = await w.ledger.admit(mandate);
    if (p) return { ok: false, problem: p };
    let tx: string | undefined;
    const held = BigInt((await w.ledger.balances([payTo]))[payTo]?.amount ?? '0');
    if (!w.live || held < amount) {
      const day = `fm:${new Date(now).toISOString().slice(0, 10)}`;
      const counted = w.live !== undefined && !tagged;
      if (counted) {
        if (today.day !== day) {
          const stored = (await w.storage.get<number>(day)) ?? 0;
          if (today.day !== day) today = { day, minted: stored };
        }
        if (today.minted >= FAUCET_MINTS_PER_DAY) return { ok: false, problem: problem('rate_limited', `the faucet's ${FAUCET_MINTS_PER_DAY} mints for today (UTC) are spent; ${w.symbol} on this chain is open-mint, so you can also mint it yourself`), retryAfterSec: retryAfterSec(Date.parse(`${day.slice(3)}T00:00:00Z`) + 86_400_000) };
        today.minted++;
      }
      await w.storage.put({ [`fa:${address}`]: now, ...(counted ? { [day]: today.minted } : {}) });
      try {
        tx = (await w.ledger.grant(payTo, amount)).tx;
      } catch (e) {
        await w.storage.put({ [`fa:${address}`]: 0 });
        if (e instanceof RelayRefused) return { ok: false, problem: problem('relay_refused', `the faucet cannot mint now: ${e.message}`) };
        throw e;
      }
    } else {
      await w.storage.put({ [`fa:${address}`]: now });
    }
    return {
      ok: true,
      grant: {
        clubId: w.club.id,
        granted: { token: w.token, amount: tx || !w.live ? amount.toString() : '0' } as TokenAmount,
        balance: (await w.ledger.balances([payTo]))[payTo]!,
        mandate: { ...mandate, mandateHash: canonicalKeccak(mandate) as Hex32 },
        nextGrantAfter: wholeSecond(now + windowMs),
        notice: w.live
          ? `TEST TOKENS ONLY: ${w.symbol} on ${w.live ? networkOf(w.live.settlement.chain.chainId).text.short : 'Sepolia'} is an open-mint test token with no value, not Circle's USDC${tx ? `; minted in ${tx}` : '; this address already held the amount asked, so nothing was minted'}. The mandate is signed by the demo club's own test principal, held by this demo.`
          : "TEST TOKENS ONLY: tUSD on SimChain has no value. The mandate is signed by the demo club's own test principal, held by this demo.",
      },
    };
  }
}

function feedbackFrom(o: PublicWorldOptions, requestLog: NonNullable<FeedbackOptions['requestLog']>): FeedbackOptions | undefined {
  if (!o.feedbackStore) return undefined;
  const key = o.env['FEEDBACK_ENCRYPTION_PUBLIC_KEY'];
  if (key) decodePublicKey(key);
  return { store: o.feedbackStore, requestLog, limiter: new ReportLimiter(), ...(key ? { encryptionPublicKey: key } : {}) };
}

const DECIMAL = /^(0|[1-9][0-9]{0,77})$/;

export type WorldDemoFacts = DemoFacts & {
  faucet: DemoFacts['faucet'] & { mintsPerDay?: number };
  build: { commit: string | null; deployedAt: string | null };
  limits: { client: string; floodCeiling: { limit: number; windowSec: number }; fundedDealsPerDay: number; ciphertextBytesPerDay: number; day: 'UTC' };
  relayer?: { fundingLane: string; dealLanes: string[]; lowLanes?: string[]; failing?: FailingResend[] };
};

export function buildCommit(env: Readonly<Record<string, string | undefined>>): string | null {
  const c = String(env['BUILD_COMMIT'] ?? '').trim().toLowerCase();
  return /^[0-9a-f]{40}$/.test(c) ? c : null;
}

export interface FailingResend {
  commitmentId: Hex32;
  since: string;
  error: string;
}

function relayerTrouble(l: LiveWorld, now: number): { lowLanes?: string[]; failing?: FailingResend[] } {
  const low = l.settlement.chain.lowLanes().map(lc);
  const failing = [...l.failed].filter(([, f]) => now - f.since >= FAILING_FOR_MS).map(([commitmentId, f]) => ({ commitmentId, since: new Date(f.since).toISOString(), error: f.error }));
  return { ...(low.length ? { lowLanes: low } : {}), ...(failing.length ? { failing } : {}) };
}

export function resendError(e: unknown): string {
  const said = String((e as Error | undefined)?.message ?? e);
  if (e instanceof NotMined) return 'sent, but it does not land';
  if (/short of test ETH|too little test ETH|insufficient funds|exceeds the balance/i.test(said)) return 'the relayer is short of ETH for gas';
  if (e instanceof RelayRefused) return 'the relayer refuses to send';
  if (/another contract/.test(said)) return 'it went through another contract and cannot be sent again';
  if (/landed and reverted/.test(said)) return 'it landed and reverted';
  if (e instanceof ContractRefused) return 'the contract refuses it';
  return 'the node gives no usable answer';
}

export function relayerFacts(chain: { funding: string; lanes: readonly { address: string }[] }): { fundingLane: string; dealLanes: string[] } {
  return { fundingLane: lc(chain.funding), dealLanes: chain.lanes.slice(1).map((a) => lc(a.address)) };
}

export function operatorFeeFromEnv(env: Readonly<Record<string, string | undefined>>, to: Address, token: string = TOKEN, gas?: string): OperatorFeeSchedule | undefined {
  const bps = env['OPERATOR_FEE_BPS'];
  const min = env['OPERATOR_FEE_MIN'];
  const max = env['OPERATOR_FEE_MAX'];
  if (bps === undefined && min === undefined) return undefined;
  if (bps === undefined || !/^(0|[1-9][0-9]{0,4})$/.test(bps) || Number(bps) > 10_000) throw new Error(`OPERATOR_FEE_BPS must be whole basis points from 0 to 10000, got ${JSON.stringify(bps)}`);
  if (min === undefined || !DECIMAL.test(min)) throw new Error(`OPERATOR_FEE_MIN must be base units as a decimal string (0.01 tUSD is "10000"), got ${JSON.stringify(min)}`);
  if (max !== undefined && max !== '' && !DECIMAL.test(max)) throw new Error(`OPERATOR_FEE_MAX must be base units as a decimal string, or unset, got ${JSON.stringify(max)}`);
  if (gas !== undefined && !DECIMAL.test(gas)) throw new Error(`OPERATOR_FEE_GAS must be base units as a decimal string (4.70 tUSDC is "4700000"), got ${JSON.stringify(gas)}`);
  const floor = gas === undefined ? min : (BigInt(min) + BigInt(gas)).toString();
  return { to, token, bps: Number(bps), min: floor, max: max === undefined || max === '' ? null : max, appliesAt: 'agree-and-fund', refundable: false };
}

const tokenText = (base: string, symbol: string): string => {
  const v = BigInt(base);
  const frac = (v % TUSD).toString().padStart(6, '0').replace(/0+$/, '');
  return `${v / TUSD}${frac ? `.${frac}` : ''} ${symbol}`;
};

export function notesFor(
  clubId: string,
  minWindowSec: number,
  faucet: { amount: bigint; maxAmount: bigint; windowSec: number },
  panel?: Pick<PanelConfig, 'live' | 'closed' | 'missing' | 'registry' | 'budget'>,
  fee?: OperatorFeeSchedule,
  chain?: { chainId: number; rules: string; token: string; symbol: string; funding: string; explorer: string; gas?: string | undefined },
): string[] {
  const symbol = chain?.symbol ?? TOKEN;
  const net = networkOf(chain?.chainId ?? 11155111).text;
  const amount = (base: string) => tokenText(base, symbol);
  const gas = chain?.gas && chain.gas !== '0' ? chain.gas : undefined;
  const gasText = gas && fee ? ` That minimum is ${amount(gas)} for the gas these nodes pay for a deal's transactions on Sepolia (about 1.56 million gas, measured, at Sepolia's 1 gwei median tip, priced at this demo's fixed, fictional rate of 3,000 ${symbol} per test ETH) plus ${amount((BigInt(fee.min) - BigInt(gas)).toString())} for relaying; the quote is fixed per deal, whether the deal needs fewer transactions or more.` : '';
  const feeNote = fee
    ? fee.bps === 0 && fee.min === '0'
      ? `Operator fee: published at 0 (fees.operator in /v1/status): these nodes relay a funded agreement free for now. When it is switched on, POST /v1/prepare/agree-and-fund adds a third signature (slot operatorFee.signature), paid to ${fee.to}, outside the hold and not refunded.`
      : `Operator fee: these nodes charge an operator fee of ${fee.bps} bp of the price, at least ${amount(fee.min)}${fee.max === null ? '' : `, at most ${amount(fee.max)}`}, rounded up, paid by the buyer to ${fee.to} with the funded agreement: POST /v1/prepare/agree-and-fund returns a third signature (slot operatorFee.signature). It is a separate transfer, never part of the hold, and not refunded. A funded agree without it gets 402 payment_required; reads, prepare, the faucet, deliveries and direct submission to the settlement layer are free (ADR-0023).${gasText}${gas ? ' Submitting directly to the contract, you pay your own gas and no fee to these nodes.' : ''}`
    : undefined;
  const judges = panel?.closed
    ? `Adjudicators: three test adjudicators run by this demo, listed by role under demo.adjudicators in this discovery document. Deterministic checks are real. Judge panels are unavailable: the live judge models are not all configured (missing: ${panel.missing.join(', ')}; demo.judges.missing), so Crow's adjudicators decline deals that can need a panel (a rubric, or an optional check; reason judges_unconfigured:) and never judge with a scripted stand-in. Use template "checks-only" with required checks.`
    : panel?.live
    ? `Adjudicators: three test adjudicators run by this demo, listed by role under demo.adjudicators in this discovery document. Deterministic checks are real. Rubric deals get a live judge panel: pinned models from two families, Anthropic and DeepSeek (${panel.registry.active.map((e) => e.model).join(', ')}; registry ${LIVE_DEFAULT_REGISTRY}, not calibrated). At most ${panel.budget.perDay} live judge calls a day across this demo (UTC; demo.judges shows today's count). Past that, Crow's adjudicators decline new deals that can need a panel (a rubric, or an optional check) until the next UTC day (demo.judges.judgedDeals.resumesAt), and one already open escalates and, unless a panel can run before its deadline, ends in the default outcome, never on a scripted verdict. DeepSeek's model names are provider aliases that can change underneath.`
    : 'Adjudicators: three test adjudicators run by this demo, listed by role under demo.adjudicators in this discovery document. Deterministic checks are real. Judge panels are scripted fake judges (no model runs; verdicts start "[fake judge, no model ran]"), so use template "checks-only" for real acceptance.';
  const settlement = chain
    ? [
        `Public demo node. TEST TOKENS ONLY: deals settle on ${net.title} (chain id ${chain.chainId}) in ${symbol}, Crow Test USDC (${chain.token}): an open-mint test token with USDC's interface and no value, not Circle's USDC. No real money moves, and none can be deposited or withdrawn.`,
        `The money in every funded deal is held by the HoldbackRules contract ${chain.rules} through Coinbase Commerce Payments' AuthCaptureEscrow: check it at ${chain.explorer}/address/${chain.rules}. Events of on-chain steps carry the transaction hash in payload.tx (${chain.explorer}/tx/<hash>).`,
        `${net.pace} These nodes pay the gas from their own relayer keys (funded from ${chain.funding}); they relay the messages you sign and never sign for you.`,
        'Both demo operator nodes are one program in one Cloudflare Durable Object behind two addresses: reading both catches a lying front end, not a lying index. The offer, the adjudicator acceptance and the agreement stay off chain until agreeAndFund checks all three on chain.',
      ]
    : [
        'Public demo node. TEST TOKENS ONLY: tUSD on SimChain (chain id 31337) has no value; no real money moves, and none can be deposited or withdrawn.',
        'Both demo operator nodes serve one shared simulated settlement layer (SimChain) held in one Cloudflare Durable Object. Each node signs receipts with its own key, but they are not independent operators: independent nodes need testnet contracts (Phase 2).',
      ];
  return [
    ...settlement,
    `Get test tokens: POST /v1/faucet {"address": "0x..."} with an Idempotency-Key header grants ${amount(faucet.amount.toString())} and a mandate in club ${clubId}, once per address per ${faucet.windowSec} seconds. To fund a larger test deal, add "amount" in base units, up to ${faucet.maxAmount} (${amount(faucet.maxAmount.toString())}): the price plus the adjudication fee plus the operator fee. Make your own keys: no route here ever returns a secret key.`,
    `The faucet mandate is signed by the demo club's own test principal, which this demo holds; it lets your address act as buyer or seller in ${clubId}.`,
    judges,
    'Disclosure: at "private" the deliverable, the checks and the rubric reach these nodes only as ciphertext, sealed to the buyer, the seller and the three adjudicators the terms name; everyone else reads the projection. Amounts, addresses, deadlines and outcomes are public at every level. At "public" anyone reads the terms until the deal ends. The work itself is encrypted at every level.',
    `Settlement time is the wall clock. Club ${clubId} allows windows from ${minWindowSec} seconds: timing {"judgeWithinSec": ${minWindowSec}, "fallbackWithinSec": ${minWindowSec}, "appealWindowSec": 0, "appealDecideSec": ${minWindowSec}} completes a deal in a few minutes.`,
    ...(feeNote ? [feeNote] : []),
    'Request log: these nodes keep one line per request for seven days (Request-Id, time, node, method, route template, status, problem type, timing), never a body, a header value, an IP address, or the addresses and IDs in the path. Quote the Request-Id of a failed request when you report it.',
    ...(chain
      ? [
          `Fallback and appeal adjudicators decide on ${net.short}: their panels are seeded from a drand quicknet round that settlement fixes (the first round published at or after judgeBy plus the rules contract's beacon margin for the fallback, and the first published more than the margin after an escalation for the appeal adjudicator; 29 s on ${net.short}, ADR-0032), and the rules contract verifies the round's BLS signature. The demo's adjudicators wake when that round is public. If no drand relay answers before a deadline, nothing stands in: a deal the fallback cannot decide, or an escalation that is not decided, takes its default outcome.`,
          `The operators' view is kept across deploys. It starts over only when the settlement contracts are redeployed; what happened on ${net.short} stays there. Keep your own copy of the terms you signed.`,
        ]
      : ['State is journaled and replayed after a restart, but this is a demo: it may be reset at any time.']),
  ];
}
