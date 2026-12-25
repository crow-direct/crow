import { readFileSync } from 'node:fs';
import type { Commitment } from '@holdback/core';
import { packFiles, type PackedList } from '@holdback/core/crypto';
import { fakeProvider, httpsFileStore, loadRegistry, type RegistryDoc, type StoreRead } from '@holdback/judgment';
import { keccak256 } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DOMAIN, makeCommitment, party, TestSettlement, tusd } from './_sim.js';
import { turn } from './_files.js';
import { defaultPolicy, policyHashOf } from './policy.js';
import { Adjudicator, type AdjudicatorConfig } from './service.js';

const entry = (id: string, family: string) => ({ id, provider: 'openai-compatible' as const, family, model: `${id}-20260601`, status: 'active' as const });
const REGISTRY: RegistryDoc = { version: 1, judges: [entry('a-1', 'a'), entry('a-2', 'a'), entry('b-1', 'b'), entry('b-2', 'b'), entry('c-1', 'c'), entry('c-2', 'c')] };
const loaded = loadRegistry(REGISTRY);
if (!loaded.ok) throw new Error(loaded.error.detail);
const reg = loaded.value;

const [A, B, C, BUYER, SELLER] = [1, 2, 3, 4, 5].map(party) as [ReturnType<typeof party>, ReturnType<typeof party>, ReturnType<typeof party>, ReturnType<typeof party>, ReturnType<typeof party>];
const STORE = 'https://files.example.com/deal/';
const OTHER = 'https://copy.example.org/';
const CHECK = { id: 'files', type: 'files_present', required: true, list: '/files', stores: [STORE, OTHER], maxBytes: 10_000, maxFiles: 5 };
const ORDER = { id: 'order', type: 'json_schema', required: true, schema: { type: 'object', required: ['order'], properties: { order: { const: 7 } } } };
const RUBRIC = (JSON.parse(readFileSync(new URL('../../../spec/examples/commitment.example.json', import.meta.url), 'utf8')) as Commitment).acceptance.rubric;
const BEFORE = '2026-11-01T09:59:30Z';
const AFTER = '2026-11-01T10:00:30Z';

afterEach(() => vi.useRealTimers());

function bench(p: typeof A, name: string, s: TestSettlement, over: Partial<AdjudicatorConfig> = {}) {
  const adj = new Adjudicator({
    address: p.address,
    name,
    signingKey: p.key,
    encryptionSecretKey: p.enc.secretKey,
    seedSecret: keccak256(p.key),
    policy: defaultPolicy(`${name}/p1`),
    registry: reg,
    registryUri: 'file:///config/judges.yaml',
    fee: { min: tusd('25000000') },
    domain: DOMAIN,
    provider: fakeProvider({}),
    settlement: s,
    trustedAdjudicators: [A.address, B.address, C.address],
    files: { sellers: [SELLER.address], maxOpenPerSeller: 100 },
    ...over,
  });
  s.register({ ...adj.registration(), pool: {} as never, poolTermsHash: `0x${'00'.repeat(32)}`, status: 'active' });
  return adj;
}

async function packed() {
  const pieces = new Map<string, Uint8Array>();
  const files = [1, 2].map((n) => {
    const content = Uint8Array.from({ length: 700 }, (_, i) => (i * n) & 0xff);
    return { path: `flight/photo-${n}.jpg`, bytes: content.length, open: () => [content] };
  });
  const list = await packFiles(files, { pieceBytes: 512, put: async (id, piece) => void pieces.set(id.slice(7), piece) });
  return { list, pieces };
}

type World = { pieces: Map<string, Uint8Array>; list: PackedList; reads: string[]; down: Set<string> };

