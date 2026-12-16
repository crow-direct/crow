import { encodePublicKey, packFiles, type PackedList } from '@holdback/core/crypto';
import { sealTerms, termsOf, type Commitment } from '@holdback/core';
import { fakeProvider, loadRegistry, type RegistryDoc, type StoreRead } from '@holdback/judgment';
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
const recipients = [A, B, C, BUYER].map((p) => ({ recipient: p.address, publicKey: p.enc.publicKey }));
const GOOD = 'https://good.example.org/';
const BAD = 'https://bad.example.org/';
const ORDER = { id: 'order', type: 'json_schema', required: true, schema: { type: 'object', required: ['order'], properties: { order: { const: 7 } } } };
const filesAt = (stores: string[]) => ({ id: 'files', type: 'files_present', required: true, list: '/files', stores, maxBytes: 100_000, maxFiles: 5 });
const wait = (ms: number) => new Promise((yes) => setTimeout(yes, ms));

afterEach(() => vi.useRealTimers());

function bench(p: typeof A, name: string, s: TestSettlement, over: Partial<AdjudicatorConfig> = {}) {
  const adj = new Adjudicator({
    address: p.address, name, signingKey: p.key, encryptionSecretKey: p.enc.secretKey, seedSecret: keccak256(p.key), policy: defaultPolicy(`${name}/p1`), registry: reg, registryUri: 'file:///config/judges.yaml',
    fee: { min: tusd('25000000') }, domain: DOMAIN, provider: fakeProvider({}), settlement: s, trustedAdjudicators: [A.address, B.address, C.address], files: { sellers: [SELLER.address], maxOpenPerSeller: 100, pieceMs: 0, bytesPerSec: 1e9 }, ...over,
  });
  s.register({ ...adj.registration(), pool: {} as never, poolTermsHash: `0x${'00'.repeat(32)}`, status: 'active' });
  return adj;
}

async function pack(pieceCount: number) {
  const pieces = new Map<string, Uint8Array>();
  const content = Uint8Array.from({ length: pieceCount * 16 }, (_, i) => i & 0xff);
  const list = await packFiles([{ path: 'a.bin', bytes: content.length, open: () => [content] }], { pieceBytes: 16, put: async (id, piece) => void pieces.set(id.slice(7), piece) });
  return { list, pieces };
}
const idOf = (url: string) => url.slice(url.lastIndexOf('/') + 1);

function world(read: StoreRead, over: Partial<AdjudicatorConfig> = {}) {
  const s = new TestSettlement();
  s.file = read;
  const a = bench(A, 'bench-a', s, over);
  const b = bench(B, 'bench-b', s, over);
  bench(C, 'bench-c', s);
  let n = 0;
  const add = async (checks: unknown[], body: unknown, o: { at?: string; timing?: object; deliver?: boolean } = {}) => {
    s.at('2026-11-01T09:00:00Z');
    const acceptance = { deterministicChecks: checks, rubric: { criteria: [], passThreshold: 0 } } as unknown as Commitment['acceptance'];
    const c = makeCommitment({ primary: A.address, fallback: B.address, appeal: C.address, policyHash: policyHashOf(a.policy), registryHash: reg.hash, buyer: BUYER, seller: SELLER, acceptance, format: 'application/json', timing: { appealDecideSec: 300 - ++n, ...o.timing } });
    s.offer(c);
    const r = await a.runOnce();
    expect(r.accepted).toContain(c.id);
    s.fund(c.id);
    const deliver = async () => {
      s.at((o.at ?? '2026-11-01T09:55:00Z') as never);
      await s.deliver(c.id, JSON.stringify(body), recipients, (x) => ({ ...x, plaintextMime: 'application/json' }));
    };
    if (o.deliver !== false) await deliver();
    return { id: c.id, deliver };
  };
  return { s, a, b, add };
}

const lane = (readTimeoutMs: number) => ({ files: { sellers: [SELLER.address], maxOpenPerSeller: 100, pieceMs: 0, bytesPerSec: 1e9, readTimeoutMs } });

