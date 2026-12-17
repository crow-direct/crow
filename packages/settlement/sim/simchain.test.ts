import { commitmentId, holdbackDomain, isPruned, MAINNET_CHAIN_IDS, offer, parseCommitmentState, parseEvent, sealTerms, signTerms, type AnyCommitment, type AnyCommitmentTerms, type Hex32, type ProblemType, type SealedKey, type Timestamp } from '@holdback/core';
import { encodePacked, keccak256 } from 'viem';
import { describe, expect, it } from 'vitest';
import type { Submission, SubmitResult } from '../src/interface.js';
import { Deal, sign, simActor, simCast, simClub, simGenesis, SIM_RULEBOOK, tusd, wideScope, type Cast } from './actors.js';
import { SimChain, type Genesis } from './simchain.js';

const START = '2026-11-01T09:00:00Z';
const PRICE = 2_000_000_000n;
const FEE = 50_000_000n;
const HOLD = PRICE + FEE;

interface World {
  chain: SimChain;
  genesis: Genesis;
  cast: Cast;
  deal: Deal;
  club: ReturnType<typeof simClub>;
  bal: (a: { address: `0x${string}` }) => Promise<bigint>;
  ok: (s: Submission | Promise<Submission>) => Promise<Extract<SubmitResult, { ok: true }>>;
  refused: (s: Submission | Promise<Submission>) => Promise<ProblemType>;
}

async function world(over: { rulebook?: typeof SIM_RULEBOOK; balances?: Partial<Record<keyof Cast, bigint>>; phaseOne?: boolean; appliesCure?: boolean; appliesCancel?: boolean } = {}): Promise<World> {
  const cast = simCast();
  const club = simClub(simActor('club-operator').address, over.rulebook ?? SIM_RULEBOOK);
  const genesis = await simGenesis({
    cast,
    club,
    start: START,
    balances: over.balances ?? { buyer: 10_000_000_000n, seller: 1_000_000_000n },
  });
  const profiled: Genesis = over.phaseOne ? { ...genesis, profile: 'phase_one' } : genesis;
  const g: Genesis = over.appliesCure ? { ...profiled, appliesCure: true } : profiled;
  const chain = new SimChain(over.appliesCancel ? { ...g, appliesCancel: true } : g);
  const deal = new Deal(chain, cast, { club });
  const phaseOneDeal = over.phaseOne ? new Deal(chain, cast, { club, over: { timing: { ...deal.terms.timing, appealWindowSec: 0 } } }) : deal;
  const bal = async (a: { address: `0x${string}` }) => BigInt((await chain.balances([a.address]))[a.address]!.amount);
  const ok = async (s: Submission | Promise<Submission>) => {
    const r = await chain.submit(await s);
    if (!r.ok) throw new Error(`refused: ${r.problem.type}: ${r.problem.detail}`);
    return r;
  };
  const refused = async (s: Submission | Promise<Submission>) => {
    const r = await chain.submit(await s);
    if (r.ok) throw new Error(`expected a refusal, got ${r.state.escrowState}`);
    return r.problem.type;
  };
  return { chain, genesis: g, cast, deal: phaseOneDeal, club, bal, ok, refused };
}

async function delivered(w: World): Promise<void> {
  await w.ok(w.deal.offer());
  await w.ok(w.deal.accept());
  await w.ok(w.deal.agreeAndFund());
  await w.ok(w.deal.deliver());
  w.chain.advance(5);
}

const types = (r: { events: Array<{ type: string }> }) => r.events.map((e) => e.type);
const secondsAt = (ts: Timestamp) => Math.floor(Date.parse(ts) / 1000);

describe('startup guard (hard rule: no real money)', () => {
  it.each([1, 8453])('refuses to sign under mainnet chain ID %i', async (chainId) => {
    const { genesis } = await world();
    expect(() => new SimChain({ ...genesis, chainId })).toThrow(/SimChain refuses mainnet chain ID \d+ \(hard rule: no real money\)/);
  });

  it.each([100, 42220, 81457, 7777777])('refuses mainnet chain ID %i, which only the longer list names', async (chainId) => {
    const { genesis } = await world();
    expect(() => new SimChain({ ...genesis, chainId })).toThrow(RangeError);
    expect(() => new SimChain({ ...genesis, chainId })).toThrow(new RegExp(`SimChain refuses mainnet chain ID ${chainId} `));
  });

  it('refuses every chain ID on the list in @holdback/core, and still starts on its own chain ID', async () => {
    const { genesis } = await world();
    for (const chainId of MAINNET_CHAIN_IDS) expect(() => new SimChain({ ...genesis, chainId })).toThrow(/refuses mainnet chain ID/);
    expect(() => new SimChain(genesis)).not.toThrow();
  });
});

describe('beacon (ADR-0018)', () => {
  it('is keccak256(simSeed || round), one round per simulated second, available only once the clock reaches it', async () => {
    const { chain, genesis } = await world();
    const now = secondsAt(chain.now());
    expect(chain.beacon(now)).toBe(keccak256(encodePacked(['bytes32', 'uint64'], [genesis.simSeed, BigInt(now)])));
    expect(chain.beacon(now + 1)).toBeNull();
    chain.advance(1);
    expect(chain.beacon(now + 1)).not.toBeNull();
  });
});

