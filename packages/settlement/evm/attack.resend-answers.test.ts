import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DRAND_QUICKNET, DRAND_QUICKNET_CHAIN_HASH, holdbackDomain, panelSeed, rulebookHash, signMessage, wholeSecond, type Club, type Decision, type Hex32, type Mandate, type SettlementEvent } from '@holdback/core';
import { keccak256, parseTransaction, sha256, stringToBytes, toHex, type Address, type Hex } from 'viem';
import { foundry } from 'viem/chains';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { revertData, revertName } from './errors.js';
import { ContractRefused, EvmSettlement, type Book } from './evm-settlement.js';
import { LiveChain } from './live.js';
import { ChainSync } from './sync.js';
import { evmCast, evmGenesis, EvmDeal, testActor } from './testing.js';
import { anvilAvailable, ANVIL_DEPLOYER_KEY, artifact, EvmWorld } from './world.js';

const root = join(import.meta.dirname, '..', '..', '..');
const ready = anvilAvailable() && ['HoldbackRules', 'DrandQuicknetBeacon'].every((n) => existsSync(join(root, 'contracts', 'out', `${n}.sol`, `${n}.json`)));
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const MARGIN = 29;
const ROUND = 32456478;
const { signature } = (JSON.parse(readFileSync(join(root, 'fixtures/beacon/drand-quicknet.json'), 'utf8')) as { rounds: Array<{ round: number; signature: string }> }).rounds.find((r) => r.round === ROUND)!;
const JUDGE_BY = DRAND_QUICKNET.genesis + 3 * (ROUND - 2) + 1 - MARGIN;
const iso = (sec: number) => wholeSecond(sec * 1000);

type Setup = { anvil: EvmWorld; chain: LiveChain; genesis: Awaited<ReturnType<typeof evmGenesis>>; now: () => number; pass: (sec: number) => Promise<void>; club: Club };

async function setup(o: { startAt?: number; drand?: boolean; receiptTimeoutMs?: number; rebroadcastMs?: number } = {}): Promise<Setup> {
  const anvil = await EvmWorld.start(root, { blockTimeSec: 0.2, token: 'test-usdc', ...(o.startAt ? { startAt: o.startAt } : {}) });
  const d = anvil.deployment;
  let { rules, beacon } = d;
  if (o.drand) {
    beacon = await put(anvil, 'DrandQuicknetBeacon.sol', 'DrandQuicknetBeacon', [250_000n]);
    rules = await put(anvil, 'HoldbackRules.sol', 'HoldbackRules', [d.escrow, d.erc3009Collector, anvil.expiryMargin, beacon, d.token, BigInt(MARGIN)]);
  }
  const chain = new LiveChain({
    deployment: { chainId: anvil.chainId, fromBlock: Number(d.fromBlock), token: { address: d.token, ...anvil.tokenDomain, symbol: 'tUSDC', decimals: 6 }, escrow: d.escrow, erc3009Collector: d.erc3009Collector, multicall: d.multicall, rules, beacon, expiryMarginSec: Number(anvil.expiryMargin), appliesCure: anvil.appliesCure, appliesCancel: anvil.appliesCancel, ...(o.drand ? { beaconMarginSec: MARGIN } : {}) },
    rpcUrls: [anvil.rpcUrl], relayerKey: testActor('answers-relayer').key, blockMs: 200, pollMs: 50, mintBatchMs: 50, ...(o.receiptTimeoutMs ? { receiptTimeoutMs: o.receiptTimeoutMs } : {}), ...(o.rebroadcastMs ? { rebroadcastMs: o.rebroadcastMs } : {}),
  });
  const estimate = chain.publicClient.estimateGas;
  Object.assign(chain.publicClient, { estimateGas: (a: Parameters<typeof estimate>[0]) => estimate(a).catch((e: Error) => (/gas floor exceeds the gas limit/.test(e.message) ? 1_000_000n : Promise.reject(e))) });
  for (const l of chain.lanes) await anvil.rpc('anvil_setBalance', [l.address, '0x56bc75e2d63100000']);
  let ahead = Number((await anvil.publicClient.getBlock()).timestamp) * 1000 - Date.now();
  const now = () => Date.now() + ahead;
  const cast = evmCast();
  const genesis = await evmGenesis({ cast, token: d.token.toLowerCase(), chainId: anvil.chainId, rules, start: wholeSecond(now()), buyer: 0n });
  let { club } = genesis;
  if (o.drand) {
    const rulebook = { ...club.rulebook, randomness: { source: 'drand-quicknet' as const, chainHash: DRAND_QUICKNET_CHAIN_HASH } };
    club = { ...club, rulebook, rulebookHash: rulebookHash(rulebook) };
    genesis.genesis.clubs = [club];
  }
  await chain.mint(cast.buyer.address, 10n ** 12n);
  return { anvil, chain, genesis, club, now, pass: async (sec) => { ahead += sec * 1000; await anvil.rpc('evm_increaseTime', [sec]); await sleep(500); } };
}

