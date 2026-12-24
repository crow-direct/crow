import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { commitmentId, deliveryHash, parseEvent, rulebookHash, signMessage, signTerms, wholeSecond, type Club, type Hex32, type Mandate, type SettlementEvent, type TokenAmount, type UnsignedMessage } from '@holdback/core';
import { encodeFunctionData, getAddress, hashTypedData, keccak256, stringToBytes, type Hex } from 'viem';
import { sign } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { authorizationExpiry, type Genesis } from '../sim/simchain.js';
import type { Submission } from '../src/interface.js';
import { RelayRefused, type LaneRow } from './chain.js';
import { EvmSettlement, outPostings, PHASE_ONE_NO_APPEAL, type Book } from './evm-settlement.js';
import { measurePath, must, newSettlement, PATHS } from './gas.js';
import { LiveChain, type DeploymentFile, type LaneStore } from './live.js';
import { evmCast, evmGenesis, EvmDeal } from './testing.js';
import { anvilAvailable, EvmWorld, EXPIRY_MARGIN } from './world.js';

const root = join(import.meta.dirname, '..', '..', '..');
const ready = anvilAvailable() && existsSync(join(root, 'contracts', 'out', 'HoldbackRules.sol', 'HoldbackRules.json'));

const eventSchemaErrors = (log: readonly SettlementEvent[]): string[] =>
  log.flatMap((e) => {
    const r = parseEvent(e);
    return r.ok ? [] : [`#${e.seq} ${e.type}: ${r.error.detail}`];
  });

describe('outPostings: where a chain\'s settled event lists no postings (T-621)', () => {
  const id = `0x${'11'.repeat(32)}` as Hex32;
  const at = (n: string) => `0x${n.repeat(40)}`;
  const terms = { price: { token: at('a'), amount: '100' }, buyer: at('b'), seller: at('c'), buyerPaymentAddress: at('d'), sellerPayoutAddress: at('e') } as unknown as Parameters<typeof outPostings>[2];
  const log = (eventName: string, args: Record<string, unknown>) => ({ address: at('7'), eventName, args }) as Parameters<typeof outPostings>[3][number];
  const accept = (adjudicator: string) => [log('PaymentReleased', { jobId: id, amount: 100n }), log('FeePaid', { id, adjudicator, amount: 5n })];

  it('lists the payee and the paid adjudicator when each address has one role', () => {
    expect(outPostings('decide', id, terms, accept(at('f')), 'primary').map((p) => [p.to, p.amount])).toEqual([[at('e'), 100n], [at('f'), 5n]]);
  });

  it('lists nothing when the two money addresses are one, or the paid adjudicator is one of a party\'s addresses', () => {
    const oneAddress = { ...terms, sellerPayoutAddress: terms.buyerPaymentAddress };
    expect(outPostings('decide', id, oneAddress, accept(at('f')), 'primary')).toEqual([]);
    expect(outPostings('reclaim', id, oneAddress, [log('Refunded', { jobId: id, amount: 105n })], undefined)).toEqual([]);
    for (const party of ['b', 'c', 'd', 'e']) expect(outPostings('decide', id, terms, accept(at(party)), 'primary'), party).toEqual([]);
  });

  it('lists an early accept\'s price and returned fee, and a default\'s whole hold, at the terms\' money addresses', () => {
    const early = [log('PaymentReleased', { jobId: id, amount: 100n }), log('Refunded', { jobId: id, amount: 5n })];
    expect(outPostings('earlyAccept', id, terms, early, undefined).map((p) => [p.to, p.amount, p.why])).toEqual([[at('e'), 100n, 'price to the seller'], [at('d'), 5n, 'fee back to the buyer: no adjudicator judged']]);
    const defaulted = [log('Defaulted', { jobId: id }), log('Refunded', { jobId: id, amount: 105n })];
    expect(outPostings('triggerDefault', id, terms, defaulted, undefined).map((p) => [p.to, p.amount, p.why])).toEqual([[at('d'), 105n, 'price + fee back to the buyer: default outcome']]);
  });

  it('lists a decision on a price of 0: the fee only, since a zero amount is no posting', () => {
    const free = { ...terms, price: { ...terms.price, amount: '0' } } as typeof terms;
    expect(outPostings('decide', id, free, [log('PaymentReleased', { jobId: id, amount: 0n }), log('FeePaid', { id, adjudicator: at('f'), amount: 5n })], 'primary').map((p) => [p.to, p.amount])).toEqual([[at('f'), 5n]]);
  });

  it('lists nothing for a call that settles nothing', () => {
    expect(outPostings('deliver', id, terms, [log('Refunded', { jobId: id, amount: 5n })], undefined)).toEqual([]);
  });
});

