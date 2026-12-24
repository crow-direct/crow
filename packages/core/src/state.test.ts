import { readFileSync } from 'node:fs';
import { keccak256, stringToBytes, type Hex } from 'viem';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { DRAND_QUICKNET, DRAND_QUICKNET_CHAIN_HASH, roundAfter } from './beacon.js';
import { rulebookHash } from './canonical.js';
import { NO_SEALED_KEY, commitmentId, committedKeyOf, deliveryHash, holdbackDomain, messageDigest, sealedKeyHash, termsOf } from './eip712.js';
import type { TokenAmount } from './money/index.js';
import { parseClub, parseCommitment, parseDelivery, parseMessage } from './parse.js';
import { PROBLEM_TYPES, type ProblemType } from './problem.js';
import { APPEAL_WINDOW_PROBLEM, CANCEL_AFTER_DELIVERY, CANCEL_LATE, CANCEL_NOT_APPLIED, CURE_NOT_APPLIED, DELIVERY_RETURNED, ENDED_BY_REJECT, HOLD_TOO_LARGE_PROBLEM, REJECT_FIRST, ZERO_SEED, MAX_HOLD, NO_PARTY_APPEAL, beaconRoundFor, WRONG_KEY, offer, panelSeed, postedDeliveryHash, step, type EscrowEvent, type EscrowState, type OfferInput, type SettlementProfile } from './state.js';
import type { AdjudicatorAcceptance, Agree, Cancel, Commitment, CommitmentTerms, Decision, Delivery, EarlyAccept, FundingAuthorization, MutualSettlement, Rulebook, Scope, Timestamp } from './types.js';

function load(file: string): unknown {
  return JSON.parse(readFileSync(new URL(`../../../spec/examples/${file}`, import.meta.url), 'utf8'));
}
const parsedCommitment = parseCommitment(load('commitment.example.json'));
const parsedClub = parseClub(load('club.example.json'));
if (!parsedCommitment.ok || !parsedClub.ok) throw new Error('examples must parse');
const exampleCommitment = parsedCommitment.value;

const SIG: Hex = `0x${'ab'.repeat(65)}`;
const ZERO32: Hex = `0x${'00'.repeat(32)}`;
const tusd = (amount: string): TokenAmount => ({ token: 'tUSD', amount: amount as TokenAmount['amount'] });

const rulebook = parsedClub.value.rulebook;
function commitmentFor(rb: Rulebook, patch: Partial<CommitmentTerms> = {}): Commitment {
  const base = termsOf(exampleCommitment);
  const t = { ...base, buyerPaymentAddress: base.buyer, sellerPayoutAddress: base.seller, ...patch, rulebookHash: rulebookHash(rb) };
  return { ...t, id: commitmentId(t), signatures: { seller: SIG } };
}
const commitment = commitmentFor(rulebook);
const terms = termsOf(commitment);
const id = commitment.id;
const withRulebook = (rb: Rulebook, patch: Partial<CommitmentTerms> = {}): Partial<OfferInput> => ({ rulebook: rb, commitment: commitmentFor(rb, patch) });
const { buyer, seller } = terms;
const { adjudicator: primary, fallbackAdjudicator: fallback, appealAdjudicator: appealAdj, policyHash, registryHash } = terms.adjudication;
const seed: Hex = `0x${'5e'.repeat(32)}`;
const far = '2027-01-01T00:00:00Z';

const T = {
  offer: '2026-10-30T10:00:00Z',
  accept: '2026-10-30T10:05:00Z',
  agree: '2026-10-30T10:06:00Z',
  fund: '2026-10-30T10:07:00Z',
  offerExpiry: '2026-10-30T10:15:00Z',
  fundBy: '2026-10-30T10:30:00Z',
  deliver: '2026-11-01T09:00:00Z',
  deliverBy: '2026-11-01T10:00:00Z',
  decide: '2026-11-01T10:01:00Z',
  judgeBy: '2026-11-01T10:02:00Z',
  fallbackDecide: '2026-11-01T10:03:00Z',
  fallbackBy: '2026-11-01T10:04:00Z',
  afterDecide: '2026-11-01T10:05:00Z',
};

const scope = (roles: Scope['roles'], over: Partial<Scope> = {}): Scope => ({
  roles,
  maxPerCommitment: tusd('5000000000'),
  maxDaily: tusd('9000000000'),
  expiresAt: far,
  ...over,
});

const offerInput = (over: Partial<OfferInput> = {}): OfferInput => ({
  commitment,
  at: T.offer,
  sellerScope: scope(['seller']),
  rulebook,
  nonceUsed: false,
  ...over,
});

const acceptance = (over: Partial<AdjudicatorAcceptance> = {}): AdjudicatorAcceptance => ({
  type: 'AdjudicatorAcceptance',
  commitmentId: id,
  adjudicator: primary,
  seedCommitment: keccak256(seed),
  policyHash,
  registryHash,
  fee: terms.adjudication.fee,
  bondReserved: tusd('0'),
  nonce: ZERO32,
  expiresAt: T.offerExpiry,
  signature: SIG,
  ...over,
});

const BUYER_KEY = { scheme: 'x25519-xsalsa20poly1305' as const, ciphertext: 'a2V5' };

const delivery = (over: Partial<Delivery> = {}): Delivery => ({
  commitmentId: id,
  attempt: 1,
  ciphertext: { uri: 'file:///store/x', sha256: `sha256:${'a'.repeat(64)}`, bytes: 100, cipher: 'aes-256-gcm' },
  plaintextSha256: `sha256:${'b'.repeat(64)}`,
  plaintextMime: 'text/csv',
  encryptedKeys: [primary, fallback, appealAdj, buyer].map((recipient) => ({ recipient, scheme: 'x25519-xsalsa20poly1305' as const, ciphertext: 'a2V5' })),
  buyerSealedKeyHash: sealedKeyHash(buyer, BUYER_KEY),
  proofs: [],
  submittedAt: T.deliver,
  signature: SIG,
  ...over,
});

const DH = deliveryHash(delivery());
const OTHER_DH = deliveryHash(delivery({ ciphertext: { uri: 'file:///store/y', sha256: `sha256:${'c'.repeat(64)}`, bytes: 100, cipher: 'aes-256-gcm' } }));

const decision = (role: Decision['role'], outcome: Decision['outcome'], over: Partial<Decision> = {}): Decision => ({
  type: 'Decision',
  commitmentId: id,
  attempt: 1,
  deliveryHash: DH,
  adjudicator: role === 'primary' ? primary : role === 'fallback' ? fallback : appealAdj,
  role,
  outcome,
  seed,
  ...(outcome === 'accept' ? { keyForBuyer: BUYER_KEY } : {}),
  policyHash,
  registryHash,
  judgmentRecordHash: `0x${'d0'.repeat(32)}`,
  nonce: ZERO32,
  expiresAt: far,
  signature: SIG,
  ...over,
});

const split = (toSeller: string, toBuyer: string) =>
  [
    { to: seller, amount: tusd(toSeller) },
    { to: buyer, amount: tusd(toBuyer) },
  ].filter((p) => p.amount.amount !== '0');
const outsider: Hex = '0x00000000000000000000000000000000000000ab';

const ev = {
  accept: (over: Partial<AdjudicatorAcceptance> = {}, at = T.accept): EscrowEvent => ({
    type: 'adjudicator_accept',
    at,
    message: acceptance(over),
  }),
  agree: (at = T.agree, over: { buyerScope?: Scope; spentToday?: TokenAmount; memberAdmitted?: boolean; commitmentId?: Hex; message?: Partial<Agree> } = {}): EscrowEvent => ({
    type: 'agree',
    at,
    message: { type: 'Agree', commitmentId: over.commitmentId ?? id, buyer, nonce: ZERO32, expiresAt: far, signature: SIG, ...over.message },
    buyerScope: over.buyerScope ?? scope(['buyer']),
    spentToday: over.spentToday ?? tusd('0'),
    memberAdmitted: over.memberAdmitted ?? true,
  }),
  fund: (at = T.fund, over: { from?: Hex; value?: string; balance?: TokenAmount; gasBuffer?: TokenAmount; buyerScope?: Scope; message?: Partial<FundingAuthorization> } = {}): EscrowEvent => ({
    type: 'fund',
    at,
    message: {
      type: 'FundingAuthorization',
      scheme: 'erc3009',
      commitmentId: id,
      from: over.from ?? buyer,
      value: over.value ?? '2050000000',
      token: 'tUSD',
      validAfter: T.offer,
      validBefore: T.fundBy,
      nonce: ZERO32,
      expiresAt: T.fundBy,
      signature: SIG,
      ...over.message,
    },
    buyerScope: over.buyerScope ?? scope(['buyer']),
    balance: over.balance ?? tusd('3000000000'),
    gasBuffer: over.gasBuffer ?? tusd('1000000'),
  }),
  deliver: (at = T.deliver, over: Partial<Delivery> = {}): EscrowEvent => ({ type: 'deliver', at, delivery: delivery(over) }),
  earlyAccept: (at = T.decide, by: Hex = buyer, over: Partial<EarlyAccept> = {}): EscrowEvent => ({
    type: 'early_accept',
    at,
    message: { type: 'EarlyAccept', commitmentId: id, buyer: by, attempt: 1, deliveryHash: DH, afterReject: false, nonce: ZERO32, expiresAt: far, signature: SIG, ...over },
  }),
  decide: (role: Decision['role'], outcome: Decision['outcome'], at: string, over: Partial<Decision> = {}): EscrowEvent => ({
    type: 'decide',
    at,
    message: decision(role, outcome, over),
  }),
  mutual: (at: string, over: Partial<MutualSettlement> = {}, rule: { allowed: boolean; payoutsTo: 'parties' | 'any' } = { allowed: true, payoutsTo: 'parties' }): EscrowEvent => ({
    type: 'mutual_settle',
    at,
    message: {
      type: 'MutualSettlement',
      commitmentId: id,
      deliveryHash: null,
      payouts: split('1400000000', '600000000'),
      releaseKey: false,
      afterReject: false,
      nonce: ZERO32,
      expiresAt: far,
      buyerSignature: SIG,
      sellerSignature: SIG,
      ...over,
    },
    rule,
  }),
  cancel: (at: string, over: Partial<Cancel> = {}): EscrowEvent => ({
    type: 'cancel',
    at,
    message: { type: 'Cancel', commitmentId: id, seller, nonce: ZERO32, expiresAt: far, signature: SIG, ...over },
  }),
  at: (type: 'reclaim' | 'trigger_fallback' | 'trigger_default' | 'expire' | 'apply_default_outcome' | 'trigger_refund', at: string): EscrowEvent => ({ type, at }),
};

const testBeacon = (round: number): Hex => keccak256(`0x${round.toString(16).padStart(16, '0')}`);
const secondsOf = (ts: string): number => Math.floor(Date.parse(ts) / 1000);

function fill(s: EscrowState, e: EscrowEvent): EscrowEvent {
  if (e.type !== 'decide' || e.beacon !== undefined || e.message.role === 'primary' || e.message.seed !== seed) return e;
  const round = beaconRoundFor(s, e.message.role);
  if (round === null) return e;
  const value = testBeacon(round);
  return { ...e, beacon: { round, value }, message: { ...e.message, seed: panelSeed(e.message.commitmentId, e.message.role, e.message.attempt, value) } };
}
const stepF = (s: EscrowState, e: EscrowEvent) => step(s, fill(s, e));

function offered(): EscrowState {
  const start = offer(offerInput());
  if (!start.ok) throw new Error(`offer failed: ${start.error.detail}`);
  return start.value;
}

const keyed = (s: EscrowState, release: 'on_decision' | 'on_decision_and_key' = 'on_decision_and_key'): EscrowState => ({ ...s, terms: { ...s.terms, settlement: { ...s.terms.settlement, release } } }) as EscrowState;

function run(events: EscrowEvent[], from: EscrowState = offered()): EscrowState {
  let s = from;
  for (const e of events) {
    const r = stepF(s, e);
    if (!r.ok) throw new Error(`setup step ${e.type} failed in ${s.kind}: ${r.error.type} ${r.error.detail}`);
    s = r.value;
  }
  return s;
}

const toAccepted = [ev.accept()];
const toAgreed = [...toAccepted, ev.agree()];
const toHeld = [...toAgreed, ev.fund()];
const toDelivered = [...toHeld, ev.deliver()];
const toFallback = [...toDelivered, ev.at('trigger_fallback', T.judgeBy)];
const toEscalated = [...toDelivered, ev.decide('primary', 'escalate', T.decide)];
const escalatedAt = '2026-11-01T10:01:00Z';
const escalationDecideBy = '2026-11-01T10:06:00Z';
const toReleased = [...toDelivered, ev.decide('primary', 'accept', T.decide)];
const toRefunded = [...toDelivered, ev.decide('primary', 'reject', T.decide)];
const toDefaulted = [...toFallback, ev.at('trigger_default', T.fallbackBy)];
const GRACE = 600;
const graced = (s: EscrowState, rejectGraceSec = GRACE): EscrowState => ({ ...s, terms: { ...s.terms, timing: { ...s.terms.timing, rejectGraceSec } } });
const rejectedState = () => run([ev.decide('primary', 'reject', T.decide)], graced(run(toDelivered)));

