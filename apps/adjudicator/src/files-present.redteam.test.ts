import { createCipheriv, createHash } from 'node:crypto';
import type { Commitment } from '@holdback/core';
import { packFiles, type PackedList } from '@holdback/core/crypto';
import { fakeProvider, loadRegistry, storeFault, type JudgeRequest, type RegistryDoc, type StoreRead } from '@holdback/judgment';
import { keccak256 } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DOMAIN, makeCommitment, party, TestSettlement, tusd } from './_sim.js';
import { httpsFileStore } from './file-store.js';
import { defaultPolicy, policyHashOf } from './policy.js';
import { Adjudicator, type AdjudicatorConfig } from './service.js';
import { accepted, deskOf } from './_verdicts.js';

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
const BEFORE = '2026-11-01T09:59:30Z';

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

async function offered(checks: readonly unknown[], options: { rubric?: unknown; fetches?: boolean; read?: StoreRead; over?: Partial<AdjudicatorConfig> } = {}) {
  const s = new TestSettlement();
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
  const acceptance = { deterministicChecks: checks, rubric: options.rubric ?? { criteria: [], passThreshold: 0 } } as unknown as Commitment['acceptance'];
  const c = makeCommitment({ primary: A.address, fallback: B.address, appeal: C.address, policyHash: policyHashOf(a.policy), registryHash: reg.hash, buyer: BUYER, seller: SELLER, acceptance, format: 'application/json' });
  s.offer(c);
  const report = await a.runOnce();
  return { s, a, b, c, w, report };
}

async function delivered(body: (w: World) => unknown = (w) => ({ order: 7, files: w.list }), options: { over?: Partial<AdjudicatorConfig>; read?: StoreRead } = {}) {
  const d = await offered([ORDER, CHECK], options);
  expect(d.report.accepted).toEqual([d.c.id]);
  d.s.fund(d.c.id);
  d.s.at('2026-11-01T09:59:00Z');
  await d.s.deliver(d.c.id, JSON.stringify(body(d.w)), [A, B, C, BUYER].map((p) => ({ recipient: p.address, publicKey: p.enc.publicKey })), (x) => ({ ...x, plaintextMime: 'application/json' }));
  return d;
}

const recipients = [A, B, C, BUYER].map((p) => ({ recipient: p.address, publicKey: p.enc.publicKey }));
const hang: StoreRead = (_url, { signal }) => new Promise((_, no) => signal.addEventListener('abort', () => no(new Error('aborted')), { once: true }));
const hex = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const DATA_KEY = Buffer.alloc(32, 7);

function craft(plains: Uint8Array[], files: unknown[], over: { index?: (i: number) => number } = {}) {
  const pieces = new Map<string, Uint8Array>();
  const ids = plains.map((plain, i) => {
    const c = createCipheriv('aes-256-gcm', DATA_KEY, Buffer.alloc(12, i + 1));
    c.setAAD(Buffer.from(`packed-files-1:${over.index ? over.index(i) : i}`));
    const piece = new Uint8Array(Buffer.concat([Buffer.alloc(12, i + 1), c.update(plain), c.final(), c.getAuthTag()]));
    pieces.set(hex(piece), piece);
    return `sha256:${hex(piece)}`;
  });
  return { pieces, list: { format: 'packed-files-1', pieceBytes: plains[0]!.length, dataKey: DATA_KEY.toString('base64url'), pieces: ids, files } };
}
const fileOf = (path: string, b: Uint8Array) => ({ path, bytes: b.length, sha256: `sha256:${hex(b)}` });
const serve = (pieces: Map<string, Uint8Array>): StoreRead => async (url) => pieces.get(url.slice(url.lastIndexOf('/') + 1)) ?? null;

async function crafted(made: ReturnType<typeof craft>, text?: string) {
  const d = await offered([CHECK], { read: serve(made.pieces) });
  d.s.fund(d.c.id);
  d.s.at('2026-11-01T09:59:00Z');
  await d.s.deliver(d.c.id, text ?? JSON.stringify({ files: made.list }), recipients, (x) => ({ ...x, plaintextMime: 'application/json' }));
  return { d, report: await d.a.runOnce() };
}

