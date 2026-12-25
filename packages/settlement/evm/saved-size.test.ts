import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { wholeSecond, type Hex32, type SettlementEvent } from '@holdback/core';
import type { Hex } from 'viem';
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

describe.skipIf(!ready)(`the saved deal has a bound in size (crow#1322)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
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
      rpcUrls: [anvil.rpcUrl], relayerKey: testActor('size-relayer').key, blockMs: 200, pollMs: 50, mintBatchMs: 50,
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

  const cycle = async (s: EvmSettlement, deal: EvmDeal) => {
    await must(s, await deal.decide('primary', 'cure'));
    skew += 1_000;
    await must(s, await deal.deliver());
  };
  const PAD = '00'.repeat(120_000);
  const books = (s: EvmSettlement) => (s as unknown as { books: Map<Hex32, Book> }).books;
  const sizeOf = (x: unknown) => JSON.stringify(x ?? null).length;
  const padded = async (tx: Hex) => {
    const { to, input } = await chain.publicClient.getTransaction({ hash: tx });
    return { input, to: to!, send: async () => {
      const w = anvil.wallet(ANVIL_DEPLOYER_KEY);
      const hash = await w.sendTransaction({ to: to!, data: `${input}${PAD}`, gas: 6_000_000n, account: w.account!, chain: w.chain! });
      await sleep(800);
      expect((await chain.publicClient.getTransactionReceipt({ hash })).status).toBe('success');
    } };
  };
  const revert = async (snap: Hex) => { const top = await headNow(); expect(await anvil.rpc<boolean>('evm_revert', [snap])).toBe(true); chain.rewritten(); await past(top); };

  it('a delivery sent with 120 kB of padding adds no more than its call, and is sent again without the padding', async () => {
    const s = await node();
    const sync = await syncAt(s);
    const deal = new EvmDeal(s, cast, genesis.club, 'padded');
    for (const k of ['offer', 'accept', 'agreeAndFund'] as const) await must(s, await deal[k]());
    await sleep(400);
    await sync.pass();
    const before = await anvil.rpc<Hex>('evm_snapshot', []);
    const plain = await padded((await must(s, await deal.deliver()))!);
    const usual = sizeOf(books(s).get(deal.id));
    await revert(before);
    const again = await anvil.rpc<Hex>('evm_snapshot', []);
    await plain.send();
    await sync.pass();
    const book = books(s).get(deal.id)!;
    expect([(await s.state(deal.id))!.escrowState, book.steps!.at(-1)!.data]).toEqual(['Delivered', plain.input]);
    expect(sizeOf(book)).toBeLessThan(usual + 1_000);
    await revert(again);
    await sync.pass();
    expect(await s.resend(deal.id)).toHaveLength(1);
    await sleep(400);
    await sync.pass();
    expect([(await s.stage(deal.id)).stage, sync.suspected()]).toEqual(['Delivered', 0]);
  }, 120_000);

  it('ten returns, each with a delivery padded by 120 kB, stay far under the 2 MB one stored row holds', async () => {
    const s = await node();
    const sync = await syncAt(s);
    const deal = new EvmDeal(s, cast, genesis.club, 'padded-often');
    for (const k of ['offer', 'accept', 'agreeAndFund', 'deliver'] as const) await must(s, await deal[k]());
    for (let i = 0; i < 10; i++) {
      await must(s, await deal.decide('primary', 'cure'));
      skew += 1_000;
      const snap = await anvil.rpc<Hex>('evm_snapshot', []);
      const plain = await padded((await must(s, await deal.deliver()))!);
      await revert(snap);
      await plain.send();
      await sync.pass();
    }
    const book = books(s).get(deal.id)!;
    expect([s.escrowState(deal.id)!.kind, s.lag(deal.id), book.steps!.filter((x) => x.data?.includes('00'.repeat(2_000))).length]).toEqual(['Delivered', null, 0]);
    expect(sizeOf(book)).toBeLessThan(200_000);
  }, 120_000);

  it('a padded delivery this node never saw is saved without the padding, and joins once the seller posts it', async () => {
    const s = await node();
    const disk = new Disk();
    const deal = new EvmDeal(s, cast, genesis.club, 'padded-stranger');
    for (const k of ['offer', 'accept', 'agreeAndFund'] as const) await must(s, await deal[k]());
    disk.save(s);
    const other = await disk.open();
    const sync = await syncAt(other);
    const snap = await anvil.rpc<Hex>('evm_snapshot', []);
    const sub = await deal.deliver();
    const plain = await padded((await must(s, sub))!);
    await revert(snap);
    await plain.send();
    await sync.pass();
    expect(other.waitsForDelivery(deal.id)).toBe(true);
    expect(sizeOf(books(other).get(deal.id))).toBeLessThan(40_000);
    expect((await other.submit(sub, { via: 'op-1' })).ok).toBe(true);
    expect([other.lag(deal.id), other.escrowState(deal.id)!.kind]).toEqual([null, 'Delivered']);
  }, 120_000);

  it('a step whose call was not kept is rebuilt from the chain, and the resend says it cannot send it', async () => {
    const s = await node();
    const sync = await syncAt(s);
    const deal = new EvmDeal(s, cast, genesis.club, 'not-kept');
    for (const k of ['offer', 'accept', 'agreeAndFund', 'deliver'] as const) await must(s, await deal[k]());
    const snap = await anvil.rpc<Hex>('evm_snapshot', []);
    await cycle(s, deal);
    for (const x of books(s).get(deal.id)!.steps!) delete x.data;
    await sleep(400);
    await sync.pass();
    await revert(snap);
    await sync.pass();
    await expect(s.resend(deal.id)).rejects.toThrow(/did not keep its call/);
    await minute(sync);
    expect([s.escrowState(deal.id)!.kind, s.lag(deal.id), sync.suspected()]).toEqual(['Delivered', null, 0]);
  }, 120_000);

  it('three hundred returns with stored answers stay under what a storage row holds, and the newest are kept', async () => {
    const s = await node();
    const deal = new EvmDeal(s, cast, genesis.club, 'row');
    let n = 0;
    const put = async (sub: Sub) => { const r = await s.submit(sub, { via: 'op-1', idempotencyKey: `row-${n++}` }); if (!r.ok) throw new Error(r.problem.detail); };
    for (const k of ['offer', 'accept', 'agreeAndFund', 'deliver'] as const) await put(await deal[k]());
    const inner = s as unknown as { addStep(id: Hex32, b: Book, x: Record<string, unknown>): void; keepAnswer(b: Book, key: string, a: unknown): void };
    const book = books(s).get(deal.id)!;
    const step = book.steps!.at(-1)!;
    const answer = book.replays!['row-3']!;
    for (let i = 0; i < 600; i++) {
      inner.addStep(deal.id, book, { ...step, tx: `0x${i.toString(16).padStart(64, '0')}`, data: `${step.data!}${i.toString(16).padStart(8, '0')}` });
      inner.keepAnswer(book, `more-${i}`, answer);
    }
    inner.addStep(deal.id, book, { ...step, tx: `0x${'f'.repeat(64)}`, data: `0x${'ab'.repeat(80_000)}` });
    expect(sizeOf(book)).toBeLessThan(900_000);
    expect(book.steps).toHaveLength(603);
    expect([book.steps!.at(-1)!.data, typeof book.steps!.at(-2)!.data, book.steps![0]!.data]).toEqual([undefined, 'string', undefined]);
    const keys = Object.keys(book.replays!);
    expect(keys).toContain('row-2');
    expect(keys).not.toContain('row-3');
    expect(keys.at(-1)).toBe('more-599');
    expect((s as unknown as { idempotency: Map<string, unknown> }).idempotency.has('row-3')).toBe(false);
  }, 60_000);
});
