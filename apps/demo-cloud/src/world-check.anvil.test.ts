import { canonicalKeccak } from '@holdback/core';
import { LiveChain } from '@holdback/settlement/live';
import { EvmWorld } from '@holdback/settlement/evm';
import type { Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { worldCheck } from '../scripts/world-check.ts';
import { deploymentOf, ENV, lc, party, PRICE, ready, RELAYER, root, serve, sleep, untilBoth, type J } from '../test/anvil.ts';
import { MemoryStorage, PublicWorld } from './index.js';

describe.skipIf(!ready)(`world-check on a chain at Ethereum Sepolia's pace (crow#1386)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  let anvil: EvmWorld;
  beforeAll(async () => {
    anvil = await EvmWorld.start(root, { blockTimeSec: 1, token: 'test-usdc' });
  }, 120_000);
  afterAll(async () => {
    await anvil?.stop();
  });

  async function opened() {
    const deployment = deploymentOf(anvil);
    const storage = new MemoryStorage();
    const chain = new LiveChain({ deployment, rpcUrls: [anvil.rpcUrl], relayerKey: RELAYER, pollMs: 200, rebroadcastMs: 10_000, mintBatchMs: 200 });
    expect(chain.blockMs).toBe(12_000);
    const world = await PublicWorld.open({ storage, env: ENV, live: { chain, beacon: 'sim' }, minWindowSec: 5, faucetPerClient: 100, onError: () => undefined });
    await anvil.fresh(canonicalKeccak({ sim: 'holdback/demo-cloud/v1', start: (await storage.get<{ start: string }>('meta'))!.start }));
    const demo = await serve(world);
    for (const end = Date.now() + 90_000; !world.ready() && Date.now() < end; ) await sleep(250);
    const d = (await (await fetch(`${demo.urls[0]}/.well-known/holdback.json`)).json()) as J;
    const role = (r: string) => d.demo.adjudicators.find((x: J) => x.role === r).address as string;
    const [buyer, seller] = [party(demo.urls, deployment), party(demo.urls, deployment)];
    for (const x of [buyer.agent, seller.agent]) await x.call('POST', '/v1/faucet', { address: x.address });
    const offer = await seller.agent.offer({
      adjudicators: { primary: role('primary'), fallback: role('fallback'), appeal: role('appeal') },
      disclosure: 'public', template: 'checks-only', clubId: d.demo.clubId, seller: seller.agent.address,
      buyer: { address: buyer.agent.address, encryptionPublicKey: buyer.agent.encryptionPublicKey },
      price: { token: lc(deployment.token.address), amount: PRICE },
      deliverable: { kind: 'dataset', description: 'customers', format: 'text/csv' },
      checks: [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] }],
      timing: { offerExpiresInSec: 600, fundWithinSec: 700, deliverWithinSec: 800, judgeWithinSec: 900, fallbackWithinSec: 60, appealWindowSec: 0, appealDecideSec: 60 },
    });
    await untilBoth(buyer.agent, offer.id, ['AcceptedByAdjudicator'], 30_000);
    const fund = async () => {
      await buyer.agent.agreeAndFund(offer.terms, 40_000_000n);
      await untilBoth(buyer.agent, offer.id, ['Held'], 60_000);
    };
    const check = () => worldCheck({ deployment, rpcUrls: [anvil.rpcUrl], api: demo.urls[0], since: new Date(0), recheckMs: 3_000 });
    return { demo, buyer, offer, fund, check };
  }

  it('names a deal the operators show Held after the chain took its funding back: the operators do not notice it themselves on this pace', async () => {
    const { demo, buyer, offer, fund, check } = await opened();
    try {
      const snapshot = await anvil.rpc<Hex>('evm_snapshot', []);
      const top = await anvil.publicClient.getBlockNumber({ cacheTime: 0 });
      await fund();
      expect((await check()).deals.map((x) => [x.id, x.finding])).toEqual([[offer.id, 'ok']]);

      expect(await anvil.rpc<boolean>('evm_revert', [snapshot])).toBe(true);
      const head = await anvil.publicClient.getBlockNumber({ cacheTime: 0 });
      while ((await anvil.publicClient.getBlockNumber({ cacheTime: 0 })) <= top + 3n) await sleep(250);
      expect(head).toBeLessThanOrEqual(top + 1n);
      await sleep(3_000);
      expect((await untilBoth(buyer.agent, offer.id, ['Held'], 5_000)).escrowState).toBe('Held');
      const r = await check();
      expect(r.deals.map((x) => [x.id, x.stage, x.service, x.finding])).toEqual([[offer.id, 'None', 'Held', 'unfunded']]);
      expect(r.deals[0]!.buyer.toLowerCase()).toBe(buyer.agent.address.toLowerCase());
    } finally {
      await demo.close();
    }
  }, 300_000);

  it('a deal funded while the check runs, after it read the chain and before it read the service, is not called unfunded (review of crow#1402)', async () => {
    const { demo, offer, fund, check } = await opened();
    const honest = globalThis.fetch;
    let funded = false;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (!funded && String(url).includes('/v1/commitments?')) {
        funded = true;
        await fund();
      }
      return honest(url as never, init);
    }) as typeof fetch;
    try {
      const r = await check();
      expect(funded).toBe(true);
      expect(r.deals.filter((x) => x.finding === 'unfunded')).toEqual([]);
      expect(r.deals.map((x) => x.id)).not.toContain(offer.id);
    } finally {
      globalThis.fetch = honest;
      await demo.close();
    }
  }, 300_000);
});
