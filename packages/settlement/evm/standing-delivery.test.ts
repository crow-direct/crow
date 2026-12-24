import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { NO_SEALED_KEY, signMessage, step, type Delivery, type EscrowEvent } from '@holdback/core';
import { encodeFunctionData } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Submission } from '../src/interface.js';
import { decisionView, NO_DELIVERY, termsView } from './encode.js';
import { revertData, revertName } from './errors.js';
import type { EvmSettlement } from './evm-settlement.js';
import { must, newSettlement } from './gas.js';
import { EvmDeal, type EvmCast } from './testing.js';
import { anvilAvailable, EvmWorld } from './world.js';

const root = join(import.meta.dirname, '..', '..', '..');
const ready = anvilAvailable() && existsSync(join(root, 'contracts', 'out', 'HoldbackRules.sol', 'HoldbackRules.json'));
const NO_KEY = /commits no key for the buyer .* comes only with an adjudicator's accept/;

async function standing(chain: EvmSettlement, cast: EvmCast, d: EvmDeal): Promise<Delivery> {
  const { adjudication } = d.terms;
  const body: Omit<Delivery, 'signature'> = {
    commitmentId: d.id,
    attempt: 1,
    ciphertext: { uri: `sim://blobs/standing-${d.id.slice(2, 14)}`, sha256: `sha256:${'c'.repeat(64)}`, bytes: 100, cipher: 'aes-256-gcm' },
    plaintextSha256: `sha256:${'d'.repeat(64)}`,
    plaintextMime: 'text/csv',
    encryptedKeys: [adjudication.adjudicator, adjudication.fallbackAdjudicator, adjudication.appealAdjudicator].map((r) => d.envelope(r)),
    buyerSealedKeyHash: NO_SEALED_KEY,
    proofs: [],
    submittedAt: chain.now(),
  };
  const signature = await signMessage(cast.seller.key, chain.domain, { ...body, type: 'Delivery' as const });
  d.delivery = { ...body, signature };
  return d.delivery;
}

async function funded(chain: EvmSettlement, cast: EvmCast, club: Awaited<ReturnType<typeof newSettlement>>['club'], tag: string): Promise<EvmDeal> {
  const d = new EvmDeal(chain, cast, club, tag, 2_000_000_000n, 50_000_000n, undefined, { settlement: { mode: 'guaranteed_on_decision', token: chain.token, release: 'on_decision' } });
  await must(chain, cast, d.offer());
  await must(chain, cast, d.accept());
  await must(chain, cast, d.agreeAndFund());
  return d;
}

function coreSays(chain: EvmSettlement, d: EvmDeal, s: Submission): string {
  const state = chain.escrowState(d.id)!;
  const at = chain.now();
  const events: EscrowEvent[] =
    s.kind === 'early_accept'
      ? [{ type: 'early_accept', at, message: s.message }]
      : s.kind === 'mutual_settle'
        ? [{ type: 'mutual_settle', at, message: s.message, rule: { allowed: true, payoutsTo: 'parties' } }]
        : s.kind === 'decide'
          ? [{ type: 'decide', at, message: s.message, beacon: null }]
          : [];
  let st = state;
  for (const e of events) {
    const r = step(st, e, 'phase_one', 0, true);
    if (!r.ok) return `${r.error.type}: ${r.error.detail}`;
    st = r.value;
  }
  return `ok: ${st.kind}`;
}

