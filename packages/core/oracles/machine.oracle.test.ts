import { differs, oracleProperty, pass, violation, type Observation, type Verdict } from '@tanstack/oracles';
import fc from 'fast-check';
import { drive, type StepObservation } from './machine-driver.js';
import { EVENTS, FAULTS, isTimeEdge, model, resolve, ROUTES, type Code, type Edge, type Ev, type Expected, type History, type Plan, type Probe, type Route } from './machine-model.js';

const probe: fc.Arbitrary<Probe> = fc.record({
  stage: fc.integer({ min: 0, max: 9 }),
  ev: fc.constantFrom(...EVENTS),
  fault: fc.integer({ min: 0, max: 40 }),
  edge: fc.constantFrom<Edge>(-1, 0, 1),
  when: fc.constantFrom('normal' as const, 'normal' as const, 'before' as const, 'at' as const, 'after' as const),
  role: fc.constantFrom('primary' as const, 'fallback' as const, 'appeal' as const),
  outcome: fc.constantFrom('accept' as const, 'reject' as const, 'escalate' as const),
});

const arbitrary: fc.Arbitrary<History> = fc.record({
  profile: fc.constantFrom('phase_one' as const, 'full' as const),
  source: fc.constantFrom('sim' as const, 'drand-quicknet' as const),
  shift: fc.integer({ min: 0, max: 2 }),
  margin: fc.integer({ min: 0, max: 2 }),
  price: fc.bigInt({ min: 1n, max: 5_000_000_000n }),
  fee: fc.constantFrom(0n, 1n, 50_000_000n),
  sealed: fc.boolean(),
  tight: fc.boolean(),
  route: fc.constantFrom(...(Object.keys(ROUTES) as Route[])),
  probes: fc.array(probe, { maxLength: 400 }),
});

const P = (stage: number, ev: Ev, fault: string, edge: Edge = 0, over: Partial<Probe> = {}): Probe => ({ stage, ev, fault: (FAULTS[ev] as readonly string[]).indexOf(fault), edge, when: 'normal', role: 'primary', outcome: 'accept', ...over });
const all = (stage: number, ev: Ev, faults: string[], over: Partial<Probe> = {}): Probe[] => faults.map((f) => P(stage, ev, f, 0, over));
const late = (stage: number, ev: Ev, over: Partial<Probe> = {}): Probe[] => [P(stage, ev, 'none', 0, { ...over, when: 'at' }), P(stage, ev, 'none', 0, { ...over, when: 'after' })];
const expiring = (stage: number, ev: Ev, fault: string, over: Partial<Probe> = {}): Probe[] => [P(stage, ev, fault, -1, over), P(stage, ev, fault, 0, over)];
const decideFaults = ['wrong_adjudicator', 'other_commitment', 'policy', 'registry', 'attempt', 'other_delivery', 'seed'];
const beaconFaults = (stage: number, role: 'fallback' | 'appeal'): Probe[] => [P(stage, 'decide', 'no_beacon', 0, { role }), P(stage, 'decide', 'beacon_round', -1, { role }), P(stage, 'decide', 'beacon_round', 1, { role }), P(stage, 'decide', 'signed_beacon_differs', 0, { role })];
const mutualHard = (stage: number): Probe[] => [
  ...all(stage, 'mutual_settle', ['other_commitment', 'release_key_no_dh', 'late_key_missing', 'late_key_other_commitment', 'late_key_hash', 'late_key_no_buyer', 'rule_disallowed', 'payout_token', 'payout_malformed', 'payout_stranger_parties']),
  ...expiring(stage, 'mutual_settle', 'msg_expired'),
  P(stage, 'mutual_settle', 'payout_sum', -1),
  P(stage, 'mutual_settle', 'payout_sum', 1),
];

type Build = (g: History) => History;
const route = (r: Route, probes: Probe[] = [], over: Partial<History> = {}): Build => (g) => ({ ...g, route: r, probes, ...over });
const FULL = { profile: 'full' as const };
const PHASE_ONE = { profile: 'phase_one' as const };

