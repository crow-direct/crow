import nacl from 'tweetnacl';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { hexToBytes } from 'viem';
import { afterEach, describe, expect, it } from 'vitest';
import { Agent, agreedDealKey } from '../../../examples/agent.ts';
import { serveTwoOrigins } from '../../../examples/two-origins.ts';
import { configuredDomain } from '../../../examples/verify.ts';
import { dealKeyDigest, holdbackDomain, makeDealSecret, signDealKey, type Address, type DealKey, type DealSecret, type DeletionRecord, type Delivery, type Hex32 } from '@holdback/core';
import { unwrapKeyFor } from '@holdback/core/crypto';
import { SIM_CHAIN_ID } from '@holdback/settlement/sim';
import { MemoryStorage, PublicWorld } from './index.js';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const closers: Array<() => Promise<void>> = [];
afterEach(async () => void (await Promise.all(closers.splice(0).map((c) => c()))));

const agent = (urls: string[]) => new Agent(urls, generatePrivateKey(), nacl.randomBytes(32));
const domain = holdbackDomain(SIM_CHAIN_ID);
const PLAINTEXT = new TextEncoder().encode('customer_id,email\n1,a@example.com\n');
const ORDER_8_POINT = Buffer.from('e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800', 'hex').toString('base64url');

async function until<T>(read: () => Promise<T | null | undefined>, what: string, ms = 15_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    const v = await read();
    if (v) return v;
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function open(rewrite?: (node: number, path: string, body: string) => string | undefined) {
  const storage = new MemoryStorage();
  const world = await PublicWorld.open({ storage, env: {}, minWindowSec: 2, telemetryLog: () => undefined, onError: () => undefined });
  const { urls, close } = await serveTwoOrigins(world, { tickMs: 100, ...(rewrite ? { rewrite } : { keepContentLength: true }) });
  closers.push(close);
  const index = ((await (await fetch(`${urls[0]}/`)).json()) as J).demo;
  return { storage, world, urls, index, adjudicators: index.adjudicators.map((a: J) => a.address.toLowerCase()) as Address[] };
}

async function agreedDeal(urls: string[], index: J, adjudicators: Address[]) {
  const [buyer, seller] = [agent(urls), agent(urls)];
  for (const a of [buyer, seller]) await a.call('POST', '/v1/faucet', { address: a.address });
  const [primary, fallback, appeal] = adjudicators;
  const offer = await seller.offer({
    template: 'checks-only',
    clubId: index.clubId,
    seller: seller.address,
    buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
    adjudicators: { primary, fallback, appeal },
    price: { token: 'tUSD', amount: '30000000' },
    deliverable: { kind: 'dataset', description: 'the customer list', format: 'text/csv' },
    checks: [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] }],
    timing: { judgeWithinSec: 2, fallbackWithinSec: 2, appealWindowSec: 0, appealDecideSec: 2 },
  });
  const id = offer.id as Hex32;
  await buyer.waitFor(id, ['AcceptedByAdjudicator']);
  await buyer.agreeAndFund(offer.terms, 40_000_000n);
  await until(async () => {
    const r = ((await (await fetch(`${urls[0]}/v1/commitments/${id}/recipients`)).json()) as J).recipients as J[];
    return r.slice(0, 3).every((x) => x.dealKey) ? r : null;
  }, 'a deal key from every adjudicator');
  return { id, offer, buyer, seller };
}

async function deliver(seller: Agent, terms: J): Promise<Delivery> {
  const { delivery } = await seller.deliverAndShare(terms, PLAINTEXT);
  const found = [delivery, delivery?.delivery, delivery?.message].find((x: J) => Array.isArray(x?.encryptedKeys));
  if (!found) throw new Error(`no encryptedKeys in the signed delivery (keys: ${Object.keys(delivery ?? {}).join(', ')})`);
  return found as Delivery;
}

const opens = (delivery: Delivery, who: Address, sk: Uint8Array): boolean => {
  try {
    unwrapKeyFor(delivery.encryptedKeys, who, sk);
    return true;
  } catch {
    return false;
  }
};