describe('happy path (demo beats 1-4)', () => {
  it('holds, delivers, releases with the key in the same step, and is final at the decision (crow-spec ADR-0072)', async () => {
    const w = await world();
    const { chain, deal, cast } = w;
    await w.ok(deal.offer());
    const accepted = await w.ok(deal.accept());
    expect(types(accepted)).toEqual(['adjudicator.accepted']);
    expect(accepted.events[0]!.payload['bondReserved']).toEqual({ token: 'tUSD', amount: '0' });
    const funded = await w.ok(deal.agreeAndFund());
    expect(types(funded)).toEqual(['commitment.agreed', 'hold.funded']);
    expect(await w.bal(cast.buyer)).toBe(10_000_000_000n - HOLD);
    expect(chain.ledger()[`escrow:${deal.id}`]).toBe(HOLD);
    await w.ok(deal.deliver());
    expect(await chain.keysFor(deal.id, cast.buyer.address)).toEqual([]);
    chain.advance(5);

    const decided = await w.ok(deal.decide('primary', 'accept'));
    expect(types(decided)).toEqual(['judgment.decided', 'settlement.released', 'key.released']);
    expect(decided.state).toMatchObject({ escrowState: 'Released', appealState: 'none', settledAt: chain.now(), finalAt: chain.now() });
    expect(Object.keys(decided.state.deadlines)).not.toContain('appealBy');
    expect(await w.bal(cast.seller)).toBe(1_000_000_000n + PRICE);
    expect(await w.bal(cast.primary)).toBe(FEE);
    expect(chain.ledger()[`escrow:${deal.id}`] ?? 0n).toBe(0n);
    expect(await chain.keysFor(deal.id, cast.buyer.address)).toHaveLength(1);
  });

  it('refuses an accept that carries no key for the buyer', async () => {
    const w = await world();
    await delivered(w);
    expect(await w.refused(w.deal.decide('primary', 'accept', { withoutKey: true }))).toBe('invalid_terms');
  });

  it('refunds on reject, pays the fee for judging and never releases the key', async () => {
    const w = await world();
    await delivered(w);
    const r = await w.ok(w.deal.decide('primary', 'reject'));
    expect(types(r)).toEqual(['judgment.decided', 'settlement.refunded']);
    expect(await w.bal(w.cast.buyer)).toBe(10_000_000_000n - FEE);
    expect(await w.bal(w.cast.primary)).toBe(FEE);
    expect(await w.chain.keysFor(w.deal.id, w.cast.buyer.address)).toEqual([]);
  });

  it('refuses a reject that carries a key for the buyer, as the contract does (T-206 H-2)', async () => {
    const w = await world();
    await delivered(w);
    expect(await w.refused(w.deal.decide('primary', 'reject', { withKey: true }))).toBe('invalid_terms');
    expect((await w.chain.state(w.deal.id))?.escrowState).toBe('Delivered');
    expect(await w.chain.keysFor(w.deal.id, w.cast.buyer.address)).toEqual([]);
  });

  it('reads an empty key ciphertext as no key, as the contract does', async () => {
    const withEmptyKey = (s: Submission): Submission => (s.kind === 'decide' ? { ...s, message: { ...s.message, keyForBuyer: { scheme: '', ciphertext: '' } as unknown as SealedKey } } : s);
    const w = await world();
    await delivered(w);
    expect(await w.refused(withEmptyKey(await w.deal.decide('primary', 'accept', { withoutKey: true })))).toBe('invalid_terms');
    const r = await w.ok(withEmptyKey(await w.deal.decide('primary', 'reject')));
    expect(r.state.escrowState).toBe('Refunded');
    expect(types(r)).not.toContain('key.released');
  });

  it('delivers the key to the buyer, not to a relayer that adds an unsigned recipient to the signed key', async () => {
    const w = await world();
    await delivered(w);
    const relayer = simActor('relayer');
    const s = await w.deal.decide('primary', 'accept');
    if (s.kind !== 'decide' || !s.message.keyForBuyer) throw new Error('expected a decision with a key');
    const tampered = { ...s, message: { ...s.message, keyForBuyer: { ...s.message.keyForBuyer, recipient: relayer.address } } } as Submission;
    const r = await w.ok(tampered);
    expect(r.state.escrowState).toBe('Released');
    expect(await w.chain.keysFor(w.deal.id, relayer.address)).toEqual([]);
    expect(await w.chain.keysFor(w.deal.id, w.cast.buyer.address)).toEqual([
      { recipient: w.cast.buyer.address, scheme: s.message.keyForBuyer.scheme, ciphertext: s.message.keyForBuyer.ciphertext },
    ]);
  });

  it.each([{}, { phaseOne: true }])('refuses the appeal-expiry trigger and a second decision after a first decision, %o (crow-spec ADR-0072)', async (over) => {
    const w = await world(over);
    await delivered(w);
    const r = await w.ok(w.deal.decide('primary', 'accept'));
    const digest = w.chain.digest();
    expect(await w.refused(w.deal.trigger('appeal_expiry'))).toBe('invalid_state');
    expect(await w.refused(w.deal.decide('appeal', 'reject'))).toBe('invalid_state');
    expect(w.chain.digest()).toBe(digest);
    expect((await w.chain.state(w.deal.id))?.finalAt).toBe(r.state.settledAt);
  });
});

describe('early acceptance', () => {
  it('pays the seller, returns the fee to the buyer and releases the seller-supplied key with the payment', async () => {
    const w = await world();
    await delivered(w);
    const r = await w.ok(w.deal.earlyAccept());
    expect(types(r)).toEqual(['settlement.released', 'key.released']);
    expect(await w.bal(w.cast.buyer)).toBe(10_000_000_000n - PRICE);
    expect(await w.bal(w.cast.seller)).toBe(1_000_000_000n + PRICE);
    expect(await w.bal(w.cast.primary)).toBe(0n);
    expect(await w.chain.keysFor(w.deal.id, w.cast.buyer.address)).toEqual([w.deal.envelope(w.cast.buyer.address)]);
    expect(r.state.finalAt).toBe(r.state.settledAt);
  });

  it('stores and releases only the signed fields of a delivery envelope, never extras a relayer adds', async () => {
    const w = await world();
    await w.ok(w.deal.offer());
    await w.ok(w.deal.accept());
    await w.ok(w.deal.agreeAndFund());
    const s = await w.deal.deliver();
    if (s.kind !== 'deliver') throw new Error('expected a delivery');
    const encryptedKeys = s.delivery.encryptedKeys.map((k) => ({ ...k, note: 'unsigned' }));
    await w.ok({ ...s, delivery: { ...s.delivery, encryptedKeys } } as Submission);
    w.chain.advance(5);
    await w.ok(w.deal.earlyAccept());
    const [released] = await w.chain.keysFor(w.deal.id, w.cast.buyer.address);
    expect(released).toStrictEqual(w.deal.envelope(w.cast.buyer.address));
  });
});

describe('fallback (primary silent)', () => {
  it('releases the fallback envelope only on takeover and takes the beacon seed for judgeBy', async () => {
    const w = await world();
    await delivered(w);
    expect(await w.refused(w.deal.trigger('fallback'))).toBe('invalid_state');
    expect(await w.chain.keysFor(w.deal.id, w.cast.fallback.address)).toEqual([]);
    w.chain.advanceTo(w.deal.terms.timing.judgeBy);
    const t = await w.ok(w.deal.trigger('fallback'));
    expect(types(t)).toEqual(['fallback.triggered', 'key.released']);
    expect(await w.chain.keysFor(w.deal.id, w.cast.fallback.address)).toEqual([w.deal.envelope(w.cast.fallback.address)]);

    expect(await w.refused(w.deal.decide('fallback', 'accept', { seed: keccak256('0x01') }))).toBe('seed_mismatch');
    const r = await w.ok(w.deal.decide('fallback', 'accept'));
    expect(r.state.escrowState).toBe('Released');
    expect(await w.bal(w.cast.fallback)).toBe(FEE);
    expect(await w.bal(w.cast.primary)).toBe(0n);
  });

  it('defaults when the fallback is silent too: refunds the buyer and pays the seller nothing (crow-spec ADR-0072, D133)', async () => {
    const w = await world();
    await delivered(w);
    w.chain.advanceTo(w.deal.terms.timing.judgeBy);
    await w.ok(w.deal.trigger('fallback'));
    w.chain.advanceTo(w.deal.terms.timing.fallbackBy);
    expect(types(await w.ok(w.deal.trigger('default')))).toEqual(['default.triggered']);
    const r = await w.ok(w.deal.trigger('apply_default'));
    expect(types(r)).toEqual(['settlement.refunded']);
    expect(await w.bal(w.cast.buyer)).toBe(10_000_000_000n);
    expect(await w.bal(w.cast.seller)).toBe(1_000_000_000n);
    expect([await w.bal(w.cast.primary), await w.bal(w.cast.fallback)]).toEqual([0n, 0n]);
    expect(r.state.finalAt).toBe(r.state.settledAt);
  });
});

