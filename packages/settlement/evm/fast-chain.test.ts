import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { TEST_CHAINS, wholeSecond, type Address, type Hex32 } from '@holdback/core';
import { toEventSelector, type AbiEvent, type Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EvmSettlement } from './evm-settlement.js';
import { LIVE_ABIS, LIVE_CHAIN_IDS, LiveChain, paceOf, type DeploymentFile } from './live.js';
import { ChainSync, commitmentTxs, LOG_RANGE } from './sync.js';
import { evmCast, evmGenesis, EvmDeal, testActor } from './testing.js';
import { anvilAvailable, EvmWorld } from './world.js';

const root = join(import.meta.dirname, '..', '..', '..');
const ready = anvilAvailable() && ['HoldbackRules.sol/HoldbackRules.json', 'TestUSDC.sol/TestUSDC.json'].every((f) => existsSync(join(root, 'contracts', 'out', f)));
const ID = `0x${'ab'.repeat(32)}` as Hex32;
const RULES = `0x${'b'.repeat(40)}` as Address;
const TOKEN = `0x${'c'.repeat(40)}` as Address;
const PAYER = `0x${'1'.repeat(40)}` as Address;
const OPERATOR = `0x${'2'.repeat(40)}` as Address;
const OPENED = toEventSelector(LIVE_ABIS.rules.find((x): x is AbiEvent => x.type === 'event' && x.name === 'JobCreated')!);
const BASE = TEST_CHAINS[84532]!.blockMs;
const SEPOLIA = TEST_CHAINS[11155111]!.blockMs;

describe('a chain sets its own pace (crow#1144)', () => {
  it("Ethereum Sepolia keeps today's values", () => {
    expect(paceOf(SEPOLIA)).toEqual({ pollMs: 2000, patienceMs: 10_000, readWaits: [500, 1000, 2000, 4000], blockWaits: [2000, 2000, 2000, 2000], rebroadcastMs: 36_000, feeCacheMs: 12_000, headCacheMs: 1000, minTip: 100_000_000n });
    expect(paceOf(SEPOLIA, 100)).toMatchObject({ pollMs: 100, patienceMs: 500, readWaits: [25, 50, 100, 200] });
  });

  it('Base polls often, and is as patient with a lagging node as Ethereum Sepolia', () => {
    const p = paceOf(BASE);
    expect(p).toMatchObject({ pollMs: 250, patienceMs: 10_000, minTip: 1_000_000n });
    const total = (waits: readonly number[]) => waits.reduce((a, b) => a + b, 0);
    expect(total(p.readWaits)).toBe(total(paceOf(SEPOLIA).readWaits));
    expect(paceOf(BASE, 100)).toMatchObject({ pollMs: 100, patienceMs: 10_000 });
  });

  it('a live settlement takes the two test networks and the local chain, and nothing else', () => {
    expect([...LIVE_CHAIN_IDS].sort((a, b) => a - b)).toEqual([31337, 84532, 11155111]);
  });
});

