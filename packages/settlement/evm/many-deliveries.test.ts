import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { deliveryHash, wholeSecond, type Delivery, type Hex32, type SettlementEvent } from '@holdback/core';
import type { Hex } from 'viem';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EvmSettlement, type Book } from './evm-settlement.js';
import { LiveChain } from './live.js';
import { ChainSync } from './sync.js';
import { evmCast, evmGenesis, EvmDeal, testActor } from './testing.js';
import { anvilAvailable, EvmWorld } from './world.js';

const root = join(import.meta.dirname, '..', '..', '..');
const ready = anvilAvailable() && existsSync(join(root, 'contracts', 'out', 'HoldbackRules.sol', 'HoldbackRules.json'));
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
type Sub = Parameters<EvmSettlement['submit']>[0];

describe.skipIf(!ready)(`many deliveries: a deal returned for cure again and again is rebuilt in full (crow#1323)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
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
      rpcUrls: [anvil.rpcUrl], relayerKey: testActor('many-relayer').key, blockMs: 200, pollMs: 50, mintBatchMs: 50,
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
  const held = (deal: EvmDeal) => chain.publicClient.readContract({ address: chain.deployment.rules as Hex, abi: chain.abis.rules, functionName: 'deliveryHashOf', args: [deal.id] });

  it('a 14th delivery taken back: the record goes back to the 13th, with its envelopes', async () => {
    const s = await node();
    const sync = await syncAt(s);
    const deal = new EvmDeal(s, cast, genesis.club, 'many-deliveries');
    for (const k of ['offer', 'accept', 'agreeAndFund', 'deliver'] as const) await must(s, await deal[k]());
    for (let i = 2; i <= 13; i++) await cycle(s, deal);
    const kept = deal.delivery!;
    const snap = await anvil.rpc<Hex>('evm_snapshot', []);
    await cycle(s, deal);
    await sleep(400);
    await sync.pass();
    const top = await headNow();
    expect(await anvil.rpc<boolean>('evm_revert', [snap])).toBe(true);
    await past(top);
    await sync.pass();
    await minute(sync);
    expect(await held(deal)).toBe(deliveryHash(kept));
    const now = s.escrowState(deal.id)!;
    expect([now.kind, s.lag(deal.id)]).toEqual(['Delivered', null]);
    expect(now.kind === 'Delivered' && deliveryHash(now.delivery)).toBe(deliveryHash(kept));
    expect(await s.keysFor(deal.id, cast.primary.address)).toHaveLength(13);
  }, 120_000);

  it('the rebuild starts after the last step that is final: older calls and returned deliveries go, and a rewrite after it is still rebuilt, also after a restart', async () => {
    const s = await node();
    const disk = new Disk();
    const sync = await syncAt(s);
    const deal = new EvmDeal(s, cast, genesis.club, 'moved-start');
    const inner = s as unknown as { books: Map<Hex32, Book>; stands(b: Book, e: SettlementEvent): boolean };
    const book = () => inner.books.get(deal.id)!;
    const pass = async () => { await sleep(400); return sync.pass(); };
    const untilFinal = async () => {
      const target = (await headNow()) + 70n;
      while ((await headNow()) < target) await sleep(200);
      for (let i = 0; i < 3; i++) { skew += 601_000; await pass(); }
    };
    for (const k of ['offer', 'accept', 'agreeAndFund', 'deliver'] as const) await must(s, await deal[k]());
    for (let i = 0; i < 4; i++) await cycle(s, deal);
    const fifth = deal.delivery!;
    await pass();
    expect([book().steps!.length, book().kept!.deliveries.length, book().base!.block]).toEqual([10, 5, undefined]);
    await untilFinal();
    expect([book().steps!.length, book().kept!.deliveries.map(deliveryHash), sync.suspected()]).toEqual([0, [deliveryHash(fifth)], 0]);
    expect(book().base!.block).toBeDefined();
    const onChain = s.log().filter((e) => e.commitmentId === deal.id && typeof e.payload['tx'] === 'string');
    expect(onChain).toHaveLength(10);
    expect(onChain.filter((e) => !inner.stands(book(), e))).toEqual([]);

    for (let i = 0; i < 2; i++) await cycle(s, deal);
    const seventh = deal.delivery!;
    await pass();
    const snap = await anvil.rpc<Hex>('evm_snapshot', []);
    await cycle(s, deal);
    await pass();
    const top = await headNow();
    expect(await anvil.rpc<boolean>('evm_revert', [snap])).toBe(true);
    await past(top);
    disk.save(s);
    const again = await disk.open();
    const resumed = new ChainSync(again, sync.cursor);
    for (const [who, by] of [[s, sync], [again, resumed]] as const) {
      await by.pass();
      await minute(by);
      const now = who.escrowState(deal.id)!;
      expect([now.kind, who.lag(deal.id), by.suspected()]).toEqual(['Delivered', null, 0]);
      expect(now.kind === 'Delivered' && deliveryHash(now.delivery)).toBe(deliveryHash(seventh));
      expect(await who.keysFor(deal.id, cast.primary.address)).toHaveLength(7);
    }
    expect(await held(deal)).toBe(deliveryHash(seventh));
    await must(s, await deal.decide('primary', 'accept', undefined, { deliveryHash: deliveryHash(seventh) }));
    expect((await s.state(deal.id))!.escrowState).toBe('Released');
  }, 180_000);

  it('the deliveries kept for a rebuild have a bound in size, and the newest stay', async () => {
    const s = await node();
    const deal = new EvmDeal(s, cast, genesis.club, 'bounded');
    for (const k of ['offer', 'accept', 'agreeAndFund', 'deliver'] as const) await must(s, await deal[k]());
    const inner = s as unknown as { books: Map<Hex32, Book>; keep(b: Book, d: Delivery): void };
    const book = structuredClone(inner.books.get(deal.id)!);
    const big = Array.from({ length: 60 }, (_, i): Delivery => ({ ...deal.delivery!, plaintextSha256: `sha256:${i.toString(16).padStart(64, '0')}`, proofs: Array.from({ length: 4 }, () => `0x${'ab'.repeat(4_096)}` as Hex) }));
    for (const d of big) {
      const cure = (book.state as { cure?: { count: number; returned: Hex32[] } }).cure ?? { count: 0, returned: [] };
      book.state = { ...book.state, cure: { count: cure.count + 1, returned: [...cure.returned, deliveryHash(d)] } } as Book['state'];
      inner.keep(book, d);
    }
    const kept = book.kept!.deliveries;
    expect(JSON.stringify(kept).length).toBeLessThan(700_000);
    expect(kept.length).toBeGreaterThan(12);
    expect(kept.map(deliveryHash)).toEqual(big.slice(-kept.length).map(deliveryHash));
  }, 60_000);
});
