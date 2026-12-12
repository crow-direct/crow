import { holdbackDomain, type AnyCommitment, type Hex32, type TokenAmount } from '@holdback/core';
import { describe, expect, it } from 'vitest';
import { prepare, PrepareError, type PrepareContext, type Prepared } from './prepare.js';

const id = `0x${'ab'.repeat(32)}` as Hex32;
const buyer = '0x00000000000000000000000000000000000000b1';
const seller = '0x00000000000000000000000000000000000000c1';
const third = '0x00000000000000000000000000000000000000d1';
const token = '0x00000000000000000000000000000000000000e1';
const amt = (amount: string) => ({ token, amount }) as TokenAmount;
const commitment = { id, buyer, seller, buyerPaymentAddress: buyer, sellerPayoutAddress: seller, price: amt('2000000') } as unknown as AnyCommitment;

const ctx = (phaseOne: boolean): PrepareContext => ({
  ...(phaseOne ? { phaseOne: true } : {}),
  domain: holdbackDomain(31337, '0x00000000000000000000000000000000000000f1'),
  now: () => '2026-11-12T00:00:00Z',
  club: () => undefined,
  registration: async () => null,
  commitment: async (c) => (c === id ? commitment : undefined),
  delivery: async () => undefined,
  attempt: async () => 0,
  state: async () => null,
});

const input = (to: string) => ({ commitmentId: id, nonce: `0x${'01'.repeat(32)}`, releaseKey: false, payouts: [{ to: seller, amount: amt('1000000') }, { to, amount: amt('1000000') }] });

describe('prepare settlement on the phase-one contracts (SC-3)', () => {
  it('refuses a payout to a third address, naming the field and the reason', async () => {
    const r = await prepare('settlement', ctx(true), input(third)).catch((e: unknown) => e);
    expect(r).toBeInstanceOf(PrepareError);
    expect((r as PrepareError).problem).toMatchObject({ field: 'payouts.1.to', detail: expect.stringMatching(/neither the buyer's payment address nor the seller's payout address.*\(ADR-0031 §4, ADR-0033\)/) });
  });

  it('does not refuse a split between the parties', async () => {
    const r = await prepare('settlement', ctx(true), input(buyer)).catch((e: unknown) => e);
    expect(String((r as Error).message ?? '')).not.toMatch(/neither the buyer's payment address nor the seller's payout address/);
  });

  it('does not refuse a third-party payout on the full protocol (SimChain keeps D23)', async () => {
    const r = await prepare('settlement', ctx(false), input(third)).catch((e: unknown) => e);
    expect(String((r as Error).message ?? '')).not.toMatch(/neither the buyer's payment address nor the seller's payout address/);
  });
});

describe('prepare an early accept of work returned for cure (ADR-0062, crow#982)', () => {
  const deliveryHash = `0x${'06'.repeat(32)}`;
  const deliverBy = '2026-11-12T01:00:00Z';
  const deal = { ...commitment, adjudication: { fee: amt('100000') }, timing: { deliverBy } } as unknown as AnyCommitment;
  const held = (posted: boolean, now = '2026-11-12T00:00:00Z') => ({ ...ctx(true), now: () => now, commitment: async () => deal, state: async () => ({ commitmentId: id, escrowState: 'Held', ...(posted ? { deliveryHash } : {}) }), delivery: async () => ({ deliveryHash, attempt: 1 }) }) as unknown as PrepareContext;
  const ask = (posted: boolean, now?: string) => prepare('early-accept', held(posted, now), { commitmentId: id, nonce: `0x${'01'.repeat(32)}` });

  it('takes it in Held once a delivery was returned, naming that delivery, and refuses it before any delivery', async () => {
    expect((await ask(true)).submit.body).toMatchObject({ deliveryHash });
    await expect(ask(false)).rejects.toThrow(/early-accept needs Delivered/);
  });

  it('prepares none from deliverBy, says why, and points to a settlement both sign (D142)', async () => {
    expect((await ask(true, '2026-11-12T00:59:59Z')).check.join('\n')).toContain(`must land before ${deliverBy}, when anyone may reclaim the hold`);
    await expect(ask(true, deliverBy)).rejects.toThrow(/anyone may reclaim the hold now.*sign a settlement that names the delivery/s);
  });

  it('warns the seller that a settlement with the key in Held races the reclaim, and only there (hold.md 7.6)', async () => {
    const settle = async (escrowState: string, releaseKey: boolean) => {
      const c = { ...held(true), state: async () => ({ commitmentId: id, escrowState, deliveryHash, deadlines: {} }) } as unknown as PrepareContext;
      return (await prepare('settlement', c, { commitmentId: id, nonce: `0x${'01'.repeat(32)}`, toSellerBps: 5000, releaseKey })).check.join('\n');
    };
    expect(await settle('Held', true)).toMatch(/as seller, know the risk .* the buyer has both the key and the whole refund/);
    for (const [state, key] of [['Held', false], ['Delivered', true]] as const) expect(await settle(state, key)).not.toMatch(/as seller, know the risk/);
  });
});

