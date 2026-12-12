import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { signMessage, ZERO_SEED, type Decision, type Delivery, type UnsignedMessage } from '@holdback/core';
import { encodeFunctionData, keccak256, stringToBytes } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decisionView, deliveryView, earlyAcceptView, releasedKey, mutualView, NO_DELIVERY, termsView } from './encode.js';
import { must, newSettlement } from './gas.js';
import { EvmDeal } from './testing.js';
import { anvilAvailable, EvmWorld } from './world.js';

const root = join(import.meta.dirname, '..', '..', '..');
const ready = anvilAvailable() && existsSync(join(root, 'contracts', 'out', 'HoldbackRules.sol', 'HoldbackRules.json'));

describe.skipIf(!ready)('red team of cure on the EVM adapter (ADR-0062, crow#982)', () => {
  let world: EvmWorld;
  beforeAll(async () => {
    world = await EvmWorld.start(root);
  }, 60_000);
  afterAll(async () => {
    await world?.stop();
  });

  async function returned(tag: string) {
    const { chain, cast, club } = await newSettlement(world);
    const d = new EvmDeal(chain, cast, club, tag);
    await must(chain, cast, d.offer());
    await must(chain, cast, d.accept());
    await must(chain, cast, d.agreeAndFund());
    await must(chain, cast, d.deliver());
    return { chain, cast, d };
  }

  const at = (now: string) => Math.floor(Date.parse(now) / 1000) + 1;

  it('neutrality.cure-direct-early-accept: the buyer accepts the returned delivery straight on chain; the node that did not relay it mirrors Released', async () => {
    const { chain, cast, d } = await returned('cure-direct-ea');
    await must(chain, cast, d.decide('primary', 'cure'));
    expect(chain.escrowState(d.id)?.kind).toBe('Held');
    const ea = (await d.earlyAccept()) as { message: Parameters<typeof earlyAcceptView>[0] };
    const data = encodeFunctionData({ abi: world.abis.rules, functionName: 'earlyAccept', args: [termsView(d.terms), earlyAcceptView(ea.message), deliveryView(d.delivery!), d.delivery!.signature, releasedKey(d.delivery!, d.terms.buyer)!] });
    const sent = await world.send({ key: cast.buyer.key, to: world.deployment.rules, data }, at(chain.now()));
    expect(sent.status).toBe('success');
    expect((await chain.stage(d.id)).stage).toBe('Released');
    await chain.resync(d.id);
    expect({ behind: chain.behindStage(d.id), book: chain.escrowState(d.id)?.kind }).toEqual({ behind: null, book: 'Released' });
  }, 60_000);

  it('neutrality.cure-operator-refuses: the primary sends its cure straight to the contract; the node mirrors Held, then the seller stays silent and the reclaim refunds', async () => {
    const { chain, cast, d } = await returned('cure-direct');
    const cure = (await d.decide('primary', 'cure')) as { message: Decision };
    const data = encodeFunctionData({ abi: world.abis.rules, functionName: 'decide', args: [termsView(d.terms), decisionView(cure.message), NO_DELIVERY, '0x'] });
    expect((await world.send({ key: cast.primary.key, to: world.deployment.rules, data }, at(chain.now()))).status).toBe('success');
    chain.advance(2);
    await chain.resync(d.id);
    expect({ behind: chain.behindStage(d.id), book: chain.escrowState(d.id)?.kind }).toEqual({ behind: null, book: 'Held' });
    expect((await chain.submit(await d.deliver(), { via: 'op-1', sender: cast.operator.key })).ok).toBe(true);
    const { chain: c2, cast: k2, d: d2 } = await returned('cure-silent');
    await must(c2, k2, d2.decide('primary', 'cure'));
    c2.advanceTo(d2.terms.timing.deliverBy);
    const re = await c2.trigger(d2.id, 'reclaim', { via: 'op-1', sender: k2.operator.key });
    expect(re.ok).toBe(true);
    expect({ chain: (await c2.stage(d2.id)).stage, book: c2.escrowState(d2.id)?.kind }).toEqual({ chain: 'Refunded', book: 'Refunded' });
  }, 60_000);

  it.each([false, true])('neutrality.redelivery-through-another-operator: a node that did not relay the delivery takes the seller\'s copy and judges it (after a cure: %s)', async (cured) => {
    const { chain, cast, club } = await newSettlement(world);
    const d = new EvmDeal(chain, cast, club, `redelivery-elsewhere-${cured}`);
    for (const s of [d.offer(), d.accept(), d.agreeAndFund()]) await must(chain, cast, s);
    if (cured) {
      await must(chain, cast, d.deliver());
      await must(chain, cast, d.decide('primary', 'cure'));
      chain.advance(5);
    }
    const fresh = (await d.deliver()) as { delivery: Delivery };
    const data = encodeFunctionData({ abi: world.abis.rules, functionName: 'deliver', args: [termsView(d.terms), deliveryView(fresh.delivery), fresh.delivery.signature] });
    expect((await world.send({ key: cast.stranger.key, to: world.deployment.rules, data }, at(chain.now()))).status).toBe('success');
    chain.advance(2);
    await chain.resync(d.id);
    expect(chain.behindStage(d.id)).toEqual({ stage: 'Delivered' });
    const copy = await chain.submit(fresh as never, { via: 'op-2', sender: cast.operator.key });
    expect(copy.ok, JSON.stringify(copy)).toBe(true);
    expect({ behind: chain.behindStage(d.id), book: chain.escrowState(d.id)?.kind }).toEqual({ behind: null, book: 'Delivered' });
    await must(chain, cast, d.decide('primary', 'accept'));
    expect((await chain.stage(d.id)).stage).toBe('Released');
  }, 60_000);

  it('attack.cure-revives-settlement: after a return, a settlement signed before the delivery is refused by the node and the contract; one on the returned delivery settles with its key', async () => {
    const { chain, cast, club } = await newSettlement(world);
    const d = new EvmDeal(chain, cast, club, 'cure-settle');
    await must(chain, cast, d.offer());
    await must(chain, cast, d.accept());
    await must(chain, cast, d.agreeAndFund());
    const cancel = await d.mutual(0n, false);
    await must(chain, cast, d.deliver());
    await must(chain, cast, d.decide('primary', 'cure'));
    const stale = await chain.submit(cancel, { via: 'op-1', sender: cast.operator.key });
    expect(stale.ok ? 'ok' : stale.problem.type).toBe('invalid_terms');
    if (cancel.kind !== 'mutual_settle') throw new Error('expected a settlement');
    const none = releasedKey(d.delivery!, d.terms.buyer)!;
    const data = encodeFunctionData({ abi: world.abis.rules, functionName: 'mutualSettle', args: [termsView(d.terms), mutualView(cancel.message), NO_DELIVERY, none] });
    expect((await world.send({ key: cast.buyer.key, to: world.deployment.rules, data }, at(chain.now()))).status).toBe('reverted');
    chain.advance(2);
    await must(chain, cast, d.mutual(1_000_000_000n, true));
    expect((await chain.stage(d.id)).stage).toBe('Settled');
    expect(await chain.keysFor(d.id, cast.buyer.address)).toHaveLength(1);
    expect(await chain.replayCheck()).toMatchObject({ ok: true });
  }, 60_000);

  it('attack.cure-replay: a stale cure for the returned delivery, and the returned delivery itself, are refused on chain after the redelivery', async () => {
    const { chain, cast, d } = await returned('cure-replay');
    const first = d.delivery!;
    const cure = (await d.decide('primary', 'cure')) as { kind: 'decide'; message: Decision };
    await must(chain, cast, cure);
    await must(chain, cast, d.deliver());
    const again = await chain.submit(cure, { via: 'op-1', sender: cast.operator.key });
    expect(again.ok).toBe(false);
    const raw = encodeFunctionData({ abi: world.abis.rules, functionName: 'decide', args: [termsView(d.terms), decisionView(cure.message), deliveryView(first), first.signature] });
    expect((await world.send({ key: cast.stranger.key, to: world.deployment.rules, data: raw }, at(chain.now()))).status).toBe('reverted');
    expect((await chain.stage(d.id)).stage).toBe('Delivered');
  }, 60_000);

  it('attack.cure-and-accept-in-one-batch: no node is left showing Held after the chain released', async () => {
    const { chain, cast, d } = await returned('cure-batch');
    const cure = (await d.decide('primary', 'cure')) as { message: Decision };
    const ea = (await d.earlyAccept()) as { message: Parameters<typeof earlyAcceptView>[0] };
    const call = (functionName: string, args: unknown[]) => encodeFunctionData({ abi: world.abis.rules, functionName, args });
    const calls = [
      call('decide', [termsView(d.terms), decisionView(cure.message), NO_DELIVERY, '0x']),
      call('earlyAccept', [termsView(d.terms), earlyAcceptView(ea.message), deliveryView(d.delivery!), d.delivery!.signature, releasedKey(d.delivery!, d.terms.buyer)!]),
    ];
    const data = encodeFunctionData({ abi: world.abis.multicall, functionName: 'aggregate3', args: [calls.map((callData) => ({ target: world.deployment.rules, callData, allowFailure: true }))] });
    expect((await world.send({ key: cast.stranger.key, to: world.deployment.multicall, data }, at(chain.now()))).status).toBe('success');
    await chain.resync(d.id);
    expect((await chain.stage(d.id)).stage).toBe('Released');
    expect(chain.behindStage(d.id)).toEqual({ stage: 'Released' });
  }, 60_000);

  it('attack.cure-escalation-keys: a primary cure that carries escalation keys is refused on chain, so no book falls behind it', async () => {
    const { chain, cast, d } = await returned('cure-keys');
    const unsigned = {
      type: 'Decision',
      commitmentId: d.id,
      attempt: 1,
      deliveryHash: d.named(),
      adjudicator: cast.primary.address,
      role: 'primary',
      outcome: 'cure',
      seed: ZERO_SEED,
      policyHash: d.terms.adjudication.policyHash,
      registryHash: d.terms.adjudication.registryHash,
      judgmentRecordHash: keccak256(stringToBytes(`record/${d.id}/cure-keys`)),
      nonce: keccak256(stringToBytes(`nonce/${d.id}/cure-keys`)),
      expiresAt: d.terms.timing.deliverBy,
      encryptedKeys: [d.envelope(d.terms.adjudication.appealAdjudicator)],
    } as const;
    const m = { ...unsigned, signature: await signMessage(cast.primary.key, chain.domain, unsigned as unknown as UnsignedMessage) } as unknown as Decision;
    const data = encodeFunctionData({ abi: world.abis.rules, functionName: 'decide', args: [termsView(d.terms), decisionView(m), NO_DELIVERY, '0x'] });
    const sent = await world.send({ key: cast.primary.key, to: world.deployment.rules, data }, at(chain.now())).then(
      (r) => r.status,
      () => 'reverted',
    );
    expect(sent).toBe('reverted');
    expect((await chain.stage(d.id)).stage).toBe('Delivered');
    await chain.resync(d.id);
    expect(chain.behindStage(d.id)).toBe(null);
    expect(chain.escrowState(d.id)?.kind).toBe('Delivered');
  }, 60_000);
});