describe('files_present: fetching in its own lane', () => {
  it.each([[31, 'control: 31 other deals'], [32, '32 other deals'], [64, '64 other deals']])('attack.files-evict-progress: %i waiting deals must not wipe the progress of a long delivery (%s)', async (others) => {
    const big = await pack(40);
    const asked: string[] = [];
    const read: StoreRead = async (url) => {
      if (url.startsWith(BAD)) return null;
      await wait(10);
      asked.push(idOf(url));
      return big.pieces.get(idOf(url)) ?? null;
    };
    const w = world(read, lane(100));
    const tiny = await pack(1);
    const queued = [];
    for (let i = 0; i < others; i++) queued.push(await w.add([filesAt([BAD])], { files: tiny.list }, { deliver: false }));
    const honest = await w.add([filesAt([GOOD])], { files: big.list }, { deliver: false });
    for (const q of [...queued, honest]) await q.deliver();
    for (let pass = 0; pass < 12 && w.s.state(honest.id).kind === 'Delivered'; pass++) await turn(w.a);
    const first = big.list.pieces[0]!.slice(7);
    expect({ state: w.s.state(honest.id).kind, timesPieceOneWasFetched: asked.filter((x) => x === first).length }).toEqual({ state: 'Released', timesPieceOneWasFetched: 1 });
  }, 60_000);

  it('attack.files-list-timeout-wipes-progress: one slow answer from the task list must not throw away checked pieces', async () => {
    const big = await pack(40);
    const asked: string[] = [];
    const read: StoreRead = async (url) => (await wait(10), asked.push(idOf(url)), big.pieces.get(idOf(url)) ?? null);
    const w = world(read, { ...lane(100), storeReadTimeoutMs: 500 });
    await w.add([filesAt([GOOD])], { files: big.list });
    await w.a.runOnce();
    await wait(60);
    expect(asked.length).toBeGreaterThan(2);
    const real = w.s.tasks.bind(w.s);
    w.s.tasks = () => new Promise(() => {});
    expect((await w.a.runOnce()).unavailable).toHaveLength(1);
    w.s.tasks = real;
    expect((await turn(w.a)).decided[0]!.outcome).toBe('accept');
    const first = big.list.pieces[0]!.slice(7);
    expect(asked.filter((x) => x === first)).toHaveLength(1);
  });

  const hang: StoreRead = (_url, { signal }) => new Promise((_, no) => signal.addEventListener('abort', () => no(new Error('aborted')), { once: true }));

  it.each([[4, 'control'], [13, 'attack'], [60, 'more']])('attack.files-new-deals-flood: %i deals with a dead store, delivered with an honest one, do not delay it (%s)', async (n) => {
    const small = await pack(2);
    const w = world(async (url, o) => (url.startsWith(BAD) ? hang(url, o) : (small.pieces.get(idOf(url)) ?? null)), lane(5000));
    const queued = [];
    for (let i = 0; i < n; i++) queued.push(await w.add([filesAt([BAD])], { files: small.list }, { deliver: false, at: '2026-11-01T09:59:59Z' }));
    const honest = await w.add([filesAt([GOOD])], { files: small.list }, { deliver: false, at: '2026-11-01T09:59:59Z' });
    for (const q of [...queued, honest]) await q.deliver();
    w.s.at('2026-11-01T10:00:00Z');
    await w.a.runOnce();
    await wait(50);
    await w.a.runOnce();
    expect(w.s.state(honest.id).kind).toBe('Released');
    for (const q of queued) w.a.forget(q.id as `0x${string}`);
    await w.a.filesIdle();
  }, 60_000);

  it('attack.files-block-plain-deals: a deal with no files is judged in the same pass, whatever the file deals wait for', async () => {
    const small = await pack(2);
    const w = world(hang, lane(60_000));
    const timing = { judgeBy: '2026-11-01T10:01:00Z', fallbackBy: '2026-11-01T10:02:00Z' };
    const queued = [];
    for (let i = 0; i < 6; i++) queued.push(await w.add([filesAt([BAD])], { files: small.list }, { deliver: false, at: '2026-11-01T09:59:59Z', timing }));
    const plain = await w.add([ORDER], { order: 7 }, { deliver: false, at: '2026-11-01T09:59:59Z', timing });
    for (const q of [...queued, plain]) await q.deliver();
    w.s.at('2026-11-01T10:00:01Z');
    await w.a.runOnce();
    expect(w.s.state(plain.id).kind).toBe('Released');
    for (const q of queued) w.a.forget(q.id as `0x${string}`);
    await w.a.filesIdle();
  });

  it('attack.files-early-reject: with a judge window under the cure margin, a piece missing before deliverBy must not be a final reject', async () => {
    const small = await pack(2);
    const held = new Map<string, Uint8Array>();
    const w = world(async (url) => held.get(idOf(url)) ?? null);
    const d = await w.add([filesAt([GOOD])], { files: small.list }, { timing: { judgeBy: '2026-11-01T10:00:59Z', fallbackBy: '2026-11-01T10:02:00Z' } });
    await turn(w.a);
    expect(Date.parse(w.s.now())).toBeLessThan(Date.parse('2026-11-01T10:00:00Z'));
    small.pieces.forEach((v, k) => held.set(k, v));
    expect(w.s.state(d.id).kind).toBe('Delivered');
    w.s.at('2026-11-01T10:00:01Z');
    await turn(w.a);
    expect(w.s.state(d.id).kind).toBe('Released');
  });

  it('attack.files-short-turn: a turn that ends 20 s after deliverBy still leaves the seller until deliverBy, and leaves a single look to the fallback', async () => {
    const small = await pack(2);
    const w = world(async () => null);
    const d = await w.add([filesAt([GOOD])], { files: small.list }, { at: '2026-11-01T09:59:40Z', timing: { judgeBy: '2026-11-01T10:00:20Z', fallbackBy: '2026-11-01T10:02:00Z' } });
    w.s.at('2026-11-01T09:59:55Z');
    await turn(w.a);
    await turn(w.a);
    expect(w.s.state(d.id).kind).toBe('Delivered');
    w.s.at('2026-11-01T10:00:02Z');
    await turn(w.a);
    expect(w.s.state(d.id).kind).toBe('Delivered');
    w.s.at('2026-11-01T10:01:40Z');
    await w.b.runOnce();
    await turn(w.b);
    expect(w.s.state(d.id).kind).toBe('Refunded');
  });

  it('attack.files-forgotten: forgetting a deal stops its fetch, and no later piece is asked for', async () => {
    const small = await pack(3);
    const signals: AbortSignal[] = [];
    const w = world((url, o) => (signals.push(o.signal), hang(url, o)), lane(60_000));
    const d = await w.add([filesAt([GOOD, BAD])], { files: small.list });
    await w.a.runOnce();
    await wait(20);
    w.a.forget(d.id as `0x${string}`);
    await wait(20);
    expect(signals.map((x) => x.aborted)).toEqual([true]);
  });

  it('attack.files-two-passes-at-once: overlapping passes must not corrupt the saved reader and reject good work', async () => {
    const big = await pack(40);
    const w = world(async (url) => (await wait(10), big.pieces.get(idOf(url)) ?? null), lane(100));
    const d = await w.add([filesAt([GOOD])], { files: big.list });
    for (let i = 0; i < 6 && w.s.state(d.id).kind === 'Delivered'; i++) await Promise.all([turn(w.a), turn(w.a)]);
    expect({ state: w.s.state(d.id).kind, why: [...w.s.records.values()].map((r) => r.deterministic) }).toMatchObject({ state: 'Released' });
  });

  it('attack.files-truncated-no-cure: a half-uploaded piece found before deliverBy gets a cure notice', async () => {
    const small = await pack(2);
    const w = world(async (url) => small.pieces.get(idOf(url))?.slice(0, 20) ?? null);
    await w.add([filesAt([GOOD])], { files: small.list });
    const r = await turn(w.a);
    expect(r.cured[0]!.detail).toContain('serves 20 bytes for piece 1 of 2, and a piece has 44');
    expect({ cured: r.cured.length, told: r.refused.map((x) => x.problem.detail) }).toMatchObject({ cured: 1 });
  });

  it('attack.files-outage-404: one 404 after deliverBy, healed 30 s later, must not refund good work for good', async () => {
    const small = await pack(2);
    let down = true;
    const w = world(async (url) => (down ? null : (small.pieces.get(idOf(url)) ?? null)));
    const d = await w.add([filesAt([GOOD])], { files: small.list });
    w.s.at('2026-11-01T10:00:05Z');
    await turn(w.a);
    down = false;
    w.s.at('2026-11-01T10:00:35Z');
    await turn(w.a);
    expect(w.s.state(d.id).kind).toBe('Released');
  });

  it('attack.files-sealed-progress: a sealed deal does not tell the public it delivers files, nor how many pieces', async () => {
    const small = await pack(3) as { list: PackedList; pieces: Map<string, Uint8Array> };
    const s = new TestSettlement();
    let n = 0;
    s.file = async (url) => {
      if (n++ > 0) throw new Error('down');
      return small.pieces.get(idOf(url)) ?? null;
    };
    const a = bench(A, 'bench-a', s);
    bench(B, 'bench-b', s);
    bench(C, 'bench-c', s);
    const acceptance = { deterministicChecks: [filesAt([GOOD])], rubric: { criteria: [], passThreshold: 0 } } as unknown as Commitment['acceptance'];
    const base = makeCommitment({ primary: A.address, fallback: B.address, appeal: C.address, policyHash: policyHashOf(a.policy), registryHash: reg.hash, buyer: BUYER, seller: SELLER, acceptance, format: 'application/json' });
    const terms = { ...termsOf(base), deliverable: { ...base.deliverable, sellerEncryptionPublicKey: encodePublicKey(SELLER.enc.publicKey) }, disclosure: { level: 'private' } } as ReturnType<typeof termsOf> & Commitment;
    const { sealed, id } = await sealTerms(terms, [A, B, C, BUYER, SELLER].map((p) => ({ recipient: p.address, publicKey: p.enc.publicKey })));
    s.offer({ ...sealed, id, signatures: base.signatures } as unknown as Commitment);
    expect((await a.runOnce()).accepted).toEqual([id]);
    s.fund(id);
    s.at('2026-11-01T09:55:00Z');
    await s.deliver(id, JSON.stringify({ files: small.list }), recipients, (x) => ({ ...x, plaintextMime: 'application/json' }));
    const r = await turn(a);
    expect(r.refused[0]!.problem.detail).not.toMatch(/piece|files/);
  });

  it('attack.files-swap-after-check: bytes changed in the store after a piece was checked change nothing', async () => {
    const big = await pack(30);
    const read: StoreRead = async (url) => (await wait(10), big.pieces.get(idOf(url)) ?? null);
    const w = world(read, lane(100));
    const d = await w.add([filesAt([GOOD])], { files: big.list });
    await w.a.runOnce();
    await wait(30);
    const last = big.list.pieces.at(-1)!.slice(7);
    const changed = big.pieces.get(last)!.slice();
    changed[20]! ^= 1;
    big.pieces.set(last, changed);
    for (let i = 0; i < 6 && w.s.state(d.id).kind === 'Delivered'; i++) {
      w.s.at(`2026-11-01T10:0${i < 3 ? 0 : 1}:${(i % 3) * 20 + 5 < 10 ? '05' : (i % 3) * 20 + 5}Z`);
      await turn(w.a);
    }
    expect(w.s.state(d.id).kind).toBe('Refunded');
  });

  it('attack.files-shared-progress: two deals with the same list keep separate progress', async () => {
    const small = await pack(3);
    const w = world(async (url) => (url.startsWith(GOOD) ? (small.pieces.get(idOf(url)) ?? null) : null));
    const good = await w.add([filesAt([GOOD])], { files: small.list });
    const bad = await w.add([filesAt([BAD])], { files: small.list });
    w.s.at('2026-11-01T10:00:05Z');
    await turn(w.a);
    await turn(w.a);
    w.s.at('2026-11-01T10:01:06Z');
    await turn(w.a);
    expect([w.s.state(good.id).kind, w.s.state(bad.id).kind]).toEqual(['Released', 'Refunded']);
  });
});
