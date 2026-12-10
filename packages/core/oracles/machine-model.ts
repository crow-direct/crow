import { encodePacked, keccak256, stringToHex, type Hex } from 'viem';

export type Profile = 'phase_one' | 'full';
export type Source = 'sim' | 'drand-quicknet';
export type Role = 'primary' | 'fallback' | 'appeal';
export type Outcome = 'accept' | 'reject' | 'escalate';
export type When = 'normal' | 'before' | 'at' | 'after';
export type Edge = -1 | 0 | 1;
export type Code =
  | 'invalid_signature'
  | 'scope_exceeded'
  | 'mandate_expired'
  | 'nonce_reused'
  | 'rulebook_unknown'
  | 'invalid_terms'
  | 'deadline_passed'
  | 'insufficient_funds'
  | 'invalid_state'
  | 'submission_limit_reached'
  | 'coverage_exceeded'
  | 'acceptance_missing'
  | 'acceptance_mismatch'
  | 'seed_mismatch'
  | 'policy_mismatch'
  | 'registry_mismatch'
  | 'not_your_turn'
  | 'member_not_admitted';

export const FAULTS = {
  offer: ['none', 'bad_time', 'id_mismatch', 'no_rulebook', 'rulebook_hash', 'nonce_used', 'scope_expired', 'scope_role', 'scope_cap', 'scope_cap_token', 'mode', 'disclosure_below_min', 'public_sealed', 'private_unsealed', 'appeal_window', 'timing_window', 'timing_order', 'max_submissions_allowed', 'max_submissions_over_rulebook', 'appeal_decide_zero', 'zero_hold', 'zero_price', 'hold_max', 'hold_over', 'rulebook_mode', 'token_not_allowed', 'fee_token_not_allowed', 'tokens_differ', 'settlement_token_differs', 'beacon_unknown', 'drand_source', 'mode_allowed', 'appeal_window_min', 'appeal_decide_one', 'judgment_below_public'],
  adjudicator_accept: ['none', 'bad_time', 'wrong_adjudicator', 'adjudicator_case', 'msg_expired', 'other_commitment', 'policy', 'registry', 'fee_amount', 'fee_token', 'bond', 'bond_token', 'unencumbered', 'unencumbered_token'],
  agree: ['none', 'bad_time', 'wrong_buyer', 'buyer_case', 'other_commitment', 'msg_expired', 'scope_expired', 'scope_role', 'scope_cap', 'daily', 'spent_token', 'daily_token', 'not_member'],
  fund: ['none', 'bad_time', 'permit2', 'wrong_from', 'other_commitment', 'msg_expired', 'valid_after', 'valid_before', 'scope_expired', 'scope_role', 'scope_cap', 'value', 'value_malformed', 'value_token', 'balance', 'balance_token', 'gas_token'],
  deliver: ['none', 'bad_time', 'other_commitment', 'attempt', 'no_key_primary', 'no_key_fallback', 'no_key_appeal', 'no_key_buyer', 'key_case'],
  early_accept: ['none', 'bad_time', 'wrong_buyer', 'other_commitment', 'attempt', 'other_delivery', 'msg_expired'],
  decide: ['none', 'bad_time', 'wrong_adjudicator', 'msg_expired', 'other_commitment', 'policy', 'registry', 'attempt', 'other_delivery', 'appeal_ground', 'signed_beacon', 'signed_beacon_differs', 'seed', 'no_beacon', 'beacon_round'],
  mutual_settle: ['none', 'bad_time', 'other_commitment', 'payout_stranger', 'payout_stranger_parties', 'msg_expired', 'named_delivery', 'release_key', 'release_key_no_dh', 'late_key', 'late_key_missing', 'late_key_other_commitment', 'late_key_hash', 'late_key_no_buyer', 'rule_disallowed', 'payout_token', 'payout_sum', 'payout_malformed'],
  file_appeal: ['none', 'bad_time', 'other_commitment', 'wrong_address', 'wrong_side', 'bond', 'fee', 'bond_token', 'fee_token'],
  expire: ['none', 'bad_time'],
  reclaim: ['none', 'bad_time'],
  trigger_fallback: ['none', 'bad_time'],
  trigger_default: ['none', 'bad_time'],
  apply_default_outcome: ['none', 'bad_time'],
  expire_appeal: ['none', 'bad_time'],
} as const;

export type Ev = keyof typeof FAULTS;
export const EVENTS = Object.keys(FAULTS) as Ev[];
export const PHASE_ONE_CUT: ReadonlySet<Ev> = new Set(['expire', 'trigger_default', 'apply_default_outcome']);