describe('offer', () => {
  it('opens an Offered commitment', () => {
    expect(offer(offerInput())).toMatchObject({ ok: true, value: { kind: 'Offered', id } });
  });

  it.each<[string, Partial<OfferInput>, ProblemType]>([
    ['an ID that is not the terms hash', { commitment: { ...commitment, id: ZERO32 } }, 'invalid_terms'],
    ['an unknown rulebook', { rulebook: null }, 'rulebook_unknown'],
    ['a used nonce', { nonceUsed: true }, 'nonce_reused'],
    ['a scope without the seller role', { sellerScope: scope(['buyer']) }, 'scope_exceeded'],
    ['a price above the seller cap', { sellerScope: scope(['seller'], { maxPerCommitment: tusd('1') }) }, 'scope_exceeded'],
    ['an expired seller mandate', { sellerScope: scope(['seller'], { expiresAt: T.offer }) }, 'mandate_expired'],
    ['an offer after its expiry', { at: T.offerExpiry }, 'deadline_passed'],
    ['timing below the rulebook minimum', withRulebook({ ...rulebook, minWindowsSec: { ...rulebook.minWindowsSec, judge: 121 } }), 'invalid_terms'],
    ['a settlement mode the rulebook does not allow', withRulebook({ ...rulebook, allowedSettlementModes: ['settle_after_window'] }), 'invalid_terms'],
    ['a token the rulebook does not allow', withRulebook({ ...rulebook, allowedTokens: ['tEUR'] }), 'invalid_terms'],
    ['maxSubmissions above the rulebook maximum', withRulebook({ ...rulebook, maxSubmissions: 0 }), 'invalid_terms'],
    ['a fee in another allowed token', withRulebook({ ...rulebook, allowedTokens: ['tUSD', 'tEUR'] }, { adjudication: { ...exampleCommitment.adjudication, fee: { token: 'tEUR', amount: '50000000' as TokenAmount['amount'] } } }), 'invalid_terms'],
    ['an unparseable offer time', { at: 'not a time' }, 'invalid_terms'],
    ['a seller cap in another token', { sellerScope: scope(['seller'], { maxPerCommitment: { token: 'tEUR', amount: '5000000000' as TokenAmount['amount'] } }) }, 'invalid_terms'],
    ['a rulebook whose hash is not the one the terms bind', { rulebook: { ...rulebook, appealBondRateBps: 600 } }, 'rulebook_unknown'],
    [
      'optimistic mode in Phase 1, even when the rulebook allows it',
      withRulebook(
        { ...rulebook, allowedSettlementModes: ['guaranteed_on_decision', 'optimistic'] },
        {
          settlement: { mode: 'optimistic', token: 'tUSD', release: 'on_decision' } as never,
          timing: { ...exampleCommitment.timing, disputeBy: '2026-11-06T17:00:00Z', disputeJudgeSec: 86400, disputeFallbackSec: 86400 } as never,
        },
      ),
      'invalid_terms',
    ],
    ['a private disclosure level in Phase 1', withRulebook(rulebook, { disclosure: { level: 'private' } as never }), 'invalid_terms'],
  ])('refuses %s', (_name, over, type) => {
    expect(offer(offerInput(over))).toMatchObject({ ok: false, error: { type } });
  });

  const zero = (amount: string) => ({ token: 'tUSD', amount }) as TokenAmount;
  const phaseOne = (patch: Partial<CommitmentTerms>, rb: Rulebook = rulebook): OfferInput => offerInput({ ...withRulebook(rb, { timing: exampleCommitment.timing, ...patch }), profile: 'phase_one' });
  it.each<[string, OfferInput, RegExp]>([
    ['price and fee both 0, the deal holding nothing', phaseOne({ price: zero('0'), adjudication: { ...exampleCommitment.adjudication, fee: zero('0') } }), /both 0.*ZeroAmount/],
    ['an escalation window of 0', phaseOne({ timing: { ...exampleCommitment.timing, appealDecideSec: 0 } }, { ...rulebook, minWindowsSec: { ...rulebook.minWindowsSec, appealDecide: 0 } }), /appealDecideSec must be at least 1/],
    ['maxSubmissions other than 1', phaseOne({ timing: { ...exampleCommitment.timing, maxSubmissions: 2 as never } }, { ...rulebook, maxSubmissions: 3 }), /take one delivery/],
  ])('phase one refuses %s', (_name, input, detail) => {
    const r = offer(input);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.type).toBe('invalid_terms');
      expect(r.error.detail).toMatch(detail);
    }
  });

  it.each<[number, SettlementProfile]>([
    [1, 'phase_one'],
    [300, 'phase_one'],
    [2 ** 32, 'phase_one'],
    [1, 'full'],
    [300, 'full'],
    [2 ** 32, 'full'],
  ])('refuses an appeal window of %i s with APPEAL_WINDOW_PROBLEM on the %s profile (crow-spec ADR-0072)', (sec, profile) => {
    const r = offer({ ...phaseOne({ timing: { ...exampleCommitment.timing, appealWindowSec: sec } }), profile });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatchObject({ type: 'invalid_terms', detail: APPEAL_WINDOW_PROBLEM });
  });

  it.each<SettlementProfile>(['phase_one', 'full'])('the %s profile takes an appeal window of 0 under a rulebook whose minimum is 300 s', (profile) => {
    const strict = { ...rulebook, minWindowsSec: { ...rulebook.minWindowsSec, appealWindow: 300 } };
    expect(offer({ ...phaseOne({ timing: { ...exampleCommitment.timing, appealWindowSec: 0 } }, strict), profile }).ok).toBe(true);
  });

  describe('the bounds core and the contract share (T-380)', () => {
    const fee = BigInt(exampleCommitment.adjudication.fee.amount);
    const priced = (hold: bigint) => phaseOne({ price: zero((hold - fee).toString()) });
    const wide = { ...scope(['seller']), maxPerCommitment: zero((2n ** 256n - 1n).toString()), maxDaily: zero((2n ** 256n - 1n).toString()) };
    it('phase one takes a hold of 2^120 − 1 and refuses 2^120 with HOLD_TOO_LARGE_PROBLEM; the full protocol takes both', () => {
      expect(offer({ ...priced(MAX_HOLD), sellerScope: wide })).toMatchObject({ ok: true });
      expect(offer({ ...priced(MAX_HOLD + 1n), sellerScope: wide })).toMatchObject({ ok: false, error: { type: 'invalid_terms', detail: HOLD_TOO_LARGE_PROBLEM } });
      expect(offer({ ...priced(MAX_HOLD + 1n), sellerScope: wide, profile: 'full' }).ok).toBe(true);
    });
    const parsed = (timing: Partial<CommitmentTerms['timing']>) => {
      const json = structuredClone(exampleCommitment) as unknown as { timing: Record<string, unknown> };
      Object.assign(json.timing, timing);
      return parseCommitment(json);
    };
    it('parses an escalation window of 2^32 − 1 s and refuses 2^32 s', () => {
      expect(parsed({ appealDecideSec: 2 ** 32 - 1 }).ok).toBe(true);
      expect(parsed({ appealDecideSec: 2 ** 32 })).toMatchObject({ ok: false, error: { type: 'invalid_terms' } });
    });
    it('parses a fallbackBy at the last RFC 3339 instant, 253,402,387,139 s, and refuses a later year', () => {
      expect(parsed({ fallbackBy: '9999-12-31T23:59:59-23:59' }).ok).toBe(true);
      expect(Date.parse('9999-12-31T23:59:59-23:59') / 1000).toBe(253_402_387_139);
      expect(parsed({ fallbackBy: '9999-12-31T23:59:59-00:01' }).ok).toBe(true);
      expect(parsed({ fallbackBy: '9999-12-31T23:59:59Z' }).ok).toBe(true);
      expect(parsed({ fallbackBy: '+010000-01-01T00:00:00Z' })).toMatchObject({ ok: false, error: { type: 'invalid_terms' } });
      expect(parsed({ fallbackBy: '10000-01-01T00:00:00Z' })).toMatchObject({ ok: false, error: { type: 'invalid_terms' } });
    });
  });

  it('phase one takes a zero price with a fee above 0, and the full protocol takes a deal that holds nothing', () => {
    expect(offer(phaseOne({ price: zero('0') })).ok).toBe(true);
    const nothing = { price: zero('0'), adjudication: { ...exampleCommitment.adjudication, fee: zero('0') } };
    expect(offer(offerInput(withRulebook(rulebook, nothing))).ok).toBe(true);
  });
});

type Legal = [name: string, path: EscrowEvent[], event: EscrowEvent, to: EscrowState['kind']];

const legal: Legal[] = [
  ['Offered -> AcceptedByAdjudicator (primary accepts)', [], ev.accept(), 'AcceptedByAdjudicator'],
  ['Offered -> Expired (offer expiry)', [], ev.at('expire', T.offerExpiry), 'Expired'],
  ['AcceptedByAdjudicator -> Agreed (buyer signs)', toAccepted, ev.agree(), 'Agreed'],
  ['AcceptedByAdjudicator -> Expired (offer expiry)', toAccepted, ev.at('expire', T.offerExpiry), 'Expired'],
  ['Agreed -> Held (fund)', toAgreed, ev.fund(), 'Held'],
  ['Agreed -> Expired (fund deadline)', toAgreed, ev.at('expire', T.fundBy), 'Expired'],
  ['Held -> Delivered (seller delivers)', toHeld, ev.deliver(), 'Delivered'],
  ['Held -> Refunded (reclaim after deliverBy)', toHeld, ev.at('reclaim', T.deliverBy), 'Refunded'],
  ['Delivered -> Released (buyer accepts early)', toDelivered, ev.earlyAccept(), 'Released'],
  ['Delivered -> Released (primary accepts)', toDelivered, ev.decide('primary', 'accept', T.decide), 'Released'],
  ['Delivered -> Refunded (primary rejects)', toDelivered, ev.decide('primary', 'reject', T.decide), 'Refunded'],
  ['Delivered -> Escalated (primary escalates)', toDelivered, ev.decide('primary', 'escalate', T.decide), 'Escalated'],
  ['Delivered -> FallbackJudging (judgeBy passed)', toDelivered, ev.at('trigger_fallback', T.judgeBy), 'FallbackJudging'],
  ['FallbackJudging -> Released (fallback accepts)', toFallback, ev.decide('fallback', 'accept', T.fallbackDecide), 'Released'],
  ['FallbackJudging -> Refunded (fallback rejects)', toFallback, ev.decide('fallback', 'reject', T.fallbackDecide), 'Refunded'],
  ['FallbackJudging -> Escalated (fallback escalates)', toFallback, ev.decide('fallback', 'escalate', T.fallbackDecide), 'Escalated'],
  ['FallbackJudging -> Defaulted (fallbackBy passed)', toFallback, ev.at('trigger_default', T.fallbackBy), 'Defaulted'],
  ['Escalated -> Released (appeal adjudicator accepts)', toEscalated, ev.decide('appeal', 'accept', T.fallbackDecide), 'Released'],
  ['Escalated -> Refunded (appeal adjudicator rejects)', toEscalated, ev.decide('appeal', 'reject', T.fallbackDecide), 'Refunded'],
  ['Escalated -> Defaulted (appealDecideBy passed)', toEscalated, ev.at('trigger_default', escalationDecideBy), 'Defaulted'],
  ['Defaulted -> Refunded (default outcome)', toDefaulted, ev.at('apply_default_outcome', T.fallbackBy), 'Refunded'],
];

describe('legal transitions', () => {
  it.each(legal)('%s', (_name, path, event, to) => {
    const r = stepF(run(path), event);
    if (!r.ok) throw new Error(`${r.error.type}: ${r.error.detail}`);
    expect(r.value.kind).toBe(to);
  });

  it.each([
    ['FallbackJudging', toDefaulted],
    ['Escalated', [...toEscalated, ev.at('trigger_default', escalationDecideBy)]],
  ] as const)('records that the default came from %s through to the refund', (from, path) => {
    const r = stepF(run([...path]), ev.at('apply_default_outcome', far));
    if (!r.ok) throw new Error(r.error.detail);
    expect(r.value.kind === 'Refunded' && r.value.via).toEqual({ kind: 'default_outcome', from });
  });

  it('refuses to fund when price plus fee overflows uint256', () => {
    const MAX = tusd((2n ** 256n - 1n).toString());
    const huge = commitmentFor(rulebook, { price: MAX });
    const big = scope(['seller', 'buyer'], { maxPerCommitment: MAX, maxDaily: MAX });
    const start = offer(offerInput({ commitment: huge, sellerScope: big }));
    if (!start.ok) throw new Error(start.error.detail);
    const hid = huge.id;
    const events: EscrowEvent[] = [
      { type: 'adjudicator_accept', at: T.accept, message: acceptance({ commitmentId: hid }) },
      { type: 'agree', at: T.agree, message: { type: 'Agree', commitmentId: hid, buyer, nonce: ZERO32, expiresAt: far, signature: SIG }, buyerScope: big, spentToday: tusd('0'), memberAdmitted: true },
    ];
    let s: EscrowState = start.value;
    for (const e of events) {
      const r = step(s, e);
      if (!r.ok) throw new Error(r.error.detail);
      s = r.value;
    }
    const f = ev.fund(T.fund, { buyerScope: big, message: { commitmentId: hid } });
    expect(step(s, f)).toMatchObject({ ok: false, error: { type: 'invalid_terms' } });
  });

  it('records the hold as price plus fee', () => {
    const s = run(toHeld);
    expect(s.kind === 'Held' && s.hold.amount).toEqual(tusd('2050000000'));
  });

  it.each<SettlementProfile>(['full', 'phase_one'])('a first-instance decision is final at once on the %s profile: the next decision is refused (crow-spec ADR-0072)', (profile) => {
    for (const path of [toReleased, toRefunded]) {
      const s = run(path);
      expect(s.kind === 'Released' || s.kind === 'Refunded' ? s.via : null).toEqual({ kind: 'first_instance', role: 'primary', decision: decision('primary', path === toReleased ? 'accept' : 'reject'), delivery: delivery() });
      expect(step(s, ev.decide('appeal', 'reject', T.afterDecide), profile)).toMatchObject({ ok: false, error: { type: 'invalid_state', detail: NO_PARTY_APPEAL } });
    }
  });

  it('gives an escalated case appealDecideSec from the escalation', () => {
    const s = run(toEscalated);
    expect(s.kind === 'Escalated' && s.escalation).toEqual({ by: 'primary', at: escalatedAt, appealDecideBy: escalationDecideBy.replace('Z', '.000Z') });
  });
});

type Illegal = [name: string, path: EscrowEvent[], event: EscrowEvent, problem: ProblemType];

