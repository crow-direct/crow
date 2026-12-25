import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { wholeSecond, type Hex32, type SettlementEvent } from '@holdback/core';
import type { Hex } from 'viem';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EvmSettlement, type Book } from './evm-settlement.js';
import { LiveChain } from './live.js';
import { ChainSync } from './sync.js';
import { OperatorTimeouts } from './timeouts.js';
import { evmCast, evmGenesis, EvmDeal, testActor } from './testing.js';
import { anvilAvailable, ANVIL_DEPLOYER_KEY, EvmWorld } from './world.js';

const root = join(import.meta.dirname, '..', '..', '..');
const ready = anvilAvailable() && existsSync(join(root, 'contracts', 'out', 'HoldbackRules.sol', 'HoldbackRules.json'));
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const STEPS = ['offer', 'accept', 'agreeAndFund', 'deliver', 'decide'] as const;
type Sub = Parameters<EvmSettlement['submit']>[0];

describe.skipIf(!ready)(`attack.round4: the independent review of crow#1305 (crow#1304)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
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
      rpcUrls: [anvil.rpcUrl], relayerKey: testActor('review-relayer').key, blockMs: 200, pollMs: 50, mintBatchMs: 50,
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
  const stageOf = async (s: EvmSettlement, deal: EvmDeal) => (await s.stage(deal.id)).stage;

  async function takenBack(tag: string, from: (typeof STEPS)[number], last: (typeof STEPS)[number], outcome: 'accept' | 'escalate' = 'accept') {
    const s = await node();
    const sync = await syncAt(s);
    const deal = new EvmDeal(s, cast, genesis.club, tag);
    let snap: Hex | null = null;
    const raw: Record<string, Hex> = {};
    const call: Record<string, { to: Hex; input: Hex }> = {};
    for (const k of STEPS) {
      if (k === from) snap = await anvil.rpc<Hex>('evm_snapshot', []);
      const tx = await must(s, k === 'decide' ? await deal.decide('primary', outcome) : await deal[k]());
      if (tx) {
        raw[k] = await anvil.rpc<Hex>('eth_getRawTransactionByHash', [tx]);
        const t = await chain.publicClient.getTransaction({ hash: tx });
        call[k] = { to: t.to!, input: t.input };
      }
      if (k === last) break;
    }
    await sleep(400);
    await sync.pass();
    const top = await headNow();
    expect(await anvil.rpc<boolean>('evm_revert', [snap])).toBe(true);
    return { s, sync, deal, raw, call, top };
  }
  const direct = async (c: { to: Hex; input: Hex }) => {
    const hash = await anvil.wallet(ANVIL_DEPLOYER_KEY).sendTransaction({ to: c.to, data: c.input, gas: 2_000_000n, account: undefined as never, chain: undefined as never } as never).catch(async () => {
      const w = anvil.wallet(ANVIL_DEPLOYER_KEY);
      return w.sendTransaction({ to: c.to, data: c.input, gas: 2_000_000n, account: w.account!, chain: w.chain! });
    });
    await sleep(700);
    expect((await chain.publicClient.getTransactionReceipt({ hash })).status).toBe('success');
    return hash;
  };

  class Disk {
    books = new Map<Hex32, Book>();
    events: SettlementEvent[] = [];
    save(s: EvmSettlement) { const d = s.drain(); for (const [id, b] of d.books) this.books.set(id, b); this.events.push(...d.events); }
    open() { return EvmSettlement.restore(chain, { ...genesis.genesis, simSeed: `0x${'00'.repeat(32)}` }, { books: [...this.books], events: this.events, mandates: [] }, wall); }
  }
  const minute = async (sync: ChainSync) => { skew += 61_000; await sleep(400); return sync.pass(); };

  for (const restart of [false, true]) {
    it(`attack.round4.reland${restart ? '-after-restart' : '-control'}: a delivery taken back, the record set back to Held, ${restart ? 'the operator restarts, ' : ''}then the SAME transaction lands again`, async () => {
      const { s, sync, deal, raw, top } = await takenBack(`reland-${restart}`, 'deliver', 'deliver');
      const disk = new Disk();
      await past(top);
      await sync.pass();
      await minute(sync);
      expect((await s.state(deal.id))!.escrowState).toBe('Held');
      disk.save(s);
      const a = restart ? await disk.open() : s;
      const z = restart ? new ChainSync(a, sync.cursor) : sync;
      await anvil.rpc('eth_sendRawTransaction', [raw['deliver']]);
      await sleep(800);
      await z.pass();
      for (let i = 0; i < 4; i++) await minute(z);
      const r = await a.submit(await deal.decide('primary', 'accept'), { via: 'op-1' }).catch((e: Error) => ({ ok: false as const, problem: { detail: `threw: ${e.message}` } }));
      expect([r.ok, (await a.state(deal.id))!.escrowState]).toEqual([true, 'Released']);
    }, 120_000);
  }

  it('attack.round4.node-blank-then-restart: with one node, a node that misses the delivery for a minute, then a restart, then the node is honest again (no rewrite at all)', async () => {
    const s = await node();
    const sync = await syncAt(s);
    const deal = new EvmDeal(s, cast, genesis.club, 'blank');
    let tx: Hex | undefined;
    for (const k of STEPS.slice(0, 4)) tx = await must(s, await deal[k as 'offer']());
    await sleep(400);
    await sync.pass();
    const disk = new Disk();
    disk.save(s);
    const { TransactionReceiptNotFoundError } = await import('viem');
    const pc = chain.publicClient;
    const honest = { stage: EvmSettlement.prototype.stage, receipt: pc.getTransactionReceipt, request: pc.request };
    Object.assign(s, { stage: async () => ({ stage: 'Held' }) });
    Object.assign(pc, {
      getTransactionReceipt: async (a: { hash: Hex }) => { if (a.hash === tx) throw new TransactionReceiptNotFoundError({ hash: a.hash }); return honest.receipt(a); },
      request: async (a: { method: string }) => { const r = await honest.request(a as never); return a.method === 'eth_getLogs' ? (r as Array<{ transactionHash: Hex }>).filter((l) => l.transactionHash !== tx) : r; },
    });
    await sync.pass();
    for (let i = 0; i < 3; i++) await minute(sync);
    const during = (await s.state(deal.id))!.escrowState;
    Object.assign(pc, { getTransactionReceipt: honest.receipt, request: honest.request });
    disk.save(s);
    const a = await disk.open();
    const z = new ChainSync(a, sync.cursor);
    await sleep(400);
    for (let i = 0; i < 4; i++) await minute(z);
    const r = await a.submit(await deal.decide('primary', 'accept'), { via: 'op-1' }).catch((e: Error) => ({ ok: false as const, problem: { detail: `threw: ${e.message}` } }));
    expect([during, r.ok, (await a.state(deal.id))!.escrowState]).toEqual(['Held', true, 'Released']);
  }, 120_000);

  it('attack.round4.crash-mid-replay: the operator stops between two steps of a replay; after the restart the record catches up', async () => {
    const { s, sync, deal, raw, top } = await takenBack('crash', 'deliver', 'deliver');
    await past(top);
    const disk = new Disk();
    disk.save(s);
    await anvil.rpc('eth_sendRawTransaction', [raw['deliver']]);
    await sleep(800);
    const inner = s as unknown as { follow(...a: unknown[]): Promise<unknown> };
    const follow = inner.follow.bind(s);
    let n = 0;
    inner.follow = async (...a) => { if (++n === 2) { disk.save(s); throw new Error('crash'); } return follow(...a); };
    await sync.pass().catch(() => undefined);
    expect(n).toBe(2);
    const kept = disk.books.get(deal.id)!;
    expect([kept.state.kind, kept.steps!.length]).toEqual(['Delivered', 2]);
    const a = await disk.open();
    const z = new ChainSync(a, sync.cursor);
    for (let i = 0; i < 4; i++) await minute(z);
    expect((await a.state(deal.id))!.escrowState).toBe('Delivered');
  }, 120_000);

  it('attack.round4.behind-timeout: a trailed deal\'s refund is taken back; the operators\' timeout sends it again', async () => {
    const a = await node();
    const b = await node();
    const sync = await syncAt(a);
    const deal = new EvmDeal(b, cast, genesis.club, 'behind-timeout');
    for (const k of ['offer', 'accept', 'agreeAndFund'] as const) { const x = await deal[k](); for (const m of [b, a]) if (m === b || k !== 'agreeAndFund') await must(m, x); }
    await must(b, await deal.deliver());
    await sleep(400);
    await sync.pass();
    expect(a.behindStage(deal.id)?.stage).toBe('Delivered');
    const timeouts = new OperatorTimeouts(a, { via: 'op-1', key: (id, kind) => `bt/${id}/${kind}`, graceMs: 0 });
    const late = Math.ceil((Date.parse(deal.terms.timing.fallbackBy) - wall()) / 1000) + 200;
    skew += late * 1000;
    await anvil.rpc('evm_increaseTime', [late + 200]);
    await sleep(800);
    const snap = await anvil.rpc<Hex>('evm_snapshot', []);
    for (let i = 0; i < 20 && (await stageOf(a, deal)) !== 'Refunded'; i++) { await timeouts.run(); skew += 61_000; await anvil.rpc('evm_increaseTime', [61]); await sleep(500); await sync.pass(); }
    expect(await stageOf(a, deal)).toBe('Refunded');
    const top = await headNow();
    await anvil.rpc('evm_revert', [snap]);
    await past(top);
    await sync.pass();
    await minute(sync);
    const answers = Object.keys((a as unknown as { books: Map<Hex32, Book> }).books.get(deal.id)!.replays ?? {}).filter((k) => k.startsWith('bt/'));
    expect([a.behindStage(deal.id)?.stage, answers]).toEqual(['Delivered', []]);
    for (let i = 0; i < 20 && (await stageOf(a, deal)) !== 'Refunded'; i++) { await timeouts.run(); skew += 301_000; await anvil.rpc('evm_increaseTime', [301]); await sleep(500); await sync.pass(); }
    expect(await stageOf(a, deal)).toBe('Refunded');
  }, 120_000);

  it('attack.round4.size: a delivery sent with 120 kB of padding behind its call is still read', async () => {
    const { s, sync, deal, call, top } = await takenBack('size', 'deliver', 'deliver');
    await past(top);
    const pad = '00'.repeat(120_000);
    const w = anvil.wallet(ANVIL_DEPLOYER_KEY);
    const hash = await w.sendTransaction({ to: call['deliver']!.to, data: `${call['deliver']!.input}${pad}`, gas: 6_000_000n, account: w.account!, chain: w.chain! });
    await sleep(800);
    expect((await chain.publicClient.getTransactionReceipt({ hash })).status).toBe('success');
    await sync.pass();
    expect((await s.state(deal.id))!.escrowState).toBe('Delivered');
  }, 120_000);

  async function stuck(tag: string) {
    const { s, sync, deal, raw, top } = await takenBack(tag, 'deliver', 'deliver');
    const disk = new Disk();
    await past(top);
    await sync.pass();
    await minute(sync);
    disk.save(s);
    const a = await disk.open();
    const z = new ChainSync(a, sync.cursor);
    await anvil.rpc('eth_sendRawTransaction', [raw['deliver']]);
    await sleep(800);
    await z.pass();
    return { a, z, deal };
  }

  it('attack.round4.stuck-end: the stuck deal is closed by the operators\' timeouts after every deadline', async () => {
    const { a, z, deal } = await stuck('stuck-end');
    const timeouts = new OperatorTimeouts(a, { via: 'op-1', key: (id, kind) => `se/${id}/${kind}`, graceMs: 0 });
    const late = Math.ceil((Date.parse(deal.terms.timing.fallbackBy) - wall()) / 1000) + 200;
    skew += late * 1000;
    await anvil.rpc('evm_increaseTime', [late + 200]);
    await sleep(800);
    for (let i = 0; i < 12; i++) { await z.pass(); await timeouts.run(); skew += 3_601_000; await anvil.rpc('evm_increaseTime', [3_601]); await sleep(400); }
    expect(await stageOf(a, deal)).not.toBe('Delivered');
  }, 120_000);

  it('attack.round4.two-nodes-reland: the stuck case with two agreeing nodes set', async () => {
    Object.assign(chain, { nodes: [chain.publicClient, chain.publicClient] });
    try {
      const { a, deal } = await stuck('two-nodes');
      expect((await a.state(deal.id))!.escrowState).toBe('Delivered');
    } finally { Object.assign(chain, { nodes: [] }); }
  }, 120_000);

  it('attack.round4.paid-blank: with one node, missing logs for a minute set a PAID deal back; after a restart its content is never deletable', async () => {
    const s = await node();
    const sync = await syncAt(s);
    const deal = new EvmDeal(s, cast, genesis.club, 'paid-blank');
    let tx: Hex | undefined;
    for (const k of STEPS) tx = await must(s, k === 'decide' ? await deal.decide('primary', 'accept') : await deal[k]());
    await sleep(400);
    await sync.pass();
    const disk = new Disk();
    const { TransactionReceiptNotFoundError } = await import('viem');
    const pc = chain.publicClient;
    const honest = { receipt: pc.getTransactionReceipt, request: pc.request };
    Object.assign(s, { stage: async () => ({ stage: 'Delivered' }) });
    Object.assign(pc, {
      getTransactionReceipt: async (a: { hash: Hex }) => { if (a.hash === tx) throw new TransactionReceiptNotFoundError({ hash: a.hash }); return honest.receipt(a); },
      request: async (a: { method: string }) => { const r = await honest.request(a as never); return a.method === 'eth_getLogs' ? (r as Array<{ transactionHash: Hex }>).filter((l) => l.transactionHash !== tx) : r; },
    });
    await sleep(400);
    await sync.pass();
    for (let i = 0; i < 3; i++) await minute(sync);
    const during = (await s.state(deal.id))!.escrowState;
    Object.assign(pc, { getTransactionReceipt: honest.receipt, request: honest.request });
    disk.save(s);
    const a = await disk.open();
    const z = new ChainSync(a, sync.cursor);
    for (let i = 0; i < 4; i++) await minute(z);
    await anvil.rpc('anvil_mine', ['0x200']);
    const shown = (await a.state(deal.id))!.escrowState;
    const pruned = await a.pruneSettled(deal.id);
    expect([during, shown, pruned.removed.length]).toEqual(['Delivered', 'Released', 1]);
  }, 120_000);
  it('attack.round4.crash-past-anchor: as crash-mid-replay, the delivery already final and the release moved', async () => {
    const { s, sync, deal, raw, top } = await takenBack('crash-anchor', 'decide', 'decide');
    await past(top);
    const disk = new Disk();
    disk.save(s);
    const deliverBlock = BigInt((s as unknown as { books: Map<Hex32, Book> }).books.get(deal.id)!.steps![1]!.block);
    await anvil.rpc('eth_sendRawTransaction', [raw['decide']]);
    await sleep(800);
    const inner = s as unknown as { follow(...a: unknown[]): Promise<unknown> };
    const follow = inner.follow.bind(s);
    let n = 0;
    inner.follow = async (...a) => { if (++n === 2) { disk.save(s); throw new Error('crash'); } return follow(...a); };
    await sync.pass().catch(() => undefined);
    const a = await disk.open();
    const anchorHash = (await chain.publicClient.getBlock({ blockNumber: deliverBlock })).hash!;
    const z = new ChainSync(a, { ...sync.cursor!, anchor: { block: deliverBlock.toString(), hash: anchorHash } });
    for (let i = 0; i < 4; i++) await minute(z);
    expect([(await a.state(deal.id))!.escrowState, a.lag(deal.id)]).toEqual(['Released', null]);
  }, 120_000);

  it('attack.round4.replay-fails: a replay that throws halfway leaves the record as it was, and the next pass completes it', async () => {
    const { s, sync, deal, raw, top } = await takenBack('replay-fails', 'deliver', 'deliver');
    await past(top);
    const inner = s as unknown as { follow(...a: unknown[]): Promise<unknown>; books: Map<Hex32, Book>; nonces: Set<string>; spent: Map<string, bigint>; appliedTxs: Map<Hex32, Set<string>> };
    const seen = () => structuredClone({ book: inner.books.get(deal.id), nonces: [...inner.nonces].sort(), spent: inner.spent, applied: inner.appliedTxs.get(deal.id) });
    const before = seen();
    await anvil.rpc('eth_sendRawTransaction', [raw['deliver']]);
    await sleep(800);
    const follow = inner.follow.bind(s);
    let n = 0;
    inner.follow = async (...a) => { if (++n === 2) throw new Error('halfway'); return follow(...a); };
    await expect(sync.pass()).rejects.toThrow('halfway');
    expect(seen()).toEqual(before);
    await sleep(400);
    await sync.pass();
    expect([(await s.state(deal.id))!.escrowState, s.lag(deal.id), sync.suspected()]).toEqual(['Delivered', null, 0]);
  }, 120_000);

  it('attack.round4.not-before-the-resend: a record goes back only once the resend was tried or refused, however long the passes are apart', async () => {
    const { s, sync, deal, top } = await takenBack('resend-first', 'deliver', 'deliver');
    let answered = false;
    const gated = new ChainSync(s, sync.cursor, () => answered);
    await past(top);
    await gated.pass();
    for (let i = 0; i < 3; i++) await minute(gated);
    expect([gated.suspected(), (await s.state(deal.id))!.escrowState]).toEqual([1, 'Delivered']);
    answered = true;
    await minute(gated);
    expect([gated.suspected(), (await s.state(deal.id))!.escrowState]).toEqual([0, 'Held']);
  }, 120_000);

  it('attack.round4.behind-timeout-twice: the refund of a trailed deal lands again in another transaction and is taken back again; it is still sent', async () => {
    const a = await node();
    const b = await node();
    const sync = await syncAt(a);
    const deal = new EvmDeal(b, cast, genesis.club, 'behind-twice');
    for (const k of ['offer', 'accept', 'agreeAndFund'] as const) { const x = await deal[k](); for (const m of [b, a]) if (m === b || k !== 'agreeAndFund') await must(m, x); }
    await must(b, await deal.deliver());
    await sleep(400);
    await sync.pass();
    const timeouts = new OperatorTimeouts(a, { via: 'op-1', key: (id, kind) => `tw/${id}/${kind}`, graceMs: 0 });
    const late = Math.ceil((Date.parse(deal.terms.timing.fallbackBy) - wall()) / 1000) + 200;
    skew += late * 1000;
    await anvil.rpc('evm_increaseTime', [late + 200]);
    await sleep(800);
    const run = async () => { for (let i = 0; i < 20 && (await stageOf(a, deal)) !== 'Refunded'; i++) { await timeouts.run(); skew += 61_000; await anvil.rpc('evm_increaseTime', [61]); await sleep(500); await sync.pass(); } };
    const back = async (snap: Hex) => { const top = await headNow(); await anvil.rpc('evm_revert', [snap]); await past(top); await sync.pass(); };
    const first = await anvil.rpc<Hex>('evm_snapshot', []);
    await run();
    const calls = (a as unknown as { books: Map<Hex32, Book> }).books.get(deal.id)!.steps!.slice(-2).map((x) => ({ to: x.to!, input: x.data! }));
    await back(first);
    const second = await anvil.rpc<Hex>('evm_snapshot', []);
    for (const c of calls) await direct(c);
    await sync.pass();
    expect([await stageOf(a, deal), a.behindStage(deal.id)?.stage, sync.suspected()]).toEqual(['Refunded', 'Refunded', 0]);
    await back(second);
    await minute(sync);
    expect(a.behindStage(deal.id)?.stage).toBe('Delivered');
    await run();
    expect(await stageOf(a, deal)).toBe('Refunded');
  }, 120_000);

  it('attack.round4.sepolia: on a 12 s chain the record keeps nothing new, and a settled deal may be deleted at once', async () => {
    const d = anvil.deployment;
    const slow = new LiveChain({ deployment: { chainId: anvil.chainId, fromBlock: Number(d.fromBlock), token: { address: d.token, ...anvil.tokenDomain, symbol: 'tUSDC', decimals: 6 }, escrow: d.escrow, erc3009Collector: d.erc3009Collector, multicall: d.multicall, rules: d.rules, beacon: d.beacon, expiryMarginSec: Number(anvil.expiryMargin), appliesCure: anvil.appliesCure, appliesCancel: anvil.appliesCancel }, rpcUrls: [anvil.rpcUrl], relayerKey: testActor('review-relayer').key, blockMs: 12_000, pollMs: 50, mintBatchMs: 50 });
    const est = slow.publicClient.estimateGas;
    Object.assign(slow.publicClient, { estimateGas: (a: Parameters<typeof est>[0]) => est(a).catch((e: Error) => (/gas floor exceeds the gas limit/.test(e.message) ? 1_000_000n : Promise.reject(e))) });
    let finals = 0;
    Object.assign(slow, { finalBlock: async () => { finals++; return null; } });
    skew = Number((await chain.publicClient.getBlock({ blockTag: 'latest' })).timestamp) * 1000 - Date.now();
    const s = await EvmSettlement.restore(slow, { ...genesis.genesis, simSeed: `0x${'00'.repeat(32)}` }, undefined, wall);
    const head = await headNow();
    const sync = new ChainSync(s, { block: head.toString(), hash: (await chain.publicClient.getBlock({ blockNumber: head })).hash! });
    const deal = new EvmDeal(s, cast, genesis.club, 'sepolia');
    for (const k of STEPS) await must(s, k === 'decide' ? await deal.decide('primary', 'accept') : await deal[k]());
    await sleep(400);
    await sync.pass();
    const b = (s as unknown as { books: Map<Hex32, Book> }).books.get(deal.id)!;
    const out = { base: b.base === undefined, steps: b.steps === undefined, kept: b.kept === undefined, good: await s.settledForGood(deal.id), finals, anchor: sync.cursor!.anchor ?? null, suspected: sync.suspected(), open: s.openDeals(), pruned: (await s.pruneSettled(deal.id)).removed.length };
    expect(out).toEqual({ base: true, steps: true, kept: true, good: true, finals: 0, anchor: null, suspected: 0, open: { recent: 0, idle: 0 }, pruned: 1 });
  }, 120_000);
});