async function offered(checks: readonly unknown[], options: { rubric?: unknown; fetches?: boolean; read?: StoreRead; over?: Partial<AdjudicatorConfig>; release?: Commitment['settlement']['release']; appliesCure?: boolean; cureCap?: number } = {}) {
  const s = new TestSettlement();
  s.appliesCure = options.appliesCure ?? false;
  const { list, pieces } = await packed();
  const w: World = { pieces, list, reads: [], down: new Set() };
  const read: StoreRead = async (url) => {
    w.reads.push(url);
    const store = url.slice(0, url.lastIndexOf('/') + 1);
    if (w.down.has(store)) throw new Error('down');
    return store === STORE ? (w.pieces.get(url.slice(store.length)) ?? null) : null;
  };
  if (options.fetches !== false) s.file = options.read ?? read;
  const a = bench(A, 'bench-a', s, options.over);
  const b = bench(B, 'bench-b', s, options.over);
  bench(C, 'bench-c', s);
  const acceptance = { deterministicChecks: checks, rubric: options.rubric ?? { criteria: [], passThreshold: 0 }, ...(options.cureCap === undefined ? {} : { cureCap: options.cureCap }) } as unknown as Commitment['acceptance'];
  const c = makeCommitment({ primary: A.address, fallback: B.address, appeal: C.address, policyHash: policyHashOf(a.policy), registryHash: reg.hash, buyer: BUYER, seller: SELLER, acceptance, format: 'application/json', ...(options.release ? { release: options.release } : {}) });
  s.offer(c);
  const report = await a.runOnce();
  return { s, a, b, c, w, report };
}

async function delivered(body: (w: World) => unknown = (w) => ({ order: 7, files: w.list }), options: { over?: Partial<AdjudicatorConfig>; read?: StoreRead; release?: Commitment['settlement']['release']; appliesCure?: boolean; cureCap?: number } = {}) {
  const d = await offered([ORDER, CHECK], options);
  expect(d.report.accepted).toEqual([d.c.id]);
  d.s.fund(d.c.id);
  d.s.at('2026-11-01T09:59:00Z');
  await d.s.deliver(d.c.id, JSON.stringify(body(d.w)), [A, B, C, BUYER].map((p) => ({ recipient: p.address, publicKey: p.enc.publicKey })), (x) => ({ ...x, plaintextMime: 'application/json' }));
  return d;
}

const detailOf = (d: Awaited<ReturnType<typeof delivered>>) => [...d.s.records.values()].at(-1)!.deterministic.find((c) => c.checkId === 'files');