describe('prepare in the grace period after a reject (ADR-0048, crow#982)', () => {
  const deal = { ...commitment, adjudication: { fee: amt('100000') }, timing: { rejectGraceSec: 600 } } as unknown as AnyCommitment;
  const ask = async (kind: 'early-accept' | 'settlement', escrowState: string, deadlines: Record<string, string>) => {
    const c = { ...ctx(true), commitment: async () => deal, delivery: async () => ({ deliveryHash: `0x${'06'.repeat(32)}`, attempt: 1 }), state: async () => ({ commitmentId: id, escrowState, deadlines }) } as unknown as PrepareContext;
    return (await prepare(kind, c, { commitmentId: id, nonce: `0x${'01'.repeat(32)}`, ...(kind === 'settlement' ? { toSellerBps: 5000 } : {}) })) as Prepared;
  };

  it.each(['early-accept', 'settlement'] as const)('%s: says the fee stays paid and when the period ends, never that the fee comes back', async (kind) => {
    const held = await ask(kind, 'Rejected', { rejectGraceEndsAt: '2026-11-12T00:10:00Z' });
    const before = await ask(kind, 'Delivered', {});
    expect([held.submit.body['afterReject'], before.submit.body['afterReject']]).toEqual([true, false]);
    const text = held.check.join('\n');
    expect(text).toMatch(/stays with the adjudicator that rejected the work/);
    expect(text).toContain('2026-11-12T00:10:00Z');
    expect(text).not.toMatch(/returns to/);
    expect(before.check.join('\n')).toMatch(/returns to .* unless an adjudicator rejects the work first/);
  });

  it.each(['early-accept', 'settlement'] as const)('%s: an operator behind the chain that does not know the end prepares nothing', async (kind) => {
    await expect(ask(kind, 'Rejected', {})).rejects.toThrow(/prepare it at another operator/);
  });
});

describe('prepare with the money addresses apart or equal (ADR-0033)', () => {
  const pay = '0x00000000000000000000000000000000000000a7';
  const out = '0x00000000000000000000000000000000000000a8';
  const timing = { offerExpiresAt: '2026-11-12T01:00:00Z', fundBy: '2026-11-12T02:00:00Z' };
  const apart = { ...commitment, buyerPaymentAddress: pay, sellerPayoutAddress: out, adjudication: { fee: amt('100000') }, settlement: { release: 'on_decision_and_key' }, timing, createdAt: '2026-11-12T00:00:00Z' } as unknown as AnyCommitment;
  const with_ = (c: AnyCommitment): PrepareContext => ({ ...ctx(true), commitment: async (x) => (x === id ? c : undefined) });
  const nonces = { agreeNonce: `0x${'02'.repeat(32)}`, fundingNonce: `0x${'03'.repeat(32)}` };

  it('agree-and-fund: the signing address signs the agreement, the payment address the funding', async () => {
    const p = await prepare('agree-and-fund', with_(apart), { commitmentId: id, ...nonces });
    expect(p.sign.map((s) => [s.slot, s.signer])).toEqual([['signature', buyer], ['fund.signature', pay]]);
    expect((p.submit.body as { fund: { from: string } }).fund.from).toBe(pay);
  });

  it('settlement: one payout of the whole price when the payment and payout addresses are one address', async () => {
    const one = { ...apart, buyerPaymentAddress: pay, sellerPayoutAddress: pay } as unknown as AnyCommitment;
    const p = await prepare('settlement', with_(one), { commitmentId: id, nonce: `0x${'01'.repeat(32)}`, toSellerBps: 5000, releaseKey: false });
    expect((p.submit.body as { payouts: Array<{ to: string; amount: TokenAmount }> }).payouts).toEqual([{ to: pay, amount: amt('2000000') }]);
  });
});

