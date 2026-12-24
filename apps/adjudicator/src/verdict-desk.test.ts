import { parseSignedVerdict, parseVerdictReceipt, parseVerdictView, readVerdictReceipt, readVerdictView, verdictNotesOf, verdictSeedOf, verifySignedVerdict, type Hex32, type SignedVerdictFile } from '@holdback/core';
import { checkDraw } from '@holdback/judgment';
import { describe, expect, it } from 'vitest';
import { accepted, BUYER, counted, deskOf, JUDGE, judged, NOW, SELLER, signedTerms, STRANGER, termsFor, tokenOf, withWork } from './_verdicts.js';
import { placeholderRegistry } from './test-adjudicator.js';
import { memoryVerdictStore, type VerdictRow, type VerdictStore } from './verdict-desk.js';

const GOOD = '# Review\n\nSECRET-REPORT finding one, with steps.\n';
const BAD = '# Review\n\nFAIL-ME thin report.\n';
const fileOf = (a: Awaited<ReturnType<typeof accepted>>, view: Awaited<ReturnType<typeof judged>>['view'], n = 0): SignedVerdictFile => ({ format: 'signed-verdict-1', terms: a.terms, signatures: a.post.signatures, acceptance: a.acceptance, ...view.verdicts[n]! });

describe('a signed verdict from start to finish', () => {
  it('judges the work once, and the file checks offline', async () => {
    const c = counted();
    const desk = deskOf({ provider: c.provider });
    const a = await accepted(desk);
    const { state, view } = await judged(desk, a, GOOD);
    expect(state).toBe('judging');
    expect(view).toMatchObject({ state: 'ended', attempts: 3, attemptsUsed: 1 });
    expect(view.verdicts[0]!.verdict).toMatchObject({ outcome: 'accept', attempt: 1, attempts: 3, adjudicator: JUDGE.address });
    expect(c.calls()).toBe(3);
    const file = fileOf(a, view);
    expect(parseSignedVerdict(file).ok).toBe(true);
    expect(parseVerdictView(view).ok).toBe(true);
    expect(await verifySignedVerdict(file, { adjudicator: JUDGE.address })).toEqual({ ok: true, value: true });
    expect(checkDraw(file, [placeholderRegistry()])).toMatchObject({ state: 'matches', seats: 3 });
    for (const side of [BUYER, SELLER]) expect((await verdictNotesOf(view.verdicts[0]!, side.address, side.enc.secretKey))?.deterministic).toHaveLength(1);
    await expect(verdictNotesOf(view.verdicts[0]!, STRANGER.address, STRANGER.enc.secretKey)).rejects.toThrow();
  });

  it('calls no judge when the checks decide, and says so in the record', async () => {
    const c = counted();
    const desk = deskOf({ provider: c.provider });
    const a = await accepted(desk, { acceptance: { deterministicChecks: [{ id: 'h', type: 'hidden_characters_max', required: true, max: { total: 0 } }], rubric: { criteria: [], passThreshold: 0 } } as never });
    const { view } = await judged(desk, a, GOOD);
    expect(view.verdicts[0]!.verdict.outcome).toBe('accept');
    expect(view.verdicts[0]!.record.panel.ran).toBe(false);
    expect(c.calls()).toBe(0);
  });

  it('calls an unsettled panel inconclusive, counts the attempt and runs it once', async () => {
    const c = counted({ complete: async () => ({ kind: 'timeout' }) });
    const desk = deskOf({ provider: c.provider });
    const a = await accepted(desk);
    const { view } = await judged(desk, a, GOOD);
    expect(view.verdicts[0]!.verdict.outcome).toBe('inconclusive');
    expect(view).toMatchObject({ attemptsUsed: 1, state: 'waiting_for_work' });
    const again = await judged(desk, a, GOOD);
    expect(again.state).toBe('decided');
    expect(c.calls()).toBe(3);
  });
});