const illegal: Illegal[] = [
  ['buyer agrees before the adjudicator accepts', [], ev.agree(), 'acceptance_missing'],
  ['funding an offer', [], ev.fund(), 'invalid_state'],
  ['funding before the buyer agrees', toAccepted, ev.fund(), 'invalid_state'],
  ['acceptance under another policy', [], ev.accept({ policyHash: ZERO32 }), 'policy_mismatch'],
  ['acceptance under another registry', [], ev.accept({ registryHash: ZERO32 }), 'registry_mismatch'],
  ['acceptance with another fee', [], ev.accept({ fee: tusd('1') }), 'acceptance_mismatch'],
  ['acceptance for another commitment', [], ev.accept({ commitmentId: ZERO32 }), 'acceptance_mismatch'],
  ['acceptance by the fallback adjudicator', [], ev.accept({ adjudicator: fallback }), 'not_your_turn'],
  ['acceptance reserving a bond of one base unit, where no bond exists', [], ev.accept({ bondReserved: tusd('1') }), 'acceptance_mismatch'],
  ['acceptance reserving the price as a bond, where no bond exists', [], ev.accept({ bondReserved: terms.price }), 'acceptance_mismatch'],
  ['agreement to other terms', toAccepted, ev.agree(T.agree, { commitmentId: ZERO32 }), 'invalid_terms'],
  ['agreement without the buyer role', toAccepted, ev.agree(T.agree, { buyerScope: scope(['seller']) }), 'scope_exceeded'],
  ['agreement above the daily cap', toAccepted, ev.agree(T.agree, { spentToday: tusd('7000000001') }), 'scope_exceeded'],
  ['agreement under an expired mandate', toAccepted, ev.agree(T.agree, { buyerScope: scope(['buyer'], { expiresAt: T.agree }) }), 'mandate_expired'],
  ['agreement by a non-member', toAccepted, ev.agree(T.agree, { memberAdmitted: false }), 'member_not_admitted'],
  ['agreement after offer expiry', toAccepted, ev.agree(T.offerExpiry), 'deadline_passed'],
  ['funding below price plus fee', toAgreed, ev.fund(T.fund, { value: '2049999999' }), 'insufficient_funds'],
  ['funding without the gas buffer', toAgreed, ev.fund(T.fund, { balance: tusd('2050000000') }), 'insufficient_funds'],
  ['funding from someone other than the buyer', toAgreed, ev.fund(T.fund, { from: seller }), 'invalid_signature'],
  ['delivery after deliverBy', toHeld, ev.deliver(T.deliverBy), 'deadline_passed'],
  ['a second submission (maxSubmissions = 1)', toHeld, ev.deliver(T.deliver, { attempt: 2 }), 'submission_limit_reached'],
  ['delivery without a key for the fallback adjudicator', toHeld, ev.deliver(T.deliver, { encryptedKeys: delivery().encryptedKeys.filter((k) => k.recipient !== fallback) }), 'invalid_terms'],
  ['delivery for another commitment', toHeld, ev.deliver(T.deliver, { commitmentId: ZERO32 }), 'invalid_terms'],
  ['reclaim before deliverBy', toHeld, ev.at('reclaim', T.deliver), 'invalid_state'],
  ['reclaim after delivery', toDelivered, ev.at('reclaim', T.deliverBy), 'invalid_state'],
  ['a second delivery', toDelivered, ev.deliver(), 'invalid_state'],
  ['early acceptance before delivery', toHeld, ev.earlyAccept(), 'invalid_state'],
  ['early acceptance by the seller', toDelivered, ev.earlyAccept(T.decide, seller), 'invalid_signature'],
  ['early acceptance during fallback judging', toFallback, ev.earlyAccept(T.fallbackDecide), 'invalid_state'],
  ['the fallback deciding before judgeBy', toDelivered, ev.decide('fallback', 'accept', T.decide), 'not_your_turn'],
  ['an impostor signing as primary', toDelivered, ev.decide('primary', 'accept', T.decide, { adjudicator: seller }), 'not_your_turn'],
  ['the primary deciding at judgeBy', toDelivered, ev.decide('primary', 'accept', T.judgeBy), 'deadline_passed'],
  ['a seed that does not hash to the seed commitment', toDelivered, ev.decide('primary', 'accept', T.decide, { seed: ZERO32 }), 'seed_mismatch'],
  ['a decision under another policy', toDelivered, ev.decide('primary', 'accept', T.decide, { policyHash: ZERO32 }), 'policy_mismatch'],
  ['a decision under another registry', toDelivered, ev.decide('primary', 'accept', T.decide, { registryHash: ZERO32 }), 'registry_mismatch'],
  ['a decision on another attempt', toDelivered, ev.decide('primary', 'accept', T.decide, { attempt: 2 }), 'invalid_terms'],
  ['an expired decision message', toDelivered, ev.decide('primary', 'accept', T.decide, { expiresAt: T.deliver }), 'deadline_passed'],
  ['the primary deciding after fallback started', toFallback, ev.decide('primary', 'accept', T.fallbackDecide), 'not_your_turn'],
  ['the fallback deciding at fallbackBy', toFallback, ev.decide('fallback', 'accept', T.fallbackBy), 'deadline_passed'],
  ['the appeal adjudicator escalating again', toEscalated, ev.decide('appeal', 'escalate', T.fallbackDecide), 'invalid_terms'],
  ['the appeal adjudicator deciding an escalation late', toEscalated, ev.decide('appeal', 'accept', escalationDecideBy), 'deadline_passed'],
  ['a decision before any delivery', toHeld, ev.decide('primary', 'accept', T.deliver), 'invalid_state'],
  ['fallback before judgeBy', toDelivered, ev.at('trigger_fallback', T.decide), 'invalid_state'],
  ['default before fallbackBy', toFallback, ev.at('trigger_default', T.fallbackDecide), 'invalid_state'],
  ['default of an escalation before appealDecideBy', toEscalated, ev.at('trigger_default', T.fallbackDecide), 'invalid_state'],
  ['expiring a held commitment', toHeld, ev.at('expire', T.deliverBy), 'invalid_state'],
  ['expiring an offer early', [], ev.at('expire', T.accept), 'invalid_state'],
  ['expiring an agreed commitment before fundBy', toAgreed, ev.at('expire', T.offerExpiry), 'invalid_state'],
  ['applying a default outcome without a default', toFallback, ev.at('apply_default_outcome', T.fallbackBy), 'invalid_state'],
  ['a second decision after a decision reached through escalation', [...toEscalated, ev.decide('appeal', 'accept', T.fallbackDecide)], ev.decide('appeal', 'reject', T.afterDecide), 'invalid_state'],
  ['a decision after an early acceptance', [...toDelivered, ev.earlyAccept()], ev.decide('appeal', 'reject', T.afterDecide), 'invalid_state'],
  ['a decision after a reclaim', [...toHeld, ev.at('reclaim', T.deliverBy)], ev.decide('appeal', 'reject', T.afterDecide), 'invalid_state'],
  ['an appeal adjudicator decision on an accept the primary reached', toReleased, ev.decide('appeal', 'reject', T.afterDecide), 'invalid_state'],
  ['an appeal adjudicator decision on a reject the primary reached', toRefunded, ev.decide('appeal', 'accept', T.afterDecide), 'invalid_state'],
  ['a fallback decision on a released commitment', toReleased, ev.decide('fallback', 'reject', T.afterDecide), 'invalid_state'],
  ['an appeal ground on an escalation decision, in the full profile too (crow-spec ADR-0072)', toEscalated, ev.decide('appeal', 'accept', T.fallbackDecide, { appealGround: 'wrong-outcome' }), 'invalid_terms'],
  ['acceptance message already expired', [], ev.accept({ expiresAt: T.offer }), 'deadline_passed'],
  ['agreement signed by the seller', toAccepted, ev.agree(T.agree, { message: { buyer: seller } }), 'invalid_signature'],
  ['an expired agreement message', toAccepted, ev.agree(T.agree, { message: { expiresAt: T.accept } }), 'deadline_passed'],
  ['funding for another commitment', toAgreed, ev.fund(T.fund, { message: { commitmentId: ZERO32 } }), 'invalid_terms'],
  ['an expired funding authorization', toAgreed, ev.fund(T.fund, { message: { expiresAt: T.agree } }), 'deadline_passed'],
  ['funding before validAfter', toAgreed, ev.fund(T.fund, { message: { validAfter: T.offerExpiry } }), 'deadline_passed'],
  ['funding at validBefore', toAgreed, ev.fund(T.fund, { message: { validBefore: T.fund } }), 'deadline_passed'],
  ['funding under an expired buyer mandate', toAgreed, ev.fund(T.fund, { buyerScope: scope(['buyer'], { expiresAt: T.fund }) }), 'mandate_expired'],
  ['funding under a scope without the buyer role', toAgreed, ev.fund(T.fund, { buyerScope: scope(['seller']) }), 'scope_exceeded'],
  ['early acceptance for another commitment', toDelivered, ev.earlyAccept(T.decide, buyer, { commitmentId: ZERO32 }), 'invalid_terms'],
  ['early acceptance of another attempt', toDelivered, ev.earlyAccept(T.decide, buyer, { attempt: 2 }), 'invalid_terms'],
  ['an expired early acceptance', toDelivered, ev.earlyAccept(T.decide, buyer, { expiresAt: T.deliver }), 'deadline_passed'],
  ['early acceptance of another signed delivery', toDelivered, ev.earlyAccept(T.decide, buyer, { deliveryHash: OTHER_DH }), 'invalid_terms'],
  ['a primary decision about another signed delivery', toDelivered, ev.decide('primary', 'accept', T.decide, { deliveryHash: OTHER_DH }), 'invalid_terms'],
  ['a fallback decision about another signed delivery', toFallback, ev.decide('fallback', 'reject', T.fallbackDecide, { deliveryHash: OTHER_DH }), 'invalid_terms'],
  ['an escalation decision about another signed delivery', toEscalated, ev.decide('appeal', 'accept', T.fallbackDecide, { deliveryHash: OTHER_DH }), 'invalid_terms'],
  ['a decision for another commitment', toDelivered, ev.decide('primary', 'accept', T.decide, { commitmentId: ZERO32 }), 'invalid_terms'],
  ['an appeal ground on a first-instance decision', toDelivered, ev.decide('primary', 'reject', T.decide, { appealGround: 'wrong-outcome' }), 'invalid_terms'],
  ['the appeal adjudicator signing as primary on an escalation', toEscalated, ev.decide('primary', 'accept', T.fallbackDecide, { adjudicator: appealAdj }), 'not_your_turn'],
  ['a delivery without a key for the primary', toHeld, ev.deliver(T.deliver, { encryptedKeys: delivery().encryptedKeys.filter((k) => k.recipient !== primary) }), 'invalid_terms'],
  ['a delivery without a key for the fallback', toHeld, ev.deliver(T.deliver, { encryptedKeys: delivery().encryptedKeys.filter((k) => k.recipient !== fallback) }), 'invalid_terms'],
  ['a delivery without a key for the appeal adjudicator', toHeld, ev.deliver(T.deliver, { encryptedKeys: delivery().encryptedKeys.filter((k) => k.recipient !== appealAdj) }), 'invalid_terms'],
  ['funding at fundBy with a message valid beyond it', toAgreed, ev.fund(T.fundBy, { message: { expiresAt: far, validBefore: far } }), 'deadline_passed'],
  ['the primary signing as fallback before judgeBy', toDelivered, ev.decide('fallback', 'accept', T.decide, { adjudicator: primary }), 'not_your_turn'],
  ['acceptance after offer expiry with a message valid beyond it', [], ev.accept({ expiresAt: far }, T.offerExpiry), 'deadline_passed'],
  ['a gas buffer in another token', toAgreed, ev.fund(T.fund, { gasBuffer: { token: 'tEUR', amount: '1' as TokenAmount['amount'] } }), 'invalid_terms'],
  ['a balance in another token', toAgreed, ev.fund(T.fund, { balance: { token: 'tEUR', amount: '3000000000' as TokenAmount['amount'] } }), 'invalid_terms'],
  ['an acceptance bond in another token', [], ev.accept({ bondReserved: { token: 'tEUR', amount: '2000000000' as TokenAmount['amount'] } }), 'acceptance_mismatch'],
  ['a daily spend in another token', toAccepted, ev.agree(T.agree, { spentToday: { token: 'tEUR', amount: '0' as TokenAmount['amount'] } }), 'invalid_terms'],
  ['a daily cap in another token', toAccepted, ev.agree(T.agree, { buyerScope: scope(['buyer'], { maxDaily: { token: 'tEUR', amount: '9000000000' as TokenAmount['amount'] } }) }), 'invalid_terms'],
  ['a funding value that is not canonical base units', toAgreed, ev.fund(T.fund, { message: { value: '02050000000' } }), 'invalid_terms'],
  ['a funding authorization in another token', toAgreed, ev.fund(T.fund, { message: { token: 'tEUR' } }), 'invalid_terms'],
  ['expiring an offer with an unparseable time', [], ev.at('expire', 'garbage'), 'invalid_terms'],
  ['reclaiming with an unparseable time', toHeld, ev.at('reclaim', 'garbage'), 'invalid_terms'],
  ['triggering fallback with an unparseable time', toDelivered, ev.at('trigger_fallback', 'garbage'), 'invalid_terms'],
  ['triggering default with an empty time', toFallback, ev.at('trigger_default', ''), 'invalid_terms'],
  ['deciding with an unparseable time', toDelivered, ev.decide('primary', 'accept', 'garbage'), 'invalid_terms'],
  ['any event after expiry', [ev.at('expire', T.offerExpiry)], ev.accept(), 'invalid_state'],
  ['deciding a released commitment again as primary', toReleased, ev.decide('primary', 'reject', T.decide), 'invalid_state'],
];

describe('illegal transitions', () => {
  it.each(illegal)('refuses %s', (_name, path, event, problem) => {
    const r = stepF(run(path), event);
    expect(r.ok ? `ok: ${r.value.kind}` : r.error.type).toBe(problem);
  });
});

describe('totality', () => {
  const states: Array<[string, EscrowEvent[]]> = [
    ['Offered', []],
    ['AcceptedByAdjudicator', toAccepted],
    ['Agreed', toAgreed],
    ['Held', toHeld],
    ['Delivered', toDelivered],
    ['FallbackJudging', toFallback],
    ['Escalated', toEscalated],
    ['Released', toReleased],
    ['Refunded', toRefunded],
    ['Defaulted', toDefaulted],
    ['Expired', [ev.at('expire', T.offerExpiry)]],
    ['Settled', [...toHeld, ev.mutual(T.deliver)]],
  ];
  const events: EscrowEvent[] = [
    ev.accept(),
    ev.agree(),
    ev.fund(),
    ev.deliver(),
    ev.earlyAccept(),
    ev.decide('primary', 'accept', T.decide),
    ev.decide('fallback', 'reject', T.fallbackDecide),
    ev.decide('appeal', 'accept', T.afterDecide),
    ev.mutual(T.deliver),
    ev.cancel(T.deliver),
    ...(['reclaim', 'trigger_fallback', 'trigger_default', 'expire', 'apply_default_outcome', 'trigger_refund'] as const).map((t) => ev.at(t, far)),
  ];

  it('reaches every escrow state kind', () => {
    expect(new Set([...states.map(([, p]) => run(p).kind), rejectedState().kind]).size).toBe(13);
  });

  it.each(states)('every event on %s returns a state or a known problem type, never throws', (_name, path) => {
    const s = run(path);
    for (const e of events) {
      const r = stepF(s, e);
      if (!r.ok) expect(PROBLEM_TYPES).toContain(r.error.type);
    }
  });

  it('every event on Rejected returns a state or a known problem type, never throws', () => {
    const s = rejectedState();
    for (const e of events) {
      const r = stepF(s, e);
      if (!r.ok) expect(PROBLEM_TYPES).toContain(r.error.type);
    }
  });

  it('never mutates the input state', () => {
    const s = run(toDelivered);
    const snapshot = structuredClone(s);
    step(s, ev.decide('primary', 'accept', T.decide));
    expect(s).toEqual(snapshot);
  });
});