export const ROUTES = {
  release: [['decide', 'primary', 'accept']],
  reject: [['decide', 'primary', 'reject']],
  'escalate-accept': [['decide', 'primary', 'escalate'], ['decide', 'appeal', 'accept']],
  'escalate-reject': [['decide', 'primary', 'escalate'], ['decide', 'appeal', 'reject']],
  'escalate-default': [['decide', 'primary', 'escalate'], ['trigger_default'], ['apply_default_outcome']],
  'fallback-accept': [['trigger_fallback'], ['decide', 'fallback', 'accept']],
  'fallback-reject': [['trigger_fallback'], ['decide', 'fallback', 'reject']],
  'fallback-escalate': [['trigger_fallback'], ['decide', 'fallback', 'escalate'], ['decide', 'appeal', 'accept']],
  'fallback-default': [['trigger_fallback'], ['trigger_default'], ['apply_default_outcome']],
  early: [['early_accept']],
  'mutual-delivered': [['mutual_settle']],
  'mutual-delivered-key': [['mutual_settle', 'release_key']],
  'mutual-fallback': [['trigger_fallback'], ['mutual_settle']],
  'mutual-escalated': [['decide', 'primary', 'escalate'], ['mutual_settle']],
  'appeal-upheld': [['decide', 'primary', 'accept'], ['file_appeal'], ['decide', 'appeal', 'accept']],
  'appeal-overturned': [['decide', 'primary', 'reject'], ['file_appeal'], ['decide', 'appeal', 'accept']],
  'appeal-unfiled-expired': [['decide', 'primary', 'accept'], ['expire_appeal']],
  'appeal-filed-expired': [['trigger_fallback'], ['decide', 'fallback', 'reject'], ['file_appeal'], ['expire_appeal']],
  reclaim: [],
  'mutual-held': [],
  'mutual-held-late-key': [],
  'expire-offered': [],
  'expire-accepted': [],
  'expire-agreed': [],
} as const satisfies Record<string, ReadonlyArray<readonly [Ev, ...string[]]>>;
export type Route = keyof typeof ROUTES;

export interface Probe {
  stage: number;
  ev: Ev;
  fault: number;
  edge: Edge;
  when: When;
  role: Role;
  outcome: Outcome;
}

export interface History {
  profile: Profile;
  source: Source;
  shift: number;
  margin: number;
  price: bigint;
  fee: bigint;
  sealed: boolean;
  tight: boolean;
  route: Route;
  probes: Probe[];
}

export interface Deal {
  profile: Profile;
  source: Source;
  margin: number;
  price: bigint;
  fee: bigint;
  sealed: boolean;
  t0: number;
  offerExpiresAt: number;
  fundBy: number;
  deliverBy: number;
  judgeBy: number;
  fallbackBy: number;
  appealWindowSec: number;
  appealDecideSec: number;
}

export interface PlanStep {
  i: number;
  ev: Ev;
  fault: string;
  edge: Edge;
  when: When;
  role: Role;
  outcome: Outcome;
  at: number | null;
  round: number;
  adopt: boolean;
  backbone: boolean;
}

export interface Plan {
  deal: Deal;
  steps: PlanStep[];
}

export const START_MS = Date.parse('2026-12-03T09:00:00Z');
export const FAR_MS = Date.parse('2027-06-01T00:00:00Z');
export const BIG = 10n ** 40n;
export const SPENT = 1_000n;
export const GAS = 7n;
export const REQUIRED_BOND = 100n;
export const REQUIRED_FEE = 25n;
export const MAX_HOLD = 2n ** 120n - 1n;
const S = 1000;

export function dealOf(h: History): Deal {
  const t0 = START_MS + h.shift * S;
  return {
    profile: h.profile,
    source: h.source,
    margin: h.margin,
    price: h.price,
    fee: h.fee,
    sealed: h.sealed,
    t0,
    offerExpiresAt: t0 + 900 * S,
    fundBy: t0 + 1800 * S,
    deliverBy: t0 + 3600 * S,
    judgeBy: t0 + 4200 * S,
    fallbackBy: t0 + 4800 * S,
    appealWindowSec: h.profile === 'full' ? 300 : 0,
    appealDecideSec: 300,
  };
}

export type AppealSnap =
  | { kind: 'none'; appealBy: number; appealDecideBy: number }
  | { kind: 'open'; appeal: number; appealDecideBy: number; openedAt: number }
  | { kind: 'upheld' | 'overturned'; appeal: number; decision: number }
  | { kind: 'expired'; appeal: number | null };

export type ViaSnap =
  | { kind: 'first_instance'; role: 'primary' | 'fallback'; decision: number; delivery: number; appeal: AppealSnap }
  | { kind: 'early_accept'; earlyAccept: number }
  | { kind: 'escalation'; decision: number }
  | { kind: 'reclaim' }
  | { kind: 'default_outcome'; from: 'FallbackJudging' | 'Escalated' };

export interface HoldSnap {
  amount: string;
  token: string;
  funding: number;
  heldAt: number;
}

export interface Snap {
  kind: string;
  offer: number;
  source: string;
  sellerSignature?: number;
  acceptance?: number;
  agree?: number;
  hold?: HoldSnap;
  delivery?: number;
  attempt?: number;
  fallbackSince?: number;
  escalation?: { by: string; at: number; appealDecideBy: number };
  from?: string;
  defaultedAt?: number;
  expiredAt?: number;
  settledAt?: number;
  via?: ViaSnap;
  settlement?: number;
  payouts?: number;
  keyReleased?: boolean;
}

export interface MState {
  snap: Snap | null;
  buyerEnvelope: boolean;
  firstOutcome: Outcome | null;
  label: string | null;
}