async function put(anvil: EvmWorld, file: string, name: string, args: unknown[]): Promise<Address> {
  const a = artifact(root, file, name);
  const w = anvil.wallet(ANVIL_DEPLOYER_KEY);
  const hash = await w.deployContract({ abi: a.abi, bytecode: a.bytecode, args, account: w.account!, chain: foundry } as Parameters<typeof w.deployContract>[0]);
  return (await anvil.receipt(hash)).contractAddress!;
}

const restore = (x: Setup, saved?: { books: Map<Hex32, Book>; events: SettlementEvent[] }) => EvmSettlement.restore(x.chain, { ...x.genesis.genesis, simSeed: `0x${'00'.repeat(32)}` }, saved && { books: [...saved.books], events: saved.events, mandates: [] }, x.now);
const must = async (s: EvmSettlement, sub: Parameters<EvmSettlement['submit']>[0]) => {
  const r = await s.submit(sub, { via: 'op-1' });
  if (!r.ok) throw new Error(`${r.problem.type}: ${r.problem.detail}`);
};
const stepsOf = (s: EvmSettlement, deal: EvmDeal) => (s as unknown as { books: Map<Hex32, Book> }).books.get(deal.id)!.steps!;
const why = (p: Promise<string[]>) => p.then((sent) => `sent ${sent.length}`, (e: Error) => (e instanceof ContractRefused ? `CONTRACT REFUSED: ${e.message}` : `no answer: ${e.message}`));

async function loseLast(x: Setup, s: EvmSettlement, before: () => Promise<void>) {
  const head = await x.chain.publicClient.getBlockNumber({ cacheTime: 0 });
  const sync = new ChainSync(s, { block: head.toString(), hash: (await x.chain.publicClient.getBlock({ blockNumber: head })).hash! });
  const snapshot = await x.anvil.rpc<Hex>('evm_snapshot', []);
  await before();
  await sleep(400);
  await sync.pass();
  const top = await x.chain.publicClient.getBlockNumber({ cacheTime: 0 });
  expect(await x.anvil.rpc<boolean>('evm_revert', [snapshot])).toBe(true);
  while ((await x.chain.publicClient.getBlockNumber({ cacheTime: 0 })) <= top + 1n) await sleep(100);
  await sync.pass();
  expect(sync.suspected()).toBe(1);
  return sync;
}

async function pricedApart(x: Setup): Promise<void> {
  const { baseFeePerGas } = await x.anvil.publicClient.getBlock();
  Object.assign(x.chain, { fees: { at: Date.now() + 3_600_000, base: 2n * baseFeePerGas! + 1_000_000_000n, tip: 1_000_000n } });
}

