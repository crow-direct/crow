import type { Hex } from 'viem';
import { LiveChain, type EvmSettlement } from '@holdback/settlement/live';
import { EvmWorld } from '@holdback/settlement/evm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CSV, deploymentOf, ENV, estimateShim, lc, party, PRICE, ready, RELAYER, root, serve, sleep, untilBoth, type J } from '../test/anvil.ts';
import { MemoryStorage, PublicWorld } from './index.js';

const HOUR = 3_600;

describe.skipIf(!ready).each([
  ['neutrality.chain-clock-behind', -2 * HOUR, 'two hours behind real time, as after a halt'],
  ['neutrality.chain-clock-ahead', HOUR / 2, 'half an hour ahead of real time, the most a sequencer may stamp'],
  ['neutrality.rpc-lies-about-the-clock', 0, 'in step, but a node once answers a far-future block 25 minutes ahead'],
])(`%s: the chain's clock runs %i s off${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, (name, offset, what) => {
  let anvil: EvmWorld;
  let shim: Awaited<ReturnType<typeof estimateShim>>;
  beforeAll(async () => {
    anvil = await EvmWorld.start(root, { blockTimeSec: 1, token: 'test-usdc', startAt: Math.floor(Date.now() / 1000) + offset });
    shim = await estimateShim(anvil.rpcUrl);
  }, 120_000);
  afterAll(async () => {
    await shim?.close();
    await anvil?.stop();
  });

  it(`${what}: a delivered deal is paid, and an undelivered one is refunded once the chain says it is due`, async () => {
    const deployment = deploymentOf(anvil);
    const chain = new LiveChain({ deployment, rpcUrls: [shim.url], relayerKey: RELAYER, ownClock: true, pollMs: 200, rebroadcastMs: 10_000, mintBatchMs: 200 });
    const errors: string[] = [];
    const world = await PublicWorld.open({ storage: new MemoryStorage(), env: ENV, live: { chain }, minWindowSec: 5, onError: (e) => errors.push(e.message) });
    const demo = await serve(world);
    const blockTime = async () => Number((await anvil.publicClient.getBlock({ blockTag: 'latest' })).timestamp) * 1000;
    try {
      for (const end = Date.now() + 90_000; !world.ready() && Date.now() < end; ) await sleep(250);
      const evm = world.chain as EvmSettlement;
      expect(Math.abs(Date.parse(evm.now()) - (await blockTime()))).toBeLessThan(10_000);
      expect(Math.abs(Date.parse(evm.now()) - Date.now() - offset * 1000)).toBeLessThan(30_000);

      const d = (await (await fetch(`${demo.urls[0]}/.well-known/holdback.json`)).json()) as J;
      const role = (r: string) => d.demo.adjudicators.find((x: J) => x.role === r).address as string;
      const [buyer, seller] = [party(demo.urls, deployment), party(demo.urls, deployment)];
      for (const x of [buyer.agent, seller.agent]) await x.call('POST', '/v1/faucet', { address: x.address });
      const offer = (deliverWithinSec: number) =>
        seller.agent.offer({
          adjudicators: { primary: role('primary'), fallback: role('fallback'), appeal: role('appeal') },
          template: 'checks-only',
          clubId: d.demo.clubId,
          seller: seller.agent.address,
          buyer: { address: buyer.agent.address, encryptionPublicKey: buyer.agent.encryptionPublicKey },
          price: { token: lc(deployment.token.address), amount: PRICE },
          deliverable: { kind: 'dataset', description: 'customers.csv, one row per customer', format: 'text/csv' },
          checks: [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] }],
          timing: { offerExpiresInSec: 25, fundWithinSec: 30, deliverWithinSec, judgeWithinSec: 60, fallbackWithinSec: 30, appealWindowSec: 0, appealDecideSec: 30 },
        });

      const paid = await offer(60);
      await untilBoth(buyer.agent, paid.id, ['AcceptedByAdjudicator'], 30_000);
      expect((await buyer.agent.agreeAndFund(paid.terms, 40_000_000n)).escrowState).toBe('Held');
      await seller.agent.deliver(paid.terms, new TextEncoder().encode(CSV));
      await untilBoth(buyer.agent, paid.id, ['Released'], 90_000);

      const late = await offer(40);
      await untilBoth(buyer.agent, late.id, ['AcceptedByAdjudicator'], 30_000);
      expect((await buyer.agent.agreeAndFund(late.terms, 40_000_000n)).escrowState).toBe('Held');
      if (name === 'neutrality.rpc-lies-about-the-clock') {
        const honest = chain.publicClient.getBlock;
        Object.assign(chain.publicClient, {
          getBlock: async (...a: Parameters<typeof honest>) => {
            const b = await honest(...a);
            return { ...b, number: b.number! + 1_000_000n, timestamp: b.timestamp + 1_500n };
          },
        });
        for (const end = Date.now() + 30_000; chain.clockSkewMs() === 0 && Date.now() < end; ) await sleep(50);
        expect(chain.clockSkewMs()).toBeGreaterThan(1_000_000);
        await sleep(1_000);
        Object.assign(chain.publicClient, { getBlock: honest });
      }
      await untilBoth(buyer.agent, late.id, ['Refunded'], 180_000);
      const last = evm.log().filter((e) => e.commitmentId === late.id).at(-1)!;
      expect(last).toMatchObject({ type: 'settlement.reclaimed', submittedVia: 'demo-op-1' });
      const due = Date.parse(late.terms.timing.deliverBy);
      expect(Date.parse(last.at)).toBeGreaterThanOrEqual(due + 55_000);
      expect(Date.parse(last.at)).toBeLessThan(due + 110_000);
      expect((await evm.stage(late.id as Hex)).stage).toBe('Refunded');
      const expected = name === 'neutrality.rpc-lies-about-the-clock' ? /newest block is \d+, below block|chain's clock is|marks no offer expired/ : /chain's clock is \d+ s (behind|ahead)/;
      expect(errors.filter((e) => !expected.test(e))).toEqual([]);
    } finally {
      await demo.close();
    }
  }, 400_000);
});
