import nacl from 'tweetnacl';
import { generatePrivateKey } from 'viem/accounts';
import { afterEach, describe, expect, it } from 'vitest';
import { Agent } from '../../../examples/agent.ts';
import { serveTwoOrigins } from '../../../examples/two-origins.ts';
import { holdbackDomain, verifyMessage, type DeletionRecord, type Hex32, type Judgment } from '@holdback/core';
import { SIM_CHAIN_ID } from '@holdback/settlement/sim';
import { liveRegistry2, markerFake } from '@holdback/adjudicator';
import { MemoryStorage, PublicWorld, type PublicWorldOptions } from './index.js';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const ZERO_POINT = 'A'.repeat(43);
const ORDER_8_POINT = Buffer.from('e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800', 'hex').toString('base64url');

const closers: Array<() => Promise<void>> = [];
afterEach(async () => void (await Promise.all(closers.splice(0).map((c) => c()))));

async function open(storage: MemoryStorage, options: Partial<PublicWorldOptions> = {}) {
  const errors: string[] = [];
  const world = await PublicWorld.open({ storage, env: {}, minWindowSec: 2, telemetryLog: () => undefined, onError: (e) => void errors.push(e.message), ...options });
  const { urls, close } = await serveTwoOrigins(world, { tickMs: 100, keepContentLength: true });
  closers.push(close);
  return { world, urls, errors, close };
}

const agent = (urls: string[], key = generatePrivateKey()) => new Agent(urls, key, nacl.randomBytes(32));

async function failingDeal(urls: string[], sellerEncryptionPublicKey: string | undefined, o: { sameKey?: boolean } = {}) {
  const index = ((await (await fetch(`${urls[0]}/`)).json()) as J).demo;
  const key = generatePrivateKey();
  const buyer = agent(urls, key);
  const seller = o.sameKey ? agent(urls, key) : agent(urls);
  for (const a of o.sameKey ? [buyer] : [buyer, seller]) await a.call('POST', '/v1/faucet', { address: a.address });
  const [primary, fallback, appeal] = index.adjudicators.map((a: J) => a.address);
  const offer = await seller.offer({
    disclosure: 'public',
    template: 'checks-only',
    clubId: index.clubId,
    seller: seller.address,
    buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
    adjudicators: { primary, fallback, appeal },
    price: { token: 'tUSD', amount: '30000000' },
    deliverable: { kind: 'dataset', description: 'the customer list', format: 'text/csv', ...(sellerEncryptionPublicKey !== undefined ? { sellerEncryptionPublicKey } : {}) },
    checks: [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] }],
    cureCap: 0,
    timing: { judgeWithinSec: 2, fallbackWithinSec: 2, appealWindowSec: 0, appealDecideSec: 2 },
  });
  await buyer.waitFor(offer.id, ['AcceptedByAdjudicator']);
  await buyer.agreeAndFund(offer.terms, 40_000_000n);
  await seller.deliver(offer.terms, new TextEncoder().encode('wrong_header,x\n1,2\n'));
  let state: J;
  try {
    state = (await buyer.waitFor(offer.id, ['Released', 'Refunded'], 30_000)) as J;
  } catch {
    state = (await buyer.call('GET', `/v1/commitments/${offer.id}`)) as J;
  }
  return { id: offer.id as Hex32, state, buyer, seller };
}

async function deletionOf(urls: string[], id: Hex32): Promise<DeletionRecord | null> {
  for (const end = Date.now() + 10_000; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    const r = await fetch(`${urls[0]}/v1/commitments/${id}/deletion`);
    if (r.status === 200) return (await r.json()) as DeletionRecord;
  }
  return null;
}

