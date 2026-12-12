import { encodePublicKey, seal, wrapKey } from '@holdback/core/crypto';
import { parseVerdictPost, sealVerdictTerms, signVerdict, signVerdictWork, verdictAcceptanceId, verdictRecordHash, verdictTermsId, verifySignedVerdict, type Hex32, type SignedVerdictFile, type VerdictPost } from '@holdback/core';
import { checkDraw, type JudgeProvider } from '@holdback/judgment';
import { getAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import { accepted, BUYER, bytes, counted, deskOf, JUDGE, judged, NOW, SELLER, signedTerms, sideOf, STRANGER, termsFor, tokenOf, withWork } from './_verdicts.js';
import { markedFake, markerFake, placeholderRegistry } from './test-adjudicator.js';
import { memoryVerdictStore, type VerdictRow, type VerdictStore } from './verdict-desk.js';

const BAD = '# Review\n\nFAIL-ME thin report.\n';
const GOOD = '# Review\n\nFinding one, with steps.\n';
const pause = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));
const gate = () => {
  let open = () => {};
  const shut = new Promise<void>((r) => (open = r));
  return { open, shut };
};
const fileOf = (a: Awaited<ReturnType<typeof accepted>>, d: SignedVerdictFile | VerdictRow['decided'][number]): SignedVerdictFile => ({ format: 'signed-verdict-1', terms: a.terms, signatures: a.post.signatures, acceptance: a.acceptance, work: d.work, verdict: d.verdict, record: d.record });