describe('reads cover time, not a count of blocks (crow#1144)', () => {
  const stub = (o: { head: bigint; fromBlock: bigint; blockMs?: number; stage?: string; logsAt?: bigint[]; refuse?: (from: bigint, to: bigint) => string | null }) => {
    const ranges: Array<[bigint, bigint]> = [];
    const hash = (n: bigint): Hex => `0x${n.toString(16).padStart(64, '0')}`;
    const world = {
      deployment: { rules: RULES, fromBlock: o.fromBlock },
      abis: LIVE_ABIS,
      ...(o.blockMs ? { blockMs: o.blockMs } : {}),
      publicClient: {
        getBlockNumber: async () => o.head,
        getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ timestamp: 1_700_000_000n + (blockNumber * BigInt(o.blockMs ?? 12_000)) / 1000n, hash: hash(1n) }),
        getTransaction: async ({ hash: h }: { hash: Hex }) => ({ hash: h, from: PAYER, to: RULES, input: '0x' }),
        getTransactionReceipt: async ({ hash: h }: { hash: Hex }) => ({ blockNumber: BigInt(h), gasUsed: 1n, logs: [] }),
        request: async ({ params }: { params: [{ fromBlock: Hex; toBlock: Hex }] }) => {
          const [from, to] = [BigInt(params[0].fromBlock), BigInt(params[0].toBlock)];
          const no = o.refuse?.(from, to);
          if (no) throw new Error(no);
          ranges.push([from, to]);
          return (o.logsAt ?? []).flatMap((n, i) => (n >= from && n <= to ? [{ address: RULES, topics: [i === 0 ? OPENED : hash(9n), ID], blockNumber: `0x${n.toString(16)}`, transactionIndex: '0x0', transactionHash: hash(n) }] : []));
        },
      },
    };
    const evm = { world, eventCount: () => 0, now: () => '2027-01-04T12:00:00Z', dealsIn: () => [], follows: () => true, applied: () => false, stage: async () => ({ stage: o.stage ?? 'Held' }), observe: async () => ({ applied: 0, seen: 0, behind: 0, retry: 0, unknown: 0 }) } as unknown as EvmSettlement;
    return { evm, ranges };
  };
  const head = 100_000_000n;

  it('a catch-up for one deal makes the same log calls whatever the age of the deployment', async () => {
    const calls: number[] = [];
    for (const age of [60_000n, 3_000_000n, 90_000_000n]) {
      const { evm, ranges } = stub({ head, fromBlock: head - age, logsAt: [head - 600n, head - 20n] });
      const r = await commitmentTxs(evm, ID);
      expect(r.txs.map((t) => t.block)).toEqual([String(head - 600n), String(head - 20n)]);
      calls.push(ranges.length);
    }
    expect(calls).toEqual([1, 1, 1]);
  });

  it('reads back to the block that opened the deal, in order, and no further', async () => {
    const at = [head - 2n * LOG_RANGE, head - LOG_RANGE - 5n, head - 1n];
    const { evm, ranges } = stub({ head, fromBlock: 1n, logsAt: at });
    expect((await commitmentTxs(evm, ID)).txs.map((t) => t.block)).toEqual(at.map(String));
    expect(ranges).toHaveLength(3);
    expect(ranges.every(([a, b]) => b - a + 1n <= LOG_RANGE)).toBe(true);
  });

  it('reads no log for a deal the contract does not hold', async () => {
    const { evm, ranges } = stub({ head, fromBlock: 1n, stage: 'None' });
    expect(await commitmentTxs(evm, ID)).toEqual({ txs: [], stages: new Map([[ID, { stage: 'None' }]]) });
    expect(ranges).toEqual([]);
  });

  it('a deal whose opening log no node returns is read down to the deployment, as before', async () => {
    const { evm, ranges } = stub({ head: 120_000n, fromBlock: 1n });
    expect((await commitmentTxs(evm, ID)).txs).toEqual([]);
    expect(ranges.at(-1)![0]).toBe(1n);
  });

  it.each([
    ['Ethereum Sepolia', SEPOLIA, 3n],
    ['Base Sepolia, half an hour while it knows no final block', BASE, 9_000n],
  ])('a pass on %s reads its last blocks again', async (_name, blockMs, blocks) => {
    const { evm, ranges } = stub({ head: 10_000n, fromBlock: 1n, blockMs });
    await new ChainSync(evm, { block: '9000', hash: `0x${'1'.padStart(64, '0')}` }).pass();
    expect(ranges).toEqual([[9001n - blocks, 10_000n]]);
  });

  it("halves a range Base's public endpoint refuses, in its words", async () => {
    const { evm, ranges } = stub({ head: 1_000n, fromBlock: 1n, refuse: (a, b) => (b - a >= 200n ? 'eth_getLogs is limited to a 200 range' : null) });
    await new ChainSync(evm).pass();
    expect(ranges.reduce((n, [a, b]) => n + (b - a + 1n), 0n)).toBe(1_000n);
  });
});

describe('a fee paid earlier is found by time (crow#1144)', () => {
  const hash = `0x${'77'.repeat(32)}` as Hex;
  const now = Date.parse('2027-01-04T12:00:00Z');
  const search = async (blockMs: number | undefined, paidAgoMs: number, sinceAgoMs: number, most = LOG_RANGE) => {
    const head = 500_000_000n;
    const paidAt = head - BigInt(Math.floor(paidAgoMs / (blockMs ?? 12_000)));
    const ranges: Array<[bigint, bigint]> = [];
    const self = {
      wall: () => now,
      now: () => new Date(now).toISOString(),
      decode: () => [{ eventName: 'Transfer', args: { from: PAYER, to: OPERATOR, amount: 5n } }],
      world: {
        ...(blockMs ? { blockMs } : {}),
        abis: LIVE_ABIS,
        deployment: { token: TOKEN, fromBlock: 1n },
        publicClient: {
          getBlockNumber: async () => head,
          getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
            if (toBlock - fromBlock + 1n > most) throw new Error('query exceeds max block range');
            ranges.push([fromBlock, toBlock]);
            return paidAt >= fromBlock && paidAt <= toBlock ? [{ transactionHash: hash, logIndex: 0 }] : [];
          },
          getTransactionReceipt: async () => ({ logs: [{ logIndex: 1, address: TOKEN }] }),
        },
      },
    };
    const fee = { from: PAYER, to: OPERATOR, value: '5', nonce: ID };
    const found = await (EvmSettlement.prototype as unknown as { feePaidEarlier(f: unknown, since: string): Promise<boolean | null> }).feePaidEarlier.call(self, fee, new Date(now - sinceAgoMs).toISOString());
    return { found, ranges };
  };
  const MIN = 60_000;

  it.each([
    ['Base, a minute ago', BASE, MIN, 2 * MIN, 1],
    ['Base, an hour ago', BASE, 60 * MIN, 61 * MIN, 1],
    ['Base, five hours ago', BASE, 300 * MIN, 301 * MIN, 2],
    ['Ethereum Sepolia, an hour ago', SEPOLIA, 60 * MIN, 61 * MIN, 1],
  ])('%s', async (_name, blockMs, paidAgo, sinceAgo, calls) => {
    const { found, ranges } = await search(blockMs, paidAgo, sinceAgo);
    expect(found).toBe(true);
    expect(ranges).toHaveLength(calls);
    expect(ranges.every(([a, b]) => b - a + 1n <= LOG_RANGE)).toBe(true);
  });

  it('is found through a node that allows 10,000 blocks a search (red team, F6)', async () => {
    expect((await search(BASE, 60 * MIN, 61 * MIN, 10_000n)).found).toBe(true);
  });

  it("Ethereum Sepolia's range is today's: the elapsed blocks and 50 more, at most 50,000", async () => {
    expect((await search(SEPOLIA, 99 * MIN, 10 * MIN)).ranges).toEqual([[500_000_000n - 100n, 500_000_000n]]);
    const long = (await search(SEPOLIA, 10 ** 12, 10 ** 10)).ranges;
    expect(long[0]![1] - long.at(-1)![0]).toBe(50_000n);
  });
});