describe.skipIf(!ready)(`EvmSettlement on anvil${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  let world: EvmWorld;
  beforeAll(async () => {
    world = await EvmWorld.start(root);
  }, 60_000);
  afterAll(async () => {
    await world?.stop();
  });

  it('talks to localhost only, on chain id 31337', async () => {
    expect(new URL(world.rpcUrl).hostname).toBe('127.0.0.1');
    expect(await world.publicClient.getChainId()).toBe(31337);
  });

  it('happy path: Released, price to the seller, fee to the primary, the buyer key in the paying transaction', async () => {
    const { chain, cast, club } = await newSettlement(world);
    const id = await PATHS['happy path (decision carries the delivery)']!(chain, cast, club);
    expect(chain.escrowState(id)?.kind).toBe('Released');
    expect((await chain.stage(id)).stage).toBe('Released');
    expect(await chain.tokenBalance(cast.seller.address)).toBe(2_000_000_000n);
    expect(await chain.tokenBalance(cast.primary.address)).toBe(50_000_000n);
    const keys = await chain.keysFor(id, cast.buyer.address);
    expect(keys).toHaveLength(1);
    const types = chain.log().map((e) => e.type);
    expect(types).toEqual(['commitment.offered', 'adjudicator.accepted', 'commitment.agreed', 'hold.funded', 'delivery.submitted', 'key.released', 'judgment.decided', 'settlement.released', 'key.released']);
    const released = chain.log().find((e) => e.type === 'settlement.released')!;
    const [toPrimary, toBuyer] = chain.log().filter((e) => e.type === 'key.released');
    expect(toBuyer!.payload['tx']).toBe(released.payload['tx']);
    expect(toPrimary!.payload).toMatchObject({ source: 'adapter', recipient: cast.primary.address, path: 'delivery' });
    expect(await chain.keysFor(id, cast.primary.address)).toHaveLength(1);
    const offered = chain.log().find((e) => e.type === 'commitment.offered')!;
    expect((offered.payload['terms'] as { seller: string }).seller).toBe(cast.seller.address);
    const delivered = chain.log().find((e) => e.type === 'delivery.submitted')!;
    expect(delivered.payload).toMatchObject({ attempt: 1, ciphertext: { uri: expect.any(String) }, tx: expect.stringMatching(/^0x[0-9a-f]{64}$/) });
    expect(chain.log().find((e) => e.type === 'judgment.decided')!.payload).toMatchObject({ role: 'primary', outcome: 'accept', seedSource: 'commit-reveal' });
    expect(chain.transactions().map((t) => t.call)).toEqual(['agreeAndFund', 'decide']);
    expect(await chain.replayCheck()).toMatchObject({ ok: true });
  }, 60_000);

  it('a decision and a reclaim write the settled event\'s postings, equal to what each address received (T-621)', async () => {
    const SETTLED = /^settlement\./;
    type Who = 'seller' | 'buyer' | 'primary' | 'fallback' | 'appeal';
    const price = 2_000_000_000n, fee = 50_000_000n;
    const cases: Array<[path: string, type: string, postings: Array<[Who, bigint, string]>]> = [
      ['happy path (decision carries the delivery)', 'settlement.released', [['seller', price, 'price to the seller'], ['primary', fee, 'fee to the primary adjudicator, whose decision settles']]],
      ['reject (fee-only capture + void)', 'settlement.refunded', [['buyer', price, 'price back to the buyer'], ['primary', fee, 'fee to the primary adjudicator, whose decision settles']]],
      ['fallback (primary silent, fallback accepts)', 'settlement.released', [['seller', price, 'price to the seller'], ['fallback', fee, 'fee to the fallback adjudicator, whose decision settles']]],
      ['escalation, then the appeal adjudicator decides', 'settlement.released', [['seller', price, 'price to the seller'], ['appeal', fee, 'fee to the appeal adjudicator, whose decision settles']]],
      ['reclaim (nothing delivered)', 'settlement.reclaimed', [['buyer', price + fee, 'price + fee back to the buyer: nothing delivered']]],
      ['early accept (delivery carried)', 'settlement.released', [['seller', price, 'price to the seller'], ['buyer', fee, 'fee back to the buyer: no adjudicator judged']]],
      ['default (primary and fallback silent)', 'settlement.refunded', [['buyer', price + fee, 'price + fee back to the buyer: default outcome']]],
    ];
    for (const [path, type, expected] of cases) {
      const { chain, cast, club } = await newSettlement(world);
      const who: Who[] = ['seller', 'buyer', 'primary', 'fallback', 'appeal'];
      const before = new Map(await Promise.all(who.map(async (w) => [w, await chain.tokenBalance(cast[w].address)] as const)));
      const id = await PATHS[path]!(chain, cast, club);
      const settled = chain.log().filter((e) => e.commitmentId === id && SETTLED.test(e.type));
      expect(settled.map((e) => e.type), path).toEqual([type]);
      expect(settled[0]!.payload['postings'], path).toEqual(expected.map(([w, amount, why]) => ({ from: `escrow:${id}`, to: cast[w].address.toLowerCase(), amount: { token: chain.token, amount: amount.toString() }, why })));
      for (const w of who) {
        const got = expected.filter(([to]) => to === w).reduce((n, [, amount]) => n + amount, 0n);
        expect((await chain.tokenBalance(cast[w].address)) - before.get(w)!, `${path}: ${w}`).toBe(w === 'buyer' ? got - (price + fee) : got);
      }
      expect(eventSchemaErrors(chain.log()), path).toEqual([]);
    }
    for (const path of ['mutual settlement (70/30, before delivery)']) {
      const { chain, cast, club } = await newSettlement(world);
      const id = await PATHS[path]!(chain, cast, club);
      const closing = chain.log().filter((e) => e.commitmentId === id && (SETTLED.test(e.type) || e.type === 'commitment.settled'));
      expect(closing, path).toHaveLength(1);
      expect(closing[0]!.payload['postings'], path).toBeUndefined();
      expect(eventSchemaErrors(chain.log()), path).toEqual([]);
    }
  }, 600_000);

  it('the funding and fee typed data an operator prepares hash to the digests the token checks (ADR-0025)', async () => {
    const { chain, cast, club } = await newSettlement(world);
    const d = new EvmDeal(chain, cast, club, 'typed');
    const f = chain.fundingTypedData(d.terms);
    expect(f.typedData.primaryType).toBe('ReceiveWithAuthorization');
    expect(f.digest).toBe((await chain.fundingAuthorization(d.terms)).digest);
    const o = { commitmentId: d.id, from: cast.buyer.address, to: cast.operator.address, value: '10000', validAfter: d.terms.createdAt, validBefore: d.terms.timing.fundBy };
    const fee = chain.operatorFeeTypedData(o);
    expect(fee.digest).toBe((await chain.operatorFeeAuthorization(d.id, o.from, o.to, 10000n, o.validAfter, o.validBefore)).digest);
  }, 60_000);

  it('refusals carry SimChain problem types and change nothing', async () => {
    const { chain, cast, club } = await newSettlement(world);
    const d = new EvmDeal(chain, cast, club, 'refusals');
    await must(chain, cast, d.offer());
    await must(chain, cast, d.accept());
    const bad = await chain.submit(await d.agreeAndFund({ fundingSigner: cast.stranger }), { via: 'op-1', sender: cast.operator.key });
    expect(bad.ok ? 'ok' : bad.problem.type).toBe('invalid_signature');
    expect(chain.escrowState(d.id)?.kind).toBe('AcceptedByAdjudicator');
    await must(chain, cast, d.agreeAndFund());
    const early = await chain.submit(d.trigger('reclaim'), { sender: cast.stranger.key });
    expect(early.ok ? 'ok' : early.problem.type).toBe('invalid_state');
    const second = await chain.submit(await d.deliver(2), { sender: cast.seller.key });
    expect(second.ok ? 'ok' : second.problem.type).toBe('submission_limit_reached');
    const carried = await d.deliver(2);
    expect(carried.kind === 'deliver' ? (await chain.carryDelivery(carried.delivery))?.type : carried.kind).toBe('submission_limit_reached');
    expect(chain.escrowState(d.id)?.kind).toBe('Held');
    await must(chain, cast, d.deliver());
    await must(chain, cast, d.decide('primary', 'accept'));
    const again = await chain.submit(await d.decide('primary', 'reject'), { sender: cast.primary.key });
    expect(again.ok ? 'ok' : again.problem.type).toBe('invalid_state');
    expect(chain.transactions().map((t) => t.call)).toEqual(['agreeAndFund', 'deliver', 'decide']);
  }, 60_000);

  it('cure (ADR-0062, crow#982): the primary returns the delivery, the chain holds it in Held, and the redelivery is judged and paid once', async () => {
    const { chain, cast, club } = await newSettlement(world);
    expect(world.appliesCure).toBe(true);
    const d = new EvmDeal(chain, cast, club, 'cure');
    await must(chain, cast, d.offer());
    await must(chain, cast, d.accept());
    await must(chain, cast, d.agreeAndFund());
    const first = await d.deliver();
    await must(chain, cast, first);
    await must(chain, cast, d.decide('primary', 'cure'));
    expect(chain.escrowState(d.id)?.kind).toBe('Held');
    expect((await chain.stage(d.id)).stage).toBe('Held');
    expect(await chain.tokenBalance(cast.primary.address)).toBe(0n);
    const again = await chain.submit(first, { sender: cast.seller.key });
    expect(again.ok ? 'ok' : again.problem.type).toBe('invalid_terms');
    await must(chain, cast, d.deliver());
    await must(chain, cast, d.decide('primary', 'accept'));
    expect((await chain.stage(d.id)).stage).toBe('Released');
    expect(await chain.tokenBalance(cast.primary.address)).toBe(50_000_000n);
    expect(chain.log().filter((e) => e.type === 'judgment.decided').map((e) => e.payload['outcome'])).toEqual(['cure', 'accept']);
    expect(chain.transactions().map((t) => t.call)).toEqual(['agreeAndFund', 'deliver', 'decide', 'deliver', 'decide']);
    expect(await chain.replayCheck()).toMatchObject({ ok: true });
    expect(eventSchemaErrors(chain.log())).toEqual([]);
  }, 60_000);

  it('a carried delivery travels only with an accept: a reject or an escalation is sent after the delivery is posted (G1)', async () => {
    const { chain, cast, club } = await newSettlement(world);
    const calldata = async (hash: Hex) => (await world.publicClient.getTransaction({ hash })).input.toLowerCase();
    const sellerSig = (d: EvmDeal) => d.delivery!.signature.slice(2).toLowerCase();
    for (const outcome of ['reject', 'escalate'] as const) {
      const d = new EvmDeal(chain, cast, club, `g1-${outcome}`);
      for (const sub of [d.offer(), d.accept(), d.agreeAndFund()]) await must(chain, cast, await sub);
      const carried = await d.deliver();
      expect(carried.kind === 'deliver' && (await chain.carryDelivery(carried.delivery))).toBeNull();
      const from = chain.transactions().length;
      await must(chain, cast, d.decide('primary', outcome));
      const txs = chain.transactions().slice(from).filter((t) => t.commitmentId === d.id);
      expect(txs.map((t) => t.call), outcome).toEqual(['deliver', 'decide']);
      expect(await calldata(txs[0]!.hash)).toContain(sellerSig(d));
      expect(await calldata(txs[1]!.hash)).not.toContain(sellerSig(d));
      expect((await chain.stage(d.id)).stage).toBe(outcome === 'reject' ? 'Refunded' : 'Escalated');
    }
    const a = new EvmDeal(chain, cast, club, 'g1-accept');
    for (const sub of [a.offer(), a.accept(), a.agreeAndFund()]) await must(chain, cast, await sub);
    const carried = await a.deliver();
    expect(carried.kind === 'deliver' && (await chain.carryDelivery(carried.delivery))).toBeNull();
    const from = chain.transactions().length;
    await must(chain, cast, a.decide('primary', 'accept'));
    const [accept, ...rest] = chain.transactions().slice(from).filter((t) => t.commitmentId === a.id);
    expect([accept!.call, rest.length]).toEqual(['decide', 0]);
    expect(await calldata(accept!.hash)).toContain(sellerSig(a));
  }, 120_000);

  it('a carried reject the contract would refuse sends nothing, the delivery included (G1)', async () => {
    const { chain, cast, club } = await newSettlement(world);
    const d = new EvmDeal(chain, cast, club, 'g1-refused');
    for (const sub of [d.offer(), d.accept(), d.agreeAndFund()]) await must(chain, cast, await sub);
    const carried = await d.deliver();
    expect(carried.kind === 'deliver' && (await chain.carryDelivery(carried.delivery))).toBeNull();
    const [txs, block] = [chain.transactions().length, await world.publicClient.getBlockNumber()];
    const wrong = await chain.submit(await d.decide('primary', 'reject', undefined, { deliveryHash: `0x${'ab'.repeat(32)}` }), { sender: cast.primary.key });
    expect(wrong.ok ? 'ok' : wrong.problem.type).toBe('invalid_terms');
    expect([chain.transactions().length, await world.publicClient.getBlockNumber()]).toEqual([txs, block]);
    expect((await chain.stage(d.id)).stage).toBe('Held');
    expect(chain.escrowState(d.id)?.kind).toBe('Held');
  }, 60_000);

  it("refuses, by name and before any transaction, a primary's decision with a beacon and an escalation decision with an appeal ground", async () => {
    const { chain, cast, club } = await newSettlement(world);
    const d = new EvmDeal(chain, cast, club, 't540-beacon');
    for (const sub of [d.offer(), d.accept(), d.agreeAndFund(), d.deliver()]) await must(chain, cast, await sub);
    let [txs, block] = [chain.transactions().length, await world.publicClient.getBlockNumber()];
    const beacon = await chain.submit(await d.decide('primary', 'accept', 1), { sender: cast.primary.key });
    expect(beacon.ok ? 'ok' : `${beacon.problem.type}: ${beacon.problem.detail}`).toMatch(/^invalid_terms: .*carries no beacon/);
    expect([chain.transactions().length, await world.publicClient.getBlockNumber()]).toEqual([txs, block]);
    await must(chain, cast, d.decide('primary', 'escalate'));
    expect((await chain.stage(d.id)).stage).toBe('Escalated');
    const at = Math.floor(Date.parse(chain.now()) / 1000) - 1;
    chain.advance(2);
    [txs, block] = [chain.transactions().length, await world.publicClient.getBlockNumber()];
    const ground = await chain.submit(await d.decide('appeal', 'reject', at + 1, { appealGround: 'wrong-outcome' }), { sender: cast.appeal.key });
    expect(ground.ok ? 'ok' : `${ground.problem.type}: ${ground.problem.detail}`).toMatch(/^invalid_terms: .*carries no appeal ground/);
    expect([chain.transactions().length, await world.publicClient.getBlockNumber()]).toEqual([txs, block]);
    expect((await chain.stage(d.id)).stage).toBe('Escalated');
    await must(chain, cast, d.decide('appeal', 'reject', at + 1));
    expect((await chain.stage(d.id)).stage).toBe('Refunded');
  }, 60_000);

  it('an early accept or a decision naming another delivery is refused; the read model names the posted delivery', async () => {
    const { chain, cast, club } = await newSettlement(world);
    const d = new EvmDeal(chain, cast, club, 'binding');
    await must(chain, cast, d.offer());
    await must(chain, cast, d.accept());
    await must(chain, cast, d.agreeAndFund());
    await must(chain, cast, d.deliver());
    const posted = deliveryHash(d.delivery!);
    const other = `0x${'4b'.repeat(32)}` as const;
    const early = await chain.submit(await d.earlyAccept({ deliveryHash: other }), { sender: cast.buyer.key });
    expect(early.ok ? 'ok' : early.problem.type).toBe('invalid_terms');
    const decided = await chain.submit(await d.decide('primary', 'accept', undefined, { deliveryHash: other }), { sender: cast.primary.key });
    expect(decided.ok ? 'ok' : decided.problem.type).toBe('invalid_terms');
    expect(await world.publicClient.readContract({ address: world.deployment.rules, abi: world.abis.rules, functionName: 'deliveryHashOf', args: [d.id] })).toBe(posted);
    expect((await chain.state(d.id))?.deliveryHash).toBe(posted);
    await must(chain, cast, d.decide('primary', 'accept'));
    expect((await chain.state(d.id))?.deliveryHash).toBe(posted);
    expect(chain.transactions().map((t) => t.call)).toEqual(['agreeAndFund', 'deliver', 'decide']);
  }, 60_000);

  it('escape hatch: the buyer reclaims with its own key, no operator in the call path', async () => {
    const { chain, cast, club } = await newSettlement(world);
    const d = new EvmDeal(chain, cast, club, 'hatch');
    await must(chain, cast, d.offer());
    await must(chain, cast, d.accept());
    await must(chain, cast, d.agreeAndFund());
    chain.advanceTo(d.terms.timing.deliverBy);
    const r = await chain.submit(d.trigger('reclaim'), { sender: cast.buyer.key });
    expect(r.ok).toBe(true);
    const tx = chain.transactions().at(-1)!;
    expect(tx.from.toLowerCase()).toBe(cast.buyer.address.toLowerCase());
    expect(tx.via).toBe('direct');
    expect(await chain.tokenBalance(cast.buyer.address)).toBe(100_000_000_000n);
  }, 60_000);

  it('operator fee: one transaction moves the fee to the operator and funds the hold, or neither', async () => {
    const { chain, cast, club } = await newSettlement(world);
    const d = new EvmDeal(chain, cast, club, 'fee');
    await must(chain, cast, d.offer());
    await must(chain, cast, d.accept());
    const bad = await chain.submit(await d.agreeAndFund({ operatorFee: { to: cast.operator.address, value: 1_000_000n }, fundingSigner: cast.stranger }), { via: 'op-1', sender: cast.operator.key });
    expect(bad.ok).toBe(false);
    expect(await chain.tokenBalance(cast.operator.address)).toBe(0n);
    expect(await chain.tokenBalance(cast.buyer.address)).toBe(100_000_000_000n);
    expect(chain.escrowState(d.id)?.kind).toBe('AcceptedByAdjudicator');
    await must(chain, cast, d.agreeAndFund({ operatorFee: { to: cast.operator.address, value: 1_000_000n } }));
    expect(chain.transactions()).toHaveLength(1);
    expect(await chain.tokenBalance(cast.operator.address)).toBe(1_000_000n);
    expect(await chain.tokenBalance(cast.buyer.address)).toBe(100_000_000_000n - 2_050_000_000n - 1_000_000n);
    expect(chain.escrowState(d.id)?.kind).toBe('Held');
    expect(chain.log().map((e) => e.type).slice(-2)).toEqual(['fee.operator', 'hold.funded']);
  }, 60_000);

  it('the buyer cancels the fee authorization before the relay: payment_required, not a free relay', async () => {
    const { chain, cast, club } = await newSettlement(world);
    const d = new EvmDeal(chain, cast, club, 'fee-cancelled');
    await must(chain, cast, d.offer());
    await must(chain, cast, d.accept());
    const s = await d.agreeAndFund({ operatorFee: { to: cast.operator.address, value: 1_000_000n } });
    if (s.kind !== 'agree_and_fund' || !s.operatorFee) throw new Error('unreachable');
    const buyer = getAddress(cast.buyer.address);
    const nonce = s.operatorFee.nonce;
    const hash = hashTypedData({ domain: chain.tokenDomain(), types: { CancelAuthorization: [{ name: 'authorizer', type: 'address' }, { name: 'nonce', type: 'bytes32' }] }, primaryType: 'CancelAuthorization', message: { authorizer: buyer, nonce } });
    const cancel = encodeFunctionData({ abi: world.abis.token, functionName: 'cancelAuthorization', args: [buyer, nonce, await sign({ hash, privateKey: cast.buyer.key, to: 'hex' })] });
    expect((await world.send({ key: cast.buyer.key, to: world.deployment.token, data: cancel }, Date.parse(chain.now()) / 1000)).status).toBe('success');
    expect(await world.publicClient.readContract({ address: world.deployment.token, abi: world.abis.token, functionName: 'authorizationState', args: [buyer, nonce] })).toBe(true);
    const r = await chain.submit(s, { via: 'op-1', sender: cast.operator.key });
    expect(r.ok ? 'ok' : r.problem.type).toBe('payment_required');
    expect(chain.escrowState(d.id)?.kind).toBe('AcceptedByAdjudicator');
    expect(chain.transactions()).toHaveLength(0);
    expect(await chain.tokenBalance(cast.operator.address)).toBe(0n);
    expect(chain.log().map((e) => e.type)).not.toContain('commitment.agreed');
    const funded = await chain.submit({ kind: 'agree_and_fund', agree: s.agree, funding: s.funding }, { via: 'op-2', sender: cast.operator.key });
    expect(funded.ok ? funded.state.escrowState : funded.problem.type).toBe('Held');
    expect(await chain.tokenBalance(cast.buyer.address)).toBe(100_000_000_000n - 2_050_000_000n);
  }, 60_000);

  it('a relay the lanes refuse is relay_refused, changes nothing, and the same agreement can be sent again', async () => {
    const { chain, cast, club } = await newSettlement(world);
    const d = new EvmDeal(chain, cast, club, 'relay-refused');
    await must(chain, cast, d.offer());
    await must(chain, cast, d.accept());
    const s = await d.agreeAndFund();
    const refused = vi.spyOn(world, 'send').mockRejectedValueOnce(new RelayRefused('the gas estimate is above the cap'));
    try {
      const r = await chain.submit(s, { via: 'op-1', sender: cast.operator.key });
      expect(r.ok ? 'ok' : r.problem.type).toBe('relay_refused');
    } finally {
      refused.mockRestore();
    }
    expect(chain.escrowState(d.id)?.kind).toBe('AcceptedByAdjudicator');
    expect(chain.log().map((e) => e.type)).not.toContain('commitment.agreed');
    const again = await chain.submit(s, { via: 'op-1', sender: cast.operator.key });
    expect(again.ok ? again.state.escrowState : again.problem.type).toBe('Held');
    expect(chain.log().filter((e) => e.type === 'commitment.agreed')).toHaveLength(1);
  }, 60_000);

  const lagging = (fn: string, pinned: (n: number) => 'fail' | 'stale' | 'answer') => {
    const client = world.publicClient as unknown as { readContract: (a: { functionName: string; blockNumber?: bigint }) => Promise<unknown> };
    const read = client.readContract.bind(client);
    const send = world.send.bind(world);
    let head: bigint | null = null;
    let n = 0;
    const sends = vi.spyOn(world, 'send').mockImplementation(async (tx, at) => {
      const mined = await send(tx, at);
      head = mined.blockNumber - 1n;
      return mined;
    });
    const reads = vi.spyOn(client, 'readContract').mockImplementation(async (a) => {
      if (head === null || a.functionName !== fn) return read(a);
      if (a.blockNumber === undefined) return read({ ...a, blockNumber: head });
      if (a.blockNumber <= head) return read(a);
      const how = pinned(n++);
      if (how === 'fail') throw new Error('header not found');
      return read(how === 'stale' ? { ...a, blockNumber: head } : a);
    });
    return {
      pinnedReads: () => n,
      restore: () => {
        sends.mockRestore();
        reads.mockRestore();
      },
    };
  };

  it.each([
    ['dealOf', 'fail'],
    ['dealOf', 'stale'],
    ['deliveryHashOf', 'fail'],
    ['deliveryHashOf', 'stale'],
  ] as const)('a relayed delivery is logged when the node that answers %s after its receipt is a block behind (%s once)', async (fn, first) => {
    const { chain, cast, club } = await newSettlement(world);
    const d = new EvmDeal(chain, cast, club, `lagging-${fn}-${first}`);
    for (const s of [d.offer(), d.accept(), d.agreeAndFund()]) await must(chain, cast, s);
    const node = lagging(fn, (n) => (n === 0 ? first : 'answer'));
    try {
      const r = await chain.submit(await d.deliver(), { via: 'op-1', sender: cast.operator.key });
      expect(r.ok ? r.events.map((e) => e.type) : r.problem.type).toEqual(['delivery.submitted', 'key.released']);
    } finally {
      node.restore();
    }
    expect(node.pinnedReads()).toBe(2);
    chain.advance(1);
    expect(chain.escrowState(d.id)?.kind).toBe('Delivered');
    expect(await chain.keysFor(d.id, cast.primary.address)).toHaveLength(1);
    await must(chain, cast, d.decide('primary', 'accept'));
    expect((await chain.stage(d.id)).stage).toBe('Released');
  }, 60_000);

  it('an answer at the receipt’s block that never matches the mirror is a divergence: five tries, then the book stays as it was', async () => {
    const { chain, cast, club } = await newSettlement(world);
    const d = new EvmDeal(chain, cast, club, 'never-matches');
    for (const s of [d.offer(), d.accept(), d.agreeAndFund()]) await must(chain, cast, s);
    const node = lagging('dealOf', () => 'stale');
    try {
      await expect(chain.submit(await d.deliver(), { via: 'op-1', sender: cast.operator.key })).rejects.toThrow('EVM/core divergence after deliver: the contract is Held, core is Delivered');
    } finally {
      node.restore();
    }
    expect(node.pinnedReads()).toBe(5);
    expect(chain.escrowState(d.id)?.kind).toBe('Held');
    expect(chain.log().map((e) => e.type)).not.toContain('delivery.submitted');
  }, 60_000);

  it('agrees with SimChain on authorizationExpiry: no capture from fallbackBy + appealDecideSec + margin on', async () => {
    const expiryOf = (d: EvmDeal) => authorizationExpiry(d.terms, Number(EXPIRY_MARGIN));
    const before = await newSettlement(world);
    const a = new EvmDeal(before.chain, before.cast, before.club, 'expiry-before');
    for (const s of [a.offer(), a.accept(), a.agreeAndFund(), a.deliver()]) await must(before.chain, before.cast, s);
    before.chain.advanceTo(new Date(Date.parse(expiryOf(a)) - 1000).toISOString());
    expect((await before.chain.submit(await a.earlyAccept(), { sender: before.cast.buyer.key })).ok).toBe(true);

    const at = await newSettlement(world);
    const b = new EvmDeal(at.chain, at.cast, at.club, 'expiry-at');
    for (const s of [b.offer(), b.accept(), b.agreeAndFund(), b.deliver()]) await must(at.chain, at.cast, s);
    at.chain.advanceTo(expiryOf(b));
    const early = await at.chain.submit(await b.earlyAccept(), { sender: at.cast.buyer.key });
    expect(early.ok ? 'ok' : early.problem.type).toBe('deadline_passed');
    expect(early.ok ? '' : early.problem.detail).toMatch(/AfterAuthorizationExpiry/);
    const paysSeller = await at.chain.submit(await b.mutual(1_000_000_000n, false), { sender: at.cast.buyer.key });
    expect(paysSeller.ok ? 'ok' : paysSeller.problem.type).toBe('deadline_passed');
    const refund = await at.chain.submit(await b.mutual(0n, false), { sender: at.cast.buyer.key });
    expect(refund.ok).toBe(true);
    expect(await at.chain.tokenBalance(at.cast.buyer.address)).toBe(100_000_000_000n);
  }, 60_000);

  it('settles late work in Held: the settlement carries the unposted delivery, and the contract releases its buyer key in the paying transaction', async () => {
    const { chain, cast, club } = await newSettlement(world);
    const d = new EvmDeal(chain, cast, club, 'late-work');
    for (const s of [d.offer(), d.accept(), d.agreeAndFund()]) await must(chain, cast, s);
    chain.advanceTo(new Date(Date.parse(d.terms.timing.deliverBy) + 60_000).toISOString());
    const late = ((await d.deliver()) as Extract<Submission, { kind: 'deliver' }>).delivery;
    const other = { ...late, plaintextSha256: `sha256:${'f'.repeat(64)}` as typeof late.plaintextSha256 };
    const wrong = await chain.submit(await d.mutual(1_400_000_000n, true, other), { sender: cast.buyer.key });
    expect(wrong.ok ? 'ok' : [wrong.problem.type, wrong.problem.detail]).toEqual(['invalid_terms', expect.stringMatching(/BadKeyProof/)]);
    expect((await chain.stage(d.id)).stage).toBe('Held');
    const r = await chain.submit(await d.mutual(1_400_000_000n, true, late), { sender: cast.buyer.key });
    expect(r.ok ? r.state.escrowState : r.problem.detail).toBe('Settled');
    expect((await chain.stage(d.id)).stage).toBe('Settled');
    expect(await chain.tokenBalance(cast.seller.address)).toBe(1_400_000_000n);
    const mine = late.encryptedKeys.find((k) => k.recipient.toLowerCase() === cast.buyer.address.toLowerCase())!;
    expect((await chain.keysFor(d.id, cast.buyer.address)).map((k) => k.ciphertext)).toEqual([mine.ciphertext]);
    const settled = chain.log().find((e) => e.type === 'commitment.settled')!;
    const key = chain.log().filter((e) => e.type === 'key.released').at(-1)!;
    expect(key.payload['tx']).toBe(settled.payload['tx']);
    expect(chain.transactions().map((t) => t.call)).toEqual(['agreeAndFund', 'mutualSettle']);
    expect(eventSchemaErrors(chain.log())).toEqual([]);
    expect(await chain.replayCheck()).toMatchObject({ ok: true });
  }, 60_000);

  it('settles late work after a return for cure: refused before deliverBy, then paid with the key of the fixed delivery (hold.md 7.6, crow#982)', async () => {
    const { chain, cast, club } = await newSettlement(world);
    const d = new EvmDeal(chain, cast, club, 'late-after-cure');
    for (const s of [d.offer(), d.accept(), d.agreeAndFund()]) await must(chain, cast, s);
    await must(chain, cast, d.deliver());
    await must(chain, cast, d.decide('primary', 'cure'));
    const late = ((await d.deliver()) as Extract<Submission, { kind: 'deliver' }>).delivery;
    const early = await chain.submit(await d.mutual(1_400_000_000n, true, late), { sender: cast.buyer.key });
    expect(early.ok ? 'ok' : early.problem.type).toBe('invalid_terms');
    chain.advanceTo(new Date(Date.parse(d.terms.timing.deliverBy) + 60_000).toISOString());
    const r = await chain.submit(await d.mutual(1_400_000_000n, true, late), { sender: cast.buyer.key });
    expect(r.ok ? r.state.escrowState : r.problem.detail).toBe('Settled');
    expect((await chain.stage(d.id)).stage).toBe('Settled');
    expect(await chain.tokenBalance(cast.seller.address)).toBe(1_400_000_000n);
    const mine = late.encryptedKeys.find((k) => k.recipient.toLowerCase() === cast.buyer.address.toLowerCase())!;
    expect((await chain.keysFor(d.id, cast.buyer.address)).map((k) => k.ciphertext)).toEqual([mine.ciphertext]);
    expect(chain.transactions().map((t) => t.call)).toEqual(['agreeAndFund', 'deliver', 'decide', 'mutualSettle']);
    expect(await chain.replayCheck()).toMatchObject({ ok: true });
    expect(eventSchemaErrors(chain.log())).toEqual([]);
  }, 60_000);

  it('a first decision is final at once: finalAt is settledAt, appealState none, no appeal window, no bond', async () => {
    const { chain, cast, club } = await newSettlement(world);
    const id = await PATHS['reject (fee-only capture + void)']!(chain, cast, club);
    const view = (await chain.state(id))!;
    expect(view).toMatchObject({ escrowState: 'Refunded', appealState: 'none' });
    expect(view.settledAt).toEqual(expect.any(String));
    expect(view.finalAt).toBe(view.settledAt);
    expect(Object.keys(view.deadlines)).not.toContain('appealBy');
    expect(Object.keys(view.deadlines)).not.toContain('appealDecideBy');
    expect(chain.finality(id)).toEqual({ settledAt: view.settledAt, finalAt: view.settledAt });
    expect((chain as unknown as { pool?: unknown }).pool, 'the adapter reads no bond pool (crow-spec ADR-0072, D133)').toBeUndefined();
    expect((await chain.holdings([cast.buyer.address], [id])).appealHold).toBe(0n);
  }, 60_000);

  it('an appeal expiry is refused before any transaction: invalid_state, naming phase one', async () => {
    const { chain, cast, club } = await newSettlement(world);
    const d = new EvmDeal(chain, cast, club, 'no-appeal');
    for (const sub of [d.offer(), d.accept(), d.agreeAndFund()]) await must(chain, cast, sub);
    await must(chain, cast, d.deliver());
    await must(chain, cast, d.decide('primary', 'reject'));
    const [txs, block, events] = [chain.transactions().length, await world.publicClient.getBlockNumber(), chain.eventCount()];
    const r = await chain.submit(d.trigger('appeal_expiry'), { via: 'op-1', sender: cast.operator.key });
    expect(r.ok ? 'ok' : r.problem.type).toBe('invalid_state');
    expect(r.ok ? '' : r.problem.detail).toBe(PHASE_ONE_NO_APPEAL);
    expect(r.ok ? '' : r.problem.detail).toMatch(/takes no party appeal: the phase-one contracts have no party appeals/);
    const viaTrigger = await chain.trigger(d.id, 'appeal_expiry', { via: 'op-1' });
    expect(viaTrigger.ok ? 'ok' : `${viaTrigger.problem.type}: ${viaTrigger.problem.detail}`).toBe(`invalid_state: ${PHASE_ONE_NO_APPEAL}`);
    expect(chain.transactions()).toHaveLength(txs);
    expect(await world.publicClient.getBlockNumber()).toBe(block);
    expect(chain.eventCount()).toBe(events);
    expect(chain.escrowState(d.id)?.kind).toBe('Refunded');
  }, 60_000);

  it('an acceptance that reserves a bond is refused before any transaction: bondReserved must be 0', async () => {
    const { chain, cast, club } = await newSettlement(world);
    const d = new EvmDeal(chain, cast, club, 'bonded-acceptance');
    await must(chain, cast, d.offer());
    const a = await d.accept();
    if (a.kind !== 'adjudicator_accept') throw new Error('unreachable');
    const { signature: _old, ...unsigned } = a.message; // eslint-disable-line @typescript-eslint/no-unused-vars
    const bonded = { ...unsigned, bondReserved: d.terms.price };
    const message = { ...bonded, signature: await signMessage(cast.primary.key, chain.domain, bonded as UnsignedMessage) };
    const r = await chain.submit({ kind: 'adjudicator_accept', message }, { via: 'op-1', sender: cast.operator.key });
    expect(r.ok ? 'ok' : r.problem.type).toBe('acceptance_mismatch');
    expect(r.ok ? '' : r.problem.detail).toMatch(/bondReserved must be 0 \(ADR-0031 §8\)/);
    expect(chain.escrowState(d.id)?.kind).toBe('Offered');
    expect(chain.transactions()).toHaveLength(0);
  }, 60_000);

  it('a settlement that pays a third address is refused before any transaction: invalid_terms, naming SC-3', async () => {
    const { chain, cast, club } = await newSettlement(world);
    const d = new EvmDeal(chain, cast, club, 'third-party-payout');
    for (const sub of [d.offer(), d.accept(), d.agreeAndFund()]) await must(chain, cast, sub);
    const base = await d.mutual(1_000_000_000n, false);
    if (base.kind !== 'mutual_settle') throw new Error('unreachable');
    const { buyerSignature: _b, sellerSignature: _s, ...unsigned } = base.message; // eslint-disable-line @typescript-eslint/no-unused-vars
    const amt = (v: string) => ({ token: chain.token, amount: v }) as TokenAmount;
    const body = { ...unsigned, payouts: [{ to: cast.seller.address, amount: amt('1000000000') }, { to: cast.stranger.address, amount: amt('1000000000') }] };
    const message = { ...body, buyerSignature: await signMessage(cast.buyer.key, chain.domain, body as UnsignedMessage), sellerSignature: await signMessage(cast.seller.key, chain.domain, body as UnsignedMessage) };
    const txs = chain.transactions().length;
    const r = await chain.submit({ kind: 'mutual_settle', message }, { via: 'op-1', sender: cast.operator.key });
    expect(r.ok ? 'ok' : r.problem.type).toBe('invalid_terms');
    expect(r.ok ? '' : r.problem.detail).toMatch(/neither the buyer's payment address nor the seller's payout address.*\(ADR-0031 §4, ADR-0033\)/);
    expect(chain.transactions()).toHaveLength(txs);
    expect(chain.escrowState(d.id)?.kind).toBe('Held');
    await must(chain, cast, base);
    expect(chain.escrowState(d.id)?.kind).toBe('Settled');
  }, 60_000);

  it('a Permit2 funding authorization is refused before any transaction: invalid_terms', async () => {
    const { chain, cast, club } = await newSettlement(world);
    const d = new EvmDeal(chain, cast, club, 'permit2-funding');
    for (const sub of [d.offer(), d.accept()]) await must(chain, cast, sub);
    const af = await d.agreeAndFund();
    if (af.kind !== 'agree_and_fund') throw new Error('unreachable');
    const r = await chain.submit({ ...af, funding: { ...af.funding, scheme: 'permit2' } }, { via: 'op-1', sender: cast.operator.key });
    expect(r.ok ? 'ok' : r.problem.type).toBe('invalid_terms');
    expect(chain.escrowState(d.id)?.kind).toBe('AcceptedByAdjudicator');
    expect(chain.transactions()).toHaveLength(0);
    await must(chain, cast, af);
    expect(chain.escrowState(d.id)?.kind).toBe('Held');
  }, 60_000);

  it('an offer in a token the deployment does not serve is refused before anyone signs: invalid_terms, naming SC-1', async () => {
    const cast = evmCast();
    const served = world.deployment.token.toLowerCase();
    const other = '0x00000000000000000000000000000000000e0c00';
    const base = await evmGenesis({ cast, token: served, chainId: world.chainId, rules: world.deployment.rules, start: '2026-01-01T00:00:00Z', buyer: 100_000_000_000n });
    const rulebook = { ...base.club.rulebook, allowedTokens: [served, other] };
    const club: Club = { ...base.club, rulebook, rulebookHash: rulebookHash(rulebook) };
    const chain = await EvmSettlement.create(world, { ...base.genesis, clubs: [club] }, Object.values(cast).map((a) => a.address));
    const d = new EvmDeal(chain, cast, club, 'other-token');
    const amt = (a: TokenAmount) => ({ token: other, amount: a.amount }) as TokenAmount;
    const t = { ...d.terms, price: amt(d.terms.price), adjudication: { ...d.terms.adjudication, fee: amt(d.terms.adjudication.fee) }, settlement: { ...d.terms.settlement, token: other } };
    const id = commitmentId(t);
    const r = await chain.submit({ kind: 'offer', commitment: { ...t, id, signatures: { seller: await signTerms(cast.seller.key, chain.domain, t) } } }, { via: 'op-1', sender: cast.operator.key });
    expect(r.ok ? 'ok' : r.problem.type).toBe('invalid_terms');
    expect(r.ok ? '' : r.problem.detail).toMatch(/serve one token, .* \(ADR-0031 §2\)/);
    expect(chain.escrowState(id)).toBeNull();
    expect(chain.transactions()).toHaveLength(0);
    await must(chain, cast, d.offer());
  }, 60_000);

  const SETTLES: Record<string, { calls: string[]; finalState: string }> = {
    'happy path (decision carries the delivery)': { calls: ['agreeAndFund', 'decide'], finalState: 'Released' },
    'happy path with an on-chain deliver': { calls: ['agreeAndFund', 'deliver', 'decide'], finalState: 'Released' },
    'reject (fee-only capture + void)': { calls: ['agreeAndFund', 'deliver', 'decide'], finalState: 'Refunded' },
    'reclaim (nothing delivered)': { calls: ['agreeAndFund', 'reclaim'], finalState: 'Refunded' },
    'early accept (delivery carried)': { calls: ['agreeAndFund', 'earlyAccept'], finalState: 'Released' },
    'mutual settlement (70/30, before delivery)': { calls: ['agreeAndFund', 'mutualSettle'], finalState: 'Settled' },
    'escalation, then the appeal adjudicator decides': { calls: ['agreeAndFund', 'deliver', 'decide', 'decide'], finalState: 'Released' },
    'fallback (primary silent, fallback accepts)': { calls: ['agreeAndFund', 'deliver', 'triggerFallback', 'decide'], finalState: 'Released' },
    'default (primary and fallback silent)': { calls: ['agreeAndFund', 'deliver', 'triggerFallback', 'triggerDefault'], finalState: 'Refunded' },
    'operator fee bundled with funding, then accept': { calls: ['agreeAndFund', 'decide'], finalState: 'Released' },
  };

  it('gas per deal covers every path (D4)', () => {
    expect(Object.keys(SETTLES)).toEqual(Object.keys(PATHS));
  });

  it('every event on every path validates against event.schema.json', async () => {
    const { chain, cast, club } = await newSettlement(world);
    for (const run of Object.values(PATHS)) await run(chain, cast, club);
    const types = new Set(chain.log().map((e) => e.type));
    for (const t of ['fee.operator', 'commitment.settled', 'delivery.submitted', 'judgment.decided']) expect(types, t).toContain(t);
    for (const t of ['appeal.filed', 'appeal.decided', 'bond.slashed', 'bond.reserved']) expect(types, t).not.toContain(t);
    expect(eventSchemaErrors(chain.log())).toEqual([]);
  }, 300_000);

  for (const [path, want] of Object.entries(SETTLES)) {
    it(`gas per deal: ${path} settles ${want.finalState} in ${want.calls.length} transactions (D4)`, async () => {
      const row = await measurePath(world, path);
      expect(row.txs.map((t) => t.call)).toEqual(want.calls);
      expect(row.finalState).toBe(want.finalState);
      for (const t of row.txs) expect(t.gasUsed).toBeGreaterThan(0n);
    });
  }
});

async function frontRun(world: EvmWorld, key: `0x${string}`, f: { from: string; value: string; validAfter: string; validBefore: string; nonce: `0x${string}` }, to: string, signature: `0x${string}`, now: string): Promise<void> {
  const data = encodeFunctionData({ abi: world.abis.token, functionName: 'transferWithAuthorization', args: [getAddress(f.from), getAddress(to), BigInt(f.value), BigInt(Date.parse(f.validAfter) / 1000), BigInt(Date.parse(f.validBefore) / 1000), f.nonce, signature] });
  expect((await world.send({ key, to: world.deployment.token, data }, Date.parse(now) / 1000)).status).toBe('success');
}

describe.skipIf(!ready)(`EvmSettlement on anvil with tUSDC${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  let world: EvmWorld;
  beforeAll(async () => {
    world = await EvmWorld.start(root, { token: 'test-usdc' });
  }, 60_000);
  afterAll(async () => {
    await world?.stop();
  });

  it('the fee relayed alone ahead of the bundle paid this operator: the hold funds, paid by an earlier transaction', async () => {
    const { chain, cast, club } = await newSettlement(world);
    const d = new EvmDeal(chain, cast, club, 'tusdc-front-run');
    await must(chain, cast, d.offer());
    await must(chain, cast, d.accept());
    const s = await d.agreeAndFund({ operatorFee: { to: cast.operator.address, value: 1_000_000n } });
    if (s.kind !== 'agree_and_fund' || !s.operatorFee) throw new Error('unreachable');
    await frontRun(world, cast.stranger.key, s.operatorFee, s.operatorFee.to, s.operatorFee.signature, chain.now());
    const r = await chain.submit(s, { via: 'op-1', sender: cast.operator.key });
    expect(r.ok ? r.state.escrowState : r.problem.type).toBe('Held');
    expect(await chain.tokenBalance(cast.operator.address)).toBe(1_000_000n);
    expect(await chain.tokenBalance(cast.buyer.address)).toBe(100_000_000_000n - 2_050_000_000n - 1_000_000n);
    expect(chain.log().find((e) => e.type === 'fee.operator')?.payload).toMatchObject({ source: 'adapter', paid: 'by an earlier transaction' });
  }, 60_000);

  it('the buyer spent the fee nonce paying someone else: payment_required, nothing held, and the funding alone still works', async () => {
    const { chain, cast, club } = await newSettlement(world);
    const d = new EvmDeal(chain, cast, club, 'tusdc-fee-spent');
    await must(chain, cast, d.offer());
    await must(chain, cast, d.accept());
    const s = await d.agreeAndFund({ operatorFee: { to: cast.operator.address, value: 1_000_000n } });
    if (s.kind !== 'agree_and_fund' || !s.operatorFee) throw new Error('unreachable');
    const f = s.operatorFee;
    const elsewhere = await chain.operatorFeeAuthorization(d.id, cast.buyer.address, cast.stranger.address, 1_000_000n, f.validAfter, f.validBefore);
    expect(elsewhere.nonce).toBe(f.nonce);
    await frontRun(world, cast.buyer.key, f, cast.stranger.address, await sign({ hash: elsewhere.digest, privateKey: cast.buyer.key, to: 'hex' }), chain.now());
    const r = await chain.submit(s, { via: 'op-1', sender: cast.operator.key });
    expect(r.ok ? 'ok' : r.problem.type).toBe('payment_required');
    expect(chain.escrowState(d.id)?.kind).toBe('AcceptedByAdjudicator');
    expect(chain.transactions()).toHaveLength(0);
    expect(await chain.tokenBalance(cast.operator.address)).toBe(0n);
    expect(chain.log().map((e) => e.type)).not.toContain('commitment.agreed');
    const funded = await chain.submit({ kind: 'agree_and_fund', agree: s.agree, funding: s.funding }, { via: 'op-2', sender: cast.operator.key });
    expect(funded.ok ? funded.state.escrowState : funded.problem.type).toBe('Held');
  }, 60_000);

  it("another transfer to this operator in the same transaction is not the fee nonce's payment", async () => {
    const { chain, cast, club } = await newSettlement(world);
    const d = new EvmDeal(chain, cast, club, 'tusdc-fee-elsewhere-batched');
    await must(chain, cast, d.offer());
    await must(chain, cast, d.accept());
    const s = await d.agreeAndFund({ operatorFee: { to: cast.operator.address, value: 1_000_000n } });
    if (s.kind !== 'agree_and_fund' || !s.operatorFee) throw new Error('unreachable');
    const f = s.operatorFee;
    const twa = async (id: `0x${string}`, to: `0x${string}`) => {
      const a = await chain.operatorFeeAuthorization(id, cast.buyer.address, to, 1_000_000n, f.validAfter, f.validBefore);
      const signature = await sign({ hash: a.digest, privateKey: cast.buyer.key, to: 'hex' });
      return encodeFunctionData({ abi: world.abis.token, functionName: 'transferWithAuthorization', args: [getAddress(cast.buyer.address), getAddress(to), 1_000_000n, 0n, BigInt(Date.parse(f.validBefore) / 1000), a.nonce, signature] });
    };
    const calls = [await twa(d.id, cast.stranger.address), await twa(`0x${'22'.repeat(32)}`, cast.operator.address)].map((callData) => ({ target: world.deployment.token, allowFailure: false, callData }));
    const data = encodeFunctionData({ abi: world.abis.multicall, functionName: 'aggregate3', args: [calls] });
    expect((await world.send({ key: cast.stranger.key, to: world.deployment.multicall, data }, Date.parse(chain.now()) / 1000)).status).toBe('success');
    expect(await chain.tokenBalance(cast.operator.address)).toBe(1_000_000n);
    const r = await chain.submit(s, { via: 'op-1', sender: cast.operator.key });
    expect(r.ok ? 'ok' : r.problem.type).toBe('payment_required');
    expect(chain.escrowState(d.id)?.kind).toBe('AcceptedByAdjudicator');
  }, 60_000);
});