export interface Expected {
  fails: Code[];
  snap: Snap | null;
  offered: Snap | null;
  posted: string | null;
  rounds: [number | null, number | null];
  foreign: [number | null, number | null];
}

export const FUNDED_KINDS = ['Held', 'Delivered', 'FallbackJudging', 'Escalated'] as const;

export function faultOf(ev: Ev, index: number): string {
  const list = FAULTS[ev];
  return list[index % list.length]!;
}

const ACTION_DEADLINE = (d: Deal, s: Snap | null, ev: Ev): number | undefined => {
  const k = s?.kind;
  if (ev === 'offer' || ev === 'adjudicator_accept' || ev === 'agree') return d.offerExpiresAt;
  if (ev === 'fund') return d.fundBy;
  if (ev === 'deliver') return d.deliverBy;
  if (ev === 'decide') {
    if (k === 'Delivered') return d.judgeBy;
    if (k === 'FallbackJudging') return d.fallbackBy;
    if (k === 'Escalated') return s!.escalation!.appealDecideBy;
    if (s?.via?.kind === 'first_instance' && s.via.appeal.kind === 'open') return s.via.appeal.appealDecideBy;
    return undefined;
  }
  if (ev === 'file_appeal' && s?.via?.kind === 'first_instance' && s.via.appeal.kind === 'none') return s.via.appeal.appealBy;
  return undefined;
};

const TRIGGER_DEADLINE = (d: Deal, s: Snap | null, ev: Ev): number | undefined => {
  const k = s?.kind;
  if (ev === 'expire') return k === 'Agreed' ? d.fundBy : d.offerExpiresAt;
  if (ev === 'reclaim') return d.deliverBy;
  if (ev === 'trigger_fallback') return d.judgeBy;
  if (ev === 'trigger_default') return k === 'Escalated' ? s!.escalation!.appealDecideBy : d.fallbackBy;
  if (ev === 'expire_appeal' && s?.via?.kind === 'first_instance') {
    const a = s.via.appeal;
    if (a.kind === 'none') return a.appealBy;
    if (a.kind === 'open') return a.appealDecideBy;
  }
  return undefined;
};

export function timeOf(d: Deal, s: Snap | null, ev: Ev, when: When): number {
  const action = ACTION_DEADLINE(d, s, ev);
  const trigger = TRIGGER_DEADLINE(d, s, ev);
  const deadline = action ?? trigger;
  if (deadline === undefined) return d.t0 + 4000 * S;
  if (when === 'before') return deadline - S;
  if (when === 'at') return deadline;
  if (when === 'after') return deadline + S;
  return action !== undefined ? deadline - 30 * S : deadline + 30 * S;
}

const BEACONS: Record<Source, { genesis: number; period: number }> = {
  sim: { genesis: 1, period: 1 },
  'drand-quicknet': { genesis: 1692803367, period: 3 },
};

const roundAt = (source: Source, t: number): number => {
  const { genesis, period } = BEACONS[source];
  return t < genesis ? 0 : Math.floor((t - genesis) / period) + 1;
};

export const roundAfter = (source: Source, lastChoiceSec: number, marginSec: number): number => roundAt(source, lastChoiceSec + marginSec) + 1;

export function settlementRound(d: Deal, s: Snap | null, role: Role): number | null {
  if (!s) return null;
  if (role === 'fallback') return s.kind === 'Delivered' || s.kind === 'FallbackJudging' ? roundAfter(d.source, Math.floor(d.judgeBy / S) - 1, d.margin) : null;
  if (role === 'appeal') {
    if (s.kind === 'Escalated') return roundAfter(d.source, Math.floor(s.escalation!.at / S), d.margin);
    if (s.via?.kind === 'first_instance' && s.via.appeal.kind === 'open') return roundAfter(d.source, Math.floor(s.via.appeal.openedAt / S), d.margin);
  }
  return null;
}

export const beaconValue = (round: number): Hex => keccak256(stringToHex(`oracle-beacon/${round}`));

export const panelSeedOf = (id: Hex, role: Role, attempt: number, value: Hex): Hex => keccak256(encodePacked(['bytes32', 'string', 'uint8', 'bytes32'], [id, role, attempt, value]));

export function numbers(d: Deal, st: PlanStep) {
  const e = BigInt(st.edge);
  const f = st.fault;
  const at = st.at ?? d.t0;
  const total = d.price + d.fee;
  const edgeTime = at + st.edge * S;
  return {
    msgExpires: f === 'msg_expired' ? edgeTime : FAR_MS,
    scopeExpires: f === 'scope_expired' ? edgeTime : FAR_MS,
    cap: f === 'scope_cap' ? d.price + e : BIG,
    maxDaily: f === 'daily' ? SPENT + d.price + e : BIG,
    validAfter: f === 'valid_after' ? edgeTime : at - 60 * S,
    validBefore: f === 'valid_before' ? edgeTime : at + 3600 * S,
    value: f === 'value' ? total + e : total,
    balance: f === 'balance' ? total + GAS + e : total + GAS + 1000n,
    bond: st.ev === 'adjudicator_accept' && f === 'bond' ? (d.profile === 'phase_one' ? BigInt(st.edge + 1) : d.price + e) : d.profile === 'phase_one' ? 0n : d.price,
    unencumbered: f === 'unencumbered' ? d.price + e : d.price,
    payoutTotal: f === 'payout_sum' ? d.price + e : d.price,
    appealBond: st.ev === 'file_appeal' && f === 'bond' ? REQUIRED_BOND + e : REQUIRED_BOND,
    appealFee: st.ev === 'file_appeal' && f === 'fee' ? REQUIRED_FEE + e : REQUIRED_FEE,
  };
}

