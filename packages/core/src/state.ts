import { encodePacked, keccak256 } from 'viem';
import { beaconClockOf, roundAfter } from './beacon.js';
import { rulebookHash } from './canonical.js';
import { NO_SEALED_KEY, commitmentId, committedKeyOf, deliveryHash, isPruned, isSealed, offeredTermsOf, sealedKeyHash } from './eip712.js';
import { add, gte, tokenAmount, type MoneyError } from './money/index.js';
import { mutualSettlementProblem } from './mutual.js';
import { problem, type Problem, type ProblemType } from './problem.js';
import { err, ok, type Result } from './result.js';
import { addSeconds, plusSeconds, validateTiming } from './timing.js';
import type {
  Address,
  AdjudicatorAcceptance,
  Agree,
  Cancel,
  AnyCommitment,
  AnyCommitmentTerms,
  Decision,
  DisclosureLevel,
  Delivery,
  EarlyAccept,
  FundingAuthorization,
  Hex32,
  MutualSettlement,
  Payout,
  RandomnessSource,
  Rulebook,
  Scope,
  SealedKey,
  Signature,
  Timestamp,
  TokenAmount,
} from './types.js';

export interface Hold {
  amount: TokenAmount;
  funding: FundingAuthorization;
  heldAt: Timestamp;
}

export interface FirstInstance {
  kind: 'first_instance';
  role: 'primary' | 'fallback';
  decision: Decision;
  delivery: Delivery;
}

export type RejectVia = FirstInstance | { kind: 'escalation'; decision: Decision };

export type ReleaseVia = RejectVia | { kind: 'early_accept'; earlyAccept: EarlyAccept } | { kind: 'accept_after_reject'; earlyAccept: EarlyAccept; reject: RejectVia };

export type RefundVia =
  | RejectVia
  | { kind: 'reclaim' }
  | { kind: 'cancel'; cancel: Cancel }
  | { kind: 'default_outcome'; from: 'FallbackJudging' | 'Escalated' };

export type SettleableKind = 'Held' | 'Delivered' | 'FallbackJudging' | 'Escalated' | 'Rejected';

interface Base {
  id: Hex32;
  terms: AnyCommitmentTerms;
  beaconSource: RandomnessSource;
}

export interface CureRecord {
  count: number;
  returned: Hex32[];
}

interface Funded extends Base {
  acceptance: AdjudicatorAcceptance;
  hold: Hold;
  cure?: CureRecord;
}

export type EscrowState =
  | (Base & { kind: 'Offered'; sellerSignature: Signature })
  | (Base & { kind: 'AcceptedByAdjudicator'; sellerSignature: Signature; acceptance: AdjudicatorAcceptance })
  | (Base & { kind: 'Agreed'; acceptance: AdjudicatorAcceptance; agree: Agree })
  | (Funded & { kind: 'Held'; returned?: Delivery })
  | (Funded & { kind: 'Delivered'; delivery: Delivery })
  | (Funded & { kind: 'FallbackJudging'; delivery: Delivery; fallbackSince: Timestamp })
  | (Funded & { kind: 'Escalated'; delivery: Delivery; escalation: { by: 'primary' | 'fallback'; at: Timestamp; appealDecideBy: Timestamp } })
  | (Funded & { kind: 'Rejected'; delivery: Delivery; rejectedAt: Timestamp; graceEndsAt: Timestamp; via: RejectVia })
  | (Funded & { kind: 'Defaulted'; from: 'FallbackJudging' | 'Escalated'; defaultedAt: Timestamp })
  | (Base & { kind: 'Released'; settledAt: Timestamp; via: ReleaseVia })
  | (Base & { kind: 'Refunded'; settledAt: Timestamp; via: RefundVia })
  | (Base & { kind: 'Expired'; from: 'Offered' | 'AcceptedByAdjudicator' | 'Agreed'; expiredAt: Timestamp })
  | (Base & { kind: 'Settled'; settledAt: Timestamp; from: SettleableKind; settlement: MutualSettlement; payouts: Payout[]; keyReleased: boolean });

export interface BeaconFact {
  round: number;
  value: Hex32;
}

export const LEVEL_RANK: Readonly<Record<DisclosureLevel, number>> = { private: 0, judgment: 1, public: 2 };

export interface OfferInput {
  commitment: AnyCommitment;
  allowPruned?: boolean;
  at: Timestamp;
  sellerScope: Scope;
  rulebook: Rulebook | null;
  nonceUsed: boolean;
  profile?: SettlementProfile;
}

export const MAX_HOLD = 2n ** 120n - 1n;
export const HOLD_TOO_LARGE_PROBLEM = `price plus adjudication fee is above ${MAX_HOLD}, the largest hold the phase-one escrow can represent (a uint120; the rules contract refuses it as Unrepresentable)`;

export const ZERO_HOLD_PROBLEM =
  'price and adjudication fee are both 0, and the phase-one contracts cannot fund a deal that holds nothing: the escrow refuses to hold 0 (AuthCaptureEscrow ZeroAmount; ADR-0031 §6). A zero price is allowed with a fee above 0; give the deal a price or a fee of at least one base unit';

export const PHASE_ONE_NO_APPEAL =
  'this settlement takes no party appeal: the phase-one contracts have no party appeals and no bonds (ADR-0031, D57), and SimChain takes no party appeal either (crow-spec ADR-0072). ' +
  'The first decision by the primary or the fallback adjudicator is final, and nothing reopens it. The signed decision and its judgment record are your evidence (D26); before you sign your next deal, choose the three adjudicators and the default outcome you can rely on';

export const APPEAL_WINDOW_PROBLEM =
  'timing.appealWindowSec must be 0: there is no party appeal, so the first decision is final, and the phase-one contracts refuse any other appeal window (ADR-0033 §2b, crow-spec ADR-0072)';

