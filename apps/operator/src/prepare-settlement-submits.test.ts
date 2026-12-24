import type { Hex32 } from '@holdback/core';
import { hashTypedData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Prepared } from './prepare.js';
import { startSimWorld, type SimWorld } from './sim-world.js';

const FEE = 1_000_000n;
const nonce = () => `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')}`;

function ints(types: Record<string, Array<{ name: string; type: string }>>, type: string, v: unknown): unknown {
  if (type.endsWith('[]')) return (v as unknown[]).map((x) => ints(types, type.slice(0, -2), x));
  if (types[type]) return Object.fromEntries(types[type]!.map((f) => [f.name, ints(types, f.type, (v as Record<string, unknown>)[f.name])]));
  return /^u?int\d*$/.test(type) ? BigInt(v as string) : v;
}

describe.each(['phase_one', 'full'] as const)('a prepared settlement is one the same operator takes (%s)', (profile) => {
  let world: SimWorld;
  beforeAll(async () => {
    world = await startSimWorld({ accounts: ['buyer-1', 'seller-1'], env: {}, onError: () => {}, profile });
  });
  afterAll(() => world.close());

  const acct = (label: string) => world.info.accounts.find((a) => a.label === label)!;
  async function call<T = any>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; body: T }> { // eslint-disable-line @typescript-eslint/no-explicit-any
    const res = await fetch(`${world.info.operators[0]}${path}`, { method, headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: (await res.json()) as T };
  }
  async function sign(p: Prepared, label: string): Promise<string[]> {
    const account = privateKeyToAccount(acct(label).privateKey);
    const signed: string[] = [];
    for (const s of p.sign.filter((x) => x.signer.toLowerCase() === account.address.toLowerCase())) {
      const typed = { ...s.typedData, message: ints(s.typedData.types, s.typedData.primaryType, s.typedData.message) } as Parameters<typeof hashTypedData>[0];
      expect(hashTypedData(typed)).toBe(s.digest);
      const path = s.slot.split('.');
      const parent = path.slice(0, -1).reduce<Record<string, unknown>>((o, k) => o[k] as Record<string, unknown>, p.submit.body);
      parent[path.at(-1)!] = await account.signTypedData(typed as Parameters<typeof account.signTypedData>[0]);
      signed.push(s.slot);
    }
    return signed;
  }
  const submit = (p: Prepared) => call('POST', p.submit.path, p.submit.body);
  const stateOf = async (id: Hex32): Promise<string> => (await call('GET', `/v1/commitments/${id}`)).body.escrowState;
  const balance = async (label: string): Promise<bigint> => BigInt((await call('GET', `/v1/balances/${acct(label).address}`)).body.amount);
  async function waitFor(id: Hex32, state: string): Promise<void> {
    for (let i = 0; i < 200; i++) {
      if ((await stateOf(id)) === state) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`${id} never reached ${state}`);
  }

  async function heldDeal(price: string): Promise<Hex32> {
    const [primary, fallback, appeal] = world.info.adjudicators;
    const offer = await call<Prepared>('POST', '/v1/prepare/offer', {
      nonce: nonce(),
      disclosure: 'public',
      template: 'checks-only',
      clubId: world.info.clubId,
      seller: acct('seller-1').address,
      buyer: { address: acct('buyer-1').address, encryptionPublicKey: acct('buyer-1').encryptionPublicKey },
      adjudicators: { primary: primary!.address, fallback: fallback!.address, appeal: appeal!.address },
      price: { token: 'tUSD', amount: price },
      deliverable: { kind: 'dataset', description: 'Two customers.', format: 'text/csv' },
      checks: [{ id: 'rows', type: 'row_count_range', required: true, min: 2, max: 10 }],
    });
    expect(offer.status).toBe(200);
    expect((offer.body.submit.body as { price: unknown; adjudication: { fee: unknown } })).toMatchObject({ price: { token: 'tUSD', amount: price }, adjudication: { fee: { token: 'tUSD', amount: FEE.toString() } } });
    await sign(offer.body, 'seller-1');
    expect((await submit(offer.body)).body.escrowState).toBe('Offered');
    await waitFor(offer.body.commitmentId, 'AcceptedByAdjudicator');
    const af = (await call<Prepared>('POST', '/v1/prepare/agree-and-fund', { commitmentId: offer.body.commitmentId, agreeNonce: nonce(), fundingNonce: nonce() })).body;
    await sign(af, 'buyer-1');
    expect((await submit(af)).body.escrowState).toBe('Held');
    return offer.body.commitmentId;
  }

  async function settle(id: Hex32, input: Record<string, unknown>) {
    const prepared = await call<Prepared & { type?: string; field?: string }>('POST', '/v1/prepare/settlement', { commitmentId: id, nonce: nonce(), ...input });
    if (prepared.status !== 200) return { prepared: prepared.status, problem: prepared.body.type, field: prepared.body.field, signed: [] as string[], submitted: null, state: await stateOf(id) };
    const payouts = (prepared.body.submit.body as { payouts: unknown[] }).payouts;
    const signed = [...(await sign(prepared.body, 'buyer-1')), ...(await sign(prepared.body, 'seller-1'))];
    const submitted = await submit(prepared.body);
    return { prepared: prepared.status, payouts, signed, submitted: submitted.status, state: await stateOf(id) };
  }

  it('a deal priced above 0, split 30% to the seller: preparation answers 200 and the signed body settles', async () => {
    const before = { buyer: await balance('buyer-1'), seller: await balance('seller-1') };
    const id = await heldDeal('10000000');
    expect(await settle(id, { toSellerBps: 3000 })).toEqual({
      prepared: 200,
      payouts: [
        { to: acct('seller-1').address, amount: { token: 'tUSD', amount: '3000000' } },
        { to: acct('buyer-1').address, amount: { token: 'tUSD', amount: '7000000' } },
      ],
      signed: ['buyerSignature', 'sellerSignature'],
      submitted: 200,
      state: 'Settled',
    });
    expect(await balance('seller-1')).toBe(before.seller + 3_000_000n);
    expect(await balance('buyer-1')).toBe(before.buyer - 3_000_000n);
  });

  it.each([
    ['toSellerBps 3000', { toSellerBps: 3000 }],
    ['toSellerBps 0', { toSellerBps: 0 }],
    ['toSellerBps 10000', { toSellerBps: 10_000 }],
    ['an empty payouts list', { payouts: [] }],
  ])('a deal priced at 0 with a fee above 0, %s: preparation refuses before anyone signs, and the deal stays Held', async (_name, input) => {
    const before = await balance('buyer-1');
    const id = await heldDeal('0');
    expect(await balance('buyer-1')).toBe(before - FEE);
    expect(await settle(id, input)).toEqual({ prepared: 400, problem: 'invalid_terms', field: 'payouts', signed: [], submitted: null, state: 'Held' });
  });
});
