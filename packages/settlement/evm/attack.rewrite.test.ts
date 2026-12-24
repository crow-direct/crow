import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { wholeSecond } from '@holdback/core';
import type { Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EvmSettlement } from './evm-settlement.js';
import { LiveChain } from './live.js';
import { ChainSync } from './sync.js';
import { OperatorTimeouts } from './timeouts.js';
import { evmCast, evmGenesis, EvmDeal, testActor } from './testing.js';
import { anvilAvailable, EvmWorld } from './world.js';

const root = join(import.meta.dirname, '..', '..', '..');
const ready = anvilAvailable() && existsSync(join(root, 'contracts', 'out', 'HoldbackRules.sol', 'HoldbackRules.json'));
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

describe.skipIf(!ready)(`attack.rewrite: blocks taken back (crow#1304)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  let anvil: EvmWorld;
  let chain: LiveChain;
  let skew = 0;
  const wall = () => Date.now() + skew;
  const cast = evmCast();
  let genesis: Awaited<ReturnType<typeof evmGenesis>>;
  const start = async () => {
    skew = 0;
    anvil = await EvmWorld.start(root, { blockTimeSec: 0.2, token: 'test-usdc' });
    const d = anvil.deployment;
    chain = new LiveChain({
      deployment: { chainId: anvil.chainId, fromBlock: Number(d.fromBlock), token: { address: d.token, ...anvil.tokenDomain, symbol: 'tUSDC', decimals: 6 }, escrow: d.escrow, erc3009Collector: d.erc3009Collector, multicall: d.multicall, rules: d.rules, beacon: d.beacon, expiryMarginSec: Number(anvil.expiryMargin), appliesCure: anvil.appliesCure, appliesCancel: anvil.appliesCancel },
      rpcUrls: [anvil.rpcUrl], relayerKey: testActor('attack-relayer').key, blockMs: 200, pollMs: 50, mintBatchMs: 50,
    });
    const estimate = chain.publicClient.estimateGas;
    Object.assign(chain.publicClient, { estimateGas: (a: Parameters<typeof estimate>[0]) => estimate(a).catch((e: Error) => (/gas floor exceeds the gas limit/.test(e.message) ? 1_000_000n : Promise.reject(e))) });
    for (const l of chain.lanes) await anvil.rpc('anvil_setBalance', [l.address, '0x56bc75e2d63100000']);
    genesis = await evmGenesis({ cast, token: d.token.toLowerCase(), chainId: anvil.chainId, rules: d.rules, start: wholeSecond(Date.now()), buyer: 0n });
    await chain.mint(cast.buyer.address, 10n ** 12n);
  };
  beforeAll(start, 180_000);
  afterAll(async () => { await anvil?.stop(); });

  const node = () => EvmSettlement.restore(chain, { ...genesis.genesis, simSeed: `0x${'00'.repeat(32)}` }, undefined, wall);
  const headNow = () => chain.publicClient.getBlockNumber({ cacheTime: 0 });
  const syncAt = async (s: EvmSettlement) => {
    const head = await headNow();
    return new ChainSync(s, { block: head.toString(), hash: (await chain.publicClient.getBlock({ blockNumber: head })).hash! });
  };
  const must = async (s: EvmSettlement, sub: Parameters<EvmSettlement['submit']>[0], key?: string) => {
    const r = await s.submit(sub, { via: 'op-1', ...(key ? { idempotencyKey: key } : {}) });
    if (!r.ok) throw new Error(`${r.problem.type}: ${r.problem.detail}`);
    return r;
  };
  const raw = async (hash: Hex) => anvil.rpc<Hex>('eth_getRawTransactionByHash', [hash]);
  const past = async (top: bigint) => { while ((await headNow()) <= top + 1n) await sleep(100); };
  const STEPS = ['offer', 'accept', 'agreeAndFund', 'deliver', 'decide'] as const;

  async function upTo(tag: string, snapBefore: (typeof STEPS)[number], last: (typeof STEPS)[number], quietBlocks = 0) {
    const s = await node();
    const sync = await syncAt(s);
    const deal = new EvmDeal(s, cast, genesis.club, tag);
    let snap: Hex | null = null;
    const subs: Record<string, Parameters<EvmSettlement['submit']>[0]> = {};
    const txs: Record<string, Hex> = {};
    for (const k of STEPS) {
      if (k === 'decide' && quietBlocks) { await anvil.rpc('anvil_mine', [`0x${quietBlocks.toString(16)}`]); await sync.pass(); }
      if (k === snapBefore) snap = await anvil.rpc<Hex>('evm_snapshot', []);
      subs[k] = k === 'decide' ? await deal.decide('primary', 'accept') : await deal[k]();
      const r = await must(s, subs[k]!, `${tag}/${k}`);
      const tx = r.events.map((e) => e.payload['tx']).find(Boolean) as Hex | undefined;
      if (tx) txs[k] = await raw(tx);
      if (k === last) break;
    }
    await sleep(500);
    await sync.pass();
    const top = await headNow();
    expect(await anvil.rpc<boolean>('evm_revert', [snap])).toBe(true);
    return { s, sync, deal, subs, txs, top };
  }
  async function confirm(sync: ChainSync) {
    await sync.pass();
    skew += 61_000;
    await sleep(500);
    return sync.pass();
  }

  it('attack.rewrite-then-outage: the rewrite is found on the first pass after 30 minutes without one', async () => {
    const { s, sync, deal, top } = await upTo('outage', 'decide', 'decide');
    await past(top);
    await anvil.rpc('anvil_mine', ['0x2500']);
    skew += 35 * 60_000;
    const first = await sync.pass();
    expect(first!.rewritten).toBe(true);
    expect(sync.suspected()).toBe(1);
    skew += 61_000;
    await sleep(500);
    await sync.pass();
    const shown = (await s.state(deal.id))!.escrowState;
    const held = (await s.stage(deal.id)).stage;
    expect(shown).toBe(held);
  }, 120_000);

  it('attack.rewrite-one-failed-read: a read that fails on the confirming pass does not lose the finding', async () => {
    const { s, sync, deal, top } = await upTo('failed-read', 'decide', 'decide', 1_000);
    await past(top);
    await sync.pass();
    expect(sync.suspected()).toBe(1);
    skew += 61_000;
    await sleep(500);
    const honest = chain.publicClient.getBlock;
    const cursorAt = BigInt(sync.cursor!.block);
    const chainHeadRead = (a: unknown) => ((a as { blockNumber?: bigint }).blockNumber ?? 0n) > cursorAt;
    Object.assign(chain.publicClient, { getBlock: async (a: Parameters<typeof honest>[0]) => { if (chainHeadRead(a)) throw new Error('HTTP request failed'); return honest(a); } });
    await expect(sync.pass()).rejects.toThrow(/HTTP request failed/);
    Object.assign(chain.publicClient, { getBlock: honest });
    expect(sync.suspected()).toBe(1);
    for (let i = 0; i < 3; i++) { skew += 61_000; await sleep(400); await sync.pass(); }
    const shown = (await s.state(deal.id))!.escrowState;
    const held = (await s.stage(deal.id)).stage;
    expect(shown).toBe(held);
  }, 120_000);

  it('attack.rewrite-funding: a funding the chain took back is not shown as held', async () => {
    const { s, sync, deal, subs, txs, top } = await upTo('funding', 'agreeAndFund', 'deliver');
    await past(top);
    await confirm(sync);
    const view = (await s.state(deal.id))!;
    const held = (await s.stage(deal.id)).stage;
    const again = await s.submit(subs['agreeAndFund']!, { via: 'op-1', idempotencyKey: 'again' });
    expect(again.ok && [again.replayed, again.state.escrowState]).toEqual([false, 'Held']);
    expect((await s.stage(deal.id)).stage).toBe('Held');
    const timeouts = new OperatorTimeouts(s, { via: 'op-1', key: (id, kind) => `f/${id}/${kind}`, graceMs: 0 });
    await timeouts.run();
    expect(Object.keys(txs)).toContain('agreeAndFund');
    expect(held).toBe('None');
    expect(view.escrowState).toBe('AcceptedByAdjudicator');
  }, 120_000);

  it('attack.rewrite-delivery: a delivery the chain took back can be sent again through the operator', async () => {
    const { s, sync, deal, subs, top } = await upTo('delivery', 'deliver', 'deliver');
    await past(top);
    await confirm(sync);
    const same = await s.submit(subs['deliver']!, { via: 'op-1', idempotencyKey: 'delivery/deliver' });
    expect(same.ok && same.replayed).toBe(false);
    expect([same.ok, (await s.stage(deal.id)).stage, (await s.state(deal.id))!.escrowState]).toEqual([true, 'Delivered', 'Delivered']);
  }, 120_000);

  it('attack.rewrite-accept: a signed accept the chain took back is sent again while it is still in time', async () => {
    const { s, sync, deal, subs, top } = await upTo('accept', 'decide', 'decide');
    await past(top);
    await confirm(sync);
    const view = (await s.state(deal.id))!;
    const fresh = await s.submit(subs['decide']!, { via: 'op-1', idempotencyKey: 'fresh-accept' });
    expect(view.settledAt).toBeNull();
    expect([fresh.ok, (await s.stage(deal.id)).stage]).toEqual([true, 'Released']);
  }, 120_000);

  it('attack.rewrite-behind: a final stage shown for a deal this node trails is checked too', async () => {
    const a = await node();
    const b = await node();
    const sync = await syncAt(a);
    const deal = new EvmDeal(b, cast, genesis.club, 'trailing');
    const offer = await deal.offer();
    const accept = await deal.accept();
    for (const n of [a, b]) for (const x of [offer, accept]) await must(n, x);
    await must(b, await deal.agreeAndFund());
    await must(b, await deal.deliver());
    await sleep(400);
    await sync.pass();
    const snap = await anvil.rpc<Hex>('evm_snapshot', []);
    await must(b, await deal.decide('primary', 'accept'));
    await sleep(400);
    await sync.pass();
    expect((await a.state(deal.id))!.escrowState).toBe('Released');
    const top = await headNow();
    await anvil.rpc('evm_revert', [snap]);
    await past(top);
    await sync.pass();
    for (let i = 0; i < 3; i++) { skew += 61_000; await sleep(400); await sync.pass(); }
    const shown = (await a.state(deal.id))!.escrowState;
    const held = (await a.stage(deal.id)).stage;
    expect(shown).toBe(held);
  }, 120_000);

  it('attack.rewrite-other-outcome: a release replaced by a refund shows the refund', async () => {
    const { s, sync, deal, top } = await upTo('other-outcome', 'decide', 'decide');
    const other = await node();
    const o2 = new ChainSync(other, null);
    await must(other, await deal.offer());
    await past(top);
    const now = Number((await chain.publicClient.getBlock({ blockTag: 'latest' })).timestamp);
    const due = Date.parse(deal.terms.timing.fallbackBy) / 1000 - now + 70;
    await anvil.rpc('evm_increaseTime', [Math.ceil(due)]);
    skew += due * 1000;
    await sleep(800);
    await o2.pass().catch(() => null);
    const t = new OperatorTimeouts(s, { via: 'op-1', key: (id, kind) => `o/${id}/${kind}`, graceMs: 0 });
    await sync.pass();
    skew += 61_000; await sleep(400);
    await sync.pass();
    for (let i = 0; i < 4; i++) { await t.run(); await sleep(400); }
    await sync.pass();
    expect((await s.state(deal.id))!.escrowState).toBe((await s.stage(deal.id)).stage);
  }, 120_000);

  it('attack.stage-lie: a node on another fork for a minute does not leave a paid deal shown as unpaid', async () => {
    const s = await node();
    const sync = await syncAt(s);
    const deal = new EvmDeal(s, cast, genesis.club, 'stage-lie');
    for (const k of STEPS) await must(s, k === 'decide' ? await deal.decide('primary', 'accept') : await deal[k]());
    await sleep(400);
    await sync.pass();
    await anvil.rpc('anvil_mine', ['0x500']);
    await sync.pass();
    const honest = { stage: s.stage.bind(s), getBlock: chain.publicClient.getBlock };
    Object.assign(s, { stage: async () => ({ stage: 'Delivered' }) });
    const other = `0x${'ab'.repeat(32)}` as Hex;
    Object.assign(chain.publicClient, { getBlock: async (a: Parameters<typeof honest.getBlock>[0]) => ({ ...(await honest.getBlock(a)), hash: other }) });
    await sleep(400);
    await sync.pass();
    skew += 61_000;
    await sleep(400);
    await sync.pass();
    Object.assign(s, { stage: honest.stage });
    Object.assign(chain.publicClient, { getBlock: honest.getBlock });
    const timeouts = new OperatorTimeouts(s, { via: 'op-1', key: (id, kind) => `l/${id}/${kind}`, graceMs: 0 });
    for (let i = 0; i < 4; i++) { skew += 61_000; await sleep(400); await sync.pass(); await timeouts.run(); }
    const shown = (await s.state(deal.id))!.escrowState;
    const held = (await s.stage(deal.id)).stage;
    expect(shown).toBe(held);
  }, 120_000);
});