class Saved implements LaneStore {
  books = new Map<Hex32, Book>();
  events: SettlementEvent[] = [];
  mandates: Mandate[] = [];
  rows = new Map<string, LaneRow>();
  writes = 0;
  removes = 0;
  async load(): Promise<LaneRow[]> {
    return [...this.rows.values()].map((r) => structuredClone(r));
  }
  async write(row: LaneRow): Promise<void> {
    this.writes++;
    this.rows.set(`${row.lane}:${row.from.toLowerCase()}:${row.nonce}`, structuredClone(row));
  }
  async remove(rows: readonly LaneRow[]): Promise<void> {
    for (const r of rows) if (this.rows.delete(`${r.lane}:${r.from.toLowerCase()}:${r.nonce}`)) this.removes++;
  }
  async persist(s: EvmSettlement): Promise<void> {
    const c = s.drain();
    for (const [id, b] of c.books) this.books.set(id, b);
    this.events.push(...c.events);
    this.mandates.push(...c.mandates);
    await (s.world as LiveChain).release(c.relayed);
  }
  copy(): Saved {
    const out = new Saved();
    out.books = structuredClone(this.books);
    out.events = structuredClone(this.events);
    out.mandates = structuredClone(this.mandates);
    out.rows = structuredClone(this.rows);
    return out;
  }
}