async function lowLane(x: Setup, s: EvmSettlement, deal: EvmDeal, named: string) {
  const step = stepsOf(s, deal).at(-1)!;
  const from = x.chain.senderFor(deal.id);
  const tx = { account: from, to: step.to!, data: step.data };
  const enough = await x.chain.publicClient.estimateGas(tx);
  const abi = (s as unknown as { abi: Parameters<typeof revertName>[0] }).abi;
  const fees = () => (x.chain as unknown as { feesNow(): Promise<{ max: bigint; tip: bigint }> }).feesNow();
  const answers: string[] = [];
  let seen = 0;
  for (let gas = 22_000n; gas < enough; gas += enough > 200_000n ? 12_000n : 2_000n) {
    const fee = await fees();
    const { base, tip } = (x.chain as unknown as { fees: { base: bigint; tip: bigint } }).fees;
    Object.assign(x.chain, { fees: { at: Date.now() + 3_600_000, base, tip } });
    await x.anvil.rpc('anvil_setBalance', [from, toHex(gas * fee.max)]);
    const name = await x.chain.publicClient.estimateGas({ ...tx, maxFeePerGas: fee.max, maxPriorityFeePerGas: fee.tip }).then(() => undefined, (e: unknown) => revertName(abi, revertData(e)));
    if (name !== named) continue;
    seen++;
    answers.push(await why(s.resend(deal.id)));
  }
  Object.assign(x.chain, { fees: null });
  await x.anvil.rpc('anvil_setBalance', [from, '0x56bc75e2d63100000']);
  return { seen, answers };
}