export interface OfferShape {
  level: 'public' | 'judgment' | 'private';
  sealed: boolean;
  mode: string;
  appealWindowSec: number;
  appealDecideSec: number;
  maxSubmissions: number;
  judgeWindowSec: number;
  ordered: boolean;
  price: bigint;
  fee: bigint;
  feeToken: string;
  settlementToken: string;
  rulebook: { disclosureMin: 'public' | 'judgment' | 'private';
    minAppealWindow: number; maxSubmissions: number; minAppealDecide: number; modes: string[]; tokens: string[]; source: string };
}

export function offerShape(d: Deal, fault: string): OfferShape {
  const f = fault;
  return {
    level: f === 'disclosure_below_min' ? 'private' : f === 'public_sealed' ? 'public' : f === 'private_unsealed' || f === 'judgment_below_public' ? 'judgment' : d.sealed ? 'judgment' : 'public',
    sealed: f === 'public_sealed' || f === 'disclosure_below_min' || f === 'judgment_below_public' ? true : f === 'private_unsealed' ? false : d.sealed,
    mode: f === 'mode' || f === 'mode_allowed' ? 'settle_after_window' : 'guaranteed_on_decision',
    appealWindowSec: f === 'appeal_window' ? (d.profile === 'full' ? 0 : 300) : d.appealWindowSec,
    appealDecideSec: f === 'appeal_decide_zero' ? 0 : f === 'appeal_decide_one' ? 1 : d.appealDecideSec,
    maxSubmissions: f === 'max_submissions_allowed' || f === 'max_submissions_over_rulebook' ? 2 : 1,
    judgeWindowSec: f === 'timing_window' ? 60 : 600,
    ordered: f !== 'timing_order',
    price: f === 'zero_hold' || f === 'zero_price' ? 0n : f === 'hold_max' ? MAX_HOLD - d.fee : f === 'hold_over' ? MAX_HOLD - d.fee + 1n : d.price,
    fee: f === 'zero_hold' ? 0n : f === 'zero_price' ? d.fee + 1n : d.fee,
    feeToken: f === 'fee_token_not_allowed' ? 'tXXX' : f === 'tokens_differ' ? 'tEUR' : 'tUSD',
    settlementToken: f === 'settlement_token_differs' ? 'tEUR' : 'tUSD',
    rulebook: {
      disclosureMin: f === 'judgment_below_public' ? 'public' : 'judgment',
      maxSubmissions: f === 'max_submissions_allowed' ? 2 : 1,
      minAppealDecide: f === 'appeal_decide_zero' || f === 'appeal_decide_one' ? 0 : 300,
      minAppealWindow: f === 'appeal_window_min' ? 300 : 0,
      modes: f === 'rulebook_mode' ? [] : f === 'mode_allowed' ? ['guaranteed_on_decision', 'settle_after_window'] : ['guaranteed_on_decision'],
      tokens: f === 'token_not_allowed' ? ['tEUR'] : f === 'tokens_differ' || f === 'settlement_token_differs' ? ['tUSD', 'tEUR'] : ['tUSD'],
      source: f === 'beacon_unknown' ? 'drand-mainnet' : f === 'drand_source' ? 'drand-quicknet' : d.source,
    },
  };
}

const RANK = { private: 0, judgment: 1, public: 2 } as const;

function offerFails(d: Deal, st: PlanStep): Code[] {
  const f = st.fault;
  const at = st.at!;
  const n = numbers(d, st);
  const sh = offerShape(d, f);
  const rb = sh.rulebook;
  const p1 = d.profile === 'phase_one';
  const hold = sh.price + sh.fee;
  const out: Code[] = [];
  const add = (c: boolean, code: Code) => c && out.push(code);
  add(f === 'id_mismatch', 'invalid_terms');
  add(f === 'no_rulebook' || f === 'rulebook_hash', 'rulebook_unknown');
  add(f === 'nonce_used', 'nonce_reused');
  add(at >= d.offerExpiresAt, 'deadline_passed');
  add(at >= n.scopeExpires, 'mandate_expired');
  add(f === 'scope_role', 'scope_exceeded');
  add(f === 'scope_cap_token', 'invalid_terms');
  add(f !== 'scope_cap_token' && n.cap < sh.price, 'scope_exceeded');
  add(sh.mode !== 'guaranteed_on_decision', 'invalid_terms');
  add(RANK[sh.level] < RANK[rb.disclosureMin], 'invalid_terms');
  add((sh.level === 'public') === sh.sealed, 'invalid_terms');
  add(p1 && sh.appealWindowSec !== 0, 'invalid_terms');
  add(!sh.ordered || sh.judgeWindowSec < 120 || sh.appealDecideSec < rb.minAppealDecide || (!p1 && sh.appealWindowSec < rb.minAppealWindow), 'invalid_terms');
  add(p1 && sh.maxSubmissions !== 1, 'invalid_terms');
  add(p1 && sh.appealDecideSec < 1, 'invalid_terms');
  add(p1 && hold === 0n, 'invalid_terms');
  add(p1 && hold > MAX_HOLD, 'invalid_terms');
  add(!rb.modes.includes(sh.mode), 'invalid_terms');
  add(sh.maxSubmissions > rb.maxSubmissions, 'invalid_terms');
  add(![sh.feeToken, sh.settlementToken, 'tUSD'].every((t) => rb.tokens.includes(t)), 'invalid_terms');
  add(sh.feeToken !== 'tUSD' || sh.settlementToken !== 'tUSD', 'invalid_terms');
  add(rb.source !== 'sim' && rb.source !== 'drand-quicknet', 'invalid_terms');
  return out;
}

