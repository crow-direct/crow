import { canonicalKeccak } from '@holdback/core';
import type { Hex } from 'viem';
import { LiveChain, RelayRefused, type EvmSettlement } from '@holdback/settlement/live';
import { EvmWorld } from '@holdback/settlement/evm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CSV, deploymentOf, ENV, estimateShim, lc, party, PRICE, ready, RELAYER, root, serve, sleep, untilBoth, type J } from '../test/anvil.ts';
import { MemoryStorage, PublicWorld } from './index.js';

const MARKER = 'customers of the marmalade works';

describe.skipIf(!ready)(`attack.round4: an operator with nothing else to do, on the Worker's own schedule (crow#1304)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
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
      checks: [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] }],
      timing: { offerExpiresInSec: 600, fundWithinSec: 700, deliverWithinSec: 800, judgeWithinSec: 900, fallbackWithinSec: 60, appealWindowSec: 0, appealDecideSec: 60, ...timing },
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

  it("attack.round4.schedule: passes run when nextPass() says, as the Worker's alarm does; the chain takes back the delivery and the release 40 s after it, and both are sent again", async () => {
    const after = 40_000;
    const w = await operators();
    const inner = w.world as unknown as { idlePasses: number };
    let open = true;
    try {
      const d = await held(w);
      const snapshot = await anvil.rpc<Hex>('evm_snapshot', []);
      await d.seller.deliver(d.offer.terms, new TextEncoder().encode(CSV));
      await untilBoth(d.buyer, d.id, ['Released'], 60_000);
      await w.demo.close();
      open = false;
      inner.idlePasses = 0;
      const t0 = Date.now();
      const sec = () => Math.round((Date.now() - t0) / 1000);
      const trail: string[] = [];
      let reverted = false;
      const sent = () => w.errors.some((e) => /sent the same signed message again/.test(e));
      while (Date.now() - t0 < after + 190_000 && !(sent() && (await w.evm.stage(d.id)).stage === 'Released')) {
        const next = w.world.nextPass();
        if (next === null) { trail.push(`${sec()}s no next pass`); break; }
        while (Date.now() < next) {
          if (!reverted && Date.now() - t0 >= after) { await takeBack(snapshot); reverted = true; trail.push(`${sec()}s TAKEN BACK`); }
          await sleep(Math.min(200, Math.max(1, next - Date.now())));
        }
        await w.world.work();
        trail.push(`${sec()}s pass ${(await w.evm.stage(d.id)).stage}/${(await w.evm.state(d.id))?.escrowState}`);
      }
      const log = w.errors.filter((e) => /took back|rewritten/.test(e));
      expect(log.join(' '), trail.join('\n')).toMatch(/sent the same signed message again/);
      expect(log.join(' ')).not.toMatch(/its record is set back/);
      expect([(await w.evm.stage(d.id)).stage, (await w.evm.state(d.id))!.escrowState]).toEqual(['Released', 'Released']);
    } finally {
      if (open) await w.demo.close();
    }
  }, 600_000);

  it('attack.round4.late-pass: when the next pass comes only after the minute, the lost steps are still sent before the record may go back', async () => {
    const w = await operators();
    let open = true;
    try {
      const d = await held(w);
      const snapshot = await anvil.rpc<Hex>('evm_snapshot', []);
      await d.seller.deliver(d.offer.terms, new TextEncoder().encode(CSV));
      await untilBoth(d.buyer, d.id, ['Released'], 60_000);
      await w.demo.close();
      open = false;
      await takeBack(snapshot);
      (w.world as unknown as { idlePasses: number }).idlePasses = 6;
      await w.world.work();
      expect(w.world.nextPass()! - Date.now()).toBeLessThanOrEqual(5_000);
      w.clock.ahead += 70_000;
      await sleep(500);
      await w.world.work();
      expect(w.errors.join('\n')).toMatch(/sent the same signed message again/);
      expect((await w.evm.stage(d.id)).stage).toBe('Released');
      await sleep(500);
      await w.world.work();
      expect(w.errors.join('\n')).not.toMatch(/its record is set back/);
      expect((await w.evm.state(d.id))!.escrowState).toBe('Released');
    } finally {
      if (open) await w.demo.close();
    }
  }, 300_000);

  type W = Awaited<ReturnType<typeof operators>>;
  async function lost() {
    const w = await operators();
    const d = await held(w);
    const snapshot = await anvil.rpc<Hex>('evm_snapshot', []);
    await d.seller.deliver(d.offer.terms, new TextEncoder().encode(CSV));
    await untilBoth(d.buyer, d.id, ['Released'], 60_000);
    await w.demo.close();
    await takeBack(snapshot);
    const [delivery] = (w.evm as unknown as { books: Map<Hex, { steps: Array<{ data: Hex }> }> }).books.get(d.id)!.steps.slice(1);
    return { w, id: d.id, delivery: delivery!.data };
  }
  async function drive(w: W, id: Hex, seconds: number, ends: readonly string[] = []) {
    const back = () => w.errors.some((e) => /its record is set back/.test(e));
    let at = 0;
    let backAt: number | null = null;
    while (at < seconds && !ends.includes((await w.evm.stage(id)).stage)) {
      const next = w.world.nextPass();
      if (next === null) break;
      const wait = Math.max(0, Math.ceil((next - (Date.now() + w.clock.ahead)) / 1000));
      if (wait > 0) {
        w.clock.ahead += wait * 1000;
        await anvil.rpc('evm_increaseTime', [wait]);
      }
      await sleep(450);
      await w.world.work();
      at += wait;
      if (back()) backAt ??= at;
    }
    return { stage: (await w.evm.stage(id)).stage, shown: (await w.evm.state(id))!.escrowState, backAt };
  }
  const refuses = () => new RelayRefused("test-network gas is above this node's cap; try again later");
  const silent = () => Object.assign(new Error('HTTP request failed. Status: 503'), { name: 'HttpRequestError', status: 503 });

  it.each([
    ['its own relayer refuses to send', 'send', refuses],
    ['its own relayer refuses the delivery before it is sent, and the contract the release that needs it', 'simulate', refuses],
    ['the node does not answer', 'simulate', silent],
  ] as const)('attack.round5.no-answer: for 90 s %s; nothing is set back, and the lost steps are sent once that ends', async (_, on, fault) => {
    const { w, id, delivery } = await lost();
    const honest = w.chain[on].bind(w.chain) as (a: { data: Hex }) => Promise<never>;
    Object.assign(w.chain, { [on]: async (a: { data: Hex }) => { if (a.data === delivery) throw fault(); return honest(a); } });
    expect(await drive(w, id, 90), w.errors.join('\n')).toEqual({ stage: 'Held', shown: 'Released', backAt: null });
    Object.assign(w.chain, { [on]: honest });
    expect(await drive(w, id, 300, ['Released', 'Refunded']), w.errors.join('\n')).toEqual({ stage: 'Released', shown: 'Released', backAt: null });
  }, 300_000);

  it('attack.round5.poison-call: the node fails on the one lost call for good and answers all else; after 30 minutes the record goes back, and the buyer is refunded', async () => {
    const { w, id, delivery } = await lost();
    const honest = w.chain.simulate.bind(w.chain);
    Object.assign(w.chain, { simulate: async (a: Parameters<typeof honest>[0]) => { if (a.data === delivery) throw silent(); return honest(a); } });
    const r = await drive(w, id, 3_600, ['Released', 'Refunded']);
    expect([r.stage, r.shown], w.errors.join('\n')).toEqual(['Refunded', 'Refunded']);
    expect(r.backAt).toBeGreaterThanOrEqual(1_790);
    expect(r.backAt).toBeLessThanOrEqual(1_930);
  }, 300_000);
});
