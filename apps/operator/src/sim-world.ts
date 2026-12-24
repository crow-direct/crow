import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { canonicalKeccak, holdbackDomain, parseAdjudicator, wholeSecond, type AdjudicatorRegistration, type AdjudicatorRole, type Address, type DealKey, type DealSecret, type Hex32, type Judgment, type Timestamp } from '@holdback/core';
import { MemoryCiphertextStore } from '@holdback/core/store';
import { declinesOf, defaultPolicy, FAIL_MARKER, filesNamedOf, markedFake, markerFake, memoryVerdictStore, placeholderRegistry, testAdjudicator, VerdictDesk, verdictSeedSecret, type JudgedStore, type TestAdjudicator } from '@holdback/adjudicator';
import type { FakeScript, StoreRead } from '@holdback/judgment';
import { mandateFor, SIM_CHAIN_ID, SIM_RULEBOOK, simClub, SimChain, TOKEN, wideScope, type Genesis } from '@holdback/settlement/sim';
import { testAccount, type TestAccount } from './accounts.js';
import { MemoryFeedbackStore, ReportLimiter } from './feedback.js';
import { MemoryInboxStore } from './inbox.js';
import { register, signRegistration } from './registrations.js';
import { DEFAULT_FAUCET_GRANT, noBond, simRegistry } from './registry.js';
import { startOperator, type DemoFacts, type RunningOperator } from './server.js';
import { FileUses, MapStorage, Retirement } from './retire.js';
import { TUSD } from './units.js';

export interface SimPublicAccount {
  label: string;
  address: Address;
  balance: string;
  encryptionPublicKey: string;
}

export interface SimAccount extends SimPublicAccount {
  privateKey: `0x${string}`;
  encryptionSecretKey: string;
}

export type SimPublicInfo = Omit<SimInfo, 'accounts'> & { accounts: Array<SimAccount | SimPublicAccount> };

export interface SimInfo {
  kind: 'holdback-sim';
  chainId: number;
  domain: { name: 'Holdback'; version: string; chainId: number; verifyingContract: Address };
  clubId: string;
  operators: string[];
  token: { symbol: 'tUSD'; decimals: 6 };
  adjudicators: Array<{ role: AdjudicatorRole; name: string; address: Address; fakeJudges: true }>;
  accounts: SimAccount[];
  economics: Record<string, string>;
  notes: string[];
}

export interface SimWorldOptions {
  profile?: 'full' | 'phase_one';
  appliesCure?: boolean;
  appliesCancel?: boolean;
  host?: string;
  port?: number;
  operatorPorts?: readonly number[];
  accounts?: readonly string[];
  publishSecrets?: boolean;
  spareAccounts?: number;
  balance?: bigint;
  fee?: bigint;
  judges?: Partial<Record<AdjudicatorRole, FakeScript>>;
  pollMs?: number;
  env?: Readonly<Record<string, string | undefined>>;
  onError?: (e: Error) => void;
  operatorFee?: { bps: number; min: string; max: string | null; to?: Address };
  maxCiphertextBytes?: number;
  files?: { read: StoreRead; sellers: readonly Address[] };
}

export const SIM_MAX_CIPHERTEXT_BYTES = 1_048_576;

export interface SimWorld {
  verdicts: VerdictDesk;
  url: string;
  info: SimInfo;
  published: SimPublicInfo;
  keySecret: string | null;
  keysOf(label: string): TestAccount;
  chain: SimChain;
  operators: readonly RunningOperator[];
  adjudicators: Record<AdjudicatorRole, TestAdjudicator>;
  silence(role: AdjudicatorRole, silent: boolean): void;
  advance(seconds: number): Timestamp;
  close(): Promise<void>;
}