describe('attack.seller-low-order-notes-key: a seller names a low-order x25519 point as sellerEncryptionPublicKey to stop every adjudicator from building a record', () => {
  it.each([
    ['the all-zero point', ZERO_POINT],
    ['an order-8 point', ORDER_8_POINT],
    ['a non-canonical key (high bit set)', Buffer.alloc(32, 0xff).toString('base64url')],
  ])('%s: work that fails a required check is judged and refunded by a signed judgment, never by the default outcome that pays the seller compensation', async (_name, sellerKey) => {
    const storage = new MemoryStorage();
    const { urls, errors, world } = await open(storage);
    const r = await failingDeal(urls, sellerKey);
    const judgment = await fetch(`${urls[0]}/v1/commitments/${r.id}/judgment`);
    const view = (await r.buyer.call('GET', `/v1/commitments/${r.id}`)) as J;
    const facts = { escrowState: r.state.escrowState, judgmentStatus: judgment.status, via: view.via ?? null, errors: errors.filter((e) => /judgment record|could not build/i.test(e)).slice(0, 1) };
    console.info('attack.seller-low-order-notes-key', JSON.stringify(facts));
    expect(judgment.status).toBe(200);
    expect(r.state.escrowState).toBe('Refunded');
    expect(world.broken).toBe(false);
  }, 90_000);
});

describe('attack.seller-low-order-notes-key-paid: under the full protocol the seller drives the stalled deal to the default outcome and is paid from the adjudicators\' bonds', () => {
  it.each([
    ['a low-order seller key', 'zero-key'],
    ['a self-deal (seller = buyer) with a valid seller key', 'self-deal'],
  ])('%s: work that fails a required check earns the seller nothing, and a signed record exists', async (_name, mode) => {
    const storage = new MemoryStorage();
    const { urls, world } = await open(storage, { simProfile: 'full' });
    const index = ((await (await fetch(`${urls[0]}/`)).json()) as J).demo;
    const key = generatePrivateKey();
    const buyer = agent(urls, key);
    const seller = mode === 'self-deal' ? agent(urls, key) : agent(urls);
    for (const x of mode === 'self-deal' ? [buyer] : [buyer, seller]) await x.call('POST', '/v1/faucet', { address: x.address });
    const [primary, fallback, appeal] = index.adjudicators.map((x: J) => x.address);
    const offer = await seller.offer({
      disclosure: 'public',
      template: 'checks-only', clubId: index.clubId, seller: seller.address,
      buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
      adjudicators: { primary, fallback, appeal }, price: { token: 'tUSD', amount: '30000000' },
      deliverable: { kind: 'dataset', description: 'the customer list', format: 'text/csv', sellerEncryptionPublicKey: mode === 'self-deal' ? seller.encryptionPublicKey : ZERO_POINT },
      checks: [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] }],
      timing: { offerExpiresInSec: 15, fundWithinSec: 18, deliverWithinSec: 25, judgeWithinSec: 2, fallbackWithinSec: 2, appealWindowSec: 0, appealDecideSec: 2 },
    });
    await buyer.waitFor(offer.id, ['AcceptedByAdjudicator']);
    const balance = async () => BigInt(((await seller.call('GET', `/v1/balances/${seller.address}`)) as J).balances?.find?.((b: J) => b.token === 'tUSD' || b.symbol === 'tUSD')?.amount ?? ((await seller.call('GET', `/v1/balances/${seller.address}`)) as J).amount ?? 0);
    const before = await balance();
    await buyer.agreeAndFund(offer.terms, 40_000_000n);
    await seller.deliver(offer.terms, new TextEncoder().encode('wrong_header,x\n1,2\n'));
    const log: string[] = [];
    let last = '';
    const trigger = async (kind: string) => {
      for (let i = 0; i < 16; i++) {
        await new Promise((r) => setTimeout(r, 2_500));
        const r = await fetch(`${urls[i % 2]}/v1/commitments/${offer.id}/triggers/${kind}`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() }, body: '{}' });
        last = `${kind} ${r.status} ${(await r.text()).slice(0, 200)}`;
        log.push(last);
        if (r.status === 200) return;
      }
    };
    await trigger('fallback');
    await trigger('default');
    await trigger('apply-default');
    const view = (await seller.call('GET', `/v1/commitments/${offer.id}`)) as J;
    const after = await balance();
    const judgment = await fetch(`${urls[0]}/v1/commitments/${offer.id}/judgment`);
    const events = ((await seller.call('GET', `/v1/commitments/${offer.id}/events`)) as J).items?.map((e: J) => e.type) ?? [];
    console.info('attack.seller-low-order-notes-key-paid', mode, JSON.stringify({ state: view.escrowState, judgment: judgment.status, sellerGain: (after - before).toString(), events, log }));
    const deletion = await deletionOf(urls, offer.id);
    const left = [...(await storage.list({ prefix: 'jd:' })).keys()].filter((k) => k.includes(offer.id));
    console.info('after the default outcome', mode, JSON.stringify({ deletion: deletion ? deletion.items.map((i) => i.kind) : null, jdLeft: left }));
    expect(world.broken).toBe(false);
    expect(left).toEqual([]);
    expect(judgment.status).toBe(200);
    expect(after - before <= 0n).toBe(true);
  }, 150_000);
});