export function offeredSnap(d: Deal, st: PlanStep): Snap {
  return { kind: 'Offered', offer: st.i, source: offerShape(d, st.fault).rulebook.source, sellerSignature: st.i };
}

function scopeFails(st: PlanStep, n: ReturnType<typeof numbers>, price: bigint, out: Code[]): void {
  if (st.at! >= n.scopeExpires) out.push('mandate_expired');
  if (st.fault === 'scope_role') out.push('scope_exceeded');
  if (n.cap < price) out.push('scope_exceeded');
}

function decideFails(d: Deal, s: Snap, ms: MState, st: PlanStep, out: Code[]): void {
  const f = st.fault;
  const at = st.at!;
  const n = numbers(d, st);
  const p1 = d.profile === 'phase_one';
  const appealCase = s.kind === 'Released' || s.kind === 'Refunded';
  const turn: Role = s.kind === 'Delivered' ? 'primary' : s.kind === 'FallbackJudging' ? 'fallback' : 'appeal';
  if (st.role !== turn) out.push('not_your_turn');
  if (f === 'wrong_adjudicator') out.push('not_your_turn');
  if (at >= ACTION_DEADLINE(d, s, 'decide')!) out.push('deadline_passed');
  if (at >= n.msgExpires) out.push('deadline_passed');
  if (f === 'other_commitment' || f === 'attempt' || f === 'other_delivery') out.push('invalid_terms');
  if (f === 'policy') out.push('policy_mismatch');
  if (f === 'registry') out.push('registry_mismatch');
  if (f === 'appeal_ground' && (s.kind === 'Delivered' || s.kind === 'FallbackJudging' || (s.kind === 'Escalated' && p1))) out.push('invalid_terms');
  if (st.role === 'primary') {
    if (p1 && (f === 'signed_beacon' || f === 'signed_beacon_differs')) out.push('invalid_terms');
    if (f === 'seed') out.push('seed_mismatch');
  } else if (st.role === turn) {
    if (f === 'seed' || f === 'no_beacon' || f === 'signed_beacon_differs' || (f === 'beacon_round' && st.edge !== 0)) out.push('seed_mismatch');
  }
  if ((s.kind === 'Escalated' || appealCase) && st.outcome === 'escalate') out.push('invalid_terms');
  void ms;
}

function mutualFails(d: Deal, s: Snap, ms: MState, st: PlanStep, out: Code[]): void {
  const f = st.fault;
  const n = numbers(d, st);
  if (f === 'other_commitment') out.push('invalid_terms');
  if (d.profile === 'phase_one' && (f === 'payout_stranger' || f === 'payout_stranger_parties')) out.push('invalid_terms');
  if (st.at! >= n.msgExpires) out.push('deadline_passed');
  if (s.kind === 'Held') {
    if (f === 'release_key' || f === 'release_key_no_dh' || f === 'late_key_missing' || f === 'late_key_other_commitment' || f === 'late_key_hash' || f === 'late_key_no_buyer') out.push('invalid_terms');
  } else {
    if (f === 'named_delivery' || f === 'release_key_no_dh' || f.startsWith('late_key')) out.push('invalid_terms');
    if (f === 'release_key' && !ms.buyerEnvelope) out.push('invalid_terms');
  }
  if (f === 'rule_disallowed' || f === 'payout_token' || f === 'payout_malformed' || f === 'payout_stranger_parties' || n.payoutTotal !== d.price) out.push('invalid_terms');
}

