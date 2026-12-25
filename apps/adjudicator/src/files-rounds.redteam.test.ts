import { encodePublicKey, packFiles } from '@holdback/core/crypto';
import { sealTerms, termsOf, type Commitment } from '@holdback/core';
import { fakeProvider, loadRegistry, type RegistryDoc, type StoreRead } from '@holdback/judgment';
import { keccak256 } from 'viem';
import { describe, expect, it } from 'vitest';
import { DOMAIN, makeCommitment, party, TestSettlement, tusd } from './_sim.js';
import { turn } from './_files.js';
import { defaultPolicy, policyHashOf } from './policy.js';
import { Adjudicator, type AdjudicatorConfig } from './service.js';

const entry = (id: string, family: string) => ({ id, provider: 'openai-compatible' as const, family, model: `${id}-20260601`, status: 'active' as const });
const REGISTRY: RegistryDoc = { version: 1, judges: [entry('a-1', 'a'), entry('a-2', 'a'), entry('b-1', 'b'), entry('b-2', 'b'), entry('c-1', 'c'), entry('c-2', 'c')] };
const loaded = loadRegistry(REGISTRY);
if (!loaded.ok) throw new Error(loaded.error.detail);
const reg = loaded.value;
type P = ReturnType<typeof party>;
const [A, B, C, BUYER, SELLER, DEALKEY] = [1, 2, 3, 4, 5, 6].map(party) as [P, P, P, P, P, P];
const recipients = [A, B, C, BUYER].map((p) => ({ recipient: p.address, publicKey: p.enc.publicKey }));
const GOOD = 'https://good.example.org/';
const BAD = 'https://bad.example.org/';
const filesAt = (stores: string[], maxBytes = 100_000) => ({ id: 'files', type: 'files_present', required: true, list: '/files', stores, maxBytes, maxFiles: 5 });
const wait = (ms: number) => new Promise((yes) => setTimeout(yes, ms));
const idOf = (url: string) => url.slice(url.lastIndexOf('/') + 1);
const hang: StoreRead = (_url, { signal }) => new Promise((_, no) => signal.addEventListener('abort', () => no(new Error('aborted')), { once: true }));

function bench(p: P, name: string, s: TestSettlement, over: Partial<AdjudicatorConfig> = {}) {
  const adj = new Adjudicator({
    address: p.address, name, signingKey: p.key, encryptionSecretKey: p.enc.secretKey, seedSecret: keccak256(p.key), policy: defaultPolicy(`${name}/p1`), registry: reg, registryUri: 'file:///config/judges.yaml',
    fee: { min: tusd('25000000') }, domain: DOMAIN, provider: fakeProvider({}), settlement: s, trustedAdjudicators: [A.address, B.address, C.address], files: { sellers: [SELLER.address] }, ...over,
  });
  s.register({ ...adj.registration(), pool: {} as never, poolTermsHash: `0x${'00'.repeat(32)}`, status: 'active' });
  return adj;
}

async function pack(pieceCount: number, pieceBytes = 16) {
  const pieces = new Map<string, Uint8Array>();
  const content = Uint8Array.from({ length: pieceCount * pieceBytes }, (_, i) => i & 0xff);
  const list = await packFiles([{ path: 'a.bin', bytes: content.length, open: () => [content] }], { pieceBytes, put: async (id, piece) => void pieces.set(id.slice(7), piece) });
  return { list, pieces };
}

function world(read: StoreRead, over: Partial<AdjudicatorConfig> = {}) {
  const s = new TestSettlement();
  s.file = read;
  const a = bench(A, 'bench-a', s, over);
  const b = bench(B, 'bench-b', s, over);
  bench(C, 'bench-c', s);
  let n = 0;
  const offer = (checks: unknown[], timing: object = {}) => {
    const acceptance = { deterministicChecks: checks, rubric: { criteria: [], passThreshold: 0 } } as unknown as Commitment['acceptance'];
    const c = makeCommitment({ primary: A.address, fallback: B.address, appeal: C.address, policyHash: policyHashOf(a.policy), registryHash: reg.hash, buyer: BUYER, seller: SELLER, acceptance, format: 'application/json', timing: { appealDecideSec: 300 - ++n, ...timing } });
    s.offer(c);
    return c;
  };
  const deliver = async (id: Commitment['id'], body: unknown, at = '2026-11-01T09:59:59Z') => {
    s.at(at as never);
    await s.deliver(id, JSON.stringify(body), recipients, (x) => ({ ...x, plaintextMime: 'application/json' }));
  };
  const add = async (checks: unknown[], body: unknown, o: { at?: string; timing?: object } = {}) => {
    s.at('2026-11-01T09:00:00Z');
    const c = offer(checks, o.timing);
    expect((await a.runOnce()).accepted).toContain(c.id);
    s.fund(c.id);
    await deliver(c.id, body, o.at);
    return c.id;
  };
  return { s, a, b, add, offer, deliver };
}

