import {
  canonicalKeccak,
  parseAdjudicator,
  parseJudgment,
  type AdjudicatorPolicy,
  type AdjudicatorRegistration,
  type Address,
  type Base64Url,
  type DecisionOutcome,
  type Hex32,
  type Judgment,
} from '@holdback/core';
import { Adjudicator, defaultPolicy, loadRegistryFile, policyHashOf, SettlementAdapter } from '@holdback/adjudicator';
import { fakeProvider, type FakeScript, type JudgeProvider, type JudgeRequest, type LoadedRegistry } from '@holdback/judgment';
import { POOL_TERMS } from '@holdback/operator';
import { join } from 'node:path';
import { keccak256, stringToBytes } from 'viem';
import { BENCH_A, BENCH_B, BENCH_C, PROFILES, SWIFTLINE, type BenchProfile } from './cast.js';
import { keyedRandom, type AgentKeys } from './keys.js';

const BENCHES = [BENCH_A, BENCH_B, BENCH_C];
import { DOMAIN, REPO_ROOT, TUSD, type DemoWorld } from './world.js';

export const REGISTRY_FILE = join(REPO_ROOT, 'config/judges.yaml');
export const REGISTRY_URI = 'file:///config/judges.yaml';

let liveJudging: { registry: LoadedRegistry; registryUri: string; provider: JudgeProvider } | undefined;
export function useLiveJudges(live: { registry: LoadedRegistry; registryUri: string; provider: JudgeProvider } | undefined): void {
  liveJudging = live;
}
export const liveJudgesInUse = (): boolean => liveJudging !== undefined;
const registryUri = () => liveJudging?.registryUri ?? REGISTRY_URI;

export interface JudgeReport {
  commitmentId: Hex32;
  outcome: DecisionOutcome;
  record: Judgment;
  requests: JudgeRequest[];
  via: 'direct';
  timing?: JudgingTime;
}

export interface JudgingTime {
  startedAt: number;
  fetchedAt?: number;
  panel?: { startedAt: number; endedAt: number };
  publishedAt?: number;
  endedAt: number;
}

const judgingTimes = new Map<Hex32, JudgingTime>();

export function takeJudgingTime(commitmentId: Hex32): JudgingTime | undefined {
  const t = judgingTimes.get(commitmentId);
  judgingTimes.delete(commitmentId);
  return t;
}

export function clearJudgingTimes(): void {
  judgingTimes.clear();
}

export interface AdjudicatorSeam {
  readonly name: string;
  readonly keys: { address: Address; encryptionPublicKey: Base64Url };
  readonly policy: AdjudicatorPolicy;
  readonly policyHash: Hex32;
  readonly registryHash: Hex32;
  acceptOffers(): Promise<Hex32[]>;
  judge(commitmentId: Hex32): Promise<JudgeReport>;
}

export interface Listing {
  address: Address;
  document: Record<string, unknown>;
  profile?: BenchProfile;
}

export class BenchDirectory {
  readonly registrations = new Map<string, AdjudicatorRegistration>();
  readonly records = new Map<Hex32, Judgment>();
  private readonly posted = new Map<string, { document: Record<string, unknown>; profile?: BenchProfile }>();
  readonly adapter: SettlementAdapter;
  readonly marks: { fetchedAt?: number; publishedAt?: number } = {};

