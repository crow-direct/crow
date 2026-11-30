import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { holdbackDomain, wholeSecond, type Address, type Club, type EncryptedKey, type Hex32, type SettlementEvent, type Sha256, type Timestamp } from '@holdback/core';
import type { RandomSource } from '@holdback/core/crypto';
import { MemoryCiphertextStore, type CiphertextStore } from '@holdback/core/store';
import { refuseParties, simRegistry, startOperator, type RunningOperator } from '@holdback/operator';
import { Holdback, type SubmitCallOptions } from '@holdback/sdk';
import { mandateFor, SIM_CHAIN_ID, SimChain, TOKEN, wideScope, type Genesis } from '@holdback/settlement/sim';
import { createContext, loadClubFile, type SimContext } from '@holdback/testkit';
import { keccak256, stringToBytes } from 'viem';
import { ATLAS, BENCH_A, BENCH_B, BENCH_C, SWIFTLINE, TIDEWATER } from './cast.js';
import { agentKeys, rngSource, type AgentKeys } from './keys.js';
import { TUSD } from './units.js';

function repoRoot(): string {
  let dir = dirname(new URL(import.meta.url).pathname);
  while (!existsSync(join(dir, 'pnpm-workspace.yaml'))) {
    const up = dirname(dir);
    if (up === dir) throw new Error('repository root (pnpm-workspace.yaml) not found');
    dir = up;
  }
  return dir;
}

export const REPO_ROOT = repoRoot();
export const DATA_DIR = join(REPO_ROOT, 'fixtures/data/dataset-cleaning');
export const CLUB_FILE = join(REPO_ROOT, 'fixtures/clubs/data-services-v1.yaml');
export const TERMS_FILE = join(REPO_ROOT, 'fixtures/terms/clean-customers-2000.yaml');
export const CHECKS_ONLY_TERMS_FILE = join(REPO_ROOT, 'fixtures/terms/clean-customers-2000-checks-only.yaml');

export { TUSD };
export const DEMO_START: Timestamp = '2026-11-01T09:00:00.000Z';
export const DOMAIN = holdbackDomain(SIM_CHAIN_ID);

export interface Cast {
  atlas: AgentKeys;
  tidewater: AgentKeys;
  benchA: AgentKeys;
  benchB: AgentKeys;
  benchC: AgentKeys;
  swiftline: AgentKeys;
}

export type ActorName = 'atlas' | 'tidewater' | 'bench-a' | 'bench-b' | 'bench-c' | 'swiftline';

export const SWIFTLINE_BOND = 40_000n * TUSD;

export interface DemoWorldOptions {
  seed?: number;
  start?: Timestamp;
  operators?: readonly string[];
  buyerBalance?: bigint;
  bond?: bigint;
  refusals?: Readonly<Record<string, readonly ActorName[]>>;
}

export const refusalDetail = (operatorId: string) => `operator policy: ${operatorId} does not relay for this commitment's parties`;

export interface OperatorLogEntry {
  method: string;
  path: string;
  status: number;
}

export interface DemoWorld {
  readonly ctx: SimContext;
  readonly chain: SimChain;
  readonly club: Club;
  readonly cast: Cast;
  readonly store: CiphertextStore;
  readonly operators: readonly RunningOperator[];
  readonly random: RandomSource;
  operatorUrl(id: string): string;
  operatorLog(id: string): readonly OperatorLogEntry[];
  stopOperator(id: string): Promise<void>;
  sdk(): Holdback;
  call(): SubmitCallOptions;
  now(): Timestamp;
  advance(seconds: number): void;
  balance(who: ActorName): Promise<bigint>;
  addressOf(who: ActorName): Address;
  events(id: Hex32): Promise<SettlementEvent[]>;
  keysFor(id: Hex32, recipient: Address): Promise<EncryptedKey[]>;
  close(): Promise<void>;
}