describe('files_present, round three: the two looks', () => {
  it('attack.files-two-looks-seconds-apart: a 9 s outage at the end of a 70 s download must not refund whole work', async () => {
    const p = await pack(15);
    const last = p.list.pieces.at(-1)!.slice(7);
    const said: string[] = [];
    let outageEnds = Infinity;
    const w = world(async (url) => {
      w.s.clock += 5000;
      if (idOf(url) === last && w.s.clock < outageEnds) {
        if (outageEnds === Infinity) outageEnds = w.s.clock + 9001;
        said.push(w.s.now());
        return null;
      }
      return p.pieces.get(idOf(url)) ?? null;
    });
    const id = await w.add([filesAt([GOOD])], { files: p.list }, { timing: { judgeBy: '2026-11-01T10:10:00Z', fallbackBy: '2026-11-01T10:20:00Z' } });
    w.s.at('2026-11-01T10:00:01Z');
    for (let i = 0; i < 6 && w.s.state(id).kind === 'Delivered'; i++) {
      await turn(w.a);
      w.s.clock += 3000;
    }
    expect({ state: w.s.state(id).kind, said }).toMatchObject({ state: 'Released' });
  });

  it('attack.files-primary-one-look: a primary that sees one 404 in its last 30 s must not refund while the fallback still has its whole turn', async () => {
    const p = await pack(2);
    let down = true;
    const w = world(async (url) => (down ? null : (p.pieces.get(idOf(url)) ?? null)));
    const id = await w.add([filesAt([GOOD])], { files: p.list });
    w.s.at('2026-11-01T10:01:35Z');
    await turn(w.a);
    down = false;
    expect(w.s.state(id).kind).toBe('Delivered');
    w.s.at('2026-11-01T10:02:01Z');
    await w.b.runOnce();
    await turn(w.b);
    expect(w.s.state(id).kind).toBe('Released');
  });
});

describe('files_present, round three: the decline estimate', () => {
  it.each([
    ['2026-11-01T10:01:00Z', '2026-11-01T10:02:00Z', false],
    ['2026-11-01T10:02:00Z', '2026-11-01T10:04:00Z', true],
  ])('attack.files-estimate-ignores-pieces: 1,000 pieces at 100 ms each, judgeBy %s and fallbackBy %s: taken %s', async (judgeBy, fallbackBy, taken) => {
    const p = await pack(1000);
    const w = world(async (url) => {
      w.s.clock += 100;
      return p.pieces.get(idOf(url)) ?? null;
    });
    if (!taken) {
      w.s.at('2026-11-01T09:00:00Z');
      w.offer([filesAt([GOOD])], { judgeBy, fallbackBy });
      expect((await w.a.runOnce()).declined[0]!.reason).toContain('can take 109 s, and the terms leave 60 s');
      return;
    }
    const id = await w.add([filesAt([GOOD])], { files: p.list }, { timing: { judgeBy, fallbackBy } });
    await turn(w.a);
    expect(w.s.state(id).kind).toBe('Released');
  });

  it('attack.files-estimate-padding: 1 byte of files in one 8 MiB piece is 8 MiB to fetch, not 1', async () => {
    const p = await pack(1);
    const w = world(async (url) => p.pieces.get(idOf(url)) ?? null);
    w.s.at('2026-11-01T09:00:00Z');
    const c = w.offer([filesAt([GOOD], 1)], { judgeBy: '2026-11-01T10:00:01Z', fallbackBy: '2026-11-01T10:02:00Z' });
    expect((await w.a.runOnce()).accepted).not.toContain(c.id);
  });

  it('neutrality.files-fallback-window: the primary must not take terms whose fallback has 1 s to fetch what the primary is given 600 s for', async () => {
    const w = world(async () => null);
    w.s.at('2026-11-01T09:00:00Z');
    const c = w.offer([filesAt([GOOD], 200_000_000)], { judgeBy: '2026-11-01T10:10:00Z', fallbackBy: '2026-11-01T10:10:01Z' });
    expect((await w.a.runOnce()).declined).toEqual([{ commitmentId: c.id, reason: expect.stringContaining('leave 1 s between judgeBy and fallbackBy') }]);
  });
});