export type EscrowEvent =
  | { type: 'adjudicator_accept'; at: Timestamp; message: AdjudicatorAcceptance }
  | { type: 'agree'; at: Timestamp; message: Agree; buyerScope: Scope; spentToday: TokenAmount; memberAdmitted: boolean }
  | { type: 'fund'; at: Timestamp; message: FundingAuthorization; buyerScope: Scope; balance: TokenAmount; gasBuffer: TokenAmount }
  | { type: 'deliver'; at: Timestamp; delivery: Delivery }
  | { type: 'early_accept'; at: Timestamp; message: EarlyAccept; released?: SealedKey }
  | { type: 'cancel'; at: Timestamp; message: Cancel }
  | { type: 'decide'; at: Timestamp; message: Decision; beacon?: BeaconFact | null }
  | { type: 'mutual_settle'; at: Timestamp; message: MutualSettlement; rule: Pick<Rulebook['mutualSettlement'], 'allowed' | 'payoutsTo'>; delivery?: Delivery; released?: SealedKey }
  | { type: 'expire'; at: Timestamp }
  | { type: 'reclaim'; at: Timestamp }
  | { type: 'trigger_fallback'; at: Timestamp }
  | { type: 'trigger_default'; at: Timestamp }
  | { type: 'apply_default_outcome'; at: Timestamp }
  | { type: 'trigger_refund'; at: Timestamp };

type R<T = EscrowState> = Result<T, Problem>;

export type SettlementProfile = 'full' | 'phase_one';

export const ZERO_SEED = '0x0000000000000000000000000000000000000000000000000000000000000000' as Hex32;

export const CURE_NOT_APPLIED =
  'this settlement does not apply cure: a deployment states whether it does (hold.md 14), and the phase-one contracts accept only accept, reject and escalate (OPEN-25). A defect before deliverBy gets a cure notice and rejects after it (adjudication.md 8.7)';

export const DELIVERY_RETURNED = 'this delivery was returned for cure before, so it cannot land again: deliver a new one, for example with a fresh submittedAt (ADR-0062)';

export const NO_PARTY_APPEAL = 'there is no party appeal: the first decision is final (ADR-0031, crow-spec ADR-0072)';

export function carriesAppealGround(m: Pick<Decision, 'appealGround'>): boolean {
  return ((m.appealGround as string | undefined) ?? '') !== '';
}

export function decisionFieldsProblem(m: Decision, escalated: boolean): string | undefined {
  if (m.role === 'primary' && m.beacon) return "a primary adjudicator's decision carries no beacon: its seed is the one its acceptance committed to (ADR-0018), and the phase-one rules contract refuses a primary decision with beacon fields";
  if (escalated && carriesAppealGround(m)) return 'a decision on an escalation carries no appeal ground: there is no party appeal (ADR-0031, crow-spec ADR-0072), and the phase-one rules contract refuses one';
  return undefined;
}

const ms = (ts: Timestamp): number => Date.parse(ts);
const before = (at: Timestamp, deadline: Timestamp): boolean => ms(at) < ms(deadline);
const reached = (at: Timestamp, deadline: Timestamp): boolean => ms(at) >= ms(deadline);
const validTime = (at: Timestamp): boolean => Number.isFinite(ms(at));
const fail = (type: ProblemType, detail: string): R<never> => err(problem(type, detail));
const sameAddress = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

function money<T>(r: Result<T, MoneyError>, what: string): R<T> {
  return r.ok ? r : fail('invalid_terms', `${what}: ${r.error.kind}`);
}

function scopeAllows(scope: Scope, role: 'buyer' | 'seller', price: TokenAmount, at: Timestamp): R<true> {
  if (!before(at, scope.expiresAt)) return fail('mandate_expired', `the ${role}'s mandate expired at ${scope.expiresAt}`);
  if (!scope.roles.includes(role)) return fail('scope_exceeded', `scope does not allow the ${role} role`);
  const cap = money(gte(scope.maxPerCommitment, price), 'per-commitment cap');
  if (!cap.ok) return cap;
  if (!cap.value) return fail('scope_exceeded', `price ${price.amount} exceeds the per-commitment cap ${scope.maxPerCommitment.amount}`);
  return ok(true);
}

function messageLive(m: { expiresAt: Timestamp }, at: Timestamp): R<true> {
  return before(at, m.expiresAt) ? ok(true) : fail('deadline_passed', `message expired at ${m.expiresAt}`);
}

