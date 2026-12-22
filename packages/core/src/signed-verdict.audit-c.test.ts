import { readFileSync } from 'node:fs';
import { keccak256, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { canonicalKeccak } from './canonical.js';
import { holdbackDomain, messageDigest, signMessage, verifyMessage } from './eip712.js';
import {
  hashedVerdictTerms, parseSignedVerdict, parseVerdictReadHeader, seedOpensCommitment, signVerdict, signVerdictAcceptance, signVerdictRead, signVerdictTerms, signVerdictWork, verdictAcceptanceId, verdictId, verdictReadHeader, verdictRecordHash,
  verdictTermsId, verdictWorkId, verifySignedVerdict, verifyVerdict, verifyVerdictRead, type SignedVerdictFile, type Verdict, type VerdictRecord, type VerdictTerms,
} from './signed-verdict.js';
import type { Address, Decision, Hex32, Signature } from './types.js';

const omit = <T extends object, K extends keyof T>(o: T, ...keys: K[]): Omit<T, K> => {
  const copy = { ...o };
  for (const k of keys) delete copy[k];
  return copy;
};
const published = JSON.parse(readFileSync(new URL('../../../spec/examples/signed-verdict.example.json', import.meta.url), 'utf8')) as SignedVerdictFile;
const keyed = (b: string) => {
  const key: Hex = `0x${b.repeat(32)}`;
  return { key, address: privateKeyToAccount(key).address.toLowerCase() as Address };
};
const [BUYER, SELLER, JUDGE] = [keyed('51'), keyed('52'), keyed('53')];
const hex = (b: string) => `0x${b.repeat(32)}` as Hex32;
type Full = SignedVerdictFile & { terms: VerdictTerms };

async function signed(change: { terms?: Partial<VerdictTerms>; verdict?: Partial<Verdict>; record?: (r: VerdictRecord) => VerdictRecord } = {}): Promise<Full> {
  const f = structuredClone(published) as Full;
  const terms = { ...f.terms, buyer: BUYER.address, seller: SELLER.address, adjudicator: JUDGE.address, ...change.terms };
  const termsId = verdictTermsId(terms);
  const a = omit(f.acceptance, 'signature');
  const acceptance = await signVerdictAcceptance(JUDGE.key, { ...a, termsId, adjudicator: JUDGE.address });
  const acceptanceId = verdictAcceptanceId(acceptance);
  const w = omit(f.work, 'signature');
  const work = await signVerdictWork(SELLER.key, { ...w, termsId, acceptanceId, seller: SELLER.address });
  const record = change.record ? change.record(structuredClone(f.record)) : f.record;
  const v = omit(f.verdict, 'signature');
  const verdict = await signVerdict(JUDGE.key, { ...v, termsId, acceptanceId, workId: verdictWorkId(work), adjudicator: JUDGE.address, recordHash: verdictRecordHash(record), ...change.verdict });
  const rest = omit(f, 'notes');
  return { ...rest, ...(change.record ? {} : f.notes ? { notes: f.notes } : {}), terms, signatures: { buyer: await signVerdictTerms(BUYER.key, terms), seller: await signVerdictTerms(SELLER.key, terms) }, acceptance, work, verdict, record };
}

const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
function forms(sig: Signature): Record<'highS' | 'parity' | 'upper' | 'compact', string> {
  const r = sig.slice(2, 66);
  const s = sig.slice(66, 130);
  const v = parseInt(sig.slice(130), 16);
  const flipped = (N - BigInt(`0x${s}`)).toString(16).padStart(64, '0');
  return {
    highS: `0x${r}${flipped}${v === 27 ? '1c' : '1b'}`,
    parity: `0x${r}${s}${v === 27 ? '00' : '01'}`,
    upper: `0x${sig.slice(2).toUpperCase()}`,
    compact: `0x${r}${s}`,
  };
}

const reencoded = (f: Full, form: 'highS' | 'parity'): Full => ({
  ...f,
  signatures: { buyer: forms(f.signatures.buyer)[form] as Signature, seller: forms(f.signatures.seller)[form] as Signature },
  acceptance: { ...f.acceptance, signature: forms(f.acceptance.signature)[form] as Signature },
  work: { ...f.work, signature: forms(f.work.signature)[form] as Signature },
  verdict: { ...f.verdict, signature: forms(f.verdict.signature)[form] as Signature },
});

describe('audit C: what verifySignedVerdict checks', () => {
  it('holds: the file this suite signs verifies, with and without the adjudicator pinned', async () => {
    const f = await signed();
    expect(parseSignedVerdict(f).ok).toBe(true);
    expect(await verifySignedVerdict(f)).toEqual({ ok: true, value: true });
    expect(await verifySignedVerdict(f, { adjudicator: JUDGE.address })).toEqual({ ok: true, value: true });
  });

  it('holds: a file made by one stranger with three new keys verifies when no adjudicator is pinned, and fails when the expected one is', async () => {
    const f = await signed();
    expect((await verifySignedVerdict(f)).ok).toBe(true);
    expect((await verifySignedVerdict(f, { adjudicator: published.terms.adjudicator })).ok).toBe(false);
  });

  it('holds: an outcome the adjudicator signed that is not the record\'s decision is refused', async () => {
    const f = await signed({ verdict: { outcome: 'reject' } });
    expect(await verifyVerdict(f.verdict, JUDGE.address)).toBe(true);
    const r = await verifySignedVerdict(f);
    expect(!r.ok && r.error.detail).toMatch(/outcome is not the one in the record/);
  });

  it('holds: attempt 0, whose seed would be the public commitment itself, is refused', async () => {
    const commitment = published.acceptance.seedCommitment;
    expect(seedOpensCommitment(commitment, 0, commitment)).toBe(true);
    const f = await signed({ verdict: { attempt: 0, seed: commitment }, record: (r) => ({ ...r, panel: { ...r.panel, seed: commitment } }) });
    expect(await verifyVerdict(f.verdict, JUDGE.address)).toBe(true);
    expect((await verifySignedVerdict(f)).ok).toBe(false);
  });

  it('holds: an attempt past the number the terms allow is refused, and so is a verdict that claims more attempts than the terms', async () => {
    const past = await signed({ verdict: { attempt: published.terms.attempts + 1 } });
    expect((await verifySignedVerdict(past)).ok).toBe(false);
    const more = await signed({ verdict: { attempts: published.terms.attempts + 1 } });
    expect((await verifySignedVerdict(more)).ok).toBe(false);
  });

  it('holds: a seed that opens the commitment at another attempt number is refused', async () => {
    const f = await signed({ verdict: { attempt: published.verdict.attempt === 1 ? 2 : 1 } });
    const r = await verifySignedVerdict(f);
    expect(!r.ok && r.error.detail).toMatch(/seed is not the one the adjudicator fixed/);
  });

  const records: Array<[string, (r: VerdictRecord) => VerdictRecord, RegExp]> = [
    ['another policy than the terms', (r) => ({ ...r, panel: { ...r.panel, policyHash: hex('0a') } }), /another policy/],
    ['fewer judges than the acceptance fixed', (r) => ({ ...r, panel: { ...r.panel, members: r.panel.members.slice(1) } }), /another number of judges/],
    ['another format than the work message', (r) => ({ ...r, intake: { ...r.intake, mime: 'text/plain' } }), /another format/],
    ['another seed commitment than the acceptance', (r) => ({ ...r, panel: { ...r.panel, seedCommitment: hex('0b') } }), /seed is not the one/],
  ];
  it.each(records)('holds: a record the adjudicator signed with %s is refused', async (_name, change, why) => {
    const f = await signed({ record: change });
    expect(await verifyVerdict(f.verdict, JUDGE.address)).toBe(true);
    const r = await verifySignedVerdict(f);
    expect(!r.ok && r.error.detail).toMatch(why);
  });

  const extras: Array<[string, (f: Full) => unknown]> = [
    ['the file', (f) => ({ ...f, extra: 1 })],
    ['the terms', (f) => ({ ...f, terms: { ...f.terms, price: '1' } })],
    ['the signatures', (f) => ({ ...f, signatures: { ...f.signatures, adjudicator: f.signatures.buyer } })],
    ['the acceptance', (f) => ({ ...f, acceptance: { ...f.acceptance, fee: '1' } })],
    ['the work message', (f) => ({ ...f, work: { ...f.work, ciphertext: 'AA' } })],
    ['the verdict', (f) => ({ ...f, verdict: { ...f.verdict, role: 'primary' } })],
    ['the record', (f) => ({ ...f, record: { ...f.record, commitmentId: hex('0c') } })],
  ];
  it.each(extras)('holds: a field the schema does not name, added to %s, is refused', async (_name, change) => {
    const f = await signed();
    expect((await verifySignedVerdict(change(f) as SignedVerdictFile)).ok).toBe(false);
  });

  it('holds: terms in their sealed form, or with text and hashes together, are not a file', async () => {
    const f = await signed();
    const both = { ...f, terms: { ...f.terms, prunedTerms: hashedVerdictTerms(f.terms).prunedTerms } } as unknown as SignedVerdictFile;
    expect((await verifySignedVerdict(both)).ok).toBe(false);
    const head = omit(f.terms, 'deliverable', 'acceptance');
    const sealed = { ...f, terms: { ...head, privateTerms: { deliverable: { hash: hex('0d'), ciphertext: 'AA', envelopes: [] }, acceptance: { hash: hex('0e'), ciphertext: 'AA', envelopes: [] } } } } as unknown as SignedVerdictFile;
    expect((await verifySignedVerdict(sealed)).ok).toBe(false);
  });

  it('holds: a file that shows only the hashes of the terms verifies, so the check alone does not say what was judged', async () => {
    const f = await signed();
    const hidden = { ...f, terms: hashedVerdictTerms(f.terms) } as SignedVerdictFile;
    expect(JSON.stringify(hidden)).not.toContain(f.terms.deliverable.description);
    expect(await verifySignedVerdict(hidden, { adjudicator: JUDGE.address })).toEqual({ ok: true, value: true });
    expect(verdictTermsId(hidden.terms)).toBe(verdictTermsId(f.terms));
  });

  it('holds: the opened notes may be left out, and notes that are shown must be the ones the record holds', async () => {
    const notes = { salt: hex('0f'), deterministic: [{ index: 0, checkId: published.record.deterministic[0]!.checkId, detail: 'the detail the adjudicator sealed' }], screen: [], members: [] };
    const sealed = { hash: canonicalKeccak(notes), ciphertext: 'AAAA', envelopes: [{ recipient: BUYER.address, scheme: 'x25519-xsalsa20poly1305' as const, ciphertext: 'AAAA' }] };
    const f = await signed({ record: (r) => ({ ...r, notes: sealed }) });
    expect((await verifySignedVerdict(f)).ok).toBe(true);
    expect((await verifySignedVerdict({ ...f, notes } as SignedVerdictFile)).ok).toBe(true);
    const other = { ...notes, deterministic: [{ ...notes.deterministic[0]!, detail: 'a detail someone else wrote' }] };
    const r = await verifySignedVerdict({ ...f, notes: other } as SignedVerdictFile);
    expect(!r.ok && r.error.detail).toMatch(/opened notes are not the ones the record holds/);
    const plain = await signed();
    expect((await verifySignedVerdict({ ...plain, notes } as SignedVerdictFile)).ok).toBe(false);
  });
});

describe('audit C: the encodings of one signature', () => {
  it('holds: uppercase hex and the 64-byte compact form are refused', async () => {
    const f = await signed();
    const { upper, compact } = forms(f.verdict.signature);
    for (const signature of [upper, compact]) {
      expect(await verifyVerdict({ ...f.verdict, signature: signature as Signature }, JUDGE.address)).toBe(false);
      expect((await verifySignedVerdict({ ...f, verdict: { ...f.verdict, signature: signature as Signature } })).ok).toBe(false);
    }
  });

  it('holds: a re-encoded signature (high s, or parity 0 or 1) changes no ID in the file, because no ID covers signature bytes', async () => {
    const f = await signed();
    const ids = (x: Full) => [verdictTermsId(x.terms), verdictAcceptanceId(x.acceptance), verdictWorkId(x.work), verdictId(x.verdict)];
    for (const form of ['highS', 'parity'] as const) {
      const again = reencoded(f, form);
      expect(again.verdict.signature).not.toBe(f.verdict.signature);
      expect(ids(again)).toEqual(ids(f));
    }
  });

  it.fails('open VJ-24: a re-encoded signature (high s, or parity 0 or 1) does not verify', async () => {
    const f = await signed();
    for (const form of ['highS', 'parity'] as const) {
      const again = reencoded(f, form);
      expect(await verifyVerdict(again.verdict, JUDGE.address)).toBe(false);
      expect((await verifySignedVerdict(again, { adjudicator: JUDGE.address })).ok).toBe(false);
    }
  });
});

describe('audit C: what the IDs bind', () => {
  it('holds: every field of the verdict message changes its ID', async () => {
    const f = await signed();
    const v = f.verdict;
    const changed: Verdict[] = [
      { ...v, termsId: hex('a1') }, { ...v, acceptanceId: hex('a2') }, { ...v, workId: hex('a3') }, { ...v, adjudicator: BUYER.address }, { ...v, attempt: v.attempt + 1 }, { ...v, attempts: v.attempts + 1 },
      { ...v, outcome: v.outcome === 'accept' ? 'reject' : 'accept' }, { ...v, seed: hex('a4') }, { ...v, recordHash: hex('a5') }, { ...v, decidedAt: '2027-01-01T00:00:00Z' },
    ];
    expect(new Set([verdictId(v), ...changed.map(verdictId)]).size).toBe(changed.length + 1);
  });

  it('holds: every signed field of the terms changes the terms ID, and so the acceptance, the work message and the verdict that name it', async () => {
    const f = await signed();
    const t = f.terms;
    const changed: VerdictTerms[] = [
      { ...t, buyer: JUDGE.address }, { ...t, seller: JUDGE.address }, { ...t, adjudicator: BUYER.address }, { ...t, policyHash: hex('b1') }, { ...t, registryHash: hex('b2') }, { ...t, attempts: t.attempts + 1 },
      { ...t, workBy: '2027-01-01T00:00:00Z' }, { ...t, buyerEncryptionPublicKey: t.sellerEncryptionPublicKey }, { ...t, sellerEncryptionPublicKey: t.buyerEncryptionPublicKey }, { ...t, nonce: hex('b3') },
      { ...t, deliverable: { ...t.deliverable, description: `${t.deliverable.description} ` } }, { ...t, deliverable: { ...t.deliverable, salt: hex('b4') } },
      { ...t, acceptance: { ...t.acceptance, rubric: { ...t.acceptance.rubric, passThreshold: t.acceptance.rubric.passThreshold - 1 } } },
    ];
    expect(new Set([verdictTermsId(t), ...changed.map(verdictTermsId)]).size).toBe(changed.length + 1);
  });

  it('holds: a timestamp is bound as its instant, so another spelling of the same instant leaves the ID and the check as they were', async () => {
    const f = await signed();
    const instant = Date.parse(f.verdict.decidedAt);
    const respelled = new Date(instant).toISOString().replace('.000Z', '+00:00');
    expect(respelled).not.toBe(f.verdict.decidedAt);
    const again = { ...f, verdict: { ...f.verdict, decidedAt: respelled } };
    expect(verdictId(again.verdict)).toBe(verdictId(f.verdict));
    expect((await verifySignedVerdict(again)).ok).toBe(true);
  });

  it('holds: the domain names no chain and no contract, so the same bytes verify wherever they are shown', async () => {
    const f = await signed();
    expect(await verifyVerdict(f.verdict, JUDGE.address)).toBe(true);
    expect(Object.keys((await import('./signed-verdict.js')).SIGNED_VERDICT_DOMAIN).sort()).toEqual(['name', 'version']);
  });
});

describe('audit C: the read token', () => {
  const termsId = hex('c1');
  it('holds: it binds the viewer, the terms ID and the expiry, and nothing else', async () => {
    const t = await signVerdictRead(BUYER.key, { viewer: BUYER.address, termsId, expiresAt: '2026-12-11T12:10:00Z' });
    expect(await verifyVerdictRead(t)).toBe(true);
    expect(await verifyVerdictRead({ ...t, viewer: SELLER.address })).toBe(false);
    expect(await verifyVerdictRead({ ...t, termsId: hex('c2') })).toBe(false);
    expect(await verifyVerdictRead({ ...t, expiresAt: '2026-12-11T12:10:01Z' })).toBe(false);
    expect(Object.keys(t).sort()).toEqual(['expiresAt', 'signature', 'termsId', 'viewer']);
    expect(parseVerdictReadHeader(verdictReadHeader(t))).toEqual(t);
    expect(parseVerdictReadHeader(verdictReadHeader({ ...t, audience: 'https://api.crow.direct' } as never))).toBeNull();
  });

  it('holds: anyone can sign a token for any terms ID as themselves; the token alone grants nothing', async () => {
    const stranger = keyed('5f');
    const t = await signVerdictRead(stranger.key, { viewer: stranger.address, termsId, expiresAt: '2026-12-11T12:10:00Z' });
    expect(await verifyVerdictRead(t)).toBe(true);
    expect(keccak256(t.signature)).toMatch(/^0x/);
  });
});

describe('audit C: one key signs both artefacts', () => {
  const domains = [holdbackDomain(31337), holdbackDomain(11155111), holdbackDomain(0, `0x${'0'.repeat(40)}`)];
  it('holds: a Decision signature is never a verdict signature, a verdict signature is never a Decision signature, and a record signature is neither', async () => {
    const f = await signed();
    const v = f.verdict;
    const decision: Omit<Decision, 'signature'> = {
      type: 'Decision', commitmentId: v.termsId, attempt: v.attempt, deliveryHash: v.workId, adjudicator: JUDGE.address, role: 'primary', outcome: 'accept', seed: v.seed,
      policyHash: f.terms.policyHash, registryHash: f.terms.registryHash, judgmentRecordHash: v.recordHash, nonce: v.acceptanceId, expiresAt: v.decidedAt,
    };
    const account = privateKeyToAccount(JUDGE.key);
    const personal = await account.signMessage({ message: { raw: v.recordHash } });
    expect(await verifyVerdict({ ...v, signature: personal }, JUDGE.address)).toBe(false);
    for (const domain of domains) {
      const asDecision = await signMessage(JUDGE.key, domain, decision);
      expect(await verifyMessage(domain, { ...decision, signature: asDecision }, JUDGE.address)).toBe(true);
      expect(await verifyVerdict({ ...v, signature: asDecision }, JUDGE.address)).toBe(false);
      expect(await verifyMessage(domain, { ...decision, signature: v.signature }, JUDGE.address)).toBe(false);
      expect(await verifyMessage(domain, { ...decision, signature: personal }, JUDGE.address)).toBe(false);
      expect(messageDigest(domain, decision)).not.toBe(verdictId(v));
    }
  });
});
