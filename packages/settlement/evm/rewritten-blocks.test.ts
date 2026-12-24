import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { deliveryHash, wholeSecond, type Address } from '@holdback/core';
import type { Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ContractRefused, EvmSettlement } from './evm-settlement.js';
import { LIVE_ABIS, LiveChain } from './live.js';
import { ChainSync, LOG_RANGE, type Cursor } from './sync.js';
import { OperatorTimeouts } from './timeouts.js';
import { evmCast, evmGenesis, EvmDeal, testActor } from './testing.js';
import { anvilAvailable, EvmWorld } from './world.js';

const root = join(import.meta.dirname, '..', '..', '..');
const ready = anvilAvailable() && ['HoldbackRules.sol/HoldbackRules.json', 'TestUSDC.sol/TestUSDC.json'].every((f) => existsSync(join(root, 'contracts', 'out', f)));
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

describe('a long idle gap is read in steps that are kept (crow#1304)', () => {
  const RULES = `0x${'b'.repeat(40)}` as Address;
  const hash = (n: bigint): Hex => `0x${n.toString(16).padStart(64, '0')}`;
  const stub = (head: bigint, blockMs: number, logAt?: bigint) => {
    let calls = 0;
    const world = {
      blockMs, deployment: { rules: RULES, fromBlock: 1n }, abis: LIVE_ABIS,
      publicClient: {
        getBlockNumber: async () => head,
        getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ timestamp: 1_700_000_000n + blockNumber / 5n, hash: hash(blockNumber) }),
        getTransaction: async ({ hash: h }: { hash: Hex }) => ({ hash: h, from: RULES, to: RULES, input: '0x' }),
        getTransactionReceipt: async ({ hash: h }: { hash: Hex }) => ({ blockNumber: BigInt(h), gasUsed: 1n, logs: [] }),
        request: async ({ params }: { params: [{ fromBlock: Hex; toBlock: Hex }] }) => {
          calls++;
          return logAt !== undefined && logAt >= BigInt(params[0].fromBlock) && logAt <= BigInt(params[0].toBlock) ? [{ address: RULES, topics: [hash(1n), hash(7n)], blockNumber: `0x${logAt.toString(16)}`, transactionIndex: '0x0', transactionHash: hash(logAt) }] : [];
        },
      },
    };
    const evm = { world, eventCount: () => 0, now: () => '2027-01-04T12:00:00Z', follows: () => true, applied: () => false, dealsIn: () => [], agrees: () => true, stage: async () => ({ stage: 'Held' }), observe: async (txs: unknown[]) => ({ applied: txs.length, seen: 0, behind: 0, retry: 0, unknown: 0 }) } as unknown as EvmSettlement;
    return { evm, calls: () => calls };
  };
  const at = (n: bigint): Cursor => ({ block: n.toString(), hash: hash(n) });

  it('thirty idle days on Base: at most 20 searches a step, and the position moves with each', async () => {
    const { evm, calls } = stub(13_000_000n, 200);
    const sync = new ChainSync(evm, at(40_000n));
    const steps: string[] = [];
    for (let r = await sync.read(); r; r = await sync.read()) {
      steps.push(r.cursor.block);
      sync.commit(r.cursor);
      if (!r.report.more) break;
    }
    expect(steps.length).toBeGreaterThan(10);
    expect(calls()).toBeLessThanOrEqual(steps.length * 20);
    expect(steps.at(-1)).toBe('13000000');
  });

  it('a step that touches a deal is never skipped over', async () => {
    const { evm } = stub(13_000_000n, 200, 6_000_000n);
    const sync = new ChainSync(evm, at(40_000n));
    let applied = 0;
    for (let i = 0; i < 20; i++) {
      const r = await sync.read();
      if (!r) break;
      applied += r.report.applied;
      sync.commit(r.cursor);
      if (!r.report.more) break;
    }
    expect(applied).toBe(1);
    expect(sync.cursor!.block).toBe('13000000');
  });

  it('a gap Ethereum Sepolia can have is read in one pass, as before', async () => {
    const { evm } = stub(18n * LOG_RANGE, 12_000);
    expect((await new ChainSync(evm, at(40_000n)).read())!.report.more).toBeUndefined();
  });
});

