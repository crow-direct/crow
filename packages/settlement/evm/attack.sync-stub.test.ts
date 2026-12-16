import type { Address, Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import type { EvmSettlement } from './evm-settlement.js';
import { LIVE_ABIS } from './live.js';
import { ChainSync, type Cursor } from './sync.js';

const RULES = `0x${'b'.repeat(40)}` as Address;
const DEAL = `0x${'7'.repeat(64)}` as Hex;
const timeOf = (n: bigint): bigint => 1_800_000_000n + n / 5n;
const hash = (n: bigint): Hex => `0x${n.toString(16).padStart(64, '0')}`;

function world(dealBlock: bigint) {
  const c = { now: 0n, head: 0n, salt: 0n, forkAt: 1n << 60n, logs: 0, blocks: 0, errors: 0, rewrites: 0 };
  const chain = {
    blockMs: 200, deployment: { rules: RULES, fromBlock: 1n }, abis: LIVE_ABIS, rewritten: () => void c.rewrites++,
    publicClient: {
      getBlockNumber: async () => c.head,
      getBlock: async ({ blockNumber: n }: { blockNumber: bigint }) => {
        c.blocks++;
        if (n > c.head) throw new Error(`block ${n} not found`);
        return { timestamp: timeOf(n), hash: hash(n + (n >= c.forkAt ? c.salt : 0n)) };
      },
      request: async () => (c.logs++, []),
    },
  };
  const evm = {
    world: chain, eventCount: () => 0, now: () => new Date(Number(timeOf(c.now)) * 1000).toISOString(), rollBack: async () => false, follows: () => true, applied: () => false,
    dealsIn: (a: bigint, b: bigint) => (dealBlock >= a && dealBlock <= b ? [DEAL] : []), matches: () => false, agrees: async () => false, forgetFrom: () => undefined,
    stage: async () => ({ stage: 'Delivered' }), observe: async () => ({ applied: 0, seen: 0, behind: 0, retry: 0, unknown: 0 }),
  } as unknown as EvmSettlement;
  return { c, evm };
}
const at = (n: bigint): Cursor => ({ block: n.toString(), hash: hash(n) });

describe('attack.sync: a lying node and a long gap', () => {
  it('attack.rewrite-in-a-long-gap: a rewrite found at the start of a long gap still has its deals checked', async () => {
    const { c, evm } = world(5_000_000n - 20n);
    Object.assign(c, { now: 8_000_000n, head: 8_000_000n, forkAt: 4_999_000n, salt: 1n << 100n });
    const sync = new ChainSync(evm, at(5_000_000n));
    const seen: Array<boolean | undefined> = [];
    for (let i = 0; i < 10; i++) {
      const r = await sync.read();
      if (!r) break;
      seen.push(r.report.rewritten);
      sync.commit(r.cursor);
      if (!r.report.more) break;
    }
    expect(seen[0]).toBe(true);
    expect(sync.suspected()).toBe(1);
  });

  it('attack.false-head: one false newest block does not stop the reading for good', async () => {
    const { c, evm } = world(0n);
    Object.assign(c, { now: 1_000_500n, head: 1_000_500n });
    const sync = new ChainSync(evm, at(1_000_000n));
    c.head = 100_000_000n;
    await expect(sync.read()).rejects.toThrow(/a node answers newest block 100000000, \d+ s ahead of the time/);
    const stored = sync.cursor!;
    c.head = 1_000_600n;
    const again = new ChainSync(evm, stored);
    const after = await again.read().catch((e: Error) => e.message);
    expect(stored.block).toBe('1000000');
    expect(after).toMatchObject({ cursor: { block: '1000600' } });
  });

  it('attack.flapping-hash: two nodes with different tips', async () => {
    const { c, evm } = world(0n);
    Object.assign(c, { now: 1_100_000n, head: 1_000_100n });
    const sync = new ChainSync(evm, at(1_000_000n));
    Object.assign(c, { forkAt: 999_000n });
    for (let i = 0; i < 100; i++) { c.salt = i % 2 ? 0n : 1n << 100n; const r = await sync.read(); if (r) sync.commit(r.cursor); c.head += 10n; }
    expect(BigInt(sync.cursor!.block)).toBeGreaterThan(1_001_000n);
    expect(sync.suspected()).toBe(0);
  });
});
