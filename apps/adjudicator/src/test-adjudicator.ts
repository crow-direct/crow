import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPruned, type AdjudicatorPolicy, type AdjudicatorRegistration, type AdjudicatorRole, type Address, type AnyCommitment, type Commitment, type EscrowState, type Hex32, type HoldbackDomain, type Timestamp, type Sha256, type TokenAmount } from '@holdback/core';
import { fakeProvider, type FakeScript, type JudgeProvider, type LoadedRegistry } from '@holdback/judgment';
import { keccak256, stringToBytes, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { defaultPolicy, type KeptPolicies } from './policy.js';
import type { RandomnessSource } from './randomness.js';
import { loadRegistryFile } from './registry-file.js';
import { Adjudicator, type AdjudicatorConfig, type DealKeyStore, type JudgedStore, type KeptRegistry, type RunReport } from './service.js';
import { SettlementAdapter, type ContentStore, type SettlementReads } from './simchain-adapter.js';

export const FAKE_JUDGE_MARK = '[fake judge, no model ran]';
export const FAIL_MARKER = 'FAIL-ME';

export function markerFake(script: FakeScript = {}, marker = FAIL_MARKER): JudgeProvider {
  const normal = fakeProvider(script);
  return {
    complete: (req) => (req.user.includes(marker) ? fakeProvider({ [req.judgeId]: 'fail' }).complete(req) : normal.complete(req)),
  };
}

const mark = (text: unknown, max: number): unknown => (typeof text === 'string' && !text.startsWith(FAKE_JUDGE_MARK) ? `${FAKE_JUDGE_MARK} ${text}`.slice(0, max) : text);

export const PLACEHOLDER_MODEL_PREFIX = 'placeholder-';

export function markedFake(inner: JudgeProvider): JudgeProvider {
  return {
    async complete(req) {
      const res = await inner.complete(req);
      if (res.kind !== 'ok') return res;
      let v: Record<string, unknown>;
      try {
        v = JSON.parse(res.text) as Record<string, unknown>;
      } catch {
        return res;
      }
      if (v === null || typeof v !== 'object' || !Object.hasOwn(v, 'rationale')) return res;
      const criteria = Array.isArray(v['criteria']) ? (v['criteria'] as Array<Record<string, unknown>>).map((c) => ({ ...c, evidence: mark(c['evidence'], 300) })) : v['criteria'];
      return { ...res, text: JSON.stringify({ ...v, criteria, rationale: mark(v['rationale'], 600) }) };
    },
  };
}

function repoRegistry(file: string): LoadedRegistry {
  let dir = dirname(fileURLToPath(import.meta.url));
  while (!existsSync(join(dir, file))) {
    const up = dirname(dir);
    if (up === dir) throw new Error(`${file} not found above the adjudicator package`);
    dir = up;
  }
  const r = loadRegistryFile(join(dir, file));
  if (!r.ok) throw new Error(`${file}: ${r.error.detail}`);
  return r.value;
}

export const placeholderRegistry = (): LoadedRegistry => repoRegistry('config/judges.yaml');

export const LIVE_REGISTRY_URI = 'file:///config/judges-live.yaml';
export const liveRegistry = (): LoadedRegistry => repoRegistry('config/judges-live.yaml');

export const LIVE_REGISTRY_2_URI = 'file:///config/judges-live-2.yaml';
export const liveRegistry2 = (): LoadedRegistry => repoRegistry('config/judges-live-2.yaml');

export interface TestAdjudicatorOptions {
  name: string;
  label: string;
  signingKey: Hex;
  encryptionSecretKey: Uint8Array;
  chain: SettlementReads;
  store: ContentStore;
  registration(address: Address): Promise<AdjudicatorRegistration | null>;
  policy?(hash: Hex32): Promise<AdjudicatorPolicy | null>;
  domain: HoldbackDomain;
  fee: TokenAmount;
  judges?: FakeScript;
  registry?: LoadedRegistry;
  registryUri?: string;
  kept?: KeptPolicies;
  keptRegistries?: ReadonlyArray<KeptRegistry>;
  provider?: JudgeProvider;
  offerGate?: AdjudicatorConfig['offerGate'];
  acceptLimit?: AdjudicatorConfig['acceptLimit'];
  judgeGate?: AdjudicatorConfig['judgeGate'];
  trustedAdjudicators?: readonly Address[];
  drand?: RandomnessSource;
  judgedStore?: JudgedStore;
  dealKeys?: DealKeyStore;
  lastRestore?: () => Timestamp | undefined;
  files?: AdjudicatorConfig['files'];
}

export interface TestAdjudicator {
  readonly address: Address;
  readonly service: Adjudicator;
  readonly settlement: SettlementAdapter;
  registration(): ReturnType<Adjudicator['registration']>;
  runOnce(): Promise<RunReport>;
}

export function declinesOf(adjudicators: () => readonly TestAdjudicator[]) {
  return async (address: Address, role: AdjudicatorRole, commitment: AnyCommitment): Promise<string | null | undefined> => {
    const a = adjudicators().find((x) => x.address === address.toLowerCase());
    if (!a) return undefined;
    try {
      return (await a.service.declines(commitment as Commitment, role))?.detail ?? null;
    } catch {
      return null;
    }
  };
}

const UNSIGNED = `0x${'00'.repeat(65)}`;

export function takesFilesOf(adjudicators: () => readonly TestAdjudicator[]) {
  const known = new WeakMap<object, boolean>();
  return async (s: EscrowState): Promise<boolean> => {
    if (isPruned(s.terms)) return false;
    const had = known.get(s.terms);
    if (had !== undefined) return had;
    const { adjudicator, fallbackAdjudicator, appealAdjudicator } = s.terms.adjudication;
    const ours = adjudicators().filter((x) => [adjudicator, fallbackAdjudicator, appealAdjudicator].some((a) => a.toLowerCase() === x.address));
    let takes: boolean | null = null;
    for (const a of ours) takes ??= await a.service.takesFiles({ ...s.terms, id: s.id, signatures: { seller: UNSIGNED } } as Commitment).catch(() => null);
    known.set(s.terms, takes ?? false);
    return takes ?? false;
  };
}

export function filesNamedOf(adjudicators: () => readonly TestAdjudicator[]) {
  const known = new WeakMap<object, readonly Sha256[] | null>();
  return async (id: Hex32, s: EscrowState): Promise<readonly Sha256[] | null> => {
    if (isPruned(s.terms)) return [];
    const had = known.get(s.terms);
    if (had !== undefined) return had;
    const { adjudicator, fallbackAdjudicator, appealAdjudicator } = s.terms.adjudication;
    const named = [adjudicator, fallbackAdjudicator, appealAdjudicator].map((address) => adjudicators().find((x) => x.address === address.toLowerCase()));
    let files: readonly Sha256[] | null = null;
    for (const a of named) files ??= (await a?.service.filesNamed({ ...s.terms, id, signatures: { seller: UNSIGNED } } as Commitment).catch(() => null)) ?? null;
    if (files === null && named.every((a) => a !== undefined)) files = [];
    known.set(s.terms, files);
    return files;
  };
}

export function testAdjudicator(o: TestAdjudicatorOptions): TestAdjudicator {
  const address = privateKeyToAccount(o.signingKey).address.toLowerCase() as Address;
  const registry = o.registry ?? placeholderRegistry();
  const settlement = new SettlementAdapter({ chain: o.chain, store: o.store, registration: o.registration, ...(o.policy ? { policy: o.policy } : {}), ...(o.drand ? { drand: o.drand } : {}) });
  const service = new Adjudicator({
    address,
    name: o.name,
    signingKey: o.signingKey,
    encryptionSecretKey: o.encryptionSecretKey,
    seedSecret: keccak256(stringToBytes(`${o.signingKey}/seed-secret`)) as Hex32,
    policy: defaultPolicy(`${o.label}/p1`),
    registry,
    registryUri: o.registryUri ?? 'file:///config/judges.yaml',
    ...(o.keptRegistries ? { keptRegistries: o.keptRegistries } : {}),
    ...(o.kept ? { kept: o.kept } : {}),
    fee: { min: o.fee },
    domain: o.domain,
    provider: o.provider ?? markedFake(markerFake(o.judges ?? {})),
    settlement,
    ...(o.offerGate ? { offerGate: o.offerGate } : {}),
    ...(o.acceptLimit ? { acceptLimit: o.acceptLimit } : {}),
    ...(o.judgeGate ? { judgeGate: o.judgeGate } : {}),
    ...(o.trustedAdjudicators ? { trustedAdjudicators: o.trustedAdjudicators } : {}),
    ...(o.judgedStore ? { judgedStore: o.judgedStore } : {}),
    ...(o.dealKeys ? { dealKeys: o.dealKeys } : {}),
    ...(o.lastRestore ? { lastRestore: o.lastRestore } : {}),
    ...(o.files ? { files: o.files } : {}),
  });
  return { address, service, settlement, registration: () => service.registration(), runOnce: () => service.runOnce() };
}