const derivedSecrets = (world: PublicWorld) => world.secretsForTest().filter((x) => /^[0-9a-f]{64}$/.test(x)).map((x) => hexToBytes(`0x${x}`));

describe('red team: per-deal adjudicator keys on the World, a stolen operator secret (ADR-0059 table)', () => {
  it('attack.storage-snapshot-opens-only-deals-open-at-the-time: a copy of the World storage, meta.secret included, taken while one deal is keyed opens that deal and no deal keyed after it', async () => {
    const { storage, world, urls, index, adjudicators } = await open();
    const first = await agreedDeal(urls, index, adjudicators);
    const snapshot = [...(await storage.list<DealSecret>({ prefix: 'dk:' })).values()].map((s) => hexToBytes(s.secretKey as `0x${string}`));
    const stolen = [...derivedSecrets(world), ...snapshot];
    expect(snapshot.length).toBeGreaterThanOrEqual(adjudicators.length);

    const second = await agreedDeal(urls, index, adjudicators);
    const d1 = await deliver(first.seller, first.offer.terms);
    const d2 = await deliver(second.seller, second.offer.terms);
    await first.buyer.waitFor(first.id, ['Released']);
    await second.buyer.waitFor(second.id, ['Released']);
    expect(d1.encryptedKeys.length).toBe(4);
    const facts = {
      firstOpenedBySnapshot: adjudicators.map((a) => stolen.some((sk) => opens(d1, a, sk))),
      secondOpenedBySnapshot: adjudicators.map((a) => stolen.some((sk) => opens(d2, a, sk))),
    };
    console.info('attack.storage-snapshot-opens-only-deals-open-at-the-time', JSON.stringify(facts));
    expect(facts.firstOpenedBySnapshot).toEqual([true, true, true]);
    expect(facts.secondOpenedBySnapshot).toEqual([false, false, false]);

    await until(async () => (await fetch(`${urls[0]}/v1/commitments/${first.id}/deletion`)).status === 200, 'the deletion record');
    const later = [...(await storage.list<DealSecret>({ prefix: 'dk:' })).values()].map((s) => hexToBytes(s.secretKey as `0x${string}`));
    expect(adjudicators.some((a) => [...derivedSecrets(world), ...later].some((sk) => opens(d1, a, sk)))).toBe(false);
  }, 60_000);

  it('attack.one-operator-strips-deal-key-downgrades-seal: one operator leaves dealKey out of its recipients answer, and our seller still seals to keys made for the deal rather than to registration keys that meta.secret derives', async () => {
    const strip = (node: number, path: string, body: string) => {
      if (node !== 1 || !/\/v1\/commitments\/0x[0-9a-f]{64}\/recipients$/.test(path)) return undefined;
      const r = JSON.parse(body) as J;
      return JSON.stringify({ ...r, recipients: r.recipients.map((x: J) => Object.fromEntries(Object.entries(x).filter(([k]) => k !== 'dealKey'))) });
    };
    const { world, urls, index, adjudicators } = await open(strip);
    const deal = await agreedDeal(urls, index, adjudicators);
    const delivery = await deliver(deal.seller, deal.offer.terms);
    await deal.buyer.waitFor(deal.id, ['Released']);
    const record = await until(async () => {
      const r = await fetch(`${urls[0]}/v1/commitments/${deal.id}/deletion`);
      return r.status === 200 ? ((await r.json()) as DeletionRecord) : null;
    }, 'the deletion record');
    const facts = {
      openedByMetaSecret: adjudicators.map((a) => derivedSecrets(world).some((sk) => opens(delivery, a, sk))),
      dealKeyItems: record.items.filter((i) => i.kind === 'deal_key').length,
    };
    expect(facts).toEqual({ openedByMetaSecret: [false, false, false], dealKeyItems: 3 });
  }, 60_000);
});