describe('attack.signed-verdict.repeat: one verdict per piece of work and per attempt', () => {
  const scripted = (): JudgeProvider => {
    let call = 0;
    const no = markedFake(markerFake());
    return { complete: (r) => (call++ < 3 ? no.complete(r) : no.complete({ ...r, user: r.user.replaceAll('FAIL-ME', 'fine') })) };
  };

  it('a repost whose store read straddles the end of judging runs no second panel and replaces no verdict', async () => {
    const inner = memoryVerdictStore();
    let hold: Promise<void> | undefined;
    let read = gate();
    const store: VerdictStore = {
      ...inner,
      get: async (id) => {
        const row = await inner.get(id);
        if (hold) {
          const wait = hold;
          hold = undefined;
          read.open();
          await wait;
        }
        return row;
      },
    };
    const judging = gate();
    const c = counted(scripted());
    const desk = deskOf({ store, provider: { complete: async (r) => (await judging.shut, c.provider.complete(r)) } });
    const a = await accepted(desk);
    const work = await withWork(a.post, a.terms, a.acceptance, BAD);
    expect((await desk.post(work)).ok).toBe(true);
    const slow = gate();
    read = gate();
    hold = slow.shut;
    const again = desk.post(work);
    await read.shut;
    judging.open();
    await pause(50);
    slow.open();
    await again;
    await desk.idle();
    const first = (await inner.get(a.id))!.decided[0]!.verdict;
    const seen = await desk.read(await tokenOf(BUYER, a.id), a.id);
    await desk.idle();
    const later = (await inner.get(a.id))!.decided;
    expect({ calls: c.calls(), seen: seen.ok && seen.value.verdicts.map((v) => v.verdict.outcome), later: later.map((d) => [d.verdict.attempt, d.verdict.outcome]) }).toEqual({ calls: 3, seen: ['reject'], later: [[1, 'reject']] });
    expect(later[0]!.verdict).toEqual(first);
  });

  it('the plain memory store and steady reposts of the same work give one panel every time', async () => {
    let twice = 0;
    for (let n = 0; n < 25; n++) {
      const c = counted(markedFake(markerFake()));
      const desk = deskOf({ provider: { complete: async (r) => (await pause(5), c.provider.complete(r)) } });
      const a = await accepted(desk);
      const work = await withWork(a.post, a.terms, a.acceptance, `${BAD}${n}`);
      for (let i = 0; i < 12; i++) {
        void desk.post(work);
        await pause(1);
      }
      for (let i = 0; i < 3; i++) {
        await pause(5);
        await desk.idle();
      }
      await desk.post(work);
      await desk.idle();
      if (c.calls() > 3) twice++;
    }
    expect(twice).toBe(0);
  }, 60_000);

  it('different work posted at that moment does not erase the first verdict or reuse its attempt number', async () => {
    const inner = memoryVerdictStore();
    let hold: Promise<void> | undefined;
    const reading = gate();
    const store: VerdictStore = { ...inner, get: async (id) => { const row = await inner.get(id); if (hold) { const w = hold; hold = undefined; reading.open(); await w; } return row; } };
    const judging = gate();
    const inside = markedFake(markerFake());
    const desk = deskOf({ store, provider: { complete: async (r) => (await judging.shut, inside.complete(r)) } });
    const a = await accepted(desk);
    await desk.post(await withWork(a.post, a.terms, a.acceptance, BAD));
    const slow = gate();
    hold = slow.shut;
    const other = desk.post(await withWork(a.post, a.terms, a.acceptance, GOOD));
    await reading.shut;
    judging.open();
    await pause(50);
    slow.open();
    await other;
    await desk.idle();
    const first = (await inner.get(a.id))!.decided[0]!;
    const row = (await inner.get(a.id))!;
    const shown = fileOf(a, row.decided.at(-1)!);
    expect((await verifySignedVerdict(fileOf(a, first))).ok && (await verifySignedVerdict(shown)).ok).toBe(true);
    expect(row.decided.map((d) => [d.verdict.attempt, d.verdict.outcome])[0]).toEqual([1, 'reject']);
  });

  it('a world reopened in the same process while the old one still judges leaves one verdict', async () => {
    const store = memoryVerdictStore();
    const [one, two] = [gate(), gate()];
    const fake = markedFake(markerFake());
    const old = deskOf({ store, provider: { complete: async (r) => (await one.shut, fake.complete(r)) } });
    const a = await accepted(old);
    const work = await withWork(a.post, a.terms, a.acceptance, BAD);
    await old.post(work);
    const fresh = deskOf({ store, provider: { complete: async (r) => (await two.shut, fake.complete({ ...r, user: r.user.replaceAll('FAIL-ME', 'fine') })) } });
    await fresh.post(work);
    one.open();
    await old.idle();
    const seen = (await store.get(a.id))!.decided.map((d) => d.verdict.signature);
    two.open();
    await fresh.idle();
    expect(seen).toHaveLength(1);
    expect((await store.get(a.id))!.decided.map((d) => d.verdict.signature)).toEqual(seen);
  });

  it('a sweep whose read straddles the end of judging erases the key and keeps the verdict', async () => {
    let now = NOW;
    const inner = memoryVerdictStore();
    let hold: Promise<void> | undefined;
    const reading = gate();
    const store: VerdictStore = { ...inner, get: async (id) => { const row = await inner.get(id); if (hold) { const w = hold; hold = undefined; reading.open(); await w; } return row; } };
    const judging = gate();
    const admitted = gate();
    const fake = markedFake(markerFake());
    const desk = deskOf({ store, now: () => now, provider: { complete: async (r) => (await judging.shut, fake.complete(r)) } });
    const a = await accepted(desk);
    const posting = desk.post(await withWork(a.post, a.terms, a.acceptance, GOOD), async () => (await admitted.shut, { ok: true, value: async () => undefined }));
    await pause(30);
    now += 3_600_000;
    const sweeping = desk.sweep();
    await pause(5);
    const slow = gate();
    hold = slow.shut;
    admitted.open();
    await posting;
    await reading.shut;
    judging.open();
    await pause(50);
    slow.open();
    await sweeping;
    await desk.idle();
    await desk.sweep();
    const row = await inner.get(a.id);
    expect([row?.decided.length, row?.secret]).toEqual([1, undefined]);
  });

  it('holds across address casing, a new seal, a restart, the end of workBy and the sweep', async () => {
    let now = NOW;
    const c = counted();
    const store = memoryVerdictStore();
    const make = () => deskOf({ provider: c.provider, store, now: () => now });
    const desk = make();
    const a = await accepted(desk);
    const { view } = await judged(desk, a, BAD);
    const cased: VerdictPost = { ...a.post, terms: { ...a.post.terms, buyer: getAddress(a.terms.buyer), seller: getAddress(a.terms.seller) } };
    expect(parseVerdictPost(cased).ok && verdictTermsId(cased.terms)).toBe(a.id);
    expect(await desk.post(await withWork(cased, a.terms, a.acceptance, BAD))).toMatchObject({ ok: true, value: { state: 'decided' } });
    expect(await desk.post(await withWork(await signedTerms(desk, a.terms), a.terms, a.acceptance, BAD))).toMatchObject({ ok: true, value: { state: 'decided' } });
    now += 3_600_000;
    const restarted = make();
    await restarted.sweep();
    expect(await restarted.post(await withWork(a.post, a.terms, a.acceptance, BAD))).toMatchObject({ ok: true, value: { state: 'decided' } });
    expect((await store.get(a.id))!.decided).toEqual(view.verdicts);
    expect(c.calls()).toBe(3);
  });

  it('holds when each write of the verdict fails once, or lands and then reports a failure', async () => {
    for (const lands of [false, true]) {
      const c = counted();
      const inner = memoryVerdictStore();
      let fail = 0;
      const store: VerdictStore = { ...inner, put: async (id, row) => { if (fail > 0) { fail--; if (lands) await inner.put(id, row); throw new Error('disk'); } return inner.put(id, row); } };
      const desk = deskOf({ provider: c.provider, store });
      const a = await accepted(desk);
      fail = 2;
      const work = await withWork(a.post, a.terms, a.acceptance, BAD);
      await desk.post(work);
      await desk.idle();
      for (let i = 0; i < 3; i++) await desk.post(work);
      expect((await desk.post(work)).ok && c.calls()).toBe(3);
      expect((await inner.get(a.id))!.decided).toHaveLength(1);
    }
  });

  it('an acceptance whose write fails is never shown, and the one that is shown stays', async () => {
    const inner = memoryVerdictStore();
    let down = true;
    const desk = deskOf({ store: { ...inner, put: async (id, row) => { if (down) throw new Error('disk'); return inner.put(id, row); } } });
    const post = await signedTerms(desk, termsFor(desk));
    expect((await desk.post(post)).ok).toBe(false);
    down = false;
    const [x, y] = [await desk.post(post), await desk.post(post)];
    expect(x.ok && y.ok && x.value.acceptance).toEqual(y.ok && y.value.acceptance);
  });
});

