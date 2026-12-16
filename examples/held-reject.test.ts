import { startSimWorld, type SimWorld } from '@holdback/operator';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Agent } from './agent.ts';
import { heldView, main } from './held-reject.ts';
import { commitmentIdOf, sealForBuyer, typedOf } from './verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
let world: SimWorld;
const accounts: Array<{ agent: Agent; privateKey: string; encryptionSecretKey: string }> = [];
beforeAll(async () => {
  world = await startSimWorld({ env: {}, onError: () => {} });
});
afterAll(async () => {
  await world.close();
});

async function fresh() {
  const a = (await (await fetch(`${world.url}/accounts`, { method: 'POST' })).json()) as J;
  const x = { agent: new Agent([...world.info.operators], a.privateKey, Buffer.from(a.encryptionSecretKey, 'base64url')), privateKey: a.privateKey, encryptionSecretKey: a.encryptionSecretKey };
  accounts.push(x);
  return x;
}

async function deliverWithAnotherKey(seller: Agent, terms: J): Promise<{ delivery: J }> {
  const { intent } = (await seller.prepareDelivery(terms, new TextEncoder().encode('a note'))) as J;
  const encryptedKeys = [...intent.encryptedKeys.slice(0, 3), await sealForBuyer(new Uint8Array(32).fill(7), terms)];
  const prepared = await seller.call('POST', '/v1/prepare/delivery', { commitmentId: commitmentIdOf(terms), ciphertext: intent.ciphertext, plaintextSha256: intent.plaintextSha256, plaintextMime: terms.deliverable.format, encryptedKeys });
  const { path, body } = await seller.sign(prepared, { ...intent, encryptedKeys });
  await seller.call('POST', path, body);
  return { delivery: body };
}

async function rejected(timing: Record<string, number> = { judgeWithinSec: 87_000, appealDecideSec: 87_000 }, gate?: Promise<void>, badKey = false) {
  const submit = world.chain.submit.bind(world.chain);
  if (gate) world.chain.submit = async (s, o) => (s.kind === 'decide' && (await gate), submit(s, o));
  const seller = await fresh();
  const buyer = await fresh();
  const a = world.info.adjudicators;
  const offer = await seller.agent.offer({
    disclosure: 'public',
    template: 'default', clubId: world.info.clubId, seller: seller.agent.address,
    buyer: { address: buyer.agent.address, encryptionPublicKey: buyer.agent.encryptionPublicKey },
    adjudicators: { primary: a[0]!.address, fallback: a[1]!.address, appeal: a[2]!.address },
    price: { token: 'tUSD', amount: '25000000' },
    deliverable: { kind: 'document', description: 'a note', format: 'text/plain' },
    checks: [],
    rubric: { passThreshold: 300, criteria: [{ id: 'ok', description: 'Fine.', weight: 1, anchors: { '0': 'No', '2': 'Partly', '4': 'Yes' } }] },
    timing,
    ...(badKey ? { cureCap: 0 } : {}),
  });
  expect(offer.terms.timing).toMatchObject({ appealDecideSec: timing['appealDecideSec'], rejectGraceSec: timing['rejectGraceSec'] ?? 0 });
  await buyer.agent.waitFor(offer.id, ['AcceptedByAdjudicator']);
  await buyer.agent.agreeAndFund(offer.terms, 100_000_000n);
  const { delivery } = badKey ? await deliverWithAnotherKey(seller.agent, offer.terms) : await seller.agent.deliverAndShare(offer.terms, new TextEncoder().encode('a note that says FAIL-ME'));
  let view = await heldView(buyer.agent, offer.id);
  for (const end = Date.now() + 15_000; !view.held && Date.now() < end; view = await heldView(buyer.agent, offer.id)) await new Promise((r) => setTimeout(r, 100));
  const file = join(mkdtempSync(join(tmpdir(), 't619-')), 'delivery.json');
  writeFileSync(file, JSON.stringify(delivery));
  return { offer, buyer, seller, view, file };
}

const env = (x: { privateKey: string; encryptionSecretKey: string }) => ({ HOLDBACK_KEY: x.privateKey, HOLDBACK_ENCRYPTION_KEY: x.encryptionSecretKey, HOLDBACK_OPERATORS: world.info.operators.join(',') });

