import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { wholeSecond, type Hex32, type SettlementEvent } from '@holdback/core';
import { concat, type Address, type Hex } from 'viem';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EvmSettlement, type Book } from './evm-settlement.js';
import { LiveChain } from './live.js';
import { ChainSync } from './sync.js';
import { evmCast, evmGenesis, EvmDeal, testActor } from './testing.js';
import { anvilAvailable, ANVIL_DEPLOYER_KEY, EvmWorld } from './world.js';

const root = join(import.meta.dirname, '..', '..', '..');
const ready = anvilAvailable() && existsSync(join(root, 'contracts', 'out', 'HoldbackRules.sol', 'HoldbackRules.json'));
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
type Sub = Parameters<EvmSettlement['submit']>[0];

describe.skipIf(!ready)(`a delivery the chain took back is sent until deliverBy (crow#1329)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  let anvil: EvmWorld;
  let chain: LiveChain;
  let skew = 0;
  const wall = () => Date.now() + skew;
  const cast = evmCast();
  let genesis: Awaited<ReturnType<typeof evmGenesis>>;
  beforeAll(async () => {
    anvil = await EvmWorld.start(root, { blockTimeSec: 0.2, token: 'test-usdc' });
    const d = anvil.deployment;
    chain = new LiveChain({
      deployment: { chainId: anvil.chainId, fromBlock: Number(d.fromBlock), token: { address: d.token, ...anvil.tokenDomain, symbol: 'tUSDC', decimals: 6 }, escrow: d.escrow, erc3009Collector: d.erc3009Collector, multicall: d.multicall, rules: d.rules, beacon: d.beacon, expiryMarginSec: Number(anvil.expiryMargin), appliesCure: anvil.appliesCure, appliesCancel: anvil.appliesCancel },
      rpcUrls: [anvil.rpcUrl], relayerKey: testActor('lost-relayer').key, blockMs: 200, pollMs: 50, mintBatchMs: 50,
    });
    const estimate = chain.publicClient.estimateGas;
    Object.assign(chain.publicClient, { estimateGas: (a: Parameters<typeof estimate>[0]) => estimate(a).catch((e: Error) => (/gas floor exceeds the gas limit/.test(e.message) ? 1_000_000n : Promise.reject(e))) });
    for (const l of chain.lanes) await anvil.rpc('anvil_setBalance', [l.address, '0x56bc75e2d63100000']);
    genesis = await evmGenesis({ cast, token: d.token.toLowerCase(), chainId: anvil.chainId, rules: d.rules, start: wholeSecond(Date.now()), buyer: 0n });
    await chain.mint(cast.buyer.address, 10n ** 12n);
  }, 180_000);
  afterAll(async () => { await anvil?.stop(); });
  beforeEach(async () => { skew = Number((await chain.publicClient.getBlock({ blockTag: 'latest' })).timestamp) * 1000 - Date.now(); });

  const node = () => EvmSettlement.restore(chain, { ...genesis.genesis, simSeed: `0x${'00'.repeat(32)}` }, undefined, wall);
  const headNow = () => chain.publicClient.getBlockNumber({ cacheTime: 0 });
  const syncAt = async (s: EvmSettlement) => {
    const head = await headNow();
    return new ChainSync(s, { block: head.toString(), hash: (await chain.publicClient.getBlock({ blockNumber: head })).hash! });
  };
  const must = async (s: EvmSettlement, sub: Sub) => {
    const r = await s.submit(sub, { via: 'op-1' });
    if (!r.ok) throw new Error(`${r.problem.type}: ${r.problem.detail}`);
    return r.events.map((e) => e.payload['tx']).find(Boolean) as Hex | undefined;
  };
  const past = async (top: bigint) => { while ((await headNow()) <= top + 1n) await sleep(100); };

  class Disk {
    books = new Map<Hex32, Book>();
    events: SettlementEvent[] = [];
    save(s: EvmSettlement) { const d = s.drain(); for (const [id, b] of d.books) this.books.set(id, b); this.events.push(...d.events); }
    open() { return EvmSettlement.restore(chain, { ...genesis.genesis, simSeed: `0x${'00'.repeat(32)}` }, { books: [...this.books], events: this.events, mandates: [] }, wall); }
  }
  const minute = async (sync: ChainSync) => { skew += 61_000; await sleep(400); return sync.pass(); };

  const revert = async (snap: Hex) => { const top = await headNow(); expect(await anvil.rpc<boolean>('evm_revert', [snap])).toBe(true); chain.rewritten(); await past(top); };
  const send = async (to: Address | undefined, data: Hex) => {
    const w = anvil.wallet(ANVIL_DEPLOYER_KEY);
    const hash = await w.sendTransaction({ ...(to ? { to } : {}), data, gas: 6_000_000n, account: w.account!, chain: w.chain! });
    const r = await anvil.receipt(hash);
    expect(r.status).toBe('success');
    return r;
  };
  let forwarder: Address;
  const throughAnother = async (tx: Hex) => {
    const { input } = await chain.publicClient.getTransaction({ hash: tx });
    return () => send(forwarder, concat([chain.deployment.rules, input]));
  };
  const heldDeal = async (tag: string) => {
    const s = await node();
    const sync = await syncAt(s);
    const deal = new EvmDeal(s, cast, genesis.club, tag);
    for (const k of ['offer', 'accept', 'agreeAndFund'] as const) await must(s, await deal[k]());
    await sleep(400);
    await sync.pass();
    return { s, sync, deal, snap: await anvil.rpc<Hex>('evm_snapshot', []) };
  };
  beforeAll(async () => { forwarder = (await send(undefined, '0x601c8060095f395ff35f5f601436038060145f375f5f5f3560601c5af1601a575f5ffd5b00')).contractAddress! as Address; }, 60_000);

  it('a delivery sent through another contract and lost is sent by the operator itself once the record went back to Held', async () => {
    const { s, sync, deal, snap } = await heldDeal('wallet');
    const sub = await deal.deliver();
    const foreign = await throughAnother((await must(s, sub))!);
    await revert(snap);
    const again = await anvil.rpc<Hex>('evm_snapshot', []);
    await foreign();
    await sleep(400);
    await sync.pass();
    expect([s.escrowState(deal.id)!.kind, s.lag(deal.id)]).toEqual(['Delivered', null]);
    await revert(again);
    await sync.pass();
    expect(sync.missing(0)).toEqual([deal.id]);
    expect(await s.resend(deal.id)).toEqual([]);
    await minute(sync);
    expect(s.escrowState(deal.id)!.kind).toBe('Held');
    expect(await s.redeliver(deal.id)).toMatch(/^0x/);
    await sleep(400);
    await sync.pass();
    expect([(await s.stage(deal.id)).stage, s.escrowState(deal.id)!.kind, sync.suspected()]).toEqual(['Delivered', 'Delivered', 0]);
  }, 60_000);

  it.each([
    ['the seller cancels', 'Refunded', (d: EvmDeal) => d.cancel()],
    ['both sides settle', 'Settled', (d: EvmDeal) => d.mutual(0n, false)],
  ] as const)('a delivery is lost, then %s and the chain takes that back too: the old delivery is not sent', async (_, kind, leave) => {
    const { s, sync, deal, snap } = await heldDeal(`moved-on-${kind}`);
    await must(s, await deal.deliver());
    await revert(snap);
    const again = await anvil.rpc<Hex>('evm_snapshot', []);
    await sync.pass();
    await minute(sync);
    expect(s.owedDeliveries()).toHaveLength(1);
    deal.delivery = null;
    await must(s, await leave(deal));
    expect(s.escrowState(deal.id)!.kind).toBe(kind);
    await sleep(400);
    await sync.pass();
    await revert(again);
    await sync.pass();
    await minute(sync);
    expect([s.escrowState(deal.id)!.kind, s.owedDeliveries(), await s.redeliver(deal.id)]).toEqual(['Held', [], null]);
  }, 60_000);

  it('a delivery and the settlement after it are lost together: the delivery is not sent', async () => {
    const { s, sync, deal, snap } = await heldDeal('settled-after');
    await must(s, await deal.deliver());
    await must(s, await deal.mutual(0n, false));
    await sleep(400);
    await sync.pass();
    await revert(snap);
    await sync.pass();
    await minute(sync);
    expect([s.escrowState(deal.id)!.kind, s.owedDeliveries()]).toEqual(['Held', []]);
  }, 60_000);

  it('after the record went back to Held, the operator owes the same signed delivery until deliverBy; it is sent after a restart, and owed no more once it landed', async () => {
    const { s, sync, deal, snap } = await heldDeal('set-back');
    const sub = await deal.deliver();
    await must(s, sub);
    await revert(snap);
    await sync.pass();
    await minute(sync);
    expect([s.escrowState(deal.id)!.kind, s.owedDeliveries().map((x) => x.id)]).toEqual(['Held', [deal.id]]);
    const now = skew;
    skew += Date.parse(deal.terms.timing.deliverBy) - wall();
    expect([s.owedDeliveries(), await s.redeliver(deal.id)]).toEqual([[], null]);
    skew = now;
    const disk = new Disk();
    disk.save(s);
    const b = await disk.open();
    await past(await headNow());
    const bs = new ChainSync(b, sync.cursor);
    expect(b.owedDeliveries()).toHaveLength(1);
    expect(await b.redeliver(deal.id)).toMatch(/^0x/);
    await sleep(400);
    await bs.pass();
    expect([(await b.stage(deal.id)).stage, b.escrowState(deal.id)!.kind, b.owedDeliveries(), await b.redeliver(deal.id)]).toEqual(['Delivered', 'Delivered', [], null]);
  }, 60_000);

  it('a restart while a deal is in doubt goes on from where the minute was', async () => {
    const { s, sync, deal, snap } = await heldDeal('doubt');
    await must(s, await deal.deliver());
    await revert(snap);
    await sync.pass();
    skew += 45_000;
    const disk = new Disk();
    disk.save(s);
    const b = await disk.open();
    await past(await headNow());
    const bs = new ChainSync(b, sync.cursor);
    expect(bs.missing(40_000)).toEqual([deal.id]);
    await bs.pass();
    skew += 16_000;
    await sleep(400);
    await bs.pass();
    expect([b.escrowState(deal.id)!.kind, bs.suspected()]).toEqual(['Held', 0]);
  }, 60_000);
});
