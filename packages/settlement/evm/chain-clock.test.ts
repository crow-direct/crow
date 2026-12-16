import { describe, expect, it } from 'vitest';
import { LiveChain, type DeploymentFile } from './live.js';

const a = (c: string) => `0x${c.repeat(40)}`;
const deployment: DeploymentFile = { chainId: 84532, fromBlock: 1, token: { address: a('1'), name: 'T', version: '1', symbol: 'T', decimals: 6 }, escrow: a('2'), erc3009Collector: a('3'), multicall: a('4'), rules: a('5'), beacon: a('6') };
const T0 = Date.parse('2027-01-04T12:00:00Z');
const SEC = 1000;

function clocked(chainId = 84532) {
  const chain = new LiveChain({ deployment: { ...deployment, chainId }, rpcUrls: ['http://127.0.0.1:1'], relayerKey: `0x${'11'.repeat(32)}` });
  const head = { number: 100n, timestamp: BigInt(T0 / SEC) };
  let reads = 0;
  Object.assign(chain.publicClient, { getBlockNumber: async () => head.number, getBlock: async () => (reads++, { ...head }) });
  return { chain, head, reads: () => reads };
}

describe("a chain with a sequencer sets the operators' clock (crow#1147, crow-spec ADR-0034 line MG-34)", () => {
  it('on Base, a chain in step with real time changes nothing', async () => {
    const { chain } = clocked();
    await chain.readClock(() => T0 + 1_200);
    expect(chain.time(T0 + 3_000)).toBe(T0 + 3_000);
    expect(chain.clockSkewMs()).toBe(0);
  });

  it('a chain two hours behind gives its own time', async () => {
    const { chain } = clocked();
    const wall = T0 + 7_200 * SEC;
    await chain.readClock(() => wall);
    expect(chain.time(wall)).toBe(T0);
    expect(chain.time(wall + 2_000)).toBe(T0 + 2_000);
  });

  it('a chain half an hour ahead gives its own time', async () => {
    const { chain } = clocked();
    const wall = T0 - 1_800 * SEC;
    await chain.readClock(() => wall);
    expect(chain.time(wall)).toBe(T0);
  });

  it("a halted chain's time stops: it never runs more than 5 s past the newest block", async () => {
    const { chain } = clocked();
    await chain.readClock(() => T0);
    await chain.readClock(() => T0 + 60 * SEC);
    expect(chain.time(T0 + 60 * SEC)).toBe(T0);
    expect(chain.time(T0 + 600 * SEC)).toBe(T0 + 5 * SEC);
    await chain.readClock(() => T0 + 600 * SEC);
    expect(chain.time(T0 + 600 * SEC)).toBe(T0);
  });

  it('a chain in step whose node then stops answering runs on at most 90 s past the newest block (red team, F3)', async () => {
    const { chain } = clocked();
    await chain.readClock(() => T0);
    expect(chain.time(T0 + 60 * SEC)).toBe(T0 + 60 * SEC);
    expect(chain.time(T0 + 7_200 * SEC)).toBe(T0 + 90 * SEC);
  });

  it('a far-future block number holds the clock for 30 s at most, and the recovery is reported (red team, F1)', async () => {
    const { chain, head } = clocked();
    Object.assign(head, { number: 1_000_000n, timestamp: BigInt(T0 / SEC + 60) });
    await chain.readClock(() => T0);
    Object.assign(head, { number: 110n, timestamp: BigInt(T0 / SEC + 10) });
    await chain.readClock(() => T0 + 10 * SEC);
    expect(chain.clockSkewMs()).toBe(60 * SEC);
    Object.assign(head, { number: 130n, timestamp: BigInt(T0 / SEC + 31) });
    await expect(chain.readClock(() => T0 + 31 * SEC)).rejects.toThrow(/newest block is 130, below block 1000000/);
    expect(chain.time(T0 + 31 * SEC)).toBe(T0 + 31 * SEC);
  });

  it('a time further ahead than a sequencer may stamp is refused, and the last reading stands (red team, F2)', async () => {
    const { chain, head } = clocked();
    await chain.readClock(() => T0);
    Object.assign(head, { number: 101n, timestamp: BigInt(T0 / SEC + 365 * 86_400) });
    await expect(chain.readClock(() => T0 + SEC)).rejects.toThrow(/ahead of real time/);
    expect(chain.time(T0 + SEC)).toBe(T0 + SEC);
  });

  it('a node that lags does not turn the clock back', async () => {
    const { chain, head } = clocked();
    const wall = T0 + 100 * SEC;
    await chain.readClock(() => wall);
    Object.assign(head, { number: 50n, timestamp: BigInt(T0 / SEC - 3_600) });
    await chain.readClock(() => wall + SEC);
    expect(chain.time(wall + SEC)).toBe(T0 + SEC);
  });

  it("Ethereum Sepolia keeps real time, as today, and reads no block for it", async () => {
    const { chain, reads } = clocked(11155111);
    await chain.readClock(() => T0 + 7_200 * SEC);
    expect(chain.time(T0 + 7_200 * SEC)).toBe(T0 + 7_200 * SEC);
    expect([reads(), chain.clockReadAt()]).toEqual([0, null]);
  });
});