describe('attack.signed-verdict.draw: nobody knows the panel early', () => {
  it('no answer before a verdict holds a seed, and a seed shown tells nothing of the next', async () => {
    const held = gate();
    const fake = markedFake(markerFake());
    const desk = deskOf({ provider: { complete: async (r) => (await held.shut, fake.complete(r)) } });
    const a = await accepted(desk);
    await desk.post(await withWork(a.post, a.terms, a.acceptance, BAD));
    const during = JSON.stringify(await desk.read(await tokenOf(SELLER, a.id), a.id));
    held.open();
    await desk.idle();
    const v = await desk.read(await tokenOf(SELLER, a.id), a.id);
    const seed = v.ok ? v.value.verdicts[0]!.verdict.seed : '';
    expect(seed).not.toBe('');
    expect(during).not.toContain(seed);
  });

  it('work signed for another seller address is refused', async () => {
    const desk = deskOf();
    const a = await accepted(desk);
    const post = await withWork(a.post, a.terms, a.acceptance, GOOD);
    const { signature: _s, ...m } = post.work!.message; // eslint-disable-line @typescript-eslint/no-unused-vars
    const message = await signVerdictWork(SELLER.key, { ...m, seller: STRANGER.address });
    expect((await desk.post({ ...post, work: { ...post.work!, message } })).ok).toBe(false);
  });
});

describe('attack.signed-verdict.offline: the adjudicator cannot show another panel than the one it fixed', () => {
  const resigned = async (change: (f: SignedVerdictFile) => void) => {
    const desk = deskOf();
    const a = await accepted(desk);
    const { view } = await judged(desk, a, GOOD);
    const f = structuredClone(fileOf(a, view.verdicts[0]!));
    change(f);
    const { signature: _s, ...v } = f.verdict; // eslint-disable-line @typescript-eslint/no-unused-vars
    f.verdict = await signVerdict(JUDGE.key, { ...v, recordHash: verdictRecordHash(f.record) });
    return { checks: (await verifySignedVerdict(f)).ok, draw: checkDraw(f, [placeholderRegistry()]).state };
  };

  it('the panel as judged passes, two judges in place of three fail, and other judges in their place show', async () => {
    expect(await resigned(() => undefined)).toEqual({ checks: true, draw: 'matches' });
    expect((await resigned((f) => void (f.record.panel.members.length = 2))).checks).toBe(false);
    expect(await resigned((f) => void f.record.panel.members.reverse())).toEqual({ checks: true, draw: 'differs' });
  });
});

