import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { deliveryHash, type Hex32 } from '@holdback/core';
import { decodeFunctionData, encodeFunctionData, type Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decisionView, deliveryView, termsView } from './encode.js';
import { revertData, revertName } from './errors.js';
import { must, newSettlement } from './gas.js';
import { ChainSync } from './sync.js';
import { EvmDeal } from './testing.js';
import { anvilAvailable, EvmWorld } from './world.js';

const root = join(import.meta.dirname, '..', '..', '..');
const ready = anvilAvailable() && existsSync(join(root, 'contracts', 'out', 'HoldbackRules.sol', 'HoldbackRules.json'));
const SELLER_RELAYER: Hex = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';

describe.skipIf(!ready)('T-526 red team: a carried reject or escalation (G1)', () => {
  let world: EvmWorld;
  beforeAll(async () => {
    world = await EvmWorld.start(root);
  }, 60_000);
  afterAll(async () => {
    await world?.stop();
  });

  const fnOf = (data: Hex): string => {
    try {
      return decodeFunctionData({ abi: world.abis.rules, data }).functionName;
    } catch {
      return 'other';
    }
  };
  const calldataSince = async (from: bigint): Promise<string[]> => {
    const head = await world.publicClient.getBlockNumber();
    const out: string[] = [];
    for (let n = from; n <= head; n++) {
      const b = await world.publicClient.getBlock({ blockNumber: n, includeTransactions: true });
      for (const tx of b.transactions) out.push((tx as { input: Hex }).input.toLowerCase());
    }
    return out;
  };

  for (const outcome of ['reject', 'escalate'] as const) {
    it(`attack.t526-seller-frontruns-posted-delivery (${outcome}): the decision is not sent and the seed stays secret`, async () => {
      const { chain, cast, club } = await newSettlement(world);
      const d = new EvmDeal(chain, cast, club, `t526-front-${outcome}`);
      for (const sub of [d.offer(), d.accept(), d.agreeAndFund()]) await must(chain, cast, await sub);
      const a = await d.deliver();
      if (a.kind !== 'deliver') throw new Error('unreachable');
      expect(await chain.carryDelivery(a.delivery)).toBeNull();
      const verdict = await d.decide('primary', outcome);
      chain.advance(5);
      const b = await d.deliver();
      if (b.kind !== 'deliver') throw new Error('unreachable');
      expect(deliveryHash(b.delivery)).not.toBe(deliveryHash(a.delivery));
      const startBlock = (await world.publicClient.getBlockNumber()) + 1n;
      const simulate = world.simulate.bind(world);
      let fired = 0;
      world.simulate = async (tx, at) => {
        if (fnOf(tx.data) === 'deliver' && fired++ === 0) {
          const data = encodeFunctionData({ abi: world.abis.rules, functionName: 'deliver', args: [termsView(d.terms), deliveryView(b.delivery), b.delivery.signature] });
          const mined = await world.send({ key: SELLER_RELAYER, to: world.deployment.rules, data }, at);
          expect(mined.status).toBe('success');
        }
        return simulate(tx, at);
      };
      let r;
      try {
        r = await chain.submit(verdict, { via: 'op-1', sender: cast.operator.key, idempotencyKey: `k-front-${outcome}` });
      } finally {
        world.simulate = simulate;
      }
      expect(fired).toBe(1);
      expect(r.ok).toBe(false);
      const inputs = await calldataSince(startBlock);
      expect(inputs.map((i) => fnOf(i as Hex))).toEqual(['deliver']);
      expect(inputs.some((i) => i.includes(verdict.kind === 'decide' ? verdict.message.seed.slice(2).toLowerCase() : 'x'))).toBe(false);
      expect((await chain.stage(d.id)).stage).toBe('Delivered');
      const stored = await world.publicClient.readContract({ address: world.deployment.rules, abi: world.abis.rules, functionName: 'deliveryHashOf', args: [d.id] });
      expect(String(stored).toLowerCase()).toBe(deliveryHash(b.delivery).toLowerCase());
      const beforePass = chain.escrowState(d.id)?.kind;
      const report = await new ChainSync(chain).pass();
      const afterPass = chain.escrowState(d.id)?.kind;
      expect({ beforePass, afterPass, report: report && { behind: report.behind } }).toMatchObject({ beforePass: 'Held' });
      const retry = await chain.submit(verdict, { via: 'op-1', sender: cast.operator.key, idempotencyKey: `k-front-${outcome}` });
      expect(retry).not.toMatchObject({ replayed: true });
      expect(retry.ok).toBe(false);
      if (chain.escrowState(d.id)?.kind !== 'Delivered') await must(chain, cast, b);
      expect(chain.escrowState(d.id)?.kind).toBe('Delivered');
      chain.advance(1);
      await must(chain, cast, d.decide('primary', outcome));
      expect((await chain.stage(d.id)).stage).toBe(outcome === 'reject' ? 'Refunded' : 'Escalated');
    }, 120_000);
  }

  it('attack.d85-carried-reject-sent-straight-to-the-contract: the contract refuses it, lands no delivery, and takes it once the delivery is posted', async () => {
    const { chain, cast, club } = await newSettlement(world);
    for (const outcome of ['reject', 'escalate'] as const) {
      const d = new EvmDeal(chain, cast, club, `d85-${outcome}`);
      for (const sub of [d.offer(), d.accept(), d.agreeAndFund()]) await must(chain, cast, await sub);
      const a = await d.deliver();
      const verdict = await d.decide('primary', outcome);
      if (a.kind !== 'deliver' || verdict.kind !== 'decide') throw new Error('unreachable');
      const data = encodeFunctionData({ abi: world.abis.rules, functionName: 'decide', args: [termsView(d.terms), decisionView(verdict.message), deliveryView(a.delivery), a.delivery.signature] });
      const at = Math.floor(Date.parse(chain.now()) / 1000);
      const refused = await world.simulate({ from: cast.operator.address, to: world.deployment.rules, data }, at).then(() => undefined, (e: unknown) => revertName(world.abis.rules, revertData(e)));
      expect(refused).toBe('InvalidMessage');
      expect((await chain.stage(d.id)).stage).toBe('Held');
      await must(chain, cast, a);
      await must(chain, cast, verdict);
      expect((await chain.stage(d.id)).stage).toBe(outcome === 'reject' ? 'Refunded' : 'Escalated');
    }
  }, 120_000);

  it('attack.t526-decide-send-fails-after-deliver: the book follows the chain and the key answers only the landed decision', async () => {
    const { chain, cast, club } = await newSettlement(world);
    const d = new EvmDeal(chain, cast, club, 't526-rpc');
    for (const sub of [d.offer(), d.accept(), d.agreeAndFund()]) await must(chain, cast, await sub);
    const a = await d.deliver();
    if (a.kind !== 'deliver') throw new Error('unreachable');
    expect(await chain.carryDelivery(a.delivery)).toBeNull();
    const reject = await d.decide('primary', 'reject');
    const send = world.send.bind(world);
    world.send = async (tx, at) => {
      if (fnOf(tx.data) === 'decide') throw new Error('RPC down (injected)');
      return send(tx, at);
    };
    let first: unknown;
    try {
      first = await chain.submit(reject, { via: 'op-1', sender: cast.operator.key, idempotencyKey: 'k-rpc' });
    } catch (e) {
      first = e;
    } finally {
      world.send = send;
    }
    expect(first).toBeInstanceOf(Error);
    expect((await chain.stage(d.id)).stage).toBe('Delivered');
    expect(chain.escrowState(d.id)?.kind).toBe('Delivered');
    const stored = await world.publicClient.readContract({ address: world.deployment.rules, abi: world.abis.rules, functionName: 'deliveryHashOf', args: [d.id] });
    expect(String(stored).toLowerCase()).toBe(deliveryHash(a.delivery).toLowerCase());
    const retry = await chain.submit(reject, { via: 'op-1', sender: cast.operator.key, idempotencyKey: 'k-rpc' });
    expect(retry).toMatchObject({ ok: true, replayed: false });
    const again = await chain.submit(reject, { via: 'op-1', sender: cast.operator.key, idempotencyKey: 'k-rpc' });
    expect(again).toMatchObject({ ok: true, replayed: true });
    expect(chain.transactions().filter((t) => t.commitmentId === d.id).map((t) => t.call)).toEqual(['agreeAndFund', 'deliver', 'decide']);
    expect((await chain.stage(d.id)).stage).toBe('Refunded');
  }, 120_000);

  it('attack.t526-accept-path-unchanged: an early accept still carries the delivery in one earlyAccept', async () => {
    const { chain, cast, club } = await newSettlement(world);
    const d = new EvmDeal(chain, cast, club, 't526-early');
    for (const sub of [d.offer(), d.accept(), d.agreeAndFund()]) await must(chain, cast, await sub);
    const a = await d.deliver();
    if (a.kind !== 'deliver') throw new Error('unreachable');
    expect(await chain.carryDelivery(a.delivery)).toBeNull();
    await must(chain, cast, d.earlyAccept());
    expect(chain.transactions().filter((t) => t.commitmentId === d.id).map((t) => t.call)).toEqual(['agreeAndFund', 'earlyAccept']);
    expect((await chain.stage(d.id)).stage).toBe('Released');
  }, 60_000);

  it('attack.t526-decide-calldata-holds-delivery: the decide after the posted delivery carries no seller signature', async () => {
    const { chain, cast, club } = await newSettlement(world);
    const d = new EvmDeal(chain, cast, club, 't526-calldata');
    for (const sub of [d.offer(), d.accept(), d.agreeAndFund()]) await must(chain, cast, await sub);
    const a = await d.deliver();
    if (a.kind !== 'deliver') throw new Error('unreachable');
    expect(await chain.carryDelivery(a.delivery)).toBeNull();
    await must(chain, cast, d.decide('primary', 'reject'));
    const tx = chain.transactions().filter((t) => t.commitmentId === d.id).at(-1)!;
    expect(tx.call).toBe('decide');
    const input = (await world.publicClient.getTransaction({ hash: tx.hash as Hex32 })).input;
    const args = decodeFunctionData({ abi: world.abis.rules, data: input }).args as readonly unknown[];
    expect(args[3]).toBe('0x');
  }, 60_000);
});