export function offer(input: OfferInput): R<Extract<EscrowState, { kind: 'Offered' }>> {
  const { commitment, at, rulebook } = input;
  if (!validTime(at)) return fail('invalid_terms', `offer time ${at} is not a timestamp`);
  if (isPruned(commitment) && !input.allowPruned) return fail('invalid_terms', 'an offer carries the bodies of its terms (deliverable and acceptance), not prunedTerms');
  const terms = offeredTermsOf(commitment) as AnyCommitmentTerms;
  if (commitment.id !== commitmentId(terms)) return fail('invalid_terms', 'id is not the struct hash of the terms');
  if (rulebook === null) return fail('rulebook_unknown', `no rulebook registered for ${terms.rulebookHash}`);
  if (rulebookHash(rulebook) !== terms.rulebookHash) return fail('rulebook_unknown', 'the rulebook supplied does not hash to terms.rulebookHash');
  if (input.nonceUsed) return fail('nonce_reused', `nonce ${terms.nonce} was used before`);
  if (!before(at, terms.timing.offerExpiresAt)) return fail('deadline_passed', `offer expired at ${terms.timing.offerExpiresAt}`);
  const scope = scopeAllows(input.sellerScope, 'seller', terms.price, at);
  if (!scope.ok) return scope;

  const mode: string = terms.settlement.mode;
  if (mode !== 'guaranteed_on_decision') return fail('invalid_terms', `settlement.mode ${mode} is not supported in Phase 1 (guaranteed_on_decision only)`);
  const level = terms.disclosure.level;
  if (LEVEL_RANK[level] < LEVEL_RANK[rulebook.disclosureMin]) return fail('invalid_terms', `disclosure.level ${level} is below the rulebook minimum ${rulebook.disclosureMin}`);
  if (!isPruned(commitment) && (level === 'public') === isSealed(terms)) return fail('invalid_terms', level === 'public' ? 'a public commitment carries its bodies in the clear, not privateTerms' : `a ${level} commitment carries its bodies only as privateTerms`);

  if (terms.timing.appealWindowSec !== 0) return fail('invalid_terms', APPEAL_WINDOW_PROBLEM);
  const timing = validateTiming(terms.timing, rulebook);
  if (!timing.ok) return timing;
  if (input.profile === 'phase_one') {
    if (terms.timing.maxSubmissions !== 1) return fail('invalid_terms', `timing.maxSubmissions ${terms.timing.maxSubmissions}: the phase-one contracts take one delivery (1 only)`);
    if (terms.timing.appealDecideSec < 1) return fail('invalid_terms', 'timing.appealDecideSec must be at least 1: with 0 no escalation could be decided');
    if (BigInt(terms.price.amount) === 0n && BigInt(terms.adjudication.fee.amount) === 0n) return fail('invalid_terms', ZERO_HOLD_PROBLEM);
    if (BigInt(terms.price.amount) + BigInt(terms.adjudication.fee.amount) > MAX_HOLD) return fail('invalid_terms', HOLD_TOO_LARGE_PROBLEM);
  }
  if (!rulebook.allowedSettlementModes.includes(terms.settlement.mode)) return fail('invalid_terms', `the rulebook does not allow ${terms.settlement.mode}`);
  if (terms.timing.maxSubmissions > rulebook.maxSubmissions) return fail('invalid_terms', 'maxSubmissions exceeds the rulebook maximum');
  for (const token of [terms.price.token, terms.adjudication.fee.token, terms.settlement.token]) {
    if (!rulebook.allowedTokens.includes(token)) return fail('invalid_terms', `the rulebook does not allow token ${token}`);
  }
  if (terms.adjudication.fee.token !== terms.price.token || terms.settlement.token !== terms.price.token) {
    return fail('invalid_terms', 'price, fee and settlement must use one token');
  }
  const beaconSource = rulebook.randomness.source;
  if (!beaconClockOf(beaconSource)) return fail('invalid_terms', `the rulebook's randomness source ${beaconSource} has no beacon verifier (sim or drand-quicknet)`);
  return ok({ kind: 'Offered', id: commitment.id, terms, beaconSource, sellerSignature: commitment.signatures.seller });
}

function adjudicatorAccept(s: Extract<EscrowState, { kind: 'Offered' }>, e: Extract<EscrowEvent, { type: 'adjudicator_accept' }>): R {
  const m = e.message;
  const { adjudication, price, timing } = s.terms;
  if (!sameAddress(m.adjudicator, adjudication.adjudicator)) return fail('not_your_turn', 'only the primary adjudicator accepts');
  if (!before(e.at, timing.offerExpiresAt)) return fail('deadline_passed', `offer expired at ${timing.offerExpiresAt}`);
  const live = messageLive(m, e.at);
  if (!live.ok) return live;
  if (m.commitmentId !== s.id) return fail('acceptance_mismatch', 'acceptance is for another commitment');
  if (m.policyHash !== adjudication.policyHash) return fail('policy_mismatch', 'acceptance policyHash differs from the terms');
  if (m.registryHash !== adjudication.registryHash) return fail('registry_mismatch', 'acceptance registryHash differs from the terms');
  if (m.fee.token !== adjudication.fee.token || m.fee.amount !== adjudication.fee.amount) return fail('acceptance_mismatch', 'acceptance fee differs from the terms');
  if (m.bondReserved.token !== price.token || m.bondReserved.amount !== '0') {
    return fail('acceptance_mismatch', `no adjudicator bond exists: the phase-one contracts hold none (ADR-0031), and SimChain holds none either (crow-spec ADR-0072), so bondReserved must be 0 ${price.token}, not ${m.bondReserved.amount} ${m.bondReserved.token}`);
  }
  return ok({ kind: 'AcceptedByAdjudicator', id: s.id, terms: s.terms, beaconSource: s.beaconSource, sellerSignature: s.sellerSignature, acceptance: m });
}

function agree(s: Extract<EscrowState, { kind: 'AcceptedByAdjudicator' }>, e: Extract<EscrowEvent, { type: 'agree' }>): R {
  const m = e.message;
  const { terms } = s;
  if (!sameAddress(m.buyer, terms.buyer)) return fail('invalid_signature', 'agreement is not from the buyer');
  if (m.commitmentId !== s.id) return fail('invalid_terms', 'buyer signed a different terms hash');
  if (!before(e.at, terms.timing.offerExpiresAt)) return fail('deadline_passed', `offer expired at ${terms.timing.offerExpiresAt}`);
  const live = messageLive(m, e.at);
  if (!live.ok) return live;
  const scope = scopeAllows(e.buyerScope, 'buyer', terms.price, e.at);
  if (!scope.ok) return scope;
  const today = money(add(e.spentToday, terms.price), 'daily spend');
  if (!today.ok) return today;
  const withinDaily = money(gte(e.buyerScope.maxDaily, today.value), 'daily cap');
  if (!withinDaily.ok) return withinDaily;
  if (!withinDaily.value) return fail('scope_exceeded', `daily spend ${today.value.amount} would exceed the cap ${e.buyerScope.maxDaily.amount}`);
  if (!e.memberAdmitted) return fail('member_not_admitted', 'the buyer principal is not an admitted member of the club');
  return ok({ kind: 'Agreed', id: s.id, terms, beaconSource: s.beaconSource, acceptance: s.acceptance, agree: m });
}