function appealFails(d: Deal, s: Snap, ms: MState, st: PlanStep, out: Code[]): void {
  const via = s.via;
  if (d.profile === 'phase_one' || via?.kind !== 'first_instance') return void out.push('invalid_state');
  const a = via.appeal;
  const at = st.at!;
  const f = st.fault;
  if (st.ev === 'expire_appeal') {
    if (a.kind === 'none' ? at < a.appealBy : a.kind === 'open' ? at < a.appealDecideBy : true) out.push('invalid_state');
    return;
  }
  if (st.ev === 'decide') {
    if (a.kind !== 'open') return void out.push('invalid_state');
    return decideFails(d, s, ms, st, out);
  }
  if (a.kind !== 'none') return void out.push('invalid_state');
  const n = numbers(d, st);
  if (f === 'other_commitment' || f === 'wrong_side' || f === 'bond_token' || f === 'fee_token') out.push('invalid_terms');
  if (at >= a.appealBy) out.push('deadline_passed');
  if (f === 'wrong_address') out.push('invalid_signature');
  if (n.appealBond < REQUIRED_BOND || n.appealFee < REQUIRED_FEE) out.push('insufficient_funds');
}

export function failsOf(d: Deal, ms: MState, st: PlanStep): Code[] {
  if (st.at === null) return ['invalid_terms'];
  if (st.ev === 'offer') return offerFails(d, st);
  const s = ms.snap!;
  const k = s.kind;
  const f = st.fault;
  const at = st.at;
  const n = numbers(d, st);
  const p1 = d.profile === 'phase_one';
  const out: Code[] = [];
  const trigger = (deadline: number) => at < deadline && out.push('invalid_state');
  switch (st.ev) {
    case 'adjudicator_accept':
      if (k !== 'Offered') return ['invalid_state'];
      if (f === 'wrong_adjudicator') out.push('not_your_turn');
      if (at >= d.offerExpiresAt || at >= n.msgExpires) out.push('deadline_passed');
      if (f === 'other_commitment' || f === 'fee_amount' || f === 'fee_token') out.push('acceptance_mismatch');
      if (f === 'policy') out.push('policy_mismatch');
      if (f === 'registry') out.push('registry_mismatch');
      if (p1) {
        if (f === 'bond_token' || n.bond !== 0n) out.push('acceptance_mismatch');
      } else {
        if (f === 'bond_token' || f === 'unencumbered_token') out.push('invalid_terms');
        if ((f !== 'bond_token' && n.bond < d.price) || (f !== 'unencumbered_token' && n.unencumbered < d.price)) out.push('coverage_exceeded');
      }
      return out;
    case 'agree':
      if (k === 'Offered') return ['acceptance_missing'];
      if (k !== 'AcceptedByAdjudicator') return ['invalid_state'];
      if (f === 'wrong_buyer') out.push('invalid_signature');
      if (f === 'other_commitment' || f === 'spent_token' || f === 'daily_token') out.push('invalid_terms');
      if (at >= d.offerExpiresAt || at >= n.msgExpires) out.push('deadline_passed');
      scopeFails(st, n, d.price, out);
      if (SPENT + d.price > n.maxDaily) out.push('scope_exceeded');
      if (f === 'not_member') out.push('member_not_admitted');
      return out;
    case 'fund':
      if (k !== 'Agreed') return ['invalid_state'];
      if (p1 && f === 'permit2') out.push('invalid_terms');
      if (f === 'wrong_from') out.push('invalid_signature');
      if (f === 'other_commitment' || f === 'value_malformed' || f === 'value_token' || f === 'balance_token' || f === 'gas_token') out.push('invalid_terms');
      if (at >= d.fundBy || at >= n.msgExpires || at < n.validAfter || at >= n.validBefore) out.push('deadline_passed');
      scopeFails(st, n, d.price, out);
      if (n.value < d.price + d.fee || n.balance < d.price + d.fee + GAS) out.push('insufficient_funds');
      return out;
    case 'deliver':
      if (k !== 'Held') return ['invalid_state'];
      if (f === 'other_commitment' || f === 'no_key_primary' || f === 'no_key_fallback' || f === 'no_key_appeal') out.push('invalid_terms');
      if (at >= d.deliverBy) out.push('deadline_passed');
      if (f === 'attempt') out.push('submission_limit_reached');
      return out;
    case 'early_accept':
      if (k !== 'Delivered') return ['invalid_state'];
      if (f === 'wrong_buyer') out.push('invalid_signature');
      if (f === 'other_commitment' || f === 'attempt' || f === 'other_delivery' || !ms.buyerEnvelope) out.push('invalid_terms');
      if (at >= n.msgExpires) out.push('deadline_passed');
      return out;
    case 'decide':
      if (k === 'Released' || k === 'Refunded') {
        appealFails(d, s, ms, st, out);
        return out;
      }
      if (k !== 'Delivered' && k !== 'FallbackJudging' && k !== 'Escalated') return ['invalid_state'];
      decideFails(d, s, ms, st, out);
      return out;
    case 'mutual_settle':
      if (!(FUNDED_KINDS as readonly string[]).includes(k)) return ['invalid_state'];
      mutualFails(d, s, ms, st, out);
      return out;
    case 'file_appeal':
    case 'expire_appeal':
      if (k !== 'Released' && k !== 'Refunded') return ['invalid_state'];
      appealFails(d, s, ms, st, out);
      return out;
    case 'expire':
      if (k === 'Offered' || k === 'AcceptedByAdjudicator') trigger(d.offerExpiresAt);
      else if (k === 'Agreed') trigger(d.fundBy);
      else return ['invalid_state'];
      return out;
    case 'reclaim':
      if (k !== 'Held') return ['invalid_state'];
      trigger(d.deliverBy);
      return out;
    case 'trigger_fallback':
      if (k !== 'Delivered') return ['invalid_state'];
      trigger(d.judgeBy);
      return out;
    case 'trigger_default':
      if (k === 'FallbackJudging') trigger(d.fallbackBy);
      else if (k === 'Escalated') trigger(s.escalation!.appealDecideBy);
      else return ['invalid_state'];
      return out;
    case 'apply_default_outcome':
      return k === 'Defaulted' ? out : ['invalid_state'];
  }
  return ['invalid_state'];
}