export async function createDemoWorld(options: DemoWorldOptions = {}): Promise<DemoWorld> {
  const seed = options.seed ?? 7;
  const ctx = createContext({ seed, start: options.start ?? DEMO_START });
  const start = wholeSecond(Date.parse(ctx.clock.now()));
  if (`${start.slice(0, -1)}.000Z` !== ctx.clock.now()) throw new RangeError(`start ${ctx.clock.now()} must be a whole second`);
  const cast: Cast = {
    atlas: agentKeys(seed, ATLAS.label),
    tidewater: agentKeys(seed, TIDEWATER.label),
    benchA: agentKeys(seed, BENCH_A.label),
    benchB: agentKeys(seed, BENCH_B.label),
    benchC: agentKeys(seed, BENCH_C.label),
    swiftline: agentKeys(seed, SWIFTLINE.label),
  };
  const club = loadClubFile(CLUB_FILE);
  const expires = new Date(Date.parse(start) + 365 * 86_400_000).toISOString().replace('.000Z', 'Z');
  const tusdAmount = (v: bigint) => ({ token: TOKEN, amount: v.toString() }) as ReturnType<typeof wideScope>['maxDaily'];
  const scopes = [
    [cast.atlas, ATLAS.principal.label, { ...wideScope(['buyer'], expires), maxPerCommitment: tusdAmount(ATLAS.mandate.maxPerJob), maxDaily: tusdAmount(ATLAS.mandate.maxDaily) }],
    [cast.tidewater, TIDEWATER.principal.label, wideScope(['seller'], expires)],
  ] as const;
  const mandates = [];
  for (const [agent, principal, scope] of scopes) {
    const p = agentKeys(seed, principal);
    mandates.push(await mandateFor({ name: principal, key: p.signingKey, address: p.address }, agent.address, club.id, scope, start));
  }
  const bond = (options.bond ?? 25_000n * TUSD).toString();
  const genesis: Genesis = {
    start,
    simSeed: keccak256(stringToBytes(`holdback/demo-agents/v0/${seed}/sim-beacon`)),
    chainId: SIM_CHAIN_ID,
    token: TOKEN,
    clubs: [club],
    mandates,
    members: [],
    balances: { [cast.atlas.address]: (options.buyerBalance ?? 10_000n * TUSD).toString() },
    bonds: {
      ...Object.fromEntries([cast.benchA, cast.benchB, cast.benchC].map((b) => [b.address, { junior: bond, senior: '0' }])),
      [cast.swiftline.address]: { junior: SWIFTLINE_BOND.toString(), senior: '0' },
    },
  };
  const chain = new SimChain(genesis);
  const addressOf = (who: ActorName): Address =>
    ({ atlas: cast.atlas, tidewater: cast.tidewater, 'bench-a': cast.benchA, 'bench-b': cast.benchB, 'bench-c': cast.benchC, swiftline: cast.swiftline })[who].address;
  const operators: RunningOperator[] = [];
  const logs = new Map<string, OperatorLogEntry[]>();
  const stopped = new Set<string>();
  const ids = options.operators ?? ['op-1', 'op-2'];
  for (const id of ids) {
    const signer = agentKeys(seed, `operator/${id}`);
    const log: OperatorLogEntry[] = [];
    logs.set(id, log);
    const refused = options.refusals?.[id];
    operators.push(
      await startOperator({
        settlement: chain,
        registry: simRegistry(chain),
        signerKey: signer.signingKey,
        operatorId: id,
        env: {},
        log: (e) => void log.push({ method: e.method, path: e.path, status: e.status }),
        ...(refused?.length ? { policy: refuseParties(refused.map(addressOf), refusalDetail(id)) } : {}),
      }),
    );
  }
  const urls = new Map(ids.map((id, i) => [id, operators[i]!.url]));
  const sdk = () => new Holdback({ operators: [...urls.values()], settlement: chain, pollMs: 10 });
  const store = new MemoryCiphertextStore();
  const random = rngSource(ctx.rng);

  async function firstOperator<T>(path: string): Promise<T | undefined> {
    for (const url of urls.values()) {
      try {
        const res = await fetch(`${url}${path}`, { headers: { accept: 'application/json' } });
        if (res.ok) return (await res.json()) as T;
      } catch {
      }
    }
    return undefined;
  }

  return {
    ctx,
    chain,
    club,
    cast,
    store,
    operators,
    random,
    operatorUrl: (id) => {
      const u = urls.get(id);
      if (!u) throw new Error(`no operator ${id}`);
      return u;
    },
    operatorLog: (id) => logs.get(id) ?? [],
    stopOperator: async (id) => {
      const i = ids.indexOf(id);
      if (i < 0) throw new Error(`no operator ${id}`);
      if (stopped.has(id)) return;
      stopped.add(id);
      await operators[i]!.close();
    },
    sdk,
    call: () => ({ idempotencyKey: `demo-${seed}-${ctx.ids.next('call')}` }),
    now: () => wholeSecond(Date.parse(ctx.clock.now())),
    advance: (seconds) => {
      ctx.clock.advanceSeconds(seconds);
      chain.advance(seconds);
    },
    balance: async (who) => BigInt((await chain.balances([addressOf(who)]))[addressOf(who)]!.amount),
    addressOf,
    events: async (id) => {
      try {
        return [...(await sdk().events(id, { limit: 200 })).items].sort((a, b) => a.seq - b.seq);
      } catch {
        const out: SettlementEvent[] = [];
        for await (const e of chain.events()) if (e.commitmentId === id) out.push(e);
        return out;
      }
    },
    keysFor: async (id, recipient) => {
      const page = await firstOperator<{ items: EncryptedKey[] }>(`/v1/commitments/${id}/key?recipient=${recipient}`);
      return page ? page.items : chain.keysFor(id, recipient);
    },
    close: async () => void (await Promise.all(operators.filter((_, i) => !stopped.has(ids[i]!)).map((o) => o.close()))),
  };
}

export interface DeliveryFacts {
  attempt: number;
  deliveryHash: Hex32;
  plaintextSha256: Sha256;
  ciphertext: { uri: string; sha256: Sha256; bytes: number; cipher: 'aes-256-gcm' };
}

export async function deliveryFacts(world: DemoWorld, id: Hex32): Promise<DeliveryFacts> {
  const e = (await world.events(id)).filter((x) => x.type === 'delivery.submitted').at(-1);
  if (!e) throw new Error(`no delivery for ${id}`);
  return e.payload as unknown as DeliveryFacts;
}