const ROUTE_ENTRIES: Array<[Route, string[], Partial<History>]> = [
  ['release', ['Released-first_instance-primary'], {}],
  ['reject', ['Refunded-first_instance-primary'], {}],
  ['escalate-accept', ['escalated', 'Released-escalation'], {}],
  ['escalate-reject', ['escalated', 'Refunded-escalation'], {}],
  ['escalate-default', ['defaulted', 'Refunded-default_outcome'], FULL],
  ['fallback-accept', ['fallback-judging', 'Released-first_instance-fallback'], {}],
  ['fallback-reject', ['Refunded-first_instance-fallback'], {}],
  ['fallback-escalate', ['escalated', 'Released-escalation'], {}],
  ['fallback-default', ['defaulted', 'Refunded-default_outcome'], FULL],
  ['early', ['Released-early_accept'], {}],
  ['mutual-held', ['settled-Held'], {}],
  ['mutual-held-late-key', ['settled-Held'], {}],
  ['mutual-delivered', ['settled-Delivered'], {}],
  ['mutual-delivered-key', ['settled-Delivered'], {}],
  ['mutual-fallback', ['settled-FallbackJudging'], {}],
  ['mutual-escalated', ['settled-Escalated'], {}],
  ['reclaim', ['Refunded-reclaim'], {}],
  ['expire-offered', ['expired-Offered'], FULL],
  ['expire-accepted', ['expired-AcceptedByAdjudicator'], FULL],
  ['expire-agreed', ['expired-Agreed'], FULL],
  ['appeal-upheld', ['appeal-open', 'appeal-upheld'], FULL],
  ['appeal-overturned', ['appeal-open', 'appeal-overturned'], FULL],
  ['appeal-unfiled-expired', ['appeal-expired'], FULL],
  ['appeal-filed-expired', ['appeal-open', 'appeal-expired'], FULL],
];

const offerProbes: Probe[] = [
  ...(FAULTS.offer as readonly string[]).flatMap((f) => (f === 'scope_expired' || f === 'scope_cap' ? [-1, 0, 1] : [0]).map((e) => P(0, 'offer', f, e as Edge))),
  ...late(0, 'offer'),
  P(0, 'offer', 'none', 0, { when: 'before' }),
];

const wrongState = (stage: number, skip: Ev[]): Probe[] => EVENTS.filter((ev) => ev !== 'offer' && !skip.includes(ev)).map((ev) => P(stage, ev, 'none', 0, { when: 'before', role: 'fallback' }));

