import { readFileSync } from 'node:fs';
import { hashDomain, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { holdbackDomain } from './eip712.js';
import {
  hashedVerdictTerms, parseSignedVerdict, SIGNED_VERDICT_DOMAIN, signVerdict, signVerdictAcceptance, signVerdictRead, signVerdictTerms, signVerdictWork, verdictAcceptanceId, verdictTermsId, verdictWorkId,
  verifySignedVerdict, verifyVerdict, verifyVerdictAcceptance, verifyVerdictRead, verifyVerdictTerms, verifyVerdictWork, type SignedVerdictFile, type VerdictTerms,
} from './signed-verdict.js';
import type { Address } from './types.js';

const published = JSON.parse(readFileSync(new URL('../../../spec/examples/signed-verdict.example.json', import.meta.url), 'utf8')) as SignedVerdictFile;
const keyed = (b: string) => {
  const key: Hex = `0x${b.repeat(32)}`;
  return { key, address: privateKeyToAccount(key).address.toLowerCase() as Address };
};
const [BUYER, SELLER, JUDGE, OTHER] = [keyed('41'), keyed('42'), keyed('43'), keyed('44')];

async function signed(o: { seller?: Address; judge?: Address } = {}): Promise<SignedVerdictFile & { terms: VerdictTerms }> {
  const f = structuredClone(published) as SignedVerdictFile & { terms: VerdictTerms };
  const terms = { ...f.terms, buyer: BUYER.address, seller: SELLER.address, adjudicator: JUDGE.address };
  const termsId = verdictTermsId(terms);
  const { signature: _a, ...a } = f.acceptance; // eslint-disable-line @typescript-eslint/no-unused-vars
  const acceptance = await signVerdictAcceptance(JUDGE.key, { ...a, termsId, adjudicator: o.judge ?? JUDGE.address });
  const acceptanceId = verdictAcceptanceId(acceptance);
  const { signature: _w, ...w } = f.work; // eslint-disable-line @typescript-eslint/no-unused-vars
  const work = await signVerdictWork(SELLER.key, { ...w, termsId, acceptanceId, seller: o.seller ?? SELLER.address });
  const { signature: _v, ...v } = f.verdict; // eslint-disable-line @typescript-eslint/no-unused-vars
  const verdict = await signVerdict(JUDGE.key, { ...v, termsId, acceptanceId, workId: verdictWorkId(work), adjudicator: o.judge ?? JUDGE.address });
  return { ...f, terms, signatures: { buyer: await signVerdictTerms(BUYER.key, terms), seller: await signVerdictTerms(SELLER.key, terms) }, acceptance, work, verdict };
}

describe('attack.signed-verdict.signatures: one message never stands in for another', () => {
  it('a signature over each of the five messages verifies as that message only', async () => {
    const f = await signed();
    const me = OTHER;
    const { signature: _a, ...a } = f.acceptance; // eslint-disable-line @typescript-eslint/no-unused-vars
    const { signature: _w, ...w } = f.work; // eslint-disable-line @typescript-eslint/no-unused-vars
    const { signature: _v, ...v } = f.verdict; // eslint-disable-line @typescript-eslint/no-unused-vars
    const read = { viewer: me.address, termsId: f.verdict.termsId, expiresAt: f.verdict.decidedAt };
    const terms = { ...f.terms, buyer: me.address };
    const made = [
      await signVerdictTerms(me.key, terms),
      (await signVerdictAcceptance(me.key, { ...a, adjudicator: me.address })).signature,
      (await signVerdictWork(me.key, { ...w, seller: me.address })).signature,
      (await signVerdict(me.key, { ...v, adjudicator: me.address })).signature,
      (await signVerdictRead(me.key, read)).signature,
    ];
    const as = [
      (signature: Hex) => verifyVerdictTerms(terms, signature, 'buyer'),
      (signature: Hex) => verifyVerdictAcceptance({ ...a, adjudicator: me.address, signature }, me.address),
      (signature: Hex) => verifyVerdictWork({ ...w, seller: me.address, signature }, me.address),
      (signature: Hex) => verifyVerdict({ ...v, adjudicator: me.address, signature }, me.address),
      (signature: Hex) => verifyVerdictRead({ ...read, signature }),
    ];
    const got = await Promise.all(made.map((s) => Promise.all(as.map((check) => check(s as Hex)))));
    expect(got).toEqual(made.map((_m, i) => as.map((_c, j) => i === j)));
  });

  it("the domain's hash is no deal domain's, the zero contract and chain 0 included", () => {
    const own = hashDomain({ domain: SIGNED_VERDICT_DOMAIN, types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }] } });
    const types = { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }] };
    const deals = [holdbackDomain(31337), holdbackDomain(11155111), { ...SIGNED_VERDICT_DOMAIN, chainId: 0n, verifyingContract: `0x${'0'.repeat(40)}` as const }];
    for (const domain of deals) expect(hashDomain({ domain: domain as never, types })).not.toBe(own);
  });
});

describe('attack.signed-verdict.offline: the check cannot be fooled about the terms or the sides', () => {
  it('the file this suite signs is a good one', async () => {
    const f = await signed();
    expect(parseSignedVerdict(f).ok).toBe(true);
    expect(await verifySignedVerdict(f)).toEqual({ ok: true, value: true });
  });

  it('a file that shows false terms beside the true hashes is refused by the check itself', async () => {
    const f = await signed();
    const forged = { ...f, terms: { ...f.terms, deliverable: { ...f.terms.deliverable, description: 'A much harder work order' }, prunedTerms: hashedVerdictTerms(f.terms).prunedTerms } } as unknown as SignedVerdictFile;
    expect(parseSignedVerdict(forged).ok).toBe(false);
    expect((await verifySignedVerdict(forged)).ok).toBe(false);
  });

  it('work that names another seller than the terms is refused', async () => {
    expect((await verifySignedVerdict(await signed({ seller: OTHER.address }))).ok).toBe(false);
  });

  it('an acceptance and a verdict that name another adjudicator than the terms are refused', async () => {
    expect((await verifySignedVerdict(await signed({ judge: OTHER.address }))).ok).toBe(false);
  });
});