describe('attack.signed-verdict.privacy: a stranger learns nothing', () => {
  it("another deal's delivery, sealed to the adjudicator's long-term key, is not judged", async () => {
    const c = counted();
    const desk = deskOf({ provider: c.provider });
    const theirs = await seal(bytes('VICTIM-DELIVERY'));
    const key = { recipient: JUDGE.address, ...wrapKey(theirs.key, encodePublicKey(JUDGE.enc.publicKey)) };
    const [x, y] = [sideOf('mallory-1'), sideOf('mallory-2')];
    const terms = termsFor(desk, { buyer: x.address, seller: y.address });
    const post = await signedTerms(desk, terms, { buyer: x.key, seller: y.key });
    const r = await desk.post(post);
    if (!r.ok) throw new Error(r.error.detail);
    const message = await signVerdictWork(y.key, { termsId: verdictTermsId(terms), acceptanceId: verdictAcceptanceId(r.value.acceptance), seller: y.address, workSha256: theirs.plaintextSha256, mime: 'text/markdown' });
    expect(await desk.post({ ...post, work: { message, ciphertext: Buffer.from(theirs.ciphertext).toString('base64url'), key } })).toMatchObject({ ok: false, error: { type: 'invalid_terms' } });
    expect(c.calls()).toBe(0);
  });

  it("another verdict's sealed terms and sealed work open under nobody else's terms", async () => {
    const c = counted();
    const desk = deskOf({ provider: c.provider });
    const victim = await accepted(desk);
    const victimWork = await withWork(victim.post, victim.terms, victim.acceptance, 'VICTIM-WORK');
    const [x, y] = [sideOf('mallory-1'), sideOf('mallory-2')];
    const mine = termsFor(desk, { buyer: x.address, seller: y.address, deliverable: victim.terms.deliverable, acceptance: victim.terms.acceptance });
    const post = await signedTerms(desk, mine, { buyer: x.key, seller: y.key });
    expect(await desk.post({ ...post, terms: { ...post.terms, privateTerms: victim.post.terms.privateTerms } })).toMatchObject({ ok: false, error: { type: 'invalid_terms' } });
    const r = await desk.post(post);
    if (!r.ok) throw new Error(r.error.detail);
    const message = await signVerdictWork(y.key, { termsId: verdictTermsId(mine), acceptanceId: verdictAcceptanceId(r.value.acceptance), seller: y.address, workSha256: victimWork.work!.message.workSha256, mime: 'text/markdown' });
    expect((await desk.post({ ...post, work: { ...victimWork.work!, message } })).ok).toBe(false);
    expect(c.calls()).toBe(0);
  });

  it('a person shown one verdict file cannot use it to learn whether later work ended the terms', async () => {
    const desk = deskOf();
    const a = await accepted(desk);
    const { view } = await judged(desk, a, BAD);
    const file = fileOf(a, view.verdicts[0]!);
    const probe = async () => {
      const sealed = await sealVerdictTerms(file.terms as never, encodePublicKey(STRANGER.enc.publicKey));
      const r = await desk.post({ terms: sealed, signatures: file.signatures });
      return r.ok ? r.value.state : 'refused';
    };
    const before = await probe();
    await judged(desk, a, GOOD);
    expect(await probe()).toBe(before);
  });

  it('a refusal of sealed terms does not repeat their text', async () => {
    const desk = deskOf();
    const check = { id: 'canary-check-name', type: 'hidden_characters_max', required: true, max: { total: 0 } };
    const base = termsFor(desk);
    const r = await desk.post(await signedTerms(desk, { ...base, acceptance: { ...base.acceptance, deterministicChecks: [check, check] } as never }));
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain('canary-check-name');
  });

  it('a stranger waits no longer for an ID that is being worked on than for one that does not exist', async () => {
    const desk = deskOf();
    const a = await accepted(desk);
    const busy = gate();
    const posting = desk.post(await withWork(a.post, a.terms, a.acceptance, GOOD), async () => (await busy.shut, { ok: true, value: async () => undefined }));
    await pause(50);
    const missing = `0x${'01'.repeat(32)}` as Hex32;
    const answered = async (id: Hex32) => Promise.race([desk.read(await tokenOf(STRANGER, id), id).then(() => 'answered'), pause(300).then(() => 'waiting')]);
    const got = [await answered(missing), await answered(a.id)];
    busy.open();
    await posting;
    await desk.idle();
    expect(got).toEqual(['answered', 'answered']);
  });
});

describe('attack.signed-verdict.limits: the desk bounds its own load', () => {
  it('takes no more than its number at once, however many terms are posted together', async () => {
    const held = gate();
    const fake = markedFake(markerFake());
    let open = 0;
    let most = 0;
    const desk = deskOf({ atOnce: 2, provider: { complete: async (r) => { open++; most = Math.max(most, open); await held.shut; open--; return fake.complete(r); } } });
    const deals = [];
    for (let i = 0; i < 8; i++) deals.push(await accepted(desk, { nonce: `0x${String(i).padStart(64, '0')}` }));
    const posts = await Promise.all(deals.map((a) => withWork(a.post, a.terms, a.acceptance, GOOD)));
    const rs = await Promise.all(posts.map((p) => desk.post(p)));
    held.open();
    await desk.idle();
    expect(rs.filter((r) => r.ok).length).toBeLessThanOrEqual(2);
    expect(most).toBeLessThanOrEqual(6);
  });
});
