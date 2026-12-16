import type { Hex } from 'viem';
import { LiveChain, type EvmSettlement } from '@holdback/settlement/live';
import { EvmWorld } from '@holdback/settlement/evm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CSV, deploymentOf, ENV, estimateShim, lc, party, PRICE, ready, RELAYER, root, serve, sleep, untilBoth, type J } from '../test/anvil.ts';
import { MemoryStorage, PublicWorld } from './index.js';

const MARKER = 'customers of the marmalade works';

describe.skipIf(!ready)(`a settled deal's readable content on a chain with a sequencer (crow#1304)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  let anvil: EvmWorld;
  let shim: Awaited<ReturnType<typeof estimateShim>>;
  beforeAll(async () => {
    anvil = await EvmWorld.start(root, { blockTimeSec: 0.2, token: 'test-usdc' });
    shim = await estimateShim(anvil.rpcUrl);
  }, 120_000);
  afterAll(async () => {
    await shim?.close();
    await anvil?.stop();
  });

  it('is kept until the block is final, so a release the chain takes back is sent again and paid, and is deleted then', async () => {
    const deployment = deploymentOf(anvil);
    const chain = new LiveChain({ deployment, rpcUrls: [shim.url], relayerKey: RELAYER, blockMs: 200, pollMs: 100, mintBatchMs: 100 });
    const errors: string[] = [];
    let ahead = 0;
    const storage = new MemoryStorage();
    const world = await PublicWorld.open({ storage, env: ENV, live: { chain }, minWindowSec: 5, now: () => Date.now() + ahead, onError: (e) => errors.push(e.message) });
    const demo = await serve(world);
    const height = () => anvil.publicClient.getBlockNumber({ cacheTime: 0 });
    try {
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
        deliverable: { kind: 'dataset', description: MARKER, format: 'text/csv' },
        checks: [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] }],
        timing: { offerExpiresInSec: 600, fundWithinSec: 700, deliverWithinSec: 800, judgeWithinSec: 900, fallbackWithinSec: 60, appealWindowSec: 0, appealDecideSec: 60 },
      });
      await untilBoth(buyer.agent, offer.id, ['AcceptedByAdjudicator'], 30_000);
      await buyer.agent.agreeAndFund(offer.terms, 40_000_000n);
      const evm = world.chain as EvmSettlement;
      const held = async () => JSON.stringify(await storage.get(`b:${offer.id}`)).includes(MARKER);
      const deletion = async () => (await fetch(`${demo.urls[0]}/v1/commitments/${offer.id}/deletion`)).status;

      const snapshot = await anvil.rpc<Hex>('evm_snapshot', []);
      await seller.agent.deliver(offer.terms, new TextEncoder().encode(CSV));
      await untilBoth(buyer.agent, offer.id, ['Released'], 60_000);
      await sleep(2_000);
      expect([await held(), await deletion()]).toEqual([true, 404]);

      const top = await height();
      expect(await anvil.rpc<boolean>('evm_revert', [snapshot])).toBe(true);
      expect((await evm.stage(offer.id as Hex, await height())).stage).toBe('Held');
      while ((await height()) <= top + 2n) await sleep(100);
      for (const end = Date.now() + 60_000; (await evm.stage(offer.id as Hex)).stage !== 'Released' && Date.now() < end; ) await sleep(250);
      expect((await evm.stage(offer.id as Hex)).stage, errors.join('\n')).toBe('Released');
      expect(errors.join('\n')).toMatch(/sent the same signed message again/);
      expect(evm.behindStage(offer.id as Hex)).toBeNull();
      expect(await held()).toBe(true);

      await sleep(18_000);
      ahead += 61_000;
      for (const end = Date.now() + 30_000; (await deletion()) !== 200 && Date.now() < end; ) await sleep(250);
      expect([await held(), await deletion()]).toEqual([false, 200]);
      expect((await buyer.agent.call('GET', `/v1/commitments/${offer.id}`)).escrowState).toBe('Released');
    } finally {
      await demo.close();
    }
  }, 300_000);
});