describe('attack.seller-is-buyer-notes: the seller and the buyer are one address and the seller names a key, so the notes would have two envelopes for one recipient', () => {
  it('the deal is either refused at the offer or judged by a signed record; it never stalls into the default outcome', async () => {
    const storage = new MemoryStorage();
    const { urls } = await open(storage);
    const self = agent(urls);
    let outcome: string;
    try {
      const r = await failingDeal(urls, self.encryptionPublicKey, { sameKey: true });
      const judgment = await fetch(`${urls[0]}/v1/commitments/${r.id}/judgment`);
      outcome = judgment.status === 200 ? 'judged' : `no-record:${r.state.escrowState}`;
      console.info('seller-is-buyer state', r.state.escrowState, r.buyer.address === r.seller.address);
    } catch (e) {
      outcome = /did not reach/.test((e as Error).message) ? `stalled:${(e as Error).message}` : /invalid_terms|invalid_signature|forbidden|refus/i.test((e as Error).message) ? 'refused' : `error:${(e as Error).message}`;
      process.stderr.write(`seller-is-buyer refused: ${(e as Error).message.slice(0, 300)}\n`);
    }
    console.info('attack.seller-is-buyer-notes', outcome);
    expect(['refused', 'judged']).toContain(outcome);
  }, 90_000);
});

describe('attack.deletion-replay: a deletion record lifted onto another deal or edited does not verify', () => {
  it('a record moved to another commitment, a changed item list or another finalState fails verification against the operator', async () => {
    const storage = new MemoryStorage();
    const { urls } = await open(storage);
    const a = await failingDeal(urls, undefined);
    const rec = await deletionOf(urls, a.id);
    expect(rec).not.toBeNull();
    const d = holdbackDomain(SIM_CHAIN_ID);
    expect(await verifyMessage(d, rec!, rec!.operator)).toBe(true);
    const other = `0x${'ab'.repeat(32)}` as Hex32;
    expect(await verifyMessage(d, { ...rec!, commitmentId: other }, rec!.operator)).toBe(false);
    expect(await verifyMessage(d, { ...rec!, items: [] }, rec!.operator)).toBe(false);
    expect(await verifyMessage(d, { ...rec!, finalState: 'Released' }, rec!.operator)).toBe(false);
    expect(await verifyMessage(holdbackDomain(1), rec!, rec!.operator)).toBe(false);
    expect((await fetch(`${urls[0]}/v1/commitments/${other}/deletion`)).status).toBe(404);
  }, 90_000);
});