describe.skipIf(!ready)(`a deal on a local chain with 200 ms blocks${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  let anvil: EvmWorld;
  let watch: ReturnType<typeof setInterval>;
  const seen = new Map<bigint, number>();
  beforeAll(async () => {
    anvil = await EvmWorld.start(root, { blockTimeSec: 0.2, token: 'test-usdc' });
    watch = setInterval(() => void anvil.publicClient.getBlockNumber({ cacheTime: 0 }).then((n) => seen.has(n) || seen.set(n, performance.now()), () => undefined), 20);
  }, 180_000);
  afterAll(async () => {
    clearInterval(watch);
    await anvil?.stop();
  });

  it("each of a deal's three steps is seen within one second of its block", async () => {
    const d = anvil.deployment;
    const deployment: DeploymentFile = {
      chainId: anvil.chainId, fromBlock: Number(d.fromBlock), token: { address: d.token, ...anvil.tokenDomain, symbol: 'tUSDC', decimals: 6 }, escrow: d.escrow, erc3009Collector: d.erc3009Collector,
      multicall: d.multicall, rules: d.rules, beacon: d.beacon, expiryMarginSec: Number(anvil.expiryMargin), appliesCure: anvil.appliesCure, appliesCancel: anvil.appliesCancel,
    };
    const chain = new LiveChain({ deployment, rpcUrls: [anvil.rpcUrl], relayerKey: testActor('fast-relayer').key, blockMs: BASE, mintBatchMs: 50 });
    for (const l of chain.lanes) await anvil.rpc('anvil_setBalance', [l.address, '0x56bc75e2d63100000']);
    const cast = evmCast();
    const { genesis, club } = await evmGenesis({ cast, token: d.token.toLowerCase(), chainId: anvil.chainId, rules: d.rules, start: wholeSecond(Date.now()), buyer: 0n });
    await chain.mint(cast.buyer.address, 10n ** 12n);
    const s = await EvmSettlement.restore(chain, { ...genesis, simSeed: `0x${'00'.repeat(32)}` });
    const deal = new EvmDeal(s, cast, club, 'fast');
    const submit = async (sub: Parameters<EvmSettlement['submit']>[0]) => {
      const r = await s.submit(sub, { via: 'op-1' });
      if (!r.ok) throw new Error(`${r.problem.type}: ${r.problem.detail}`);
      const at = performance.now();
      const block = r.events.map((e) => e.payload['block']).find((b) => b !== undefined);
      return { at, block: block === undefined ? null : BigInt(String(block)) };
    };
    await submit(await deal.offer());
    await submit(await deal.accept());
    const late: number[] = [];
    for (const step of [() => deal.agreeAndFund(), () => deal.deliver(), () => deal.decide('primary', 'accept')]) {
      const { at, block } = await submit(await step());
      const first = [...seen].filter(([n]) => n >= block!).map(([, t]) => t).sort((a, b) => a - b)[0] ?? at;
      late.push(Math.round(at - first));
    }
    console.log(`seen after inclusion, ms: ${late.join(', ')}`);
    expect((await s.state(deal.id))!.escrowState).toBe('Released');
    for (const ms of late) expect(ms).toBeLessThan(1_000);
  }, 120_000);
});

describe.skipIf(!ready)(`the local chain on a fast block timer (crow#1324)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  it('starts afresh at the same block, however long its calls take', async () => {
    const anvil = await EvmWorld.start(root, { blockTimeSec: 0.2, token: 'test-usdc' });
    try {
      const rpc = anvil.rpc.bind(anvil);
      Object.assign(anvil, { rpc: async (method: string, params: unknown[]) => { const r = await rpc(method, params); await new Promise((ok) => setTimeout(ok, 700)); return r; } });
      await anvil.fresh();
      const from = await anvil.publicClient.getBlockNumber();
      await new Promise((ok) => setTimeout(ok, 1_000));
      expect(await anvil.publicClient.getBlockNumber()).toBeGreaterThan(from);
    } finally {
      await anvil.stop();
    }
  }, 60_000);
});
