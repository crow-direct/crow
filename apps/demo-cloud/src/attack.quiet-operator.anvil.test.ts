import { canonicalKeccak } from '@holdback/core';
import { encodeErrorResult, keccak256, parseTransaction, type Hex } from 'viem';
import { LiveChain, NotMined, RelayRefused, type EvmSettlement } from '@holdback/settlement/live';
import { EvmWorld } from '@holdback/settlement/evm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CSV, deploymentOf, ENV, estimateShim, host, lc, party, PRICE, ready, RELAYER, root, serve, sleep, untilBoth, type J } from '../test/anvil.ts';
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

  async function operators(receiptTimeoutMs?: number, storage = new MemoryStorage(), clock = { ahead: 0 }, start: typeof serve = serve) {
    const deployment = { ...deploymentOf(anvil), beaconMarginSec: 29 };
    const chain = new LiveChain({ deployment, rpcUrls: [shim.url], relayerKey: RELAYER, blockMs: 200, pollMs: 100, mintBatchMs: 100, ...(receiptTimeoutMs ? { receiptTimeoutMs } : {}) });
    const errors: string[] = [];
    const world = await PublicWorld.open({ storage, env: ENV, live: { chain, beacon: 'sim' }, minWindowSec: 5, faucetPerClient: 100, now: () => Date.now() + clock.ahead, onError: (e) => errors.push(e.message) });
    await anvil.fresh(canonicalKeccak({ sim: 'holdback/demo-cloud/v1', start: (await storage.get<{ start: string }>('meta'))!.start }));
    const demo = await start(world);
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
  async function released(receiptTimeoutMs?: number, timing: Record<string, number> = {}) {
    const w = await operators(receiptTimeoutMs);
    const d = await held(w, timing);
    const snapshot = await anvil.rpc<Hex>('evm_snapshot', []);
    await d.seller.deliver(d.offer.terms, new TextEncoder().encode(CSV));
    await untilBoth(d.buyer, d.id, ['Released'], 60_000);
    await w.demo.close();
    return { w, id: d.id, snapshot };
  }
  async function lost(receiptTimeoutMs?: number, timing: Record<string, number> = {}) {
    const { w, id, snapshot } = await released(receiptTimeoutMs, timing);
    await takeBack(snapshot);
    const [delivery] = (w.evm as unknown as { books: Map<Hex, { steps: Array<{ data: Hex }> }> }).books.get(id)!.steps.slice(1);
    return { w, id, delivery: delivery!.data };
  }
  async function move(w: W, seconds: number) {
    w.clock.ahead += seconds * 1000;
    await anvil.rpc('evm_increaseTime', [seconds]);
  }
  async function drive(w: W, id: Hex, seconds: number, ends: readonly string[] = [], before?: (idleSec: number) => Promise<void>) {
    let at = 0;
    while (at < seconds && !ends.includes((await w.evm.stage(id)).stage)) {
      const next = w.world.nextPass();
      if (next === null) break;
      const wait = Math.max(0, Math.ceil((next - (Date.now() + w.clock.ahead)) / 1000));
      if (wait > 0) await move(w, wait);
      await sleep(450);
      await before?.(wait);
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

  const relayerOf = async (w: W) => ((await (await w.world.fetch(new Request('http://relayer.test/.well-known/holdback.json'), { node: 0, origin: 'http://relayer.test', client: 'relayer-test' })).json()) as J).demo.relayer;

  async function rebuild(w: W, fault: (w: W) => void) {
    w.chain = new LiveChain({ deployment: w.deployment, rpcUrls: [shim.url], relayerKey: RELAYER, blockMs: 200, pollMs: 100, mintBatchMs: 100 });
    w.world = await PublicWorld.open({ storage: w.storage, env: ENV, live: { chain: w.chain, beacon: 'sim' }, minWindowSec: 5, faucetPerClient: 100, now: () => Date.now() + w.clock.ahead, onError: (e) => w.errors.push(e.message) });
    w.evm = w.world.chain as EvmSettlement;
    fault(w);
  }
  const manyHours = { deliverWithinSec: 9_000, judgeWithinSec: 1_800, fallbackWithinSec: 600 };

  it('lost.35-minutes (crow#1329): every resend fails for 35 minutes with hours left to deliver, and the World is rebuilt from storage after each 10 s without a pass, as on Cloudflare; discovery names the deal from 5 minutes on, and the deal is still paid', async () => {
    const { w, id } = await lost(undefined, manyHours);
    let down = true;
    let rebuilt = 0;
    const cut = ({ chain }: W) => {
      const honest = chain.simulate.bind(chain);
      Object.assign(chain, { simulate: async (a: Parameters<typeof honest>[0]) => { if (down) throw silent(); return honest(a); } });
    };
    cut(w);
    const idle = async (sec: number) => { if (sec >= 10) { rebuilt++; await rebuild(w, cut); } };
    const run = (seconds: number, ends: readonly string[] = []) => drive(w, id, seconds, ends, idle);
    const named = [{ commitmentId: id, since: expect.stringMatching(/Z$/), error: 'the node gives no usable answer' }];
    await run(150);
    expect((await relayerOf(w)).failing).toBeUndefined();
    await run(200);
    expect((await relayerOf(w)).failing).toEqual(named);
    await move(w, 1_500);
    await idle(1_500);
    expect((await relayerOf(w)).failing).toEqual(named);
    expect(await run(270), w.errors.join('\n')).toMatchObject({ stage: 'Held', shown: 'Held', setBack: true });
    await idle(60);
    expect((await relayerOf(w)).failing).toEqual(named);
    expect(rebuilt).toBeGreaterThan(5);
    down = false;
    expect(await run(900, ['Released', 'Refunded']), w.errors.join('\n')).toMatchObject({ stage: 'Released' });
    expect(w.errors.join('\n')).toMatch(/this operator sent the same signed delivery again: 0x/);
    await run(10);
    expect((await relayerOf(w)).failing).toBeUndefined();
  }, 300_000);

  it('lost.refused-later (crow#1329): the node is silent for 3 minutes, then the contract refuses; the refusals count although the World is rebuilt before every pass, and the record goes back', async () => {
    const { w, id } = await lost(undefined, manyHours);
    const refusal = Object.assign(new Error('execution reverted: WrongStage'), { code: 3, data: encodeErrorResult({ abi: w.chain.abis.rules, errorName: 'WrongStage', args: [0] }) });
    let answer: Error = silent();
    const fault = (x: W) => {
      Object.assign(x.chain, { simulate: async () => { throw answer; } });
      Object.assign(x.evm, { refusedFree: async () => undefined });
    };
    fault(w);
    const run = () => drive(w, id, 60, [], () => rebuild(w, fault));
    expect(await run(), w.errors.join('\n')).toMatchObject({ setBack: false });
    await move(w, 120);
    answer = refusal;
    expect(await run(), w.errors.join('\n')).toMatchObject({ stage: 'Held', setBack: true });
  }, 300_000);

  it('attack.round7.one-stale: after a minute without an answer, one pass in which a node still on the old blocks answers WrongStage sets nothing back', async () => {
    const { w, id } = await lost();
    const steps = new Set((w.evm as unknown as { books: Map<Hex, { steps: Array<{ data: Hex }> }> }).books.get(id)!.steps.map((x) => x.data));
    const pc = w.chain.publicClient;
    const honest = { simulate: w.chain.simulate.bind(w.chain), call: pc.call };
    const stale = Object.assign(new Error('execution reverted: WrongStage'), { code: 3, data: encodeErrorResult({ abi: w.chain.abis.rules, errorName: 'WrongStage', args: [0] }) });
    let says: () => Error | null = silent;
    Object.assign(w.chain, { simulate: async (a: Parameters<typeof honest.simulate>[0]) => { const e = says(); if (e) throw e; return honest.simulate(a); } });
    Object.assign(pc, { call: async (a: { data?: Hex }) => { const e = a.data && steps.has(a.data) ? says() : null; if (e) throw e; return honest.call(a as never); } });
    await drive(w, id, 15);
    await move(w, 55);
    await drive(w, id, 1);
    const tries = () => w.errors.filter((e) => /sending it again failed: execution reverted: WrongStage/.test(e)).length;
    says = () => stale;
    for (let i = 0; i < 3 && tries() === 0; i++) await drive(w, id, 1);
    says = () => null;
    expect(tries()).toBe(1);
    expect(await drive(w, id, 300, ['Released', 'Refunded']), w.errors.join('\n')).toMatchObject({ stage: 'Released', shown: 'Released', setBack: false });
  }, 300_000);

  it('attack.round7.two-refusals: two passes in a row in which the contract refuses the lost steps do set the record back', async () => {
    const { w, id } = await lost();
    const stale = Object.assign(new Error('execution reverted: WrongStage'), { code: 3, data: encodeErrorResult({ abi: w.chain.abis.rules, errorName: 'WrongStage', args: [0] }) });
    const honest = w.chain.publicClient.call;
    const steps = new Set((w.evm as unknown as { books: Map<Hex, { steps: Array<{ data: Hex }> }> }).books.get(id)!.steps.map((x) => x.data));
    Object.assign(w.chain, { simulate: async () => { throw stale; } });
    Object.assign(w.chain.publicClient, { call: async (a: { data?: Hex }) => { if (a.data && steps.has(a.data)) throw stale; return honest(a as never); } });
    await drive(w, id, 15);
    await move(w, 45);
    expect(await drive(w, id, 20), w.errors.join('\n')).toMatchObject({ stage: 'Held', setBack: true });
  }, 300_000);

  it.each([1, 5])('attack.round7.stuck: with %i deals whose resend never lands, another deal is decided and a third is refunded on time, before any resend is waited for', async (n) => {
    const w = await operators(3_000, undefined, undefined, host);
    const server = w.demo as Awaited<ReturnType<typeof host>>;
    const long = { deliverWithinSec: 9_000, judgeWithinSec: 1_800, fallbackWithinSec: 600 };
    try {
      const stuck: Array<Awaited<ReturnType<typeof held>>> = [];
      for (let i = 0; i < n; i++) stuck.push(await held(w, long));
      const decided = await held(w, long);
      const due = await held(w);
      const snapshot = await anvil.rpc<Hex>('evm_snapshot', []);
      for (const d of stuck) await d.seller.deliver(d.offer.terms, new TextEncoder().encode(CSV));
      for (const d of stuck) await untilBoth(d.buyer, d.id, ['Released'], 60_000);
      await server.pause();
      const books = (w.evm as unknown as { books: Map<Hex, { steps: Array<{ data: Hex }> }> }).books;
      const owner = new Map(stuck.flatMap((d) => books.get(d.id)!.steps.slice(1).map((x) => [x.data, d.id] as const)));
      await takeBack(snapshot);
      const stage = async (id: Hex) => (await w.evm.stage(id)).stage;
      const waited: Array<{ id: Hex; decided: string; due: string }> = [];
      const pc = w.chain.publicClient;
      const honest = pc.sendRawTransaction;
      Object.assign(pc, { sendRawTransaction: async (a: { serializedTransaction: Hex }) => {
        const id = owner.get(parseTransaction(a.serializedTransaction as never).data ?? '0x');
        if (!id) return honest(a as never);
        if (waited.at(-1)?.id !== id) waited.push({ id, decided: await stage(decided.id), due: await stage(due.id) });
        return keccak256(a.serializedTransaction);
      } });
      await w.world.work();
      expect(waited).toEqual([]);
      await decided.seller.deliver(decided.offer.terms, new TextEncoder().encode(CSV));
      await move(w, 870);
      await sleep(500);
      for (let i = 1; i <= n; i++) {
        const from = performance.now();
        await w.world.work();
        expect(waited.length, w.errors.join('\n')).toBe(i);
        expect(performance.now() - from).toBeLessThan(12_000);
        await sleep(300);
      }
      expect(waited.map((x) => [x.decided, x.due])).toEqual(waited.map(() => ['Released', 'Refunded']));
      expect(new Set(waited.map((x) => x.id)).size).toBe(n);
      Object.assign(pc, { sendRawTransaction: honest });
      for (let i = 0; i < 2 * n + 2 && (await Promise.all(stuck.map((d) => stage(d.id)))).some((x) => x !== 'Released'); i++) {
        await move(w, 5);
        await sleep(300);
        await w.world.work();
      }
      expect(await Promise.all(stuck.map((d) => stage(d.id))), w.errors.join('\n')).toEqual(stuck.map(() => 'Released'));
      expect(w.errors.filter((e) => /its record is set back|landed and reverted/.test(e))).toEqual([]);
    } finally {
      await w.demo.close();
    }
  }, 300_000);

  async function lagWorld() {
    const w = await operators();
    await w.demo.close();
    const via = { node: 0 as const, origin: 'http://lag.test', client: 'lag' };
    const lagOf = async (world: PublicWorld, path = '/v1/status') => ((await (await world.fetch(new Request(`http://lag.test${path}`), via)).json()) as J).head.lagSec as number;
    const pass = async () => {
      await sleep(400);
      await w.world.work();
    };
    const pc = w.chain.publicClient;
    const honest = pc.getBlockNumber.bind(pc);
    const cursor = () => BigInt((w.world as unknown as { live: { sync: { cursor: { block: string } } } }).live.sync.cursor.block);
    await pass();
    expect([await lagOf(w.world), await lagOf(w.world, '/.well-known/holdback.json')]).toEqual([expect.any(Number), expect.any(Number)]);
    expect(Math.max(await lagOf(w.world), await lagOf(w.world, '/.well-known/holdback.json'))).toBeLessThanOrEqual(3);
    return { w, lag: () => lagOf(w.world), lagOf, pass, pc, honest, cursor };
  }

  it.each([
    ['the node freezes its head', (x: Awaited<ReturnType<typeof lagWorld>>) => { const at = x.cursor(); Object.assign(x.pc, { getBlockNumber: async () => at }); }],
    ['the node trails by 3 blocks', (x: Awaited<ReturnType<typeof lagWorld>>) => { const at = x.cursor() - 3n; Object.assign(x.pc, { getBlockNumber: async () => at }); }],
    ['the node fails every read', (x: Awaited<ReturnType<typeof lagWorld>>) => { Object.assign(x.pc, { getBlockNumber: async () => { throw silent(); } }); }],
  ] as const)('head.lagSec (crow#1376): %s for 600 s; the lag shows it, and drops once the node is honest again', async (_, fault) => {
    const x = await lagWorld();
    fault(x);
    await move(x.w, 600);
    await x.pass();
    await x.pass();
    expect(await x.lag()).toBeGreaterThanOrEqual(599);
    Object.assign(x.pc, { getBlockNumber: x.honest });
    await x.pass();
    expect(await x.lag()).toBeLessThanOrEqual(3);
  }, 300_000);

  it('head.lagSec (crow#1376): a pass that takes 300 s shows its own length; no pass for 120 s shows 120 s', async () => {
    const x = await lagWorld();
    let slow = true;
    Object.assign(x.pc, { getBlockNumber: async (a?: object) => {
      const n = await x.honest(a as never);
      if (slow) {
        slow = false;
        await move(x.w, 300);
      }
      return n;
    } });
    await x.pass();
    Object.assign(x.pc, { getBlockNumber: x.honest });
    expect(await x.lag()).toBeGreaterThanOrEqual(295);
    await x.pass();
    expect(await x.lag()).toBeLessThanOrEqual(3);
    await move(x.w, 120);
    expect(await x.lag()).toBeGreaterThanOrEqual(119);
  }, 300_000);

  it('head.lagSec (crow#1376): right after a restart, the lag is the age of the newest block read before it', async () => {
    const x = await lagWorld();
    await move(x.w, 900);
    const chain = new LiveChain({ deployment: x.w.deployment, rpcUrls: [shim.url], relayerKey: RELAYER, blockMs: 200, pollMs: 100, mintBatchMs: 100 });
    const reopened = await PublicWorld.open({ storage: x.w.storage, env: ENV, live: { chain, beacon: 'sim' }, minWindowSec: 5, faucetPerClient: 100, now: () => Date.now() + x.w.clock.ahead, onError: () => undefined });
    expect(await x.lagOf(reopened)).toBeGreaterThanOrEqual(899);
  }, 300_000);

  it('attack.round8.top-up: every relayer lane is below its floor and its top-up never lands; a deal is decided and another refunded on time in the same pass, the next pass waits for nothing, and each lane is filled once', async () => {
    const w = await operators(undefined, undefined, undefined, host);
    const server = w.demo as Awaited<ReturnType<typeof host>>;
    try {
      const decided = await held(w, { deliverWithinSec: 9_000, judgeWithinSec: 1_800, fallbackWithinSec: 600 });
      const due = await held(w);
      await server.pause();
      const [funding, ...lanes] = w.chain.lanes.map((l) => l.address);
      for (const a of lanes) await anvil.rpc('anvil_setBalance', [a, `0x${(2n * 10n ** 16n).toString(16)}`]);
      const used = () => anvil.publicClient.getTransactionCount({ address: funding! });
      const before = await used();
      const pc = w.chain.publicClient;
      const honest = pc.sendRawTransaction;
      const end = await replaced(pc, { sendRawTransaction: async (a: { serializedTransaction: Hex }) => (parseTransaction(a.serializedTransaction as never).value ? keccak256(a.serializedTransaction) : honest(a as never)) });
      await decided.seller.deliver(decided.offer.terms, new TextEncoder().encode(CSV));
      await move(w, 870);
      await sleep(500);
      const passMs = async () => {
        const from = performance.now();
        await w.world.work();
        return performance.now() - from;
      };
      expect(await passMs()).toBeLessThan(40_000);
      expect([(await w.evm.stage(decided.id)).stage, (await w.evm.stage(due.id)).stage], w.errors.join('\n')).toEqual(['Released', 'Refunded']);
      await move(w, 61);
      expect(await passMs()).toBeLessThan(8_000);
      expect(await used()).toBe(before);
      await end();
      const filled = async () => (await Promise.all(lanes.map((a) => anvil.publicClient.getBalance({ address: a })))).every((b) => b > 10n ** 17n);
      for (let i = 0; i < 60 && !(await filled()); i++) await sleep(500);
      expect([await filled(), await used()]).toEqual([true, before + 3]);
      const relayer = w.chain as unknown as { fills: Map<string, unknown> };
      for (let i = 0; i < 100 && relayer.fills.size > 0; i++) await sleep(100);
      expect(relayer.fills.size).toBe(0);
      await move(w, 61);
      w.errors.length = 0;
      await w.world.work();
      expect([w.errors, await used()]).toEqual([[], before + 3]);
    } finally {
      await w.demo.close();
    }
  }, 300_000);

  it('attack.round8.not-in-a-row: after a minute, a refusal, then no answer, then another refusal are not two in a row; nothing is set back', async () => {
    const { w, id } = await lost();
    const steps = new Set((w.evm as unknown as { books: Map<Hex, { steps: Array<{ data: Hex }> }> }).books.get(id)!.steps.map((x) => x.data));
    const pc = w.chain.publicClient;
    const honest = { simulate: w.chain.simulate.bind(w.chain), call: pc.call };
    const stale = Object.assign(new Error('execution reverted: WrongStage'), { code: 3, data: encodeErrorResult({ abi: w.chain.abis.rules, errorName: 'WrongStage', args: [0] }) });
    let says: () => Error | null = silent;
    Object.assign(w.chain, { simulate: async (a: Parameters<typeof honest.simulate>[0]) => { const e = says(); if (e) throw e; return honest.simulate(a); } });
    Object.assign(pc, { call: async (a: { data?: Hex }) => { const e = a.data && steps.has(a.data) ? says() : null; if (e) throw e; return honest.call(a as never); } });
    await drive(w, id, 15);
    await move(w, 55);
    await drive(w, id, 1);
    const answers = () => w.errors.flatMap((e) => /sending it again failed: (execution reverted: WrongStage|HTTP request failed)/.exec(e)?.[1]?.slice(0, 4) ?? []);
    const before = answers().length;
    for (const next of [() => stale, silent, () => stale]) {
      says = next;
      const had = answers().length;
      for (let i = 0; i < 3 && answers().length === had; i++) await drive(w, id, 1);
      expect(answers().length).toBe(had + 1);
    }
    expect(answers().slice(before)).toEqual(['exec', 'HTTP', 'exec']);
    says = () => null;
    expect(await drive(w, id, 300, ['Released', 'Refunded']), w.errors.join('\n')).toMatchObject({ stage: 'Released', shown: 'Released', setBack: false });
  }, 300_000);

  it.each([
    ['delivery', { deliverWithinSec: 9_000, judgeWithinSec: 1_800, fallbackWithinSec: 600 }, { deliverWithinSec: 200, judgeWithinSec: 3_000, fallbackWithinSec: 600, offerExpiresInSec: 120, fundWithinSec: 130 }],
    ['decision', { deliverWithinSec: 200, judgeWithinSec: 9_000, fallbackWithinSec: 600, offerExpiresInSec: 120, fundWithinSec: 130 }, { deliverWithinSec: 260, judgeWithinSec: 60, fallbackWithinSec: 600, offerExpiresInSec: 120, fundWithinSec: 130 }],
  ] as const)('attack.round8.turns: six deals whose lost %s never lands came first; the healthy one with the nearest deadline is sent before any of them is waited for', async (lose, far, near) => {
    const w = await operators(1_500, undefined, undefined, host);
    const server = w.demo as Awaited<ReturnType<typeof host>>;
    try {
      const stuck: Array<Awaited<ReturnType<typeof held>>> = [];
      for (let i = 0; i < 6; i++) stuck.push(await held(w, far));
      const healthy = await held(w, near);
      const all = [...stuck, healthy];
      const stage = async (id: Hex) => (await w.evm.stage(id)).stage;
      const deliver = async () => { for (const d of all) await d.seller.deliver(d.offer.terms, new TextEncoder().encode(CSV)); };
      await server.pause();
      if (lose === 'decision') await deliver();
      const snapshot = await anvil.rpc<Hex>('evm_snapshot', []);
      if (lose === 'delivery') await deliver();
      for (let i = 0; i < 10 && (await Promise.all(all.map((d) => stage(d.id)))).some((x) => x !== 'Released'); i++) await w.world.work();
      expect(await Promise.all(all.map((d) => stage(d.id)))).toEqual(all.map(() => 'Released'));
      const books = (w.evm as unknown as { books: Map<Hex, { steps: Array<{ data: Hex }> }> }).books;
      const owner = new Map(stuck.flatMap((d) => books.get(d.id)!.steps.slice(1).map((x) => [x.data, d.id] as const)));
      await takeBack(snapshot);
      expect(await stage(healthy.id)).toBe(lose === 'delivery' ? 'Held' : 'Delivered');
      const waited: Array<{ id: Hex; healthy: string }> = [];
      const pc = w.chain.publicClient;
      const honest = pc.sendRawTransaction;
      Object.assign(pc, { sendRawTransaction: async (a: { serializedTransaction: Hex }) => {
        const id = owner.get(parseTransaction(a.serializedTransaction as never).data ?? '0x');
        if (!id) return honest(a as never);
        if (waited.at(-1)?.id !== id) waited.push({ id, healthy: await stage(healthy.id) });
        return keccak256(a.serializedTransaction);
      } });
      for (let i = 0; i < 12 && waited.length < 7; i++) {
        await w.world.work();
        await move(w, 5);
        await sleep(300);
      }
      expect(waited.map((x) => x.healthy), w.errors.join('\n')).toEqual(waited.map(() => 'Released'));
      expect(new Set(waited.slice(0, 6).map((x) => x.id)).size).toBe(6);
    } finally {
      await w.demo.close();
    }
  }, 300_000);

  async function turnsOf(arrivals: (pass: number) => number) {
    const w = await operators();
    await w.demo.close();
    const world = w.world as unknown as { live: { sync: object; evm: object }; resendMissing(l: unknown): Promise<void> };
    const idOf = (i: number) => keccak256(`0x${(1_000 + i).toString(16).padStart(4, '0')}`);
    const missing: Hex[] = [];
    const tried: Hex[] = [];
    await replaced(world.live.sync, { missing: () => [...missing] });
    await replaced(world.live.evm, {
      lostStepDueBy: async (id: Hex) => 1_000_000 - missing.indexOf(id),
      resend: async (id: Hex) => { tried.push(id); throw new NotMined('it never lands'); },
    });
    for (let pass = 0; pass < 60; pass++) {
      for (let i = arrivals(pass); i > 0; i--) missing.push(idOf(missing.length));
      await world.resendMissing(world.live);
      expect(tried.length).toBe(pass + 1);
    }
    return { missing, tried, count: (id: Hex) => tried.filter((x) => x === id).length };
  }

  it('attack.round8.stream: each pass brings a new stuck deal with a nearer deadline; the first one still gets its turn again and again', async () => {
    const { missing, count } = await turnsOf((pass) => (pass === 0 ? 2 : 1));
    expect(count(missing[0]!)).toBeGreaterThanOrEqual(3);
    expect(missing.slice(-30).filter((id) => count(id) > 0).length).toBeGreaterThanOrEqual(15);
  }, 120_000);

  it('attack.round8.fewest: three stuck deals, one with the nearest deadline; the turns go round, so each gets as many', async () => {
    const { missing, count } = await turnsOf((pass) => (pass === 0 ? 3 : 0));
    expect(missing.map(count)).toEqual([20, 20, 20]);
  }, 120_000);
});
