import type { Address, Hex32 } from '@holdback/core';
import type { Hex } from 'viem';
import { expect, it } from 'vitest';
import type { EvmSettlement } from './evm-settlement.js';
import { LIVE_ABIS } from './live.js';
import { ChainSync } from './sync.js';

const RULES = `0x${'b'.repeat(40)}` as Address;
const hash = (n: bigint): Hex => `0x${n.toString(16).padStart(64, '0')}`;
const timeOf = (n: bigint) => 1_800_000_000n + n / 5n;

it('attack.false-head-near: a false newest block inside the allowances does not stop reading', async () => {
  const c = { head: 1_000_000n, lie: null as bigint | null, seen: 0n };
  const world = {
    blockMs: 200, deployment: { rules: RULES, fromBlock: 1n }, abis: LIVE_ABIS,
    floor: () => c.seen, saw: (n: bigint) => { if (n > c.seen) c.seen = n; }, rewritten: () => undefined,
    publicClient: {
      getBlockNumber: async () => c.lie ?? c.head,
      getBlock: async ({ blockNumber: n }: { blockNumber: bigint }) => ({ timestamp: timeOf(n > c.head ? c.head : n), hash: hash(n) }),
      request: async () => [],
    },
  };
  const evm = { world, eventCount: () => 0, now: () => new Date(Number(timeOf(c.head)) * 1000).toISOString(), follows: () => true, applied: () => false, dealsIn: () => [] as Hex32[], matches: () => true, stage: async () => ({ stage: 'Held' }), observe: async () => ({ applied: 0, seen: 0, behind: 0, retry: 0, unknown: 0 }) } as unknown as EvmSettlement;
  const sync = new ChainSync(evm, { block: '999900', hash: hash(999_900n) });
  c.lie = c.head + 17_000n;
  await sync.pass().catch(() => null);
  c.lie = null;
  let silent = 0;
  for (; silent < 60; silent++) {
    c.head += 300n;
    if (await sync.pass()) break;
  }
  expect(silent).toBeLessThan(2);
});
