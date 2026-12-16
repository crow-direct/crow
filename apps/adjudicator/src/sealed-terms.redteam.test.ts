import { sealTerms, termsOf, type AcceptanceSpec, type Commitment, type SealedCommitment } from '@holdback/core';
import { encodePublicKey } from '@holdback/core/crypto';
import { fakeProvider } from '@holdback/judgment';
import { keccak256 } from 'viem';
import { describe, expect, it } from 'vitest';
import { POISON, sealRaw } from './_sealed-raw.js';
import { DOMAIN, makeCommitment, party, TestSettlement, tusd, type Party } from './_sim.js';
import { defaultPolicy, policyHashOf } from './policy.js';
import { Adjudicator, type AdjudicatorConfig } from './service.js';
import { placeholderRegistry } from './test-adjudicator.js';

const [A, B, C, BUYER, SELLER] = [1, 2, 3, 4, 5].map(party) as [Party, Party, Party, Party, Party];
const reg = placeholderRegistry();
const readersOf = (ps: readonly Party[]) => ps.map((p) => ({ recipient: p.address, publicKey: p.enc.publicKey }));
const ALL = readersOf([BUYER, SELLER, A, B, C]);
const SHA = `sha256:${'cd'.repeat(32)}` as const;
const COLUMNS: AcceptanceSpec = { deterministicChecks: [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['a'] }], rubric: { criteria: [], passThreshold: 0 } };
const REFERENCE: AcceptanceSpec = { ...COLUMNS, deterministicChecks: [{ id: 'ref', type: 'reference_row_match_min', required: true, reference: { uri: `https://x.test/${SHA}`, sha256: SHA }, keyColumn: 'k', minBps: 1 }] };

function bench(p: Party, name: string, s: TestSettlement, over: Partial<AdjudicatorConfig> = {}): Adjudicator {
  const adj = new Adjudicator({
    address: p.address, name, signingKey: p.key, encryptionSecretKey: p.enc.secretKey, seedSecret: keccak256(p.key), policy: defaultPolicy(`${name}/p1`), registry: reg, registryUri: 'file:///config/judges.yaml',
    fee: { min: tusd('25000000') }, domain: DOMAIN, provider: fakeProvider({}), settlement: s, trustedAdjudicators: [A.address, B.address, C.address], ...over,
  });
  s.register({ ...adj.registration(), pool: {} as never, poolTermsHash: `0x${'00'.repeat(32)}`, status: 'active' });
  return adj;
}

function plain(adj: Adjudicator, acceptance: AcceptanceSpec) {
  const base = makeCommitment({ primary: A.address, fallback: B.address, appeal: C.address, policyHash: policyHashOf(adj.policy), registryHash: reg.hash, buyer: BUYER, seller: SELLER, acceptance });
  const terms = { ...termsOf(base), deliverable: { ...base.deliverable, sellerEncryptionPublicKey: encodePublicKey(SELLER.enc.publicKey) }, disclosure: { level: 'private' } } as Commitment;
  return { terms, signatures: base.signatures };
}

async function sealed(adj: Adjudicator, acceptance: AcceptanceSpec, edit: (c: SealedCommitment) => SealedCommitment = (c) => c): Promise<Commitment> {
  const { terms, signatures } = plain(adj, acceptance);
  const made = await sealTerms(terms, ALL);
  return edit({ ...made.sealed, id: made.id, signatures } as SealedCommitment) as unknown as Commitment;
}

describe('attack.sealed-terms-poison: a seller seals JSON that canonical JSON cannot encode', () => {
  it.each(POISON)('%s: the primary declines the offer, and asking which files it names does not throw', async (_name, acceptance) => {
    const s = new TestSettlement();
    const adj = bench(A, 'bench-a', s);
    const { terms, signatures } = plain(adj, COLUMNS);
    const { sealed: body, id } = await sealRaw(terms, ALL, { acceptance });
    const c = { ...body, id, signatures } as Commitment;
    s.offer(c);
    const r = await adj.runOnce();
    expect.soft(r.declined.map((d) => d.commitmentId)).toEqual([id]);
    expect.soft(r.refused).toEqual([]);
    await expect(adj.filesNamed(c)).resolves.toBeNull();
  });
});

describe('attack.sealed-reference-hash-in-timeout: the store hangs while a primary reads a file the sealed terms name', () => {
  it('the problem the world publishes as a notice does not name the hash, which opens the file to anyone', async () => {
    const s = new TestSettlement();
    s.ciphertext = () => new Promise(() => undefined);
    const adj = bench(A, 'bench-a', s, { storeReadTimeoutMs: 50 });
    const c = await sealed(adj, REFERENCE);
    s.offer(c);
    const r = await adj.runOnce();
    expect([...r.refused, ...r.declined].map((x) => x.commitmentId)).toEqual([c.id]);
    expect(JSON.stringify(r)).not.toContain('cdcd');
  });
});

describe('neutrality.relay-mangles-fallback-envelope: the envelopes are outside the signed terms', () => {
  it.each([
    ['too short to be an envelope', 'AAAA'],
    ['all zero bytes', Buffer.alloc(104).toString('base64url')],
  ])('a fallback and appeal envelope %s: the primary declines rather than accept a deal only it can judge', async (_name, ciphertext) => {
    const s = new TestSettlement();
    const adj = bench(A, 'bench-a', s);
    const others: readonly string[] = [B.address, C.address];
    const mangle = (p: SealedCommitment['privateTerms']['acceptance']) => ({ ...p, envelopes: p.envelopes.map((e) => (others.includes(e.recipient.toLowerCase()) ? { ...e, ciphertext } : e)) });
    const c = await sealed(adj, COLUMNS, (x) => ({ ...x, privateTerms: { deliverable: mangle(x.privateTerms.deliverable), acceptance: mangle(x.privateTerms.acceptance) } }));
    s.offer(c);
    expect((await adj.runOnce()).accepted).toEqual([]);
  });
});
