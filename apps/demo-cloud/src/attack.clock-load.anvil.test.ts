import { LiveChain } from '@holdback/settlement/live';
import { EvmWorld } from '@holdback/settlement/evm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deploymentOf, ENV, estimateShim, lc, party, PRICE, ready, RELAYER, root, serve, sleep, untilBoth, type J } from '../test/anvil.ts';
import { MemoryStorage, PublicWorld } from './index.js';

describe.skipIf(!ready)(`attack.clock-load: what a small clock gap costs (crow#1147)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  let anvil: EvmWorld;
  let shim: Awaited<ReturnType<typeof estimateShim>>;
  beforeAll(async () => {
    anvil = await EvmWorld.start(root, { blockTimeSec: 1, token: 'test-usdc' });
    shim = await estimateShim(anvil.rpcUrl);
  }, 120_000);
  afterAll(async () => { await shim?.close(); await anvil?.stop(); });

  it('an idle deal due in 30 days is not polled every 2 s because the chain runs 6 s behind', async () => {
    const deployment = deploymentOf(anvil);
    const chain = new LiveChain({ deployment, rpcUrls: [shim.url], relayerKey: RELAYER, ownClock: true, pollMs: 200, rebroadcastMs: 10_000, mintBatchMs: 200 });
    let ahead = 0;
    const now = () => Date.now() + ahead;
    const world = await PublicWorld.open({ storage: new MemoryStorage(), env: ENV, live: { chain }, minWindowSec: 5, now, onError: () => undefined });
    const demo = await serve(world);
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
      timing: { offerExpiresInSec: 900, fundWithinSec: 1_000, deliverWithinSec: 30 * 86_400, judgeWithinSec: 600, fallbackWithinSec: 600, appealWindowSec: 0, appealDecideSec: 60 },
    });
    await untilBoth(buyer.agent, offer.id, ['AcceptedByAdjudicator'], 30_000);
    expect((await buyer.agent.agreeAndFund(offer.terms, 40_000_000n)).escrowState).toBe('Held');
    await demo.close();

    ahead = 30 * 3_600_000;
    let gapMs = 0;
    const honest = { getBlock: chain.publicClient.getBlock };
    Object.assign(chain.publicClient, { getBlock: async (a: Parameters<typeof honest.getBlock>[0]) => { const b = await honest.getBlock(a); return { ...b, timestamp: BigInt(Math.floor((now() - gapMs) / 1000)) }; } });
    const hour = async (gap: number) => {
      gapMs = gap;
      for (let i = 0; i < 12; i++) { ahead += 60_000; await world.work(); }
      const from = now();
      const waits: number[] = [];
      while (now() - from < 3_600_000 && waits.length < 60) {
        const at = world.nextPass();
        if (at === null) break;
        const t = now();
        waits.push(Math.round((at - t) / 1000));
        ahead += at - t;
        await world.work();
      }
      return { gap, skew: chain.clockSkewMs(), passes: waits.length, simulatedSeconds: Math.round((now() - from) / 1000), waits: waits.slice(-5) };
    };
    const inStep = await hour(0);
    const behind = await hour(8_000);
    expect(inStep.passes).toBeLessThan(10);
    expect(behind.passes).toBeLessThan(10);
  }, 300_000);
});