describe('escalation', () => {
  it('needs the appeal envelope and takes the round after the escalation', async () => {
    const w = await world();
    await delivered(w);
    expect(await w.refused(w.deal.decide('primary', 'escalate', { withoutAppealEnvelope: true }))).toBe('invalid_terms');
    const e = await w.ok(w.deal.decide('primary', 'escalate'));
    expect(types(e)).toEqual(['judgment.decided', 'key.released']);
    expect(await w.chain.keysFor(w.deal.id, w.cast.appeal.address)).toHaveLength(1);
    expect(await w.refused(w.deal.decide('appeal', 'reject'))).toBe('seed_mismatch');
    w.chain.advance(1);
    const r = await w.ok(w.deal.decide('appeal', 'reject'));
    expect(r.state).toMatchObject({ escrowState: 'Refunded', appealState: 'none', finalAt: r.state.settledAt });
    expect(await w.bal(w.cast.appeal)).toBe(FEE);
    expect(await w.bal(w.cast.primary)).toBe(0n);
  });

  it('refuses an escalated reject that carries a key for the buyer (T-206 H-2)', async () => {
    const w = await world();
    await delivered(w);
    await w.ok(w.deal.decide('primary', 'escalate'));
    w.chain.advance(1);
    expect(await w.refused(w.deal.decide('appeal', 'reject', { withKey: true }))).toBe('invalid_terms');
    expect(await w.chain.keysFor(w.deal.id, w.cast.buyer.address)).toEqual([]);
    expect((await w.ok(w.deal.decide('appeal', 'reject'))).state.escrowState).toBe('Refunded');
  });

  it('defaults after the escalation times out: the buyer gets the price and fee back, the seller nothing (crow-spec ADR-0072, D133)', async () => {
    const w = await world();
    await delivered(w);
    await w.ok(w.deal.decide('primary', 'escalate'));
    w.chain.advance(300);
    await w.ok(w.deal.trigger('default'));
    const r = await w.ok(w.deal.trigger('apply_default'));
    expect(types(r)).toEqual(['settlement.refunded']);
    expect(await w.bal(w.cast.buyer)).toBe(10_000_000_000n);
    expect(await w.bal(w.cast.seller)).toBe(1_000_000_000n);
    expect(await w.bal(w.cast.appeal)).toBe(0n);
  });
});

describe('timeouts with nothing judged', () => {
  it('reclaim returns price and fee when nothing was delivered', async () => {
    const w = await world();
    await w.ok(w.deal.offer());
    await w.ok(w.deal.accept());
    await w.ok(w.deal.agreeAndFund());
    expect(await w.refused(w.deal.trigger('reclaim'))).toBe('invalid_state');
    w.chain.advanceTo(w.deal.terms.timing.deliverBy);
    expect(types(await w.ok(w.deal.trigger('reclaim')))).toEqual(['settlement.reclaimed']);
    expect(await w.bal(w.cast.buyer)).toBe(10_000_000_000n);
  });

  it('an adjudicator that never accepts leaves nothing held, and the offer expires', async () => {
    const w = await world();
    await w.ok(w.deal.offer());
    expect(await w.refused(w.deal.agreeAndFund())).toBe('acceptance_missing');
    expect(await w.bal(w.cast.buyer)).toBe(10_000_000_000n);
    w.chain.advanceTo(w.deal.terms.timing.offerExpiresAt);
    const r = await w.ok(w.deal.trigger('expire_offer'));
    expect(r.state).toMatchObject({ escrowState: 'Expired', settledAt: null });
  });

  it('settle is refused in guaranteed mode (settle_after_window is Phase 4)', async () => {
    const w = await world();
    await delivered(w);
    await w.ok(w.deal.decide('primary', 'accept'));
    expect(await w.refused(w.deal.trigger('settle'))).toBe('invalid_state');
  });
});

describe('the phase-one profile follows the contract (crow#1010)', () => {
  it.each([
    ['the fallback is silent too', async (w: World) => {
      w.chain.advanceTo(w.deal.terms.timing.judgeBy);
      await w.ok(w.deal.trigger('fallback'));
      w.chain.advanceTo(w.deal.terms.timing.fallbackBy);
    }],
    ['the escalation times out', async (w: World) => {
      await w.ok(w.deal.decide('primary', 'escalate'));
      w.chain.advanceTo((w.chain.escrowState(w.deal.id) as { escalation: { appealDecideBy: Timestamp } }).escalation.appealDecideBy);
    }],
  ])('a default after %s refunds the buyer in the call that triggers it, with no Defaulted stage and no bond', async (_name, toDefault) => {
    const w = await world({ phaseOne: true });
    await delivered(w);
    await toDefault(w);
    const r = await w.ok(w.deal.trigger('default'));
    expect(types(r)).toEqual(['default.triggered', 'settlement.refunded']);
    expect(r.state).toMatchObject({ escrowState: 'Refunded', finalAt: r.state.settledAt });
    expect(w.chain.escrowState(w.deal.id)).toMatchObject({ via: { kind: 'default_outcome' } });
    expect(await w.bal(w.cast.buyer)).toBe(10_000_000_000n);
    expect(await w.bal(w.cast.seller)).toBe(1_000_000_000n);
    expect(types(await w.ok(w.deal.trigger('apply_default')))).toEqual([]);
  });

  it('refuses apply_default when no default was triggered', async () => {
    const w = await world({ phaseOne: true });
    await delivered(w);
    expect(await w.refused(w.deal.trigger('apply_default'))).toBe('invalid_state');
  });

  it.each([
    [true, 'deadline_passed'],
    [false, 'ok'],
  ])('funding agreed before the offer expires and sent after it: phase one %s -> %s, as agreeAndFund on the contract', async (phaseOne, expected) => {
    const w = await world({ phaseOne });
    await w.ok(w.deal.offer());
    await w.ok(w.deal.accept());
    await w.ok(w.deal.agree());
    w.chain.advanceTo(w.deal.terms.timing.offerExpiresAt);
    const r = await w.chain.submit(await w.deal.fund());
    expect(r.ok ? 'ok' : r.problem.type).toBe(expected);
  });

  it("marks an unfunded offer Expired by the operators' clock, as EvmSettlement does; the contract stores nothing for it", async () => {
    const w = await world({ phaseOne: true });
    await w.ok(w.deal.offer());
    w.chain.advanceTo(w.deal.terms.timing.offerExpiresAt);
    const r = await w.ok(w.deal.trigger('expire_offer'));
    expect(types(r)).toEqual(['offer.expired']);
    expect(r.state).toMatchObject({ escrowState: 'Expired', settledAt: null });
    expect(w.chain.log().filter((e) => e.type === 'hold.funded')).toEqual([]);
  });
});