describe('files_present, round three: loops and places that outlive their deal', () => {
  it('attack.files-fetch-after-the-end: a deal the buyer accepts early must stop its fetch on the next pass', async () => {
    const p = await pack(60);
    let reads = 0;
    const w = world(async (url) => (reads++, await wait(10), p.pieces.get(idOf(url)) ?? null));
    const id = await w.add([filesAt([GOOD])], { files: p.list });
    await w.a.runOnce();
    await wait(50);
    const held = w.s.cases.get(id)!;
    held.state = { ...held.state, kind: 'Settled' } as never;
    await w.a.runOnce();
    await wait(20);
    const at = reads;
    await wait(200);
    expect(reads).toBe(at);
  });

  it('attack.files-unfunded-places: four offers nobody funds must not close the seller out until a judgeBy months away', async () => {
    const w = world(async () => null);
    w.s.at('2026-11-01T09:00:00Z');
    const timing = { judgeBy: '2027-11-01T10:02:00Z', fallbackBy: '2027-11-01T10:04:00Z' };
    const open = [1, 2, 3, 4].map(() => w.offer([filesAt([GOOD])], timing));
    expect((await w.a.runOnce()).accepted).toHaveLength(4);
    for (const c of open) w.s.cases.get(c.id)!.state = { ...w.s.cases.get(c.id)!.state, kind: 'Expired' } as never;
    w.s.at('2026-11-01T09:50:00Z');
    const next = w.offer([filesAt([GOOD])], { ...timing, offerExpiresAt: '2026-11-01T09:55:00Z', fundBy: '2026-11-01T09:57:00Z' });
    const r = await w.a.runOnce();
    expect(r.accepted).toEqual([next.id]);
  });

  it('control: the fallback opens a loop for every deal, with no limit', async () => {
    const p = await pack(2);
    let started = 0;
    const w = world((u, o) => (started++, hang(u, o)), { files: { sellers: [SELLER.address], maxOpenPerSeller: 100, readTimeoutMs: 300 } });
    const ids = [];
    for (let i = 0; i < 20; i++) ids.push(await w.add([filesAt([BAD])], { files: p.list }));
    w.s.at('2026-11-01T10:02:01Z');
    await w.b.runOnce();
    await w.b.runOnce();
    await wait(20);
    expect(started).toBeGreaterThanOrEqual(20);
    await w.b.filesIdle();
  });
});

describe('files_present, round three: progress', () => {
  it('attack.files-resume: after a store fails at piece 20, the next look goes on from piece 20', async () => {
    const p = await pack(40);
    const asked: string[] = [];
    let fail = true;
    const at20 = p.list.pieces[19]!.slice(7);
    const w = world(async (url) => {
      if (fail && idOf(url) === at20) throw new Error('down');
      asked.push(idOf(url));
      return p.pieces.get(idOf(url)) ?? null;
    });
    const id = await w.add([filesAt([GOOD])], { files: p.list }, { at: '2026-11-01T09:50:00Z' });
    await turn(w.a);
    fail = false;
    w.s.clock += 11_000;
    await turn(w.a);
    expect({ state: w.s.state(id).kind, asked: asked.length }).toEqual({ state: 'Released', asked: 40 });
  });
});

describe('files_present, round three: loops past their turn', () => {
  it('attack.files-past-the-turn: a loop ends with its turn even while the task list does not answer', async () => {
    const p = await pack(60);
    let reads = 0;
    const w = world(async (url) => (reads++, await wait(10), p.pieces.get(idOf(url)) ?? null), { storeReadTimeoutMs: 30 });
    await w.add([filesAt([GOOD])], { files: p.list });
    await w.a.runOnce();
    await wait(30);
    w.s.tasks = () => new Promise(() => {});
    w.s.at('2026-11-01T10:02:01Z');
    await w.a.runOnce();
    const at = reads;
    await wait(100);
    expect(reads - at).toBeLessThanOrEqual(1);
  });
});