function fund(s: Extract<EscrowState, { kind: 'Agreed' }>, e: Extract<EscrowEvent, { type: 'fund' }>, profile: SettlementProfile): R {
  const m = e.message;
  const { terms } = s;
  if (profile === 'phase_one' && m.scheme !== 'erc3009') {
    return fail('invalid_terms', `the phase-one contracts fund by ERC-3009 only, not ${m.scheme} (ADR-0031 §3)`);
  }
  if (!sameAddress(m.from, terms.buyerPaymentAddress)) return fail('invalid_signature', `funding authorization is not from the buyer's payment address ${terms.buyerPaymentAddress}`);
  if (m.commitmentId !== s.id) return fail('invalid_terms', 'funding authorization is for another commitment');
  if (!before(e.at, terms.timing.fundBy)) return fail('deadline_passed', `fundBy passed at ${terms.timing.fundBy}`);
  const live = messageLive(m, e.at);
  if (!live.ok) return live;
  if (!reached(e.at, m.validAfter) || !before(e.at, m.validBefore)) return fail('deadline_passed', 'outside the authorization validity window');
  const scope = scopeAllows(e.buyerScope, 'buyer', terms.price, e.at);
  if (!scope.ok) return scope;

  const total = money(add(terms.price, terms.adjudication.fee), 'price + fee');
  if (!total.ok) return total;
  const authorized = money(tokenAmount(m.token, m.value), 'authorized value');
  if (!authorized.ok) return authorized;
  const covers = money(gte(authorized.value, total.value), 'authorized value');
  if (!covers.ok) return covers;
  if (!covers.value) return fail('insufficient_funds', `authorization ${m.value} is below price + fee ${total.value.amount}`);
  const needed = money(add(total.value, e.gasBuffer), 'price + fee + gas buffer');
  if (!needed.ok) return needed;
  const funded = money(gte(e.balance, needed.value), 'balance');
  if (!funded.ok) return funded;
  if (!funded.value) return fail('insufficient_funds', `balance ${e.balance.amount} is below ${needed.value.amount}`);

  return ok({ kind: 'Held', id: s.id, terms, beaconSource: s.beaconSource, acceptance: s.acceptance, hold: { amount: total.value, funding: m, heldAt: e.at } });
}

function deliver(s: Extract<EscrowState, { kind: 'Held' }>, e: Extract<EscrowEvent, { type: 'deliver' }>): R {
  const d = e.delivery;
  const { terms } = s;
  if (d.commitmentId !== s.id) return fail('invalid_terms', 'delivery is for another commitment');
  if (!before(e.at, terms.timing.deliverBy)) return fail('deadline_passed', `deliverBy passed at ${terms.timing.deliverBy}`);
  if (d.attempt !== 1) return fail('submission_limit_reached', `attempt ${d.attempt} exceeds maxSubmissions ${terms.timing.maxSubmissions}`);
  if (s.cure?.returned.includes(deliveryHash(d))) return fail('invalid_terms', DELIVERY_RETURNED);
  const { adjudicator, fallbackAdjudicator, appealAdjudicator } = terms.adjudication;
  for (const recipient of [adjudicator, fallbackAdjudicator, appealAdjudicator]) {
    if (!d.encryptedKeys.some((k) => sameAddress(k.recipient, recipient))) return fail('invalid_terms', `no content key for ${recipient}`);
  }
  const rest: Omit<typeof s, 'returned'> & { returned?: Delivery } = { ...s };
  delete rest.returned;
  return ok({ ...rest, kind: 'Delivered', delivery: d });
}

export const WRONG_KEY = "the key is not the one the seller's delivery commits to the buyer (buyerSealedKeyHash): a payment releases only that key (ADR-0046)";

function releasesCommittedKey(d: Delivery, buyer: Address, path: string, released: SealedKey | undefined): R<true> {
  if (released) return sealedKeyHash(buyer, released) === d.buyerSealedKeyHash.toLowerCase() ? ok(true) : fail('invalid_terms', WRONG_KEY);
  if (committedKeyOf(d, buyer)) return ok(true);
  return fail(
    'invalid_terms',
    d.buyerSealedKeyHash === NO_SEALED_KEY
      ? `the delivery commits no key for the buyer ${buyer}, so ${path} has no key to release; the buyer's key comes only with an adjudicator's accept (a standing delivery, ADR-0040 §2)`
      : `the delivery lists no key for the buyer ${buyer} that matches the one it commits, so ${path} has no key to release (ADR-0046)`,
  );
}

function decidedKeyProblem(terms: AnyCommitmentTerms, d: Delivery, m: Decision): string | undefined {
  if (m.outcome !== 'accept' || (terms.settlement.release === 'on_decision' && d.buyerSealedKeyHash === NO_SEALED_KEY)) return undefined;
  return m.keyForBuyer && sealedKeyHash(terms.buyer, m.keyForBuyer) === d.buyerSealedKeyHash.toLowerCase() ? undefined : WRONG_KEY;
}

const secondsOf = (ts: Timestamp): number => Math.max(0, Math.floor(ms(ts) / 1000));

export function beaconRoundFor(s: EscrowState, role: 'fallback' | 'appeal', marginSec = 0): number | null {
  const clock = beaconClockOf(s.beaconSource);
  if (!clock) return null;
  if (role === 'fallback') {
    return s.kind === 'Delivered' || s.kind === 'FallbackJudging' ? roundAfter(clock, Math.max(0, secondsOf(s.terms.timing.judgeBy) - 1), marginSec) : null;
  }
  return s.kind === 'Escalated' ? roundAfter(clock, secondsOf(s.escalation.at), marginSec) : null;
}

export function panelSeed(id: Hex32, role: 'fallback' | 'appeal', attempt: number, beaconValue: Hex32): Hex32 {
  return keccak256(encodePacked(['bytes32', 'string', 'uint8', 'bytes32'], [id, role, attempt, beaconValue]));
}

