import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { keccak256, parseTransaction, toHex, type Address, type Hex } from 'viem';
import { afterEach, describe, expect, it } from 'vitest';
import { NotMined } from './chain.js';
import { LiveChain, type LiveChainOptions } from './live.js';
import { testActor } from './testing.js';
import { anvilAvailable, EvmWorld } from './world.js';

const root = join(import.meta.dirname, '..', '..', '..');
const ready = anvilAvailable() && ['HoldbackRules.sol/HoldbackRules.json', 'TestUSDC.sol/TestUSDC.json'].every((f) => existsSync(join(root, 'contracts', 'out', f)));
const ETH = 10n ** 18n;
const FLOOR = 3n * 10n ** 16n;
const TOP_UP = 10n ** 17n;
const idOn = (lane: number): Hex => toHex(BigInt(lane), { size: 32 });
const TO = testActor('lane-waits-to').address;

describe.skipIf(!ready)(`attack.top-up: how long filling a relayer lane may hold a pass (crow#1329)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  let anvil: EvmWorld | undefined;
  afterEach(async () => { await anvil?.stop(); });

  async function setup(blockTimeSec: number, o: Partial<LiveChainOptions> = {}) {
    anvil = await EvmWorld.start(root, { blockTimeSec, token: 'test-usdc' });
    const d = anvil.deployment;
    const chain = new LiveChain({
      deployment: { chainId: anvil.chainId, fromBlock: Number(d.fromBlock), token: { address: d.token, ...anvil.tokenDomain, symbol: 'tUSDC', decimals: 6 }, escrow: d.escrow, erc3009Collector: d.erc3009Collector, multicall: d.multicall, rules: d.rules, beacon: d.beacon, expiryMarginSec: Number(anvil.expiryMargin), appliesCure: anvil.appliesCure, appliesCancel: anvil.appliesCancel },
      rpcUrls: [anvil.rpcUrl], relayerKey: testActor('lane-waits-relayer').key, ...o,
    });
    const lanes = chain.lanes.map((l) => l.address);
    for (const a of lanes) await fund(a, 100n * ETH);
    return { chain, lanes };
  }
  const fund = (a: Address, wei: bigint) => anvil!.rpc('anvil_setBalance', [a, toHex(wei)]);
  const balance = (a: Address) => anvil!.publicClient.getBalance({ address: a });
  const used = (a: Address) => anvil!.publicClient.getTransactionCount({ address: a });
  function keepBack(chain: LiveChain) {
    const pc = chain.publicClient;
    const honest = pc.sendRawTransaction;
    Object.assign(pc, { sendRawTransaction: async (a: { serializedTransaction: Hex }) => (parseTransaction(a.serializedTransaction as never).value ? keccak256(a.serializedTransaction) : honest(a as never)) });
    return () => void Object.assign(pc, { sendRawTransaction: honest });
  }
  const timed = async <T>(p: Promise<T>) => {
    const from = performance.now();
    const said = await p.then((v) => v, (e: Error) => e);
    return { said, ms: performance.now() - from };
  };

  it('attack.top-up.default: on the live settings a top-up that never lands holds the pass for 20 s, not 180 s; the next pass waits for nothing and sends no second one, and once it lands the lane was filled once', async () => {
    const { chain, lanes } = await setup(0.2, { blockMs: 200 });
    await fund(lanes[1]!, 1n);
    const before = await used(lanes[0]!);
    const end = keepBack(chain);
    const first = await timed(chain.topUpLanes(FLOOR, TOP_UP));
    expect(first.said).toBeInstanceOf(NotMined);
    expect(first.ms).toBeLessThan(25_000);
    const second = await timed(chain.topUpLanes(FLOOR, TOP_UP));
    expect(second.said).toBeInstanceOf(NotMined);
    expect(second.ms).toBeLessThan(2_000);
    end();
    await expect.poll(() => balance(lanes[1]!), { timeout: 15_000 }).toBe(TOP_UP + 1n);
    await expect.poll(() => chain.topUpLanes(FLOOR, TOP_UP).catch(() => null), { timeout: 5_000 }).toEqual([]);
    expect(await used(lanes[0]!)).toBe(before + 1);
  }, 90_000);

  it('attack.top-up.join: a deal whose lane is being filled waits for that top-up and sends no second one; a deal on a lane that can pay waits for nothing', async () => {
    const { chain, lanes } = await setup(0.2, { blockMs: 200, pollMs: 50, rebroadcastMs: 500 });
    chain.keepLanes(FLOOR, TOP_UP);
    await fund(lanes[1]!, 1n);
    const before = await used(lanes[0]!);
    const end = keepBack(chain);
    expect((await timed(chain.topUpLanes(FLOOR, TOP_UP, 300))).said).toBeInstanceOf(NotMined);
    const waiting = chain.send({ lane: idOn(0), to: TO, data: '0x' });
    const other = await timed(chain.send({ lane: idOn(1), to: TO, data: '0x' }));
    expect(other.said).toMatchObject({ status: 'success' });
    expect(other.ms).toBeLessThan(5_000);
    end();
    expect((await waiting).status).toBe('success');
    expect([await used(lanes[0]!), await used(lanes[1]!)]).toEqual([before + 1, 1]);
    expect(await balance(lanes[1]!)).toBeLessThanOrEqual(TOP_UP + 1n);
  }, 60_000);

  it('attack.top-up.deal: on Base\'s settings a deal on an empty lane whose top-up never lands fails after 20 s, not 180 s, and sends nothing; the next try joins the same top-up', async () => {
    const { chain, lanes } = await setup(0.2, { blockMs: 200 });
    chain.keepLanes(FLOOR, TOP_UP);
    await fund(lanes[1]!, 1n);
    const before = await used(lanes[0]!);
    const end = keepBack(chain);
    const first = await timed(chain.send({ lane: idOn(0), to: TO, data: '0x' }));
    expect(String(first.said)).toMatch(/the top-up of relayer 0x[0-9a-fA-F]{40} has not landed within 20 s/);
    expect(first.ms).toBeLessThan(25_000);
    expect(await used(lanes[1]!)).toBe(0);
    end();
    expect((await chain.send({ lane: idOn(0), to: TO, data: '0x' })).status).toBe('success');
    expect([await used(lanes[0]!), await used(lanes[1]!)]).toEqual([before + 1, 1]);
  }, 90_000);

  it("attack.top-up.sepolia: at the live service's pace, with whole seconds to a block, one call still fills three empty lanes and waits until each top-up landed", async () => {
    const { chain, lanes } = await setup(3);
    expect(chain.blockMs).toBe(12_000);
    for (const a of lanes.slice(1)) await fund(a, 0n);
    const before = await used(lanes[0]!);
    expect(await chain.topUpLanes(FLOOR, TOP_UP)).toHaveLength(3);
    expect(await Promise.all(lanes.slice(1).map(balance))).toEqual([TOP_UP, TOP_UP, TOP_UP]);
    expect(await chain.topUpLanes(FLOOR, TOP_UP)).toEqual([]);
    expect(await used(lanes[0]!)).toBe(before + 3);
  }, 60_000);
});
