import { openJudgmentNotes, type Judgment } from '@holdback/core';
import { startSimWorld, type SimWorld } from '@holdback/operator';
import type { Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Agent } from './agent.ts';
import { everyRead, leaks, MARKED, privatePair, scanAsStranger } from './private-kit.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const PRICE = { token: 'tUSD', amount: '5000000' };
const errors: string[] = [];

let world: SimWorld;
let buyerLT: Agent;
let sellerLT: Agent;
let adjudicators: { primary: string; fallback: string; appeal: string };

const start = async (judges: Parameters<typeof startSimWorld>[0] = {}) => startSimWorld({ env: {}, onError: (e) => void errors.push(e.message), ...judges });
const agentsOf = (w: SimWorld) => {
  const lt = (l: string) => {
    const a = w.info.accounts.find((x) => x.label === l)!;
    return new Agent(w.info.operators, a.privateKey, Buffer.from(a.encryptionSecretKey, 'base64url'));
  };
  const [primary, fallback, appeal] = w.info.adjudicators.map((a) => a.address) as [string, string, string];
  return { buyerLT: lt('buyer-1'), sellerLT: lt('seller-1'), adjudicators: { primary, fallback, appeal } };
};

async function held(tag: string, o: { level?: 'private' | 'judgment'; timing?: J } = {}) {
  const clubId = world.info.clubId;
  const m = MARKED(tag);
  const { buyer, seller } = await privatePair(buyerLT, sellerLT, clubId, PRICE);
  const offer = await seller.offerPrivate({
    clubId, buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey }, adjudicators, price: PRICE,
    deliverable: m.deliverable, acceptance: { ...m.acceptance, cureCap: 0 }, level: o.level ?? 'private', ...(o.timing ? { timing: o.timing } : {}),
  });
  const reads = everyRead({ commitmentId: offer.id, buyer: buyer.address, seller: seller.address, adjudicator: adjudicators.primary, clubId });
  return { ...m, id: offer.id, terms: offer.terms, buyer, seller, reads };
}
async function fund(d: Awaited<ReturnType<typeof held>>) {
  await d.buyer.call('POST', '/v1/faucet', { address: d.buyer.address, amount: '20000000' });
  await d.buyer.waitFor(d.id, ['AcceptedByAdjudicator']);
  expect((await d.buyer.agreeAndFund(await d.buyer.openTerms(d.id), 10_000_000n)).escrowState).toBe('Held');
}
const deliver = (d: Awaited<ReturnType<typeof held>>, text = d.work) => d.seller.deliverAndShare(d.terms, new TextEncoder().encode(text));
const deleted = async (id: Hex) => {
  for (const end = Date.now() + 15_000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
    if ((await fetch(`${world.info.operators[0]}/v1/commitments/${id}/deletion`)).status === 200) return;
  }
  throw new Error('no deletion record');
};
const operatorSide = () => [world.operators.map((o) => o.operator), world.chain];

beforeAll(async () => {
  world = await start();
  ({ buyerLT, sellerLT, adjudicators } = agentsOf(world));
}, 60_000);
afterAll(() => world.close());