function beaconSeed(s: EscrowState, m: Decision, beacon: BeaconFact | null | undefined, marginSec: number): R<true> {
  if (m.role === 'primary') return ok(true);
  const round = beaconRoundFor(s, m.role, marginSec);
  if (round === null) return fail('not_your_turn', `the ${m.role} adjudicator has no turn in ${s.kind}`);
  if (!beacon) return fail('seed_mismatch', `no beacon value for round ${round}`);
  if (beacon.round !== round) return fail('seed_mismatch', `the ${m.role} seed comes from round ${round}, not ${beacon.round}`);
  if (m.beacon && (m.beacon.round !== beacon.round || m.beacon.value !== beacon.value)) return fail('seed_mismatch', 'the signed beacon differs from the settlement layer beacon');
  if (m.seed !== panelSeed(s.id, m.role, m.attempt, beacon.value)) return fail('seed_mismatch', `seed is not the panel seed for beacon round ${round}`);
  return ok(true);
}

function namesTheDelivery(m: { deliveryHash: Hex32 }, d: Delivery | Hex32): R<true> {
  const posted = typeof d === 'string' ? d : deliveryHash(d);
  return m.deliveryHash === posted ? ok(true) : fail('invalid_terms', `the message names delivery ${m.deliveryHash}, not the posted delivery ${posted}`);
}

export function postedDeliveryHash(s: EscrowState): Hex32 | undefined {
  if ('delivery' in s) return deliveryHash(s.delivery);
  if (s.kind === 'Held' && s.returned) return deliveryHash(s.returned);
  if (s.kind === 'Settled') return s.from === 'Held' ? undefined : (s.settlement.deliveryHash ?? undefined);
  if (s.kind !== 'Released' && s.kind !== 'Refunded') return undefined;
  const via = s.via;
  if (via.kind === 'first_instance' || via.kind === 'escalation') return via.decision.deliveryHash;
  if (via.kind === 'early_accept' || via.kind === 'accept_after_reject') return via.earlyAccept.deliveryHash;
  return undefined;
}

function sameAttempt(m: Decision, delivered: number): R<true> {
  return m.attempt === delivered ? ok(true) : fail('invalid_terms', `decision is for attempt ${m.attempt}, delivery is attempt ${delivered}`);
}

function decisionBindings(s: Pick<Base, 'id' | 'terms'>, m: Decision, at: Timestamp, adjudicator: string, deadline: Timestamp): R<true> {
  if (!sameAddress(m.adjudicator, adjudicator)) return fail('not_your_turn', `${m.adjudicator} is not the ${m.role} adjudicator`);
  if (!before(at, deadline)) return fail('deadline_passed', `the ${m.role} deadline passed at ${deadline}`);
  const live = messageLive(m, at);
  if (!live.ok) return live;
  if (m.commitmentId !== s.id) return fail('invalid_terms', 'decision is for another commitment');
  if (m.policyHash !== s.terms.adjudication.policyHash) return fail('policy_mismatch', 'decision policyHash differs from the terms');
  if (m.registryHash !== s.terms.adjudication.registryHash) return fail('registry_mismatch', 'decision registryHash differs from the terms');
  return ok(true);
}

export const APPEAL_GROUND_APPEAL_ONLY = 'appealGround belongs to appeal decisions only';

function cureProblem(s: Extract<EscrowState, { kind: 'Delivered' | 'FallbackJudging' }>, m: Decision, at: Timestamp): R<true> {
  const { deliverBy } = s.terms.timing;
  if (s.kind !== 'Delivered' || m.role !== 'primary') return fail('invalid_terms', 'only the primary adjudicator may return a delivery for cure, on its own turn: an escalation publishes the primary seed and fixes the appeal round (ADR-0062, crow#982)');
  if (!before(at, deliverBy)) return fail('deadline_passed', `a cure must land before deliverBy ${deliverBy}; after it a defect rejects (ADR-0062 decision 3)`);
  if (s.terms.settlement.release === 'on_decision') return fail('invalid_terms', 'the deal releases on the decision alone (settlement.release on_decision), so its delivery is never returned for cure: a defect rejects (STD-1)');
  if (ms(m.expiresAt) > ms(deliverBy)) return fail('invalid_terms', `a cure must expire no later than deliverBy ${deliverBy} (hold.md 7.3 rule 7)`);
  if (m.seed !== ZERO_SEED) return fail('invalid_terms', 'a cure carries no seed: no panel was drawn, so the attempt seed stays secret (hold.md 7.3 rule 7)');
  if (m.beacon || (m.keyForBuyer?.ciphertext ?? '') !== '' || (m.encryptedKeys ?? []).length > 0) return fail('invalid_terms', 'a cure carries no beacon, no key for the buyer and no escalation keys');
  return ok(true);
}

function returnForCure(s: Extract<EscrowState, { kind: 'Delivered' }>): EscrowState {
  const { delivery, ...rest } = s;
  const prior = s.cure ?? { count: 0, returned: [] };
  return { ...rest, kind: 'Held', returned: delivery, cure: { count: prior.count + 1, returned: [...prior.returned, deliveryHash(delivery)] } };
}

function rejected(s: Extract<EscrowState, { kind: 'Delivered' | 'FallbackJudging' | 'Escalated' }>, via: RejectVia, at: Timestamp): EscrowState {
  const grace = s.terms.timing.rejectGraceSec;
  if (grace === 0) return { kind: 'Refunded', id: s.id, terms: s.terms, beaconSource: s.beaconSource, settledAt: at, via };
  return {
    kind: 'Rejected',
    id: s.id,
    terms: s.terms,
    beaconSource: s.beaconSource,
    acceptance: s.acceptance,
    hold: { ...s.hold, amount: s.terms.price },
    ...(s.cure ? { cure: s.cure } : {}),
    delivery: s.delivery,
    rejectedAt: at,
    graceEndsAt: plusSeconds(at, grace),
    via,
  };
}