describe("the book drops the terms' bodies at the final state (ADR-0058 section 3, crow#1010)", () => {
  it.each([false, true])('phase one %s: prunes nothing before the final state, then keeps only the hashed form, once, and a replay reaches the same state', async (phaseOne) => {
    const w = await world({ phaseOne });
    await delivered(w);
    expect(await w.chain.pruneSettled(w.deal.id)).toEqual({ removed: [], events: [] });
    expect(w.chain.terms(w.deal.id)).toMatchObject({ acceptance: w.deal.terms.acceptance });
    await w.ok(w.deal.decide('primary', 'accept'));
    const pruned = await w.chain.pruneSettled(w.deal.id);
    expect(pruned).toEqual({ removed: [{ kind: 'terms_body', body: { deliverable: w.deal.terms.deliverable, acceptance: w.deal.terms.acceptance } }], events: [] });
    const terms = w.chain.terms(w.deal.id)!;
    expect(isPruned(terms)).toBe(true);
    expect(terms).not.toHaveProperty('deliverable');
    expect(terms).not.toHaveProperty('acceptance');
    expect(JSON.stringify(w.chain.escrowState(w.deal.id))).not.toContain(w.deal.terms.deliverable.description);
    expect(JSON.stringify(w.chain.journal()), 'the journal keeps no offer body (crow#1049)').not.toContain(w.deal.terms.deliverable.description);
    const hashedOffer = w.chain.journal().find((e) => e.op === 'submit' && e.submission.kind === 'offer');
    const pending = w.chain.pendingRewrites();
    expect(pending.map((r) => r.entry)).toEqual([hashedOffer]);
    expect(w.chain.pendingRewrites(), 'a rewrite stays pending until acknowledged').toEqual(pending);
    w.chain.ackRewrites(pending.map((r) => r.index));
    const submission = (hashedOffer as { submission: Extract<Submission, { kind: 'offer' }> }).submission;
    const outside = await new SimChain(w.genesis).submit(submission);
    expect(outside.ok ? null : outside.problem).toMatchObject({ type: 'invalid_terms', detail: expect.stringContaining('not prunedTerms') });
    const malformed = await new SimChain(w.genesis).submit({ ...submission, commitment: { ...submission.commitment, prunedTerms: {} } as unknown as typeof submission.commitment });
    expect(malformed.ok ? null : malformed.problem).toMatchObject({ type: 'invalid_terms' });
    expect(offer({ commitment: submission.commitment, at: w.chain.now(), sellerScope: wideScope(['seller'], '2099-01-01T00:00:00Z' as Timestamp), rulebook: null, nonceUsed: false })).toMatchObject({ ok: false, error: { type: 'invalid_terms', detail: expect.stringContaining('not prunedTerms') } });
    expect(await w.chain.pruneSettled(w.deal.id)).toEqual({ removed: [], events: [] });
    expect(w.chain.pendingRewrites()).toEqual([]);
    expect((await w.chain.state(w.deal.id))?.escrowState).toBe('Released');
    const replayed = await SimChain.replay(w.genesis, w.chain.journal());
    expect(replayed.digest()).toBe(w.chain.digest());
    expect(isPruned(replayed.terms(w.deal.id)!)).toBe(true);
  });

  it('a private deal: the event carries hashes from the start, the ciphertext and its envelopes go at the final state, and a replay reaches the same state (crow#1205)', async () => {
    const w = await world({ phaseOne: true });
    const terms = { ...w.deal.terms, disclosure: { level: 'private' as const } };
    const { sealed, id } = await sealTerms(terms, [{ recipient: terms.buyer, publicKey: terms.buyerEncryptionPublicKey }]);
    const commitment = { ...sealed, id, signatures: { seller: await signTerms(w.cast.seller.key, holdbackDomain(w.genesis.chainId), sealed) } } as AnyCommitment;
    await w.ok({ kind: 'offer', commitment });
    const { ciphertext } = sealed.privateTerms.deliverable;
    expect(JSON.stringify(w.chain.log())).not.toContain(ciphertext);
    expect(w.chain.terms(id)).toMatchObject({ privateTerms: sealed.privateTerms });
    w.chain.advanceTo(terms.timing.offerExpiresAt);
    expect((await w.chain.trigger(id, 'expire_offer')).ok).toBe(true);
    expect(w.chain.holdsBody(id)).toBe(true);
    expect(await w.chain.pruneSettled(id)).toEqual({ removed: [{ kind: 'terms_body', body: { privateTerms: sealed.privateTerms } }], events: [] });
    expect(commitmentId(w.chain.terms(id)! as AnyCommitmentTerms)).toBe(id);
    expect(JSON.stringify([w.chain.journal(), w.chain.log(), w.chain.escrowState(id)])).not.toContain(ciphertext);
    const replayed = await SimChain.replay(w.genesis, w.chain.journal());
    expect(replayed.digest()).toBe(w.chain.digest());
  });
});