describe('panel seed per role (ADR-0018)', () => {
  const judgeByRound = secondsOf(T.judgeBy);
  const chosen = (role: Decision['role'], outcome: Decision['outcome'], at: string): EscrowEvent => ({ type: 'decide', at, message: decision(role, outcome), beacon: null });
  const decideWith = (role: 'fallback' | 'appeal', outcome: Decision['outcome'], at: string, round: number | null, over: Partial<Decision> = {}): EscrowEvent => {
    const value = round === null ? ZERO32 : testBeacon(round);
    return {
      type: 'decide',
      at,
      message: decision(role, outcome, { seed: panelSeed(id, role, 1, value), ...over }),
      beacon: round === null ? null : { round, value },
    };
  };

  it('fixes the fallback round at judgeBy and the escalation round one after the escalation; a settled decision has no appeal round', () => {
    expect(beaconRoundFor(run(toDelivered), 'fallback')).toBe(judgeByRound);
    expect(beaconRoundFor(run(toFallback), 'fallback')).toBe(judgeByRound);
    expect(beaconRoundFor(run(toEscalated), 'appeal')).toBe(secondsOf(escalatedAt) + 1);
    expect(beaconRoundFor(run(toReleased), 'appeal')).toBeNull();
    expect(beaconRoundFor(run(toRefunded), 'appeal')).toBeNull();
    expect(beaconRoundFor(run(toHeld), 'fallback')).toBeNull();
  });

  it.each<[string, EscrowEvent[], EscrowEvent, ProblemType | EscrowState['kind']]>([
    ['the fallback with the beacon seed for judgeBy', toFallback, decideWith('fallback', 'accept', T.fallbackDecide, judgeByRound), 'Released'],
    ['the fallback with a seed it chose', toFallback, chosen('fallback', 'accept', T.fallbackDecide), 'seed_mismatch'],
    ['the fallback with no beacon fact', toFallback, decideWith('fallback', 'accept', T.fallbackDecide, null), 'seed_mismatch'],
    ['the fallback at a later round it picked', toFallback, decideWith('fallback', 'accept', T.fallbackDecide, judgeByRound + 1), 'seed_mismatch'],
    ['the fallback whose signed beacon differs from the fact', toFallback, decideWith('fallback', 'accept', T.fallbackDecide, judgeByRound, { beacon: { source: 'sim', round: judgeByRound + 1, value: ZERO32 } }), 'seed_mismatch'],
    ['the appeal adjudicator after escalation with its round', toEscalated, decideWith('appeal', 'reject', T.fallbackDecide, secondsOf(escalatedAt) + 1), 'Refunded'],
    ['the appeal adjudicator after escalation with the fallback round', toEscalated, decideWith('appeal', 'reject', T.fallbackDecide, judgeByRound), 'seed_mismatch'],
    ['the appeal adjudicator after escalation with a seed it chose', toEscalated, chosen('appeal', 'reject', T.fallbackDecide), 'seed_mismatch'],
  ])('%s', (_name, path, event, expected) => {
    const r = step(run(path), event);
    expect(r.ok ? r.value.kind : r.error.type).toBe(expected);
  });

  it.each<[string, EscrowEvent[], 'fallback' | 'appeal', string, number]>([
    ['the fallback', toFallback, 'fallback', T.fallbackDecide, judgeByRound],
    ['the appeal adjudicator after escalation', toEscalated, 'appeal', T.fallbackDecide, secondsOf(escalatedAt) + 1],
  ])('binds %s to the delivered attempt, even with the matching seed for another', (_name, path, role, at, round) => {
    const s = run(path);
    const value = testBeacon(round);
    const onAttempt = (attempt: number) => step(s, { type: 'decide', at, message: decision(role, 'reject', { attempt, seed: panelSeed(id, role, attempt, value) }), beacon: { round, value } });
    expect(onAttempt(1).ok).toBe(true);
    const refused = new Set<string>();
    for (let attempt = 0; attempt <= 255; attempt++) {
      if (attempt === 1) continue;
      const r = onAttempt(attempt);
      refused.add(r.ok ? `ok: ${r.value.kind}` : r.error.type);
    }
    expect([...refused]).toEqual(['invalid_terms']);
  });

  it('derives the seed from the commitment, role, attempt and beacon only, never from what the decider controls', () => {
    const s = run(toFallback);
    const value = testBeacon(judgeByRound);
    const expected = panelSeed(id, 'fallback', 1, value);
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 59 }), fc.constantFrom<Decision['outcome']>('accept', 'reject', 'escalate'), fc.uint8Array({ minLength: 32, maxLength: 32 }), (sec, outcome, nonceBytes) => {
        const at = new Date(Date.parse(T.judgeBy) + sec * 1000).toISOString();
        const nonce = `0x${Buffer.from(nonceBytes).toString('hex')}` as Hex;
        expect(beaconRoundFor(s, 'fallback')).toBe(judgeByRound);
        const ok = step(s, { type: 'decide', at, message: decision('fallback', outcome, { seed: expected, nonce }), beacon: { round: judgeByRound, value } });
        expect(ok.ok).toBe(true);
        const other = step(s, { type: 'decide', at, message: decision('fallback', outcome, { seed: keccak256(nonce), nonce }), beacon: { round: judgeByRound, value } });
        expect(other.ok ? 'ok' : other.error.type).toBe('seed_mismatch');
      }),
      { numRuns: 100, seed: 20261031 },
    );
  });
});

describe('beacon rounds on the clock the rulebook names (ADR-0018 §6, T-217)', () => {
  const drandRulebook: Rulebook = { ...rulebook, randomness: { source: 'drand-quicknet', chainHash: DRAND_QUICKNET_CHAIN_HASH } };
  const sol = readFileSync(new URL('../../../contracts/src/DrandQuicknetBeacon.sol', import.meta.url), 'utf8');
  const constant = (name: string) => BigInt(new RegExp(`uint256 public constant ${name} = (\\d+);`).exec(sol)![1]!);
  const GENESIS = constant('GENESIS');
  const PERIOD = constant('PERIOD');
  const roundAt = (t: number): number => Number(BigInt(t) < GENESIS ? 0n : (BigInt(t) - GENESIS) / PERIOD + 1n);
  const atSecond = (t: number): string => new Date(t * 1000).toISOString().replace('.000Z', 'Z');
  const drandOffered = (): EscrowState => ({ ...offered(), beaconSource: 'drand-quicknet' });
  const g = Number(GENESIS);

  it('keeps the rulebook source from the offer, and refuses a source with no beacon clock', () => {
    expect(offered().beaconSource).toBe('sim');
    const drand = offer(offerInput(withRulebook(drandRulebook)));
    expect(drand.ok && drand.value.beaconSource).toBe('drand-quicknet');
    const r = offer(offerInput(withRulebook({ ...rulebook, randomness: { source: 'prevrandao' } })));
    expect(r.ok ? 'ok' : r.error.type).toBe('invalid_terms');
    if (!r.ok) expect(r.error.detail).toContain('prevrandao');
  });

  it.each<[string, EscrowEvent[]]>([
    ['AcceptedByAdjudicator', toAccepted],
    ['Agreed', toAgreed],
    ['Held', toHeld],
    ['Delivered', toDelivered],
    ['FallbackJudging', toFallback],
    ['Escalated', toEscalated],
    ['Released by the primary', toReleased],
    ['Refunded by the primary', toRefunded],
    ['Released by the fallback', [...toFallback, ev.decide('fallback', 'accept', T.fallbackDecide)]],
    ['Refunded after an escalation', [...toEscalated, ev.decide('appeal', 'reject', T.fallbackDecide)]],
    ['Defaulted', toDefaulted],
    ['Refunded by the default outcome', [...toDefaulted, ev.at('apply_default_outcome', T.fallbackBy)]],
    ['Expired', [ev.at('expire', T.offerExpiry)]],
    ['Settled', [...toHeld, ev.mutual(T.deliver)]],
    ['Released by an early accept', [...toDelivered, ev.earlyAccept()]],
    ['Refunded by a reclaim', [...toHeld, ev.at('reclaim', T.deliverBy)]],
  ])('keeps the source through %s', (_name, path) => {
    expect(run(path, drandOffered()).beaconSource).toBe('drand-quicknet');
  });

  it('counts the fallback and appeal rounds on the quicknet clock, and the sim rounds as before', () => {
    expect(beaconRoundFor(run(toFallback, drandOffered()), 'fallback')).toBe(roundAt(secondsOf(T.judgeBy) - 1) + 1);
    expect(beaconRoundFor(run(toEscalated, drandOffered()), 'appeal')).toBe(roundAt(secondsOf(escalatedAt)) + 1);
    expect(beaconRoundFor(run(toFallback), 'fallback')).toBe(secondsOf(T.judgeBy));
    const { beaconSource: _, ...saved } = run(toFallback); // eslint-disable-line @typescript-eslint/no-unused-vars
    expect(beaconRoundFor(saved as EscrowState, 'fallback')).toBe(secondsOf(T.judgeBy));
  });

  it.each([
    ['the epoch', 0],
    ['a second before genesis', g - 1],
    ['genesis, round 1', g],
    ['a second into round 1', g + 1],
    ['the last second of round 1', g + 2],
    ['exactly on round 2', g + 3],
    ['exactly on round 33666095', g + (33_666_095 - 1) * 3],
    ['a second before round 33666095', g + (33_666_095 - 1) * 3 - 1],
  ])('agrees with DrandQuicknetBeacon.roundAt at %s', (_name, t) => {
    const fallback = run(toFallback, drandOffered());
    if (fallback.kind !== 'FallbackJudging') throw new Error('setup');
    expect(beaconRoundFor({ ...fallback, terms: { ...fallback.terms, timing: { ...fallback.terms.timing, judgeBy: atSecond(t) } } }, 'fallback')).toBe(roundAt(Math.max(0, t - 1)) + 1);
    const escalated = run(toEscalated, drandOffered());
    if (escalated.kind !== 'Escalated') throw new Error('setup');
    expect(beaconRoundFor({ ...escalated, escalation: { ...escalated.escalation, at: atSecond(t) } }, 'appeal')).toBe(roundAt(t) + 1);
  });

  it('settles a fallback decision seeded from the quicknet round, and refuses one seeded from the sim round', () => {
    const s = run(toFallback, drandOffered());
    const withRound = (round: number): EscrowEvent => {
      const value = testBeacon(round);
      return { type: 'decide', at: T.fallbackDecide, message: decision('fallback', 'accept', { seed: panelSeed(id, 'fallback', 1, value), beacon: { source: 'drand-quicknet', round, value, signature: `0x${'8f'.repeat(48)}` } }), beacon: { round, value } };
    };
    const ok = step(s, withRound(roundAt(secondsOf(T.judgeBy) - 1) + 1));
    expect(ok.ok ? ok.value.kind : ok.error.type).toBe('Released');
    const sim = step(s, withRound(secondsOf(T.judgeBy)));
    expect(sim.ok ? sim.value.kind : sim.error.type).toBe('seed_mismatch');
  });
});

describe('the beacon margin (ADR-0032)', () => {
  const drandOffered = (): EscrowState => ({ ...offered(), beaconSource: 'drand-quicknet' });
  const G = 1692803367;
  const roundAt = (t: number): number => (t < G ? 0 : Math.floor((t - G) / 3) + 1);
  const published = (r: number): number => G + (r - 1) * 3;

  it('adds the margin to both rounds, on the drand clock and the sim clock', () => {
    for (const margin of [0, 29]) {
      expect(beaconRoundFor(run(toFallback, drandOffered()), 'fallback', margin)).toBe(roundAt(secondsOf(T.judgeBy) - 1 + margin) + 1);
      expect(beaconRoundFor(run(toEscalated, drandOffered()), 'appeal', margin)).toBe(roundAt(secondsOf(escalatedAt) + margin) + 1);
      expect(beaconRoundFor(run(toFallback), 'fallback', margin)).toBe(secondsOf(T.judgeBy) + margin);
      expect(beaconRoundFor(run(toEscalated), 'appeal', margin)).toBe(secondsOf(escalatedAt) + margin + 1);
    }
  });

  it('publishes the round between margin + 1 and margin + 3 seconds after the last choice, for 300 seconds of drand clock', () => {
    for (let t = 1_790_000_000; t < 1_790_000_300; t++) {
      const r = roundAfter(DRAND_QUICKNET, t, 29);
      expect(published(r) - t).toBeGreaterThanOrEqual(30);
      expect(published(r) - t).toBeLessThanOrEqual(32);
      expect(published(r - 1)).toBeLessThanOrEqual(t + 29);
    }
  });

  it("names ADR-0032's rounds: the escalation at 1,790,000,000 s and the fallback at judgeBy 1,790,172,800 s", () => {
    expect(roundAfter(DRAND_QUICKNET, 1_790_000_000, 29)).toBe(32_398_889);
    expect(roundAfter(DRAND_QUICKNET, 1_790_172_800 - 1, 29)).toBe(32_456_489);
    expect(roundAfter(DRAND_QUICKNET, 1_790_000_000, 0)).toBe(32_398_879);
    expect(roundAfter(DRAND_QUICKNET, 1_790_172_800 - 1, 0)).toBe(32_456_479);
  });

  it('steps a fallback decision for the margin round, and refuses the round without the margin', () => {
    const s = run(toFallback, drandOffered());
    const withRound = (round: number): EscrowEvent => {
      const value = testBeacon(round);
      return { type: 'decide', at: T.fallbackDecide, message: decision('fallback', 'accept', { seed: panelSeed(id, 'fallback', 1, value), beacon: { source: 'drand-quicknet', round, value, signature: `0x${'8f'.repeat(48)}` } }), beacon: { round, value } };
    };
    const margined = roundAt(secondsOf(T.judgeBy) - 1 + 29) + 1;
    const ok = step(s, withRound(margined), 'phase_one', 29);
    expect(ok.ok ? ok.value.kind : ok.error.type).toBe('Released');
    const bare = step(s, withRound(roundAt(secondsOf(T.judgeBy) - 1) + 1), 'phase_one', 29);
    expect(bare.ok ? bare.value.kind : bare.error.type).toBe('seed_mismatch');
  });

  it('refuses a margin that is not whole non-negative seconds', () => {
    expect(() => roundAfter(DRAND_QUICKNET, 1_790_000_000, -1)).toThrow(RangeError);
    expect(() => roundAfter(DRAND_QUICKNET, 1_790_000_000, 0.5)).toThrow(RangeError);
  });
});

