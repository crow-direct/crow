import { plusSeconds, seedOpensCommitment, signVerdict, verdictId, verdictRecordHash, verdictWorkId, verifySignedVerdict, wholeSecond, type SignedVerdictFile, type VerdictRecord } from '@holdback/core';
import { checkDraw, selectPanel } from '@holdback/judgment';
import { describe, expect, it } from 'vitest';
import { accepted, BUYER, deskOf, JUDGE, judged, NOW, SELLER, STRANGER, tokenOf, withWork } from './_verdicts.js';
import { placeholderRegistry } from './test-adjudicator.js';
import { memoryVerdictStore, verdictSeedSecret } from './verdict-desk.js';

const omit = <T extends object, K extends keyof T>(o: T, ...keys: K[]): Omit<T, K> => {
  const copy = { ...o };
  for (const k of keys) delete copy[k];
  return copy;
};
const HEX32 = (b: string) => `0x${b.repeat(32)}` as const;

async function fileOf(desk: ReturnType<typeof deskOf>, a: Awaited<ReturnType<typeof accepted>>, work: string): Promise<SignedVerdictFile> {
  const { view } = await judged(desk, a, work);
  const d = view.verdicts.at(-1)!;
  return { format: 'signed-verdict-1', terms: a.terms, signatures: a.post.signatures, acceptance: view.acceptance, ...d };
}

describe('audit C: a second acceptance of the same terms by the same key', () => {
  it('holds: the seed secret the live desk uses is a function of the signing key alone', () => {
    expect(verdictSeedSecret(JUDGE.key)).toBe(verdictSeedSecret(JUDGE.key));
    expect(verdictSeedSecret(JUDGE.key)).not.toBe(verdictSeedSecret(SELLER.key));
  });

  it.fails('open VJ-9: a seed one verdict has shown opens no later acceptance of the same terms', async () => {
    const first = deskOf({ store: memoryVerdictStore() });
    const a = await accepted(first);
    const shown = (await fileOf(first, a, '# Review\n\nFirst piece of work.')).verdict;
    expect(shown.attempt).toBe(1);
    const second = deskOf({ store: memoryVerdictStore() });
    const again = await second.post(a.post);
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.value.acceptance.workEncryptionPublicKey).not.toBe(a.acceptance.workEncryptionPublicKey);
    expect(seedOpensCommitment(shown.seed, 1, again.value.acceptance.seedCommitment)).toBe(false);
  });

  it.fails('open VJ-9: the seller cannot name the judges of an attempt before it sends the work', async () => {
    const first = deskOf({ store: memoryVerdictStore() });
    const a = await accepted(first);
    const shown = (await fileOf(first, a, '# Review\n\nFirst piece of work.')).verdict;
    const second = deskOf({ store: memoryVerdictStore() });
    const again = await second.post(a.post);
    if (!again.ok) throw new Error(again.error.detail);
    const next = await withWork(a.post, a.terms, again.value.acceptance, '# Review\n\nAnother piece, sent to the second desk.');
    const policy = { size: again.value.acceptance.panelSize, minFamilies: again.value.acceptance.minFamilies };
    const foretold = selectPanel({ registry: placeholderRegistry(), seed: shown.seed, commitmentId: verdictWorkId(next.work!.message), ...policy });
    expect(foretold.ok).toBe(true);
    const sent = await second.post(next);
    expect(sent.ok).toBe(true);
    await second.idle();
    const view = await second.read(await tokenOf(SELLER, a.id), a.id);
    if (!view.ok) throw new Error(view.error.detail);
    const seated = view.value.verdicts[0]!;
    expect(seated.verdict.attempt).toBe(1);
    expect(seated.record.panel.ran).toBe(true);
    expect(foretold.ok && foretold.value.map((s) => s.judgeId)).not.toEqual(seated.record.panel.members.map((m) => m.judgeId));
  });

  it.fails('open VJ-9: the same key signs one verdict per (terms, attempt), and none after an accept', async () => {
    const first = deskOf({ store: memoryVerdictStore() });
    const a = await accepted(first);
    const one = await fileOf(first, a, '# Review\n\nFirst piece of work.');
    const second = deskOf({ store: memoryVerdictStore() });
    const again = await second.post(a.post);
    if (!again.ok) throw new Error(again.error.detail);
    const two = await fileOf(second, { ...a, acceptance: again.value.acceptance }, '# Review\n\nAnother piece, with a hidden\u200b character.');
    for (const f of [one, two]) expect(await verifySignedVerdict(f, { adjudicator: JUDGE.address })).toEqual({ ok: true, value: true });
    expect([one.verdict.termsId, one.verdict.attempt, one.verdict.seed]).toEqual([two.verdict.termsId, two.verdict.attempt, two.verdict.seed]);
    expect([one.verdict.outcome, two.verdict.outcome]).toEqual(['accept', 'reject']);
    expect(new Set([verdictId(one.verdict), verdictId(two.verdict)]).size).toBe(1);
  });

  it('holds: one desk with one store never accepts the same terms twice, and its attempts count up', async () => {
    const desk = deskOf({ store: memoryVerdictStore() });
    const a = await accepted(desk);
    const again = await desk.post(a.post);
    expect(again.ok && again.value.acceptance).toEqual(a.acceptance);
    const one = await fileOf(desk, a, '# Review\n\nFirst piece, with a hidden\u200b character.');
    const two = await fileOf(desk, a, '# Review\n\nSecond piece of work.');
    expect([one.verdict.attempt, two.verdict.attempt]).toEqual([1, 2]);
    expect([one.verdict.outcome, two.verdict.outcome]).toEqual(['reject', 'accept']);
    expect(seedOpensCommitment(one.verdict.seed, 2, a.acceptance.seedCommitment)).toBe(false);
    expect(seedOpensCommitment(two.verdict.seed, 2, a.acceptance.seedCommitment)).toBe(true);
    const third = await desk.post(await withWork(a.post, a.terms, a.acceptance, '# Review\n\nThird piece of work.'));
    expect(!third.ok && third.error.type).toBe('invalid_state');
  });
});