describe('faults the red team found, now closed', () => {
  it('attack.files-key-to-judges: terms with an optional check are declined, so a failed one cannot send the data key to the judges', async () => {
    const seen: JudgeRequest[] = [];
    const inner = fakeProvider({});
    const provider = { complete: (r: JudgeRequest) => (seen.push(r), inner.complete(r)) };
    const optional = { id: 'opt', type: 'json_schema', required: false, schema: { type: 'object', required: ['never'] } };
    const d = await offered([optional, CHECK], { over: { provider } });
    expect(d.report.accepted).toEqual([]);
    expect(d.report.declined[0]!.reason).toContain('every check in the terms to be required');
    expect(seen).toEqual([]);
  });

  it('neutrality.files-store-hangs: a store that never answers does not stop a deal whose second store has every piece', async () => {
    let pieces = new Map<string, Uint8Array>();
    const asked: string[] = [];
    const read: StoreRead = (url, o) => (asked.push(url), url.startsWith(STORE) ? hang(url, o) : serve(pieces)(url, o));
    const d = await delivered((w) => ((pieces = w.pieces), { order: 7, files: w.list }), { read, over: { filesTimeoutMs: 2000, fileReadTimeoutMs: 20 } });
    expect((await d.a.runOnce()).decided).toEqual([]);
    expect((await d.a.runOnce()).decided[0]!.outcome).toBe('accept');
    expect(asked.filter((u) => u.startsWith(STORE))).toHaveLength(1);
  });

  it('attack.files-stale-miss: a piece put back before deliverBy is fetched again and accepted', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 });
    const d = await delivered();
    const id = d.w.list.pieces[1]!.slice(7);
    const piece = d.w.pieces.get(id)!;
    d.w.pieces.delete(id);
    d.s.at(BEFORE);
    expect((await d.a.runOnce()).cured).toHaveLength(1);
    d.w.pieces.set(id, piece);
    const reads = d.w.reads.length;
    d.s.at('2026-11-01T10:00:05Z');
    vi.setSystemTime(1_035_000);
    expect((await d.a.runOnce()).decided[0]!.outcome).toBe('accept');
    expect(d.w.reads.length).toBeGreaterThan(reads);
    expect(d.s.state(d.c.id).kind).toBe('Released');
  });

  it('attack.files-slow-deals: a deal known to be slow waits behind the others, and a pass has a limit of time for files', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 });
    const s = new TestSettlement();
    const { list, pieces } = await packed();
    const reads: string[] = [];
    s.file = (url, o) => (reads.push(url), url.startsWith(STORE) ? serve(pieces)(url, o) : hang(url, o));
    const limits = { filesTimeoutMs: 60, fileReadTimeoutMs: 60, storeReadTimeoutMs: 10 };
    const a = bench(A, 'bench-a', s, limits);
    bench(B, 'bench-b', s);
    bench(C, 'bench-c', s);
    const add = async (n: number, store: string) => {
      s.at('2026-11-01T09:00:00Z');
      const acceptance = { deterministicChecks: [{ ...CHECK, stores: [store] }], rubric: { criteria: [], passThreshold: 0 } } as unknown as Commitment['acceptance'];
      const c = makeCommitment({ primary: A.address, fallback: B.address, appeal: C.address, policyHash: policyHashOf(a.policy), registryHash: reg.hash, buyer: BUYER, seller: SELLER, acceptance, format: 'application/json', timing: { appealDecideSec: 300 + n } });
      s.offer(c);
      await a.runOnce();
      s.fund(c.id);
      s.at('2026-11-01T09:59:00Z');
      await s.deliver(c.id, JSON.stringify({ files: list }), recipients, (x) => ({ ...x, plaintextMime: 'application/json' }));
      return c.id;
    };
    for (const n of [1, 2, 3, 4]) await add(n, OTHER);
    await a.runOnce();
    const good = await add(9, STORE);
    vi.setSystemTime(1_100_000);
    reads.length = 0;
    const report = await a.runOnce();
    expect(report.decided.map((x) => x.commitmentId)).toEqual([good]);
    expect(reads[0]!.startsWith(STORE)).toBe(true);
    expect(reads.filter((u) => u.startsWith(OTHER)).length).toBeLessThanOrEqual(3);
    expect(report.refused.some((x) => x.problem.detail.includes('other deals used the time'))).toBe(true);
  });

  it('attack.files-slow-no: deals whose stores say "not held" just under the read limit do not keep an honest deal waiting', async () => {
    const s = new TestSettlement();
    const { list, pieces } = await packed();
    const slowNo: StoreRead = () => new Promise((yes) => setTimeout(() => yes(null), 35));
    s.file = (url, o) => (url.startsWith(STORE) ? serve(pieces)(url, o) : slowNo(url, o));
    const a = bench(A, 'bench-a', s, { filesTimeoutMs: 120, fileReadTimeoutMs: 40 });
    bench(B, 'bench-b', s);
    bench(C, 'bench-c', s);
    const ids: string[] = [];
    for (const [n, stores] of [[1, ['a', 'b', 'c', 'd']], [2, ['e', 'f', 'g', 'h']], [3, null]] as const) {
      s.at('2026-11-01T09:00:00Z');
      const acceptance = { deterministicChecks: [{ ...CHECK, stores: stores ? stores.map((x) => `https://${x}.example.org/`) : [STORE] }], rubric: { criteria: [], passThreshold: 0 } } as unknown as Commitment['acceptance'];
      const c = makeCommitment({ primary: A.address, fallback: B.address, appeal: C.address, policyHash: policyHashOf(a.policy), registryHash: reg.hash, buyer: BUYER, seller: SELLER, acceptance, format: 'application/json', timing: { appealDecideSec: 300 + n } });
      s.offer(c);
      await a.runOnce();
      s.fund(c.id);
      s.at('2026-11-01T09:59:00Z');
      await s.deliver(c.id, JSON.stringify({ files: list }), recipients, (x) => ({ ...x, plaintextMime: 'application/json' }));
      ids.push(c.id);
    }
    const decided: string[] = [];
    for (let pass = 0; pass < 2 && !decided.includes(ids[2]!); pass++) decided.push(...(await a.runOnce()).decided.map((x) => x.commitmentId));
    expect(decided).toContain(ids[2]);
  });

  it('attack.files-late-no: a piece uploaded in time is not rejected on a "not held" from before deliverBy', async () => {
    const pieces = new Map<string, Uint8Array>();
    let gone = '';
    let clock: (t: string) => void = () => {};
    let first = true;
    const read: StoreRead = async (url, o) => {
      const id = url.slice(url.lastIndexOf('/') + 1);
      if (!first || id !== gone) return url.startsWith(STORE) ? serve(pieces)(url, o) : null;
      if (url.startsWith(STORE)) return null;
      first = false;
      clock('2026-11-01T10:00:05Z');
      return null;
    };
    const d = await delivered((w) => (w.pieces.forEach((v, k) => pieces.set(k, v)), (gone = w.list.pieces[1]!.slice(7)), { order: 7, files: w.list }), { read });
    clock = (t) => d.s.at(t);
    d.s.at('2026-11-01T09:59:58Z');
    const report = await d.a.runOnce();
    expect(first).toBe(false);
    expect(report.decided).toEqual([]);
    expect(report.refused[0]!.problem.detail).toContain('looks again before it decides');
    expect((await d.a.runOnce()).decided[0]!.outcome).toBe('accept');
  });

  it('attack.files-too-big-for-a-pass: checked pieces are kept, so a delivery longer than one pass finishes', async () => {
    const content = Uint8Array.from({ length: 320 }, (_, i) => i & 0xff);
    const made = craft(Array.from({ length: 20 }, (_, i) => content.subarray(i * 16, i * 16 + 16)), [fileOf('a.bin', content)]);
    const asked: string[] = [];
    const read: StoreRead = async (url, o) => (await new Promise((yes) => setTimeout(yes, 10)), asked.push(url), serve(made.pieces)(url, o));
    const d = await delivered(() => ({ order: 7, files: made.list }), { read, over: { filesTimeoutMs: 80, fileReadTimeoutMs: 60 } });
    let passes = 0;
    let decided: string[] = [];
    while (decided.length === 0 && passes < 40) {
      passes++;
      decided = (await d.a.runOnce()).decided.map((x) => x.outcome);
    }
    expect(decided).toEqual(['accept']);
    expect(passes).toBeGreaterThan(1);
    expect(asked.length).toBeLessThan(20 + 2 * passes);
  });

  it('attack.files-outage-page: a page sent with status 200 after deliverBy is no answer, so it refunds nobody', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 });
    const d = await delivered();
    const real = d.s.file!;
    const page = new TextEncoder().encode('<html>Back soon</html>');
    const e = await delivered(undefined, { read: async (url, o) => (Date.now() < 1_061_000 ? page : real(url, o)) });
    e.w.pieces.forEach((piece, id) => d.w.pieces.set(id, piece));
    e.s.at('2026-11-01T10:00:30Z');
    const report = await e.a.runOnce();
    expect(report.decided).toEqual([]);
    expect(report.refused[0]!.problem.detail).toContain('did not answer with a piece');
    vi.setSystemTime(1_062_000);
    expect((await e.a.runOnce()).decided[0]!.outcome).toBe('accept');
  });

  it('attack.files-hidden-limit: a list over the 1,000 pieces packed-files-1 allows is refused, as the guide says', async () => {
    const content = new Uint8Array(1001).fill(3);
    const made = craft(Array.from({ length: 1001 }, (_, i) => content.subarray(i, i + 1)), [fileOf('a.bin', content)]);
    const { d, report } = await crafted(made);
    expect(report.decided[0]!.outcome).toBe('reject');
    expect(d.s.state(d.c.id).kind).toBe('Refunded');
  });

  it('attack.files-repeated-key: two lists under one key are refused', async () => {
    const b = new Uint8Array(16).fill(5);
    const made = craft([b], [fileOf('a.bin', b)]);
    const decoy = { ...made.list, pieces: [`sha256:${'0'.repeat(64)}`] };
    const { report } = await crafted(made, `{"files":${JSON.stringify(decoy)},"files":${JSON.stringify(made.list)}}`);
    expect(report.decided[0]!.outcome).toBe('reject');
  });

  it('attack.files-verdict-desk: the signed-verdict desk, which fetches no file, declines the kind', async () => {
    const desk = deskOf();
    await expect(accepted(desk, { attempts: 1, deliverable: { kind: 'document', description: 'files', format: 'application/json', salt: `0x${'11'.repeat(32)}` } as never, acceptance: { deterministicChecks: [CHECK], rubric: { criteria: [], passThreshold: 0 } } as never })).rejects.toThrow('needs a second file');
  });

  it('attack.files-small-chunks: one-byte chunks hold little more than the piece itself', async () => {
    const total = 500_000;
    let sent = 0;
    let peak = 0;
    const before = process.memoryUsage().heapUsed;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent++ < total) return c.enqueue(new Uint8Array(1));
        peak = process.memoryUsage().heapUsed - before;
        c.close();
      },
    });
    const read = httpsFileStore(async () => new Response(body));
    expect((await read('https://x.example/', { maxBytes: total, signal: AbortSignal.timeout(60_000) }))!.length).toBe(total);
    expect(peak).toBeLessThan(60 * total);
  }, 60_000);

  it.each(['https://127.0.0.1.nip.io/', 'https://localtest.me/', 'https://kubernetes.default.svc/', 'https://vault.corp/', 'https://router.lan/'])('attack.files-private-name: %s passes the name rules, so a host that can reach a private network must check the address it connects to', (store) => {
    expect(storeFault(store)).toBeUndefined();
  });
});