describe.skipIf(!ready)(`a standing delivery on anvil (T-550)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  let world: EvmWorld;
  beforeAll(async () => {
    world = await EvmWorld.start(root);
  }, 60_000);
  afterAll(async () => {
    await world?.stop();
  });

  it('posted on chain by the buyer: the contract reverts the early accept and the key release, core refuses both with its reason, and the primary accept settles with the key', async () => {
    const { chain, cast, club } = await newSettlement(world);
    const d = await funded(chain, cast, club, 'standing-posted');
    const delivery = await standing(chain, cast, d);
    const posted = await chain.submit({ kind: 'deliver', delivery }, { via: 'op-1', sender: cast.buyer.key });
    expect(posted.ok ? 'ok' : posted.problem.detail).toBe('ok');
    chain.advance(1);
    expect((await chain.stage(d.id)).stage).toBe('Delivered');

    const early = await d.earlyAccept();
    expect(coreSays(chain, d, early)).toMatch(NO_KEY);
    const e = await chain.submit(early, { via: 'op-1', sender: cast.buyer.key });
    expect(e.ok ? 'ok' : e.problem.type).toBe('invalid_terms');
    expect(e.ok ? 'ok' : e.problem.detail).toMatch(NO_KEY);

    const release = await d.mutual(BigInt(d.terms.price.amount), true);
    expect(coreSays(chain, d, release)).toMatch(/commits no key for the buyer .* a settlement that releases the key/);
    const m = await chain.submit(release, { via: 'op-1', sender: cast.operator.key });
    expect(m.ok ? 'ok' : m.problem.type).toBe('invalid_terms');
    expect(m.ok ? 'ok' : m.problem.detail).toMatch(/commits no key for the buyer .* a settlement that releases the key/);

    expect((await chain.stage(d.id)).stage).toBe('Delivered');
    expect(await chain.keysFor(d.id, cast.buyer.address)).toEqual([]);

    await must(chain, cast, d.decide('primary', 'accept'));
    expect((await chain.stage(d.id)).stage).toBe('Released');
    expect(chain.escrowState(d.id)?.kind).toBe('Released');
    expect(await chain.tokenBalance(cast.seller.address)).toBe(BigInt(d.terms.price.amount));
    const keys = await chain.keysFor(d.id, cast.buyer.address);
    expect(keys.map((k) => k.ciphertext)).toEqual([d.envelope(d.terms.buyer).ciphertext]);
    expect(await chain.replayCheck()).toMatchObject({ ok: true });
  }, 60_000);

  it('carried by the early accept in Held: the contract lands the delivery inside the call and reverts at the key proof', async () => {
    const { chain, cast, club } = await newSettlement(world);
    const d = await funded(chain, cast, club, 'standing-carried');
    const delivery = await standing(chain, cast, d);
    expect(await chain.carryDelivery(delivery)).toBeNull();
    chain.advance(1);
    const e = await chain.submit(await d.earlyAccept(), { via: 'op-1', sender: cast.buyer.key });
    expect(e.ok ? 'ok' : e.problem.type).toBe('invalid_terms');
    expect(e.ok ? 'ok' : e.problem.detail).toMatch(NO_KEY);
    expect((await chain.stage(d.id)).stage).toBe('Held');
    await must(chain, cast, d.decide('primary', 'accept'));
    expect((await chain.stage(d.id)).stage).toBe('Released');
    expect(await chain.keysFor(d.id, cast.buyer.address)).toHaveLength(1);
    expect(chain.transactions().map((t) => t.call)).toEqual(['agreeAndFund', 'decide']);
  }, 60_000);

  it('a return for cure: the contract reverts it, core refuses it with its reason, and the node sends no transaction; the primary accept still settles (STD-1, D152, crow#1477)', async () => {
    const { chain, cast, club } = await newSettlement(world);
    const d = await funded(chain, cast, club, 'standing-cure');
    await must(chain, cast, Promise.resolve({ kind: 'deliver', delivery: await standing(chain, cast, d) }));
    chain.advance(1);
    const cure = (await d.decide('primary', 'cure')) as Extract<Submission, { kind: 'decide' }>;
    const data = encodeFunctionData({ abi: world.abis.rules, functionName: 'decide', args: [termsView(d.terms), decisionView(cure.message), NO_DELIVERY, '0x'] });
    const reverted = await world.simulate({ from: cast.primary.address, to: world.deployment.rules, data }).then(() => 'none', (x: unknown) => revertName(world.abis.rules, revertData(x)));
    expect(reverted).toBe('InvalidMessage');
    expect(coreSays(chain, d, cure)).toMatch(/^invalid_terms: .*releases on the decision alone/);
    const sent = chain.transactions().length;
    const r = await chain.submit(cure, { via: 'op-1', sender: cast.operator.key });
    expect(r.ok ? 'ok' : r.problem.type).toBe('invalid_terms');
    expect(chain.transactions()).toHaveLength(sent);
    expect([(await chain.stage(d.id)).stage, chain.escrowState(d.id)?.kind]).toEqual(['Delivered', 'Delivered']);
    await must(chain, cast, d.decide('primary', 'accept'));
    expect((await chain.stage(d.id)).stage).toBe('Released');
    expect(await chain.replayCheck()).toMatchObject({ ok: true });
  }, 60_000);

  it('a return for cure that carries the delivery in Held: refused, and the delivery is not posted (crow#1477)', async () => {
    const { chain, cast, club } = await newSettlement(world);
    const d = await funded(chain, cast, club, 'standing-cure-carried');
    expect(await chain.carryDelivery(await standing(chain, cast, d))).toBeNull();
    chain.advance(1);
    const sent = chain.transactions().length;
    const r = await chain.submit(await d.decide('primary', 'cure'), { via: 'op-1', sender: cast.operator.key });
    expect([(await chain.stage(d.id)).stage, chain.escrowState(d.id)?.kind]).toEqual(['Held', 'Held']);
    expect(chain.transactions()).toHaveLength(sent);
    expect(r.ok ? 'ok' : r.problem.detail).toMatch(/releases on the decision alone/);
  }, 60_000);
});
