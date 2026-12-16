import { differs, oracleProperty, pass, violation, type Observation, type Verdict } from '@tanstack/oracles';
import fc from 'fast-check';
import { BUYER_FUNDS, drive, OFFER_SECONDS, START, type StepObservation } from './deal-driver.js';
import { FINAL, model, plan, type History, type Holder, type ModelStep, type Step } from './deal-model.js';
import { quietReach } from './quiet-reach.js';

quietReach();

const DEALS = 2;
const deal = fc.integer({ min: 0, max: DEALS - 1 });
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 14, arbitrary: fc.record({ a: fc.constant('next' as const), d: deal }) },
  { weight: 3, arbitrary: fc.record({ a: fc.constant('decide' as const), d: deal, role: fc.constantFrom('primary' as const, 'fallback' as const, 'appeal' as const), outcome: fc.constantFrom('accept' as const, 'reject' as const, 'escalate' as const) }) },
  { weight: 1, arbitrary: fc.record({ a: fc.constant('early' as const), d: deal }) },
  { weight: 1, arbitrary: fc.record({ a: fc.constant('mutual' as const), d: deal, sellerBps: fc.integer({ min: 0, max: 10_000 }) }) },
  { weight: 3, arbitrary: fc.record({ a: fc.constant('trigger' as const), d: deal, kind: fc.constantFrom('expire_offer' as const, 'reclaim' as const, 'fallback' as const, 'default' as const, 'apply_default' as const, 'appeal_expiry' as const, 'settle' as const) }) },
  { weight: 3, arbitrary: fc.record({ a: fc.constant('advance' as const), seconds: fc.constantFrom(1, 60, 300, 600, OFFER_SECONDS - 1, OFFER_SECONDS, 1200, 3600) }) },
  { weight: 1, arbitrary: fc.record({ a: fc.constant('repeat' as const), d: deal }) },
);
const dealPlan = fc.record({ price: fc.bigInt({ min: 1n, max: 3_000_000_000n }), fee: fc.bigInt({ min: 0n, max: 100_000_000n }) });
const arbitrary: fc.Arbitrary<History> = fc.record({ deals: fc.array(dealPlan, { minLength: DEALS, maxLength: DEALS }), steps: fc.array(step, { maxLength: 50 }) });

const next = (n: number, d = 0): Step[] => Array.from({ length: n }, () => ({ a: 'next' as const, d }));
const EXPIRE: Step = { a: 'trigger', d: 0, kind: 'expire_offer' };
const constructed = [
  { name: 'release', enters: ['released-by-decision'], build: (g: History): History => ({ deals: g.deals, steps: next(5) }) },
  { name: 'early', enters: ['released-early'], build: (g: History): History => ({ deals: g.deals, steps: [...next(4), { a: 'early', d: 0 }] }) },
  { name: 'mutual', enters: ['settled-mutually'], build: (g: History): History => ({ deals: g.deals, steps: [...next(3), { a: 'mutual', d: 0, sellerBps: 5000 }] }) },
  { name: 'reclaim', enters: ['reclaimed'], build: (g: History): History => ({ deals: g.deals, steps: [...next(3), ...next(3, 1), { a: 'repeat', d: 1 }] }) },
  { name: 'escalate-then-default', enters: ['escalated', 'defaulted'], build: (g: History): History => ({ deals: g.deals, steps: [...next(4), { a: 'decide', d: 0, role: 'primary', outcome: 'escalate' }] }) },
  ...[1, 2].map((signed) => ({ name: `expire-after-${signed}`, enters: ['expired'], build: (g: History): History => ({ deals: g.deals, steps: [...next(signed), EXPIRE, { a: 'advance', seconds: OFFER_SECONDS - 1 }, EXPIRE, { a: 'advance', seconds: 1 }, EXPIRE, ...next(1)] }) })),
  { name: 'funded-never-expires', enters: ['reclaimed'], build: (g: History): History => ({ deals: g.deals, steps: [...next(3), { a: 'advance', seconds: OFFER_SECONDS }, EXPIRE] }) },
];

const histories = {
  arbitrary,
  runs: 60,
  fixedSeeds: [20261203],
  bases: 2,
  states: ['released-by-decision', 'released-early', 'settled-mutually', 'reclaimed', 'escalated', 'defaulted', 'expired'],
  constructed,
};

const steps = (trace: ReadonlyArray<Observation>): StepObservation[] => trace.filter((o) => o.checkpoint === 'step').map((o) => o.value as StepObservation);
const expectedFrom = (p: History, trace: ReadonlyArray<Observation>): ModelStep[] => model(p, steps(trace).map((s) => ({ ok: s.ok, replayed: s.replayed })));
const HOLDERS: Holder[] = ['buyer', 'seller', 'primary', 'fallback', 'appeal'];
const genesis: Record<Holder, bigint> = { buyer: BUYER_FUNDS, seller: 0n, primary: 0n, fallback: 0n, appeal: 0n };