describe.skipIf(!ready)(`attack.answers: what counts as the contract's answer to a resend (crow#1329)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  it("attack.answers.drand: a lane with too little gas for the drand proof of a fallback's decision; the contract's NotEnoughGas is no answer, and the decision is sent once the lane is filled", async () => {
    const x = await setup({ startAt: JUDGE_BY - 1_800, drand: true });
    try {
      const s = await restore(x);
      const cast = evmCast();
      const t = Math.floor(x.now() / 1000);
      const timing = { offerExpiresAt: iso(t + 300), fundBy: iso(t + 600), deliverBy: iso(JUDGE_BY - 600), judgeBy: iso(JUDGE_BY), fallbackBy: iso(JUDGE_BY + 3_600), appealWindowSec: 0, appealDecideSec: 300, rejectGraceSec: 0, maxSubmissions: 1 as const };
      const deal = new EvmDeal(s, cast, x.club, 'drand-low-lane', undefined, undefined, undefined, { timing });
      for (const k of ['offer', 'accept', 'agreeAndFund', 'deliver'] as const) await must(s, await deal[k]());
      await x.pass(JUDGE_BY + 90 - Math.floor(x.now() / 1000));
      await must(s, deal.trigger('fallback'));
      const value = sha256(`0x${signature}`);
      Object.assign(s, { beacon: () => value });
      const sub = await deal.decide('fallback', 'accept', ROUND);
      if (sub.kind !== 'decide') throw new Error('unreachable');
      const { signature: _s, ...body } = { ...sub.message, seed: panelSeed(deal.id, 'fallback', 1, value), beacon: { source: 'drand-quicknet' as const, round: ROUND, value, signature: `0x${signature}` as Hex } }; // eslint-disable-line @typescript-eslint/no-unused-vars
      const message = { ...body, signature: await signMessage(cast.fallback.key, s.domain, body) } as Decision;
      await loseLast(x, s, async () => {
        await must(s, { kind: 'decide', message });
        expect((await s.stage(deal.id)).stage).toBe('Released');
      });
      const { seen, answers } = await lowLane(x, s, deal, 'NotEnoughGas');
      expect(seen).toBeGreaterThan(0);
      expect(answers.filter((a) => a.startsWith('CONTRACT'))).toEqual([]);
      expect(answers.filter((a) => /short of test ETH/.test(a)).length).toBeGreaterThan(0);
      expect([answers.filter((a) => a.startsWith('sent')), (await s.stage(deal.id)).stage]).toEqual([[], 'FallbackJudging']);
      await pricedApart(x);
      expect(await why(s.resend(deal.id))).toBe('sent 1');
      expect((await s.stage(deal.id)).stage).toBe('Released');
    } finally {
      await x.anvil.stop();
    }
  }, 180_000);

  it('attack.answers.wallet: a seller whose signer is a contract wallet, and a lane with too little gas to check it; BadSignature is no answer, and the delivery is sent once the lane is filled', async () => {
    const x = await setup();
    try {
      const cast = evmCast();
      const wallet = await put(x.anvil, 'ContractSigners.sol', 'SwitchWallet', [cast.seller.address]);
      const principal = testActor('answers-principal');
      const base = x.genesis.genesis.mandates.find((m) => m.agent === cast.seller.address)!;
      const { signature: _s, ...body } = { ...base, type: 'Mandate' as const, principal: principal.address, agent: wallet, nonce: keccak256(stringToBytes('answers')) }; // eslint-disable-line @typescript-eslint/no-unused-vars
      const { type: _t, ...mandate } = body; // eslint-disable-line @typescript-eslint/no-unused-vars
      x.genesis.genesis.mandates.push({ ...mandate, signature: await signMessage(principal.key, holdbackDomain(x.chain.chainId, x.chain.deployment.rules), body) } as Mandate);
      const s = await restore(x);
      const deal = new EvmDeal(s, cast, x.club, 'wallet-low-lane', undefined, undefined, undefined, { seller: wallet, sellerPayoutAddress: cast.seller.address });
      for (const k of ['offer', 'accept', 'agreeAndFund'] as const) await must(s, await deal[k]());
      await loseLast(x, s, async () => must(s, await deal.deliver()));
      const { seen, answers } = await lowLane(x, s, deal, 'BadSignature');
      expect(seen).toBeGreaterThan(0);
      expect(answers.filter((a) => a.startsWith('CONTRACT'))).toEqual([]);
      expect([answers.filter((a) => a.startsWith('sent')), (await s.stage(deal.id)).stage]).toEqual([[], 'Held']);
      await pricedApart(x);
      expect(await why(s.resend(deal.id))).toBe('sent 1');
      expect((await s.stage(deal.id)).stage).toBe('Delivered');
    } finally {
      await x.anvil.stop();
    }
  }, 180_000);
});

describe.skipIf(!ready)(`attack.late: a resend that lands after the operator stopped waiting (crow#1329)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  let x: Setup;
  beforeAll(async () => { x = await setup({ receiptTimeoutMs: 1_500 }); }, 120_000);
  afterAll(async () => { await x?.anvil.stop(); });
  afterEach(() => void Object.assign(x.chain, { fees: null }));
  const lostHash = (s: EvmSettlement, deal: EvmDeal) => stepsOf(s, deal).at(-1)!.tx;
  const triedHashes = (s: EvmSettlement, deal: EvmDeal) => stepsOf(s, deal).at(-1)!.sent?.hashes ?? [];

  async function lostDelivery(tag: string) {
    const s = await restore(x);
    const deal = new EvmDeal(s, evmCast(), x.club, tag);
    for (const k of ['offer', 'accept', 'agreeAndFund'] as const) await must(s, await deal[k]());
    const sync = await loseLast(x, s, async () => must(s, await deal.deliver()));
    const from = x.chain.senderFor(deal.id);
    const used = () => x.anvil.publicClient.getTransactionCount({ address: from });
    return { s, deal, sync, used, at: await used(), from };
  }
  const held = async <T>(f: () => Promise<T>): Promise<T> => (x.anvil as unknown as { miner: { paused<U>(f: () => Promise<U>): Promise<U> } }).miner.paused(f);
  const swallow = () => {
    const pc = x.chain.publicClient;
    const honest = pc.sendRawTransaction;
    const raws: Hex[] = [];
    Object.assign(pc, { sendRawTransaction: async (a: { serializedTransaction: Hex }) => (raws.push(a.serializedTransaction), keccak256(a.serializedTransaction)) });
    return { raws, end: () => void Object.assign(pc, { sendRawTransaction: honest }) };
  };

  it('attack.late.between: it lands between two tries; it is found, not sent again, and not counted as failed', async () => {
    const { s, deal, sync, used, at } = await lostDelivery('late-between');
    await pricedApart(x);
    const node = swallow();
    expect(await why(s.resend(deal.id))).toMatch(/no answer: .*was not mined within/);
    node.end();
    expect(triedHashes(s, deal)).not.toContain(lostHash(s, deal));
    await x.anvil.rpc('eth_sendRawTransaction', [node.raws[0]]);
    await sleep(700);
    expect(await why(s.resend(deal.id))).toBe('sent 1');
    expect([await used(), (await s.stage(deal.id)).stage, stepsOf(s, deal).at(-1)!.reverts]).toEqual([at + 1, 'Delivered', undefined]);
    await sync.pass();
    expect([sync.suspected(), (await s.state(deal.id))!.escrowState]).toEqual([0, 'Delivered']);
  }, 120_000);

  it('attack.late.waiting: it sits in the node through two tries and a restart; one transaction is sent in all, and it lands once', async () => {
    const { s, deal, used, at, from } = await lostDelivery('late-waiting');
    await pricedApart(x);
    const again = await held(async () => {
      expect(await why(s.resend(deal.id))).toMatch(/no answer: .*was not mined within/);
      expect(triedHashes(s, deal)).not.toContain(lostHash(s, deal));
      const { books, events } = s.drain();
      const b = await restore(x, { books: new Map(books), events });
      expect(await why(b.resend(deal.id))).toMatch(/no answer: .*was not mined within/);
      expect(await x.anvil.publicClient.getTransactionCount({ address: from, blockTag: 'pending' })).toBe(at + 1);
      return b;
    });
    await sleep(700);
    expect(await why(again.resend(deal.id))).toBe('sent 1');
    expect([await used(), (await s.stage(deal.id)).stage, stepsOf(again, deal).at(-1)!.reverts]).toEqual([at + 1, 'Delivered', undefined]);
  }, 120_000);

  it('attack.late.same: the resend is priced as the lost transaction was, so it is the same transaction; once it lands nothing more is sent, and the step counts as found', async () => {
    await pricedApart(x);
    const { s, deal, sync, used, at } = await lostDelivery('late-same');
    await held(async () => {
      expect(await why(s.resend(deal.id))).toMatch(/no answer: .*was not mined within/);
      expect(triedHashes(s, deal)).toEqual([lostHash(s, deal)]);
    });
    await sleep(700);
    expect(await why(s.resend(deal.id))).toBe('sent 0');
    expect([await used(), (await s.stage(deal.id)).stage, stepsOf(s, deal).at(-1)!.reverts]).toEqual([at + 1, 'Delivered', undefined]);
    await sync.pass();
    expect([sync.suspected(), (await s.state(deal.id))!.escrowState]).toEqual([0, 'Delivered']);
  }, 120_000);

  it('attack.late.fee: gas went up while the first try was lost; the same place in the lane is used again with a higher fee, and it lands', async () => {
    const { s, deal, used, at } = await lostDelivery('late-fee');
    const node = swallow();
    expect(await why(s.resend(deal.id))).toMatch(/no answer: .*was not mined within/);
    node.end();
    await x.anvil.rpc('anvil_setNextBlockBaseFeePerGas', [toHex(8_000_000_000n)]);
    await sleep(400);
    Object.assign(x.chain, { fees: null });
    expect(await why(s.resend(deal.id))).toBe('sent 1');
    expect([await used(), (await s.stage(deal.id)).stage]).toEqual([at + 1, 'Delivered']);
  }, 120_000);

  it('attack.late.nonce-used: the node lost it and another transaction took its place in the lane; it is sent anew and lands', async () => {
    const { s, deal, used, at } = await lostDelivery('late-nonce');
    const node = swallow();
    expect(await why(s.resend(deal.id))).toMatch(/no answer: .*was not mined within/);
    node.end();
    const other = await x.chain.send({ lane: deal.id, to: evmCast().stranger.address, data: '0x' });
    expect([other.status, await used()]).toEqual(['success', at + 1]);
    expect(await why(s.resend(deal.id))).toBe('sent 1');
    expect([await used(), (await s.stage(deal.id)).stage]).toEqual([at + 2, 'Delivered']);
  }, 120_000);
});