describe('mutual settlement (ADR-0019)', () => {
  it('posts each payout, returns the fee to the buyer and releases the key',async () => {
    const w = await world();
    await delivered(w);
    const payouts = w.deal.split(1_400_000_000n);
    const r = await w.ok(w.deal.mutual({ payouts, releaseKey: true }));
    expect(types(r)).toEqual(['commitment.settled', 'key.released']);
    expect(r.state).toMatchObject({ escrowState: 'Settled', settled: { payouts, keyReleased: true } });
    expect(await w.bal(w.cast.seller)).toBe(1_000_000_000n + 1_400_000_000n);
    expect(await w.bal(w.cast.buyer)).toBe(10_000_000_000n - 1_400_000_000n);
    expect(await w.chain.keysFor(w.deal.id, w.cast.buyer.address)).toHaveLength(1);
  });

  it('pays a third party both sign for when the rulebook allows any recipient, and refuses it under parties only (D23)', async () => {
    const outsider = simActor('outsider');
    const cast = simCast();
    const payouts = [
      { to: cast.seller.address, amount: tusd(1_000_000_000n) },
      { to: cast.buyer.address, amount: tusd(500_000_000n) },
      { to: outsider.address, amount: tusd(500_000_000n) },
    ];
    const parties = await world();
    await delivered(parties);
    expect(await parties.refused(parties.deal.mutual({ payouts }))).toBe('invalid_terms');
    const any = await world({ rulebook: { ...SIM_RULEBOOK, mutualSettlement: { ...SIM_RULEBOOK.mutualSettlement, payoutsTo: 'any' } } });
    await delivered(any);
    await any.ok(any.deal.mutual({ payouts }));
    expect(await any.bal(outsider)).toBe(500_000_000n);
    expect(await any.bal(any.cast.seller)).toBe(1_000_000_000n + 1_000_000_000n);
    expect(await any.bal(any.cast.buyer)).toBe(10_000_000_000n - HOLD + 500_000_000n + FEE);
  });

  it('keeps the key held when the parties settle with releaseKey false', async () => {
    const w = await world();
    await delivered(w);
    const r = await w.ok(w.deal.mutual({ releaseKey: false }));
    expect(r.state).toMatchObject({ escrowState: 'Settled', settled: { keyReleased: false } });
    expect(types(r)).toEqual(['commitment.settled']);
    expect(await w.chain.keysFor(w.deal.id, w.cast.buyer.address)).toEqual([]);
  });

  it('refuses one party signing for both', async () => {
    const w = await world();
    await delivered(w);
    expect(await w.refused(w.deal.mutual({ signers: [w.cast.seller, w.cast.seller] }))).toBe('invalid_signature');
  });

  it('refuses when the rulebook does not allow it', async () => {
    const w = await world({ rulebook: { ...SIM_RULEBOOK, mutualSettlement: { ...SIM_RULEBOOK.mutualSettlement, allowed: false } } });
    await delivered(w);
    expect(await w.refused(w.deal.mutual())).toBe('invalid_terms');
  });
});

describe('late-work settlement in Held (SC-5b)', () => {
  async function lateDeal(): Promise<{ w: World; late: Extract<Submission, { kind: 'deliver' }>['delivery'] }> {
    const w = await world();
    await w.ok(w.deal.offer());
    await w.ok(w.deal.accept());
    await w.ok(w.deal.agreeAndFund());
    const deliverBy = secondsAt(w.deal.terms.timing.deliverBy);
    w.chain.advance(deliverBy - secondsAt(w.chain.now()) + 60);
    const sub = (await w.deal.deliver()) as Extract<Submission, { kind: 'deliver' }>;
    expect(await w.refused(sub)).toBe('deadline_passed');
    return { w, late: sub.delivery };
  }

  it('pays the split and releases the buyer key from the delivery the settlement names, in one step', async () => {
    const { w, late } = await lateDeal();
    const r = await w.ok(w.deal.mutual({ releaseKey: true, carry: late }));
    expect(types(r)).toEqual(['commitment.settled', 'key.released']);
    expect(r.state).toMatchObject({ escrowState: 'Settled', settled: { keyReleased: true } });
    expect(await w.bal(w.cast.seller)).toBe(1_000_000_000n + 1_400_000_000n);
    const keys = await w.chain.keysFor(w.deal.id, w.cast.buyer.address);
    const buyerEnvelope = late.encryptedKeys.find((k) => k.recipient.toLowerCase() === w.cast.buyer.address.toLowerCase())!;
    expect(keys.map((k) => k.ciphertext)).toEqual([buyerEnvelope.ciphertext]);
  });

  it('refuses a settlement whose carried delivery is not the one both signed, and moves nothing', async () => {
    const { w, late } = await lateDeal();
    const other = { ...late, plaintextSha256: `sha256:${'f'.repeat(64)}` as typeof late.plaintextSha256 };
    const r = await w.chain.submit(await w.deal.mutual({ releaseKey: true, carry: other }));
    expect(r.ok ? 'ok' : [r.problem.type, r.problem.detail]).toEqual(['invalid_terms', expect.stringMatching(/does not hash to the signed deliveryHash/)]);
    expect(w.chain.escrowState(w.deal.id)?.kind).toBe('Held');
    expect(await w.chain.keysFor(w.deal.id, w.cast.buyer.address)).toEqual([]);
  });

  it('refuses releasing a key with no delivery carried', async () => {
    const { w } = await lateDeal();
    const r = await w.chain.submit(await w.deal.mutual({ releaseKey: true }));
    expect(r.ok ? 'ok' : r.problem.detail).toMatch(/carries no delivery/);
  });

  it('refuses one party signing for both, carried delivery or not', async () => {
    const { w, late } = await lateDeal();
    expect(await w.refused(w.deal.mutual({ releaseKey: true, carry: late, signers: [w.cast.seller, w.cast.seller] }))).toBe('invalid_signature');
  });
});

describe('no adjudicator bond (crow-spec ADR-0072, D133)', () => {
  it('an adjudicator with no bond accepts a second deal while the first is open, and its acceptance reserves 0', async () => {
    const w = await world();
    await delivered(w);
    const second = new Deal(w.chain, w.cast, { club: simClub(simActor('club-operator').address), tag: 'second' });
    await w.ok(second.offer());
    const accepted = await w.ok(second.accept());
    expect(accepted.events[0]!.payload['bondReserved']).toEqual({ token: 'tUSD', amount: '0' });
  });

  it('refuses an acceptance that reserves a bond, with acceptance_mismatch', async () => {
    const w = await world();
    await w.ok(w.deal.offer());
    const s = await w.deal.accept();
    if (s.kind !== 'adjudicator_accept') throw new Error('expected an acceptance');
    const { signature: _drop, ...unsigned } = s.message;
    void _drop;
    const message = await sign(w.cast.primary, { ...unsigned, bondReserved: w.deal.terms.price });
    expect(await w.refused({ kind: 'adjudicator_accept', message })).toBe('acceptance_mismatch');
  });

  it('a default pays the seller nothing even when the rulebook names a compensation rate of 100%', async () => {
    const rulebook = { ...SIM_RULEBOOK, defaultOutcome: { judged: { refundBuyer: true as const, sellerCompensationRateBps: 10000 } } };
    const w = await world({ rulebook });
    await delivered(w);
    w.chain.advanceTo(w.deal.terms.timing.judgeBy);
    await w.ok(w.deal.trigger('fallback'));
    w.chain.advanceTo(w.deal.terms.timing.fallbackBy);
    await w.ok(w.deal.trigger('default'));
    await w.ok(w.deal.trigger('apply_default'));
    expect([await w.bal(w.cast.buyer), await w.bal(w.cast.seller)]).toEqual([10_000_000_000n, 1_000_000_000n]);
  });

  it.each([{}, { phaseOne: true }])('a genesis an older build wrote, still carrying bonds, mints nothing for them and the ledger conserves, %o', async (over) => {
    const w = await world(over);
    await delivered(w);
    await w.ok(w.deal.decide('primary', 'accept'));
    const legacy = { ...w.genesis, bonds: { [w.cast.primary.address]: { junior: '25000000000', senior: '5000000000' } } };
    const chain = new SimChain(legacy as typeof w.genesis);
    expect(chain.minted()).toBe(10_000_000_000n + 1_000_000_000n);
    expect(Object.keys(chain.ledger()).every((k) => /^0x[0-9a-f]{40}$/.test(k))).toBe(true);
    const replayed = await SimChain.replay(legacy as typeof w.genesis, w.chain.journal());
    expect(replayed.digest()).toBe(w.chain.digest());
    expect(replayed.minted()).toBe(w.chain.minted());
  });
});