const FAMILIES: Array<{ name: string; enters: string[]; build: Build }> = [
  { name: 'offer refusals', enters: ['refused-invalid_terms', 'refused-rulebook_unknown', 'refused-nonce_reused', 'refused-deadline_passed', 'refused-mandate_expired', 'refused-scope_exceeded'], build: route('release', offerProbes) },
  {
    name: 'acceptance refusals',
    enters: ['refused-not_your_turn', 'refused-acceptance_mismatch', 'refused-policy_mismatch', 'refused-registry_mismatch', 'refused-deadline_passed'],
    build: route('release', [...all(1, 'adjudicator_accept', ['wrong_adjudicator', 'other_commitment', 'policy', 'registry', 'fee_amount', 'fee_token', 'bond_token']), ...expiring(1, 'adjudicator_accept', 'msg_expired'), ...late(1, 'adjudicator_accept'), P(1, 'adjudicator_accept', 'bond', 0), P(1, 'adjudicator_accept', 'bond', 1), P(1, 'adjudicator_accept', 'unencumbered', -1), P(1, 'adjudicator_accept', 'unencumbered_token'), P(1, 'adjudicator_accept', 'adjudicator_case')]),
  },
  {
    name: 'coverage refusals',
    enters: ['refused-coverage_exceeded', 'refused-invalid_terms'],
    build: route('release', [P(1, 'adjudicator_accept', 'bond', -1), P(1, 'adjudicator_accept', 'unencumbered', -1), P(1, 'adjudicator_accept', 'bond_token'), P(1, 'adjudicator_accept', 'unencumbered_token'), P(1, 'adjudicator_accept', 'bond', 1)], FULL),
  },
  {
    name: 'agreement refusals',
    enters: ['refused-acceptance_missing', 'refused-invalid_signature', 'refused-mandate_expired', 'refused-scope_exceeded', 'refused-member_not_admitted', 'refused-invalid_terms'],
    build: route('release', [P(1, 'agree', 'none'), ...all(2, 'agree', ['wrong_buyer', 'other_commitment', 'scope_role', 'spent_token', 'daily_token', 'not_member']), ...expiring(2, 'agree', 'msg_expired'), ...expiring(2, 'agree', 'scope_expired'), P(2, 'agree', 'scope_cap', -1), P(2, 'agree', 'daily', -1), ...late(2, 'agree'), P(2, 'agree', 'buyer_case')]),
  },
  {
    name: 'funding refusals',
    enters: ['refused-insufficient_funds', 'refused-invalid_signature', 'refused-deadline_passed', 'refused-scope_exceeded', 'refused-mandate_expired', 'refused-invalid_terms'],
    build: route('release', [...all(3, 'fund', ['wrong_from', 'other_commitment', 'scope_role', 'value_malformed', 'value_token', 'balance_token', 'gas_token']), ...expiring(3, 'fund', 'msg_expired'), ...expiring(3, 'fund', 'scope_expired'), P(3, 'fund', 'valid_after', 1), ...expiring(3, 'fund', 'valid_before'), P(3, 'fund', 'scope_cap', -1), P(3, 'fund', 'value', -1), P(3, 'fund', 'balance', -1), ...late(3, 'fund'), P(3, 'fund', 'permit2')]),
  },
  {
    name: 'delivery refusals',
    enters: ['refused-submission_limit_reached', 'refused-invalid_terms', 'refused-deadline_passed'],
    build: route('release', [...all(4, 'deliver', ['other_commitment', 'attempt', 'no_key_primary', 'no_key_fallback', 'no_key_appeal']), ...late(4, 'deliver'), P(4, 'deliver', 'key_case')]),
  },
  {
    name: 'primary decision refusals',
    enters: ['refused-not_your_turn', 'refused-seed_mismatch', 'refused-policy_mismatch', 'refused-registry_mismatch', 'refused-invalid_terms', 'refused-deadline_passed'],
    build: route('release', [P(5, 'decide', 'none', 0, { role: 'fallback' }), P(5, 'decide', 'none', 0, { role: 'appeal' }), ...all(5, 'decide', [...decideFaults, 'appeal_ground']), ...expiring(5, 'decide', 'msg_expired'), ...late(5, 'decide'), P(5, 'decide', 'signed_beacon'), P(5, 'decide', 'signed_beacon_differs')]),
  },
  {
    name: 'fallback decision refusals',
    enters: ['refused-not_your_turn', 'refused-seed_mismatch', 'refused-invalid_terms', 'refused-deadline_passed'],
    build: route('fallback-accept', [P(6, 'decide', 'none', 0, { role: 'primary' }), P(6, 'decide', 'none', 0, { role: 'appeal' }), ...all(6, 'decide', [...decideFaults, 'appeal_ground'], { role: 'fallback' }), ...beaconFaults(6, 'fallback'), ...expiring(6, 'decide', 'msg_expired', { role: 'fallback' }), ...late(6, 'decide', { role: 'fallback' }), P(6, 'decide', 'signed_beacon', 0, { role: 'fallback' })]),
  },
  {
    name: 'escalation decision refusals',
    enters: ['refused-not_your_turn', 'refused-seed_mismatch', 'refused-invalid_terms', 'refused-deadline_passed'],
    build: route('escalate-accept', [P(6, 'decide', 'none', 0, { role: 'primary' }), P(6, 'decide', 'none', 0, { role: 'fallback' }), ...all(6, 'decide', decideFaults, { role: 'appeal' }), ...beaconFaults(6, 'appeal'), P(6, 'decide', 'none', 0, { role: 'appeal', outcome: 'escalate' }), ...expiring(6, 'decide', 'msg_expired', { role: 'appeal' }), ...late(6, 'decide', { role: 'appeal' }), P(6, 'decide', 'appeal_ground', 0, { role: 'appeal' })]),
  },
  {
    name: 'early acceptance refusals',
    enters: ['refused-invalid_signature', 'refused-invalid_terms', 'refused-deadline_passed'],
    build: route('early', [...all(5, 'early_accept', ['wrong_buyer', 'other_commitment', 'attempt', 'other_delivery']), ...expiring(5, 'early_accept', 'msg_expired')]),
  },
  {
    name: 'no buyer envelope',
    enters: ['refused-invalid_terms', 'refused-invalid_state', 'settled-Delivered'],
    build: route('mutual-delivered', [P(4, 'deliver', 'no_key_buyer'), P(5, 'early_accept', 'none'), P(5, 'mutual_settle', 'release_key')]),
  },
  {
    name: 'held settlement refusals',
    enters: ['refused-invalid_terms', 'refused-deadline_passed', 'settled-Held'],
    build: route('mutual-held', [...mutualHard(4), P(4, 'mutual_settle', 'release_key'), P(4, 'mutual_settle', 'payout_stranger'), P(4, 'mutual_settle', 'named_delivery')]),
  },
  {
    name: 'delivered settlement refusals',
    enters: ['refused-invalid_terms', 'refused-deadline_passed', 'settled-Delivered'],
    build: route('mutual-delivered', [...mutualHard(5), ...all(5, 'mutual_settle', ['named_delivery', 'late_key']), P(5, 'mutual_settle', 'payout_stranger'), P(5, 'mutual_settle', 'release_key')]),
  },
  {
    name: 'appeal refusals',
    enters: ['refused-invalid_terms', 'refused-invalid_signature', 'refused-insufficient_funds', 'refused-invalid_state', 'refused-not_your_turn', 'refused-seed_mismatch', 'refused-deadline_passed', 'appeal-upheld'],
    build: route(
      'appeal-upheld',
      [
        P(6, 'decide', 'none', 0, { role: 'appeal' }),
        P(6, 'expire_appeal', 'none', 0, { when: 'before' }),
        ...all(6, 'file_appeal', ['other_commitment', 'wrong_address', 'wrong_side', 'bond_token', 'fee_token']),
        P(6, 'file_appeal', 'bond', -1),
        P(6, 'file_appeal', 'fee', -1),
        ...late(6, 'file_appeal'),
        P(7, 'decide', 'none', 0, { role: 'primary' }),
        ...all(7, 'decide', decideFaults, { role: 'appeal' }),
        ...beaconFaults(7, 'appeal'),
        P(7, 'decide', 'none', 0, { role: 'appeal', outcome: 'escalate' }),
        ...expiring(7, 'decide', 'msg_expired', { role: 'appeal' }),
        ...late(7, 'decide', { role: 'appeal' }),
        P(7, 'file_appeal', 'none'),
        P(7, 'expire_appeal', 'none', 0, { when: 'before' }),
        P(7, 'decide', 'appeal_ground', 0, { role: 'appeal' }),
        P(8, 'file_appeal', 'none'),
        P(8, 'decide', 'none', 0, { role: 'appeal' }),
        P(8, 'expire_appeal', 'none', 0, { when: 'after' }),
      ],
      FULL,
    ),
  },
  { name: 'phase one is final', enters: ['refused-invalid_state'], build: route('appeal-upheld', [P(6, 'file_appeal', 'none'), P(6, 'expire_appeal', 'none', 0, { when: 'after' }), P(6, 'decide', 'none', 0, { role: 'appeal' })], PHASE_ONE) },
  {
    name: 'triggers before their deadlines',
    enters: ['refused-invalid_state', 'defaulted', 'Refunded-default_outcome'],
    build: route(
      'fallback-default',
      [P(1, 'expire', 'none', 0, { when: 'before' }), P(2, 'expire', 'none', 0, { when: 'before' }), P(3, 'expire', 'none', 0, { when: 'before' }), P(4, 'reclaim', 'none', 0, { when: 'before' }), P(5, 'trigger_fallback', 'none', 0, { when: 'before' }), P(6, 'trigger_default', 'none', 0, { when: 'before' }), P(7, 'apply_default_outcome', 'bad_time')],
      FULL,
    ),
  },
  { name: 'escalation default before its deadline', enters: ['refused-invalid_state', 'defaulted'], build: route('escalate-default', [P(6, 'trigger_default', 'none', 0, { when: 'before' })], FULL) },
  {
    name: 'wrong state',
    enters: ['refused-invalid_state', 'refused-acceptance_missing', 'refused-invalid_terms'],
    build: route('release', [...wrongState(1, ['adjudicator_accept']), ...wrongState(2, ['agree']), ...wrongState(3, ['fund']), ...wrongState(4, ['deliver', 'mutual_settle']), ...wrongState(5, ['decide', 'early_accept', 'mutual_settle']), ...wrongState(6, ['file_appeal']), P(6, 'fund', 'bad_time')]),
  },
  {
    name: 'valid variants',
    enters: ['Released-first_instance-primary'],
    build: route('release', [P(1, 'adjudicator_accept', 'adjudicator_case'), P(2, 'agree', 'buyer_case'), P(4, 'deliver', 'key_case'), P(5, 'decide', 'none', 0, { when: 'before' })], { tight: true }),
  },
];

