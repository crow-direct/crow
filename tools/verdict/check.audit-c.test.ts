import { describe, expect, it } from 'vitest';
import { accepted, BUYER, deskOf, JUDGE, judged, signedTerms, STRANGER, termsFor, tokenOf, withWork } from '../../apps/adjudicator/src/_verdicts.ts';
import { FAIL_MARKER, placeholderRegistry } from '../../apps/adjudicator/src/test-adjudicator.ts';
import { memoryVerdictStore } from '../../apps/adjudicator/src/verdict-desk.ts';
import { hashedVerdictTerms, signVerdictTerms, verdictTermsId, type SignedVerdictFile, type VerdictTerms } from '../../packages/core/src/signed-verdict.ts';
import { encodePublicKey } from '../../packages/core/src/crypto/index.ts';
import { checkFile, EXIT } from './check.ts';
import { mark } from './show.ts';

const WORK = '# Review\n\nOne finding, with the steps that reproduce it.';
const bytes = new TextEncoder().encode(WORK);
const lists = [placeholderRegistry()];

async function verdictFor(over: Partial<VerdictTerms> = {}): Promise<SignedVerdictFile & { terms: VerdictTerms }> {
  const desk = deskOf({ store: memoryVerdictStore() });
  const a = await accepted(desk, over);
  const { view } = await judged(desk, a, WORK);
  return { format: 'signed-verdict-1', terms: a.terms, signatures: a.post.signatures, acceptance: view.acceptance, ...view.verdicts.at(-1)! };
}

async function byStranger(over: Partial<VerdictTerms>, work = WORK): Promise<SignedVerdictFile & { terms: VerdictTerms }> {
  const desk = deskOf({ store: memoryVerdictStore() });
  const base = termsFor(desk, { buyer: STRANGER.address, buyerEncryptionPublicKey: encodePublicKey(STRANGER.enc.publicKey), ...over });
  const post = await signedTerms(desk, base, { buyer: STRANGER.key });
  const r = await desk.post(post);
  if (!r.ok) throw new Error(r.error.detail);
  const a = { terms: base, post, id: verdictTermsId(base), acceptance: r.value.acceptance };
  const sent = await desk.post(await withWork(post, base, a.acceptance, work));
  if (!sent.ok) throw new Error(sent.error.detail);
  await desk.idle();
  const view = await desk.read(await tokenOf(STRANGER, a.id), a.id);
  if (!view.ok) throw new Error(view.error.detail);
  return { format: 'signed-verdict-1', terms: base, signatures: post.signatures, acceptance: view.value.acceptance, ...view.value.verdicts.at(-1)! };
}