const base = (s: Snap): Snap => ({ kind: s.kind, offer: s.offer, source: s.source });

function nextOf(d: Deal, ms: MState, st: PlanStep): MState {
  const s = ms.snap!;
  const at = st.at!;
  const i = st.i;
  const funded = (kind: string): Snap => ({ ...base(s), kind, acceptance: s.acceptance!, hold: s.hold! });
  const delivered = (kind: string): Snap => ({ ...funded(kind), delivery: s.delivery!, attempt: s.attempt! });
  const closed = (kind: 'Released' | 'Refunded', via: ViaSnap): Snap => ({ ...base(s), kind, settledAt: at, via });
  const keep = (snap: Snap, extra: Partial<MState> = {}): MState => ({ ...ms, snap, ...extra });
  switch (st.ev) {
    case 'adjudicator_accept':
      return keep({ ...base(s), kind: 'AcceptedByAdjudicator', sellerSignature: s.sellerSignature!, acceptance: i });
    case 'agree':
      return keep({ ...base(s), kind: 'Agreed', acceptance: s.acceptance!, agree: i });
    case 'fund':
      return keep({ ...base(s), kind: 'Held', acceptance: s.acceptance!, hold: { amount: (d.price + d.fee).toString(), token: 'tUSD', funding: i, heldAt: at } });
    case 'deliver':
      return keep({ ...funded('Delivered'), delivery: i, attempt: 1 }, { buyerEnvelope: st.fault !== 'no_key_buyer', label: `delivery:${i}` });
    case 'early_accept':
      return keep(closed('Released', { kind: 'early_accept', earlyAccept: i }));
    case 'trigger_fallback':
      return keep({ ...delivered('FallbackJudging'), fallbackSince: at });
    case 'trigger_default':
      return keep({ ...funded('Defaulted'), from: s.kind, defaultedAt: at });
    case 'apply_default_outcome':
      return keep(closed('Refunded', { kind: 'default_outcome', from: s.from as 'FallbackJudging' | 'Escalated' }));
    case 'reclaim':
      return keep(closed('Refunded', { kind: 'reclaim' }));
    case 'expire':
      return keep({ ...base(s), kind: 'Expired', from: s.kind, expiredAt: at });
    case 'mutual_settle':
      return keep({ ...base(s), kind: 'Settled', settledAt: at, from: s.kind, settlement: i, payouts: i, keyReleased: s.kind === 'Held' ? st.fault === 'late_key' : st.fault === 'release_key' });
    case 'decide': {
      if (s.kind === 'Released' || s.kind === 'Refunded') {
        const via = s.via as Extract<ViaSnap, { kind: 'first_instance' }>;
        const a = via.appeal as Extract<AppealSnap, { kind: 'open' }>;
        return keep({ ...s, via: { ...via, appeal: { kind: st.outcome === ms.firstOutcome ? 'upheld' : 'overturned', appeal: a.appeal, decision: i } } });
      }
      if (s.kind === 'Escalated') return keep(closed(st.outcome === 'accept' ? 'Released' : 'Refunded', { kind: 'escalation', decision: i }));
      const role = s.kind === 'Delivered' ? 'primary' : 'fallback';
      if (st.outcome === 'escalate') return keep({ ...delivered('Escalated'), escalation: { by: role, at, appealDecideBy: at + d.appealDecideSec * S } });
      const appealBy = at + d.appealWindowSec * S;
      const appeal: AppealSnap = d.profile === 'phase_one' ? { kind: 'expired', appeal: null } : { kind: 'none', appealBy, appealDecideBy: appealBy + d.appealDecideSec * S };
      return keep(closed(st.outcome === 'accept' ? 'Released' : 'Refunded', { kind: 'first_instance', role, decision: i, delivery: s.delivery!, appeal }), { firstOutcome: st.outcome });
    }
    case 'file_appeal':
    case 'expire_appeal': {
      const via = s.via as Extract<ViaSnap, { kind: 'first_instance' }>;
      const a = via.appeal;
      const appeal: AppealSnap =
        st.ev === 'file_appeal' ? { kind: 'open', appeal: i, appealDecideBy: (a as Extract<AppealSnap, { kind: 'none' }>).appealDecideBy, openedAt: at } : { kind: 'expired', appeal: a.kind === 'open' ? a.appeal : null };
      return keep({ ...s, via: { ...via, appeal } });
    }
  }
  return ms;
}

export const INITIAL: MState = { snap: null, buyerEnvelope: true, firstOutcome: null, label: null };