const PROBE_BASE: History = { profile: 'phase_one', source: 'sim', shift: 0, margin: 0, price: 1n, fee: 0n, sealed: false, tight: false, route: 'release', probes: [] };
const forced = (b: Build): boolean => b(PROBE_BASE).profile === b({ ...PROBE_BASE, profile: 'full' }).profile;
const perProfile = (c: { name: string; enters: string[]; build: Build }) =>
  forced(c.build)
    ? [c]
    : [
        { name: `${c.name} (phase one)`, enters: c.enters, build: (g: History): History => ({ ...c.build(g), profile: 'phase_one' }) },
        { name: `${c.name} (full)`, enters: c.enters, build: (g: History): History => ({ ...c.build(g), profile: 'full' }) },
      ];
const constructed = [...ROUTE_ENTRIES.map(([r, enters, over]) => ({ name: `route ${r}`, enters, build: route(r, [], over) })), ...FAMILIES].flatMap(perProfile);
const CODES: Code[] = ['invalid_signature', 'scope_exceeded', 'mandate_expired', 'nonce_reused', 'rulebook_unknown', 'invalid_terms', 'deadline_passed', 'insufficient_funds', 'invalid_state', 'submission_limit_reached', 'coverage_exceeded', 'acceptance_missing', 'acceptance_mismatch', 'seed_mismatch', 'policy_mismatch', 'registry_mismatch', 'not_your_turn', 'member_not_admitted'];
const ENTRIES = ['Released-first_instance-primary', 'Released-first_instance-fallback', 'Refunded-first_instance-primary', 'Refunded-first_instance-fallback', 'Released-early_accept', 'Released-escalation', 'Refunded-escalation', 'Refunded-reclaim', 'Refunded-default_outcome', 'appeal-open', 'appeal-upheld', 'appeal-overturned', 'appeal-expired', 'escalated', 'fallback-judging', 'defaulted', 'expired-Offered', 'expired-AcceptedByAdjudicator', 'expired-Agreed', 'settled-Held', 'settled-Delivered', 'settled-FallbackJudging', 'settled-Escalated'];
const states = [...new Set(constructed.flatMap((c) => c.enters))];
const measured = [...CODES.map((c) => `refused-${c}`), ...ENTRIES].filter((s) => !states.includes(s));