  constructor(readonly world: DemoWorld) {
    this.adapter = new SettlementAdapter({
      chain: world.chain,
      store: {
        ciphertext: async (uri) => {
          const id = uri.replace(/^mem:\/\/ciphertext\//, '');
          const bytes = await world.store.get(id as `sha256:${string}`);
          this.marks.fetchedAt = performance.now();
          return bytes;
        },
        publishRecord: async (record) => {
          const parsed = parseJudgment(record);
          if (!parsed.ok) throw new Error(`judgment record: ${parsed.error.detail}`);
          this.records.set(record.recordHash, record);
          this.marks.publishedAt = performance.now();
          return `mem://records/${record.recordHash}`;
        },
      },
      registration: async (a) => this.registration(a),
    });
  }

  registration(address: Address): AdjudicatorRegistration | null {
    const base = this.registrations.get(address.toLowerCase());
    if (!base) return null;
    const p = this.world.chain.pool(address);
    const amount = (v: bigint) => ({ token: 'tUSD', amount: v.toString() }) as AdjudicatorRegistration['fee']['min'];
    return { ...base, pool: { junior: amount(p.junior), senior: amount(p.senior), reserved: amount(p.reserved), terms: { ...POOL_TERMS } } };
  }

  register(r: AdjudicatorRegistration, profile?: BenchProfile): void {
    const parsed = parseAdjudicator(r);
    if (!parsed.ok) throw new Error(`registration for ${r.name}: ${parsed.error.detail}`);
    this.registrations.set(r.address.toLowerCase(), r);
    this.publish(r as unknown as Record<string, unknown> & { address: Address }, profile);
  }

  publish(document: Record<string, unknown> & { address: Address }, profile?: BenchProfile): void {
    this.posted.set(document.address.toLowerCase(), { document, ...(profile ? { profile } : {}) });
  }

  listings(): Listing[] {
    const amount = (v: bigint) => ({ token: 'tUSD', amount: v.toString() });
    return [...this.posted.values()].map(({ document, profile }) => {
      const address = (document.address as string).toLowerCase() as Address;
      const p = this.world.chain.pool(address);
      const pool = { junior: amount(p.junior), senior: amount(p.senior), reserved: amount(p.reserved), terms: { ...POOL_TERMS } };
      return { address, document: { ...document, pool }, ...(profile ? { profile } : {}) };
    });
  }
}

export const SWIFTLINE_FEE = 20n * TUSD;

export function publishSwiftline(directory: BenchDirectory, keys: AgentKeys): void {
  const policy = defaultPolicy(`${SWIFTLINE.label}/p1`, {
    panelSize: 1,
    appealPanelSize: 1,
    minFamilies: 1,
    minFamiliesAppeal: 1,
    minValid: 1,
    minValidAppeal: 1,
    acceptSupermajority: { numerator: 1, denominator: 1 },
    rejectSupermajority: { numerator: 1, denominator: 1 },
  });
  directory.publish(
    {
      address: keys.address.toLowerCase() as Address,
      name: SWIFTLINE.name,
      encryptionPublicKey: keys.encryptionPublicKey,
      affiliations: [],
      policy,
      registry: { hash: demoRegistry().hash, uri: registryUri() },
      policyHash: policyHashOf(policy),
      fee: { min: { token: 'tUSD', amount: SWIFTLINE_FEE.toString() } },
      status: 'active',
      poolTermsHash: canonicalKeccak(POOL_TERMS),
    },
    PROFILES[SWIFTLINE.label],
  );
}

let registryCache: LoadedRegistry | undefined;
export function demoRegistry(): LoadedRegistry {
  if (liveJudging) return liveJudging.registry;
  if (!registryCache) {
    const r = loadRegistryFile(REGISTRY_FILE);
    if (!r.ok) throw new Error(`config/judges.yaml: ${r.error.detail}`);
    registryCache = r.value;
  }
  return registryCache;
}

export class ServiceBench implements AdjudicatorSeam {
  readonly service: Adjudicator;
  readonly policy: AdjudicatorPolicy;
  readonly policyHash: Hex32;
  readonly registryHash: Hex32;
  readonly requests: JudgeRequest[] = [];
  private readonly calls: { startedAt: number; endedAt?: number }[] = [];