describe('postedDeliveryHash', () => {
  it.each<[string, EscrowEvent[], Hex | undefined]>([
    ['Held, before a delivery', toHeld, undefined],
    ['Delivered', toDelivered, DH],
    ['FallbackJudging', toFallback, DH],
    ['Escalated', toEscalated, DH],
    ['Released by the primary', toReleased, DH],
    ['Refunded by the primary', toRefunded, DH],
    ['Released by an early accept', [...toDelivered, ev.earlyAccept()], DH],
    ['Settled after a delivery', [...toDelivered, ev.mutual(T.decide, { deliveryHash: DH })], DH],
    ['Settled before a delivery', [...toHeld, ev.mutual(T.deliver)], undefined],
    ['Defaulted', toDefaulted, undefined],
    ['Refunded by the default outcome', [...toDefaulted, ev.at('apply_default_outcome', T.fallbackBy)], undefined],
    ['Refunded by a reclaim', [...toHeld, ev.at('reclaim', T.deliverBy)], undefined],
  ])('%s', (_name, path, expected) => {
    expect(postedDeliveryHash(run(path))).toBe(expected);
  });
});

describe('mutual settlement (ADR-0019, D23 payouts)', () => {
  const dh = DH;
  const settledView = (s: EscrowState) => (s.kind === 'Settled' ? { payouts: s.payouts, keyReleased: s.keyReleased, settledAt: s.settledAt } : s.kind);

  it.each<[string, EscrowEvent[], EscrowEvent, { payouts: ReturnType<typeof split>; keyReleased: boolean }]>([
    ['refund-before-delivery split in Held', toHeld, ev.mutual(T.deliver), { payouts: split('1400000000', '600000000'), keyReleased: false }],
    ['discounted acceptance in Delivered', toDelivered, ev.mutual(T.decide, { deliveryHash: dh, releaseKey: true }), { payouts: split('1400000000', '600000000'), keyReleased: true }],
    ['full price, key kept, during fallback judging', toFallback, ev.mutual(T.fallbackDecide, { deliveryHash: dh, payouts: split('2000000000', '0') }), { payouts: split('2000000000', '0'), keyReleased: false }],
    ['all to the buyer while escalated', toEscalated, ev.mutual(T.fallbackDecide, { deliveryHash: dh, payouts: split('0', '2000000000') }), { payouts: split('0', '2000000000'), keyReleased: false }],
    [
      'a third-party payout when the rulebook allows any recipient',
      toHeld,
      ev.mutual(T.deliver, { payouts: [...split('1000000000', '500000000'), { to: outsider, amount: tusd('500000000') }] }, { allowed: true, payoutsTo: 'any' }),
      { payouts: [...split('1000000000', '500000000'), { to: outsider, amount: tusd('500000000') }], keyReleased: false },
    ],
  ])('settles: %s', (_name, path, event, expected) => {
    const r = step(run(path), event);
    if (!r.ok) throw new Error(`${r.error.type}: ${r.error.detail}`);
    expect(settledView(r.value)).toEqual({ ...expected, settledAt: event.at });
  });

  it.each<[string, EscrowEvent[], EscrowEvent, ProblemType]>([
    ['releasing a key that does not exist yet', toHeld, ev.mutual(T.deliver, { releaseKey: true }), 'invalid_terms'],
    ['a stale delivery hash', toDelivered, ev.mutual(T.decide, { deliveryHash: ZERO32 }), 'invalid_terms'],
    ['a null delivery hash after delivery', toDelivered, ev.mutual(T.decide), 'invalid_terms'],
    ['payouts above the price', toHeld, ev.mutual(T.deliver, { payouts: split('1400000001', '600000000') }), 'invalid_terms'],
    ['payouts below the price', toHeld, ev.mutual(T.deliver, { payouts: split('1400000000', '599999999') }), 'invalid_terms'],
    ['a payout in another token', toHeld, ev.mutual(T.deliver, { payouts: [{ to: seller, amount: { token: 'tEUR', amount: '2000000000' as TokenAmount['amount'] } }] }), 'invalid_terms'],
    ['a third-party payout when the rulebook allows the parties only', toHeld, ev.mutual(T.deliver, { payouts: [...split('1000000000', '500000000'), { to: outsider, amount: tusd('500000000') }] }), 'invalid_terms'],
    ['a rulebook that does not allow it', toHeld, ev.mutual(T.deliver, {}, { allowed: false, payoutsTo: 'parties' }), 'invalid_terms'],
    ['an expired settlement message', toHeld, ev.mutual(T.deliver, { expiresAt: T.fund }), 'deadline_passed'],
    ['a settlement for another commitment', toHeld, ev.mutual(T.deliver, { commitmentId: ZERO32 }), 'invalid_terms'],
    ['settling after a decision moved the funds', toReleased, ev.mutual(T.decide, { deliveryHash: dh }), 'invalid_state'],
    ['settling in Defaulted', toDefaulted, ev.mutual(T.fallbackBy, { deliveryHash: dh }), 'invalid_state'],
    ['settling before funding', toAgreed, ev.mutual(T.fund), 'invalid_state'],
    ['settling twice', [...toHeld, ev.mutual(T.deliver)], ev.mutual(T.deliver), 'invalid_state'],
    ['a decision after the settlement (race: settlement applied first)', [...toDelivered, ev.mutual(T.decide, { deliveryHash: dh })], ev.decide('primary', 'accept', T.decide), 'invalid_state'],
    ['a settlement after the decision (race: decision applied first)', [...toDelivered, ev.decide('primary', 'accept', T.decide)], ev.mutual(T.decide, { deliveryHash: dh }), 'invalid_state'],
    ['a decision on a settlement', [...toHeld, ev.mutual(T.deliver)], ev.decide('appeal', 'reject', T.afterDecide), 'invalid_state'],
  ])('refuses %s', (_name, path, event, type) => {
    const r = stepF(run(path), event);
    expect(r.ok ? `ok: ${r.value.kind}` : r.error.type).toBe(type);
  });
});

describe('late-work settlement in Held (SC-5b)', () => {
  const late = '2026-11-01T11:00:00Z';
  const lateDelivery = delivery({ submittedAt: late, ciphertext: { uri: 'file:///store/late', sha256: `sha256:${'e'.repeat(64)}`, bytes: 120, cipher: 'aes-256-gcm' } });
  const LATE_DH = deliveryHash(lateDelivery);
  const carried = (at: string, over: Partial<MutualSettlement>, d: Delivery | undefined): EscrowEvent => {
    const e = ev.mutual(at, over) as Extract<EscrowEvent, { type: 'mutual_settle' }>;
    return d ? { ...e, delivery: d } : e;
  };
  const settledView = (s: EscrowState) => (s.kind === 'Settled' ? { from: s.from, keyReleased: s.keyReleased, deliveryHash: postedDeliveryHash(s) } : s.kind);

  it.each<[string, EscrowEvent, { from: string; keyReleased: boolean; deliveryHash: undefined }]>([
    ['late work after deliverBy, key released from the delivery it names', carried(late, { deliveryHash: LATE_DH, releaseKey: true }, lateDelivery), { from: 'Held', keyReleased: true, deliveryHash: undefined }],
    ['the same before deliverBy: the contract sets no deadline on a settlement', carried(T.deliver, { deliveryHash: LATE_DH, releaseKey: true }, lateDelivery), { from: 'Held', keyReleased: true, deliveryHash: undefined }],
    ['a delivery named and its key kept: the contract checks nothing more (:370, :379)', carried(late, { deliveryHash: LATE_DH, releaseKey: false }, undefined), { from: 'Held', keyReleased: false, deliveryHash: undefined }],
    ['a carried delivery with only the buyer envelope: the key proof reads only that one (:381)', carried(late, { deliveryHash: deliveryHash(delivery({ encryptedKeys: [{ recipient: buyer, scheme: 'x25519-xsalsa20poly1305', ciphertext: 'a2V5' }] })), releaseKey: true }, delivery({ encryptedKeys: [{ recipient: buyer, scheme: 'x25519-xsalsa20poly1305', ciphertext: 'a2V5' }] })), { from: 'Held', keyReleased: true, deliveryHash: undefined }],
  ])('settles: %s', (_name, event, expected) => {
    const r = step(run(toHeld), event);
    if (!r.ok) throw new Error(`${r.error.type}: ${r.error.detail}`);
    expect(settledView(r.value)).toEqual(expected);
  });

  it.each<[string, EscrowEvent, ProblemType, RegExp]>([
    ['releasing a key with no delivery named (InvalidMessage, :370)', carried(late, { releaseKey: true }, lateDelivery), 'invalid_terms', /releaseKey needs a delivery/],
    ['releasing a key with no delivery carried (BadKeyProof, :380)', carried(late, { deliveryHash: LATE_DH, releaseKey: true }, undefined), 'invalid_terms', /carries no delivery/],
    ['a carried delivery that is not the one both signed (BadKeyProof, :380)', carried(late, { deliveryHash: LATE_DH, releaseKey: true }, delivery()), 'invalid_terms', /does not hash to/],
    ['a delivery for another commitment (BadKeyProof, :380: the contract hashes with this id)', carried(late, { deliveryHash: deliveryHash(delivery({ commitmentId: ZERO32 })), releaseKey: true }, delivery({ commitmentId: ZERO32 })), 'invalid_terms', /another commitment/],
    ['a carried delivery with no envelope for the buyer (BadKeyProof, :381)', carried(late, { deliveryHash: deliveryHash(delivery({ encryptedKeys: [{ recipient: primary, scheme: 'x25519-xsalsa20poly1305', ciphertext: 'a2V5' }] })), releaseKey: true }, delivery({ encryptedKeys: [{ recipient: primary, scheme: 'x25519-xsalsa20poly1305', ciphertext: 'a2V5' }] })), 'invalid_terms', /lists no key for the buyer/],
    ['an expired settlement message (MessageExpired, :369)', carried(late, { deliveryHash: LATE_DH, releaseKey: true, expiresAt: late }, lateDelivery), 'deadline_passed', /expired/],
    ['payouts that do not sum to the price (InvalidMessage, _payOut :408)', carried(late, { deliveryHash: LATE_DH, releaseKey: true, payouts: split('1400000001', '600000000') }, lateDelivery), 'invalid_terms', /must equal the price/],
  ])('refuses %s', (_name, event, type, detail) => {
    const r = step(run(toHeld), event);
    expect(r.ok ? `ok: ${r.value.kind}` : r.error.type).toBe(type);
    if (!r.ok) expect(r.error.detail).toMatch(detail);
  });

  it('reads the carried delivery only in Held: after a delivery the settlement names the posted one (:374)', () => {
    const r = step(run(toDelivered), carried(T.decide, { deliveryHash: LATE_DH, releaseKey: true }, lateDelivery));
    expect(r.ok ? `ok: ${r.value.kind}` : r.error.detail).toMatch(/does not name the current delivery/);
  });

  it('a reclaim that lands first ends the deal: the late settlement is refused (settle once)', () => {
    const r = step(run([...toHeld, ev.at('reclaim', T.deliverBy)]), carried(late, { deliveryHash: LATE_DH, releaseKey: true }, lateDelivery));
    expect(r.ok ? `ok: ${r.value.kind}` : r.error.type).toBe('invalid_state');
  });
});

describe('a payment releases only the key the seller committed (ADR-0046)', () => {
  const OTHER_KEY = { scheme: 'x25519-xsalsa20poly1305' as const, ciphertext: 'b3RoZXI' };
  const why = (r: ReturnType<typeof step>) => (r.ok ? r.value.kind : r.error.detail);

  it('on_decision_and_key: an accept by any decider pays only with the committed key', () => {
    expect(terms.settlement.release).toBe('on_decision_and_key');
    const cases: Array<[EscrowState, 'primary' | 'fallback' | 'appeal', string]> = [
      [run(toDelivered), 'primary', T.decide],
      [run([...toDelivered, ev.at('trigger_fallback', T.judgeBy)]), 'fallback', T.fallbackDecide],
    ];
    for (const [at, role, when] of cases) {
      const s = keyed(at);
      expect(why(stepF(s, ev.decide(role, 'accept', when, { keyForBuyer: OTHER_KEY })))).toBe(WRONG_KEY);
      expect(why(stepF(s, ev.decide(role, 'accept', when, { keyForBuyer: { ...BUYER_KEY, scheme: 'other' as never } })))).toBe(WRONG_KEY);
      expect(why(stepF(s, ev.decide(role, 'accept', when, { keyForBuyer: BUYER_KEY })))).toBe('Released');
      expect(why(stepF(s, ev.decide(role, 'reject', when)))).toBe('Refunded');
    }
  });

  it('on_decision: the decider makes the key only where the delivery commits none, and never replaces a committed one', () => {
    const none = delivery({ buyerSealedKeyHash: NO_SEALED_KEY });
    const blank = run([...toHeld, ev.deliver(T.deliver, { buyerSealedKeyHash: NO_SEALED_KEY })]);
    const accept = (key: typeof OTHER_KEY, over = {}) => ev.decide('primary', 'accept', T.decide, { keyForBuyer: key, ...over });
    const named = { deliveryHash: deliveryHash(none) };
    expect(why(stepF(keyed(run(toDelivered), 'on_decision'), accept(OTHER_KEY)))).toBe(WRONG_KEY);
    expect(why(stepF(keyed(run(toDelivered), 'on_decision'), accept(BUYER_KEY)))).toBe('Released');
    expect(why(stepF(keyed(blank, 'on_decision'), accept(OTHER_KEY, named)))).toBe('Released');
    for (const key of [OTHER_KEY, BUYER_KEY]) expect(why(stepF(keyed(blank), accept(key, named)))).toBe(WRONG_KEY);
  });

  it('a delivery that lists two keys for the buyer releases the one it commits', () => {
    const two = delivery({ encryptedKeys: [{ recipient: buyer, ...OTHER_KEY }, ...delivery().encryptedKeys] });
    expect(committedKeyOf(two, buyer)).toMatchObject(BUYER_KEY);
    const s = run([...toHeld, ev.deliver(T.deliver, { encryptedKeys: two.encryptedKeys })]);
    const accept = ev.earlyAccept(T.decide, buyer, { deliveryHash: deliveryHash(two) });
    expect(why(stepF(s, accept))).toBe('Released');
    expect(why(stepF(s, { ...accept, released: OTHER_KEY } as EscrowEvent))).toBe(WRONG_KEY);
    expect(why(stepF(s, { ...accept, released: BUYER_KEY } as EscrowEvent))).toBe('Released');
  });

  it('an early accept and a settlement with the key are bound under either rule', () => {
    const wrong = delivery({ encryptedKeys: delivery().encryptedKeys.map((k) => (k.recipient === buyer ? { ...k, ...OTHER_KEY } : k)) });
    const s = run([...toHeld, ev.deliver(T.deliver, { encryptedKeys: wrong.encryptedKeys })]);
    for (const at of [keyed(s), keyed(s, 'on_decision')]) {
      expect(why(stepF(at, ev.earlyAccept(T.decide, buyer, { deliveryHash: deliveryHash(wrong) })))).toMatch(/lists no key for the buyer/);
      expect(why(stepF(at, ev.mutual(T.decide, { deliveryHash: deliveryHash(wrong), releaseKey: true })))).toMatch(/lists no key for the buyer/);
      expect(why(stepF(at, ev.mutual(T.decide, { deliveryHash: deliveryHash(wrong), releaseKey: false })))).toBe('Settled');
    }
  });
});