const histories = { arbitrary, runs: 40, fixedSeeds: [20261203], bases: 1, states, measured, constructed };

const steps = (trace: ReadonlyArray<Observation>): StepObservation[] => trace.filter((o) => o.checkpoint === 'step').map((o) => o.value as StepObservation);
const where = (p: Plan, s: StepObservation): string => {
  const st = p.steps[s.i]!;
  return `step ${s.i} (${st.ev}${st.ev === 'decide' ? ` by ${st.role}, ${st.outcome}` : ''}, ${st.fault}${st.fault !== 'none' && st.edge !== 0 ? ` ${st.edge > 0 ? '+' : ''}${st.edge}s` : ''}, ${st.when})`;
};
const owedOk = (e: Expected): boolean => e.fails.length === 0;
const agrees = (s: StepObservation, e: Expected): boolean => s.ok === owedOk(e) && (s.ok || e.fails.includes(s.code as Code));

function judgeStep(p: Plan, s: StepObservation, e: Expected, law: string): Verdict | undefined {
  const cp = where(p, s);
  if (owedOk(e) && !s.ok) return violation(cp, `refused a step the model accepts, with ${s.code}`, law, { actual: s.code, expected: 'accepted' });
  if (!owedOk(e) && s.ok) return violation(cp, `accepted a step the model refuses with ${e.fails.join(' or ')}`, law, { actual: 'accepted', expected: e.fails });
  if (!owedOk(e) && !e.fails.includes(s.code as Code)) return violation(cp, `refused with ${s.code}, where the model allows only ${e.fails.join(' or ')}`, law, { actual: s.code, expected: e.fails });
  return undefined;
}

function checkRefusals(p: Plan, trace: ReadonlyArray<Observation>, expected: Expected[]): Verdict {
  const obs = steps(trace);
  for (const s of obs) {
    const v = judgeStep(p, s, expected[s.i]!, 'refused exactly when owed');
    if (v) return v;
  }
  if (obs.length < p.steps.length) return violation(`step ${obs.length}`, 'the history stopped before its last step', 'refused exactly when owed');
  return pass;
}

function checkTransitions(p: Plan, trace: ReadonlyArray<Observation>, expected: Expected[]): Verdict {
  for (const s of steps(trace)) {
    const e = expected[s.i]!;
    if (!agrees(s, e)) return pass;
    const cp = where(p, s);
    const v =
      differs(cp, 'lands in the owed state', s.snap, e.snap, 'the commitment is not in the state the model owes after this step: another kind, field or record') ??
      differs(cp, 'lands in the owed state', s.offered, e.offered, 'offer returned another offered state than the model owes');
    if (v) return v;
  }
  return pass;
}

function checkEdges(p: Plan, trace: ReadonlyArray<Observation>, expected: Expected[]): Verdict {
  for (const s of steps(trace)) {
    const e = expected[s.i]!;
    const st = p.steps[s.i]!;
    if (isTimeEdge(st)) {
      const v = judgeStep(p, s, e, 'time edges');
      if (v) return v;
    } else if (!agrees(s, e)) return pass;
    if (differs('', '', s.snap, e.snap)) return pass;
  }
  return pass;
}

const PROFILE_LIMIT =
  'Phase-one histories leave out expire, trigger_default and apply_default_outcome: formal/Holdback.tla PhaseOneCuts says phase one has neither Expired nor Defaulted and refunds a default in one call, while state.ts runs the full machine for them (finding 1 of the pilot, recorded by deal.phase-one-cuts); the full profile covers the same code. Times move freely between steps: step() is pure, so a history may go back in time. The rules contract\'s combined deliver-and-decide and deliver-and-early-accept calls in Held have no state.ts event, so decide and early_accept in Held are refused here. Deliveries carry attempt 1 or 2 only: the messages schema sets attempt ≥ 1, and resubmission is not supported (architecture.md, maxSubmissions = 1). Error text is not compared, only the problem type. Where one step breaks two rules, any of their problem types is allowed: no authority orders the guards.';