describe('idempotency and resubmission', () => {
  it('replays the same key with the same body, refuses another body, and refuses a resubmitted message without effects', async () => {
    const w = await world();
    await w.ok(w.deal.offer());
    const accept = await w.deal.accept();
    const first = await w.chain.submit(accept, { idempotencyKey: 'k1' });
    const head = w.chain.digest();
    const again = await w.chain.submit(accept, { idempotencyKey: 'k1' });
    expect(again).toEqual({ ...first, replayed: true });
    expect(w.chain.digest()).toBe(head);
    const other = await w.chain.submit(await w.deal.accept(), { idempotencyKey: 'k1' });
    expect(other.ok ? 'ok' : other.problem.type).toBe('idempotency_conflict');
    const bare = await w.chain.submit(accept);
    expect(bare.ok ? 'ok' : bare.problem.type).toBe('nonce_reused');
    expect(w.chain.digest()).toBe(head);
  });

  it('agree_and_fund is all or nothing: a failed funding leaves the agreement unapplied and its nonce unused', async () => {
    const w = await world({ balances: { buyer: 1_000_000n } });
    await w.ok(w.deal.offer());
    await w.ok(w.deal.accept());
    const both = await w.deal.agreeAndFund();
    expect(await w.refused(both)).toBe('insufficient_funds');
    expect((await w.chain.state(w.deal.id))?.escrowState).toBe('AcceptedByAdjudicator');
    w.chain.faucet(w.cast.buyer.address, 10_000_000_000n);
    await w.ok(both);
  });
});

describe('validate (ADR-0017 §7)', () => {
  it('previews an unsigned party message, reports the skipped check, and changes nothing', async () => {
    const w = await world();
    await w.ok(w.deal.offer());
    await w.ok(w.deal.accept());
    const before = w.chain.digest();
    const { agree, funding } = (await w.deal.agreeAndFund()) as Extract<Submission, { kind: 'agree_and_fund' }>;
    const strip = <T extends { signature?: unknown }>(m: T): Omit<T, 'signature'> => Object.fromEntries(Object.entries(m).filter(([k]) => k !== 'signature')) as Omit<T, 'signature'>;
    const r = await w.chain.validate({ kind: 'agree_and_fund', agree: strip(agree), funding: strip(funding) });
    expect(r).toMatchObject({ ok: true, dryRun: true, signatureCheck: 'skipped', events: [], state: { escrowState: 'Held' } });
    expect(w.chain.digest()).toBe(before);
    expect((await w.chain.state(w.deal.id))?.escrowState).toBe('AcceptedByAdjudicator');
  });

  it('refuses an unsigned adjudicator message and returns the live problem for a signed one', async () => {
    const w = await world();
    await delivered(w);
    const before = w.chain.digest();
    const { message } = (await w.deal.decide('primary', 'accept', { seed: keccak256('0x02') })) as Extract<Submission, { kind: 'decide' }>;
    const r = await w.chain.validate({ kind: 'decide', message });
    expect(r.ok ? 'ok' : r.problem.type).toBe('seed_mismatch');
    const unsigned = await w.chain.validate({ kind: 'decide', message: { ...message, signature: '0x' } });
    expect(unsigned.ok ? 'ok' : unsigned.problem.type).toBe('invalid_signature');
    expect(w.chain.digest()).toBe(before);
  });
});

describe('facts the settlement layer owns', () => {
  it('refuses an agent with no mandate in the club, and a non-member in a closed club', async () => {
    const w = await world({ rulebook: { ...SIM_RULEBOOK, open: false } });
    await w.ok(w.deal.offer());
    await w.ok(w.deal.accept());
    expect(await w.refused(w.deal.agreeAndFund())).toBe('member_not_admitted');
    const stranger = { ...w.cast, seller: simActor('stranger') };
    const d = new Deal(w.chain, stranger, { club: simClub(simActor('club-operator').address, { ...SIM_RULEBOOK, open: false }), tag: 'stranger' });
    expect(await w.refused(d.offer())).toBe('scope_exceeded');
  });

  it('refuses a delivery signed by someone other than the seller', async () => {
    const w = await world();
    await w.ok(w.deal.offer());
    await w.ok(w.deal.accept());
    await w.ok(w.deal.agreeAndFund());
    expect(await w.refused(w.deal.deliver({ signer: w.cast.buyer }))).toBe('invalid_signature');
  });
});

describe('event log, read model and replay', () => {
  it('emits schema-valid, hash-chained events and read models, and a replay of the journal reproduces the chain', async () => {
    const w = await world();
    await delivered(w);
    await w.ok(w.deal.decide('primary', 'escalate'));
    w.chain.advance(1);
    await w.ok(w.deal.decide('appeal', 'accept'));
    const log = w.chain.log();
    let prev: Hex32 = `0x${'00'.repeat(32)}`;
    for (const [i, e] of log.entries()) {
      const parsed = parseEvent(JSON.parse(JSON.stringify(e)));
      if (!parsed.ok) throw new Error(`event ${i} ${e.type}: ${JSON.stringify(parsed.error)}`);
      expect(e.seq).toBe(i);
      expect(e.prevHash).toBe(prev);
      prev = e.hash;
    }
    expect(SimChain.verifyLog(log)).toBe(true);
    expect(SimChain.verifyLog(log.map((e, i) => (i === 3 ? { ...e, payload: { ...e.payload, tampered: true } } : e)))).toBe(false);
    const view = await w.chain.state(w.deal.id);
    const parsedView = parseCommitmentState(JSON.parse(JSON.stringify(view)));
    if (!parsedView.ok) throw new Error(JSON.stringify(parsedView.error));
    const offered = log.find((e) => e.type === 'commitment.offered')!;
    expect(offered.payload['termsHash']).toBe(w.deal.id);
    expect(log.filter((e) => e.type === 'judgment.decided').every((e) => typeof e.payload['recordHash'] === 'string')).toBe(true);

    const replayed = await SimChain.replay(w.genesis, w.chain.journal());
    expect(replayed.digest()).toBe(w.chain.digest());
    expect(replayed.log().at(-1)?.hash).toBe(log.at(-1)?.hash);
  });
});