const MONEY_LAW = {
  statement:
    'After every step, for each deal, the escrow holds the price plus the adjudication fee exactly while the deal is funded (Held, Delivered, FallbackJudging, Escalated, Defaulted) and nothing otherwise; every wallet equals its genesis balance minus what it funded plus what the closing step paid it, as PaidAsClosed says (a decision pays the price to the winner and the fee to the decider; an early accept pays the price to the seller and returns the fee; a mutual settlement pays the agreed split and returns the fee; a reclaim or a default returns the whole hold); and the ledger total equals what was minted.',
  authority: 'formal/Holdback.tla: Conservation, EscrowMatchesState, EscrowLedger, PaidAsClosed, phase_one profile; ADR-0002 (the hold); ADR-0031, ADR-0033',
  limits: 'Phase-one profile on SimChain only: no appeals, bonds, operator fees or payment addresses apart from the signers. It does not say when a step must be accepted, only what an accepted step moves.',
};

const SETTLE_LAW = {
  statement:
    'Each accepted step moves a deal only along an edge of the phase-one state machine; a deal emits at most one settling event, exactly when it closes; a closed deal never changes stage again; and once every deadline has passed and anyone has fired the timeouts, every deal that was ever funded is in exactly one final state (Released, Refunded or Settled), and every deal that was only offered is Expired.',
  authority: 'formal/Holdback.tla: SettleOnce, StageChangeOK, PhaseOneCuts and the liveness of the anyone triggers; ADR-0001 (neutrality: no one can stop a valid commitment from settling)',
  limits: 'Phase-one profile on SimChain only. Expired is the operators\' clock record; the contract stores nothing for a deal that was never funded.',
};

function checkMoney(_p: History, trace: ReadonlyArray<Observation>, expected: ModelStep[]): Verdict {
  for (const [i, s] of steps(trace).entries()) {
    const m = expected[i];
    if (!m) return violation(`step ${i}`, 'the model has no state for this step', 'money');
    const cp = `step ${s.i}`;
    const v =
      differs(cp, 'money', s.total, s.minted, 'the ledger total differs from what was minted') ??
      differs(cp, 'money', s.escrow, m.deals.map((d) => d.escrow.toString()), 'an escrow does not hold what the deal funded') ??
      differs(cp, 'money', s.wallets, Object.fromEntries(HOLDERS.map((h) => [h, (genesis[h] + m.flow[h]).toString()])), 'a wallet does not hold its genesis balance plus what the closing steps paid it');
    if (v) return v;
  }
  return pass;
}

function checkSettle(_p: History, trace: ReadonlyArray<Observation>, expected: ModelStep[]): Verdict {
  const obs = steps(trace);
  const opened = new Set<number>();
  for (const [i, s] of obs.entries()) {
    const m = expected[i]!;
    const cp = `step ${s.i}`;
    const v =
      differs(cp, 'transition', s.stages, m.deals.map((d) => d.stage), 'a deal moved where the phase-one state machine has no edge, or did not move where it has one') ??
      differs(cp, 'settle once', s.settles, m.deals.map((d) => d.settles), 'a deal emitted a settling event other than once, at its close');
    if (v) return v;
    m.deals.forEach((d, k) => d.stage !== 'None' && opened.add(k));
  }
  const last = obs.at(-1);
  if (last) for (const k of opened) if (!FINAL.has(last.stages[k]!)) return violation(`step ${last.i}`, `deal ${k} was opened and is still ${last.stages[k]} after every deadline passed and the timeouts fired`, 'one final state');
  return pass;
}

const lastStep = (trace: ReadonlyArray<Observation>) => trace.map((o, i) => [o, i] as const).filter(([o]) => o.checkpoint === 'step').at(-1)![1];
const edit = (trace: ReadonlyArray<Observation>, f: (s: StepObservation) => StepObservation | undefined) => {
  const at = lastStep(trace);
  const changed = f(structuredClone(trace[at]!.value as StepObservation));
  return changed ? trace.map((o, i) => (i === at ? { ...o, value: changed } : o)) : undefined;
};

oracleProperty<History, ModelStep[], History>({
  id: 'deal.money-conserved',
  law: MONEY_LAW,
  owns: ['src/state.ts'],
  histories,
  resolve: plan,
  model: expectedFrom,
  driver: drive,
  check: checkMoney,
  timeout: 300_000,
  calibrations: [
    { name: 'seller paid one unit too much', law: 'money', history: { constructed: 'release' }, corrupt: (t) => edit(t, (s) => ({ ...s, wallets: { ...s.wallets, seller: (BigInt(s.wallets.seller) + 1n).toString() } })) },
    { name: 'escrow keeps the hold after release', law: 'money', difference: 'escrow', history: { constructed: 'release' }, corrupt: (t) => edit(t, (s) => ({ ...s, escrow: s.escrow.map((e, k) => (k === 0 ? '1' : e)) })) },
    { name: 'a unit appears from nowhere', law: 'money', difference: 'minted', history: { constructed: 'mutual' }, corrupt: (t) => edit(t, (s) => ({ ...s, total: (BigInt(s.total) + 1n).toString() })) },
    { name: 'the fee goes to the primary on a mutual settlement', law: 'money', history: { constructed: 'mutual' }, corrupt: (t) => edit(t, (s) => ({ ...s, wallets: { ...s.wallets, primary: (BigInt(s.wallets.primary) + 1n).toString(), buyer: (BigInt(s.wallets.buyer) - 1n).toString() } })) },
  ],
});