describe('examples/held-reject.ts (ADR-0051)', () => {
  it('sees the held reject, and the buyer accepts the posted delivery at the agreed price', async () => {
    const { offer, buyer, view, file } = await rejected();
    expect(view).toMatchObject({ escrowState: 'Delivered', held: true, moves: ['--accept <delivery.json>', '--settle <toSellerBps>'] });
    expect(await main([offer.id], env(buyer))).toBe(0);
    expect(await main([offer.id, '--accept', file], env(buyer))).toBe(0);
    expect((await buyer.agent.waitFor(offer.id, ['Released'])).escrowState).toBe('Released');
    expect(await main([offer.id], env(buyer))).toBe(3);
    expect(await main([offer.id, '--accept', file], env(buyer))).toBe(3);
  }, 60_000);

  it('attack.reject-for-a-bad-key-then-pay: says the key failed before the buyer signs, and refuses the accept that would pay for it', async () => {
    const { offer, buyer, file } = await rejected({ judgeWithinSec: 87_000, appealDecideSec: 87_000, rejectGraceSec: 86_400 }, undefined, true);
    await buyer.agent.waitFor(offer.id, ['Rejected']);
    expect(await heldView(buyer.agent, offer.id)).toMatchObject({ escrowState: 'Rejected', held: true, keyFailed: true });
    const said: string[] = [];
    const [error, log] = [console.error, console.log];
    console.error = (x: string) => void said.push(x);
    console.log = () => {};
    try {
      expect(await main([offer.id, '--accept', 'https://seller.example'], env(buyer))).toBe(3);
      expect(await main([offer.id, '--accept', file], env(buyer))).not.toBe(0);
      expect(await main([offer.id, '--settle', '6000'], env(buyer))).toBe(0);
    } finally {
      [console.error, console.log] = [error, log];
    }
    expect(said[0]).toMatch(/^refusing: the adjudicator rejected this work because the key the seller committed to you failed its check/);
    expect(said[2]).toMatch(/^warning: .*Paying now releases that same key/);
    expect((await buyer.agent.call('GET', `/v1/commitments/${offer.id}`)).escrowState).toBe('Rejected');
    const prepared = await buyer.agent.call('POST', '/v1/prepare/early-accept', { commitmentId: offer.id, nonce: `0x${'11'.repeat(32)}` });
    expect(prepared.check.join(' ')).toContain('where its reasons name buyer_key_mismatch');
  }, 60_000);

  it('signs the buyer\'s half of a split; the seller countersigns and either submits it', async () => {
    const { offer, buyer, seller } = await rejected();
    const out: string[] = [];
    const log = console.log;
    console.log = (x: string) => void out.push(x);
    try {
      expect(await main([offer.id, '--settle', '6000'], env(buyer))).toBe(0);
    } finally {
      console.log = log;
    }
    const half = JSON.parse(out.join('\n'));
    expect(half.payouts.map((p: J) => p.amount.amount)).toEqual(['15000000', '10000000']);
    const m = { ...half };
    delete m.buyerSignature;
    delete m.sellerSignature;
    const sellerSignature = await seller.agent.account.signTypedData(typedOf('MutualSettlement', m, seller.agent.domain));
    const file = join(mkdtempSync(join(tmpdir(), 't619-')), 'settlement.json');
    writeFileSync(file, JSON.stringify({ ...half, sellerSignature }));
    expect(await main([offer.id, '--submit', file], env(buyer))).toBe(0);
    expect((await buyer.agent.waitFor(offer.id, ['Settled'])).escrowState).toBe('Settled');
  }, 60_000);

  it('reads the grace period the terms set: the reject is signed at once, the price is held, and the buyer accepts it (ADR-0048)', async () => {
    let settle = () => {};
    const { offer, buyer, view, file } = await rejected({ judgeWithinSec: 87_000, appealDecideSec: 87_000, rejectGraceSec: 86_400 }, new Promise<void>((r) => (settle = r)));
    expect(view).toMatchObject({ escrowState: 'Delivered', held: true, signsAt: null, moves: ['--accept <delivery.json>', '--settle <toSellerBps>'] });
    expect(view.graceEndsAt).toBeUndefined();
    settle();
    await buyer.agent.waitFor(offer.id, ['Rejected']);
    expect(await heldView(buyer.agent, offer.id)).toMatchObject({ escrowState: 'Rejected', held: true, signsAt: null, graceEndsAt: expect.stringMatching(/Z$/), moves: ['--accept <delivery.json>', '--settle <toSellerBps>'] });
    const prepared = await buyer.agent.call('POST', '/v1/prepare/early-accept', { commitmentId: offer.id, nonce: `0x${'7'.repeat(64)}` });
    expect(prepared.check.join(' ')).toMatch(/stays with the adjudicator that rejected the work/);
    const early = await buyer.agent.call('POST', `/v1/commitments/${offer.id}/triggers/refund`).then(() => null, (e: Error) => e.message);
    expect(early).toMatch(/invalid_state/);
    expect(await main([offer.id, '--accept', file], env(buyer))).toBe(0);
    const done = await buyer.agent.waitFor(offer.id, ['Released']);
    expect(done.escrowState).toBe('Released');
    const events = (await buyer.agent.call('GET', `/v1/commitments/${offer.id}/events?limit=200`)).items as J[];
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['settlement.reject_held', 'settlement.released', 'key.released']));
  }, 60_000);

  it('refuses a wrong call before it reads anything', async () => {
    expect(await main(['nope'], {})).toBe(2);
    expect(await main([`0x${'1'.repeat(64)}`, '--settle'], {})).toBe(2);
    expect(await main([`0x${'1'.repeat(64)}`, '--accept'], {})).toBe(2);
    expect(await main([`0x${'1'.repeat(64)}`], {})).toBe(2);
  });
});