describe.skipIf(!ready)(`attack.wait: how long one resend may hold a pass (crow#1329)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  it('attack.wait.default: on the live settings a resend that never lands is given 20 s, not 180 s', async () => {
    const x = await setup();
    try {
      const s = await restore(x);
      const deal = new EvmDeal(s, evmCast(), x.club, 'wait-default');
      for (const k of ['offer', 'accept', 'agreeAndFund'] as const) await must(s, await deal[k]());
      await loseLast(x, s, async () => must(s, await deal.deliver()));
      Object.assign(x.chain.publicClient, { sendRawTransaction: async (a: { serializedTransaction: Hex }) => keccak256(a.serializedTransaction) });
      const from = performance.now();
      expect(await why(s.resend(deal.id))).toMatch(/no answer: .*was not mined within 20 s/);
      expect(performance.now() - from).toBeLessThan(25_000);
    } finally {
      await x.anvil.stop();
    }
  }, 60_000);
});

describe.skipIf(!ready)(`attack.place: another deal on a lane where a transaction waits (crow#1329)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  let x: Setup;
  beforeAll(async () => { x = await setup({ rebroadcastMs: 800, receiptTimeoutMs: 25_000 }); }, 120_000);
  afterAll(async () => { await x?.anvil.stop(); });
  afterEach(() => void Object.assign(x.chain, { fees: null }));
  const paused = async <T>(f: () => Promise<T>): Promise<T> => (x.anvil as unknown as { miner: { paused<U>(f: () => Promise<U>): Promise<U> } }).miner.paused(f);
  const used = (a: Address) => x.anvil.publicClient.getTransactionCount({ address: a });
  const GAS_UP = toHex(8_000_000_000n);
  const baseFee = async (wei: Hex) => {
    await x.anvil.rpc('anvil_setNextBlockBaseFeePerGas', [wei]);
    Object.assign(x.chain, { fees: null });
  };
  const dear = async (wei: Hex = GAS_UP) => {
    await baseFee(wei);
    const timer = setInterval(() => void x.anvil.rpc('anvil_setNextBlockBaseFeePerGas', [wei]).catch(() => undefined), 60);
    return async () => {
      clearInterval(timer);
      await baseFee(toHex(1_000_000_000n));
      await sleep(500);
    };
  };

  async function twoDeals(tag: string) {
    const s = await restore(x);
    const deal = new EvmDeal(s, evmCast(), x.club, tag);
    for (const k of ['offer', 'accept', 'agreeAndFund'] as const) await must(s, await deal[k]());
    let other: EvmDeal | undefined;
    for (let i = 0; !other; i++) {
      const d = new EvmDeal(s, evmCast(), x.club, `${tag}-${i}`);
      if (x.chain.senderFor(d.id) === x.chain.senderFor(deal.id)) other = d;
    }
    for (const k of ['offer', 'accept', 'agreeAndFund'] as const) await must(s, await other[k]());
    await loseLast(x, s, async () => must(s, await deal.deliver()));
    const lane = x.chain.senderFor(deal.id);
    const stages = async () => [(await s.stage(deal.id)).stage, (await s.stage(other.id)).stage];
    return { s, deal, other, lane, stages, at: await used(lane) };
  }
  const brief = (o: object) => {
    const send = x.chain.send.bind(x.chain);
    Object.assign(x.chain, { send: (tx: Parameters<typeof send>[0]) => send(tx.waitMs ? { ...tx, ...o } : tx) });
    return () => void Object.assign(x.chain, { send });
  };

  it.each([['counts it', true], ['does not count it', false]])('attack.place.low-fee: a resend waits in the node with too low a fee and the node %s as pending; another deal on the lane lands at once, each call lands once, and nothing counts as failed', async (_, counts) => {
    const { s, deal, other, lane, stages, at } = await twoDeals(`place-low-${counts}`);
    const pc = x.chain.publicClient;
    const honest = { count: pc.getTransactionCount, fees: pc.getFeeHistory };
    const end = brief({ waitMs: 1_000 });
    let calm = async (): Promise<void> => undefined;
    try {
      const old = await pc.getFeeHistory({ blockCount: 1, rewardPercentiles: [50] });
      const trying = await paused(async () => {
        const first = await why(s.resend(deal.id));
        calm = await dear();
        return first;
      });
      expect(old.baseFeePerGas[0]!).toBeLessThan(2_000_000_000n);
      expect(trying).toMatch(/no answer: .*was not mined within/);
      await sleep(600);
      expect(await used(lane)).toBe(at);
      if (counts) Object.assign(pc, { getTransactionCount: async (a: { blockTag?: string }) => { const n = await honest.count(a as never); return a.blockTag === 'pending' && n === at ? n + 1 : n; } });
      const from = performance.now();
      await must(s, await other.deliver());
      expect(performance.now() - from).toBeLessThan(10_000);
      expect([await stages(), await used(lane)]).toEqual([['Held', 'Delivered'], at + 1]);
      end();
      expect(await why(s.resend(deal.id))).toBe('sent 1');
      expect([await stages(), await used(lane), stepsOf(s, deal).at(-1)!.reverts]).toEqual([['Delivered', 'Delivered'], at + 2, undefined]);
    } finally {
      end();
      Object.assign(pc, { getTransactionCount: honest.count });
      await calm();
    }
  }, 120_000);

  it.each([
    ['the waiting one lands first after all, and the other call is lost', 'lands'],
    ['the waiting one lands just before the broadcast, so the node answers "nonce too low"', 'refused'],
    ['the other call lands, but its broadcast is repeated and answered "nonce too low"', 'repeated'],
  ] as const)("attack.place.race: another deal's call meets the old transaction: %s; it lands once", async (_, how) => {
    const { s, deal, other, lane, stages, at } = await twoDeals(`place-race-${how}`);
    await pricedApart(x);
    const pc = x.chain.publicClient;
    const honest = pc.sendRawTransaction;
    const kept: Hex[] = [];
    Object.assign(pc, { sendRawTransaction: async (a: { serializedTransaction: Hex }) => (kept.push(a.serializedTransaction), keccak256(a.serializedTransaction)) });
    const end = brief({ waitMs: 500 });
    expect(await why(s.resend(deal.id))).toMatch(/no answer: .*was not mined within/);
    end();
    Object.assign(x.chain, { fees: null });
    expect(stepsOf(s, deal).at(-1)!.sent!.hashes).not.toContain(stepsOf(s, deal).at(-1)!.tx);
    const landed = async () => { while ((await used(lane)) === at) await sleep(50); await sleep(300); };
    let first = true;
    Object.assign(pc, { sendRawTransaction: async (a: { serializedTransaction: Hex }) => {
      if (!first) return honest(a as never);
      first = false;
      if (how === 'repeated') await honest(a as never);
      else await x.anvil.rpc('eth_sendRawTransaction', [kept[0]]);
      if (how === 'lands') return keccak256(a.serializedTransaction);
      await landed();
      return honest(a as never);
    } });
    try {
      await must(s, await other.deliver());
    } finally {
      Object.assign(pc, { sendRawTransaction: honest });
    }
    expect([await stages(), await used(lane)]).toEqual(how === 'repeated' ? [['Held', 'Delivered'], at + 1] : [['Delivered', 'Delivered'], at + 2]);
    expect(await why(s.resend(deal.id))).toBe('sent 1');
    expect([await stages(), await used(lane), stepsOf(s, deal).at(-1)!.reverts]).toEqual([['Delivered', 'Delivered'], at + 2, undefined]);
  }, 120_000);

  it('attack.place.underpriced: the node answers that a transaction already waits in that place with a fee as high; the call is signed again in the same place with a higher fee, and lands once', async () => {
    const { other, lane, stages, at, s } = await twoDeals('place-underpriced');
    const pc = x.chain.publicClient;
    const honest = pc.sendRawTransaction;
    const sent: Array<{ nonce: number; max: bigint }> = [];
    Object.assign(pc, { sendRawTransaction: async (a: { serializedTransaction: Hex }) => {
      const t = parseTransaction(a.serializedTransaction as never);
      sent.push({ nonce: t.nonce!, max: t.maxFeePerGas! });
      if (sent.length === 1) throw Object.assign(new Error('replacement transaction underpriced'), { code: -32000 });
      return honest(a as never);
    } });
    try {
      await must(s, await other.deliver());
    } finally {
      Object.assign(pc, { sendRawTransaction: honest });
    }
    expect(sent.map((t) => t.nonce)).toEqual([at, at]);
    expect(sent[1]!.max).toBeGreaterThanOrEqual((sent[0]!.max * 5n) / 4n);
    expect([await stages(), await used(lane)]).toEqual([['Held', 'Delivered'], at + 1]);
  }, 120_000);

  it('attack.place.healthy: a transaction that still lands within 3 s keeps its place, and the next call goes behind it', async () => {
    const lane = x.chain.senderFor(`0x${'00'.repeat(32)}`);
    const [a, b] = [testActor('place-a').address, testActor('place-b').address];
    const at = await used(lane);
    const key = x.chain.secretsForTest()[1]!;
    const { privateKeyToAccount } = await import('viem/accounts');
    const raw = await privateKeyToAccount(key).signTransaction({ chainId: x.chain.chainId, type: 'eip1559', to: a, value: 1n, gas: 21_000n, nonce: at, maxFeePerGas: 10_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n });
    const sending = await paused(async () => {
      await x.anvil.rpc('eth_sendRawTransaction', [raw]);
      x.chain.rewritten();
      const p = x.chain.send({ lane: `0x${'00'.repeat(32)}`, to: b, data: '0x', value: 1n });
      await sleep(1_200);
      return { p };
    });
    expect((await sending.p).status).toBe('success');
    expect([await x.anvil.publicClient.getBalance({ address: a }), await x.anvil.publicClient.getBalance({ address: b }), await used(lane)]).toEqual([1n, 1n, at + 2]);
  }, 60_000);

  it('attack.place.dearer: gas goes up to 15 gwei, beyond one raise of 25 %, while an ordinary call waits, and the node keeps a transaction whose fee is too low waiting; its fee follows within seconds, so the next deal on the lane does not wait out the 180 s either', async () => {
    const lane = `0x${'00'.repeat(32)}`;
    const from = x.chain.senderFor(lane);
    const at = await used(from);
    const pc = x.chain.publicClient;
    const honest = pc.sendRawTransaction;
    Object.assign(pc, { sendRawTransaction: async (a: { serializedTransaction: Hex }) => {
      const { baseFeePerGas } = await x.anvil.publicClient.getBlock();
      return parseTransaction(a.serializedTransaction as never).maxFeePerGas! < baseFeePerGas! ? keccak256(a.serializedTransaction) : honest(a as never);
    } });
    let calm = async (): Promise<void> => undefined;
    const start = performance.now();
    try {
      const { first, next } = await paused(async () => {
        const first = x.chain.send({ lane, to: evmCast().stranger.address, data: '0x' });
        while ((await x.anvil.publicClient.getTransactionCount({ address: from, blockTag: 'pending' })) === at) await sleep(50);
        const next = x.chain.send({ lane, to: evmCast().stranger.address, data: '0x' });
        calm = await dear(toHex(15_000_000_000n));
        return { first, next };
      });
      expect([(await first).status, (await next).status, await used(from)]).toEqual(['success', 'success', at + 2]);
      expect(performance.now() - start).toBeLessThan(12_000);
    } finally {
      Object.assign(pc, { sendRawTransaction: honest });
      await calm();
    }
  }, 60_000);
});