describe('files_present: the adjudicator fetches the delivered files before it accepts (ADR-0075)', () => {
  it('pays when every piece is present and whole', async () => {
    const d = await delivered();
    const report = await turn(d.a);
    expect(report.decided).toEqual([{ commitmentId: d.c.id, role: 'primary', outcome: 'accept' }]);
    expect(d.s.state(d.c.id).kind).toBe('Released');
    expect(d.w.reads).toEqual(d.w.list.pieces.map((p) => `${STORE}${p.slice(7)}`));
    expect(detailOf(d)).toMatchObject({ passed: true });
  });

  it('takes a piece from any store the terms name, past one that serves other bytes', async () => {
    const pieces = new Map<string, Uint8Array>();
    const d = await delivered((w) => (w.pieces.forEach((p, id) => pieces.set(id, p)), { order: 7, files: w.list }), { read: async (url) => (url.startsWith(OTHER) ? pieces.get(url.slice(OTHER.length))! : new Uint8Array(540)) });
    expect((await turn(d.a)).decided[0]!.outcome).toBe('accept');
  });

  it.each<[string, (w: World) => unknown]>([
    ['the list names another file hash', (w) => ({ order: 7, files: { ...w.list, files: [{ ...w.list.files[0]!, sha256: `sha256:${'0'.repeat(64)}` }, w.list.files[1]!] } })],
    ['the key in the list is wrong', (w) => ({ order: 7, files: { ...w.list, dataKey: 'A'.repeat(43) } })],
    ['the list is missing', () => ({ order: 7 })],
    ['a path climbs out of its folder', (w) => ({ order: 7, files: { ...w.list, files: [{ ...w.list.files[0]!, path: '../x' }, w.list.files[1]!] } })],
  ])('refunds when %s', async (_name, body) => {
    const d = await delivered(body);
    expect((await turn(d.a)).decided).toEqual([{ commitmentId: d.c.id, role: 'primary', outcome: 'reject' }]);
    expect(d.s.state(d.c.id).kind).toBe('Refunded');
  });

  it('fetches nothing when a cheaper check already fails', async () => {
    const d = await delivered((w) => ({ order: 8, files: w.list }));
    expect((await turn(d.a)).decided[0]!.outcome).toBe('reject');
    expect(d.w.reads).toEqual([]);
  });

  it.each([
    ['removed', (w: World, id: string) => w.pieces.delete(id)],
    ['replaced by other bytes', (w: World, id: string) => w.pieces.set(id, new Uint8Array(540))],
  ])('gives the seller until deliverBy to put back a piece that was %s', async (_name, breakIt) => {
    const fixed = await delivered();
    const id = fixed.w.list.pieces[1]!.slice(7);
    const piece = fixed.w.pieces.get(id)!;
    breakIt(fixed.w, id);
    fixed.s.at(BEFORE);
    const first = await turn(fixed.a);
    expect(first.cured).toMatchObject([{ defect: 'file_missing', role: 'primary' }]);
    expect(first.decided).toEqual([]);
    const reads = fixed.w.reads.length;
    await turn(fixed.a);
    expect(fixed.w.reads).toHaveLength(reads);
    fixed.w.pieces.set(id, piece);
    fixed.s.at('2026-11-01T09:59:45Z');
    expect((await turn(fixed.a)).decided[0]!.outcome).toBe('accept');

    const left = await delivered();
    breakIt(left.w, left.w.list.pieces[1]!.slice(7));
    left.s.at(AFTER);
    expect((await turn(left.a)).decided).toEqual([]);
    left.s.at('2026-11-01T10:01:31Z');
    expect((await turn(left.a)).decided[0]!.outcome).toBe('reject');
    expect(left.s.state(left.c.id).kind).toBe('Refunded');
  });

  describe('on a settlement that applies cure (crow#1504)', () => {
    const without = async (terms: Parameters<typeof delivered>[1] = {}) => {
      const d = await delivered(undefined, { appliesCure: true, ...terms });
      const id = d.w.list.pieces[1]!.slice(7);
      const piece = d.w.pieces.get(id)!;
      d.w.pieces.delete(id);
      return { d, put: () => d.w.pieces.set(id, piece) };
    };
    const looks = async (d: Awaited<ReturnType<typeof delivered>>, from: string, to: string) => {
      const end = Date.parse(to);
      for (let t = Date.parse(from); t <= end; t += Math.max(1_000, d.a.filesDueIn() ?? 5_000)) {
        d.s.at(new Date(t).toISOString().replace('.000Z', 'Z'));
        const r = await turn(d.a);
        if (r.decided.length) return { after: (Date.parse(d.s.now()) - Date.parse(from)) / 1000, ...r.decided[0]! };
      }
      return null;
    };

    it('looks again every 10 s, and pays when the piece arrives in the meantime', async () => {
      const { d, put } = await without();
      d.s.at('2026-11-01T09:50:00Z');
      expect((await turn(d.a)).decided).toEqual([]);
      expect(d.a.filesDueIn()).toBe(10_000);
      put();
      expect(await looks(d, '2026-11-01T09:50:10Z', '2026-11-01T09:50:20Z')).toMatchObject({ outcome: 'accept' });
      expect([...d.s.records.values()]).toHaveLength(1);
    });

    it('returns the delivery once the piece has been missing for 60 s, and the record names the piece', async () => {
      const { d } = await without();
      expect(await looks(d, '2026-11-01T09:50:00Z', '2026-11-01T09:59:00Z')).toMatchObject({ outcome: 'cure', after: 60 });
      expect(d.s.state(d.c.id).kind).toBe('Held');
      expect([...d.s.records.values()].at(-1)!.aggregate.reasons).toContain(`found: no store the terms name holds piece 2 of ${d.w.list.pieces.length}`);
    });

    it('waits at most half of the time left before deliverBy, so the seller can still deliver again', async () => {
      const { d } = await without();
      expect(await looks(d, '2026-11-01T09:59:20Z', '2026-11-01T10:00:00Z')).toMatchObject({ outcome: 'cure', after: 20 });
    });

    it('returns nothing once the deal has used its returns, and leaves the seller until deliverBy', async () => {
      const { d, put } = await without({ cureCap: 0 });
      expect(await looks(d, '2026-11-01T09:50:00Z', '2026-11-01T09:59:50Z')).toBeNull();
      put();
      expect(await looks(d, '2026-11-01T10:00:00Z', '2026-11-01T10:00:20Z')).toMatchObject({ outcome: 'accept' });
    });

    it('still counts a returned deal as open for its seller', async () => {
      const { d } = await without({ over: { files: { sellers: [SELLER.address], maxOpenPerSeller: 1 } } });
      expect(await looks(d, '2026-11-01T09:50:00Z', '2026-11-01T09:52:00Z')).toMatchObject({ outcome: 'cure' });
      const next = makeCommitment({ primary: A.address, fallback: B.address, appeal: C.address, policyHash: policyHashOf(d.a.policy), registryHash: reg.hash, buyer: BUYER, seller: SELLER, acceptance: { deterministicChecks: [CHECK], rubric: { criteria: [], passThreshold: 0 } } as unknown as Commitment['acceptance'], format: 'application/json', timing: { appealDecideSec: 301 } });
      expect((await d.a.declines(next, 'primary'))?.detail).toContain('already has 1 deal with files open');
    });
  });

  it('on a settlement that applies cure, a deal that releases on the decision alone: a missing piece is never returned; the seller has until deliverBy to put it back, and after it the delivery is rejected (STD-1, D152, crow#1477)', async () => {
    const terms = { appliesCure: true, release: 'on_decision' } as const;
    const missing = async () => {
      const d = await delivered(undefined, terms);
      const id = d.w.list.pieces[1]!.slice(7);
      const piece = d.w.pieces.get(id)!;
      d.w.pieces.delete(id);
      d.s.at(BEFORE);
      const first = await turn(d.a);
      expect([first.decided, first.cured]).toEqual([[], []]);
      expect(first.refused[0]!.problem).toMatchObject({ type: 'adjudicator_unavailable', detail: expect.stringContaining('looks again') });
      expect(d.s.state(d.c.id).kind).toBe('Delivered');
      expect([...d.s.records.values()]).toEqual([]);
      return { d, put: () => d.w.pieces.set(id, piece) };
    };
    const fixed = await missing();
    fixed.put();
    fixed.d.s.at('2026-11-01T09:59:45Z');
    expect((await turn(fixed.d.a)).decided).toEqual([{ commitmentId: fixed.d.c.id, role: 'primary', outcome: 'accept' }]);

    const { d: left } = await missing();
    left.s.at(AFTER);
    expect((await turn(left.a)).decided).toEqual([]);
    left.s.at('2026-11-01T10:01:31Z');
    expect((await turn(left.a)).decided).toEqual([{ commitmentId: left.c.id, role: 'primary', outcome: 'reject' }]);
    expect(left.s.state(left.c.id).kind).toBe('Refunded');
  });

  it('decides nothing while a store is silent and no store has the piece, so the turn passes', async () => {
    const d = await delivered();
    d.w.down.add(STORE);
    const report = await turn(d.a);
    expect(report.decided).toEqual([]);
    expect(report.refused[0]!.problem).toMatchObject({ type: 'adjudicator_unavailable', detail: expect.stringContaining('did not answer') });
    expect(d.s.state(d.c.id).kind).toBe('Delivered');
    expect([...d.s.records.values()]).toEqual([]);
  });

  it('does not let one silent store stop a deal whose other store has every piece', async () => {
    const d = await delivered();
    d.w.down.add(OTHER);
    expect((await turn(d.a)).decided[0]!.outcome).toBe('accept');
  });

  it('stops a store that never finishes, and decides nothing', async () => {
    const hang: StoreRead = (_url, { signal }) => new Promise((_, no) => signal.addEventListener('abort', () => no(new Error('aborted'))));
    const d = await delivered(undefined, { over: { files: { sellers: [SELLER.address], readTimeoutMs: 30 } }, read: hang });
    const report = await turn(d.a);
    expect(report.decided).toEqual([]);
    expect(report.refused[0]!.problem.detail).toContain('did not answer');
  });
});