const AUTHORITY =
  'docs/architecture.md (state machine, the transition table and its guards, Two-sided hold step 5); formal/Holdback.tla (Offer, AdjAccept, Agree, Fund, Deliver, FirstInstance, DecidePrimary/Fallback/Escalated, EarlyAccept, MutualSettle, FileAppeal, DecideAppeal, Expire, Reclaim, TriggerFallback, TriggerDefault, ApplyDefault, ExpireAppeal; actions strictly before a deadline, triggers at or after it); ADR-0018 and ADR-0032 (panel seed and beacon round: roundAt(lastChoice + margin) + 1, lastChoice judgeBy − 1 s for the fallback and the escalation or filing time for the appeal); ADR-0019 and ADR-0031 §6b (mutual settlement, late work in Held); ADR-0022 (money: decimal base units, one token); ADR-0031 and ADR-0033 (phase-one cuts: no appeals, no bonds, ERC-3009 only, one delivery, appeal window 0, hold between 1 and 2^120 − 1, payouts to the two money addresses); ADR-0038 (scope guards at offer, agree and fund); ADR-0040 §2 (no buyer envelope: no early accept and no key release); spec/schemas problem types.';

const REFUSAL_LAW = {
  statement:
    'For every history of offer and step calls in both profiles, where each step is valid or wrong in one controlled way (wrong signer, party, role or adjudicator, another commitment, wrong attempt or delivery hash, an expired message or mandate, a passed deadline, a trigger before its deadline, the wrong state, a reused nonce, an exceeded scope or daily cap, insufficient value or balance, a policy, registry, seed or beacon mismatch, a missing envelope, an appeal ground or beacon where the profile forbids it, a malformed amount or another token), production refuses the step exactly when the model does, and with a problem type the model allows.',
  authority: AUTHORITY,
  limits: PROFILE_LIMIT,
};

const TRANSITION_LAW = {
  statement:
    'For every step that production and the model both accept, the commitment lands in the state the model owes: its kind; the commitment it belongs to and its beacon source; the acceptance, agreement, funding, delivery, decision, early acceptance, appeal and settlement records it carries, by the message that made them; the hold amount (price plus fee, in the price token) and heldAt; the attempt; fallbackSince, the escalation (who escalated, when, and appealDecideBy = escalation time + appealDecideSec); defaultedAt, expiredAt and settledAt; the release or refund route; the appeal state (appealBy = decision time + appealWindowSec, appealDecideBy = appealBy + appealDecideSec, openedAt, upheld or overturned); the payouts and whether the key is released. A refused step leaves the state as it was.',
  authority: AUTHORITY,
  limits: `${PROFILE_LIMIT} Fields a state's type does not list are not observed.`,
};

const EDGE_LAW = {
  statement:
    'For every step timed one second before, at, or one second after the deadline that governs it, or whose message expiry, mandate expiry, authorization window or beacon round sits one unit on either side of the owed value, an action is accepted only strictly before its deadline and a trigger only at or after it, a message only before its expiresAt, a funding authorization only from validAfter to before validBefore, and a fallback or appeal decision only with the beacon round roundAt(lastChoice + margin) + 1.',
  authority: AUTHORITY,
  limits: PROFILE_LIMIT,
};

const edit = (trace: ReadonlyArray<Observation>, pick: (s: StepObservation, all: StepObservation[]) => boolean, f: (s: StepObservation) => StepObservation) => {
  const all = steps(trace);
  const at = trace.findIndex((o) => o.checkpoint === 'step' && pick(o.value as StepObservation, all));
  if (at < 0) return undefined;
  return trace.map((o, i) => (i === at ? { ...o, value: f(structuredClone(o.value as StepObservation)) } : o));
};
const lastOk = (s: StepObservation, all: StepObservation[]) => s === all.filter((x) => x.ok).at(-1);

oracleProperty<History, Expected[], Plan>({
  id: 'state.refusals',
  law: REFUSAL_LAW,
  owns: ['src/state.ts'],
  histories,
  resolve,
  model: (p) => model(p),
  driver: (p, observe) => drive(p, observe),
  check: checkRefusals,
  timeout: 300_000,
  calibrations: [
    { name: 'a wrong registry hash is accepted', law: 'refused exactly when owed', history: { constructed: 'acceptance refusals (phase one)' }, difference: 'accepted a step the model refuses', corrupt: (t) => edit(t, (s) => s.code === 'registry_mismatch', (s) => ({ ...s, ok: true, code: null })) },
    { name: 'a policy mismatch is reported as invalid terms', law: 'refused exactly when owed', history: { constructed: 'acceptance refusals (phase one)' }, difference: 'where the model allows only', corrupt: (t) => edit(t, (s) => s.code === 'policy_mismatch', (s) => ({ ...s, code: 'invalid_terms' })) },
    { name: 'the closing decision is refused', law: 'refused exactly when owed', history: { constructed: 'route release (full)' }, difference: 'refused a step the model accepts', corrupt: (t) => edit(t, lastOk, (s) => ({ ...s, ok: false, code: 'invalid_state' })) },
    { name: 'the settlement layer reads another beacon margin', law: 'refused exactly when owed', history: { constructed: 'route fallback-accept (phase one)' }, difference: 'seed_mismatch', driver: (p, observe) => drive(p, observe, 3) },
  ],
});