describe('files_present, round three: sealed deals', () => {
  async function sealed(read: StoreRead, sellerOf: P) {
    const p = await pack(3);
    const s = new TestSettlement();
    s.file = read;
    const a = bench(A, 'bench-a', s);
    bench(B, 'bench-b', s);
    bench(C, 'bench-c', s);
    const acceptance = { deterministicChecks: [filesAt([GOOD])], rubric: { criteria: [], passThreshold: 0 } } as unknown as Commitment['acceptance'];
    const base = makeCommitment({ primary: A.address, fallback: B.address, appeal: C.address, policyHash: policyHashOf(a.policy), registryHash: reg.hash, buyer: BUYER, seller: sellerOf, acceptance, format: 'application/json' });
    const terms = { ...termsOf(base), deliverable: { ...base.deliverable, sellerEncryptionPublicKey: encodePublicKey(sellerOf.enc.publicKey) }, disclosure: { level: 'private' } } as ReturnType<typeof termsOf> & Commitment;
    const made = await sealTerms(terms, [A, B, C, BUYER, sellerOf].map((x) => ({ recipient: x.address, publicKey: x.enc.publicKey })));
    s.offer({ ...made.sealed, id: made.id, signatures: base.signatures } as unknown as Commitment);
    const report = await a.runOnce();
    return { s, a, id: made.id, p, report };
  }

  it('attack.files-private-deal-key: a per-deal key is declined, and the refusal says why without naming files', async () => {
    const d = await sealed(async () => null, DEALKEY);
    expect(d.report.accepted).toEqual([]);
    expect(d.report.declined[0]!.reason).toContain('a per-deal key is declined');
    expect(d.report.declined[0]!.reason).not.toMatch(/file|piece/);
  });

  it('attack.files-sealed-notice: the notice on a sealed deal says no more than the code', async () => {
    const d = await sealed(async () => null, SELLER);
    expect(d.report.accepted).toEqual([d.id]);
    d.s.fund(d.id);
    d.s.at('2026-11-01T09:55:00Z');
    await d.s.deliver(d.id, JSON.stringify({ files: d.p.list }), recipients, (x) => ({ ...x, plaintextMime: 'application/json' }));
    const r = await turn(d.a);
    const out = JSON.stringify([r, [...d.s.records.values()]]);
    expect(out).not.toContain(d.p.list.dataKey);
    expect(out).not.toContain('good.example');
    expect(r.cured[0]!.detail.replaceAll(/file_missing|file_piece_missing/g, '')).not.toMatch(/piece|file list/);
  });

  it('attack.files-sealed-return: the record of a sealed delivery returned for a missing piece says no more than the code (crow#1504)', async () => {
    const d = await sealed(async () => null, SELLER);
    d.s.appliesCure = true;
    d.s.fund(d.id);
    d.s.at('2026-11-01T09:55:00Z');
    await d.s.deliver(d.id, JSON.stringify({ files: d.p.list }), recipients, (x) => ({ ...x, plaintextMime: 'application/json' }));
    expect((await turn(d.a)).decided).toEqual([]);
    d.s.at('2026-11-01T09:56:01Z');
    expect((await turn(d.a)).decided[0]!.outcome).toBe('cure');
    const said = JSON.stringify([...d.s.records.values()].at(-1)!.aggregate.reasons);
    expect(said).toContain('file_piece_missing');
    expect(said).not.toMatch(/found:|piece \d|store/);
  });

  it('attack.files-sealed-accept: an accepted sealed deal publishes no count, size, store or key', async () => {
    const pieces = new Map<string, Uint8Array>();
    const d = await sealed(async (url) => pieces.get(idOf(url)) ?? null, SELLER);
    d.p.pieces.forEach((v, k) => pieces.set(k, v));
    d.s.fund(d.id);
    d.s.at('2026-11-01T09:55:00Z');
    await d.s.deliver(d.id, JSON.stringify({ files: d.p.list }), recipients, (x) => ({ ...x, plaintextMime: 'application/json' }));
    expect((await turn(d.a)).decided[0]!.outcome).toBe('accept');
    const out = JSON.stringify([...d.s.records.values()]);
    expect(out).not.toMatch(/all present|good\.example|files_present/);
    expect(out).not.toContain(d.p.list.dataKey);
  });
});