oracleProperty<History, ModelStep[], History>({
  id: 'deal.settles-once',
  law: SETTLE_LAW,
  owns: ['src/state.ts'],
  histories,
  resolve: plan,
  model: expectedFrom,
  driver: drive,
  check: checkSettle,
  timeout: 300_000,
  calibrations: [
    { name: 'a second settling event', law: 'settle once', history: { constructed: 'release' }, corrupt: (t) => edit(t, (s) => ({ ...s, settles: s.settles.map((n, k) => (k === 0 ? n + 1 : n)) })) },
    { name: 'a released deal turns refunded', law: 'transition', history: { constructed: 'release' }, corrupt: (t) => edit(t, (s) => ({ ...s, stages: s.stages.map((x, k) => (k === 0 ? 'Refunded' : x)) })) },
    { name: 'no one can fire the reclaim', law: 'one final state', history: { constructed: 'reclaim' }, difference: 'still Held', driver: (p: History, observe) => drive(p, observe, (s) => s.a === 'trigger' && s.kind === 'reclaim') },
  ],
});

const OFFER_EXPIRES = Date.parse(START) + OFFER_SECONDS * 1000;
const UNFUNDED = new Set(['Offered', 'AcceptedByAdjudicator']);

function checkCuts(_p: History, trace: ReadonlyArray<Observation>): Verdict {
  let last: StepObservation | undefined;
  for (const s of steps(trace)) {
    for (const [k, stage] of s.stages.entries()) {
      const cp = `step ${s.i}`;
      const from = last?.stages[k] ?? 'None';
      if (stage === 'Defaulted') return violation(cp, `deal ${k} shows Defaulted; a phase-one default refunds in the call that triggers it`, 'phase-one cuts');
      if (from === 'Expired' && stage !== 'Expired') return violation(cp, `deal ${k} left Expired for ${stage}`, 'phase-one cuts');
      if (stage !== 'Expired' || from === 'Expired') continue;
      if (!UNFUNDED.has(from)) return violation(cp, `deal ${k} went from ${from} to Expired; only an unfunded offer expires`, 'phase-one cuts');
      if (Date.parse(s.now) < OFFER_EXPIRES) return violation(cp, `deal ${k} expired at ${s.now}, before offerExpiresAt`, 'phase-one cuts');
    }
    last = s;
  }
  return pass;
}

oracleProperty<History, null, History>({
  id: 'deal.phase-one-cuts',
  law: {
    statement:
      'Under the phase-one profile no deal ever shows Defaulted: a default refunds the buyer in the same call that triggers it. A deal shows Expired only if it was offered and never funded, and only at or after offerExpiresAt; it never leaves Expired, so an expired offer is never funded.',
    authority:
      "ADR-0031 section 7 (an unfunded offer's expiry is the operators' own record, not a transaction; escrowState keeps Expired; an expired offer cannot be revived) and section 8; formal/README.md (SimChain's phase-one profile: Defaulted is never stored, expire_offer marks an unfunded offer Expired, a funded deal never reaches Expired)",
    limits:
      "SimChain with genesis profile phase_one, which runs core state.ts. formal/Holdback.tla PhaseOneCuts forbids Expired for the contract's stage, which stores nothing before funding; this law is about the state the operators show. It says nothing about money, which laws deal.money-conserved and deal.settles-once cover.",
  },
  owns: ['src/state.ts#step'],
  histories,
  resolve: plan,
  model: () => null,
  driver: drive,
  check: checkCuts,
  timeout: 300_000,
  calibrations: [
    { name: 'a deal shows Defaulted', law: 'phase-one cuts', difference: 'Defaulted', history: { constructed: 'release' }, corrupt: (t) => edit(t, (s) => ({ ...s, stages: s.stages.map((x, k) => (k === 0 ? 'Defaulted' : x)) })) },
    { name: 'a released deal shows Expired', law: 'phase-one cuts', difference: 'only an unfunded offer expires', history: { constructed: 'release' }, corrupt: (t) => edit(t, (s) => ({ ...s, stages: s.stages.map((x, k) => (k === 0 ? 'Expired' : x)) })) },
    { name: 'an offer expires early', law: 'phase-one cuts', difference: 'before offerExpiresAt', history: { constructed: 'expire-after-1' }, corrupt: (t) => t.map((o) => (o.checkpoint === 'step' ? { ...o, value: { ...(o.value as StepObservation), now: START } } : o)) },
    { name: 'an expired offer comes back', law: 'phase-one cuts', difference: 'left Expired', history: { constructed: 'expire-after-2' }, corrupt: (t) => edit(t, (s) => ({ ...s, stages: s.stages.map((x, k) => (k === 0 ? 'Held' : x)) })) },
  ],
});