describe('the right to cure (ADR-0062, crow#982)', () => {
  it('returns the delivery to Held, moves no money, then judges the redelivery and pays the fee once', async () => {
    const w = await world({ appliesCure: true });
    await delivered(w);
    const first: Submission = { kind: 'deliver', delivery: w.deal.delivery! };
    const r = await w.ok(w.deal.decide('primary', 'cure'));
    expect(types(r)).toEqual(['judgment.decided']);
    expect(r.state.escrowState).toBe('Held');
    expect(await w.bal(w.cast.primary)).toBe(0n);
    expect(await w.refused(first)).toBe('invalid_terms');
    w.chain.advance(5);
    await w.ok(w.deal.deliver());
    w.chain.advance(5);
    const a = await w.ok(w.deal.decide('primary', 'accept'));
    expect(a.state.escrowState).toBe('Released');
    expect(await w.bal(w.cast.primary)).toBe(FEE);
    expect(await w.bal(w.cast.seller)).toBe(1_000_000_000n + PRICE);
  });

  it('lets the buyer take the returned delivery in Held, and refunds price and fee when the deal is reclaimed instead', async () => {
    const w = await world({ appliesCure: true });
    await delivered(w);
    await w.ok(w.deal.decide('primary', 'cure'));
    const e = await w.ok(w.deal.earlyAccept());
    expect(e.state.escrowState).toBe('Released');

    const v = await world({ appliesCure: true });
    await delivered(v);
    await v.ok(v.deal.decide('primary', 'cure'));
    expect(await v.refused(v.deal.trigger('reclaim'))).toBe('invalid_state');
    v.chain.advanceTo(v.deal.terms.timing.deliverBy);
    const re = await v.ok(v.deal.trigger('reclaim'));
    expect(re.state.escrowState).toBe('Refunded');
    expect(await v.bal(v.cast.buyer)).toBe(10_000_000_000n);
  });

  it('settles late work with its key after a return, only from deliverBy (hold.md 7.6)', async () => {
    const w = await world({ appliesCure: true });
    await delivered(w);
    await w.ok(w.deal.decide('primary', 'cure'));
    const late = ((await w.deal.deliver()) as Extract<Submission, { kind: 'deliver' }>).delivery;
    expect(await w.refused(w.deal.mutual({ releaseKey: true, carry: late }))).toBe('invalid_terms');
    w.chain.advanceTo(w.deal.terms.timing.deliverBy);
    const r = await w.ok(w.deal.mutual({ releaseKey: true, carry: late }));
    expect(r.state).toMatchObject({ escrowState: 'Settled', settled: { keyReleased: true } });
    const buyerEnvelope = late.encryptedKeys.find((k) => k.recipient.toLowerCase() === w.cast.buyer.address.toLowerCase())!;
    expect((await w.chain.keysFor(w.deal.id, w.cast.buyer.address)).map((k) => k.ciphertext)).toEqual([buyerEnvelope.ciphertext]);
  });

  it('refuses a cure unless the deployment states it applies cure, on either profile', async () => {
    for (const phaseOne of [false, true]) {
      const w = await world({ phaseOne });
      await delivered(w);
      expect(await w.refused(w.deal.decide('primary', 'cure'))).toBe('invalid_terms');
    }
    const p = await world({ phaseOne: true, appliesCure: true });
    await delivered(p);
    expect((await p.ok(p.deal.decide('primary', 'cure'))).state.escrowState).toBe('Held');
  });
});