describe('a standing delivery without the buyer envelope (ADR-0040 §2)', () => {
  const standing = delivery({ encryptedKeys: delivery().encryptedKeys.filter((k) => k.recipient !== buyer), buyerSealedKeyHash: NO_SEALED_KEY });
  const SDH = deliveryHash(standing);
  const runStanding = (events: EscrowEvent[]) => run(events, keyed(offered(), 'on_decision'));
  const toStanding = [...toHeld, ev.deliver(T.deliver, { encryptedKeys: standing.encryptedKeys, buyerSealedKeyHash: NO_SEALED_KEY })];
  const noKey = /commits no key for the buyer .* comes only with an adjudicator's accept/;

  it('is taken in Held and holds the three adjudicators envelopes only', () => {
    const s = runStanding(toStanding);
    expect(s.kind).toBe('Delivered');
    expect(s.kind === 'Delivered' && s.delivery.encryptedKeys.map((k) => k.recipient)).toEqual([primary, fallback, appealAdj]);
    expect(committedKeyOf(standing, buyer)).toBeUndefined();
    expect(committedKeyOf(delivery(), buyer.toLowerCase() as typeof buyer)).toMatchObject({ recipient: buyer, ...BUYER_KEY });
  });

  it.each<[string, EscrowEvent[], EscrowEvent, string]>([
    ["the primary's accept: the decision carries the buyer's key", toStanding, ev.decide('primary', 'accept', T.decide, { deliveryHash: SDH }), 'Released'],
    ["the primary's reject", toStanding, ev.decide('primary', 'reject', T.decide, { deliveryHash: SDH }), 'Refunded'],
    ["the fallback's accept after judgeBy", [...toStanding, ev.at('trigger_fallback', T.judgeBy)], ev.decide('fallback', 'accept', T.fallbackDecide, { deliveryHash: SDH }), 'Released'],
    ['an escalation', toStanding, ev.decide('primary', 'escalate', T.decide, { deliveryHash: SDH }), 'Escalated'],
    ['a settlement that keeps the key', toStanding, ev.mutual(T.decide, { deliveryHash: SDH, releaseKey: false }), 'Settled'],
  ])('settles as today: %s', (_name, path, event, to) => {
    const r = stepF(runStanding(path), event);
    if (!r.ok) throw new Error(`${r.error.type}: ${r.error.detail}`);
    expect(r.value.kind).toBe(to);
  });

  it.each<[string, EscrowEvent[], EscrowEvent]>([
    ['an early accept (BadKeyProof, :360)', toStanding, ev.earlyAccept(T.decide, buyer, { deliveryHash: SDH })],
    ['a settlement that releases the key in Delivered (BadKeyProof, :397)', toStanding, ev.mutual(T.decide, { deliveryHash: SDH, releaseKey: true })],
    ['the same during fallback judging', [...toStanding, ev.at('trigger_fallback', T.judgeBy)], ev.mutual(T.fallbackDecide, { deliveryHash: SDH, releaseKey: true })],
    ['the same while escalated', [...toStanding, ev.decide('primary', 'escalate', T.decide, { deliveryHash: SDH })], ev.mutual(T.fallbackDecide, { deliveryHash: SDH, releaseKey: true })],
  ])('refuses %s, with the reason, and changes nothing', (_name, path, event) => {
    const before = runStanding(path);
    const r = stepF(before, event);
    expect(r.ok ? `ok: ${r.value.kind}` : r.error.type).toBe('invalid_terms');
    if (!r.ok) expect(r.error.detail).toMatch(noKey);
    expect(runStanding(path)).toEqual(before);
  });

  it('a refused early accept leaves the deal to the adjudicator: the primary still accepts it', () => {
    const s = runStanding(toStanding);
    expect(stepF(s, ev.earlyAccept(T.decide, buyer, { deliveryHash: SDH })).ok).toBe(false);
    expect(stepF(s, ev.decide('primary', 'accept', T.decide, { deliveryHash: SDH }))).toMatchObject({ ok: true, value: { kind: 'Released' } });
  });

  it('checks the envelope after the checks it shares with the contract: a wrong signer is still invalid_signature', () => {
    const r = stepF(runStanding(toStanding), ev.earlyAccept(T.decide, seller, { deliveryHash: SDH }));
    expect(r.ok ? 'ok' : r.error.type).toBe('invalid_signature');
  });

  it('a delivery with the buyer envelope keeps every path, the early accept included', () => {
    expect(stepF(run(toDelivered), ev.earlyAccept())).toMatchObject({ ok: true, value: { kind: 'Released' } });
    expect(stepF(run(toDelivered), ev.mutual(T.decide, { deliveryHash: DH, releaseKey: true }))).toMatchObject({ ok: true, value: { kind: 'Settled', keyReleased: true } });
  });

  it('on the phase-one profile too, which every chain steps', () => {
    const r = step(runStanding(toStanding), ev.earlyAccept(T.decide, buyer, { deliveryHash: SDH }), 'phase_one');
    expect(r.ok ? 'ok' : r.error.detail).toMatch(noKey);
  });
});

const NUDGE = Symbol('nudge');
function nudge(v: unknown): unknown {
  if (typeof v === 'boolean') return !v;
  if (typeof v === 'number') return v + 1;
  if (typeof v !== 'string') return v;
  if (/^0x[0-9a-fA-F]+$/.test(v)) return v.slice(0, -1) + (v.endsWith('0') ? '1' : '0');
  if (/^\d{4}-\d{2}-\d{2}T/.test(v)) return new Date(Date.parse(v) + 1000).toISOString().replace('.000Z', 'Z');
  if (/^\d+$/.test(v)) return (BigInt(v) + 1n).toString();
  return `${v}x`;
}
const SEED = 20261030;

describe('step never throws on parsed input', () => {
  const states: EscrowEvent[][] = [[], toAccepted, toAgreed, toHeld, toDelivered, toFallback, toEscalated, toReleased, toRefunded, toDefaulted];
  const built = [...states.map((path) => run(path)), rejectedState()];
  const anyValue = fc.oneof(
    fc.constant(NUDGE),
    fc.constant(NUDGE),
    fc.constantFrom<unknown>('2026-11-01T10:01:00Z', '2026-10-30T10:30:00.500Z', '1969-12-31T23:59:59Z', 0, 1, 2, 255, 2 ** 60, '0', (2n ** 256n).toString(), buyer, seller, primary, appealAdj, ZERO32, 'escalate', 'appeal', 'fallback'),
    fc.string(),
    fc.integer(),
    fc.double(),
    fc.boolean(),
  );
  const edits = fc.array(fc.tuple(fc.nat(), anyValue), { minLength: 1, maxLength: 3 });

  function leafPaths(value: unknown, path: string[] = []): string[][] {
    if (Array.isArray(value)) return value.flatMap((v, i) => leafPaths(v, [...path, String(i)]));
    if (value !== null && typeof value === 'object') return Object.entries(value).flatMap(([k, v]) => leafPaths(v, [...path, k]));
    return [path];
  }
  function mutated(base: unknown, e: Array<[number, unknown]>): unknown {
    const copy = structuredClone(base) as Record<string, unknown>;
    const paths = leafPaths(copy);
    for (const [i, v] of e) {
      const path = paths[i % paths.length]!;
      let cur = copy;
      for (const k of path.slice(0, -1)) cur = cur[k] as Record<string, unknown>;
      const key = path[path.length - 1]!;
      cur[key] = v === NUDGE ? nudge(cur[key]) : v;
    }
    return copy;
  }

  const fundEvent = ev.fund();
  const agreeEvent = ev.agree();
  const acceptEvent = ev.accept();
  type Case = [string, unknown, (json: unknown) => EscrowEvent | undefined];
  const cases: Case[] = [
    ['Decision', decision('primary', 'accept'), (j) => { const r = parseMessage(j); return r.ok && r.value.type === 'Decision' ? { type: 'decide', at: T.decide, message: r.value } : undefined; }],
    ['EarlyAccept', (ev.earlyAccept() as Extract<EscrowEvent, { type: 'early_accept' }>).message, (j) => { const r = parseMessage(j); return r.ok && r.value.type === 'EarlyAccept' ? { type: 'early_accept', at: T.decide, message: r.value } : undefined; }],
    ['Agree', (agreeEvent as Extract<EscrowEvent, { type: 'agree' }>).message, (j) => { const r = parseMessage(j); return r.ok && r.value.type === 'Agree' ? { ...(agreeEvent as Extract<EscrowEvent, { type: 'agree' }>), message: r.value } : undefined; }],
    ['AdjudicatorAcceptance', acceptance(), (j) => { const r = parseMessage(j); return r.ok && r.value.type === 'AdjudicatorAcceptance' ? { ...(acceptEvent as Extract<EscrowEvent, { type: 'adjudicator_accept' }>), message: r.value } : undefined; }],
    ['FundingAuthorization', (fundEvent as Extract<EscrowEvent, { type: 'fund' }>).message, (j) => { const r = parseMessage(j); return r.ok && r.value.type === 'FundingAuthorization' ? { ...(fundEvent as Extract<EscrowEvent, { type: 'fund' }>), message: r.value } : undefined; }],
    ['Delivery', delivery(), (j) => { const r = parseDelivery(j); return r.ok ? { type: 'deliver', at: T.deliver, delivery: r.value } : undefined; }],
  ];

  it.each(cases)('%s', (_name, base, toEvent) => {
    expect(toEvent(base)).toBeDefined();
    let accepted = 0;
    fc.assert(
      fc.property(edits, (e) => {
        const event = toEvent(mutated(base, e));
        if (!event) return;
        accepted++;
        for (const s of built) {
          const r = step(s, event);
          if (!r.ok) expect(PROBLEM_TYPES).toContain(r.error.type);
        }
      }),
      { numRuns: 300, seed: SEED },
    );
    expect(accepted).toBeGreaterThan(20);
  });
});