describe('a private deal is judged (crow#1205, ADR-0024 amendment)', () => {
  it('goes from offer to a judged payment, and no stranger, operator state or log ever holds its text', async () => {
    const d = await held('aa01');
    const scan = async (when: string) => {
      const { read, found } = await scanAsStranger(world.info.operators, d.reads, d.markers);
      expect(found, when).toEqual({});
      expect(read).toBeGreaterThan(50);
      expect(leaks(operatorSide(), d.markers), `${when}: operator state`).toEqual([]);
    };
    await scan('offered');
    await fund(d);
    await scan('held');
    const { delivery } = await deliver(d);
    const ended = await d.buyer.waitFor(d.id, ['Released', 'Refunded'], 20_000);
    expect(ended.escrowState).toBe('Released');
    await scan('judged');
    const offered = (await d.buyer.call('GET', `/v1/commitments/${d.id}/events?limit=200`)).items.find((e: J) => e.type === 'commitment.offered');
    expect(Object.keys(offered.payload).sort()).toEqual(['projection', 'termsHash']);
    await deleted(d.id);
    await scan('after settlement');
    expect((await scanAsStranger(world.info.operators, [`/v1/ciphertext/${delivery.ciphertext.sha256}`], d.markers)).found).toEqual({});
    expect(leaks(world, d.markers), 'every object of the world, the adjudicators included').toEqual([]);
    expect(leaks(errors, d.markers)).toEqual([]);
    expect(await d.buyer.openDelivery(d.id)).toBe(d.work);
  }, 60_000);

  it('judges the real terms: a delivery that fails a sealed check is refunded, and the record names the check by its place in the terms', async () => {
    const d = await held('aa02');
    await fund(d);
    await deliver(d, 'customer_id,other\n1,2\n');
    expect((await d.buyer.waitFor(d.id, ['Released', 'Refunded'], 20_000)).escrowState).toBe('Refunded');
    const record = (await d.buyer.readPrivate(`/v1/commitments/${d.id}/judgment`, d.id)) as Judgment;
    expect(record.deterministic.map((c) => [c.checkId, c.required, c.passed])).toEqual([['check-1', true, false], ['check-2', false, false]]);
    expect(record.aggregate.reasons).toEqual(['required deterministic check failed: check-1']);
    expect(leaks(record, d.markers)).toEqual([]);
    for (const who of [d.buyer, d.seller]) {
      const notes = await openJudgmentNotes(record, who.address as Hex, who.encryptionSecretKey);
      expect(notes!.deterministic[0]!.detail).toContain('columns are');
    }
    const stranger = await scanAsStranger(world.info.operators, [`/v1/commitments/${d.id}/judgment`, `/v1/commitments/${d.id}/judgments`], ['columns are']);
    expect(stranger.found).toEqual({});
  }, 60_000);

  it('the buyer and the seller each read the full contract with their own key; a third key is refused', async () => {
    const d = await held('aa03');
    for (const who of [d.buyer, d.seller]) expect(await who.openTerms(d.id)).toEqual(d.terms);
    const third = buyerLT;
    for (const api of world.info.operators) {
      for (const path of ['terms', 'events', 'judgment']) await expect(third.readPrivate(`/v1/commitments/${d.id}/${path}`, d.id, api)).rejects.toThrow(/unauthorized/);
    }
  });

  it('neutrality.private-deal-primary-offline: the fallback opens the same terms and judges', async () => {
    world.silence('primary', false);
    const d = await held('aa04');
    await fund(d);
    world.silence('primary', true);
    await deliver(d);
    const { deadlines } = await d.buyer.waitFor(d.id, ['Delivered']);
    world.advance(Math.ceil((Date.parse(deadlines['judgeBy']!) - Date.parse(world.chain.now())) / 1000) + 2);
    expect((await d.buyer.waitFor(d.id, ['Released', 'Refunded', 'Defaulted'], 20_000)).escrowState).toBe('Released');
    world.silence('primary', false);
    const record = (await d.seller.readPrivate(`/v1/commitments/${d.id}/judgment`, d.id)) as Judgment;
    expect([record.role, record.adjudicator]).toEqual(['fallback', adjudicators.fallback.toLowerCase()]);
    expect((await scanAsStranger(world.info.operators, d.reads, d.markers)).found).toEqual({});
  }, 60_000);

  it('an offer nobody takes: strangers read nothing while it is open, and the sealed terms go when it expires', async () => {
    const d = await held('aa05', { timing: { offerExpiresInSec: 60, fundWithinSec: 120, deliverWithinSec: 600 } });
    expect((await scanAsStranger(world.info.operators, d.reads, d.markers)).found).toEqual({});
    await d.buyer.waitFor(d.id, ['AcceptedByAdjudicator']);
    world.advance(700);
    expect((await d.seller.call('POST', `/v1/commitments/${d.id}/triggers/expire-offer`, {})).escrowState).toBe('Expired');
    await deleted(d.id);
    const own = (await d.seller.readPrivate(`/v1/commitments/${d.id}/terms`, d.id)) as J;
    expect(own.privateTerms).toBeUndefined();
    expect(own.prunedTerms).toEqual({ deliverableHash: expect.any(String), acceptanceHash: expect.any(String) });
    expect((await scanAsStranger(world.info.operators, d.reads, d.markers)).found).toEqual({});
    const projection = JSON.parse((await (await fetch(`${world.info.operators[0]}/v1/commitments/${d.id}/terms`)).text()));
    expect(Object.keys(projection).sort()).toEqual(['adjudication', 'buyer', 'commitmentId', 'disclosure', 'hashes', 'price', 'seller', 'settlement', 'timing']);
  }, 60_000);
});

describe('a private deal that escalates', () => {
  it('the appeal adjudicator opens the same terms and decides the escalation', async () => {
    const was = world;
    const everyTimeout = new Proxy({}, { get: () => 'timeout' }) as Record<string, 'timeout'>;
    const other = await start({ judges: { primary: everyTimeout } });
    const before = { buyerLT, sellerLT, adjudicators };
    world = other;
    ({ buyerLT, sellerLT, adjudicators } = agentsOf(other));
    try {
      const d = await held('aa06');
      await fund(d);
      await deliver(d);
      const s = await d.buyer.waitFor(d.id, ['Released', 'Refunded', 'Escalated'], 20_000);
      if (s.escrowState === 'Escalated') other.advance(120);
      expect((await d.buyer.waitFor(d.id, ['Released', 'Refunded'], 20_000)).escrowState).toBe('Released');
      const { items } = (await d.buyer.readPrivate(`/v1/commitments/${d.id}/judgments`, d.id)) as { items: Judgment[] };
      expect(items.map((j) => j.role).sort()).toEqual(['appeal', 'primary']);
      expect(leaks(items, d.markers)).toEqual([]);
    } finally {
      world = was;
      ({ buyerLT, sellerLT, adjudicators } = before);
      await other.close();
    }
  }, 60_000);
});
