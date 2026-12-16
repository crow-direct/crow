import nacl from 'tweetnacl';
import { generatePrivateKey } from 'viem/accounts';
import { hexToBytes } from 'viem';
import { afterEach, describe, expect, it } from 'vitest';
import { Agent } from '../../../examples/agent.ts';
import { serveTwoOrigins } from '../../../examples/two-origins.ts';
import { dealKeyDigest, holdbackDomain, verifyDealKey, type DealKey, type DealSecret, type DeletionRecord, type Delivery, type Hex32 } from '@holdback/core';
import { unwrapKeyFor } from '@holdback/core/crypto';
import { SIM_CHAIN_ID } from '@holdback/settlement/sim';
import { MemoryStorage, PublicWorld } from './index.js';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const closers: Array<() => Promise<void>> = [];
afterEach(async () => void (await Promise.all(closers.splice(0).map((c) => c()))));

const agent = (urls: string[]) => new Agent(urls, generatePrivateKey(), nacl.randomBytes(32));
const domain = holdbackDomain(SIM_CHAIN_ID);

async function until<T>(read: () => Promise<T | null | undefined>, what: string, ms = 15_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    const v = await read();
    if (v) return v;
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe('per-deal adjudicator keys on the World (ADR-0059, T-675)', () => {
  it('sellers seal to keys made for the deal, the World secret opens none of them, and the deletion erases and lists each one', async () => {
    const storage = new MemoryStorage();
    const world = await PublicWorld.open({ storage, env: {}, minWindowSec: 2 });
    const { urls, close } = await serveTwoOrigins(world, { tickMs: 100, keepContentLength: true });
    closers.push(close);
    const index = ((await (await fetch(`${urls[0]}/`)).json()) as J).demo;
    const [buyer, seller] = [agent(urls), agent(urls)];
    for (const a of [buyer, seller]) await a.call('POST', '/v1/faucet', { address: a.address });
    const adjudicators: string[] = index.adjudicators.map((a: J) => a.address.toLowerCase());
    const [primary, fallback, appeal] = adjudicators;
    const offer = await seller.offer({
      disclosure: 'public',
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

    const listed = await until(async () => {
      const both = await Promise.all(urls.map(async (u) => ((await (await fetch(`${u}/v1/commitments/${id}/recipients`)).json()) as J).recipients));
      return both.every((r: J[]) => r.slice(0, 3).every((x) => x.dealKey)) ? both : null;
    }, 'a deal key from every adjudicator at both operators');
    expect(listed[0]).toEqual(listed[1]);
    const dealKeys: DealKey[] = listed[0].slice(0, 3).map((r: J) => r.dealKey);
    for (const [i, k] of dealKeys.entries()) {
      expect(await verifyDealKey(domain, k, { commitmentId: id, adjudicator: adjudicators[i] as `0x${string}` })).toBe(true);
      expect(k.encryptionPublicKey).not.toBe(listed[0][i].encryptionPublicKey);
    }

    const secrets = [...(await storage.list<DealSecret>({ prefix: 'dk:' })).entries()].filter(([k]) => k.includes(id)).map(([, v]) => hexToBytes(v.secretKey));
    const delivery = (await seller.deliverAndShare(offer.terms, new TextEncoder().encode('customer_id,email\n1,a@example.com\n'))).delivery as Delivery;
    expect(delivery.encryptedKeys).toHaveLength(4);
    await buyer.waitFor(id, ['Released']);
    expect(adjudicators.every((a) => secrets.some((sk) => { try { unwrapKeyFor(delivery.encryptedKeys, a as `0x${string}`, sk); return true; } catch { return false; } }))).toBe(true);
    const derived = world.secretsForTest().filter((x) => /^[0-9a-f]{64}$/.test(x)).map((x) => hexToBytes(`0x${x}`));
    expect(derived.length).toBeGreaterThan(adjudicators.length);
    for (const a of adjudicators) for (const sk of derived) expect(() => unwrapKeyFor(delivery.encryptedKeys, a as `0x${string}`, sk)).toThrow();

    const record = await until(async () => {
      const r = await fetch(`${urls[0]}/v1/commitments/${id}/deletion`);
      return r.status === 200 ? ((await r.json()) as DeletionRecord) : null;
    }, 'the deletion record');
    expect(record.items.filter((i) => i.kind === 'deal_key').map((i) => i.sha256).sort()).toEqual(dealKeys.map((k) => dealKeyDigest(k.encryptionPublicKey)).sort());
    expect([...(await storage.list<DealSecret>({ prefix: 'dk:' })).keys()].filter((k) => k.includes(id))).toEqual([]);
    expect(Object.keys((await storage.get<Record<string, DealKey>>(`dkp:${id}`)) ?? {}).sort()).toEqual([...new Set(adjudicators)].sort());
    expect(world.broken).toBe(false);
  }, 60_000);
});