describe('phase_one profile', () => {
  const phaseOne = (events: EscrowEvent[], from: EscrowState = offered()): EscrowState => {
    let s = from;
    for (const e of events) {
      const r = step(s, fill(s, e), 'phase_one');
      if (!r.ok) throw new Error(`phase-one step ${e.type} failed in ${s.kind}: ${r.error.type} ${r.error.detail}`);
      s = r.value;
    }
    return s;
  };
  const zeroBond = { bondReserved: tusd('0') };
  const toHeldP1 = [ev.accept(zeroBond), ev.agree(), ev.fund()];
  const toDeliveredP1 = [...toHeldP1, ev.deliver()];

  it('takes an acceptance that reserves 0 and reads no free bond', () => {
    expect(phaseOne([ev.accept(zeroBond)]).kind).toBe('AcceptedByAdjudicator');
  });

  it.each([
    ['the price', terms.price],
    ['one base unit', tusd('1')],
    ['0 in another token', { token: 'tEUR', amount: '0' as TokenAmount['amount'] }],
  ])('refuses an acceptance that reserves %s', (_, bondReserved) => {
    const r = step(offered(), ev.accept({ bondReserved }), 'phase_one');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.type).toBe('acceptance_mismatch');
  });

  it('refuses a payout to a third address, even when the rulebook allows any recipient', () => {
    const held = phaseOne(toHeldP1);
    const third = ev.mutual(T.deliver, { payouts: [...split('1000000000', '500000000'), { to: outsider, amount: tusd('500000000') }] }, { allowed: true, payoutsTo: 'any' });
    const r = step(held, fill(held, third), 'phase_one');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.type).toBe('invalid_terms');
      expect(r.error.detail).toContain("neither the buyer's payment address nor the seller's payout address");
    }
    expect(step(held, fill(held, ev.mutual(T.deliver, { payouts: split('1500000000', '500000000') }, { allowed: true, payoutsTo: 'any' })), 'phase_one').ok).toBe(true);
    const full = run([ev.accept(), ev.agree(), ev.fund()]);
    expect(step(full, fill(full, third)).ok).toBe(true);
  });

  it('refuses a Permit2 funding authorization, which the full protocol takes', () => {
    const agreed = phaseOne([ev.accept(zeroBond), ev.agree()]);
    const permit2 = ev.fund(T.fund, { message: { scheme: 'permit2' } });
    const r = step(agreed, fill(agreed, permit2), 'phase_one');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.type).toBe('invalid_terms');
      expect(r.error.detail).toContain('ERC-3009 only');
    }
    expect(phaseOne([ev.fund()], agreed).kind).toBe('Held');
    const base = run([ev.accept(), ev.agree()]);
    const full = step(base, fill(base, permit2));
    expect(full.ok ? full.value.kind : full.error.type).toBe('Held');
  });

  it('the full profile takes the same acceptance: it reserves 0, and a bond above 0 is refused (crow-spec ADR-0072, D133)', () => {
    const r = step(offered(), ev.accept(zeroBond));
    expect(r.ok ? r.value.kind : r.error.type).toBe('AcceptedByAdjudicator');
    const priced = step(offered(), ev.accept({ bondReserved: terms.price }));
    expect(priced.ok ? priced.value.kind : priced.error.type).toBe('acceptance_mismatch');
  });

  it.each([
    ['primary accept', ev.decide('primary', 'accept', T.decide), 'Released'],
    ['primary reject', ev.decide('primary', 'reject', T.decide), 'Refunded'],
  ])('a %s is final at the decision', (_, decide, kind) => {
    const s = phaseOne([...toDeliveredP1, decide]);
    expect(s.kind).toBe(kind);
    expect((s.kind === 'Released' || s.kind === 'Refunded') && s.via.kind).toBe('first_instance');
  });

  it("the fallback's decision is final at the decision too", () => {
    const s = phaseOne([...toDeliveredP1, ev.at('trigger_fallback', T.judgeBy), ev.decide('fallback', 'accept', T.fallbackDecide)]);
    expect(s.kind).toBe('Released');
    expect(s.kind === 'Released' && s.via.kind).toBe('first_instance');
  });

  it('refuses an appeal decision on a decided deal', () => {
    const s = phaseOne([...toDeliveredP1, ev.decide('primary', 'accept', T.decide)]);
    const r = step(s, fill(s, ev.decide('appeal', 'reject', T.afterDecide)), 'phase_one');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.type).toBe('invalid_state');
      expect(r.error.detail).toBe(NO_PARTY_APPEAL);
    }
  });

  it("refuses a primary's decision that carries a beacon, which the full protocol ignores", () => {
    const delivered = phaseOne(toDeliveredP1);
    const withBeacon = ev.decide('primary', 'accept', T.decide, { beacon: { source: 'sim', round: 1, value: ZERO32 } });
    const r = step(delivered, withBeacon, 'phase_one');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.type).toBe('invalid_terms');
      expect(r.error.detail).toContain('carries no beacon');
    }
    expect(step(delivered, ev.decide('primary', 'accept', T.decide), 'phase_one').ok).toBe(true);
    const full = run(toDelivered);
    expect(step(full, withBeacon).ok).toBe(true);
  });

  it('refuses a decision on an escalation that names an appeal ground, as the full protocol does', () => {
    const escalated = phaseOne([...toDeliveredP1, ev.decide('primary', 'escalate', escalatedAt)]);
    const at = escalationDecideBy.replace('10:06', '10:02');
    const grounded = fill(escalated, ev.decide('appeal', 'accept', at, { appealGround: 'wrong-outcome' }));
    const r = step(escalated, grounded, 'phase_one');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.type).toBe('invalid_terms');
      expect(r.error.detail).toContain('carries no appeal ground');
    }
    expect(phaseOne([ev.decide('appeal', 'accept', at)], escalated).kind).toBe('Released');
    const full = run(toEscalated);
    expect(step(full, fill(full, ev.decide('appeal', 'accept', T.fallbackDecide, { appealGround: 'wrong-outcome' })))).toMatchObject({ ok: false, error: { type: 'invalid_terms' } });
  });

  it('an escalation is still decided by the appeal adjudicator, finally', () => {
    const s = phaseOne([...toDeliveredP1, ev.decide('primary', 'escalate', escalatedAt), ev.decide('appeal', 'accept', escalationDecideBy.replace('10:06', '10:02'))]);
    expect(s.kind).toBe('Released');
    if (s.kind === 'Released') expect(s.via.kind).toBe('escalation');
  });

  describe('no appeal ground, as the rules contract reads it (T-574)', () => {
    const EMPTY = keccak256(stringToBytes(''));
    const contractRefuses = (g: string | undefined) => keccak256(stringToBytes(g ?? '')) !== EMPTY;
    const grounds = fc.oneof(fc.constant(undefined), fc.constant(''), fc.constantFrom('wrong-outcome', 'missing-or-wrong-key', 'policy-or-panel-violation', 'mislabeled-model'), fc.string({ minLength: 1 }));
    const ground = (g: string | undefined): Partial<Decision> => (g === undefined ? {} : { appealGround: g as NonNullable<Decision['appealGround']> });
    const turns: Array<[string, () => EscrowState, (g: string | undefined) => EscrowEvent]> = [
      ['the primary', () => phaseOne(toDeliveredP1), (g) => ev.decide('primary', 'reject', T.decide, ground(g))],
      ['the fallback', () => phaseOne([...toDeliveredP1, ev.at('trigger_fallback', T.judgeBy)]), (g) => ev.decide('fallback', 'reject', T.fallbackDecide, ground(g))],
      ['the appeal adjudicator on an escalation', () => phaseOne([...toDeliveredP1, ev.decide('primary', 'escalate', escalatedAt)]), (g) => ev.decide('appeal', 'accept', escalationDecideBy.replace('10:06', '10:02'), ground(g))],
    ];
    for (const [who, from, decide] of turns) {
      it(`${who}: a ground is refused exactly when the contract refuses it, and "" lands as no ground does`, () => {
        const s = from();
        const bare = step(s, fill(s, decide(undefined)), 'phase_one');
        if (!bare.ok) throw new Error(bare.error.detail);
        for (const g of [undefined, '', 'wrong-outcome']) expect(step(s, fill(s, decide(g)), 'phase_one').ok, String(g)).toBe(!contractRefuses(g));
        fc.assert(
          fc.property(grounds, (g) => {
            const r = step(s, fill(s, decide(g)), 'phase_one');
            expect(r.ok).toBe(!contractRefuses(g));
            if (r.ok) expect(r.value.kind).toBe(bare.value.kind);
            else expect(r.error.type).toBe('invalid_terms');
          }),
        );
      });
    }

    it('a decision with "" and the same decision without the field are one signed message', () => {
      const without = { ...decision('primary', 'accept') };
      delete without.appealGround;
      const domain = holdbackDomain(31337, outsider);
      expect(messageDigest(domain, { ...without, appealGround: '' as NonNullable<Decision['appealGround']> })).toBe(messageDigest(domain, without));
      expect(messageDigest(domain, { ...without, appealGround: 'wrong-outcome' })).not.toBe(messageDigest(domain, without));
    });
  });
});

describe('two money addresses (ADR-0033)', () => {
  const PAYMENT: Hex = '0x00000000000000000000000000000000000000c1';
  const PAYOUT: Hex = '0x00000000000000000000000000000000000000c2';
  const apart = commitmentFor(rulebook, { buyerPaymentAddress: PAYMENT, sellerPayoutAddress: PAYOUT, timing: exampleCommitment.timing });
  const aid = apart.id;
  const adh = deliveryHash(delivery({ commitmentId: aid }));
  const p1 = (s: EscrowState, e: EscrowEvent) => step(s, fill(s, e), 'phase_one');
  const offeredApart = (): EscrowState => {
    const r = offer({ ...offerInput({ commitment: apart }), profile: 'phase_one' });
    if (!r.ok) throw new Error(r.error.detail);
    return r.value;
  };
  const agreedApart = (): EscrowState => {
    let s = offeredApart();
    for (const e of [ev.accept({ commitmentId: aid, bondReserved: tusd('0') }), ev.agree(T.agree, { commitmentId: aid })]) {
      const r = p1(s, e);
      if (!r.ok) throw new Error(r.error.detail);
      s = r.value;
    }
    return s;
  };
  const fundFrom = (from: Hex) => ev.fund(T.fund, { from, message: { commitmentId: aid } });
  const heldApart = (): EscrowState => {
    const r = p1(agreedApart(), fundFrom(PAYMENT));
    if (!r.ok) throw new Error(r.error.detail);
    return r.value;
  };

  it("the payment address funds; the buyer's signing address cannot", () => {
    expect(p1(agreedApart(), fundFrom(PAYMENT))).toMatchObject({ ok: true, value: { kind: 'Held' } });
    const r = p1(agreedApart(), fundFrom(buyer));
    expect(r).toMatchObject({ ok: false, error: { type: 'invalid_signature' } });
    if (!r.ok) expect(r.error.detail).toContain(PAYMENT);
  });

  it('the agreement and the early accept stay on the signing address', () => {
    expect(p1(offeredApart(), ev.accept({ commitmentId: aid, bondReserved: tusd('0') })).ok).toBe(true);
    const accepted = (p1(offeredApart(), ev.accept({ commitmentId: aid, bondReserved: tusd('0') })) as { value: EscrowState }).value;
    expect(p1(accepted, ev.agree(T.agree, { commitmentId: aid, message: { buyer: PAYMENT } }))).toMatchObject({ ok: false, error: { type: 'invalid_signature' } });
    const delivered = (p1(heldApart(), ev.deliver(T.deliver, { commitmentId: aid })) as { value: EscrowState }).value;
    expect(p1(delivered, ev.earlyAccept(T.decide, PAYMENT, { commitmentId: aid, deliveryHash: adh }))).toMatchObject({ ok: false });
    expect(p1(delivered, ev.earlyAccept(T.decide, buyer, { commitmentId: aid, deliveryHash: adh }))).toMatchObject({ ok: true, value: { kind: 'Released' } });
  });

  it("phase one pays a settlement to the payment and payout addresses only; a signing address is a third address", () => {
    const pays = (payouts: MutualSettlement['payouts']) => p1(heldApart(), ev.mutual(T.deliver, { commitmentId: aid, payouts }, { allowed: true, payoutsTo: 'any' }));
    expect(pays([{ to: PAYOUT, amount: tusd('1400000000') }, { to: PAYMENT, amount: tusd('600000000') }])).toMatchObject({ ok: true, value: { kind: 'Settled' } });
    for (const signer of [seller, buyer]) {
      const r = pays([{ to: signer, amount: tusd('1400000000') }, { to: signer === seller ? PAYMENT : PAYOUT, amount: tusd('600000000') }]);
      expect(r).toMatchObject({ ok: false, error: { type: 'invalid_terms' } });
      if (!r.ok) expect(r.error.detail).toContain("neither the buyer's payment address nor the seller's payout address");
    }
  });

  it('a changed payment or payout address changes the commitment ID', () => {
    expect(commitmentFor(rulebook, { buyerPaymentAddress: PAYMENT, sellerPayoutAddress: buyer }).id).not.toBe(aid);
    expect(commitmentFor(rulebook, { buyerPaymentAddress: seller, sellerPayoutAddress: PAYOUT }).id).not.toBe(aid);
    expect(commitment.id).not.toBe(aid);
  });
});

describe('the right to cure (ADR-0062, crow#982)', () => {
  const stepC = (st: EscrowState, e: EscrowEvent) => step(st, fill(st, e), 'full', 0, true);
  const runC = (events: EscrowEvent[], from: EscrowState = offered()): EscrowState => {
    let st = from;
    for (const e of events) {
      const r = stepC(st, e);
      if (!r.ok) throw new Error(`setup step ${e.type} failed in ${st.kind}: ${r.error.type} ${r.error.detail}`);
      st = r.value;
    }
    return st;
  };
  const cureAt = '2026-11-01T09:10:00Z';
  const redeliverAt = '2026-11-01T09:20:00Z';
  const cure = (over: Partial<Decision> = {}, at = cureAt): EscrowEvent => ev.decide('primary', 'cure', at, { seed: ZERO_SEED, expiresAt: T.deliverBy, ...over });
  const returned = () => runC([...toDelivered, cure()]);
  const redelivered = () => runC([ev.deliver(redeliverAt, { submittedAt: redeliverAt })], returned());
  const REDH = deliveryHash(delivery({ submittedAt: redeliverAt }));
  const fixed = delivery({ submittedAt: T.deliverBy });

  it('returns a delivered deal to Held with the same attempt, the delivery still posted and one return counted', () => {
    const s = returned();
    expect(s.kind).toBe('Held');
    if (s.kind !== 'Held') return;
    expect(s.returned && deliveryHash(s.returned)).toBe(DH);
    expect(s.cure).toEqual({ count: 1, returned: [DH] });
    expect(postedDeliveryHash(s)).toBe(DH);
  });

  it('lands a redelivery with the same attempt, and never the returned delivery again', () => {
    const s = redelivered();
    expect(s.kind).toBe('Delivered');
    expect(postedDeliveryHash(s)).toBe(REDH);
    const again = stepC(returned(), ev.deliver(redeliverAt));
    expect(!again.ok && again.error.detail).toBe(DELIVERY_RETURNED);
  });

  it('judges the redelivery with the committed seed, so the panel is the same', () => {
    const r = stepC(redelivered(), ev.decide('primary', 'accept', T.decide, { deliveryHash: REDH, keyForBuyer: { scheme: 'x25519-xsalsa20poly1305', ciphertext: 'a2V5' } }));
    expect(r.ok && r.value.kind).toBe('Released');
  });

  it.each([
    ['at deliverBy', cure({ expiresAt: far }, T.deliverBy), 'deadline_passed'],
    ['expiring after deliverBy', cure({ expiresAt: T.decide }), 'invalid_terms'],
    ['carrying a seed', cure({ seed }), 'invalid_terms'],
    ['carrying a key', cure({ keyForBuyer: { scheme: 'x25519-xsalsa20poly1305', ciphertext: 'a2V5' } }), 'invalid_terms'],
    ['naming another delivery', cure({ deliveryHash: OTHER_DH }), 'invalid_terms'],
  ] as const)('refuses a cure %s', (_, e, type) => {
    const r = stepC(runC(toDelivered), e);
    expect(!r.ok && r.error.type).toBe(type);
  });

  it.each(['full', 'phase_one'] as const)('refuses a cure where the terms release on the decision alone, as the contract does (STD-1, D152; profile %s)', (profile) => {
    const d = runC(toDelivered);
    const refused = step(keyed(d, 'on_decision'), cure(), profile, 0, true);
    expect(!refused.ok && refused.error.type).toBe('invalid_terms');
    expect(!refused.ok && refused.error.detail).toMatch(/releases on the decision alone/);
    const taken = step(keyed(d, 'on_decision_and_key'), cure(), profile, 0, true);
    expect(taken.ok && taken.value.kind).toBe('Held');
  });

  it('refuses a cure from the fallback and from the appeal adjudicator', () => {
    const fb = stepC(runC(toFallback), ev.decide('fallback', 'cure', T.fallbackDecide, { expiresAt: T.deliverBy }));
    expect(!fb.ok && fb.error.type).not.toBe(undefined);
    const ap = stepC(runC(toEscalated), ev.decide('appeal', 'cure', T.decide, { expiresAt: T.deliverBy }));
    expect(ap.ok).toBe(false);
  });

  it('applies cure only where the deployment states it does, on either profile (hold.md 14)', () => {
    const d = runC(toDelivered);
    for (const profile of ['full', 'phase_one'] as const) {
      const refused = step(d, cure(), profile);
      expect(!refused.ok && refused.error.detail).toBe(CURE_NOT_APPLIED);
      const taken = step(d, cure(), profile, 0, true);
      expect(taken.ok && taken.value.kind).toBe('Held');
    }
  });

  it('lets the buyer accept the returned delivery in Held until deliverBy, and never in a second that takes the reclaim (D142)', () => {
    const lastSecond = new Date(Date.parse(T.deliverBy) - 1000).toISOString().replace('.000Z', 'Z') as Timestamp;
    const kinds = (at: Timestamp) => [ev.earlyAccept(at), ev.at('reclaim', at)].map((e) => {
      const r = stepC(returned(), e);
      return r.ok ? r.value.kind : r.error.type;
    });
    expect(kinds(redeliverAt)).toEqual(['Released', 'invalid_state']);
    expect(kinds(lastSecond)).toEqual(['Released', 'invalid_state']);
    expect(kinds(T.deliverBy)).toEqual(['deadline_passed', 'Refunded']);
  });

  it('ends a returned deal that is not delivered again by the reclaim from deliverBy, and lets both parties settle it', () => {
    expect(stepC(returned(), ev.at('reclaim', redeliverAt)).ok).toBe(false);
    const r = stepC(returned(), ev.at('reclaim', T.deliverBy));
    expect(r.ok && r.value.kind).toBe('Refunded');
    const m = stepC(returned(), ev.mutual(redeliverAt, { deliveryHash: DH }));
    expect(m.ok && m.value.kind).toBe('Settled');
  });

  it.each([
    ['names no delivery', null],
    ['names another delivery', OTHER_DH],
  ] as const)('a return never revives a settlement that %s', (_, named) => {
    const r = stepC(returned(), ev.mutual(redeliverAt, { deliveryHash: named }));
    expect(!r.ok && r.error.type).toBe('invalid_terms');
  });

  it.each<[string, Timestamp, Partial<MutualSettlement>, Delivery | undefined, string]>([
    ['settles from deliverBy with its key', T.deliverBy, {}, fixed, 'Settled'],
    ['waits for deliverBy', redeliverAt, {}, fixed, 'invalid_terms'],
    ['comes only with its key', T.deliverBy, { releaseKey: false }, fixed, 'invalid_terms'],
    ['carries the delivery it names', T.deliverBy, {}, undefined, 'invalid_terms'],
  ])('late work after a return %s (hold.md 7.6)', (_, at, over, carried, result) => {
    const r = stepC(returned(), { ...ev.mutual(at, { deliveryHash: deliveryHash(fixed), releaseKey: true, ...over }), ...(carried ? { delivery: carried } : {}) } as EscrowEvent);
    expect(r.ok ? r.value.kind : r.error.type).toBe(result);
  });

  it('an earlier returned delivery never settles as late work', () => {
    const twice = runC([...toDelivered, cure(), ev.deliver(redeliverAt, { submittedAt: redeliverAt }), cure({ deliveryHash: REDH }, '2026-11-01T09:30:00Z')]);
    const r = stepC(twice, { ...ev.mutual(T.deliverBy, { deliveryHash: DH, releaseKey: true }), delivery: delivery() } as EscrowEvent);
    expect(!r.ok && r.error.type).toBe('invalid_terms');
  });

  it('a settlement on the returned delivery may release its key', () => {
    const r = stepC(returned(), ev.mutual(redeliverAt, { deliveryHash: DH, releaseKey: true }));
    expect(r.ok && r.value.kind === 'Settled' && r.value.keyReleased).toBe(true);
  });

  it('moves no deadline: the primary still decides before judgeBy, and the fallback takes over at it', () => {
    const late = stepC(redelivered(), ev.decide('primary', 'reject', T.judgeBy, { deliveryHash: REDH }));
    expect(!late.ok && late.error.type).toBe('deadline_passed');
    const takeover = stepC(redelivered(), ev.at('trigger_fallback', T.judgeBy));
    expect(takeover.ok && takeover.value.kind).toBe('FallbackJudging');
  });

  it('counts each return and keeps every returned hash', () => {
    let s = redelivered();
    s = runC([cure({ deliveryHash: REDH }, '2026-11-01T09:30:00Z')], s);
    expect(s.kind === 'Held' && s.cure).toEqual({ count: 2, returned: [DH, REDH] });
  });
});