describe('audit C: what the offline check does and does not pin', () => {
  it('holds: with the judge and the file given, a genuine verdict checks out and exits 0', async () => {
    const f = await verdictFor();
    const r = await checkFile(f, { judge: JUDGE.address, work: bytes, lists });
    expect(r.lines[0]).toBe('THIS VERDICT CHECKS OUT');
    expect([r.ok, r.finished, r.code]).toEqual([true, true, EXIT.verified]);
  });

  it('holds: without --judge or without --work the check is not finished, and it says which part is open', async () => {
    const f = await verdictFor();
    const noJudge = await checkFile(f, { work: bytes, lists });
    expect([noJudge.finished, noJudge.code]).toEqual([false, EXIT.again]);
    expect(noJudge.lines[0]).toMatch(/NOT CHECKED: WHO THE JUDGE IS/);
    const noWork = await checkFile(f, { judge: JUDGE.address, lists });
    expect([noWork.finished, noWork.code]).toEqual([false, EXIT.again]);
    expect(noWork.lines[0]).toMatch(/NOT CHECKED: WHICH FILE WAS JUDGED/);
  });

  it('holds: another judge than the one expected, and another file than the one judged, each fail the check', async () => {
    const f = await verdictFor();
    expect((await checkFile(f, { judge: BUYER.address, work: bytes, lists })).code).toBe(EXIT.unverified);
    expect((await checkFile(f, { judge: JUDGE.address, work: new TextEncoder().encode(`${WORK} `), lists })).code).toBe(EXIT.unverified);
  });

  it('holds: a file with only the hashes of the terms never finishes, and a judge list the tool does not hold never finishes', async () => {
    const f = await verdictFor();
    const hidden = await checkFile({ ...f, terms: hashedVerdictTerms(f.terms) }, { judge: JUDGE.address, work: bytes, lists });
    expect([hidden.ok, hidden.finished, hidden.code]).toEqual([true, false, EXIT.again]);
    expect(hidden.lines[0]).toMatch(/NOT CHECKED: WHETHER ONE PERSON HELD BOTH KEYS/);
    const noList = await checkFile(f, { judge: JUDGE.address, work: bytes, lists: [] });
    expect([noList.ok, noList.finished, noList.code]).toEqual([true, false, EXIT.again]);
  });

  it('holds: the JSON report names the terms ID and the judge, so a caller that knows its own terms ID can compare it', async () => {
    const f = await verdictFor();
    const r = await checkFile(f, { judge: JUDGE.address, work: bytes, lists });
    expect((r.json['verdict'] as { termsId: string }).termsId).toBe(verdictTermsId(f.terms));
  });

  it('holds: a buyer signature from another key than the terms name fails the check', async () => {
    const f = await verdictFor();
    const forged = { ...f, signatures: { ...f.signatures, buyer: await signVerdictTerms(STRANGER.key, f.terms) } };
    expect((await checkFile(forged, { judge: JUDGE.address, work: bytes, lists })).code).toBe(EXIT.unverified);
  });

  it.fails('open VJ-16: the check names the buyer and the seller whose signatures it verified', async () => {
    const f = await verdictFor();
    const text = (await checkFile(f, { judge: JUDGE.address, work: bytes, lists })).lines.join('\n');
    expect(text).toContain(f.terms.buyer);
    expect(text).toContain(f.terms.seller);
  });

  it.fails('open VJ-16: the JSON report names the buyer and the seller', async () => {
    const f = await verdictFor();
    const json = JSON.stringify((await checkFile(f, { judge: JUDGE.address, work: bytes, lists })).json);
    expect(json).toContain(f.terms.buyer);
    expect(json).toContain(f.terms.seller);
  });

  it.fails('open VJ-16: the text of the check shows the terms ID', async () => {
    const f = await verdictFor();
    const text = (await checkFile(f, { judge: JUDGE.address, work: bytes, lists })).lines.join('\n');
    expect(text).toContain(verdictTermsId(f.terms));
  });

  it.fails('open VJ-16: the check shows the work order the file was judged against', async () => {
    const f = await verdictFor();
    const text = (await checkFile(f, { judge: JUDGE.address, work: bytes, lists })).lines.join('\n').replace(/\s+/g, ' ');
    expect(text).toContain(f.terms.deliverable.description);
  });

  it.fails('open VJ-16: the check shows the pass mark the score was held against', async () => {
    const f = await verdictFor();
    const text = (await checkFile(f, { judge: JUDGE.address, work: bytes, lists })).lines.join('\n').replace(/\s+/g, ' ');
    expect(text).toMatch(new RegExp(`[Pp]ass mark\\s+${mark(f.terms.acceptance.rubric.passThreshold).replace('.', '\\.')}`));
  });

  it.fails('open VJ-16: a verdict under terms a stranger signed as the buyer, with a pass mark of 0, shows who the buyer was or what the pass mark was', async () => {
    const failing = `${WORK}\n\n${FAIL_MARKER}`;
    const real = await verdictFor();
    const lookalike = await byStranger({ acceptance: { ...real.terms.acceptance, rubric: { ...real.terms.acceptance.rubric, passThreshold: 0 } } }, failing);
    expect(lookalike.terms.buyer).toBe(STRANGER.address);
    expect(lookalike.record.panel.members.map((m) => (m.verdict as { overall: string }).overall)).toEqual(['fail', 'fail', 'fail']);
    expect(lookalike.verdict.outcome).toBe('accept');
    const r = await checkFile(lookalike, { judge: JUDGE.address, work: new TextEncoder().encode(failing), lists });
    expect([r.lines[0], r.code]).toEqual(['THIS VERDICT CHECKS OUT', EXIT.verified]);
    const text = r.lines.join('\n').replace(/\s+/g, ' ');
    expect(text.includes(STRANGER.address) || /[Pp]ass mark\s+0\.00 of 4/.test(text)).toBe(true);
  });
});