describe('who takes a deal with files', () => {
  it('a host that cannot fetch files does not list the kind, and declines the offer', async () => {
    const d = await offered([CHECK], { fetches: false });
    expect(d.a.registration().checkKinds).not.toContain('files_present');
    expect(d.report.declined[0]!.reason).toContain('does not run the check kind files_present');
  });

  it('a host that can lists it', async () => {
    const d = await offered([CHECK]);
    expect(d.a.registration().checkKinds).toContain('files_present');
    expect(d.report.accepted).toEqual([d.c.id]);
  });

  it.each<[string, unknown[], unknown, string]>([
    ['a rubric, whose judges would see the key to the files', [CHECK], RUBRIC, 'no rubric'],
    ['two files checks', [CHECK, { ...CHECK, id: 'more' }], undefined, 'take one'],
    ['more bytes than it reads', [{ ...CHECK, maxBytes: 2 ** 40 }], undefined, 'at most'],
    ['a store on its own network', [{ ...CHECK, stores: ['https://db.internal/'] }], undefined, 'public internet'],
    ['a store named by number', [{ ...CHECK, stores: ['https://10.0.0.1/'] }], undefined, 'named host'],
    ['a store with a port', [{ ...CHECK, stores: ['https://files.example.com:8443/'] }], undefined, 'named host'],
    ['a store without https', [{ ...CHECK, stores: ['http://files.example.com/'] }], undefined, 'https'],
    ['a store path that climbs', [{ ...CHECK, stores: ['https://files.example.com/a/../b/'] }], undefined, 'named host'],
  ])('declines %s', async (_name, checks, rubric, why) => {
    const d = await offered(checks, rubric ? { rubric } : {});
    expect(d.report.accepted).toEqual([]);
    expect(d.report.declined[0]!.reason).toContain(why);
    expect(d.w.reads).toEqual([]);
  });
});