  constructor(
    readonly agent: AgentKeys,
    private readonly directory: BenchDirectory,
    options: { judges?: FakeScript; provider?: JudgeProvider; trustedAdjudicators?: readonly Address[] } = {},
  ) {
    const registry = demoRegistry();
    this.policy = defaultPolicy(`${agent.name}/p1`);
    this.policyHash = policyHashOf(this.policy);
    this.registryHash = registry.hash;
    const inner = liveJudging?.provider ?? options.provider ?? fakeProvider(options.judges ?? {});
    this.service = new Adjudicator({
      address: agent.address,
      name: BENCHES.find((b) => b.label === agent.name)?.name ?? agent.name,
      signingKey: agent.signingKey,
      encryptionSecretKey: agent.encryption.secretKey,
      seedSecret: keccak256(stringToBytes(`${agent.signingKey}/seed-secret`)),
      random: keyedRandom(keccak256(stringToBytes(`${agent.signingKey}/notes`))),
      policy: this.policy,
      registry,
      registryUri: registryUri(),
      fee: { min: { token: 'tUSD', amount: (50n * TUSD).toString() } as AdjudicatorRegistration['fee']['min'] },
      domain: DOMAIN,
      provider: {
        complete: async (r) => {
          const call: { startedAt: number; endedAt?: number } = { startedAt: performance.now() };
          this.requests.push(r);
          this.calls.push(call);
          try {
            return await inner.complete(r);
          } finally {
            call.endedAt = performance.now();
          }
        },
      },
      settlement: directory.adapter,
      ...(options.trustedAdjudicators ? { trustedAdjudicators: options.trustedAdjudicators } : {}),
    });
    directory.register({
      ...this.service.registration(),
      pool: { junior: { token: 'tUSD', amount: '0' }, senior: { token: 'tUSD', amount: '0' }, reserved: { token: 'tUSD', amount: '0' }, terms: { ...POOL_TERMS } },
      poolTermsHash: canonicalKeccak(POOL_TERMS),
      status: 'active',
    } as AdjudicatorRegistration, PROFILES[agent.name]);
  }

  get name(): string {
    return BENCHES.find((b) => b.label === this.agent.name)?.name ?? this.agent.name;
  }

  get keys() {
    return this.agent;
  }

  async acceptOffers(): Promise<Hex32[]> {
    const r = await this.service.runOnce();
    if (r.declined.length) throw new Error(`${this.name} declined: ${r.declined.map((d) => d.reason).join('; ')}`);
    return r.accepted;
  }

  async judge(commitmentId: Hex32): Promise<JudgeReport> {
    const before = this.requests.length;
    const startedAt = performance.now();
    const r = await this.service.runOnce();
    const endedAt = performance.now();
    const calls = this.calls.slice(before);
    const within = (m: number | undefined) => (m !== undefined && m >= startedAt && m <= endedAt ? m : undefined);
    const fetchedAt = within(this.directory.marks.fetchedAt);
    const publishedAt = within(this.directory.marks.publishedAt);
    const timing: JudgingTime = {
      startedAt,
      ...(fetchedAt === undefined ? {} : { fetchedAt }),
      ...(calls.length ? { panel: { startedAt: Math.min(...calls.map((c) => c.startedAt)), endedAt: Math.max(...calls.map((c) => c.endedAt ?? endedAt)) } } : {}),
      ...(publishedAt === undefined ? {} : { publishedAt }),
      endedAt,
    };
    const refused = r.refused.find((x) => x.commitmentId === commitmentId);
    if (refused) throw new Error(`${this.name} refused ${commitmentId}: ${refused.problem.type}: ${refused.problem.detail}`);
    const decided = r.decided.find((x) => x.commitmentId === commitmentId);
    if (!decided) throw new Error(`${this.name} had nothing to decide for ${commitmentId}`);
    const record = [...this.directory.records.values()].filter((x) => x.commitmentId === commitmentId && x.adjudicator.toLowerCase() === this.agent.address.toLowerCase()).at(-1);
    if (!record) throw new Error(`${this.name} decided ${commitmentId} without publishing a record`);
    judgingTimes.set(commitmentId, timing);
    return { commitmentId, outcome: decided.outcome, record, requests: this.requests.slice(before), via: 'direct', timing };
  }
}
