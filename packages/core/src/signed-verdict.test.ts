import { readFileSync } from 'node:fs';
import { keccak256, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { canonicalKeccak } from './canonical.js';
import { encodePublicKey, generateEncryptionKeyPair } from './crypto/index.js';
import { holdbackDomain, signMessage, signTerms, SIMCHAIN_VERIFYING_CONTRACT, verifyTerms, type UnsignedMessage } from './eip712.js';
import { parseSignedVerdict, seedOpensCommitment, hashedVerdictTerms, openVerdictTerms, parseVerdictPost, sealVerdictTerms, signVerdict, verdictAcceptanceId, verdictRecordHash, verdictSeedBase, verdictSeedOf, verdictTermsId, verdictWorkId, verifySignedVerdict, verifyVerdict, verifyVerdictAcceptance, verifyVerdictTerms, verifyVerdictWork, type SignedVerdictFile, type VerdictTerms } from './signed-verdict.js';
import type { Address, CommitmentTerms, Hex32 } from './types.js';

const published = JSON.parse(readFileSync(new URL('../../../spec/examples/signed-verdict.example.json', import.meta.url), 'utf8')) as SignedVerdictFile;
const file = () => structuredClone(published) as SignedVerdictFile & { terms: VerdictTerms };
const KEY: Hex = `0x${'42'.repeat(32)}`;
const me = privateKeyToAccount(KEY).address.toLowerCase() as Address;
const hex = (b: string) => `0x${b.repeat(32)}` as Hex32;

describe('a signed verdict file checks offline', () => {
  it('the published example verifies, with the terms in full or as hashes', async () => {
    expect(parseSignedVerdict(file()).ok).toBe(true);
    expect(await verifySignedVerdict(file())).toEqual({ ok: true, value: true });
    const hidden = { ...file(), terms: hashedVerdictTerms(file().terms) };
    expect(parseSignedVerdict(hidden).ok).toBe(true);
    expect(await verifySignedVerdict(hidden)).toEqual({ ok: true, value: true });
    expect((await verifySignedVerdict(file(), { adjudicator: me })).ok).toBe(false);
  });

  const edits: Array<[string, (f: ReturnType<typeof file>) => void]> = [
    ['the outcome', (f) => (f.verdict.outcome = 'reject')],
    ['the attempt number', (f) => (f.verdict.attempt = 1)],
    ['the number of attempts', (f) => (f.verdict.attempts = 1)],
    ['the time', (f) => (f.verdict.decidedAt = '2026-12-12T12:00:00Z')],
    ['the seed', (f) => (f.verdict.seed = hex('01'))],
    ['a judge score', (f) => ((f.record.panel.members[0]!.verdict as { criteria: Array<{ score: number }> }).criteria[0]!.score = 0)],
    ['a judge model', (f) => (f.record.panel.members[0]!.model = 'another-model-20260101')],
    ['a check result', (f) => (f.record.deterministic[0]!.passed = false)],
    ['the work order', (f) => (f.terms.deliverable.description += ' And more.')],
    ['the pass mark', (f) => (f.terms.acceptance.rubric.passThreshold = 100)],
    ['the attempts in the terms', (f) => (f.terms.attempts = 1)],
    ['the hash of the work', (f) => (f.work.workSha256 = `sha256:${'0'.repeat(64)}`)],
    ['the acceptance time', (f) => (f.acceptance.acceptedAt = '2026-12-12T12:00:00Z')],
    ['the seed commitment', (f) => (f.acceptance.seedCommitment = hex('02'))],
    ['the buyer signature', (f) => (f.signatures.buyer = f.signatures.seller)],
    ['the opened notes', (f) => (f.notes = { salt: hex('03'), deterministic: [], screen: [], members: [] })],
  ];
  it.each(edits)('a change to %s fails', async (_what, edit) => {
    const f = file();
    edit(f);
    expect((await verifySignedVerdict(f)).ok).toBe(false);
  });

  it('fails when the adjudicator re-signs a verdict with a seed it did not fix before the work', async () => {
    const f = file();
    f.terms.adjudicator = me;
    const record = { ...f.record, panel: { ...f.record.panel, seed: hex('09') } };
    const { signature: _s, ...rest } = f.verdict; // eslint-disable-line @typescript-eslint/no-unused-vars
    const verdict = await signVerdict(KEY, { ...rest, adjudicator: me, seed: hex('09'), recordHash: verdictRecordHash(record) });
    expect(await verifyVerdict(verdict, me)).toBe(true);
    expect(seedOpensCommitment(verdict.seed, verdict.attempt, f.acceptance.seedCommitment)).toBe(false);
    expect((await verifySignedVerdict({ ...f, record, verdict })).ok).toBe(false);
  });
});

describe("a deal's signature is never a verdict's", () => {
  const f = file();
  const [termsId, acceptanceId, workId] = [verdictTermsId(f.terms), verdictAcceptanceId(f.acceptance), verdictWorkId(f.work)];
  const domains = [holdbackDomain(31337), holdbackDomain(11155111, `0x${'5e'.repeat(20)}`), { name: 'Signed Verdict', version: '1', chainId: 1n, verifyingContract: SIMCHAIN_VERIFYING_CONTRACT } as never];
  const decision: UnsignedMessage = { type: 'Decision', commitmentId: termsId, attempt: 1, deliveryHash: workId, adjudicator: me, role: 'primary', outcome: 'accept', seed: f.verdict.seed, policyHash: f.terms.policyHash, registryHash: f.terms.registryHash, judgmentRecordHash: f.verdict.recordHash, nonce: hex('01'), expiresAt: f.verdict.decidedAt };
  const acceptance: UnsignedMessage = { type: 'AdjudicatorAcceptance', commitmentId: termsId, adjudicator: me, seedCommitment: f.acceptance.seedCommitment, policyHash: f.terms.policyHash, registryHash: f.terms.registryHash, fee: { token: 'tUSD', amount: '0' } as never, bondReserved: { token: 'tUSD', amount: '0' } as never, nonce: hex('01'), expiresAt: f.verdict.decidedAt };

  it.each(domains.map((d, i) => [i, d] as const))('under domain %s, a decision, an acceptance, deal terms and a record signature all fail as verdict messages', async (_i, domain) => {
    const recordSignature = await privateKeyToAccount(KEY).signMessage({ message: { raw: f.verdict.recordHash } });
    const deal = { schemaVersion: '0.9', clubId: 'sim-club', rulebookHash: hex('01'), buyer: me, seller: me, buyerPaymentAddress: me, sellerPayoutAddress: me, deliverable: f.terms.deliverable, acceptance: f.terms.acceptance, price: { token: 'tUSD', amount: '1' }, adjudication: { adjudicator: me, fallbackAdjudicator: me, appealAdjudicator: me, policyId: 'p', fee: { token: 'tUSD', amount: '1' }, registryHash: hex('01'), policyHash: hex('01') }, timing: { offerExpiresAt: '2027-01-01T00:00:00Z', fundBy: '2027-01-01T00:00:01Z', deliverBy: '2027-01-01T00:00:02Z', judgeBy: '2027-01-01T00:00:03Z', fallbackBy: '2027-01-01T00:00:04Z', appealWindowSec: 0, appealDecideSec: 1, rejectGraceSec: 0, maxSubmissions: 1 }, settlement: { mode: 'guaranteed_on_decision', release: 'on_decision_and_key', token: 'tUSD' }, remedy: { onReject: 'full_refund' }, disclosure: { level: 'private' }, buyerEncryptionPublicKey: 'a', nonce: hex('01'), createdAt: '2026-12-11T00:00:00Z' } as unknown as CommitmentTerms;
    const signatures = [await signMessage(KEY, domain, decision), await signMessage(KEY, domain, acceptance), await signTerms(KEY, domain, deal), recordSignature];
    expect(await verifyTerms(domain, deal, signatures[2]!, me)).toBe(true);
    for (const signature of signatures) {
      expect(await verifyVerdict({ ...f.verdict, adjudicator: me, signature }, me)).toBe(false);
      expect(await verifyVerdictAcceptance({ ...f.acceptance, adjudicator: me, signature }, me)).toBe(false);
      expect(await verifyVerdictWork({ ...f.work, seller: me, signature }, me)).toBe(false);
      expect(await verifyVerdictTerms({ ...f.terms, buyer: me }, signature, 'buyer')).toBe(false);
    }
    expect(acceptanceId).toMatch(/^0x/);
  });
});

describe('seeds and terms', () => {
  it('every attempt opens the same commitment, and a seed only leads back to earlier ones', () => {
    const base = verdictSeedBase(hex('0a'), hex('0b'));
    const commitment = verdictSeedOf(base, 5, 0);
    const seeds = [1, 2, 3, 4, 5].map((k) => verdictSeedOf(base, 5, k));
    expect(seeds.map((s, i) => seedOpensCommitment(s, i + 1, commitment))).toEqual([true, true, true, true, true]);
    expect(seeds.slice(1).map((s) => keccak256(s))).toEqual(seeds.slice(0, 4));
    expect(new Set([commitment, ...seeds]).size).toBe(6);
    expect(seedOpensCommitment(seeds[1]!, 1, commitment)).toBe(false);
    expect(() => verdictSeedOf(base, 5, 6)).toThrow(RangeError);
  });

  it('sealed terms keep their ID, open for the three readers only, and not under another ID', async () => {
    const [b, s, j, other] = [1, 2, 3, 4].map(() => generateEncryptionKeyPair()) as [ReturnType<typeof generateEncryptionKeyPair>, ReturnType<typeof generateEncryptionKeyPair>, ReturnType<typeof generateEncryptionKeyPair>, ReturnType<typeof generateEncryptionKeyPair>];
    const terms = { ...file().terms, buyerEncryptionPublicKey: encodePublicKey(b.publicKey), sellerEncryptionPublicKey: encodePublicKey(s.publicKey) };
    const sealed = await sealVerdictTerms(terms, encodePublicKey(j.publicKey));
    expect(verdictTermsId(sealed)).toBe(verdictTermsId(terms));
    expect(JSON.stringify(sealed)).not.toContain('booking app');
    for (const [who, k] of [[terms.buyer, b], [terms.seller, s], [terms.adjudicator, j]] as const) expect(await openVerdictTerms(sealed, who, k.secretKey)).toEqual({ ok: true, value: terms });
    expect((await openVerdictTerms(sealed, terms.adjudicator, other.secretKey)).ok).toBe(false);
    expect((await openVerdictTerms({ ...sealed, nonce: hex('0c') }, terms.adjudicator, j.secretKey)).ok).toBe(false);
  });

  it.each([
    ['0 attempts', { attempts: 0 }],
    ['256 attempts', { attempts: 256 }],
    ['a fraction of a second', { workBy: '2026-12-11T13:00:00.5Z' }],
    ['a price', { price: { token: 'tUSD', amount: '1' } }],
  ])('refuses terms with %s', async (_what, over) => {
    const sealed = await sealVerdictTerms(file().terms, encodePublicKey(generateEncryptionKeyPair().publicKey));
    const post = { terms: sealed, signatures: published.signatures };
    expect(parseVerdictPost(post).ok).toBe(true);
    expect(parseVerdictPost({ ...post, terms: { ...sealed, ...over } }).ok).toBe(false);
  });

  it('has fixed digests another implementation can check itself against', () => {
    const f = published;
    expect([verdictTermsId(f.terms), verdictAcceptanceId(f.acceptance), verdictWorkId(f.work)]).toEqual([f.verdict.termsId, f.verdict.acceptanceId, f.verdict.workId]);
    expect(canonicalKeccak(f.record)).toBe(f.verdict.recordHash);
  });
});