function firstInstance(
  s: Extract<EscrowState, { kind: 'Delivered' | 'FallbackJudging' }>,
  m: Decision,
  at: Timestamp,
  beacon: BeaconFact | null | undefined,
  profile: SettlementProfile,
  marginSec: number,
  appliesCure: boolean,
): R {
  const role = s.kind === 'Delivered' ? 'primary' : 'fallback';
  if (m.role !== role) return fail('not_your_turn', `it is the ${role} adjudicator's turn`);
  if (m.outcome === 'cure' && !appliesCure) return fail('invalid_terms', CURE_NOT_APPLIED);
  const { adjudication, timing } = s.terms;
  const bound = decisionBindings(
    s,
    m,
    at,
    role === 'primary' ? adjudication.adjudicator : adjudication.fallbackAdjudicator,
    role === 'primary' ? timing.judgeBy : timing.fallbackBy,
  );
  if (!bound.ok) return bound;
  const attempt = sameAttempt(m, s.delivery.attempt);
  if (!attempt.ok) return attempt;
  const named = namesTheDelivery(m, s.delivery);
  if (!named.ok) return named;
  if (carriesAppealGround(m)) return fail('invalid_terms', APPEAL_GROUND_APPEAL_ONLY);
  const signed = profile === 'phase_one' ? decisionFieldsProblem(m, false) : undefined;
  if (signed) return fail('invalid_terms', signed);
  if (m.outcome === 'cure') {
    const cure = cureProblem(s, m, at);
    return cure.ok ? ok(returnForCure(s as Extract<EscrowState, { kind: 'Delivered' }>)) : cure;
  }
  if (role === 'primary' && keccak256(m.seed) !== s.acceptance.seedCommitment) return fail('seed_mismatch', 'seed does not hash to the acceptance seedCommitment');
  const seeded = beaconSeed(s, m, beacon, marginSec);
  if (!seeded.ok) return seeded;

  const key = decidedKeyProblem(s.terms, s.delivery, m);
  if (key) return fail('invalid_terms', key);
  const base = { id: s.id, terms: s.terms, beaconSource: s.beaconSource, settledAt: at };
  if (m.outcome === 'escalate') {
    return ok({ ...s, kind: 'Escalated', escalation: { by: role, at, appealDecideBy: addSeconds(at, timing.appealDecideSec) } });
  }
  const via: FirstInstance = { kind: 'first_instance', role, decision: m, delivery: s.delivery };
  return ok(m.outcome === 'accept' ? { ...base, kind: 'Released', via } : rejected(s, via, at));
}

function escalationDecision(s: Extract<EscrowState, { kind: 'Escalated' }>, m: Decision, at: Timestamp, beacon: BeaconFact | null | undefined, marginSec: number): R {
  if (m.role !== 'appeal') return fail('not_your_turn', "it is the appeal adjudicator's turn");
  const bound = decisionBindings(s, m, at, s.terms.adjudication.appealAdjudicator, s.escalation.appealDecideBy);
  if (!bound.ok) return bound;
  const attempt = sameAttempt(m, s.delivery.attempt);
  if (!attempt.ok) return attempt;
  const named = namesTheDelivery(m, s.delivery);
  if (!named.ok) return named;
  const signed = decisionFieldsProblem(m, true);
  if (signed) return fail('invalid_terms', signed);
  const seeded = beaconSeed(s, m, beacon, marginSec);
  if (!seeded.ok) return seeded;
  if (m.outcome === 'escalate') return fail('invalid_terms', 'the appeal adjudicator decides accept or reject; it cannot escalate');
  if (m.outcome === 'cure') return fail('invalid_terms', 'the appeal adjudicator cannot return a delivery for cure: the escalation published the primary seed and fixed the appeal round, so a defect here rejects (ADR-0062, crow#982)');
  const key = decidedKeyProblem(s.terms, s.delivery, m);
  if (key) return fail('invalid_terms', key);
  const base = { id: s.id, terms: s.terms, beaconSource: s.beaconSource, settledAt: at };
  const via = { kind: 'escalation' as const, decision: m };
  return ok(m.outcome === 'accept' ? { ...base, kind: 'Released', via } : rejected(s, via, at));
}

function settled(s: Extract<EscrowState, { kind: 'Released' | 'Refunded' }>, e: EscrowEvent): R {
  return fail('invalid_state', e.type === 'decide' ? NO_PARTY_APPEAL : `commitment is ${s.kind}`);
}

type Settleable = Extract<EscrowState, { kind: SettleableKind }>;

const SETTLEABLE: ReadonlySet<EscrowState['kind']> = new Set<SettleableKind>(['Held', 'Delivered', 'FallbackJudging', 'Escalated', 'Rejected']);
const settleable = (s: EscrowState): s is Settleable => SETTLEABLE.has(s.kind);

const graceOpen = (s: EscrowState, at: Timestamp): R<true> =>
  s.kind !== 'Rejected' || before(at, s.graceEndsAt) ? ok(true) : fail('deadline_passed', `the reject's grace period ended at ${s.graceEndsAt}: the price goes back to the buyer (ADR-0048)`);

export function takesLateWork(s: EscrowState, m: MutualSettlement, at: Timestamp): boolean {
  if (s.kind !== 'Held' || !m.releaseKey) return false;
  return s.returned === undefined || (m.deliveryHash !== null && !before(at, s.terms.timing.deliverBy) && !s.cure?.returned.includes(m.deliveryHash));
}

