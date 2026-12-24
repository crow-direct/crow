import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { wholeSecond, type Address, type Club } from '@holdback/core';
import { encodeFunctionData, type Hex } from 'viem';
import { foundry } from 'viem/chains';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Genesis } from '../sim/simchain.js';
import type { Submission, TimeoutKind } from '../src/interface.js';
import type { LaneRow } from './chain.js';
import { acceptanceView, agreeView, deliveryView, termsView } from './encode.js';
import { revertData, revertName } from './errors.js';
import { EvmSettlement } from './evm-settlement.js';
import { LiveChain, type DeploymentFile, type LaneStore } from './live.js';
import { ChainSync, type Cursor } from './sync.js';
import { evmCast, evmGenesis, EvmDeal, testActor, type TestActor } from './testing.js';
import { OperatorTimeouts, type OperatorTimeoutsOptions, type TimeoutBudget, type TimeoutReport } from './timeouts.js';
import { anvilAvailable, EvmWorld } from './world.js';

const root = join(import.meta.dirname, '..', '..', '..');
const ready = anvilAvailable() && ['HoldbackRules.sol/HoldbackRules.json', 'TestUSDC.sol/TestUSDC.json'].every((f) => existsSync(join(root, 'contracts', 'out', f)));
const RELAYER: Hex = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const RESTART_RELAYER: Hex = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';
const lc = (a: string) => a.toLowerCase();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Lag {
  dealOfAt?: bigint;
  head?: bigint;
  simulateAt?: bigint;
  missingAfter?: bigint;
}