describe.skipIf(!ready)(`blocks a sequencer takes back (crow#1304)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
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
      rpcUrls: [anvil.rpcUrl], relayerKey: testActor('rewrite-relayer').key, blockMs: 200, pollMs: 50, mintBatchMs: 50,
    });
    const estimate = chain.publicClient.estimateGas;
    Object.assign(chain.publicClient, { estimateGas: (a: Parameters<typeof estimate>[0]) => estimate(a).catch((e: Error) => (/gas floor exceeds the gas limit/.test(e.message) ? 1_000_000n : Promise.reject(e))) });
    for (const l of chain.lanes) await anvil.rpc('anvil_setBalance', [l.address, '0x56bc75e2d63100000']);
    genesis = await evmGenesis({ cast, token: d.token.toLowerCase(), chainId: anvil.chainId, rules: d.rules, start: wholeSecond(Date.now()), buyer: 0n });
    await chain.mint(cast.buyer.address, 10n ** 12n);
  }, 180_000);
  afterAll(async () => {
    await anvil?.stop();
  });

  async function released(tag: string) {
    const s = await EvmSettlement.restore(chain, { ...genesis.genesis, simSeed: `0x${'00'.repeat(32)}` }, undefined, wall);
    const head = await chain.publicClient.getBlockNumber({ cacheTime: 0 });
    const sync = new ChainSync(s, { block: head.toString(), hash: (await chain.publicClient.getBlock({ blockNumber: head })).hash! });
    const deal = new EvmDeal(s, cast, genesis.club, tag);
    const submit = async (sub: Parameters<EvmSettlement['submit']>[0]) => {
      const r = await s.submit(sub, { via: 'op-1' });
      if (!r.ok) throw new Error(`${r.problem.type}: ${r.problem.detail}`);
      return r;
    };
    for (const step of [() => deal.offer(), () => deal.accept(), () => deal.agreeAndFund(), () => deal.deliver()]) await submit(await step());
    const snapshot = await anvil.rpc<Hex>('evm_snapshot', []);
    const done = await submit(await deal.decide('primary', 'accept'));
    await sleep(500);
    await sync.pass();
    const tx = done.events.map((e) => e.payload['tx']).find(Boolean) as Hex;
    const raw = await anvil.rpc<Hex>('eth_getRawTransactionByHash', [tx]);
    expect((await s.state(deal.id))!.escrowState).toBe('Released');
    const top = await chain.publicClient.getBlockNumber({ cacheTime: 0 });
    expect(await anvil.rpc<boolean>('evm_revert', [snapshot])).toBe(true);
    const past = async () => {
      while ((await chain.publicClient.getBlockNumber({ cacheTime: 0 })) <= top + 1n) await sleep(100);
    };
    return { s, sync, deal, raw, past };
  }

  it('a release that a rewrite removed: the operator shows what the contract holds once a minute has passed', async () => {
    const { s, sync, deal, past } = await released('rewrite-removed');
    const faults: string[] = [];
    const timeouts = new OperatorTimeouts(s, { via: 'op-1', key: (id, kind) => `rewrite/${id}/${kind}`, graceMs: 0, onError: (e) => faults.push(e.message) });
    expect(timeouts.nextAt()).toBeNull();
    await past();
    expect((await s.stage(deal.id)).stage).toBe('Delivered');
    expect(s.openDeals().recent).toBe(1);
    expect((await sync.pass())!.rewritten).toBe(true);
    expect(sync.suspected()).toBe(1);
    skew += 61_000;
    await sleep(500);
    expect((await sync.pass())!.rolledBack).toBe(1);
    expect(s.behindStage(deal.id)).toBeNull();
    expect(await s.state(deal.id)).toMatchObject({ escrowState: 'Delivered', settledAt: null, finalAt: null });
    expect(s.takenBack(deal.id)).toMatch(/held it Delivered/);

    const due = (Date.parse(deal.terms.timing.fallbackBy) - Date.now()) / 1000 + 5;
    skew += due * 1000;
    await anvil.rpc('evm_increaseTime', [Math.ceil(due + 61)]);
    await sleep(1_000);
    for (let i = 0; i < 4 && s.escrowState(deal.id)!.kind !== 'Refunded'; i++) {
      await timeouts.run();
      await sleep(500);
    }
    expect(faults).toEqual([]);
    expect((await s.stage(deal.id)).stage).toBe('Refunded');
  }, 120_000);

  it('a release that a rewrite moved to a later block stays Released', async () => {
    const { s, sync, deal, raw, past } = await released('rewrite-moved');
    await past();
    await sync.pass();
    expect(sync.suspected()).toBe(1);
    await anvil.rpc('eth_sendRawTransaction', [raw]);
    await sleep(1_000);
    skew += 61_000;
    expect((await sync.pass())!.behind).toBe(0);
    expect([sync.suspected(), s.behindStage(deal.id), (await s.state(deal.id))!.escrowState]).toEqual([0, null, 'Released']);
  }, 120_000);

  it('the operator sends the same signed decision again, and the seller is paid once (crow#1304)', async () => {
    const { s, sync, deal, past } = await released('rewrite-resent');
    const seller = async () => s.tokenBalance(deal.terms.sellerPayoutAddress as Address, true);
    const unpaid = await seller();
    await past();
    await sync.pass();
    expect(sync.missing(5_000)).toEqual([]);
    skew += 6_000;
    expect(sync.missing(5_000)).toEqual([deal.id]);
    const events = s.eventCount();
    const sent = await s.resend(deal.id);
    expect(sent).toHaveLength(1);
    expect(await s.resend(deal.id)).toEqual([]);
    await sleep(500);
    expect((await sync.pass())!.behind).toBe(0);
    expect([sync.suspected(), s.behindStage(deal.id)]).toEqual([0, null]);
    const again = s.log().slice(events);
    expect(again.map((e) => e.type)).toEqual(['judgment.decided', 'settlement.released', 'key.released']);
    expect(new Set(again.map((e) => e.payload['tx']))).toEqual(new Set(sent));
    expect((await s.stage(deal.id)).stage).toBe('Released');
    expect(await seller()).toBe(unpaid + BigInt(deal.terms.price.amount));
  }, 120_000);

  it('a decision whose deadline passed is not sent: the resend fails and spends nothing', async () => {
    const { s, sync, deal, past } = await released('rewrite-too-late');
    await past();
    await sync.pass();
    const late = Math.ceil((Date.parse(deal.terms.timing.judgeBy) - Date.now() - skew) / 1000) + 5;
    skew += late * 1000;
    await anvil.rpc('evm_increaseTime', [late + 130]);
    await sleep(1_000);
    const before = s.transactions().length;
    await expect(s.resend(deal.id)).rejects.toBeInstanceOf(ContractRefused);
    expect(s.transactions()).toHaveLength(before);
    expect((await s.stage(deal.id)).stage).toBe('Delivered');
  }, 120_000);

  it('a settled deal is final only once the contract shows it at the finalized block', async () => {
    const s = await EvmSettlement.restore(chain, { ...genesis.genesis, simSeed: `0x${'00'.repeat(32)}` }, undefined, wall);
    const deal = new EvmDeal(s, cast, genesis.club, 'final-block');
    for (const step of [() => deal.offer(), () => deal.accept(), () => deal.agreeAndFund(), () => deal.deliver(), () => deal.decide('primary', 'accept')]) {
      const r = await s.submit(await step(), { via: 'op-1' });
      if (!r.ok) throw new Error(`${r.problem.type}: ${r.problem.detail}`);
    }
    expect((await s.state(deal.id))!.escrowState).toBe('Released');
    expect(await s.settledForGood(deal.id)).toBe(false);
    await sleep(16_000);
    expect(await s.settledForGood(deal.id)).toBe(true);
  }, 120_000);

  it('a rewrite above the saved position also resets the relayer, so its next transaction does not wait behind a gap (crow#1304)', async () => {
    const s = await EvmSettlement.restore(chain, { ...genesis.genesis, simSeed: `0x${'00'.repeat(32)}` }, undefined, wall);
    const deal = new EvmDeal(s, cast, genesis.club, 'relayer-gap');
    const submit = async (sub: Parameters<EvmSettlement['submit']>[0]) => expect((await s.submit(sub, { via: 'op-1' })).ok).toBe(true);
    for (const step of [() => deal.offer(), () => deal.accept(), () => deal.agreeAndFund(), () => deal.deliver()]) await submit(await step());
    const head = await chain.publicClient.getBlockNumber({ cacheTime: 0 });
    const sync = new ChainSync(s, { block: head.toString(), hash: (await chain.publicClient.getBlock({ blockNumber: head })).hash! });
    const snapshot = await anvil.rpc<Hex>('evm_snapshot', []);
    await submit(await deal.decide('primary', 'accept'));
    const top = await chain.publicClient.getBlockNumber({ cacheTime: 0 });
    expect(await anvil.rpc<boolean>('evm_revert', [snapshot])).toBe(true);
    while ((await chain.publicClient.getBlockNumber({ cacheTime: 0 })) <= top + 1n) await sleep(100);
    expect((await sync.pass())!.rewritten).toBeUndefined();
    expect(sync.suspected()).toBe(1);
    const from = performance.now();
    expect(await s.resend(deal.id)).toHaveLength(1);
    expect(performance.now() - from).toBeLessThan(10_000);
    expect((await s.stage(deal.id)).stage).toBe('Released');
  }, 60_000);

  it('with two nodes set, one that misses the release changes nothing; once both miss it, the record goes back', async () => {
    const { s, sync, deal, past } = await released('two-nodes');
    const honest = chain.publicClient;
    let sees = true;
    const other = { getBlockNumber: () => honest.getBlockNumber({ cacheTime: 0 }), request: async (a: never) => {
      const logs = (await honest.request(a)) as Array<Record<string, unknown>>;
      const [last] = logs.slice(-1);
      return sees ? [...logs, { ...last, transactionHash: `0x${'cd'.repeat(32)}` }] : logs;
    } };
    Object.assign(chain, { nodes: [honest, other] });
    await past();
    for (let i = 0; i < 3; i++) { await sync.pass(); skew += 61_000; await sleep(300); }
    expect([sync.suspected(), (await s.state(deal.id))!.escrowState]).toEqual([1, 'Released']);
    sees = false;
    await sync.pass();
    Object.assign(chain, { nodes: [] });
    expect([sync.suspected(), (await s.state(deal.id))!.escrowState]).toEqual([0, 'Delivered']);
  }, 120_000);

  it('the final block the read starts from never moves past a deal in doubt, so a restart still finds it', async () => {
    const { s, sync, deal, past } = await released('anchor-in-doubt');
    await past();
    await sleep(14_000);
    await sync.pass();
    expect(sync.suspected()).toBe(1);
    const held = sync.cursor!.anchor;
    expect(held).toBeDefined();
    Object.assign(chain, { nodes: [{ getBlockNumber: async () => { throw new Error('no answer'); } }] });
    for (let i = 0; i < 3; i++) { skew += 400_000; await sleep(300); await sync.pass(); }
    expect([sync.suspected(), sync.cursor!.anchor]).toEqual([1, held]);
    const again = new ChainSync(s, sync.cursor);
    await sleep(300);
    await again.pass();
    expect(again.suspected()).toBe(1);
    skew += 1_900_000;
    await sleep(300);
    await again.pass();
    Object.assign(chain, { nodes: [] });
    expect((await s.state(deal.id))!.escrowState).toBe('Delivered');
  }, 120_000);

  it('two nodes that call different blocks final end no wait', async () => {
    const at = async () => Number((await chain.publicClient.getBlock({ blockTag: 'finalized' })).number);
    while ((await at()) === 0) await sleep(500);
    const node = (hash?: Hex) => ({ getBlockNumber: (a: never) => chain.publicClient.getBlockNumber(a), getBlock: async (a: never) => ({ ...(await chain.publicClient.getBlock(a)), ...(hash ? { hash } : {}) }) });
    const says = async (nodes: unknown[]) => { chain.rewritten(); Object.assign(chain, { nodes }); const b = await chain.finalBlock(); Object.assign(chain, { nodes: [] }); return b !== null; };
    expect([await says([node(), node()]), await says([node(), node(`0x${'ee'.repeat(32)}`)])]).toEqual([true, false]);
  }, 60_000);

  it('a return for cure and the new delivery both taken back: the stage reads the same, the delivery does not (crow#1304)', async () => {
    const s = await EvmSettlement.restore(chain, { ...genesis.genesis, simSeed: `0x${'00'.repeat(32)}` }, undefined, wall);
    const deal = new EvmDeal(s, cast, genesis.club, 'cure-rewrite');
    const submit = async (sub: Parameters<EvmSettlement['submit']>[0]) => {
      const r = await s.submit(sub, { via: 'op-1' });
      if (!r.ok) throw new Error(`${r.problem.type}: ${r.problem.detail}`);
    };
    for (const step of [() => deal.offer(), () => deal.accept(), () => deal.agreeAndFund(), () => deal.deliver()]) await submit(await step());
    const first = deal.delivery!;
    const head = await chain.publicClient.getBlockNumber({ cacheTime: 0 });
    const sync = new ChainSync(s, { block: head.toString(), hash: (await chain.publicClient.getBlock({ blockNumber: head })).hash! });
    const snapshot = await anvil.rpc<Hex>('evm_snapshot', []);
    await submit(await deal.decide('primary', 'cure'));
    await sleep(1_100);
    await submit(await deal.deliver());
    const second = deal.delivery!;
    const top = await chain.publicClient.getBlockNumber({ cacheTime: 0 });
    expect(await anvil.rpc<boolean>('evm_revert', [snapshot])).toBe(true);
    while ((await chain.publicClient.getBlockNumber({ cacheTime: 0 })) <= top + 1n) await sleep(100);
    const held = () => chain.publicClient.readContract({ address: chain.deployment.rules as Hex, abi: chain.abis.rules, functionName: 'deliveryHashOf', args: [deal.id] });
    expect([(await s.stage(deal.id)).stage, s.escrowState(deal.id)!.kind, await held()]).toEqual(['Delivered', 'Delivered', deliveryHash(first)]);
    await sync.pass();
    expect(sync.suspected()).toBe(1);
    expect(await s.resend(deal.id)).toHaveLength(2);
    expect(await held()).toBe(deliveryHash(second));
    await sleep(500);
    await sync.pass();
    expect([sync.suspected(), (await s.stage(deal.id)).stage]).toEqual([0, 'Delivered']);
  }, 60_000);

  it('a restart after the rewrite finds it too', async () => {
    const { s, deal, past } = await released('rewrite-restart');
    await past();
    const { books, events, mandates } = s.drain();
    const again = await EvmSettlement.restore(chain, { ...genesis.genesis, simSeed: `0x${'00'.repeat(32)}` }, { books, events, mandates }, wall);
    const head = await chain.publicClient.getBlockNumber({ cacheTime: 0 });
    const sync = new ChainSync(again, { block: head.toString(), hash: (await chain.publicClient.getBlock({ blockNumber: head })).hash! });
    await sleep(500);
    await sync.pass();
    expect(sync.suspected()).toBe(1);
    skew += 61_000;
    await sleep(500);
    await sync.pass();
    expect((await again.state(deal.id))!.escrowState).toBe('Delivered');
  }, 120_000);
});