function lateDelivery(s: Extract<Settleable, { kind: 'Held' }>, m: MutualSettlement, d: Delivery | undefined, released: SealedKey | undefined): R<true> {
  if (m.deliveryHash === null) return m.releaseKey ? fail('invalid_terms', 'releaseKey needs a delivery') : ok(true);
  if (!m.releaseKey) return ok(true);
  if (!d) return fail('invalid_terms', `the settlement releases the key of delivery ${m.deliveryHash}, but carries no delivery`);
  if (d.commitmentId.toLowerCase() !== s.id.toLowerCase()) return fail('invalid_terms', 'the carried delivery is for another commitment');
  if (deliveryHash(d) !== m.deliveryHash) return fail('invalid_terms', `the carried delivery does not hash to the signed deliveryHash ${m.deliveryHash}; it hashes to ${deliveryHash(d)}`);
  return releasesCommittedKey(d, s.terms.buyer, 'a settlement that releases the key', released);
}

function mutualSettle(s: Settleable, e: Extract<EscrowEvent, { type: 'mutual_settle' }>, profile: SettlementProfile): R {
  const m = e.message;
  if (m.commitmentId !== s.id) return fail('invalid_terms', 'settlement is for another commitment');
  if (profile === 'phase_one') {
    const other = m.payouts.find((p) => !sameAddress(p.to, s.terms.buyerPaymentAddress) && !sameAddress(p.to, s.terms.sellerPayoutAddress));
    if (other) return fail('invalid_terms', `payout recipient ${other.to} is neither the buyer's payment address nor the seller's payout address: the phase-one contracts pay a mutual settlement to those two only (ADR-0031 §4, ADR-0033)`);
  }
  const live = messageLive(m, e.at);
  if (!live.ok) return live;
  const open = graceOpen(s, e.at);
  if (!open.ok) return open;
  const side = sideOfReject(s, m);
  if (!side.ok) return side;
  const posted = s.kind === 'Held' ? s.returned : s.delivery;
  if (s.kind === 'Held' && (!posted || takesLateWork(s, m, e.at))) {
    const late = lateDelivery(s, m, e.delivery, e.released);
    if (!late.ok) return late;
  } else if (posted && m.deliveryHash !== deliveryHash(posted)) {
    return fail('invalid_terms', 'deliveryHash does not name the current delivery');
  } else if (posted && m.releaseKey) {
    const keyed = releasesCommittedKey(posted, s.terms.buyer, 'a settlement that releases the key', e.released);
    if (!keyed.ok) return keyed;
  }
  const why = mutualSettlementProblem(m, s.terms, e.rule);
  if (why !== undefined) return fail('invalid_terms', why);
  return ok({
    kind: 'Settled',
    id: s.id,
    terms: s.terms,
    beaconSource: s.beaconSource,
    settledAt: e.at,
    from: s.kind,
    settlement: m,
    payouts: m.payouts,
    keyReleased: m.releaseKey,
  });
}

const wrongState = (s: EscrowState, e: EscrowEvent): R => fail('invalid_state', `${e.type} is not allowed in ${s.kind}`);
const tooEarly = (deadline: Timestamp): R => fail('invalid_state', `deadline ${deadline} has not passed`);

export const REJECT_FIRST = 'afterReject is true, and no reject holds the price: sign a message for after a reject only once the deal is Rejected (ADR-0048)';
export const ENDED_BY_REJECT = 'afterReject is false, and an adjudicator has rejected the work: the reject ended every accept and settlement signed before it, so sign a new one with afterReject true (ADR-0048)';

export const RETURNED_ACCEPT_LATE = 'deliverBy has passed on a delivery that was returned for cure, so the buyer alone can no longer accept it: anyone may reclaim the hold now, and the accept would show the key to a buyer who could then take the refund too. If both still want the deal, sign a settlement that names the delivery (hold.md 7.2 and 7.6, D142)';

function sideOfReject(s: EscrowState, m: { afterReject: boolean }): R<true> {
  return m.afterReject === (s.kind === 'Rejected') ? ok(true) : fail('invalid_terms', m.afterReject ? REJECT_FIRST : ENDED_BY_REJECT);
}

export const CANCEL_NOT_APPLIED =
  "this settlement does not apply the seller's cancel: the deployment's contracts have no cancel, so a refund before deliverBy needs a settlement both parties sign (hold.md 7.6 and 7.7, ADR-0073)";
export const CANCEL_AFTER_DELIVERY =
  'a delivery has been posted for this deal, so the seller alone can no longer cancel it: the buyer may still accept that delivery. A refund now needs a settlement both parties sign (hold.md 7.7 rule 2, ADR-0073)';
export const CANCEL_LATE = 'deliverBy has passed, so the seller can no longer cancel: anyone may reclaim the hold now, which refunds the buyer in the same way (hold.md 7.7 rule 2, ADR-0073)';

function cancelOf(s: Extract<EscrowState, { kind: 'Held' }>, m: Cancel, at: Timestamp, appliesCancel: boolean): R {
  if (!appliesCancel) return fail('invalid_terms', CANCEL_NOT_APPLIED);
  if (m.commitmentId !== s.id) return fail('invalid_terms', 'the cancel is for another commitment');
  if (!sameAddress(m.seller, s.terms.seller)) return fail('invalid_signature', "the cancel names another account than the terms' seller");
  const live = messageLive(m, at);
  if (!live.ok) return live;
  if (!before(at, s.terms.timing.deliverBy)) return fail('deadline_passed', CANCEL_LATE);
  if (s.returned) return fail('invalid_state', CANCEL_AFTER_DELIVERY);
  return ok({ kind: 'Refunded', id: s.id, terms: s.terms, beaconSource: s.beaconSource, settledAt: at, via: { kind: 'cancel', cancel: m } });
}