describe("red team: the seller's DealKey check (examples/agent.ts, agreedDealKey)", () => {
  const sellerDomain = { ...configuredDomain(), chainId: Number(domain.chainId), verifyingContract: domain.verifyingContract };
  const adjKey = generatePrivateKey();
  const adj = privateKeyToAccount(adjKey).address.toLowerCase() as Address;
  const otherKey = generatePrivateKey();
  const other = privateKeyToAccount(otherKey).address.toLowerCase() as Address;
  const ID = `0x${'11'.repeat(32)}` as Hex32;
  const OTHER_ID = `0x${'22'.repeat(32)}` as Hex32;
  const at = '2026-12-03T10:00:00Z';
  const genuine = (o: Partial<{ id: Hex32; key: `0x${string}`; who: Address; pub: string }> = {}) =>
    signDealKey(o.key ?? adjKey, domain, { commitmentId: o.id ?? ID, adjudicator: o.who ?? adj, encryptionPublicKey: o.pub ?? makeDealSecret().publicKey, issuedAt: at });

  it('a genuine DealKey that both operators serve is the key the seller seals to', async () => {
    const k = await genuine();
    expect(await agreedDealKey([k, structuredClone(k)], ID, adj, sellerDomain)).toBe(k.encryptionPublicKey);
  });

  it.each<[string, () => Promise<DealKey[]>]>([
    ['attack.operator-serves-deal-key-of-another-deal', async () => { const k = await genuine({ id: OTHER_ID }); return [k, k]; }],
    ['attack.operator-serves-another-adjudicators-deal-key', async () => { const k = await genuine({ key: otherKey, who: other }); return [k, k]; }],
    ['attack.operator-relabels-another-adjudicators-deal-key', async () => { const k = await genuine({ key: otherKey, who: other }); const relabelled = { ...k, adjudicator: adj }; return [relabelled, relabelled]; }],
    ['attack.operator-swaps-the-public-key-under-a-genuine-signature', async () => { const k = { ...(await genuine()), encryptionPublicKey: makeDealSecret().publicKey }; return [k, k]; }],
    ['attack.operator-moves-issuedAt-under-a-genuine-signature', async () => { const k = { ...(await genuine()), issuedAt: '2026-12-03T10:00:01Z' as const }; return [k, k]; }],
    ['attack.adjudicator-signs-a-low-order-deal-key', async () => { const k = await genuine({ pub: ORDER_8_POINT }); return [k, k]; }],
    ['attack.operator-serves-an-unsigned-deal-key', async () => { const k = Object.fromEntries(Object.entries(await genuine()).filter(([f]) => f !== 'signature')) as unknown as DealKey; return [k, k]; }],
  ])('%s: the seller does not seal to it', async (_name, served) => {
    expect(await agreedDealKey(await served(), ID, adj, sellerDomain)).toBeNull();
  });

  it('attack.one-operator-strips-the-deal-key: a genuine key from one operator is enough, so the other cannot push the seal to the registration key', async () => {
    const k = await genuine();
    expect(await agreedDealKey([k, undefined], ID, adj, sellerDomain)).toBe(k.encryptionPublicKey);
    expect(await agreedDealKey([undefined, k], ID, adj, sellerDomain)).toBe(k.encryptionPublicKey);
  });

  it('attack.adjudicator-signs-two-deal-keys-and-operators-split-them: the seller stops rather than pick one', async () => {
    await expect(agreedDealKey([await genuine(), await genuine()], ID, adj, sellerDomain)).rejects.toThrow(/two different deal keys/);
  });

  it('the deletion digest for a deal key is the SHA-256 of the public key text the seller sealed to, and no function of the secret half', async () => {
    const s = makeDealSecret();
    const k = await genuine({ pub: s.publicKey });
    expect(dealKeyDigest(k.encryptionPublicKey)).toBe(dealKeyDigest(s.publicKey));
    expect(dealKeyDigest(k.encryptionPublicKey)).not.toBe(dealKeyDigest(s.secretKey));
  });
});
