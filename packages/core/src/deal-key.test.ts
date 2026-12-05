import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { encodePublicKey } from './crypto/index.js';
import { dealKeyDigest, dealSecretBytes, makeDealSecret, signDealKey, verifyDealKey } from './deal-key.js';
import { holdbackDomain } from './eip712.js';
import type { Address, Hex32 } from './types.js';

const domain = holdbackDomain(11155111, '0x00000000000000000000000000000000000000aa');
const KEY = `0x${'21'.repeat(32)}` as const;
const OTHER = `0x${'22'.repeat(32)}` as const;
const adjudicator = privateKeyToAccount(KEY).address.toLowerCase() as Address;
const id = `0x${'31'.repeat(32)}` as Hex32;
const at = '2026-12-03T20:00:00Z';

describe('DealKey (ADR-0059)', () => {
  it('verifies for its own commitment and adjudicator only', async () => {
    const s = makeDealSecret();
    const k = await signDealKey(KEY, domain, { commitmentId: id, adjudicator, encryptionPublicKey: s.publicKey, issuedAt: at });
    expect(await verifyDealKey(domain, k, { commitmentId: id, adjudicator })).toBe(true);
    expect(await verifyDealKey(domain, k, { commitmentId: `0x${'32'.repeat(32)}`, adjudicator })).toBe(false);
    expect(await verifyDealKey(domain, { ...k, commitmentId: `0x${'32'.repeat(32)}` }, { commitmentId: `0x${'32'.repeat(32)}`, adjudicator })).toBe(false);
    expect(await verifyDealKey(holdbackDomain(1), k, { commitmentId: id, adjudicator })).toBe(false);
    expect(await verifyDealKey(domain, { ...k, encryptionPublicKey: makeDealSecret().publicKey }, { commitmentId: id, adjudicator })).toBe(false);
  });

  it('refuses a key signed by another address, a low-order key, and junk', async () => {
    const forged = await signDealKey(OTHER, domain, { commitmentId: id, adjudicator, encryptionPublicKey: makeDealSecret().publicKey, issuedAt: at });
    expect(await verifyDealKey(domain, forged, { commitmentId: id, adjudicator })).toBe(false);
    const low = await signDealKey(KEY, domain, { commitmentId: id, adjudicator, encryptionPublicKey: encodePublicKey(new Uint8Array(32)), issuedAt: at });
    expect(await verifyDealKey(domain, low, { commitmentId: id, adjudicator })).toBe(false);
    for (const junk of [null, 'x', {}, { type: 'DealKey' }]) expect(await verifyDealKey(domain, junk, { commitmentId: id, adjudicator })).toBe(false);
  });

  it('keeps the secret and its public key together, and digests the public key text', () => {
    const s = makeDealSecret();
    expect(dealSecretBytes(s)).toHaveLength(32);
    expect(() => dealSecretBytes({ ...s, publicKey: makeDealSecret().publicKey })).toThrow();
    expect(dealKeyDigest(s.publicKey)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});
