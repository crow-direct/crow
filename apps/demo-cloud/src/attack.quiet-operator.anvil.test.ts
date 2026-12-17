import { canonicalKeccak } from '@holdback/core';
import { encodeErrorResult, keccak256, type Hex } from 'viem';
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

  async function operators(receiptTimeoutMs?: number, storage = new MemoryStorage(), clock = { ahead: 0 }) {
    const deployment = { ...deploymentOf(anvil), beaconMarginSec: 29 };
    const chain = new LiveChain({ deployment, rpcUrls: [shim.url], relayerKey: RELAYER, blockMs: 200, pollMs: 100, mintBatchMs: 100, ...(receiptTimeoutMs ? { receiptTimeoutMs } : {}) });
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
  async function released(receiptTimeoutMs?: number) {
    const w = await operators(receiptTimeoutMs);
    const d = await held(w);
    const snapshot = await anvil.rpc<Hex>('evm_snapshot', []);
    await d.seller.deliver(d.offer.terms, new TextEncoder().encode(CSV));
    await untilBoth(d.buyer, d.id, ['Released'], 60_000);
    await w.demo.close();
    return { w, id: d.id, snapshot };
  }
  async function lost(receiptTimeoutMs?: number) {
    const { w, id, snapshot } = await released(receiptTimeoutMs);
    await takeBack(snapshot);
    const [delivery] = (w.evm as unknown as { books: Map<Hex, { steps: Array<{ data: Hex }> }> }).books.get(id)!.steps.slice(1);
    return { w, id, delivery: delivery!.data };
  }
  async function move(w: W, seconds: number) {
    w.clock.ahead += seconds * 1000;
    await anvil.rpc('evm_increaseTime', [seconds]);
  }
  async function drive(w: W, id: Hex, seconds: number, ends: readonly string[] = []) {
    let at = 0;
    while (at < seconds && !ends.includes((await w.evm.stage(id)).stage)) {
      const next = w.world.nextPass();
      if (next === null) break;
      const wait = Math.max(0, Math.ceil((next - (Date.now() + w.clock.ahead)) / 1000));
      if (wait > 0) await move(w, wait);
      await sleep(450);
      await w.world.work();
      at += wait;
    }
    return { at, stage: (await w.evm.stage(id)).stage, shown: (await w.evm.state(id))!.escrowState, setBack: w.errors.some((e) => /its record is set back/.test(e)) };
  }

  it("attack.round4.schedule: passes run when nextPass() says, as the Worker's alarm does; the chain takes back the delivery and the release 40 s after it, and both are sent again", async () => {
    const { w, id, snapshot } = await released();
    (w.world as unknown as { idlePasses: number }).idlePasses = 0;
    expect((await drive(w, id, 40)).shown).toBe('Released');
    await takeBack(snapshot);
    const behind = Math.ceil((Date.now() + w.clock.ahead) / 1000) - Number((await anvil.publicClient.getBlock()).timestamp);
    if (behind > 0) await anvil.rpc('evm_increaseTime', [behind]);
    const r = await drive(w, id, 260, ['Released']);
    expect(r, w.errors.join('\n')).toMatchObject({ stage: 'Released', shown: 'Released', setBack: false });
    expect(r.at).toBeLessThanOrEqual(75);
    expect(w.errors.join('\n')).toMatch(/took back 2 steps of 0x[0-9a-f]+; this operator sent the same signed message again/);
  }, 300_000);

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
    await drive(w, id, 15);
    await move(w, 55);
    expect(await drive(w, id, 20), w.errors.join('\n')).toMatchObject({ stage: 'Held', shown: 'Released', setBack: false });
    Object.assign(w.chain, { [on]: honest });
    expect(await drive(w, id, 300, ['Released', 'Refunded']), w.errors.join('\n')).toMatchObject({ stage: 'Released', shown: 'Released', setBack: false });
  }, 300_000);

  const replaced = (o: object, over: object) => {
    const was = Object.fromEntries(Object.keys(over).map((k) => [k, (o as Record<string, unknown>)[k]]));
    Object.assign(o, over);
    return async () => void Object.assign(o, was);
  };

  it.each([
    ['every relayer lane is out of test ETH', undefined, async (w: W) => {
      const was = await Promise.all(w.chain.lanes.map(async (l) => [l.address, await anvil.publicClient.getBalance({ address: l.address })] as const));
      for (const [a] of was) await anvil.rpc('anvil_setBalance', [a, '0x0']);
      return async () => { for (const [a, b] of was) await anvil.rpc('anvil_setBalance', [a, `0x${b.toString(16)}`]); };
    }],
    ['the node takes the transaction and never lands it', 2_000, async (w: W) => replaced(w.chain.publicClient, { sendRawTransaction: async (a: { serializedTransaction: Hex }) => keccak256(a.serializedTransaction) })],
    ['the node refuses the raw transaction as underpriced', undefined, async (w: W) => replaced(w.chain.publicClient, { sendRawTransaction: async () => { throw Object.assign(new Error('replacement transaction underpriced'), { code: -32000 }); } })],
    ['a node still on the old blocks answers WrongStage three times and then nothing', undefined, async (w: W) => {
      const data = encodeErrorResult({ abi: w.chain.abis.rules, errorName: 'WrongStage', args: [0] });
      let asked = 0;
      return replaced(w.chain, { simulate: async () => { throw ++asked <= 6 ? Object.assign(new Error('execution reverted: WrongStage'), { code: 3, data }) : silent(); } });
    }],
  ] as const)('attack.round6.no-answer: for 90 s %s; nothing is set back, and the lost steps are sent once that ends', async (_, receiptTimeoutMs, fault) => {
    const { w, id } = await lost(receiptTimeoutMs);
    const cure = await fault(w);
    await drive(w, id, 25);
    await move(w, 45);
    expect(await drive(w, id, 20), w.errors.join('\n')).toMatchObject({ stage: 'Held', shown: 'Released', setBack: false });
    await cure();
    expect(await drive(w, id, 300, ['Released', 'Refunded']), w.errors.join('\n')).toMatchObject({ stage: 'Released', shown: 'Released', setBack: false });
  }, 300_000);

  it('attack.round6.reverts: a resend that lands and reverts costs gas, so each step is sent three times at most; then the record goes back', async () => {
    const { w, id } = await lost();
    const sends: Hex[] = [];
    await replaced(w.chain, { send: async (a: { data: Hex }) => ({ status: 'reverted', hash: keccak256(`0x${(10 + sends.push(a.data)).toString(16)}00`) }) });
    expect(await drive(w, id, 50), w.errors.join('\n')).toMatchObject({ stage: 'Held', shown: 'Released', setBack: false });
    const each = () => [...new Set(sends)].map((d) => sends.filter((x) => x === d).length);
    expect(each()).toEqual([3, 3]);
    expect(await drive(w, id, 30), w.errors.join('\n')).toMatchObject({ stage: 'Held', setBack: true });
    expect(each()).toEqual([3, 3]);
  }, 300_000);

  it('attack.round5.poison-call: the node fails on the one lost call for good and answers all else; after 30 minutes the record goes back, and the buyer is refunded', async () => {
    const { w, id, delivery } = await lost();
    const honest = w.chain.simulate.bind(w.chain);
    Object.assign(w.chain, { simulate: async (a: Parameters<typeof honest>[0]) => { if (a.data === delivery) throw silent(); return honest(a); } });
    expect(await drive(w, id, 60), w.errors.join('\n')).toMatchObject({ stage: 'Held', shown: 'Released', setBack: false });
    await move(w, 1_600);
    expect(await drive(w, id, 60), w.errors.join('\n')).toMatchObject({ stage: 'Held', shown: 'Released', setBack: false });
    await move(w, 60);
    expect(await drive(w, id, 600, ['Released', 'Refunded']), w.errors.join('\n')).toMatchObject({ stage: 'Refunded', shown: 'Refunded', setBack: true });
  }, 300_000);
});