oracleProperty<History, Expected[], Plan>({
  id: 'state.transitions',
  law: TRANSITION_LAW,
  owns: ['src/state.ts'],
  histories,
  resolve,
  model: (p) => model(p),
  driver: (p, observe) => drive(p, observe),
  check: checkTransitions,
  timeout: 300_000,
  calibrations: [
    { name: 'a release lands as a refund', law: 'lands in the owed state', history: { constructed: 'route release (full)' }, corrupt: (t) => edit(t, lastOk, (s) => ({ ...s, snap: { ...s.snap!, kind: 'Refunded' } })) },
    { name: 'the hold is one unit short', law: 'lands in the owed state', history: { constructed: 'route reclaim (phase one)' }, corrupt: (t) => edit(t, (s) => s.snap?.kind === 'Held', (s) => ({ ...s, snap: { ...s.snap!, hold: { ...s.snap!.hold!, amount: (BigInt(s.snap!.hold!.amount) - 1n).toString() } } })) },
    { name: 'the escalation deadline is a second late', law: 'lands in the owed state', history: { constructed: 'route escalate-accept (full)' }, corrupt: (t) => edit(t, (s) => s.snap?.kind === 'Escalated', (s) => ({ ...s, snap: { ...s.snap!, escalation: { ...s.snap!.escalation!, appealDecideBy: s.snap!.escalation!.appealDecideBy + 1000 } } })) },
    { name: 'the release records another decision', law: 'lands in the owed state', history: { constructed: 'route fallback-accept (phase one)' }, corrupt: (t) => edit(t, lastOk, (s) => ({ ...s, snap: { ...s.snap!, via: { ...(s.snap!.via as { kind: 'first_instance'; decision: number }), decision: -1 } as never } })) },
    { name: 'an offer probe returns the wrong source', law: 'lands in the owed state', history: { constructed: 'offer refusals (phase one)' }, corrupt: (t) => edit(t, (s) => s.offered !== null, (s) => ({ ...s, offered: { ...s.offered!, source: 'other' } })) },
  ],
});

oracleProperty<History, Expected[], Plan>({
  id: 'state.time-edges',
  law: EDGE_LAW,
  owns: ['src/state.ts'],
  histories,
  resolve,
  model: (p) => model(p),
  driver: (p, observe) => drive(p, observe),
  check: checkEdges,
  timeout: 300_000,
  calibrations: [
    { name: 'a trigger fires a second early', law: 'time edges', history: { constructed: 'triggers before their deadlines' }, difference: 'accepted a step the model refuses', corrupt: (t) => edit(t, (s) => s.code === 'invalid_state', (s) => ({ ...s, ok: true, code: null })) },
    { name: 'funding at fundBy is accepted', law: 'time edges', history: { constructed: 'funding refusals (full)' }, difference: 'accepted a step the model refuses', corrupt: (t) => edit(t, (s) => s.code === 'deadline_passed', (s) => ({ ...s, ok: true, code: null })) },
    { name: 'the settlement layer reads another beacon margin', law: 'time edges', history: { constructed: 'fallback decision refusals (full)' }, difference: 'seed_mismatch', driver: (p, observe) => drive(p, observe, 3) },
  ],
});

function sameRun(s: StepObservation, e: Expected): boolean {
  return agrees(s, e) && !differs('', '', s.snap, e.snap);
}

function checkPosted(p: Plan, trace: ReadonlyArray<Observation>, expected: Expected[]): Verdict {
  for (const s of steps(trace)) {
    const e = expected[s.i]!;
    if (!sameRun(s, e)) return pass;
    const v = differs(where(p, s), 'posted delivery hash', s.posted, e.posted, 'postedDeliveryHash names another delivery than the state carries, or names one where the model owes none');
    if (v) return v;
  }
  return pass;
}

function checkRounds(p: Plan, trace: ReadonlyArray<Observation>, expected: Expected[]): Verdict {
  for (const s of steps(trace)) {
    const e = expected[s.i]!;
    if (!sameRun(s, e)) return pass;
    const cp = where(p, s);
    const v =
      differs(cp, 'beacon round', s.rounds, e.rounds, 'beaconRoundFor gives another fallback or appeal round than roundAt(lastChoice + margin) + 1, or a round where the state gives that role no turn') ??
      differs(cp, 'beacon round', s.foreign, e.foreign, 'beaconRoundFor gives something other than null for a state whose beacon source has no verifier');
    if (v) return v;
  }
  return pass;
}