describe.skipIf(!ready)(`red team of the operators' own timeouts, on anvil standing in for Sepolia (T-231, PR 230)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  let anvil: EvmWorld;
  let chain: LiveChain;
  let deployment: DeploymentFile;
  let genesis: Genesis;
  let club: Club;
  let skew = 0;
  const wall = () => Date.now() + skew;
  const cast = evmCast();
  const watcher = testActor('t-231-redteam/watcher');

  beforeAll(async () => {
    anvil = await EvmWorld.start(root, { blockTimeSec: 1, token: 'test-usdc' });
    const d = anvil.deployment;
    deployment = {
      chainId: anvil.chainId,
      fromBlock: Number(d.fromBlock),
      token: { address: d.token, name: anvil.tokenDomain.name, version: anvil.tokenDomain.version, symbol: 'tUSDC', decimals: 6 },
      escrow: d.escrow,
      erc3009Collector: d.erc3009Collector,
      multicall: d.multicall,
      rules: d.rules,
      beacon: d.beacon,
      expiryMarginSec: Number(anvil.expiryMargin),
      appliesCure: anvil.appliesCure, appliesCancel: anvil.appliesCancel,
    };
    chain = new LiveChain({ deployment, rpcUrls: [anvil.rpcUrl], relayerKey: RELAYER, pollMs: 100, rebroadcastMs: 10_000, mintBatchMs: 50 });
    const restarting = new LiveChain({ deployment, rpcUrls: [anvil.rpcUrl], relayerKey: RESTART_RELAYER });
    const everyone = [...chain.lanes, ...restarting.lanes].map((l) => l.address).concat(Object.values(cast).map((a) => a.address), watcher.address);
    for (const a of everyone) await anvil.rpc('anvil_setBalance', [a, '0x56bc75e2d63100000']);
    ({ genesis, club } = await evmGenesis({ cast, token: lc(d.token), chainId: anvil.chainId, rules: d.rules, start: wholeSecond(wall()), buyer: 0n }));
    genesis = { ...genesis, simSeed: `0x${'00'.repeat(32)}` };
    await chain.mint(cast.buyer.address, 10n ** 12n);
    await chain.mint(cast.seller.address, 10n ** 10n);
  }, 180_000);
  afterAll(async () => {
    await anvil?.stop();
  });

  function shimmed(base: LiveChain, lag: Lag = {}): LiveChain {
    const client = new Proxy(base.publicClient, {
      get(target, prop) {
        if (prop === 'estimateGas') {
          return async (args: { account: Address; to: Address; data: Hex; value?: bigint; blockNumber?: bigint }) => {
            const at = lag.simulateAt === undefined ? args : { ...args, blockNumber: lag.simulateAt };
            try {
              return await target.estimateGas(at);
            } catch (e) {
              if (!/gas floor exceeds the gas limit/.test(String((e as Error).message))) throw e;
              await target.call(at);
              return 1_000_000n;
            }
          };
        }
        if (prop === 'getBlockNumber' && lag.head !== undefined) {
          const head = lag.head;
          return async () => head;
        }
        if (prop === 'readContract') {
          return async (args: Record<string, unknown>) => {
            const pinned = args['blockNumber'] as bigint | undefined;
            if (args['functionName'] === 'dealOf') {
              if (pinned === undefined && lag.dealOfAt !== undefined) return target.readContract({ ...args, blockNumber: lag.dealOfAt } as never);
              if (pinned !== undefined && lag.missingAfter !== undefined && pinned > lag.missingAfter) throw new Error(`header not found: this node has no block ${pinned} yet`);
            }
            return target.readContract(args as never);
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const c = Object.create(base) as LiveChain;
    Object.defineProperty(c, 'publicClient', { value: client });
    return c;
  }

  async function head(): Promise<Cursor> {
    const n = await chain.publicClient.getBlockNumber({ cacheTime: 0 });
    return { block: n.toString(), hash: (await chain.publicClient.getBlock({ blockNumber: n })).hash! };
  }
  const idempotencyOf = (id: string, kind: string) => `t-231-redteam/${id}/${kind}`;
  async function node(o: Partial<OperatorTimeoutsOptions> = {}, c: LiveChain = shimmed(chain)): Promise<{ s: EvmSettlement; sync: ChainSync; pass: OperatorTimeouts }> {
    const s = await EvmSettlement.restore(c, genesis, undefined, wall);
    return { s, sync: new ChainSync(s, await head()), pass: new OperatorTimeouts(s, { via: 'op-1', key: idempotencyOf, graceMs: 0, ...o }) };
  }
  const ok = async (s: EvmSettlement, sub: Submission) => {
    const r = await s.submit(sub, { via: 'op-1' });
    if (!r.ok) throw new Error(`${sub.kind}: ${r.problem.type}: ${r.problem.detail}`);
    return r;
  };
  async function funded(tag: string, s: EvmSettlement): Promise<EvmDeal> {
    const d = new EvmDeal(s, cast, club, tag);
    await ok(s, await d.offer());
    await ok(s, await d.accept());
    await ok(s, await d.agreeAndFund());
    return d;
  }
  async function jump(sec: number): Promise<void> {
    await anvil.rpc('evm_increaseTime', [sec]);
    skew += sec * 1000;
    const target = BigInt(Math.floor(wall() / 1000) - 1);
    for (let i = 0; i < 100; i++) {
      if ((await chain.publicClient.getBlock({ blockTag: 'latest' })).timestamp >= target) return;
      await sleep(100);
    }
    throw new Error(`anvil did not reach ${target}`);
  }
  const nonce = (a: Address) => chain.publicClient.getTransactionCount({ address: a, blockTag: 'pending' });
  const lanes = async (c: LiveChain = chain) => (await Promise.all(c.lanes.map((l) => nonce(l.address)))).reduce((n, x) => n + x, 0);
  const sent = (r: { sent: Array<{ kind: TimeoutKind }> }) => r.sent.map((x) => x.kind);
  const rulesCall = (fn: string, args: readonly unknown[]) => encodeFunctionData({ abi: chain.abis.rules, functionName: fn, args });
  const answer = (from: Address, data: Hex) =>
    chain.publicClient.call({ account: from, to: chain.deployment.rules, data }).then(
      () => null,
      (e: unknown) => revertName(chain.abis.rules, revertData(e)) ?? String((e as Error).message).slice(0, 120),
    );
  async function direct(who: TestActor, to: Address, data: Hex): Promise<void> {
    const wallet = anvil.wallet(who.key);
    const hash = await wallet.sendTransaction({ account: wallet.account!, chain: foundry, to, data, gas: 8_000_000n });
    expect((await anvil.receipt(hash)).status).toBe('success');
  }
  const rowKey = (r: LaneRow) => `${r.lane}:${r.from.toLowerCase()}:${r.nonce}`;
  const storeOf = (m: Map<string, LaneRow>): LaneStore => ({
    load: async () => [...m.values()].map((r) => structuredClone(r)),
    write: async (r) => void m.set(rowKey(r), structuredClone(r)),
    remove: async (rs) => {
      for (const r of rs) m.delete(rowKey(r));
    },
  });
  const opened = async (rows: Map<string, LaneRow>, lag: Lag = {}) => {
    const base = new LiveChain({ deployment, rpcUrls: [anvil.rpcUrl], relayerKey: RESTART_RELAYER, pollMs: 100 });
    await base.attach(storeOf(rows));
    return { base, c: shimmed(base, lag) };
  };

  it("attack.t231-behind-recovery-stale-stage: a restart while the takeover of a deal behind the chain is in flight, and one recovery read from a node a block behind, must not stop the pass from sending the default", async () => {
    const rowsA = new Map<string, LaneRow>();
    const a = await opened(rowsA);
    const { s, sync, pass } = await node({}, a.c);
    const { rules, multicall } = chain.deployment;
    const d = new EvmDeal(s, cast, club, 't-231-rt-behind-restart');
    await ok(s, await d.offer());
    const accept = await d.accept();
    await ok(s, accept);
    const af = await d.agreeAndFund();
    const delivery = await d.deliver();
    if (accept.kind !== 'adjudicator_accept' || af.kind !== 'agree_and_fund' || delivery.kind !== 'deliver') throw new Error('unreachable');
    const sellerSignature = s.log().find((e) => e.commitmentId === d.id && e.type === 'commitment.offered')!.payload['sellerSignature'] as Hex;
    const bundle = encodeFunctionData({
      abi: chain.abis.multicall,
      functionName: 'aggregate3',
      args: [
        [
          { target: rules, allowFailure: false, callData: rulesCall('agreeAndFund', [termsView(d.terms), sellerSignature, acceptanceView(accept.message), agreeView(af.agree), { signature: af.funding.signature }]) },
          { target: rules, allowFailure: false, callData: rulesCall('deliver', [termsView(d.terms), deliveryView(delivery.delivery), delivery.delivery.signature]) },
        ],
      ],
    });
    await direct(watcher, multicall, bundle);
    expect(await sync.pass()).toMatchObject({ behind: 1 });
    expect(s.behindStage(d.id)).toEqual({ stage: 'Delivered' });
    const cursor = await head();
    const books = s.drain();
    await a.base.release(books.relayed);

    await jump(4_830);
    let copy = new Map<string, LaneRow>();
    let lagging = 0n;
    let first: Promise<TimeoutReport> | undefined;
    await anvil.rpc('evm_setIntervalMining', [0]);
    try {
      first = pass.run();
      for (let i = 0; i < 300 && rowsA.size === 0; i++) await sleep(20);
      for (let i = 0; i < 300 && (await anvil.rpc<{ pending: Hex }>('txpool_status', [])).pending === '0x0'; i++) await sleep(20);
      lagging = await chain.publicClient.getBlockNumber({ cacheTime: 0 });
      copy = new Map([...rowsA].map(([k, v]) => [k, structuredClone(v)]));
    } finally {
      await anvil.rpc('evm_setIntervalMining', [1]);
    }
    expect([...copy.values()].map((r) => r.note?.call)).toEqual(['triggerFallback']);
    expect(sent(await first!)).toEqual(['fallback']);

    const lag: Lag = { dealOfAt: lagging };
    const b = await opened(copy, lag);
    const restarted = await EvmSettlement.restore(b.c, genesis, books, wall);
    const again = new OperatorTimeouts(restarted, { via: 'op-1', key: idempotencyOf, graceMs: 0 });
    expect(await restarted.recover()).toMatchObject({ failed: 0 });
    delete lag.dealOfAt;
    await b.base.release(restarted.drain().relayed);
    await new ChainSync(restarted, cursor).pass();
    expect({ book: restarted.behindStage(d.id), chain: { stage: (await restarted.stage(d.id)).stage } }).toEqual({ book: { stage: 'FallbackJudging' }, chain: { stage: 'FallbackJudging' } });

    const reports: TimeoutReport[] = [];
    for (let i = 0; i < 6; i++) {
      reports.push(await again.run());
      await b.base.release(restarted.drain().relayed);
      await jump(301);
    }
    const after = await restarted.stage(d.id);
    const alarm = again.nextAt();
    expect({
      sent: reports.flatMap((r) => sent(r)),
      deferred: reports.map((r) => r.deferred),
      stage: after.stage,
      book: restarted.behindStage(d.id),
      alarmWithin5Min: alarm !== null && alarm - wall() <= 300_000,
    }).toEqual({
      sent: ['default'],
      deferred: [0, 0, 0, 0, 0, 0],
      stage: 'Refunded',
      book: { stage: 'Refunded' },
      alarmWithin5Min: false,
    });
  }, 240_000);

  it("attack.t231-behind-stale-book-direct-takeover: a stranger's takeover no pass has read leaves a behind deal's book one stage back; the pass must take the contract's stage and send the default", async () => {
    const { s, sync, pass } = await node();
    const { rules, multicall } = chain.deployment;
    const d = new EvmDeal(s, cast, club, 't-232-rt-stale-book-direct');
    await ok(s, await d.offer());
    const accept = await d.accept();
    await ok(s, accept);
    const af = await d.agreeAndFund();
    const delivery = await d.deliver();
    if (accept.kind !== 'adjudicator_accept' || af.kind !== 'agree_and_fund' || delivery.kind !== 'deliver') throw new Error('unreachable');
    const sellerSignature = s.log().find((e) => e.commitmentId === d.id && e.type === 'commitment.offered')!.payload['sellerSignature'] as Hex;
    const bundle = encodeFunctionData({
      abi: chain.abis.multicall,
      functionName: 'aggregate3',
      args: [
        [
          { target: rules, allowFailure: false, callData: rulesCall('agreeAndFund', [termsView(d.terms), sellerSignature, acceptanceView(accept.message), agreeView(af.agree), { signature: af.funding.signature }]) },
          { target: rules, allowFailure: false, callData: rulesCall('deliver', [termsView(d.terms), deliveryView(delivery.delivery), delivery.delivery.signature]) },
        ],
      ],
    });
    await direct(watcher, multicall, bundle);
    expect(await sync.pass()).toMatchObject({ behind: 1 });
    await jump(4_830);
    await direct(watcher, rules, rulesCall('triggerFallback', [termsView(d.terms)]));
    expect({ book: s.behindStage(d.id), chain: { stage: (await s.stage(d.id)).stage } }).toEqual({ book: { stage: 'Delivered' }, chain: { stage: 'FallbackJudging' } });
    const r = await pass.run();
    expect({ sent: sent(r), refused: r.refused, stage: (await s.stage(d.id)).stage }).toEqual({ sent: ['default'], refused: [], stage: 'Refunded' });
  }, 120_000);

  it('attack.t231-budget-spent-without-a-send: a relay that refuses every send (the network above its gas cap) must not spend the daily budget', async () => {
    const { s } = await node();
    const deals = [await funded('t-231-rt-burn-1', s), await funded('t-231-rt-burn-2', s), await funded('t-231-rt-burn-3', s)];
    await jump(3_610);
    const books = s.drain();
    const capped = shimmed(new LiveChain({ deployment, rpcUrls: [anvil.rpcUrl], relayerKey: RELAYER, pollMs: 100, maxFeeGwei: 0.05 }));
    const spiked = await EvmSettlement.restore(capped, genesis, books, wall);
    let spent = 0;
    const budget: TimeoutBudget = {
      take: async () => {
        spent++;
        return true;
      },
      give: async () => {
        spent--;
      },
    };
    const pass = new OperatorTimeouts(spiked, { via: 'op-1', key: idempotencyOf, budget, graceMs: 0 });
    const before = await lanes();
    const refused: string[][] = [];
    for (let i = 0; i < 4; i++) refused.push((await pass.run()).refused.map((x) => x.detail));
    await jump(61);
    for (let i = 0; i < 4; i++) refused.push((await pass.run()).refused.map((x) => x.detail));
    expect(refused.flat().every((x) => /^relay_refused: .*above this node's cap/.test(x))).toBe(true);
    expect(refused.map((r) => r.length)).toEqual([1, 0, 0, 0, 1, 0, 0, 0]);
    expect(deals.map((d) => spiked.escrowState(d.id)!.kind)).toEqual(['Held', 'Held', 'Held']);
    expect({ transactions: (await lanes()) - before, budgetSpent: spent }).toEqual({ transactions: 0, budgetSpent: 0 });
    expect(pass.nextAt()!).toBeGreaterThan(wall() + 60_000);
  }, 180_000);

  it("attack.t231-round1-direct-reclaim-preempted: round 1's scenario 3a sends the buyer's own reclaim straight to the contract once deliverBy passed; the operators' pass must leave that call able to land", async () => {
    const { s, sync, pass } = await node({ graceMs: 60_000 });
    const d = await funded('t-231-rt-3a-direct', s);
    expect(pass.nextAt()).toBe(Date.parse(d.terms.timing.deliverBy) + 60_000);
    await jump(3_610);
    const before = await lanes();
    expect(await pass.run()).toMatchObject({ sent: [], reads: 0 });
    expect(await answer(cast.buyer.address, rulesCall('reclaim', [termsView(d.terms)]))).toBeNull();
    await direct(cast.buyer, chain.deployment.rules, rulesCall('reclaim', [termsView(d.terms)]));
    await jump(61);
    const late = await pass.run();
    expect(late.sent).toEqual([]);
    expect(late.refused.map((x) => x.detail)).toEqual([expect.stringMatching(/^contract revert WrongStage at block \d+$/)]);
    expect(s.escrowState(d.id)?.kind).toBe('Refunded');
    expect(await sync.pass()).toMatchObject({ applied: 0 });
    expect(pass.nextAt()).toBeNull();
    expect((await lanes()) - before).toBe(0);
  }, 120_000);

  it("attack.t231-party-trigger-races-pass (holds): a party's reclaim through the API, sent while the pass sends its own, makes one transaction in all, and both answer without an error", async () => {
    const { s, pass } = await node();
    const d = await funded('t-231-rt-race', s);
    await jump(3_610);
    const before = await lanes();
    const [r, party] = await Promise.all([pass.run(), s.trigger(d.id, 'reclaim', { via: 'op-2', idempotencyKey: 't-231-rt/party-reclaim' })]);
    expect(party.ok).toBe(true);
    expect(r.refused).toEqual([]);
    expect((await lanes()) - before).toBe(1);
    expect((await s.stage(d.id)).stage).toBe('Refunded');
    const carried = [r.sent.length, party.ok ? party.events.length : 0];
    expect(carried.filter((n) => n > 0)).toHaveLength(1);
  }, 120_000);

  it("attack.t231-late-triggers (holds): after the pass's offer expiry and default, a party's same trigger answers the state they left, sends nothing, and replays under its key", async () => {
    const { s, pass } = await node();
    const offer = new EvmDeal(s, cast, club, 't-231-rt-late-offer');
    await ok(s, await offer.offer());
    await ok(s, await offer.accept());
    const escalated = await funded('t-231-rt-late-escalated', s);
    await ok(s, await escalated.deliver());
    await ok(s, await escalated.decide('primary', 'escalate'));
    await jump(910);
    const r = await pass.run();
    expect(sent(r)).toEqual(['default']);
    expect(r.marked.map((x) => x.kind)).toEqual(['expire_offer']);
    const before = await lanes();
    const late = await Promise.all([s.trigger(offer.id, 'expire_offer', { via: 'op-2', idempotencyKey: 't-231-rt/late-1' }), s.trigger(escalated.id, 'default', { via: 'op-2', idempotencyKey: 't-231-rt/late-2' })]);
    expect(late.map((x) => (x.ok ? `${x.state.escrowState} ${x.events.length}` : x.problem.type))).toEqual(['Expired 0', 'Refunded 0']);
    const again = await s.trigger(offer.id, 'expire_offer', { via: 'op-2', idempotencyKey: 't-231-rt/late-1' });
    expect(again.ok && again.replayed).toBe(true);
    expect((await lanes()) - before).toBe(0);
  }, 120_000);

  it('attack.t231-mined-unapplied-send-goes-twice: a reclaim mined while the RPC trails must not be sent a second time by the next pass', async () => {
    const lag: Lag = {};
    const errors: string[] = [];
    const rows = new Map<string, LaneRow>();
    const a = await opened(rows, lag);
    const { s, pass } = await node({ onError: (e) => errors.push(e.message) }, a.c);
    const d = await funded('t-231-rt-twice', s);
    await a.base.release(s.drain().relayed);
    await jump(3_610);
    const trailing = await chain.publicClient.getBlockNumber({ cacheTime: 0 });
    Object.assign(lag, { head: trailing, simulateAt: trailing, missingAfter: trailing });
    const before = await lanes(a.base);
    const first = await pass.run();
    await jump(31);
    const second = await pass.run();
    expect(second.deferred).toBe(1);
    for (const k of Object.keys(lag)) delete lag[k as keyof Lag];
    const reverted = second.refused.map((x) => /0x[0-9a-f]{64}/.exec(x.detail)?.[0]).filter((h): h is string => !!h);
    const wasted = await Promise.all(reverted.map(async (h) => (await chain.publicClient.getTransactionReceipt({ hash: h as Hex })).gasUsed));
    expect({ firstError: errors.length, stage: (await s.stage(d.id)).stage }).toEqual({ firstError: 1, stage: 'Refunded' });
    expect(first.sent).toEqual([]);
    expect({ transactions: (await lanes(a.base)) - before, secondPass: second.refused.map((x) => x.detail.replace(/0x[0-9a-f]{64}/, '0x…')), gasWasted: wasted }).toEqual({ transactions: 1, secondPass: [], gasWasted: [] });
  }, 180_000);
});
