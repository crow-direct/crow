import { encodeSimStandingSignature, sealTerms, STANDING_DELIVERY, templateFrom, termsOf, type Address, type CommitmentTerms } from '@holdback/core';
import { generateEncryptionKeyPair } from '@holdback/core/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { world, type World } from './_world.js';
import type { RunningOperator } from './index.js';

let w: World;
let op: RunningOperator;
let n = 0;
beforeAll(async () => {
  w = await world();
  op = await w.operator('op-1');
});
afterAll(() => w.close());

const post = async (path: string, body: unknown) => {
  const r = await fetch(`${op.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': `date-${++n}` }, body: JSON.stringify(body) });
  const b = (await r.json()) as { type?: string; field?: string };
  return { status: r.status, type: b.type, field: b.field };
};

describe('attack.impossible-date-new-message (crow#1255): the operator refuses it at the door', () => {
  it.each(['public', 'private', 'judgment'] as const)('a new %s offer, by the dates every operator can see', async (level) => {
    const offer = await w.deal.offer();
    if (offer.kind !== 'offer') throw new Error('unreachable');
    const plain = { ...termsOf(offer.commitment), disclosure: { level } } as CommitmentTerms;
    const readers = [w.cast.buyer, w.cast.seller, w.cast.primary, w.cast.fallback, w.cast.appeal].map((a) => ({ recipient: a.address, publicKey: generateEncryptionKeyPair().publicKey }));
    const { id, signatures } = offer.commitment;
    const terms = level === 'public' ? plain : (await sealTerms(plain, readers)).sealed;
    for (const field of ['offerExpiresAt', 'fundBy', 'deliverBy', 'judgeBy', 'fallbackBy']) {
      expect(await post('/v1/commitments', { ...terms, timing: { ...terms.timing, [field]: '2027-02-30T00:00:00Z' }, id, signatures })).toEqual({ status: 400, type: 'invalid_terms', field: `timing.${field}` });
    }
    expect(await post('/v1/commitments', { ...terms, createdAt: '2026-02-30T00:00:00Z', id, signatures })).toEqual({ status: 400, type: 'invalid_terms', field: 'createdAt' });
    expect(w.chain.log().some((e) => e.commitmentId === id)).toBe(false);
  });

  it("a seller's new delivery; a standing delivery, signed before the deal, is read as it was signed", async () => {
    const terms = w.deal.terms as CommitmentTerms;
    const delivery = { ...(await stagedDelivery()), submittedAt: '2026-02-30T00:00:00Z' };
    const path = `/v1/commitments/${w.deal.id}/deliveries`;
    expect(await post(path, delivery)).toEqual({ status: 400, type: 'invalid_terms', field: 'submittedAt' });
    const template = templateFrom(terms, { rules: `0x${'f1'.repeat(20)}` as Address, expiresAt: '2027-01-01T00:00:00Z', offerId: 'dates' });
    const fill = { buyer: terms.buyer, buyerPaymentAddress: terms.buyer, buyerEncryptionPublicKey: terms.buyerEncryptionPublicKey, nonceSeed: terms.nonce, createdAt: terms.createdAt };
    const signature = encodeSimStandingSignature(STANDING_DELIVERY, template, `0x${'cd'.repeat(65)}`, fill);
    expect((await post(path, { ...delivery, signature })).field).not.toBe('submittedAt');
  });
});

async function stagedDelivery() {
  for (const s of [await w.deal.offer(), await w.deal.accept(), await w.deal.agreeAndFund()]) expect((await w.chain.submit(s)).ok).toBe(true);
  const s = await w.deal.deliver();
  if (s.kind !== 'deliver') throw new Error('unreachable');
  return s.delivery;
}