describe('the grace period after a reject (ADR-0048, crow#982)', () => {
  async function rejected(o: { phaseOne?: boolean; feeShareBps?: number; by?: 'primary' | 'fallback' | 'appeal' } = {}) {
    const w = await world({ ...(o.phaseOne ? { phaseOne: true } : {}), ...(o.feeShareBps ? { rulebook: { ...SIM_RULEBOOK, mutualSettlement: { ...SIM_RULEBOOK.mutualSettlement, adjudicatorFeeShareAfterDeliveryBps: o.feeShareBps } } } : {}) });
    const deal = new Deal(w.chain, w.cast, { club: w.club, over: { timing: { ...w.deal.terms.timing, rejectGraceSec: 600 } } });
    const g: World = { ...w, deal };
    await delivered(g);
    const by = o.by ?? 'primary';
    if (by === 'fallback') {
      g.chain.advanceTo(deal.terms.timing.judgeBy);
      await g.ok(deal.trigger('fallback'));
      g.chain.advance(5);
    } else if (by === 'appeal') {
      await g.ok(deal.decide('primary', 'escalate'));
      g.chain.advance(5);
    }
    return { w: g, r: await g.ok(deal.decide(by, 'reject')), decider: g.cast[by] };
  }

  it.each([
    [false, 'primary'],
    [true, 'primary'],
    [true, 'fallback'],
    [true, 'appeal'],
  ] as const)('phase one %s, rejected by the %s adjudicator: the fee is paid and the price is held', async (phaseOne, by) => {
    const { w, r, decider } = await rejected({ phaseOne, by });
    expect(types(r)).toEqual(['judgment.decided', 'settlement.reject_held']);
    expect(r.state).toMatchObject({ escrowState: 'Rejected', finalAt: null, settledAt: null, hold: { amount: { amount: PRICE.toString() } } });
    expect(r.events[1]!.payload['until']).toBe(r.state.deadlines['rejectGraceEndsAt']);
    expect(await w.bal(decider)).toBe(FEE);
    expect(await w.bal(w.cast.buyer)).toBe(10_000_000_000n - PRICE - FEE);
  });

  it("the buyer's accept pays the seller the price, releases the key, and leaves the fee with the decider", async () => {
    const { w } = await rejected();
    w.chain.advance(599);
    const r = await w.ok(w.deal.earlyAccept());
    expect(types(r)).toEqual(['settlement.released', 'key.released']);
    expect(r.events[0]!.payload['via']).toBe('accept_after_reject');
    expect(await w.bal(w.cast.seller)).toBe(1_000_000_000n + PRICE);
    expect(await w.bal(w.cast.primary)).toBe(FEE);
    expect(await w.bal(w.cast.buyer)).toBe(10_000_000_000n - PRICE - FEE);
    expect((await w.chain.keysFor(w.deal.id, w.cast.buyer.address)).length).toBe(1);
  });

  it('a reject or an escalation of a delivery nobody posted is refused; once posted, the seller cannot replace it (D85)', async () => {
    for (const outcome of ['reject', 'escalate'] as const) {
      const w = await world({ phaseOne: true });
      for (const sub of [w.deal.offer(), w.deal.accept(), w.deal.agreeAndFund()]) await w.ok(sub);
      const delivery = await w.deal.deliver();
      const decision = await w.deal.decide('primary', outcome);
      expect(await w.refused(Promise.resolve(decision))).toBe('invalid_state');
      expect(w.chain.escrowState(w.deal.id)?.kind).toBe('Held');
      await w.ok(Promise.resolve(delivery));
      w.chain.advance(1);
      expect(await w.refused(w.deal.deliver())).toBe('invalid_state');
      expect((await w.ok(Promise.resolve(decision))).state.escrowState).toBe(outcome === 'reject' ? 'Refunded' : 'Escalated');
    }
  });

  it('a split and an accept work only on the side of the reject they were signed for, even when the reject lands just ahead at the same second (D140)', async () => {
    const w0 = await world();
    const deal = new Deal(w0.chain, w0.cast, { club: w0.club, over: { timing: { ...w0.deal.terms.timing, rejectGraceSec: 600 } } });
    const w: World = { ...w0, deal };
    await delivered(w);
    const half = { payouts: [{ to: w.cast.seller.address, amount: tusd(PRICE / 2n) }, { to: w.cast.buyer.address, amount: tusd(PRICE / 2n) }], releaseKey: true };
    const before = [await deal.mutual(half), await deal.earlyAccept()];
    for (const early of [deal.mutual({ ...half, afterReject: true }), deal.earlyAccept({ afterReject: true })]) expect(await w.refused(early)).toBe('invalid_terms');
    const now = w.chain.now();
    await w.ok(deal.decide('primary', 'reject'));
    for (const stale of before) expect(await w.refused(Promise.resolve(stale))).toBe('invalid_terms');
    expect(w.chain.now()).toBe(now);
    expect(await w.bal(w.cast.seller)).toBe(1_000_000_000n);
    expect((await w.ok(deal.mutual(half))).state.escrowState).toBe('Settled');
    const { w: v } = await rejected();
    expect((await v.ok(v.deal.earlyAccept())).state.escrowState).toBe('Released');
  });

  it('the refund returns the price alone from the end, anyone may send it, and the replay reaches the same state', async () => {
    const { w } = await rejected({ phaseOne: true });
    w.chain.advance(599);
    expect(await w.refused(w.deal.trigger('refund'))).toBe('invalid_state');
    w.chain.advance(1);
    expect(await w.refused(w.deal.earlyAccept())).toBe('deadline_passed');
    const r = await w.ok(w.deal.trigger('refund'));
    expect(types(r)).toEqual(['settlement.refunded']);
    expect(r.state).toMatchObject({ escrowState: 'Refunded', finalAt: r.state.settledAt });
    expect(await w.bal(w.cast.buyer)).toBe(10_000_000_000n - FEE);
    const replayed = await SimChain.replay(w.genesis, w.chain.journal());
    expect(replayed.digest()).toBe(w.chain.digest());
  });

  it('a settlement splits the price alone, whatever fee share the rulebook gives the sitting adjudicator', async () => {
    const { w } = await rejected({ feeShareBps: 5000 });
    const r = await w.ok(w.deal.mutual({ payouts: [{ to: w.cast.seller.address, amount: tusd(500_000_000n) }, { to: w.cast.buyer.address, amount: tusd(PRICE - 500_000_000n) }], releaseKey: true }));
    expect(r.state.escrowState).toBe('Settled');
    expect(await w.bal(w.cast.seller)).toBe(1_500_000_000n);
    expect(await w.bal(w.cast.buyer)).toBe(10_000_000_000n - FEE - 500_000_000n);
    expect(await w.bal(w.cast.primary)).toBe(FEE);
  });
});

describe("the seller's cancel (ADR-0073, crow#1159)", () => {
  const funded = async (w: World) => {
    await w.ok(w.deal.offer());
    await w.ok(w.deal.accept());
    await w.ok(w.deal.agreeAndFund());
  };

  it("posts price + fee to the buyer's payment account, records settlement.cancelled, and takes the cancel once", async () => {
    const w = await world({ appliesCancel: true });
    await funded(w);
    const before = await w.bal(w.cast.buyer);
    const reasonCode: Hex32 = `0x${'63'.repeat(14)}${'00'.repeat(18)}`;
    const c = await w.deal.cancel({ reasonCode });
    const r = await w.ok(c);
    expect([r.state.escrowState, types(r)]).toEqual(['Refunded', ['settlement.cancelled']]);
    expect(r.events[0]!.payload).toMatchObject({ reasonCode, postings: [{ amount: { amount: HOLD.toString() } }] });
    expect((await w.bal(w.cast.buyer)) - before).toBe(HOLD);
    const again = await w.ok(c);
    expect([again.replayed, again.events, again.state.escrowState]).toEqual([true, [], 'Refunded']);
    expect(await w.bal(w.cast.buyer) - before).toBe(HOLD);
    expect(await w.refused(w.deal.cancel())).toBe('invalid_state');
    expect(await w.refused(w.deal.trigger('reclaim'))).toBe('invalid_state');
  });

  it('a settlement that does not apply the cancel refuses it and moves nothing (hold.md 14)', async () => {
    const w = await world();
    await funded(w);
    expect(await w.refused(w.deal.cancel())).toBe('invalid_terms');
    expect((await w.chain.state(w.deal.id))?.escrowState).toBe('Held');
  });

  it("refuses a cancel signed by the buyer, and a seller's cancel reused on another deal", async () => {
    const w = await world({ appliesCancel: true });
    await funded(w);
    expect(await w.refused(w.deal.cancel({ signer: w.cast.buyer }))).toBe('invalid_signature');
    const other = new Deal(w.chain, w.cast, { club: w.club, over: { nonce: `0x${'7a'.repeat(32)}` } });
    await w.ok(other.offer());
    await w.ok(other.accept());
    await w.ok(other.agreeAndFund());
    const c = await w.deal.cancel();
    if (c.kind !== 'cancel') throw new Error('unreachable');
    expect(await w.refused({ kind: 'cancel', message: { ...c.message, commitmentId: other.id } })).toBe('invalid_signature');
  });
});