const POSTED_LAW = {
  statement:
    'After every step, postedDeliveryHash(state) is the hash of the delivery the state carries in Delivered, FallbackJudging and Escalated; after a release or refund by a first-instance or escalation decision, the deliveryHash that decision signed; after an early acceptance, the deliveryHash it signed; after a mutual settlement, the deliveryHash the settlement signed, or none when it settled from Held; and none in every other state.',
  authority: 'docs/architecture.md (state machine; a decision, an early accept and a settlement name the posted delivery; in Held a settlement may name late work that nobody posted, ADR-0031 §6b); ADR-0019; ADR-0040 §2',
  limits: `${PROFILE_LIMIT} A delivery hash is computed with core's deliveryHash, the canonical EIP-712 hash, and observed as the step that posted that delivery. An accepted decision, early accept or settlement always names the posted delivery, because one that names another is refused, so the model names the posted delivery for each.`,
};

const ROUND_LAW = {
  statement:
    "After every step, beaconRoundFor(state, 'fallback', margin) is roundAt(judgeBy − 1 s + margin) + 1 in Delivered and FallbackJudging and null elsewhere; beaconRoundFor(state, 'appeal', margin) is roundAt(escalation time + margin) + 1 in Escalated, roundAt(filing time + margin) + 1 while a party appeal is open, and null elsewhere; and both are null, exactly, for a state whose beacon source has no verifier.",
  authority: 'ADR-0018 (fallback and appeal seeds from a beacon round); ADR-0032 (round = roundAt(lastChoice + margin) + 1, lastChoice judgeBy − 1 s for the fallback and the escalation time for the appeal); docs/architecture.md (Decide row: after a party appeal\'s filing, on SimChain only); the drand quicknet clock (genesis 1692803367, period 3 s) and the SimChain clock (genesis 1, period 1 s)',
  limits: `${PROFILE_LIMIT} offer refuses a beacon source without a verifier (state.ts:207), so no generated state carries one; the law drives beaconRoundFor on a copy of each state with the source drand-mainnet, which a stored state could carry.`,
};

oracleProperty<History, Expected[], Plan>({
  id: 'state.posted-delivery-hash',
  law: POSTED_LAW,
  owns: ['src/state.ts#postedDeliveryHash'],
  histories,
  resolve,
  model: (p) => model(p),
  driver: (p, observe) => drive(p, observe),
  check: checkPosted,
  timeout: 300_000,
  calibrations: [
    { name: 'a release forgets its delivery', law: 'posted delivery hash', history: { constructed: 'route release (phase one)' }, corrupt: (t) => edit(t, lastOk, (s) => ({ ...s, posted: null })) },
    { name: 'an escalated case names no delivery', law: 'posted delivery hash', history: { constructed: 'route escalate-accept (full)' }, corrupt: (t) => edit(t, (s) => s.snap?.kind === 'Escalated', (s) => ({ ...s, posted: null })) },
    { name: 'a settlement from Held names a delivery', law: 'posted delivery hash', history: { constructed: 'route mutual-held-late-key (phase one)' }, corrupt: (t) => edit(t, lastOk, (s) => ({ ...s, posted: 'delivery:0' })) },
    { name: 'a reclaim names a delivery', law: 'posted delivery hash', history: { constructed: 'route reclaim (full)' }, corrupt: (t) => edit(t, lastOk, (s) => ({ ...s, posted: 'delivery:0' })) },
  ],
});

oracleProperty<History, Expected[], Plan>({
  id: 'state.beacon-round',
  law: ROUND_LAW,
  owns: ['src/state.ts#beaconRoundFor'],
  histories,
  resolve,
  model: (p) => model(p),
  driver: (p, observe) => drive(p, observe),
  check: checkRounds,
  timeout: 300_000,
  calibrations: [
    { name: 'the escalation round ignores the margin', law: 'beacon round', history: { constructed: 'route escalate-accept (full)' }, difference: 'roundAt', corrupt: (t) => edit(t, (s) => s.snap?.kind === 'Escalated', (s) => ({ ...s, rounds: [s.rounds[0], (s.rounds[1] as number) + 1] })) },
    { name: 'a held deal reports a fallback round', law: 'beacon round', history: { constructed: 'route reclaim (phase one)' }, difference: 'roundAt', corrupt: (t) => edit(t, (s) => s.snap?.kind === 'Held', (s) => ({ ...s, rounds: [1, s.rounds[1]] })) },
    { name: 'an open appeal reads the decision time', law: 'beacon round', history: { constructed: 'route appeal-upheld' }, difference: 'roundAt', corrupt: (t) => edit(t, (s) => s.snap?.via?.kind === 'first_instance' && s.snap.via.appeal.kind === 'open', (s) => ({ ...s, rounds: [s.rounds[0], (s.rounds[1] as number) - 1] })) },
    { name: 'an unverified source gives undefined', law: 'beacon round', history: { constructed: 'route release (full)' }, difference: 'no verifier', corrupt: (t) => edit(t, lastOk, (s) => ({ ...s, foreign: [s.foreign[0], undefined] })) },
  ],
});