describe('the grace period after a reject (ADR-0048, crow#982)', () => {
  const end = '2026-11-01T10:11:00Z';
  const lastSecond = '2026-11-01T10:10:59Z';
  const rejectFrom = {
    primary: () => rejectedState(),
    fallback: () => run([ev.decide('fallback', 'reject', T.fallbackDecide)], graced(run(toFallback))),
    appeal: () => run([ev.decide('appeal', 'reject', T.afterDecide)], graced(run(toEscalated))),
  };
  const endOf = (s: EscrowState) => (s.kind === 'Rejected' ? s.graceEndsAt : '');
  const minus = (ts: string, sec: number) => new Date(Date.parse(ts) - sec * 1000).toISOString();
  const pay = (over: Partial<MutualSettlement> = {}) => ({ deliveryHash: DH, afterReject: true, ...over });
  const accept = (at: string, by: Hex = buyer, over: Partial<EarlyAccept> = {}) => ev.earlyAccept(at, by, { afterReject: true, ...over });

  it('a reject holds the price, and the fee leaves the hold', () => {
    const s = rejectedState();
    expect(s.kind).toBe('Rejected');
    if (s.kind !== 'Rejected') return;
    expect(s.hold.amount).toEqual(s.terms.price);
    expect(s.rejectedAt).toBe(T.decide);
    expect(Date.parse(s.graceEndsAt)).toBe(Date.parse(T.decide) + GRACE * 1000);
    expect(s.via).toMatchObject({ kind: 'first_instance', role: 'primary' });
    expect(postedDeliveryHash(s)).toBe(DH);
  });

  it.each(Object.keys(rejectFrom) as Array<keyof typeof rejectFrom>)('a reject by the %s adjudicator: accept and settle until the second before the end, refund from it', (role) => {
    const s = rejectFrom[role]();
    const close = endOf(s);
    const taken = stepF(s, accept(minus(close, 1)));
    expect(taken.ok && taken.value).toMatchObject({ kind: 'Released', via: { kind: 'accept_after_reject', reject: { decision: { role, outcome: 'reject' } } } });
    if (taken.ok) expect(postedDeliveryHash(taken.value)).toBe(DH);
    const settle = stepF(s, ev.mutual(minus(close, 1), pay()));
    expect(settle.ok && settle.value).toMatchObject({ kind: 'Settled', from: 'Rejected' });
    const refund = stepF(s, ev.at('trigger_refund', close));
    expect(refund.ok && refund.value).toMatchObject({ kind: 'Refunded', settledAt: close, via: { decision: { role, outcome: 'reject' } } });
    for (const [e, type] of [
      [accept(close), 'deadline_passed'],
      [ev.mutual(close, pay()), 'deadline_passed'],
      [ev.at('trigger_refund', minus(close, 1)), 'invalid_state'],
    ] as const) {
      const r = stepF(s, e);
      expect(!r.ok && r.error.type).toBe(type);
    }
  });

  it('with 0 a reject refunds at once, and the refund timeout never applies', () => {
    const s = run(toRefunded);
    expect(s).toMatchObject({ kind: 'Refunded', via: { kind: 'first_instance' } });
    const r = stepF(s, ev.at('trigger_refund', far));
    expect(!r.ok && r.error.type).toBe('invalid_state');
  });

  it('takes nothing else in Rejected: no decision, delivery, reclaim, takeover or default', () => {
    const s = rejectedState();
    for (const e of [ev.decide('primary', 'accept', T.afterDecide), ev.deliver(), ev.at('reclaim', far), ev.at('trigger_fallback', far), ev.at('trigger_default', far), ev.at('apply_default_outcome', far), ev.at('expire', far)]) {
      const r = stepF(s, e);
      expect(!r.ok && r.error.type, e.type).toBe('invalid_state');
    }
  });

  it('refuses an accept by another signer, for another delivery, or that expired on its own', () => {
    const s = rejectedState();
    for (const [e, type] of [
      [accept(lastSecond, seller), 'invalid_signature'],
      [accept(lastSecond, buyer, { deliveryHash: OTHER_DH }), 'invalid_terms'],
      [accept(lastSecond, buyer, { expiresAt: lastSecond }), 'deadline_passed'],
      [ev.mutual(lastSecond, pay({ deliveryHash: OTHER_DH })), 'invalid_terms'],
      [ev.mutual(lastSecond, pay({ payouts: split('2050000000', '0') })), 'invalid_terms'],
    ] as const) {
      const r = stepF(s, e);
      expect(!r.ok && r.error.type).toBe(type);
    }
    expect(endOf(s)).toBe(end);
  });

  it.each(Object.keys(rejectFrom) as Array<keyof typeof rejectFrom>)('a reject by the %s adjudicator ends every accept and settlement signed before it (D140)', (role) => {
    const s = rejectFrom[role]();
    const at = minus(endOf(s), 1);
    for (const e of [ev.earlyAccept(at), ev.mutual(at, { deliveryHash: DH })]) {
      const r = stepF(s, e);
      expect(!r.ok && r.error.detail, e.type).toBe(ENDED_BY_REJECT);
    }
  });

  it('the same bytes delivered as another attempt hash differently, so no message carries over to it (D140)', () => {
    expect(deliveryHash(delivery({ attempt: 2 }))).not.toBe(deliveryHash(delivery({ attempt: 1 })));
  });

  it('a message for after a reject is refused while no reject holds the price (D140)', () => {
    const s = graced(run(toDelivered));
    for (const e of [accept(T.decide), ev.mutual(T.decide, pay())]) {
      const r = stepF(s, e);
      expect(!r.ok && r.error.detail, e.type).toBe(REJECT_FIRST);
    }
  });

  it('an accept is never delayed', () => {
    const s = run([ev.decide('primary', 'accept', T.decide)], graced(run(toDelivered)));
    expect(s).toMatchObject({ kind: 'Released', settledAt: T.decide });
  });

  it('an offer takes any grace period the encoding can represent (D31)', () => {
    for (const rejectGraceSec of [0, 1, 86_400, 4_294_967_295]) {
      const timing = { ...commitment.timing, rejectGraceSec };
      const { id: _id, signatures, ...rest } = commitment; // eslint-disable-line @typescript-eslint/no-unused-vars
      const terms = { ...rest, timing };
      const r = offer(offerInput({ commitment: { ...terms, id: commitmentId(terms), signatures } as typeof commitment }));
      expect(r.ok, String(rejectGraceSec)).toBe(true);
    }
  });
});

describe("the seller's cancel (ADR-0073, crow#1159)", () => {
  const stepX = (st: EscrowState, e: EscrowEvent, applies = true) => step(st, fill(st, e), 'phase_one', 0, true, applies);
  const before = '2026-11-01T09:59:59Z';
  const cureAt = '2026-11-01T09:10:00Z';

  it('refunds a Held deal with no delivery, by the cancel itself, until the second before deliverBy', () => {
    const r = stepX(run(toHeld), ev.cancel(before, { reasonCode: `0x${'63'.repeat(32)}` }));
    expect(r.ok && r.value).toMatchObject({ kind: 'Refunded', settledAt: before, via: { kind: 'cancel', cancel: { seller, reasonCode: `0x${'63'.repeat(32)}` } } });
    if (r.ok) expect(postedDeliveryHash(r.value)).toBeUndefined();
  });

  it.each([
    ['at deliverBy, where the reclaim begins', () => run(toHeld), ev.cancel(T.deliverBy), 'deadline_passed', CANCEL_LATE],
    ['after a return for cure', () => runCure(), ev.cancel(before), 'invalid_state', CANCEL_AFTER_DELIVERY],
    ['by another account', () => run(toHeld), ev.cancel(before, { seller: buyer }), 'invalid_signature', undefined],
    ['for another commitment', () => run(toHeld), ev.cancel(before, { commitmentId: `0x${'cd'.repeat(32)}` }), 'invalid_terms', undefined],
    ['after its own expiry', () => run(toHeld), ev.cancel(before, { expiresAt: '2026-11-01T09:00:00Z' }), 'deadline_passed', undefined],
  ] as const)('refuses a cancel %s', (_, from, e, type, detail) => {
    const r = stepX(from(), e);
    expect(!r.ok && r.error.type).toBe(type);
    if (detail) expect(!r.ok && r.error.detail).toBe(detail);
  });

  function runCure(): EscrowState {
    let st = offered();
    for (const e of [...toDelivered, ev.decide('primary', 'cure', cureAt, { seed: ZERO_SEED, expiresAt: T.deliverBy })]) {
      const r = step(st, fill(st, e), 'phase_one', 0, true, true);
      if (!r.ok) throw new Error(`${e.type}: ${r.error.detail}`);
      st = r.value;
    }
    return st;
  }

  it.each([
    ['Delivered', () => run(toDelivered)],
    ['FallbackJudging', () => run(toFallback)],
    ['Escalated', () => run(toEscalated)],
    ['Rejected', () => rejectedState()],
  ] as const)('refuses a cancel in %s, where the buyer may still take the work', (_, from) => {
    const r = stepX(from(), ev.cancel(before));
    expect(!r.ok && r.error.type).toBe('invalid_state');
    expect(!r.ok && r.error.detail).toContain(CANCEL_AFTER_DELIVERY);
  });

  it('applies at most once: a second cancel, the same or another, finds the deal Refunded', () => {
    const done = stepX(run(toHeld), ev.cancel(before));
    if (!done.ok) throw new Error(done.error.detail);
    for (const again of [ev.cancel(before), ev.cancel(before, { nonce: `0x${'01'.repeat(32)}` })]) {
      const r = stepX(done.value, again);
      expect(!r.ok && r.error.type).toBe('invalid_state');
    }
    const reclaim = stepX(done.value, ev.at('reclaim', T.deliverBy));
    expect(!reclaim.ok && reclaim.error.type).toBe('invalid_state');
  });

  it('applies only where the deployment states it does (hold.md 14)', () => {
    const r = stepX(run(toHeld), ev.cancel(before), false);
    expect(!r.ok && r.error.detail).toBe(CANCEL_NOT_APPLIED);
  });

  it("a race with the seller's own delivery: whichever lands first wins", () => {
    const held = run(toHeld);
    const cancelled = stepX(held, ev.cancel(T.deliver));
    const delivered = stepX(held, ev.deliver());
    if (!cancelled.ok || !delivered.ok) throw new Error('both are allowed alone');
    expect(stepX(cancelled.value, ev.deliver()).ok).toBe(false);
    expect(stepX(delivered.value, ev.cancel(T.deliver)).ok).toBe(false);
  });
});