describe('audit C: the check in core and the draw', () => {
  it('holds: verifySignedVerdict does not check that the seed draws the panel in the record; checkDraw does', async () => {
    const desk = deskOf({ store: memoryVerdictStore() });
    const a = await accepted(desk);
    const f = await fileOf(desk, a, '# Review\n\nFirst piece of work.');
    const registry = placeholderRegistry();
    expect(checkDraw(f, [registry]).state).toBe('matches');
    const seated = new Set(f.record.panel.members.map((m) => m.judgeId));
    const outsider = registry.active.find((e) => !seated.has(e.id));
    expect(outsider).toBeDefined();
    const members = f.record.panel.members.map((m, i) => (i === 0 ? { ...m, judgeId: outsider!.id, model: outsider!.model, family: outsider!.family } : m));
    const record: VerdictRecord = { ...f.record, panel: { ...f.record.panel, members } };
    const v = omit(f.verdict, 'signature');
    const forged: SignedVerdictFile = { ...f, record, verdict: await signVerdict(JUDGE.key, { ...v, recordHash: verdictRecordHash(record) }) };
    expect(await verifySignedVerdict(forged, { adjudicator: JUDGE.address })).toEqual({ ok: true, value: true });
    expect(checkDraw(forged, [registry]).state).toBe('differs');
    expect(checkDraw(forged, []).state).toBe('unknown_registry');
  });
});