describe('the same work always returns the first verdict', () => {
  it('returns the stored verdict for work sealed again, after a restart too, and runs no judge', async () => {
    const c = counted();
    const store = memoryVerdictStore();
    const a = await accepted(deskOf({ provider: c.provider, store }));
    const first = await judged(deskOf({ provider: c.provider, store }), a, BAD);
    expect(first.view.verdicts[0]!.verdict.outcome).toBe('reject');
    const calls = c.calls();
    const second = await judged(deskOf({ provider: c.provider, store }), a, BAD);
    expect(second.state).toBe('decided');
    expect(second.view.verdicts).toEqual(first.view.verdicts);
    expect(c.calls()).toBe(calls);
  });

  it('counts new work, shows the number, and takes none after the last attempt', async () => {
    const desk = deskOf();
    const a = await accepted(desk, { attempts: 2 });
    await judged(desk, a, BAD);
    const { view } = await judged(desk, a, `${BAD} `);
    expect(view.verdicts.map((v) => [v.verdict.attempt, v.verdict.attempts])).toEqual([[1, 2], [2, 2]]);
    expect(view.state).toBe('ended');
    const [one, two] = view.verdicts.map((v) => v.verdict.seed) as [Hex32, Hex32];
    expect(verdictSeedOf(two, 2, 1)).toBe(one);
    for (const n of [0, 1]) expect((await verifySignedVerdict(fileOf(a, view, n))).ok).toBe(true);
    const third = await desk.post(await withWork(a.post, a.terms, a.acceptance, 'a third report'));
    expect(third).toMatchObject({ ok: false, error: { type: 'invalid_state' } });
  });

  it('takes no more work after an accept', async () => {
    const desk = deskOf();
    const a = await accepted(desk);
    await judged(desk, a, GOOD);
    expect(await desk.post(await withWork(a.post, a.terms, a.acceptance, `${GOOD}more`))).toMatchObject({ ok: false, error: { type: 'invalid_state' } });
  });

  it('runs one panel for the same work sent many times at once, and refuses other work meanwhile', async () => {
    const c = counted();
    const desk = deskOf({ provider: c.provider });
    const a = await accepted(desk);
    const posts = await Promise.all([GOOD, GOOD, GOOD, 'other work'].map((w) => withWork(a.post, a.terms, a.acceptance, w)));
    const rs = await Promise.all(posts.map((p) => desk.post(p)));
    expect(rs.map((r) => r.ok)).toEqual([true, true, true, false]);
    await desk.idle();
    expect(c.calls()).toBe(3);
  });

  it('keeps a verdict it could not store to itself, and stores that one when it can', async () => {
    const c = counted();
    const inner = memoryVerdictStore();
    let down = false;
    const store: VerdictStore = { ...inner, put: async (id, row) => (down ? Promise.reject(new Error('disk')) : inner.put(id, row)) };
    const desk = deskOf({ provider: c.provider, store });
    const a = await accepted(desk);
    down = true;
    await desk.post(await withWork(a.post, a.terms, a.acceptance, GOOD));
    await desk.idle();
    expect(await desk.read(await tokenOf(BUYER, a.id), a.id)).toMatchObject({ ok: false, error: { type: 'adjudicator_unavailable' } });
    down = false;
    expect((await judged(desk, a, GOOD)).state).toBe('decided');
    expect(c.calls()).toBe(3);
  });

  it('accepts the same terms once, however many ask at the same time', async () => {
    const desk = deskOf();
    const post = await signedTerms(desk, termsFor(desk));
    const rs = await Promise.all([desk.post(post), desk.post(post), desk.post(post)]);
    expect(new Set(rs.map((r) => (r.ok ? r.value.acceptance.workEncryptionPublicKey : r.error.detail))).size).toBe(1);
    expect(rs.every((r) => r.ok && parseVerdictReceipt(r.value).ok)).toBe(true);
  });
});

describe('what is refused uses no attempt and runs no judge', () => {
  const refusals: Array<[string, (desk: ReturnType<typeof deskOf>) => Promise<{ ok: boolean; error?: { type: string } }>, string]> = [
    ['terms only the seller signed', async (d) => d.post(await signedTerms(d, termsFor(d), { buyer: SELLER.key })), 'invalid_signature'],
    ['one address on both sides', async (d) => { const p = await signedTerms(d, termsFor(d)); return d.post({ ...p, terms: { ...p.terms, seller: BUYER.address } }); }, 'invalid_terms'],
    ['terms that name another adjudicator', async (d) => d.post(await signedTerms(d, termsFor(d, { adjudicator: STRANGER.address }))), 'not_your_turn'],
    ['terms under another policy', async (d) => d.post(await signedTerms(d, termsFor(d, { policyHash: `0x${'ab'.repeat(32)}` }))), 'policy_mismatch'],
    ['terms under another registry', async (d) => d.post(await signedTerms(d, termsFor(d, { registryHash: `0x${'ab'.repeat(32)}` }))), 'registry_mismatch'],
    ['terms whose last moment has passed', async (d) => d.post(await signedTerms(d, termsFor(d, { workBy: '2026-12-11T11:00:00Z' }))), 'deadline_passed'],
    ['more attempts than it offers', async (d) => d.post(await signedTerms(d, termsFor(d, { attempts: 11 }))), 'adjudicator_unavailable'],
    ['work before the terms', async (d) => { const t = termsFor(d); const p = await signedTerms(d, t); const other = await accepted(deskOf()); return d.post(await withWork(p, t, other.acceptance, GOOD)); }, 'invalid_state'],
    ['work someone else signed', async (d) => { const a = await accepted(d); return d.post(await withWork(a.post, a.terms, a.acceptance, GOOD, BUYER.key)); }, 'invalid_signature'],
    ['work sealed to another key', async (d) => { const a = await accepted(d); return d.post(await withWork(a.post, a.terms, { ...a.acceptance, workEncryptionPublicKey: d.offer().encryptionPublicKey }, GOOD)); }, 'invalid_terms'],
  ];
  it.each(refusals)('%s', async (_name, act, type) => {
    const c = counted();
    const desk = deskOf({ provider: c.provider });
    expect(await act(desk)).toMatchObject({ ok: false, error: { type } });
    expect(c.calls()).toBe(0);
  });

  it('gives back the count when the daily limit has no room, and judges the same work later', async () => {
    let room = false;
    const settled: boolean[] = [];
    let released = 0;
    const desk = deskOf({ reserve: async () => (room ? { ok: true, value: { provider: counted().provider, done: async () => void released++ } } : { ok: false, error: { type: 'rate_limited', detail: 'no room', retryAfterSec: 60 } }) });
    const admit = async () => ({ ok: true as const, value: async (counts: boolean) => void settled.push(counts) });
    const a = await accepted(desk);
    const work = await withWork(a.post, a.terms, a.acceptance, GOOD);
    expect(await desk.post(work, admit)).toMatchObject({ ok: false, error: { type: 'rate_limited', retryAfterSec: 60 } });
    expect(settled).toEqual([false]);
    room = true;
    expect((await desk.post(work, admit)).ok).toBe(true);
    await desk.idle();
    expect([settled, released]).toEqual([[false, true], 1]);
  });
});