function earlyAcceptOf(s: EscrowState & { terms: AnyCommitmentTerms }, d: Delivery, m: EarlyAccept, at: Timestamp, released: SealedKey | undefined): R {
  if (!sameAddress(m.buyer, s.terms.buyer)) return fail('invalid_signature', 'early acceptance is not from the buyer');
  if (m.commitmentId !== s.id || m.attempt !== d.attempt) return fail('invalid_terms', 'early acceptance is for another commitment or attempt');
  const side = sideOfReject(s, m);
  if (!side.ok) return side;
  const named = namesTheDelivery(m, d);
  if (!named.ok) return named;
  const live = messageLive(m, at);
  if (!live.ok) return live;
  const open = graceOpen(s, at);
  if (!open.ok) return open;
  const keyed = releasesCommittedKey(d, s.terms.buyer, 'an early accept', released);
  if (!keyed.ok) return keyed;
  if (s.kind === 'Rejected') {
    return ok({ kind: 'Released', id: s.id, terms: s.terms, beaconSource: s.beaconSource, settledAt: at, via: { kind: 'accept_after_reject', earlyAccept: m, reject: s.via } });
  }
  return ok({ kind: 'Released', id: s.id, terms: s.terms, beaconSource: s.beaconSource, settledAt: at, via: { kind: 'early_accept', earlyAccept: m } });
}

export function step(s: EscrowState, e: EscrowEvent, profile: SettlementProfile = 'full', beaconMarginSec = 0, appliesCure = false, appliesCancel = false): R {
  if (!validTime(e.at)) return fail('invalid_terms', `event time ${e.at} is not a timestamp`);
  if (e.type === 'cancel' && s.kind !== 'Held' && settleable(s)) return fail('invalid_state', `${CANCEL_AFTER_DELIVERY} (the deal is ${s.kind})`);
  if (e.type === 'mutual_settle' && settleable(s)) return mutualSettle(s, e, profile);
  switch (s.kind) {
    case 'Offered':
      if (e.type === 'adjudicator_accept') return adjudicatorAccept(s, e);
      if (e.type === 'agree') return fail('acceptance_missing', 'the primary adjudicator has not accepted yet');
      break;
    case 'AcceptedByAdjudicator':
      if (e.type === 'agree') return agree(s, e);
      break;
    case 'Agreed':
      if (e.type === 'fund') return fund(s, e, profile);
      if (e.type === 'expire') {
        if (!reached(e.at, s.terms.timing.fundBy)) return tooEarly(s.terms.timing.fundBy);
        return ok({ kind: 'Expired', id: s.id, terms: s.terms, beaconSource: s.beaconSource, from: s.kind, expiredAt: e.at });
      }
      break;
    case 'Held':
      if (e.type === 'deliver') return deliver(s, e);
      if (e.type === 'cancel') return cancelOf(s, e.message, e.at, appliesCancel);
      if (e.type === 'early_accept' && s.returned && !before(e.at, s.terms.timing.deliverBy)) return fail('deadline_passed', RETURNED_ACCEPT_LATE);
      if (e.type === 'early_accept' && s.returned) return earlyAcceptOf(s, s.returned, e.message, e.at, e.released);
      if (e.type === 'reclaim') {
        if (!reached(e.at, s.terms.timing.deliverBy)) return tooEarly(s.terms.timing.deliverBy);
        return ok({ kind: 'Refunded', id: s.id, terms: s.terms, beaconSource: s.beaconSource, settledAt: e.at, via: { kind: 'reclaim' } });
      }
      break;
    case 'Delivered':
      if (e.type === 'decide') return firstInstance(s, e.message, e.at, e.beacon, profile, beaconMarginSec, appliesCure);
      if (e.type === 'early_accept') return earlyAcceptOf(s, s.delivery, e.message, e.at, e.released);
      if (e.type === 'trigger_fallback') {
        if (!reached(e.at, s.terms.timing.judgeBy)) return tooEarly(s.terms.timing.judgeBy);
        return ok({ ...s, kind: 'FallbackJudging', fallbackSince: e.at });
      }
      break;
    case 'FallbackJudging':
      if (e.type === 'decide') return firstInstance(s, e.message, e.at, e.beacon, profile, beaconMarginSec, appliesCure);
      if (e.type === 'trigger_default') {
        if (!reached(e.at, s.terms.timing.fallbackBy)) return tooEarly(s.terms.timing.fallbackBy);
        return ok({ kind: 'Defaulted', id: s.id, terms: s.terms, beaconSource: s.beaconSource, acceptance: s.acceptance, hold: s.hold, from: s.kind, defaultedAt: e.at });
      }
      break;
    case 'Escalated':
      if (e.type === 'decide') return escalationDecision(s, e.message, e.at, e.beacon, beaconMarginSec);
      if (e.type === 'trigger_default') {
        if (!reached(e.at, s.escalation.appealDecideBy)) return tooEarly(s.escalation.appealDecideBy);
        return ok({ kind: 'Defaulted', id: s.id, terms: s.terms, beaconSource: s.beaconSource, acceptance: s.acceptance, hold: s.hold, from: s.kind, defaultedAt: e.at });
      }
      break;
    case 'Rejected':
      if (e.type === 'early_accept') return earlyAcceptOf(s, s.delivery, e.message, e.at, e.released);
      if (e.type === 'trigger_refund') {
        if (!reached(e.at, s.graceEndsAt)) return tooEarly(s.graceEndsAt);
        return ok({ kind: 'Refunded', id: s.id, terms: s.terms, beaconSource: s.beaconSource, settledAt: e.at, via: s.via });
      }
      break;
    case 'Defaulted':
      if (e.type === 'apply_default_outcome') {
        return ok({ kind: 'Refunded', id: s.id, terms: s.terms, beaconSource: s.beaconSource, settledAt: e.at, via: { kind: 'default_outcome', from: s.from } });
      }
      break;
    case 'Released':
    case 'Refunded':
      return settled(s, e);
    case 'Expired':
    case 'Settled':
      break;
  }
  if ((s.kind === 'Offered' || s.kind === 'AcceptedByAdjudicator') && e.type === 'expire') {
    if (!reached(e.at, s.terms.timing.offerExpiresAt)) return tooEarly(s.terms.timing.offerExpiresAt);
    return ok({ kind: 'Expired', id: s.id, terms: s.terms, beaconSource: s.beaconSource, from: s.kind, expiredAt: e.at });
  }
  return wrongState(s, e);
}