describe('audit C: the read token at the desk', () => {
  it('holds: a party reads with a token for these terms; the other party reads the same; a stranger and an unknown ID get the same answer', async () => {
    const desk = deskOf({ store: memoryVerdictStore() });
    const a = await accepted(desk);
    await fileOf(desk, a, '# Review\n\nFirst piece of work.');
    const buyer = await desk.read(await tokenOf(BUYER, a.id), a.id);
    const seller = await desk.read(await tokenOf(SELLER, a.id), a.id);
    expect(buyer.ok && seller.ok && buyer.value).toEqual(seller.ok && seller.value);
    const unknown = HEX32('77');
    const strangerHere = await desk.read(await tokenOf(STRANGER, a.id), a.id);
    const strangerNowhere = await desk.read(await tokenOf(STRANGER, unknown), unknown);
    const partyNowhere = await desk.read(await tokenOf(BUYER, unknown), unknown);
    expect(!strangerHere.ok && strangerHere.error).toEqual(!strangerNowhere.ok && strangerNowhere.error);
    expect(!strangerHere.ok && strangerHere.error).toEqual(!partyNowhere.ok && partyNowhere.error);
    expect(!strangerHere.ok && strangerHere.error.type).toBe('not_found');
  });

  it('holds: no token, a malformed one, an expired one and one for other terms all get the same 401 answer, whether or not the terms exist', async () => {
    const desk = deskOf({ store: memoryVerdictStore() });
    const a = await accepted(desk);
    const unknown = HEX32('78');
    const expired = plusSeconds(wholeSecond(NOW), 0);
    const answers = [
      await desk.read(undefined, a.id),
      await desk.read(undefined, unknown),
      await desk.read('Signed-Verdict-Read e30', a.id),
      await desk.read(await tokenOf(BUYER, a.id, expired), a.id),
      await desk.read(await tokenOf(BUYER, unknown, expired), unknown),
      await desk.read(await tokenOf(BUYER, unknown), a.id),
      await desk.read(await tokenOf(BUYER, a.id), unknown),
    ];
    for (const r of answers) expect(!r.ok && r.error).toEqual(!answers[0]!.ok && answers[0]!.error);
    expect(!answers[0]!.ok && answers[0]!.error.type).toBe('unauthorized');
  });

  it('holds: a token stops reading when it expires: signed for 600 seconds, it reads three times at once and is refused 601 seconds later', async () => {
    const store = memoryVerdictStore();
    const desk = deskOf({ store });
    const a = await accepted(desk);
    await fileOf(desk, a, '# Review\n\nFirst piece of work.');
    const token = await tokenOf(BUYER, a.id);
    for (let i = 0; i < 3; i++) expect((await desk.read(token, a.id)).ok).toBe(true);
    const later = deskOf({ store, now: () => NOW + 601_000 });
    expect((await later.read(token, a.id)).ok).toBe(false);
  });

  it.fails('open VJ-23: a read token is refused at a desk it was not made for, another desk of the same key that holds the same terms', async () => {
    const first = deskOf({ store: memoryVerdictStore() });
    const a = await accepted(first);
    const second = deskOf({ store: memoryVerdictStore() });
    await second.post(a.post);
    const token = await tokenOf(BUYER, a.id);
    await first.read(token, a.id);
    expect((await second.read(token, a.id)).ok).toBe(false);
  });

  it.fails('open VJ-23: the desk refuses a read token whose life is over a stated bound (here: one that expires in the year 9999)', async () => {
    const desk = deskOf({ store: memoryVerdictStore() });
    const a = await accepted(desk);
    const forever = await tokenOf(BUYER, a.id, '9999-12-31T23:59:59Z');
    expect((await desk.read(forever, a.id)).ok).toBe(false);
  });

  it('holds: what a reader gets holds no terms text, no work and no key', async () => {
    const desk = deskOf({ store: memoryVerdictStore() });
    const a = await accepted(desk);
    await fileOf(desk, a, '# Review\n\nFirst piece of work, with a SECRET-BODY line.');
    const view = await desk.read(await tokenOf(BUYER, a.id), a.id);
    const text = JSON.stringify(view);
    for (const secret of ['SECRET-WORK', 'SECRET-CRITERION', 'SECRET-BODY', 'secretKey']) expect(text).not.toContain(secret);
    expect(view.ok && Object.keys(view.value).sort()).toEqual(['acceptance', 'attempts', 'attemptsUsed', 'state', 'termsId', 'verdicts']);
  });
});
