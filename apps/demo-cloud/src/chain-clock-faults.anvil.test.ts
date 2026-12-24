import { LiveChain } from '@holdback/settlement/live';
import { EvmWorld } from '@holdback/settlement/evm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deploymentOf, ENV, estimateShim, lc, party, PRICE, ready, RELAYER, root, serve, sleep, untilBoth, type J } from '../test/anvil.ts';
import { MemoryStorage, PublicWorld } from './index.js';

describe.skipIf(!ready)(`the chain's clock when a node lies, hangs or refuses (crow#1147)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  let anvil: EvmWorld;
  let shim: Awaited<ReturnType<typeof estimateShim>>;
  beforeAll(async () => {
    anvil = await EvmWorld.start(root, { blockTimeSec: 1, token: 'test-usdc' });
    shim = await estimateShim(anvil.rpcUrl);
  }, 120_000);
  afterAll(async () => {
    await shim?.close();
    await anvil?.stop();
  });

  it('an offer outlives a false block time, requests outlive a hanging node, and a dead node does not make the alarm spin', async () => {
    const deployment = deploymentOf(anvil);
    const chain = new LiveChain({ deployment, rpcUrls: [shim.url], relayerKey: RELAYER, ownClock: true, pollMs: 200, rebroadcastMs: 10_000, mintBatchMs: 200 });
    const errors: string[] = [];
    let ahead = 0;
    const world = await PublicWorld.open({ storage: new MemoryStorage(), env: ENV, live: { chain }, minWindowSec: 5, now: () => Date.now() + ahead, onError: (e) => errors.push(e.message) });
    const demo = await serve(world);
    let open = true;
    const honest = { getBlock: chain.publicClient.getBlock, getBlockNumber: chain.publicClient.getBlockNumber };
    const answer = (o: Partial<Record<keyof typeof honest, unknown>>) => Object.assign(chain.publicClient, honest, o);
    try {
      for (const end = Date.now() + 90_000; !world.ready() && Date.now() < end; ) await sleep(250);
      const d = (await (await fetch(`${demo.urls[0]}/.well-known/holdback.json`)).json()) as J;
      const role = (r: string) => d.demo.adjudicators.find((x: J) => x.role === r).address as string;
      const [buyer, seller] = [party(demo.urls, deployment), party(demo.urls, deployment)];
      for (const x of [buyer.agent, seller.agent]) await x.call('POST', '/v1/faucet', { address: x.address });
      const offer = await seller.agent.offer({
        adjudicators: { primary: role('primary'), fallback: role('fallback'), appeal: role('appeal') },
        template: 'checks-only', clubId: d.demo.clubId, seller: seller.agent.address,
        buyer: { address: buyer.agent.address, encryptionPublicKey: buyer.agent.encryptionPublicKey },
        price: { token: lc(deployment.token.address), amount: PRICE },
        deliverable: { kind: 'dataset', description: 'customers.csv, one row per customer', format: 'text/csv' },
        checks: [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] }],
        timing: { offerExpiresInSec: 900, fundWithinSec: 1_000, deliverWithinSec: 1_200, judgeWithinSec: 60, fallbackWithinSec: 60, appealWindowSec: 0, appealDecideSec: 60 },
      });
      await untilBoth(buyer.agent, offer.id, ['AcceptedByAdjudicator'], 30_000);

      answer({ getBlock: async (...a: Parameters<typeof honest.getBlock>) => {
        const b = await honest.getBlock(...a);
        return { ...b, timestamp: b.timestamp + 1_500n };
      } });
      for (const end = Date.now() + 30_000; chain.clockSkewMs() === 0 && Date.now() < end; ) await sleep(50);
      expect(chain.clockSkewMs()).toBeGreaterThan(1_000_000);
      await sleep(4_000);
      answer({});
      for (const end = Date.now() + 30_000; chain.clockSkewMs() !== 0 && Date.now() < end; ) await sleep(50);
      expect(errors.join('\n')).toMatch(/the chain's clock is \d+ s ahead of real time/);
      expect((await buyer.agent.agreeAndFund(offer.terms, 40_000_000n)).escrowState).toBe('Held');

      await demo.close();
      open = false;
      const via = { node: 0 as const, origin: demo.urls[0], client: 'test' };
      answer({ getBlockNumber: () => new Promise(() => undefined) });
      ahead += 10_000;
      const timed = async (method: string) => {
        const start = performance.now();
        await world.fetch(new Request(`${demo.urls[0]}/v1/status`, { method }), via);
        return performance.now() - start;
      };
      expect(await timed('GET')).toBeLessThan(500);
      expect(await timed('POST')).toBeLessThan(1_500);
      expect(await timed('POST')).toBeLessThan(500);
    } finally {
      answer({});
      if (open) await demo.close();
    }

    const dead = new LiveChain({ deployment, rpcUrls: [shim.url], relayerKey: RELAYER, ownClock: true, pollMs: 200 });
    await dead.readClock(() => Date.now() + ahead);
    Object.assign(chain, { head: (dead as unknown as { head: unknown }).head });
    for (const gone of [126_000, 3_000_000]) {
      ahead += gone;
      const next = world.nextPass()!;
      expect(next).toBeGreaterThan(Date.now() + ahead);
    }
  }, 300_000);
});