export const DEFAULT_ACCOUNTS = ['buyer-1', 'seller-1', 'buyer-2', 'seller-2'] as const;
export const SIM_CLUB_ID = 'sim-club';
const ADJUDICATORS: ReadonlyArray<{ role: AdjudicatorRole; label: string; name: string }> = [
  { role: 'primary', label: 'sim-adjudicator-a', name: 'Sim Adjudicator A (fake judges)' },
  { role: 'fallback', label: 'sim-adjudicator-b', name: 'Sim Adjudicator B (fake judges)' },
  { role: 'appeal', label: 'sim-adjudicator-c', name: 'Sim Adjudicator C (fake judges)' },
];
export const POOL_TERMS = { capitalChargeRateBps: 0, capitalChargeToPoolRateBps: 0, firstLossShareBps: 10000, noticePeriodSec: 691200 } as const;

async function listen(server: Server, port: number, host: string): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return `http://${host}:${(server.address() as AddressInfo).port}`;
}

export async function startSimWorld(options: SimWorldOptions = {}): Promise<SimWorld> {
  const host = options.host ?? '127.0.0.1';
  const labels = options.accounts ?? DEFAULT_ACCOUNTS;
  const balance = options.balance ?? 10_000n * TUSD;
  const fee = { token: TOKEN, amount: (options.fee ?? TUSD).toString() } as AdjudicatorRegistration['fee']['min'];
  const onError = options.onError ?? ((e: Error) => console.error(`sim adjudicator: ${e.message}`));
  const publishSecrets = options.publishSecrets ?? true;
  let offsetMs = 0;
  const start = wholeSecond(Date.now());

  const keySecret = publishSecrets ? null : randomBytes(32).toString('hex');
  const worldAccount = (label: string) => (keySecret ? { ...testAccount(`${label}/${keySecret}`), label } : testAccount(label));

  const club = simClub(worldAccount('sim-club-operator').address, SIM_RULEBOOK, SIM_CLUB_ID);
  const expires = wholeSecond(Date.parse(start) + 365 * 86_400_000);
  const named = labels.map(worldAccount);
  const spares = Array.from({ length: options.spareAccounts ?? 32 }, (_, i) => worldAccount(`sim/${start}/agent-${i + 1}`));
  const accounts = [...named, ...spares];
  let nextSpare = 0;
  const adjKeys = ADJUDICATORS.map((a) => ({ ...a, keys: worldAccount(a.label) }));
  const mandates = [];
  for (const a of accounts) {
    const p = worldAccount(`${a.label}/principal`);
    mandates.push(await mandateFor({ name: p.label, key: p.privateKey, address: p.address }, a.address, club.id, wideScope(['buyer', 'seller'], expires), start));
  }
  const genesis: Genesis = {
    appliesCure: options.appliesCure ?? true,
    appliesCancel: options.appliesCancel ?? true,
    start,
    simSeed: canonicalKeccak({ sim: 'holdback/sim-world/v1', start }),
    chainId: SIM_CHAIN_ID,
    token: TOKEN,
    clubs: [club],
    mandates,
    members: [],
    balances: Object.fromEntries(accounts.map((a) => [a.address, balance.toString()])),
    ...(options.profile ? { profile: options.profile } : {}),
  };
  const chain = new SimChain(genesis);
  const tick = () => chain.advanceTo(wholeSecond(Date.now() + offsetMs));
  const ticker = setInterval(tick, 250);

  const store = new MemoryCiphertextStore();
  const latest = new Map<Hex32, Judgment>();
  const all = new Map<Hex32, Map<string, Judgment>>();
  const base = simRegistry(chain, adjKeys.map((a) => a.keys.address));
  const registrations = base.registrations!;
  const domain = holdbackDomain(SIM_CHAIN_ID);
  const registration = async (address: Address): Promise<AdjudicatorRegistration | null> => {
    const r = await registrations.get(address);
    return r ? ({ ...r.record, pool: { ...noBond(TOKEN), terms: r.record.pool.terms } } as AdjudicatorRegistration) : null;
  };

  const faucetPrincipal = worldAccount('sim-faucet-principal');
  const faucet: NonNullable<typeof base.faucet> = async (address, o) => {
    const now = chain.now();
    const mandate = await mandateFor({ name: faucetPrincipal.label, key: faucetPrincipal.privateKey, address: faucetPrincipal.address }, address, club.id, wideScope(['buyer', 'seller'], wholeSecond(Date.parse(now) + 365 * 86_400_000)), now);
    const refused = await chain.admit(mandate);
    if (refused) return { ok: false, problem: refused };
    const r = await base.faucet!(address, o);
    return r.ok ? { ok: true, grant: { ...r.grant, clubId: club.id, mandate: { ...mandate, mandateHash: canonicalKeccak(mandate) } } } : r;
  };

  const judge = adjKeys[0]!;
  const verdicts = new VerdictDesk({
    address: judge.keys.address,
    name: judge.name,
    signingKey: judge.keys.privateKey,
    encryptionSecretKey: judge.keys.encryptionSecretKey,
    seedSecret: verdictSeedSecret(judge.keys.privateKey),
    policy: defaultPolicy(`${judge.label}/p1`),
    registry: placeholderRegistry(),
    provider: markedFake(markerFake(options.judges?.primary ?? {})),
    store: memoryVerdictStore(),
    now: () => Date.parse(chain.now()),
  });
  const operators: RunningOperator[] = [];
  const kept = new MapStorage();
  const deletions: { log?: Retirement } = {};
  const defaultAdjudicators = Object.fromEntries(adjKeys.map((a) => [a.role, a.keys.address])) as Record<AdjudicatorRole, Address>;
  const of = options.operatorFee;
  const operatorFee = of
    ? { fee: { to: of.to ?? worldAccount('sim-operator-fees').address, token: TOKEN, bps: of.bps, min: of.min, max: of.max, appliesAt: 'agree-and-fund' as const, refundable: false as const } }
    : {};
  const adjudicators = {} as Record<AdjudicatorRole, TestAdjudicator>;
  const demo = (): DemoFacts => ({
    clubId: club.id,
    token: { id: TOKEN, decimals: 6 },
    adjudicators: ADJUDICATORS.filter((a) => adjudicators[a.role]).map((a) => ({ role: a.role, address: adjudicators[a.role].address, name: a.name })),
    faucet: { path: '/v1/faucet', grant: { token: TOKEN, amount: DEFAULT_FAUCET_GRANT.toString() } as DemoFacts['faucet']['grant'] },
    operators: operators.map((o) => o.url),
  });
  const dealKeysOf = async (id: Hex32): Promise<DealKey[]> => Object.values((await kept.get<Record<string, DealKey>>(`dkp:${id}`)) ?? {});
  const feedback = { store: new MemoryFeedbackStore(), limiter: new ReportLimiter(), encryptionPublicKey: worldAccount('sim-feedback').encryptionPublicKey };
  for (const [i, port] of (options.operatorPorts ?? [0, 0]).entries()) {
    operators.push(
      await startOperator({
        settlement: chain,
        registry: { ...base, get mandates() { return chain.agentMandates(); }, faucet, defaultAdjudicators, declines: declinesOf(() => Object.values(adjudicators)), judgment: (id) => latest.get(id) ?? null, judgments: (id) => [...(all.get(id)?.values() ?? [])], deletion: (id, op) => deletions.log?.get(id, op) ?? null },
        store,
        inbox: new MemoryInboxStore(),
        verdicts: { post: (raw, admit) => verdicts.post(raw, admit), read: (header, id) => verdicts.read(header, id), discovery: () => ({ ...verdicts.offer(), judges: 'scripted' }) },
        maxCiphertextBytes: options.maxCiphertextBytes ?? SIM_MAX_CIPHERTEXT_BYTES,
        ...operatorFee,
        token: { id: TOKEN, symbol: TOKEN, decimals: 6 },
        demo,
        feedback,
        dealKeys: dealKeysOf,
        signerKey: worldAccount(`sim-operator-${i + 1}`).privateKey,
        operatorId: `op-${i + 1}`,
        env: options.env ?? process.env,
        host,
        port,
      }),
    );
  }
  const storeRoots = operators.map((o) => `${o.url}/v1/ciphertext/`);

  for (const a of adjKeys) {
    const adj = testAdjudicator({
      name: a.name,
      label: a.label,
      signingKey: a.keys.privateKey,
      encryptionSecretKey: a.keys.encryptionSecretKey,
      chain,
      store: {
        ciphertext: async (uri) => {
          const id = /(sha256:[0-9a-f]{64})$/.exec(uri)?.[1];
          if (!id || !storeRoots.some((r) => uri.startsWith(r))) throw new Error(`ciphertext ${uri} is not in this sim's store`);
          return store.get(id as `sha256:${string}`);
        },
        publishRecord: async (record) => {
          latest.set(record.commitmentId, record);
          const by = all.get(record.commitmentId) ?? new Map<string, Judgment>();
          by.set(`${record.role}|${record.attempt}`, record);
          all.set(record.commitmentId, by);
          return `${operators[0]!.url}/v1/commitments/${record.commitmentId}/judgment`;
        },
        publishDealKey: async (k) => {
          const by = (await kept.get<Record<string, DealKey>>(`dkp:${k.commitmentId}`)) ?? {};
          if (by[k.adjudicator.toLowerCase()]?.encryptionPublicKey === k.encryptionPublicKey) return;
          await kept.put({ [`dkp:${k.commitmentId}`]: { ...by, [k.adjudicator.toLowerCase()]: k } });
        },
        dealKeys: dealKeysOf,
        ...(options.files ? { file: options.files.read } : {}),
      },
      ...(options.files ? { files: { sellers: options.files.sellers } } : {}),
      dealKeys: { get: (id) => kept.get<DealSecret>(`dk:${a.keys.address.toLowerCase()}|${id}`), put: (id, v) => kept.put({ [`dk:${a.keys.address.toLowerCase()}|${id}`]: v }) },
      registration,
      policy: async (hash) => (await registrations.policy?.(hash)) ?? null,
      domain,
      fee,
      ...(options.judges?.[a.role] ? { judges: options.judges[a.role]! } : {}),
      trustedAdjudicators: adjKeys.map((k) => k.keys.address),
      judgedStore: { get: (k: string) => kept.get(`jd:${a.keys.address.toLowerCase()}|${k}`), put: (k: string, v: Parameters<JudgedStore['put']>[1]) => kept.put({ [`jd:${a.keys.address.toLowerCase()}|${k}`]: v }) },
    });
    const record = { ...adj.registration(), pool: { terms: { ...POOL_TERMS } }, poolTermsHash: canonicalKeccak(POOL_TERMS), status: 'active' as const };
    const signed = await signRegistration(a.keys.privateKey, domain, record, { keyId: `${a.label}/${start}`, issuedAt: start, nonce: canonicalKeccak({ registration: a.label, start }), expiresAt: expires });
    await register(registrations, signed, { domain, now: start });
    const parsed = parseAdjudicator(await registration(adj.address));
    if (!parsed.ok) throw new Error(`${a.name}'s registration does not validate: ${parsed.error.detail}`);
    adjudicators[a.role] = adj;
  }

  const filesNamed = filesNamedOf(() => Object.values(adjudicators));
  const deleter = worldAccount('sim-operator-1');
  const retirement = await Retirement.load({
    storage: kept,
    now: () => Date.parse(chain.now()),
    domain,
    operator: { address: deleter.address.toLowerCase() as Address, key: deleter.privateKey },
    cosigners: (options.operatorPorts ?? [0, 0]).map((_p, i) => worldAccount(`sim-operator-${i + 1}`)).map((a) => ({ address: a.address.toLowerCase() as Address, key: a.privateKey })),
    records: {
      of: (id) => [...(all.get(id)?.values() ?? [])],
      replace: async (r) => {
        all.get(r.commitmentId)?.set(`${r.role}|${r.attempt}`, r);
        if (latest.get(r.commitmentId)?.recordHash === r.recordHash) latest.set(r.commitmentId, r);
      },
    },
    adjudicators: Object.values(adjudicators).map((a) => ({ address: a.address, forget: (id: Hex32) => a.service.forget(id) + (a.settlement.forget(id) ? 1 : 0) })),
    caches: operators.map((o) => o.operator),
    finalEvent: (id) => {
      const e = chain.log().filter((x) => x.commitmentId === id).at(-1);
      return e ? { seq: e.seq, hash: e.hash } : null;
    },
    settlement: { pruneSettled: (id) => chain.pruneSettled(id), rewriteEvents: async () => undefined },
    references: {
      uses: async () => {
        const uses = new FileUses();
        for (const id of new Set(chain.log().flatMap((e) => (e.commitmentId ? [e.commitmentId] : [])))) {
          const s = chain.escrowState(id);
          if (s) uses.add(id, s, !deletions.log?.has(id), [], deletions.log?.has(id) ? null : await filesNamed(id, s));
        }
        return uses;
      },
      sealed: async (id) => {
        const s = chain.escrowState(id);
        return s ? filesNamed(id, s) : null;
      },
      read: async (h) => store.get(h).catch(() => null),
      remove: async (h) => void (await store.delete(h)),
    },
    terms: (id) => chain.escrowState(id)?.terms ?? null,
    counted: () => undefined,
  });
  deletions.log = retirement;
  const open = new Set<Hex32>();
  let seen = 0;
  const retireSettled = async () => {
    if (retirement.waitingFiles() > 0) await retirement.sweepFiles();
    const log = chain.log();
    for (; seen < log.length; seen++) if (log[seen]!.commitmentId) open.add(log[seen]!.commitmentId!);
    for (const id of [...open]) {
      const view = await chain.state(id);
      const s = chain.escrowState(id);
      if (!view?.finalAt || !s || (s.kind !== 'Released' && s.kind !== 'Refunded' && s.kind !== 'Settled' && s.kind !== 'Expired')) continue;
      await retirement.retire(id, { state: s.kind, finalAt: view.finalAt });
      open.delete(id);
    }
  };

  let running = true;
  const silent = new Set<AdjudicatorRole>();
  const loop = (async () => {
    while (running) {
      tick();
      for (const [role, a] of Object.entries(adjudicators) as Array<[AdjudicatorRole, TestAdjudicator]>) {
        if (silent.has(role)) continue;
        try {
          const r = await a.runOnce();
          for (const d of r.declined) onError(new Error(`${a.registration().name} declined ${d.commitmentId}: ${d.reason}`));
          for (const x of r.refused) onError(new Error(`${a.registration().name}: ${x.problem.type}: ${x.problem.detail}`));
        } catch (e) {
          onError(e as Error);
        }
      }
      try {
        await retireSettled();
      } catch (e) {
        onError(new Error(`the deletion of a settled deal's readable content failed (${(e as Error).name})`));
      }
      await new Promise((r) => setTimeout(r, options.pollMs ?? 100));
    }
  })();

  const rb = club.rulebook;
  const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
  const accountView = (a: (typeof accounts)[number]): SimAccount => ({
    label: a.label,
    address: a.address,
    balance: balance.toString(),
    privateKey: a.privateKey,
    encryptionPublicKey: a.encryptionPublicKey,
    encryptionSecretKey: b64(a.encryptionSecretKey),
  });
  const publicView = ({ label, address, balance: bal, encryptionPublicKey }: SimAccount): SimPublicAccount => ({ label, address, balance: bal, encryptionPublicKey });
  const info: SimInfo = {
    kind: 'holdback-sim',
    chainId: SIM_CHAIN_ID,
    domain: { name: 'Holdback', version: domain.version, chainId: SIM_CHAIN_ID, verifyingContract: domain.verifyingContract },
    clubId: club.id,
    operators: operators.map((o) => o.url),
    token: { symbol: 'tUSD', decimals: 6 },
    adjudicators: ADJUDICATORS.map((a) => ({ role: a.role, name: a.name, address: adjudicators[a.role].address, fakeJudges: true as const })),
    accounts: named.map(accountView),
    economics: {
      adjudicationFeeMin: fee.amount,
      appealBondRateBps: String(rb.appealBondRateBps),
      appealFee: rb.appealFee.amount,
      defaultOutcomeSellerCompensationRateBps: String(rb.defaultOutcome.judged.sellerCompensationRateBps),
      windowCoverageRatioBps: String(rb.windowCoverageRatioBps),
    },
    notes: [
      'SimChain only: tUSD is a test token with 6 decimals (25 tUSD is "25000000"); no real money moves.',
      publishSecrets
        ? 'Test keys only: every key here derives from a public label.'
        : 'Secret keys are not published: each party has its own keys from whoever set up its world, and POST /accounts gives a fresh account\'s keys to its caller only. Test keys only, still.',
      'Fake judges: no model runs; every verdict starts "[fake judge, no model ran]" and model IDs start "placeholder-".',
      'The adjudication fee is paid on a refund too: a refunded buyer gets the price back, not the fee.',
      'Settlement-layer time follows the wall clock; POST /advance {"seconds": n} moves it forward.',
      'POST /accounts hands out a fresh funded account nobody else has used.',
      `Work containing ${FAIL_MARKER} fails every fake judge (panel deals), so reject and appeal paths can be tried.`,
      'POST /adjudicators/<primary|fallback|appeal> {"silent": true} stops that adjudicator, to try fallback and default.',
    ],
  };
  const published: SimPublicInfo = publishSecrets ? info : { ...info, accounts: info.accounts.map(publicView) };

  const server = createServer((req, res) => void handle(req, res).catch((e: Error) => send(res, 500, { type: 'invalid_state', detail: e.message })));
  const url = await listen(server, options.port ?? 0, host);

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? '/', 'http://sim.invalid').pathname;
    if (req.method === 'GET' && path === '/') return send(res, 200, published);
    if (req.method === 'GET' && path === '/clock') return send(res, 200, { now: chain.now() });
    if (req.method === 'POST' && path === '/advance') {
      const seconds = (await json(req))['seconds'];
      if (!Number.isSafeInteger(seconds) || (seconds as number) < 0) return send(res, 400, { type: 'invalid_terms', detail: 'advance takes {"seconds": <whole seconds>}' });
      return send(res, 200, { now: world.advance(seconds as number) });
    }
    if (req.method === 'POST' && path === '/accounts') {
      const a = spares[nextSpare];
      if (!a) return send(res, 409, { type: 'invalid_state', detail: 'no fresh accounts left; restart the sim or pass a larger spareAccounts' });
      nextSpare++;
      return send(res, 200, accountView(a));
    }
    const role = /^\/adjudicators\/(primary|fallback|appeal)$/.exec(path)?.[1] as AdjudicatorRole | undefined;
    if (req.method === 'POST' && role) {
      const s = (await json(req))['silent'];
      if (typeof s !== 'boolean') return send(res, 400, { type: 'invalid_terms', detail: 'takes {"silent": true | false}' });
      world.silence(role, s);
      return send(res, 200, { role, silent: s });
    }
    send(res, 404, { type: 'not_found', detail: `no route ${req.method} ${path}` });
  }

  const world: SimWorld = {
    verdicts,
    url,
    info,
    published,
    keySecret,
    keysOf: worldAccount,
    chain,
    operators,
    adjudicators,
    silence: (r, s) => void (s ? silent.add(r) : silent.delete(r)),
    advance: (seconds) => {
      offsetMs += seconds * 1000;
      tick();
      return chain.now();
    },
    close: async () => {
      running = false;
      clearInterval(ticker);
      await loop;
      await Promise.all(operators.map((o) => o.close()));
      await new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      });
    },
  };
  return world;
}

async function json(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    size += c.length;
    if (size > 4096) return {};
    chunks.push(c);
  }
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as unknown;
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' }).end(JSON.stringify(body));
}