describe.skipIf(!ready)(`relayed transactions a restart left in flight (T-219; anvil standing in for Sepolia)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  let anvil: EvmWorld;
  let deployment: DeploymentFile;
  let genesis: Genesis;
  let club: Club;
  const cast = evmCast();
  const relayer = keccak256(stringToBytes('t-219/settlement-relayer'));
  const chainOf = () => new LiveChain({ deployment, rpcUrls: [anvil.rpcUrl], relayerKey: relayer, pollMs: 100, mintBatchMs: 50 });
  const open = async (saved: Saved) => {
    const chain = chainOf();
    await chain.attach(saved);
    return EvmSettlement.restore(chain, genesis, { books: [...saved.books], events: saved.events, mandates: saved.mandates });
  };
  const mining = (on: boolean) => anvil.rpc('evm_setIntervalMining', [on ? 1 : 0]);
  const interrupted = async (s: EvmSettlement, saved: Saved, sub: Submission, key: string, via?: string) => {
    await mining(false);
    const before = saved.writes;
    const relayed = s.submit(sub, { idempotencyKey: key, ...(via ? { via } : {}) });
    for (let i = 0; i < 300 && saved.writes === before; i++) await new Promise((r) => setTimeout(r, 20));
    for (let i = 0; i < 300 && (await anvil.rpc<{ pending: Hex }>('txpool_status', [])).pending === '0x0'; i++) await new Promise((r) => setTimeout(r, 20));
    const copy = saved.copy();
    expect(copy.rows.size).toBe(1);
    await mining(true);
    const r = await relayed;
    if (!r.ok) throw new Error(`${sub.kind}: ${r.problem.type}: ${r.problem.detail}`);
    return { copy, uninterrupted: r };
  };
  const of = (s: EvmSettlement, id: Hex32) => s.log().filter((e) => e.commitmentId === id);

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
    const setup = chainOf();
    for (const a of [...setup.lanes.map((l) => l.address), ...Object.values(cast).map((a) => a.address)]) await anvil.rpc('anvil_setBalance', [a, '0x56bc75e2d63100000']);
    ({ genesis, club } = await evmGenesis({ cast, token: d.token.toLowerCase(), chainId: anvil.chainId, rules: d.rules, start: wholeSecond(Date.now()), buyer: 0n }));
    genesis = { ...genesis, simSeed: `0x${'00'.repeat(32)}` };
    await setup.mint(cast.buyer.address, 10n ** 12n);
  }, 180_000);
  afterAll(async () => {
    await anvil?.rpc('evm_setIntervalMining', [1]).catch(() => undefined);
    await anvil?.stop();
  });

  it('a funding, a delivery and a decision each land as the relay after a restart; a retry replays the mined result', async () => {
    const saved = new Saved();
    const a = await open(saved);
    const d = new EvmDeal(a, cast, club, 'restart-mid-step');
    for (const sub of [await d.offer(), await d.accept()]) expect((await a.submit(sub, { via: 'op-1' })).ok).toBe(true);
    await saved.persist(a);

    const fund = await d.agreeAndFund({ operatorFee: { to: cast.operator.address, value: 4_710_000n } });
    const f = await interrupted(a, saved, fund, 'k-fund', 'op-1');
    const b = await open(f.copy);
    const retry = await b.submit(fund, { idempotencyKey: 'k-fund', via: 'op-1' });
    expect(retry).toMatchObject({ ok: true, replayed: true, state: { escrowState: 'Held' } });
    expect(of(b, d.id)).toEqual(of(a, d.id));
    expect(of(b, d.id).slice(-3).map((e) => [e.type, e.submittedVia, e.payload['source'] ?? null])).toEqual([
      ['commitment.agreed', 'op-1', 'adapter'],
      ['fee.operator', 'op-1', null],
      ['hold.funded', 'op-1', null],
    ]);
    expect(retry.ok && retry.events.map((e) => e.type)).toEqual(f.uninterrupted.events.map((e) => e.type));
    const other = await b.submit(await d.agreeAndFund(), { idempotencyKey: 'k-fund', via: 'op-1' });
    expect(other.ok ? 'ok' : other.problem.type).toBe('idempotency_conflict');
    await f.copy.persist(b);
    expect(f.copy.rows.size).toBe(0);

    const deliver = await d.deliver();
    const g = await interrupted(b, f.copy, deliver, 'k-deliver', 'op-1');
    const c = await open(g.copy);
    expect(await c.recover()).toMatchObject({ applied: 1, failed: 0 });
    expect(of(c, d.id)).toEqual(of(b, d.id));
    expect(of(c, d.id).slice(-2).map((e) => [e.type, e.submittedVia])).toEqual([
      ['delivery.submitted', 'op-1'],
      ['key.released', 'op-1'],
    ]);
    expect(await c.keysFor(d.id, cast.primary.address)).toHaveLength(1);
    expect(await c.submit(deliver, { idempotencyKey: 'k-deliver', via: 'op-1' })).toMatchObject({ ok: true, replayed: true, state: { escrowState: 'Delivered' } });
    await g.copy.persist(c);

    const decide = await d.decide('primary', 'accept');
    const h = await interrupted(c, g.copy, decide, 'k-decide');
    const e = await open(h.copy);
    expect(await e.recover()).toMatchObject({ applied: 1 });
    expect((await e.state(d.id))!.escrowState).toBe('Released');
    expect(await e.keysFor(d.id, cast.buyer.address)).toHaveLength(1);
    expect(of(e, d.id)).toEqual(of(c, d.id));
    expect(e.log().some((x) => x.commitmentId === d.id && x.type === 'judgment.decided' && x.submittedVia === 'direct')).toBe(true);
    await h.copy.persist(e);
    expect(h.copy.rows.size).toBe(0);
    expect(await e.recover()).toMatchObject({ applied: 0, seen: 0 });
    expect([saved.writes, f.copy.writes, g.copy.writes, h.copy.writes]).toEqual([1, 1, 1, 0]);
    expect(f.copy.removes + g.copy.removes + h.copy.removes).toBe(3);
  }, 120_000);

  it("a restart after a carried reject's delivery lands applies the delivery alone, and the reject's key replays nothing (G1)", async () => {
    const saved = new Saved();
    const a = await open(saved);
    const d = new EvmDeal(a, cast, club, 'g1-restart');
    for (const sub of [await d.offer(), await d.accept(), await d.agreeAndFund()]) expect((await a.submit(sub, { via: 'op-1' })).ok).toBe(true);
    const carried = await d.deliver();
    expect(carried.kind === 'deliver' && (await a.carryDelivery(carried.delivery))).toBeNull();
    await saved.persist(a);
    const reject = await d.decide('primary', 'reject');
    const r = await interrupted(a, saved, reject, 'k-g1-reject');
    const [row] = [...r.copy.rows.values()];
    expect(row!.note).toMatchObject({ call: 'deliver', submission: { kind: 'deliver' } });
    expect(row!.note!.idempotencyKey).toBeUndefined();
    const b = await open(r.copy);
    expect(await b.recover()).toMatchObject({ applied: 1, failed: 0 });
    expect(b.escrowState(d.id)?.kind).toBe('Delivered');
    const retry = await b.submit(reject, { idempotencyKey: 'k-g1-reject' });
    expect(retry).not.toMatchObject({ replayed: true });
    expect(retry.ok).toBe(false);
  }, 120_000);

  it("a persist while the answer is being read keeps the row, so a restart still replays the client's retry (review, 2026-11-04)", async () => {
    const saved = new Saved();
    const a = await open(saved);
    const d = new EvmDeal(a, cast, club, 'release-before-replay');
    for (const sub of [await d.offer(), await d.accept(), await d.agreeAndFund()]) expect((await a.submit(sub, { via: 'op-1' })).ok).toBe(true);
    await saved.persist(a);
    expect(saved.rows.size).toBe(0);
    const deliver = await d.deliver();
    const before = saved.writes;
    let reached = () => {};
    const atView = new Promise<void>((r) => (reached = r));
    let proceed = () => {};
    const gate = new Promise<void>((r) => (proceed = r));
    const real = a.tokenBalance.bind(a);
    vi.spyOn(a, 'tokenBalance').mockImplementation(async (who, fresh) => {
      if (saved.writes > before) {
        reached();
        await gate;
      }
      return real(who, fresh);
    });
    const sending = a.submit(deliver, { idempotencyKey: 'k-view', via: 'op-1' });
    await atView;
    await saved.persist(a);
    const restarted = saved.copy();
    proceed();
    expect(await sending).toMatchObject({ ok: true, replayed: false, state: { escrowState: 'Delivered' } });
    expect(restarted.rows.size).toBe(1);
    const b = await open(restarted);
    expect(await b.submit(deliver, { idempotencyKey: 'k-view', via: 'op-1' })).toMatchObject({ ok: true, replayed: true, state: { escrowState: 'Delivered' } });
    await saved.persist(a);
    expect(saved.rows.size).toBe(0);
    expect(Object.keys(saved.books.get(d.id)?.replays ?? {})).toContain('k-view');
  }, 60_000);

  it("after a restart, another body under an open row's Idempotency-Key is a conflict, whatever its commitment (red-team, 2026-11-04)", async () => {
    const saved = new Saved();
    const a = await open(saved);
    const d = new EvmDeal(a, cast, club, 'key-inversion');
    for (const sub of [await d.offer(), await d.accept()]) expect((await a.submit(sub, { via: 'op-1' })).ok).toBe(true);
    await saved.persist(a);
    const fund = await d.agreeAndFund();
    const f = await interrupted(a, saved, fund, 'k-reused', 'op-1');
    const b = await open(f.copy);
    const e = new EvmDeal(b, cast, club, 'key-inversion-other');
    const other = await b.submit(await e.offer(), { idempotencyKey: 'k-reused', via: 'op-1' });
    expect(other.ok ? 'ok' : other.problem.type).toBe('idempotency_conflict');
    expect(b.escrowState(e.id)).toBeNull();
    expect(await b.recover()).toMatchObject({ applied: 1, failed: 0 });
    expect(await b.submit(fund, { idempotencyKey: 'k-reused', via: 'op-1' })).toMatchObject({ ok: true, replayed: true, state: { escrowState: 'Held' } });
  }, 60_000);

  it('recovers the rows of different relayer lanes side by side: one slow lane does not hold up the others (review, 2026-11-04)', async () => {
    const saved = new Saved();
    const probe = chainOf();
    const ids = [`0x${'00'.repeat(31)}01`, `0x${'00'.repeat(31)}02`] as Hex32[];
    const [slow, quick] = ids.map((id, i): LaneRow => ({
      lane: i + 2,
      from: probe.senderFor(id),
      nonce: 1_000,
      hashes: [keccak256(stringToBytes(`t-219/side-by-side/${i}`))],
      raw: '0x02',
      sentAt: Date.now(),
      note: { commitmentId: id, call: 'reclaim', via: 'op-1', submission: { kind: 'trigger', commitmentId: id, timeout: 'reclaim' } },
    }));
    expect(slow!.from).not.toBe(quick!.from);
    await saved.write(slow!);
    await saved.write(quick!);
    const s = await open(saved);
    const chain = s.world as LiveChain;
    const started: number[] = [];
    let proceed = () => {};
    const gate = new Promise<void>((r) => (proceed = r));
    vi.spyOn(chain, 'resume').mockImplementation(async (row) => {
      started.push(row.lane);
      if (row.lane === slow!.lane) await gate;
      return null;
    });
    const recovering = s.recover();
    for (let i = 0; i < 100 && started.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    expect(started.sort()).toEqual([slow!.lane, quick!.lane].sort());
    proceed();
    expect(await recovering).toMatchObject({ dropped: 2, failed: 0 });
  });
});