describe('how many file deals it takes', () => {
  const over = (files: Partial<NonNullable<AdjudicatorConfig['files']>>) => ({ over: { files: { sellers: [SELLER.address], ...files } } });

  it('declines a seller it does not name, and lists the kind only when it names one', async () => {
    const d = await offered([CHECK], over({ sellers: [BUYER.address] }));
    expect(d.report.declined[0]!.reason).toContain('only from sellers it names');
    const none = await offered([CHECK], over({ sellers: [] }));
    expect(none.a.registration().checkKinds).not.toContain('files_present');
  });

  it('declines more bytes than it can count on fetching between deliverBy and judgeBy', async () => {
    expect((await offered([CHECK], over({ bytesPerSec: 10 }))).report.declined[0]!.reason).toContain('the terms leave 120 s between deliverBy and judgeBy');
  });

  it('takes a few at once from one seller, never counts a deal with no files, and frees the place when a deal is decided', async () => {
    const d = await offered([ORDER, CHECK], over({ maxOpenPerSeller: 1 }));
    expect(d.report.accepted).toEqual([d.c.id]);
    const offer = (checks: unknown[], n: number) => {
      const c = makeCommitment({ primary: A.address, fallback: B.address, appeal: C.address, policyHash: policyHashOf(d.a.policy), registryHash: reg.hash, buyer: BUYER, seller: SELLER, acceptance: { deterministicChecks: checks, rubric: { criteria: [], passThreshold: 0 } } as unknown as Commitment['acceptance'], format: 'application/json', timing: { appealDecideSec: 300 - n } });
      d.s.offer(c);
      return c.id;
    };
    const second = offer([CHECK], 1);
    const plain = offer([ORDER], 2);
    const report = await d.a.runOnce();
    expect(report.accepted).toEqual([plain]);
    expect(report.declined).toEqual([{ commitmentId: second, reason: expect.stringContaining('already has 1 deal with files open') }]);
    d.s.fund(d.c.id);
    await d.s.deliver(d.c.id, JSON.stringify({ order: 7, files: d.w.list }), [A, B, C, BUYER].map((p) => ({ recipient: p.address, publicKey: p.enc.publicKey })), (x) => ({ ...x, plaintextMime: 'application/json' }));
    expect((await turn(d.a)).decided[0]!.outcome).toBe('accept');
    expect(d.s.state(second).kind).toBe('AcceptedByAdjudicator');
  });
});

describe('the https file reader', () => {
  const options = () => ({ maxBytes: 4, signal: AbortSignal.timeout(1000) });
  const answer = (status: number, body?: string, headers?: Record<string, string>) => httpsFileStore(async () => new Response(body ?? null, { status, ...(headers ? { headers } : {}) }));

  it('asks for no redirect and sends the limit of time with the request', async () => {
    const calls: RequestInit[] = [];
    const read = httpsFileStore(async (_url, init) => (calls.push(init!), new Response('abcd')));
    const o = options();
    expect(new TextDecoder().decode((await read('https://x.example/', o))!)).toBe('abcd');
    expect(calls[0]).toMatchObject({ redirect: 'manual', signal: o.signal });
  });

  it('takes 404 and 410 as "not held", and an answer over the limit or any other status as no answer', async () => {
    for (const status of [404, 410]) expect(await answer(status)('https://x.example/', options())).toBeNull();
    await expect(answer(200, 'abcde')('https://x.example/', options())).rejects.toThrow('more bytes');
    for (const status of [302, 401, 403, 429, 500, 503]) await expect(answer(status, undefined, { location: 'https://y.example/' })('https://x.example/', options())).rejects.toThrow(String(status));
  });
});