export function postedOf(ms: MState): string | null {
  const s = ms.snap;
  if (!s) return null;
  if (s.kind === 'Delivered' || s.kind === 'FallbackJudging' || s.kind === 'Escalated') return ms.label;
  if (s.kind === 'Released' || s.kind === 'Refunded') return s.via?.kind === 'first_instance' || s.via?.kind === 'escalation' || s.via?.kind === 'early_accept' ? ms.label : null;
  if (s.kind === 'Settled') return s.from === 'Held' ? null : ms.label;
  return null;
}

const observed = (d: Deal, ms: MState) => ({
  posted: postedOf(ms),
  rounds: [settlementRound(d, ms.snap, 'fallback'), settlementRound(d, ms.snap, 'appeal')] as [number | null, number | null],
  foreign: [null, null] as [null, null],
});

export function predict(d: Deal, ms: MState, st: PlanStep): { expected: Expected; next: MState } {
  const fails = [...new Set(failsOf(d, ms, st))].sort();
  if (st.ev === 'offer') {
    const offered = fails.length === 0 ? offeredSnap(d, st) : null;
    const next = offered && st.adopt && ms.snap === null ? { ...ms, snap: offered } : ms;
    return { expected: { fails, snap: next.snap, offered: next === ms ? offered : null, ...observed(d, next) }, next };
  }
  const next = fails.length === 0 ? nextOf(d, ms, st) : ms;
  return { expected: { fails, snap: next.snap, offered: null, ...observed(d, next) }, next };
}

export function model(p: Plan): Expected[] {
  let ms = INITIAL;
  return p.steps.map((st) => {
    const r = predict(p.deal, ms, st);
    ms = r.next;
    return r.expected;
  });
}

const BACKBONE_HEAD: ReadonlyArray<readonly [Ev, ...string[]]> = [['offer'], ['adjudicator_accept'], ['agree'], ['fund'], ['deliver']];

export function backboneOf(route: Route): ReadonlyArray<readonly [Ev, ...string[]]> {
  if (route === 'reclaim') return [...BACKBONE_HEAD.slice(0, 4), ['reclaim']];
  if (route === 'mutual-held') return [...BACKBONE_HEAD.slice(0, 4), ['mutual_settle']];
  if (route === 'mutual-held-late-key') return [...BACKBONE_HEAD.slice(0, 4), ['mutual_settle', 'late_key']];
  if (route === 'expire-offered') return [['offer'], ['expire']];
  if (route === 'expire-accepted') return [['offer'], ['adjudicator_accept'], ['expire']];
  if (route === 'expire-agreed') return [['offer'], ['adjudicator_accept'], ['agree'], ['expire']];
  return [...BACKBONE_HEAD, ...ROUTES[route]];
}

export const isTimeEdge = (st: PlanStep): boolean => st.at !== null && (st.when !== 'normal' || st.fault === 'msg_expired' || st.fault === 'scope_expired' || st.fault === 'valid_after' || st.fault === 'valid_before' || st.fault === 'beacon_round');

export function resolve(h: History): Plan {
  const d = dealOf(h);
  const backbone = backboneOf(h.route).filter(([ev]) => !(d.profile === 'phase_one' && PHASE_ONE_CUT.has(ev)));
  type Raw = Omit<PlanStep, 'i' | 'at' | 'round'>;
  const raw: Raw[] = [];
  for (let k = 0; k <= backbone.length; k++) {
    for (const p of h.probes) {
      if (Math.min(p.stage, backbone.length) !== k) continue;
      if (d.profile === 'phase_one' && PHASE_ONE_CUT.has(p.ev)) continue;
      raw.push({ ev: p.ev, fault: faultOf(p.ev, p.fault), edge: p.edge, when: p.when, role: p.role, outcome: p.outcome, adopt: false, backbone: false });
    }
    const b = backbone[k];
    if (!b) continue;
    const [ev, a, c] = b;
    const decide = ev === 'decide';
    raw.push({
      ev,
      fault: decide ? 'none' : (a ?? 'none'),
      edge: 0,
      when: h.tight ? (ev === 'early_accept' || ev === 'mutual_settle' || ev === 'apply_default_outcome' ? 'normal' : ['expire', 'reclaim', 'trigger_fallback', 'trigger_default', 'expire_appeal'].includes(ev) ? 'at' : 'before') : 'normal',
      role: decide ? (a as Role) : 'primary',
      outcome: decide ? (c as Outcome) : 'accept',
      adopt: ev === 'offer',
      backbone: true,
    });
  }
  const steps: PlanStep[] = [];
  let ms = INITIAL;
  for (const r of raw) {
    if (r.ev !== 'offer' && ms.snap === null) continue;
    const round = settlementRound(d, ms.snap, r.role) ?? 1;
    const st: PlanStep = { ...r, i: steps.length, at: r.fault === 'bad_time' ? null : timeOf(d, ms.snap, r.ev, r.when), round: r.fault === 'beacon_round' ? round + r.edge : round };
    steps.push(st);
    ms = predict(d, ms, st).next;
  }
  return { deal: d, steps };
}
