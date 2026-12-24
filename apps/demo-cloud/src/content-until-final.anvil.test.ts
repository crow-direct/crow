import { canonicalKeccak } from '@holdback/core';
import type { Hex } from 'viem';
import { LiveChain, type EvmSettlement } from '@holdback/settlement/live';
import { EvmWorld } from '@holdback/settlement/evm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CSV, deploymentOf, ENV, estimateShim, lc, party, PRICE, ready, RELAYER, root, serve, sleep, untilBoth, type J } from '../test/anvil.ts';
import { MemoryStorage, PublicWorld } from './index.js';

const MARKER = 'customers of the marmalade works';

describe.skipIf(!ready)(`a settled deal's readable content on a chain with a sequencer (crow#1304)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  let anvil: EvmWorld;
  let shim: Awaited<ReturnType<typeof estimateShim>>;
  beforeEach(async () => {
    anvil = await EvmWorld.start(root, { blockTimeSec: 0.2, token: 'test-usdc', beaconMarginSec: 29 });
    shim = await estimateShim(anvil.rpcUrl);
  }, 120_000);
  afterEach(async () => {
    await shim?.close();
    await anvil?.stop();
  });

  async function operators(storage = new MemoryStorage(), clock = { ahead: 0 }) {
    const deployment = { ...deploymentOf(anvil), beaconMarginSec: 29 };
    const chain = new LiveChain({ deployment, rpcUrls: [shim.url], relayerKey: RELAYER, blockMs: 200, pollMs: 100, mintBatchMs: 100 });
    const errors: string[] = [];
    const world = await PublicWorld.open({ storage, env: ENV, live: { chain, beacon: 'sim' }, minWindowSec: 5, faucetPerClient: 100, now: () => Date.now() + clock.ahead, onError: (e) => errors.push(e.message) });
    await anvil.fresh(canonicalKeccak({ sim: 'holdback/demo-cloud/v1', start: (await storage.get<{ start: string }>('meta'))!.start }));
    const demo = await serve(world);
    for (const end = Date.now() + 90_000; !world.ready() && Date.now() < end; ) await sleep(250);
    return { deployment, chain, errors, world, demo, evm: world.chain as EvmSettlement, clock, storage };
  }
  async function held(w: Awaited<ReturnType<typeof operators>>, timing: Record<string, number> = {}, fund = true) {
    const d = (await (await fetch(`${w.demo.urls[0]}/.well-known/holdback.json`)).json()) as J;
    const role = (r: string) => d.demo.adjudicators.find((x: J) => x.role === r).address as string;
    const [buyer, seller] = [party(w.demo.urls, w.deployment), party(w.demo.urls, w.deployment)];
    for (const x of [buyer.agent, seller.agent]) await x.call('POST', '/v1/faucet', { address: x.address });
    const offer = await seller.agent.offer({
      adjudicators: { primary: role('primary'), fallback: role('fallback'), appeal: role('appeal') },
      disclosure: 'public', template: 'checks-only', clubId: d.demo.clubId, seller: seller.agent.address,
      buyer: { address: buyer.agent.address, encryptionPublicKey: buyer.agent.encryptionPublicKey },
      price: { token: lc(w.deployment.token.address), amount: PRICE },
      deliverable: { kind: 'dataset', description: MARKER, format: 'text/csv' },
      cureCap: 0,
      checks: [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] }],
      timing: { offerExpiresInSec: 600, fundWithinSec: 700, deliverWithinSec: 800, judgeWithinSec: 900, fallbackWithinSec: 60, appealWindowSec: 0, appealDecideSec: 60, rejectGraceSec: 0, ...timing },
    });
    await untilBoth(buyer.agent, offer.id, ['AcceptedByAdjudicator'], 30_000);
    if (fund) await buyer.agent.agreeAndFund(offer.terms, 40_000_000n);
    const id = offer.id as Hex;
    return {
      id, offer, buyer: buyer.agent, seller: seller.agent,
      content: async () => JSON.stringify(await w.storage.get(`b:${id}`)).includes(MARKER),
      deleted: async () => (await fetch(`${w.demo.urls[0]}/v1/commitments/${id}/deletion`)).status === 200,
    };
  }
  const height = () => anvil.publicClient.getBlockNumber({ cacheTime: 0 });
  async function takeBack(snapshot: Hex) {
    const top = await height();
    expect(await anvil.rpc<boolean>('evm_revert', [snapshot])).toBe(true);
    while ((await height()) <= top + 2n) await sleep(100);
  }
  const until = async (what: () => Promise<boolean>, ms: number) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) if (await what()) return true;
    return false;
  };

  it('is kept until the block is final: a release the chain takes back is sent again, the wait starts over, and then it is deleted', async () => {
    const w = await operators();
    try {
      const d = await held(w);
      const snapshot = await anvil.rpc<Hex>('evm_snapshot', []);
      await d.seller.deliver(d.offer.terms, new TextEncoder().encode(CSV));
      await untilBoth(d.buyer, d.id, ['Released'], 60_000);
      await sleep(2_000);
      expect([await d.content(), await d.deleted()]).toEqual([true, false]);

      await takeBack(snapshot);
      expect(await until(async () => (await w.evm.stage(d.id)).stage === 'Released', 60_000), w.errors.join('\n')).toBe(true);
      expect(await until(async () => /sent the same signed message again/.test(w.errors.join('\n')), 20_000), w.errors.join('\n')).toBe(true);
      w.clock.ahead += 61_000;
      await sleep(3_000);
      expect([await d.content(), await d.deleted()]).toEqual([true, false]);

      await sleep(16_000);
      w.clock.ahead += 61_000;
      expect(await until(d.deleted, 30_000)).toBe(true);
      expect(await d.content()).toBe(false);
      expect((await d.buyer.call('GET', `/v1/commitments/${d.id}`)).escrowState).toBe('Released');
    } finally {
      await w.demo.close();
    }
  }, 300_000);

  it('a refund waits too, and is deleted after a restart with nobody reading the deal', async () => {
    const w = await operators();
    let id: Hex;
    try {
      const d = await held(w);
      id = d.id;
      await d.seller.deliver(d.offer.terms, new TextEncoder().encode('wrong,columns\n1,2\n'));
      await untilBoth(d.buyer, d.id, ['Refunded'], 60_000);
      await sleep(1_500);
      expect([await d.content(), await d.deleted()]).toEqual([true, false]);
      Object.assign(w.chain, { finalBlock: async () => null });
      w.clock.ahead += 2 * 3_600_000;
      expect(await until(async () => /final for over an hour: the deal's readable content is kept/.test(w.errors.join('\n')), 20_000), w.errors.join('\n')).toBe(true);
      expect([await d.content(), await d.deleted()]).toEqual([true, false]);
    } finally {
      await w.demo.close();
    }
    const deployment = { ...deploymentOf(anvil), beaconMarginSec: 29 };
    const chain = new LiveChain({ deployment, rpcUrls: [shim.url], relayerKey: RELAYER, blockMs: 200, pollMs: 100, mintBatchMs: 100 });
    const world = await PublicWorld.open({ storage: w.storage, env: ENV, live: { chain, beacon: 'sim' }, minWindowSec: 5, now: () => Date.now() + w.clock.ahead, onError: () => undefined });
    await sleep(16_000);
    for (let i = 0; i < 40 && JSON.stringify(await w.storage.get(`b:${id}`)).includes(MARKER); i++) {
      const next = world.nextPass();
      expect(next).not.toBeNull();
      w.clock.ahead += Math.max(0, next! - Date.now() - w.clock.ahead);
      await world.work();
    }
    expect(JSON.stringify(await w.storage.get(`b:${id}`)).includes(MARKER)).toBe(false);
  }, 300_000);

  it('an offer nobody funded keeps its terms until no rewrite can bring a funding back', async () => {
    const w = await operators();
    try {
      const d = await held(w, { offerExpiresInSec: 8, fundWithinSec: 60 }, false);
      expect(await until(async () => (await w.evm.state(d.id))?.escrowState === 'Expired', 90_000), w.errors.join('\n')).toBe(true);
      expect([await d.content(), await d.deleted()]).toEqual([true, false]);
      await sleep(16_000);
      w.clock.ahead += 61_000;
      expect(await until(async () => !(await d.content()), 30_000), w.errors.join('\n')).toBe(true);
    } finally {
      await w.demo.close();
    }
  }, 300_000);

  it('a release that cannot be sent again in time goes to the fallback, which judges the content still held', async () => {
    const w = await operators();
    try {
      const d = await held(w, { deliverWithinSec: 705, judgeWithinSec: 60, fallbackWithinSec: 600 });
      await d.seller.deliver(d.offer.terms, new TextEncoder().encode(CSV));
      const snapshot = await anvil.rpc<Hex>('evm_snapshot', []);
      await untilBoth(d.buyer, d.id, ['Released'], 60_000);
      const primary = w.evm.log().filter((e) => e.commitmentId === d.id && e.type === 'judgment.decided').length;
      await w.demo.close();
      await takeBack(snapshot);
      const late = Math.ceil((Date.parse(d.offer.terms.timing.judgeBy) - Date.now()) / 1000) + 10;
      await anvil.rpc('evm_increaseTime', [late]);
      w.clock.ahead += late * 1000;
      await sleep(1_000);
      for (const end = Date.now() + 150_000; (await w.evm.stage(d.id)).stage !== 'Released' && Date.now() < end; await sleep(500)) await w.world.work();
      expect((await w.evm.stage(d.id)).stage, w.errors.join('\n')).toBe('Released');
      expect(w.errors.join('\n')).toMatch(/its record is set back to the contract's: Delivered/);
      const decided = w.evm.log().filter((e) => e.commitmentId === d.id && e.type === 'judgment.decided');
      expect([primary, decided.length, decided.at(-1)!.payload['role']]).toEqual([1, 2, 'fallback']);
      expect((await w.evm.state(d.id))!.escrowState).toBe('Released');
      const read = (await (await w.world.fetch(new Request(`${w.demo.urls[0]}/v1/commitments/${d.id}`), { node: 0, origin: w.demo.urls[0]!, client: 'test' })).json()) as J;
      expect(read.notices.join(' ')).toMatch(/The chain took back this deal's last steps/);
    } finally {
      await w.demo.close().catch(() => undefined);
    }
  }, 300_000);
});