describe('attack.early-deletion: no call a party or stranger can make deletes before the final state', () => {
  const probe = async (urls: string[], storage: MemoryStorage, id: Hex32) => {
    const named = async (prefix: string) => [...(await storage.list({ prefix })).keys()].filter((k) => k.toLowerCase().includes(id.toLowerCase())).sort();
    const keys = await named('dk:');
    for (let i = 0; i < 5; i++) {
      for (const u of urls) expect((await fetch(`${u}/v1/commitments/${id}/deletion`)).status).toBe(404);
      for (const u of urls) await fetch(`${u}/v1/commitments/${id}/deletion`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': `k${i}` }, body: '{}' });
      for (const u of urls) await fetch(`${u}/v1/commitments/${id}/deletion`, { method: 'DELETE' });
    }
    expect(keys.length).toBeGreaterThan(0);
    expect(await named('dk:')).toEqual(keys);
    return named;
  };

  it('an escalated deal the appeal adjudicator has not decided has no deletion record, keeps its kept copies and deal keys, and a GET on its deletion route deletes nothing', async () => {
    const storage = new MemoryStorage();
    const split = markerFake(Object.fromEntries(liveRegistry2().active.filter((e) => e.family !== 'claude').flatMap((e) => [[e.id, 'timeout' as const], [`${e.id}:2`, 'timeout' as const]])));
    const { urls } = await open(storage, { simProfile: 'full', judgeProvider: split, liveCallsPerDay: 6 });
    const index = ((await (await fetch(`${urls[0]}/`)).json()) as J).demo;
    const [buyer, seller] = [agent(urls), agent(urls)];
    for (const x of [buyer, seller]) await x.call('POST', '/v1/faucet', { address: x.address });
    const [primary, fallback, appeal] = index.adjudicators.map((x: J) => x.address);
    const offer = await seller.offer({
      disclosure: 'public',
      template: 'default', clubId: index.clubId, seller: seller.address,
      buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
      adjudicators: { primary, fallback, appeal }, price: { token: 'tUSD', amount: '30000000' },
      deliverable: { kind: 'other', description: 'Unified diff fixing the off-by-one in page()', format: 'text/plain' },
      checks: [{ id: 'hidden', type: 'hidden_characters_max', required: true, max: { tag: 0, bidi: 0, total: 0 } }],
      rubric: { passThreshold: 300, criteria: [{ id: 'fixes', description: 'The diff makes page() return exactly `size` items per full page.', weight: 1, anchors: { '0': 'No', '2': 'Partly', '4': 'Yes' } }] },
      cureCap: 0,
      timing: { judgeWithinSec: 2, fallbackWithinSec: 2, appealWindowSec: 0, appealDecideSec: 3_600 },
    });
    await buyer.waitFor(offer.id, ['AcceptedByAdjudicator']);
    await buyer.agreeAndFund(offer.terms, 40_000_000n);
    await seller.deliver(offer.terms, new TextEncoder().encode('--- a/page.js\n+++ b/page.js\n@@ -1 +1 @@\n-items.slice(n * size, n * size + size - 1)\n+items.slice(n * size, n * size + size)\n'));
    expect((await buyer.waitFor(offer.id, ['Escalated', 'Released', 'Refunded'], 40_000)).escrowState).toBe('Escalated');
    const named = await probe(urls, storage, offer.id);
    expect((await named('jd:')).length).toBeGreaterThan(0);
    const published = (await buyer.call('GET', `/v1/commitments/${offer.id}/judgment`)) as Judgment;
    expect(published.aggregate.decision).toBe('escalate');
    expect(published.redacted).toBeUndefined();
    expect(((await buyer.call('GET', `/v1/commitments/${offer.id}`)) as J).escrowState).toBe('Escalated');
  }, 90_000);

  it('a funded deal before delivery has no deletion record and keeps its deal keys; the record comes only once the decision makes it final (crow-spec ADR-0072, D133)', async () => {
    const storage = new MemoryStorage();
    const { urls } = await open(storage, { simProfile: 'full' });
    const index = ((await (await fetch(`${urls[0]}/`)).json()) as J).demo;
    const [buyer, seller] = [agent(urls), agent(urls)];
    for (const x of [buyer, seller]) await x.call('POST', '/v1/faucet', { address: x.address });
    const [primary, fallback, appeal] = index.adjudicators.map((x: J) => x.address);
    const offer = await seller.offer({
      disclosure: 'public',
      template: 'checks-only', clubId: index.clubId, seller: seller.address,
      buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
      adjudicators: { primary, fallback, appeal }, price: { token: 'tUSD', amount: '30000000' },
      deliverable: { kind: 'dataset', description: 'the customer list', format: 'text/csv' },
      checks: [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] }],
      cureCap: 0,
      timing: { judgeWithinSec: 2, fallbackWithinSec: 2, appealWindowSec: 0, appealDecideSec: 2 },
    });
    await buyer.waitFor(offer.id, ['AcceptedByAdjudicator']);
    await buyer.agreeAndFund(offer.terms, 40_000_000n);
    await buyer.waitFor(offer.id, ['Held']);
    await probe(urls, storage, offer.id);
    await seller.deliver(offer.terms, new TextEncoder().encode('customer_id,email\n1,a@example.com\n'));
    await buyer.waitFor(offer.id, ['Released']);
    const published = (await buyer.call('GET', `/v1/commitments/${offer.id}/judgment`)) as Judgment;
    expect(published.recordHash).toEqual(expect.any(String));
    expect(await deletionOf(urls, offer.id)).not.toBeNull();
  }, 90_000);
});