describe('attacks that failed', () => {
  const b = new Uint8Array(16).fill(5);
  const two = [new Uint8Array(16).fill(1), new Uint8Array(16).fill(2)];
  const whole = new Uint8Array([...two[0]!, ...two[1]!]);
  const good = craft([b], [fileOf('a.bin', b)]);
  const padded = new Uint8Array(16);
  padded.set([5, 5, 5, 5]);
  const hidden = padded.slice();
  hidden[15] = 9;
  const swapped = craft(two, [fileOf('a.bin', whole)]);
  swapped.list.pieces.reverse();
  it.each<[string, ReturnType<typeof craft>, string, string?]>([
    ['nothing (control)', good, 'accept'],
    ['bytes hidden in the padding', craft([hidden], [fileOf('a.bin', padded.subarray(0, 4))]), 'reject'],
    ['pieces swapped', swapped, 'reject'],
    ['a piece bound to another place', craft(two, [fileOf('a.bin', whole)], { index: (i) => 1 - i }), 'reject'],
    ['paths that differ by case', craft([b], [fileOf('a', b.subarray(0, 8)), fileOf('A', b.subarray(8))]), 'reject'],
    ['a path that is a file and a folder', craft([b], [fileOf('a', b.subarray(0, 8)), fileOf('a/b', b.subarray(8))]), 'reject'],
    ['an empty file', craft([b], [fileOf('a', b), { path: 'z', bytes: 0, sha256: `sha256:${hex(new Uint8Array())}` }]), 'reject'],
    ['an extra field that marks a file as missing', { ...good, list: { ...good.list, absent: ['z.bin'] } as never }, 'reject'],
    ['a list behind __proto__', good, 'reject', `{"__proto__":{"files":${JSON.stringify(good.list)}}}`],
    ['a Unicode tag character in a path', craft([b], [fileOf('a\u{E0041}.bin', b)]), 'reject'],
  ])('attack.files-list: %s', async (_name, made, outcome, text) => {
    const { d, report } = await crafted(made, text);
    expect(report.decided[0]!.outcome).toBe(outcome);
    expect(JSON.stringify([...d.s.records.values()])).not.toContain(made.list.dataKey);
  });

  it.each(['https://127.0.0.1/', 'https://0x7f.1/', 'https://2130706433/', 'https://a.internal/', 'https://localhost/', 'https://a.example./', 'https://user@a.example/', 'https://a.example/x?y/', 'https://a.example/%2e%2e/', 'https://a.example\n/', 'HTTPS://a.example/'])('attack.files-store-address: refuses %j', (store) => {
    expect(storeFault(store)).toBeDefined();
  });
});