describe('what is kept and who reads it', () => {
  it('stores nothing readable, and erases the work key when the terms end', async () => {
    const rows: VerdictRow[] = [];
    const inner = memoryVerdictStore();
    const desk = deskOf({ store: { ...inner, put: async (id, row) => (rows.push(structuredClone(row)), inner.put(id, row)) } });
    const a = await accepted(desk);
    await judged(desk, a, BAD);
    await judged(desk, a, GOOD);
    const kept = JSON.stringify(rows);
    expect(['SECRET-', 'secret-c', 'FAIL-ME', 'finding one'].filter((x) => kept.includes(x))).toEqual([]);
    expect(rows.map((r) => !!r.secret)).toEqual([true, true, true, true, false]);
    expect(rows.map((r) => r.judging !== undefined)).toEqual([false, true, false, true, false]);
    expect((await judged(desk, a, GOOD)).state).toBe('decided');
  });

  it('erases the work key once the last moment for work has passed', async () => {
    let now = NOW;
    const store = memoryVerdictStore();
    const desk = deskOf({ store, now: () => now });
    const a = await accepted(desk);
    expect(await desk.sweep()).toBe(0);
    now += 3_600_000;
    expect(await desk.sweep()).toBe(1);
    expect((await store.get(a.id))?.secret).toBeUndefined();
    expect(await store.open()).toEqual([]);
  });

  it('answers a stranger the same way for an ID that exists and one that does not', async () => {
    const desk = deskOf();
    const a = await accepted(desk);
    await judged(desk, a, GOOD);
    const missing = `0x${'01'.repeat(32)}` as Hex32;
    const ask = async (id: Hex32) => [await desk.read(undefined, id), await desk.read(await tokenOf(STRANGER, id), id), await desk.read(await tokenOf(BUYER, id, '2026-12-11T11:00:00Z'), id), await desk.read(await tokenOf(BUYER, missing), id === missing ? a.id : id)];
    const [there, not] = [await ask(a.id), await ask(missing)];
    expect(there).toEqual(not);
    expect(there.every((r) => !r.ok)).toBe(true);
  });
});

describe('attack.impossible-date-stored-verdict-terms (crow#1255)', () => {
  const REAL = '2027-03-01T00:00:00Z' as const;
  const OLD = '2027-02-29T00:00:00Z' as const;

  it('refuses new terms with a date that does not exist, and keeps nothing', async () => {
    const store = memoryVerdictStore();
    const desk = deskOf({ store });
    const post = await signedTerms(desk, termsFor(desk, { workBy: OLD }));
    expect(await desk.post(post)).toMatchObject({ ok: false, error: { type: 'invalid_terms', detail: expect.stringContaining('workBy') } });
    expect(await store.open()).toEqual([]);
  });

  it('judges work under terms it accepted with such a date, and the file still checks', async () => {
    const store = memoryVerdictStore();
    const a = await accepted(deskOf({ store }), { workBy: REAL });
    const row = (await store.get(a.id))!;
    await store.put(a.id, { ...row, terms: { ...row.terms, workBy: OLD } });
    const stored = { ...a, terms: { ...a.terms, workBy: OLD }, post: { ...a.post, terms: { ...a.post.terms, workBy: OLD } } };
    const desk = deskOf({ store });
    expect(await desk.post(stored.post)).toMatchObject({ ok: true, value: { state: 'accepted' } });
    const { view } = await judged(desk, stored, GOOD);
    expect(view.verdicts[0]!.verdict.outcome).toBe('accept');
    const served = { ...view, acceptance: { ...view.acceptance, acceptedAt: OLD } };
    expect([parseVerdictView(served).ok, readVerdictView(served).ok]).toEqual([false, true]);
    const receipt = { termsId: a.id, state: 'accepted', acceptance: { ...a.acceptance, acceptedAt: OLD } };
    expect([parseVerdictReceipt(receipt).ok, readVerdictReceipt(receipt).ok]).toEqual([false, true]);
    expect(await verifySignedVerdict(fileOf(stored, view), { adjudicator: JUDGE.address })).toEqual({ ok: true, value: true });
  });
});
