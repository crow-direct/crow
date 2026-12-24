import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { beaconRoundFor, wholeSecond } from '@holdback/core';
import type { Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EvmSettlement } from './evm-settlement.js';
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

describe.skipIf(!ready)('attack.round3: until a block is final, the contract is the truth (crow#1305)', () => {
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
      rpcUrls: [anvil.rpcUrl], relayerKey: testActor('round3-relayer').key, blockMs: 200, pollMs: 50, mintBatchMs: 50,
    });
    const estimate = chain.publicClient.estimateGas;
    Object.assign(chain.publicClient, { estimateGas: (a: Parameters<typeof estimate>[0]) => estimate(a).catch((e: Error) => (/gas floor exceeds the gas limit/.test(e.message) ? 1_000_000n : Promise.reject(e))) });
    for (const l of chain.lanes) await anvil.rpc('anvil_setBalance', [l.address, '0x56bc75e2d63100000']);
    genesis = await evmGenesis({ cast, token: d.token.toLowerCase(), chainId: anvil.chainId, rules: d.rules, start: wholeSecond(Date.now()), buyer: 0n });
    await chain.mint(cast.buyer.address, 10n ** 12n);
  }, 180_000);
  afterAll(async () => { await anvil?.stop(); });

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

  for (const how of ['the operator sends it again', 'the same transaction lands in a later block'] as const) {
    it(`attack.escalation-moved: an escalation the chain took back, then ${how}: the appeal adjudicator's decision still counts`, async () => {
      const { s, sync, deal, raw, top } = await takenBack(`esc-${how.length}`, 'decide', 'decide', 'escalate');
      await past(top);
      await sleep(5_000);
      await sync.pass();
      if (how.startsWith('the operator')) expect(await s.resend(deal.id)).toHaveLength(1);
      else { await anvil.rpc('eth_sendRawTransaction', [raw['decide']]); await sleep(800); }
      await sync.pass();
      expect([await stageOf(s, deal), (await s.state(deal.id))!.escrowState, sync.suspected()]).toEqual(['Escalated', 'Escalated', 0]);
      const state = s.escrowState(deal.id)!;
      const round = beaconRoundFor(state, 'appeal', 0)!;
      const d = (await chain.publicClient.readContract({ address: chain.deployment.rules, abi: chain.abis.rules, functionName: 'dealOf', args: [deal.id] })) as { t1: number };
      console.error('escalation', { book: (state as { escalation: { at: string; appealDecideBy: string } }).escalation.at, contractT1: new Date(Number(d.t1) * 1000).toISOString(), round });
      await sleep(2_000);
      const r = await s.submit(await deal.decide('appeal', 'accept', round), { via: 'op-1' }).catch((e: Error) => ({ ok: false as const, problem: { type: 'thrown', detail: e.message } }));
      const r2 = r.ok ? r : await s.submit(await deal.decide('appeal', 'accept', Number(d.t1) + 1), { via: 'op-1' }).catch((e: Error) => ({ ok: false as const, problem: { type: 'thrown', detail: e.message } }));
      console.error('appeal', r.ok ? 'ok' : r.problem, r2.ok ? 'ok' : r2.problem);
      expect(await stageOf(s, deal)).toBe('Released');
    }, 120_000);
  }

  it('attack.other-transaction: the same signed delivery reaches the contract in another transaction before the operator resends; the adjudicator can still decide', async () => {
    const { s, sync, deal, call, top } = await takenBack('other-tx', 'deliver', 'deliver');
    await past(top);
    await direct(call['deliver']!);
    await sync.pass();
    for (let i = 0; i < 3; i++) { skew += 61_000; await sleep(400); await sync.pass(); }
    expect(await stageOf(s, deal)).toBe('Delivered');
    const r = await s.submit(await deal.decide('primary', 'accept'), { via: 'op-1' });
    expect(r.ok ? 'ok' : r.problem.detail).toBe('ok');
  }, 120_000);

  it('attack.resend-unread: a resend that lands while its receipt cannot be read does not strand the deal', async () => {
    const { s, sync, deal, top } = await takenBack('resend-unread', 'deliver', 'deliver');
    await past(top);
    await sync.pass();
    const c = chain as unknown as { feesNow(): Promise<{ max: bigint; tip: bigint }> };
    const fees = c.feesNow.bind(chain);
    c.feesNow = async () => { const f = await fees(); return { max: f.max + 1_000n, tip: f.tip + 1n }; };
    const honest = chain.send.bind(chain);
    Object.assign(chain, { send: async (a: Parameters<typeof honest>[0]) => { await honest(a); throw new Error('HTTP request failed'); } });
    await expect(s.resend(deal.id)).rejects.toThrow(/HTTP request failed/);
    Object.assign(chain, { send: honest });
    c.feesNow = fees;
    await sleep(500);
    for (let i = 0; i < 3; i++) { skew += 61_000; await sleep(400); await sync.pass(); }
    expect(await stageOf(s, deal)).toBe('Delivered');
    const r = await s.submit(await deal.decide('primary', 'accept'), { via: 'op-1' });
    expect(r.ok ? 'ok' : r.problem.detail).toBe('ok');
  }, 120_000);

  it('attack.landed-after-rollback: a delivery the operator still had lands after its record went back; the adjudicator can still decide', async () => {
    const { s, sync, deal, raw, top } = await takenBack('late-land', 'deliver', 'deliver');
    await past(top);
    await sync.pass();
    skew += 61_000;
    await sleep(400);
    await sync.pass();
    expect((await s.state(deal.id))!.escrowState).toBe('Held');
    await anvil.rpc('eth_sendRawTransaction', [raw['deliver']]);
    await sleep(800);
    await sync.pass();
    expect(await stageOf(s, deal)).toBe('Delivered');
    const r = await s.submit(await deal.decide('primary', 'accept'), { via: 'op-1' });
    expect(r.ok ? 'ok' : r.problem.detail).toBe('ok');
  }, 120_000);

  it('attack.deep-rewrite: while finality stalls, a rewrite deeper than 30 minutes is found too', async () => {
    const s = await node();
    const sync = await syncAt(s);
    const deal = new EvmDeal(s, cast, genesis.club, 'deep');
    for (const k of STEPS.slice(0, 4)) await must(s, await deal[k as 'offer']());
    const snap = await anvil.rpc<Hex>('evm_snapshot', []);
    await must(s, await deal.decide('primary', 'accept'));
    await sleep(400);
    await sync.pass();
    await anvil.rpc('anvil_mine', ['0x2500']);
    await sync.pass();
    const top = await headNow();
    await anvil.rpc('evm_revert', [snap]);
    await anvil.rpc('anvil_mine', [`0x${(top - (await headNow()) + 20n).toString(16)}`]);
    await sync.pass();
    for (let i = 0; i < 3; i++) { skew += 61_000; await sleep(400); await sync.pass(); }
    expect((await s.state(deal.id))!.escrowState).toBe(await stageOf(s, deal));
  }, 120_000);

  it('attack.behind-unfunded: a trailed deal whose funding was taken back can be funded again, or expires', async () => {
    const a = await node();
    const b = await node();
    const sync = await syncAt(a);
    const deal = new EvmDeal(b, cast, genesis.club, 'behind-none');
    const offer = await deal.offer();
    const accept = await deal.accept();
    for (const n of [a, b]) for (const x of [offer, accept]) await must(n, x);
    const snap = await anvil.rpc<Hex>('evm_snapshot', []);
    const funding = await deal.agreeAndFund();
    await must(b, funding);
    await must(b, await deal.deliver());
    await sleep(400);
    await sync.pass();
    expect(a.behindStage(deal.id)).not.toBeNull();
    const top = await headNow();
    await anvil.rpc('evm_revert', [snap]);
    await past(top);
    await sync.pass();
    for (let i = 0; i < 3; i++) { skew += 61_000; await sleep(400); await sync.pass(); }
    expect(await stageOf(a, deal)).toBe('None');
    const shown = (await a.state(deal.id))!.escrowState;
    const r = await a.submit(funding, { via: 'op-1' });
    const after = await stageOf(a, deal);
    const timeouts = new OperatorTimeouts(a, { via: 'op-1', key: (id, kind) => `b/${id}/${kind}`, graceMs: 0 });
    skew += 2_000_000;
    await anvil.rpc('evm_increaseTime', [2_200]);
    await sleep(600);
    await timeouts.run();
    await a.submit(deal.trigger('expire_offer'), { via: 'op-1' });
    expect(shown).not.toBe('Held');
    expect(r.ok && after).toBe('Held');
  }, 120_000);

  it('attack.deep-rewrite-forever: after that rewrite is final, the deal still settles and its content still goes', async () => {
    skew = Number((await chain.publicClient.getBlock({ blockTag: 'latest' })).timestamp) * 1000 - Date.now();
    const s = await node();
    const sync = await syncAt(s);
    const deal = new EvmDeal(s, cast, genesis.club, 'deep-forever');
    for (const k of STEPS.slice(0, 4)) await must(s, await deal[k as 'offer']());
    const snap = await anvil.rpc<Hex>('evm_snapshot', []);
    await must(s, await deal.decide('primary', 'accept'));
    await sleep(400);
    await sync.pass();
    await anvil.rpc('anvil_mine', ['0x2500']);
    await sync.pass();
    const top = await headNow();
    await anvil.rpc('evm_revert', [snap]);
    await anvil.rpc('anvil_mine', [`0x${(top - (await headNow()) + 20n).toString(16)}`]);
    await sync.pass();
    await anvil.rpc('anvil_mine', ['0x100']);
    const late = Math.ceil((Date.parse(deal.terms.timing.fallbackBy) - wall()) / 1000) + 200;
    skew += late * 1000;
    await anvil.rpc('evm_increaseTime', [late + 200]);
    await sleep(800);
    const timeouts = new OperatorTimeouts(s, { via: 'op-1', key: (id, kind) => `df/${id}/${kind}`, graceMs: 0 });
    for (let i = 0; i < 5; i++) { await sync.pass(); await timeouts.run(); await sleep(500); }
    await anvil.rpc('anvil_mine', ['0x100']);
    expect([await s.settledForGood(deal.id), await s.heldFor(deal.id)]).toEqual([true, 0n]);
  }, 120_000);

  it('attack.other-transaction-outcome: that delivery is judged before its deadlines, not refunded', async () => {
    const { s, sync, deal, call, top } = await takenBack('other-tx-end', 'deliver', 'deliver');
    await past(top);
    await direct(call['deliver']!);
    await sync.pass();
    const timeouts = new OperatorTimeouts(s, { via: 'op-1', key: (id, kind) => `ot/${id}/${kind}`, graceMs: 0 });
    await s.submit(await deal.decide('primary', 'accept'), { via: 'op-1' });
    const late = Math.ceil((Date.parse(deal.terms.timing.fallbackBy) - wall()) / 1000) + 200;
    skew += late * 1000;
    await anvil.rpc('evm_increaseTime', [late + 200]);
    await sleep(800);
    for (let i = 0; i < 12 && !['Refunded', 'Released'].includes(await stageOf(s, deal)); i++) { await sync.pass(); await timeouts.run(); skew += 301_000; await anvil.rpc('evm_increaseTime', [301]); await sleep(500); }
    expect(await stageOf(s, deal)).toBe('Released');
  }, 120_000);

  it('attack.expired-then-funded: an offer marked expired keeps its terms while a rewrite can still bring its funding back', async () => {
    skew = 0;
    const a = await node();
    const b = await node();
    const sync = await syncAt(a);
    const now = Number((await chain.publicClient.getBlock({ blockTag: 'latest' })).timestamp) * 1000;
    skew = now - Date.now();
    const deal = new EvmDeal(b, cast, genesis.club, 'expired-funded');
    const [offer, accept] = [await deal.offer(), await deal.accept()];
    for (const n of [a, b]) for (const x of [offer, accept]) await must(n, x);
    const snap0 = await anvil.rpc<Hex>('evm_snapshot', []);
    const tx = await must(b, await deal.agreeAndFund());
    const raw = await anvil.rpc<Hex>('eth_getRawTransactionByHash', [tx!]);
    await anvil.rpc('evm_revert', [snap0]);
    const snap1 = await anvil.rpc<Hex>('evm_snapshot', []);
    const late = 1_900;
    skew += late * 1000;
    await anvil.rpc('evm_increaseTime', [late]);
    await sleep(600);
    await must(a, deal.trigger('expire_offer'));
    const deletable = await a.settledForGood(deal.id);
    if (deletable) await a.pruneSettled(deal.id);
    const top = await headNow();
    await anvil.rpc('evm_revert', [snap1]);
    await anvil.rpc('eth_sendRawTransaction', [raw]);
    await sleep(800);
    await past(top);
    await sync.pass();
    expect(await stageOf(a, deal)).toBe('Held');
    expect(deletable).toBe(false);
  }, 120_000);

  it('attack.false-final: one node that calls its newest block final does not end the wait', async () => {
    skew = Number((await chain.publicClient.getBlock({ blockTag: 'latest' })).timestamp) * 1000 - Date.now();
    const s = await node();
    const deal = new EvmDeal(s, cast, genesis.club, 'false-final');
    for (const k of STEPS) await must(s, k === 'decide' ? await deal.decide('primary', 'accept') : await deal[k]());
    const honest = chain.publicClient.getBlock;
    Object.assign(chain.publicClient, { getBlock: async (a: Parameters<typeof honest>[0]) => honest((a as { blockTag?: string }).blockTag === 'finalized' ? { blockTag: 'latest' } : a) });
    const good = await s.settledForGood(deal.id);
    Object.assign(chain.publicClient, { getBlock: honest });
    expect(good).toBe(false);
  }, 60_000);

  it('attack.one-node-fork: one node on another fork for a minute, its receipts included, does not set a paid deal back', async () => {
    const s = await node();
    const sync = await syncAt(s);
    const deal = new EvmDeal(s, cast, genesis.club, 'one-node');
    let tx: Hex | undefined;
    for (const k of STEPS) tx = await must(s, k === 'decide' ? await deal.decide('primary', 'accept') : await deal[k]());
    await sleep(400);
    await sync.pass();
    await sync.pass();
    const honest = { stage: s.stage.bind(s), getBlock: chain.publicClient.getBlock, receipt: chain.publicClient.getTransactionReceipt, request: chain.publicClient.request };
    const { TransactionReceiptNotFoundError } = await import('viem');
    Object.assign(s, { stage: async () => ({ stage: 'Delivered' }) });
    Object.assign(chain.publicClient, {
      getBlock: async (a: Parameters<typeof honest.getBlock>[0]) => ({ ...(await honest.getBlock(a)), hash: `0x${'ab'.repeat(32)}` }),
      getTransactionReceipt: async (a: { hash: Hex }) => { if (a.hash === tx) throw new TransactionReceiptNotFoundError({ hash: a.hash }); return honest.receipt(a); },
      request: async (a: { method: string }) => (a.method === 'eth_getLogs' ? [] : honest.request(a as never)),
    });
    await sleep(400);
    await sync.pass();
    skew += 61_000;
    await sleep(400);
    await sync.pass();
    const during = (await s.state(deal.id))!.escrowState;
    Object.assign(s, { stage: honest.stage });
    Object.assign(chain.publicClient, { getBlock: honest.getBlock, getTransactionReceipt: honest.receipt, request: honest.request });
    await sleep(400);
    for (let i = 0; i < 3; i++) { skew += 61_000; await sleep(400); await sync.pass(); }
    expect((await s.state(deal.id))!.escrowState).toBe('Released');
    expect(during).toBe('Released');
  }, 60_000);
});
