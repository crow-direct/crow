import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Decision, EarlyAccept, MutualSettlement } from '@holdback/core';
import { encodeFunctionData } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decisionView, deliveryView, earlyAcceptView, releasedKey, mutualView, NO_DELIVERY, termsView } from './encode.js';
import { must, newSettlement } from './gas.js';
import { EvmDeal } from './testing.js';
import { OperatorTimeouts } from './timeouts.js';
import { anvilAvailable, EvmWorld } from './world.js';

const root = join(import.meta.dirname, '..', '..', '..');
const ready = anvilAvailable() && existsSync(join(root, 'contracts', 'out', 'HoldbackRules.sol', 'HoldbackRules.json'));
const PRICE = 2_000_000_000n;
const FEE = 50_000_000n;
const GRACE = 600;

describe.skipIf(!ready)('the grace period after a reject on the EVM adapter (ADR-0048, crow#982)', () => {
  let world: EvmWorld;
  beforeAll(async () => {
    world = await EvmWorld.start(root);
  }, 60_000);
  afterAll(async () => {
    await world?.stop();
  });

  async function delivering(tag: string, grace = GRACE) {
    const { chain, cast, club } = await newSettlement(world);
    const plain = new EvmDeal(chain, cast, club, tag);
    const d = new EvmDeal(chain, cast, club, tag, PRICE, FEE, undefined, { timing: { ...plain.terms.timing, rejectGraceSec: grace } });
    for (const s of [d.offer(), d.accept(), d.agreeAndFund()]) await must(chain, cast, s);
    return { chain, cast, d };
  }
  async function delivered(tag: string) {
    const x = await delivering(tag);
    await must(x.chain, x.cast, x.d.deliver());
    return x;
  }
  async function rejected(tag: string) {
    const x = await delivered(tag);
    await must(x.chain, x.cast, x.d.decide('primary', 'reject'));
    return x;
  }
  const at = (now: string) => Math.floor(Date.parse(now) / 1000) + 1;
  type X = Awaited<ReturnType<typeof delivered>>;
  const direct = (x: X, fn: string, args: unknown[], key = x.cast.stranger.key) => world.send({ key, to: world.deployment.rules, data: encodeFunctionData({ abi: world.abis.rules, functionName: fn, args }) }, at(x.chain.now()));
  const endOf = (x: X) => {
    const s = x.chain.escrowState(x.d.id);
    if (s?.kind !== 'Rejected') throw new Error(`the book is ${s?.kind}, not Rejected`);
    return s.graceEndsAt;
  };
  const closed = async (x: X, stage: string) => {
    await x.chain.resync(x.d.id);
    expect({ chain: (await x.chain.stage(x.d.id)).stage, book: x.chain.escrowState(x.d.id)?.kind, behind: x.chain.behindStage(x.d.id) }).toEqual({ chain: stage, book: stage, behind: null });
  };

  it('a reject holds the price on chain and in the book, and the state names when the period ends', async () => {
    const x = await rejected('grace-hold');
    expect((await x.chain.stage(x.d.id)).stage).toBe('Rejected');
    const s = (await x.chain.state(x.d.id))!;
    expect(s).toMatchObject({ escrowState: 'Rejected', finalAt: null, settledAt: null, hold: { amount: { amount: PRICE.toString() } } });
    expect(Date.parse(s.deadlines['rejectGraceEndsAt']!)).toBe(Date.parse(endOf(x)));
    expect(await x.chain.heldFor(x.d.id)).toBe(PRICE);
    expect(await x.chain.tokenBalance(x.cast.primary.address)).toBe(FEE);
    const held = x.chain.log().find((e) => e.type === 'settlement.reject_held')!;
    expect(held.payload).toMatchObject({ until: endOf(x), postings: [{ amount: { amount: FEE.toString() } }] });
    expect(await x.chain.replayCheck()).toMatchObject({ ok: true });
  }, 60_000);

  it('the buyer accepts through an operator: the price goes to the seller, the key to the buyer', async () => {
    const x = await rejected('grace-accept');
    await must(x.chain, x.cast, x.d.earlyAccept());
    await closed(x, 'Released');
    expect(await x.chain.tokenBalance(x.cast.seller.address)).toBe(PRICE);
    expect(await x.chain.tokenBalance(x.cast.primary.address)).toBe(FEE);
    const [released, key] = x.chain.log().slice(-2);
    expect(released).toMatchObject({ type: 'settlement.released', payload: { via: 'accept_after_reject' } });
    expect(key).toMatchObject({ type: 'key.released', payload: { path: 'accept_after_reject' } });
    expect(await x.chain.replayCheck()).toMatchObject({ ok: true });
  }, 60_000);

  it('the refund is refused before the end and relayed at it; the accept is refused from it', async () => {
    const x = await rejected('grace-refund');
    const early = await x.chain.trigger(x.d.id, 'refund', { via: 'op-1', sender: x.cast.operator.key });
    expect(early.ok ? 'ok' : early.problem.type).toBe('invalid_state');
    const buyer = await x.chain.tokenBalance(x.cast.buyer.address, true);
    x.chain.advanceTo(endOf(x));
    const late = await x.chain.submit(await x.d.earlyAccept(), { via: 'op-1', sender: x.cast.operator.key });
    expect(late.ok ? 'ok' : late.problem.type).toBe('deadline_passed');
    const r = await x.chain.trigger(x.d.id, 'refund', { via: 'op-1', sender: x.cast.operator.key });
    expect(r.ok ? r.events.map((e) => [e.type, e.payload['via']]) : r.problem).toEqual([['settlement.refunded', 'reject_grace_ended']]);
    await closed(x, 'Refunded');
    expect(await x.chain.tokenBalance(x.cast.buyer.address, true)).toBe(buyer + PRICE);
    expect(await x.chain.replayCheck()).toMatchObject({ ok: true });
  }, 60_000);

  it('a node that relayed nothing rebuilds each step from the chain: the reject, then the accept, the settlement or the refund', async () => {
    const a = await delivered('grace-sync-accept');
    const reject = (await a.d.decide('primary', 'reject')) as { message: Decision };
    expect((await direct(a, 'decide', [termsView(a.d.terms), decisionView(reject.message), NO_DELIVERY, '0x'])).status).toBe('success');
    await closed(a, 'Rejected');
    const ea = (await a.d.earlyAccept()) as { message: EarlyAccept };
    expect((await direct(a, 'earlyAccept', [termsView(a.d.terms), earlyAcceptView(ea.message), deliveryView(a.d.delivery!), a.d.delivery!.signature, releasedKey(a.d.delivery!, a.d.terms.buyer)!])).status).toBe('success');
    await closed(a, 'Released');

    const s = await rejected('grace-sync-settle');
    const m = (await s.d.mutual(500_000_000n, true)) as { message: MutualSettlement };
    expect((await direct(s, 'mutualSettle', [termsView(s.d.terms), mutualView(m.message), deliveryView(s.d.delivery!), releasedKey(s.d.delivery!, s.d.terms.buyer)!])).status).toBe('success');
    await closed(s, 'Settled');
    expect(await s.chain.tokenBalance(s.cast.seller.address)).toBe(500_000_000n);
    expect(await s.chain.tokenBalance(s.cast.primary.address)).toBe(FEE);

    const r = await rejected('grace-sync-refund');
    r.chain.advanceTo(endOf(r));
    expect((await direct(r, 'triggerRefund', [termsView(r.d.terms)])).status).toBe('success');
    await closed(r, 'Refunded');
    expect(r.chain.log().at(-1)).toMatchObject({ type: 'settlement.refunded', payload: { via: 'reject_grace_ended' } });
  }, 120_000);

  it('a split and an accept signed before the reject are refused by the node and by the contract; the buyer gets the price back (D140)', async () => {
    const x = await delivered('grace-stale');
    const split = (await x.d.mutual(500_000_000n, true)) as { message: MutualSettlement };
    const accept = (await x.d.earlyAccept()) as { message: EarlyAccept };
    await must(x.chain, x.cast, x.d.decide('primary', 'reject'));
    for (const stale of [split, accept]) {
      const r = await x.chain.submit(stale as never, { sender: x.cast.seller.key });
      expect(r.ok ? 'ok' : [r.problem.type, r.problem.detail]).toEqual(['invalid_terms', expect.stringContaining('InvalidMessage')]);
    }
    const proof = releasedKey(x.d.delivery!, x.d.terms.buyer)!;
    for (const [fn, args] of [
      ['mutualSettle', [termsView(x.d.terms), mutualView(split.message), deliveryView(x.d.delivery!), proof]],
      ['earlyAccept', [termsView(x.d.terms), earlyAcceptView(accept.message), deliveryView(x.d.delivery!), x.d.delivery!.signature, proof]],
    ] as const) expect((await direct(x, fn, args as never)).status, fn).toBe('reverted');
    expect((await x.chain.stage(x.d.id)).stage).toBe('Rejected');
    expect(await x.chain.tokenBalance(x.cast.seller.address, true)).toBe(0n);
  }, 60_000);

  it('a reject and the buyer accept in one batch leave no node showing Rejected after the chain released (red team, finding 1)', async () => {
    const x = await delivered('grace-batch');
    const reject = (await x.d.decide('primary', 'reject')) as { message: Decision };
    const ea = (await x.d.earlyAccept({ afterReject: true })) as { message: EarlyAccept };
    const call = (functionName: string, args: unknown[]) => encodeFunctionData({ abi: world.abis.rules, functionName, args });
    const calls = [
      call('decide', [termsView(x.d.terms), decisionView(reject.message), NO_DELIVERY, '0x']),
      call('earlyAccept', [termsView(x.d.terms), earlyAcceptView(ea.message), deliveryView(x.d.delivery!), x.d.delivery!.signature, releasedKey(x.d.delivery!, x.d.terms.buyer)!]),
    ];
    const data = encodeFunctionData({ abi: world.abis.multicall, functionName: 'aggregate3', args: [calls.map((callData) => ({ target: world.deployment.rules, callData, allowFailure: true }))] });
    expect((await world.send({ key: x.cast.stranger.key, to: world.deployment.multicall, data }, at(x.chain.now()))).status).toBe('success');
    await x.chain.resync(x.d.id);
    expect((await x.chain.stage(x.d.id)).stage).toBe('Released');
    expect(x.chain.behindStage(x.d.id)).toEqual({ stage: 'Released' });
    expect((await x.chain.state(x.d.id))!.escrowState).toBe('Released');
  }, 60_000);

  it('a node that missed the delivery still names the end and the price held, and relays the refund at the end, not at fallbackBy (findings 2 and 3)', async () => {
    const x = await delivering('grace-behind');
    const pass = new OperatorTimeouts(x.chain, { via: 'op-1', key: (id, kind) => `${id}/${kind}`, graceMs: 0, onError: (e) => { throw e; } });
    await x.d.deliver();
    expect((await direct(x, 'deliver', [termsView(x.d.terms), deliveryView(x.d.delivery!), x.d.delivery!.signature])).status).toBe('success');
    await x.chain.resync(x.d.id);
    expect(x.chain.behindStage(x.d.id)).toEqual({ stage: 'Delivered' });
    expect((await pass.run()).sent).toEqual([]);
    const reject = (await x.d.decide('primary', 'reject')) as { message: Decision };
    expect((await direct(x, 'decide', [termsView(x.d.terms), decisionView(reject.message), NO_DELIVERY, '0x'])).status).toBe('success');
    await x.chain.resync(x.d.id);
    const s = (await x.chain.state(x.d.id))!;
    const t1 = (await x.chain.stage(x.d.id)).t1;
    expect(s).toMatchObject({ escrowState: 'Rejected', hold: { amount: { amount: PRICE.toString() } } });
    expect(Date.parse(s.deadlines['rejectGraceEndsAt']!)).toBe((t1 + GRACE) * 1000);
    x.chain.advanceTo(new Date((t1 + GRACE) * 1000).toISOString().replace('.000Z', 'Z'));
    await world.send({ key: x.cast.stranger.key, to: x.cast.stranger.address, data: '0x' }, at(x.chain.now()));
    x.chain.advance(30);
    expect((await pass.run()).sent).toEqual([{ commitmentId: x.d.id, kind: 'refund' }]);
    expect((await x.chain.stage(x.d.id)).stage).toBe('Refunded');
  }, 60_000);

  it('refuses the refund timeout on a deal whose reject refunded at once (finding 6)', async () => {
    const x = await delivering('grace-zero', 0);
    await must(x.chain, x.cast, x.d.deliver());
    await must(x.chain, x.cast, x.d.decide('primary', 'reject'));
    const r = await x.chain.trigger(x.d.id, 'refund', { via: 'op-1', sender: x.cast.operator.key });
    expect(r.ok ? 'ok' : r.problem.type).toBe('invalid_state');
  }, 60_000);

  it('the escrow expiry adds the grace period, so the funding nonce the buyer signs matches the contract', async () => {
    const x = await delivered('grace-expiry');
    expect((await x.chain.stage(x.d.id)).stage).toBe('Delivered');
    expect(await x.chain.heldFor(x.d.id)).toBe(PRICE + FEE);
  }, 60_000);
});
