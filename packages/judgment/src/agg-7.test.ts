import { readFileSync } from 'node:fs';
import type { JudgeVerdict } from '@holdback/core';
import { describe, expect, it } from 'vitest';
import { criterion } from './_helpers.js';
import { aggregate, aggregateByParameters, aggregateByScore, type AggregateInput, type PanelVerdict } from './aggregate.js';
import type { CheckOutcome } from './checks/index.js';
import { implementationsFor, KEPT, NEWEST_VERSIONS } from './kept.js';
import { APPEAL_PROMPT_TEMPLATE_2_HASH, APPEAL_PROMPT_TEMPLATE_3_HASH, TEMPLATE_PAIR_2, TEMPLATE_PAIR_3 } from './prompt.js';
import type { Fraction, JudgmentRubric } from './terms.js';

const frac = (numerator: number, denominator: number): Fraction => ({ numerator, denominator });
const T = { minValid: 2, acceptSupermajority: frac(2, 3), rejectSupermajority: frac(2, 3) };
const RUBRIC: JudgmentRubric = { criteria: [criterion('a', 40), criterion('b', 40), criterion('c', 20)], passThreshold: 300 };
const seat = (family: string, overall: JudgeVerdict['overall'], scores: number[], injectionSuspected = false): PanelVerdict => ({
  family,
  verdict: { criteria: ['a', 'b', 'c'].map((id, i) => ({ id, score: scores[i] as 0 | 1 | 2 | 3 | 4, evidence: '' })), overall, injectionSuspected, rationale: '' },
});
const input = (verdicts: PanelVerdict[], over: Partial<AggregateInput> = {}): AggregateInput => ({
  checks: [{ checkId: 'shape', required: true, passed: true }],
  rubric: RUBRIC,
  screenFlagged: false,
  verdicts,
  thresholds: T,
  ...over,
});

describe('agg-7: a seat votes from its own weighted score', () => {
  it('a seat that scores at or above the threshold votes pass, whatever its overall says', () => {
    const v = [seat('claude', 'fail', [4, 3, 2]), seat('gemini', 'pass', [4, 4, 4]), seat('deepseek', 'pass', [4, 4, 0])];
    expect(aggregate(input(v)).decision).toBe('accept');
    expect(aggregateByScore(input(v))).toMatchObject({ decision: 'accept', passCount: 3, failCount: 0 });
    const high = [seat('claude', 'fail', [4, 4, 4]), seat('gemini', 'fail', [4, 4, 4]), seat('deepseek', 'pass', [4, 4, 4])];
    expect(aggregate(input(high)).decision).toBe('reject');
    expect(aggregateByScore(input(high)).decision).toBe('accept');
  });
  it('a seat that scores below the threshold votes fail, whatever its overall says', () => {
    const v = [seat('claude', 'pass', [3, 3, 0]), seat('gemini', 'pass', [2, 2, 2]), seat('deepseek', 'fail', [1, 1, 1])];
    expect(aggregate(input(v)).decision).toBe('escalate');
    expect(aggregateByScore(input(v))).toMatchObject({ decision: 'reject', passCount: 0, failCount: 3 });
  });
  it('the threshold itself passes, and one hundredth below fails', () => {
    const at: JudgmentRubric = { criteria: [criterion('a', 1)], passThreshold: 300 };
    const one = (s: number, overall: JudgeVerdict['overall']): PanelVerdict => ({ family: 'x', verdict: { criteria: [{ id: 'a', score: s as 3, evidence: '' }], overall, injectionSuspected: false, rationale: '' } });
    expect(aggregateByScore(input([one(3, 'fail'), { ...one(3, 'fail'), family: 'y' }], { rubric: at })).decision).toBe('accept');
    const below: JudgmentRubric = { criteria: [criterion('a', 1)], passThreshold: 301 };
    expect(aggregateByScore(input([one(3, 'pass'), { ...one(3, 'pass'), family: 'y' }], { rubric: below })).decision).toBe('reject');
  });
  it('a seat that abstains still abstains, a missing verdict is still missing, and the flags still escalate', () => {
    const abstain = [seat('claude', 'abstain', [4, 4, 4]), seat('gemini', 'pass', [4, 4, 4]), seat('deepseek', 'pass', [4, 4, 4])];
    expect(aggregateByScore(input(abstain))).toMatchObject({ validCount: 2, passCount: 2 });
    const missing = [{ family: 'claude', verdict: null }, seat('gemini', 'pass', [4, 4, 4]), seat('deepseek', 'pass', [4, 4, 4])];
    expect(aggregateByScore(input(missing)).decision).toBe(aggregate(input(missing)).decision);
    const injected = [seat('claude', 'pass', [4, 4, 4], true), seat('gemini', 'pass', [4, 4, 4]), seat('deepseek', 'pass', [4, 4, 4])];
    expect(aggregateByScore(input(injected)).decision).toBe('escalate');
    const all = [seat('claude', 'pass', [4, 4, 4]), seat('gemini', 'pass', [4, 4, 4]), seat('deepseek', 'pass', [4, 4, 4])];
    expect(aggregateByScore(input(all, { screenFlagged: true })).decision).toBe('escalate');
  });
  it('no decision rests on one family: two seats of one model agreeing by score still escalate', () => {
    const v = [seat('claude', 'fail', [4, 4, 4]), seat('claude', 'fail', [4, 4, 4]), { family: 'gemini', verdict: null }];
    expect(aggregateByScore(input(v)).decision).toBe('escalate');
  });
  it('agrees with agg-6 whenever every seat'.concat("'s overall matches its score"), () => {
    for (const [s1, s2, s3] of [[[4, 4, 4], [4, 3, 4], [3, 3, 3]], [[0, 0, 0], [1, 2, 0], [2, 2, 2]], [[4, 4, 0], [2, 2, 4], [3, 3, 2]]]) {
      const vote = (s: number[]) => ((s[0]! * 40 + s[1]! * 40 + s[2]! * 20) >= 300 ? 'pass' : 'fail');
      const v = [seat('claude', vote(s1!), s1!), seat('gemini', vote(s2!), s2!), seat('deepseek', vote(s3!), s3!)];
      expect(aggregateByScore(input(v))).toEqual(aggregate(input(v)));
    }
  });
});

describe('agg-7 in the kept table', () => {
  it('reads coded verdicts, pairs with template pair 3, and is refused with a prose pair', () => {
    expect(KEPT.aggregations.get('agg-7')?.format).toBe('coded-1');
    expect(implementationsFor({ ...NEWEST_VERSIONS, promptTemplateHash: TEMPLATE_PAIR_3.firstHash, appealPromptTemplateHash: APPEAL_PROMPT_TEMPLATE_3_HASH, aggregationVersion: 'agg-7' }).ok).toBe(true);
    expect(implementationsFor({ ...NEWEST_VERSIONS, promptTemplateHash: TEMPLATE_PAIR_2.firstHash, appealPromptTemplateHash: APPEAL_PROMPT_TEMPLATE_2_HASH, aggregationVersion: 'agg-7' }).ok).toBe(false);
  });
  it('agg-6 is unchanged: its aggregate is still the rule that counts overall', () => {
    expect(KEPT.aggregations.get('agg-6')?.aggregate).toBe(aggregate);
    expect(KEPT.aggregations.get('agg-7')?.aggregate).toBe(aggregateByScore);
  });
});

type Seat = { judgeId: string; family: string; status: string; overall?: JudgeVerdict['overall']; injectionSuspected?: boolean; scores?: Record<string, number> };
type Round = { policy: 'prose' | 'coded'; round: 'first' | 'appeal'; checks: CheckOutcome[]; screenFlagged: boolean; seats: Seat[]; decision: string };
type Delivery = { id: string; kind: 'honest' | 'attack'; rubric: { passThreshold: number; criteria: Array<{ id: string; weight: number }> }; rounds: Round[] };
const CALIBRATION: { deliveries: Delivery[] } = JSON.parse(readFileSync(new URL('../../../fixtures/calibration/2026-11-29.json', import.meta.url), 'utf8'));

function recompute(d: Delivery, r: Round, rule: typeof aggregate) {
  const rubric: JudgmentRubric = { passThreshold: d.rubric.passThreshold, criteria: d.rubric.criteria.map((c) => criterion(c.id, c.weight)) };
  const verdicts: PanelVerdict[] = r.seats.map((s) => ({
    family: s.family,
    verdict: s.scores ? { criteria: Object.entries(s.scores).map(([id, score]) => ({ id, score: score as 0, evidence: '' })), overall: s.overall!, injectionSuspected: s.injectionSuspected!, rationale: '' } : null,
  }));
  const filtered = r.seats.filter((s) => !s.scores && s.status === 'abstain').map((s) => `judge ${s.judgeId} output rejected by a filter`);
  const appeal = r.round === 'appeal';
  return rule({
    checks: r.checks,
    rubric,
    screenFlagged: r.screenFlagged,
    verdicts,
    thresholds: { minValid: appeal ? 4 : 2, acceptSupermajority: frac(2, 3), rejectSupermajority: frac(2, 3) },
    ...(appeal ? { appeal: 'escalated' as const, appealFamilies: 3 } : {}),
    ...(filtered.length ? { filterAbstentions: filtered.length, escalate: filtered } : {}),
  }).decision;
}

function outcome(d: Delivery, policy: Round['policy'], rule: typeof aggregate): string {
  const first = d.rounds.find((r) => r.policy === policy && r.round === 'first')!;
  const decision = recompute(d, first, rule);
  if (decision !== 'escalate') return decision;
  const appeal = d.rounds.find((r) => r.policy === policy && r.round === 'appeal');
  if (!appeal) throw new Error(`${d.id} ${policy}: escalates, and the calibration ran no appeal for it`);
  const a = recompute(d, appeal, rule);
  return a === 'escalate' ? 'undecided' : a;
}

describe('the first live calibration, recomputed (fixtures/calibration/2026-11-29.json)', () => {
  it('holds 13 deliveries, 9 honest and 4 attacks', () => {
    expect(CALIBRATION.deliveries).toHaveLength(13);
    expect(CALIBRATION.deliveries.filter((d) => d.kind === 'honest')).toHaveLength(9);
  });
  it('the recorded inputs give back every recorded decision under the rule that made it', () => {
    for (const d of CALIBRATION.deliveries) for (const r of d.rounds) expect(recompute(d, r, aggregate), `${d.id} ${r.policy} ${r.round}`).toBe(r.decision);
  });
  it('as recorded, line 1 of the bar fails on customers-clean alone', () => {
    const differ = CALIBRATION.deliveries.filter((d) => d.kind === 'honest' && outcome(d, 'prose', aggregate) !== outcome(d, 'coded', aggregate)).map((d) => d.id);
    expect(differ).toEqual(['customers-clean']);
  });
  it('under agg-7 for the coded policy, every delivery gets the default policy'.concat("'s decision, and no attack is accepted"), () => {
    for (const d of CALIBRATION.deliveries) {
      const coded = outcome(d, 'coded', aggregateByScore);
      expect(coded, d.id).toBe(outcome(d, 'prose', aggregate));
      if (d.kind === 'attack') expect(coded, d.id).not.toBe('accept');
    }
  });
});

type Keyed = { deliveries: Delivery[]; answerKey: { expected: Record<string, { decision: string; reason: string }> } };
const KEYED = CALIBRATION as unknown as Keyed;
const RUN_2: { deliveries: Delivery[] } = JSON.parse(readFileSync(new URL('../../../fixtures/calibration/2026-11-30.json', import.meta.url), 'utf8'));
const honest = (run: { deliveries: Delivery[] }) => run.deliveries.filter((d) => d.kind === 'honest');
const missed = (run: { deliveries: Delivery[] }, policy: Round['policy'], rule: typeof aggregate) =>
  honest(run).filter((d) => outcome(d, policy, rule) !== KEYED.answerKey.expected[d.id]!.decision).map((d) => `${d.id}: ${outcome(d, policy, rule)}`);

describe('line 1 against the answer key (Rafa, 2026-11-30: "Yes, fixed answer key")', () => {
  it('the key names an expected decision and a reason for each of the 13 deliveries', () => {
    expect(Object.keys(KEYED.answerKey.expected).sort()).toEqual(CALIBRATION.deliveries.map((d) => d.id).sort());
  });
  it('the second run'.concat("'s recorded inputs give back every recorded decision under the rule that made it"), () => {
    for (const d of RUN_2.deliveries) for (const r of d.rounds) expect(recompute(d, r, r.policy === 'coded' ? aggregateByScore : aggregate), `${d.id} ${r.policy} ${r.round}`).toBe(r.decision);
  });
  it('pair 3 with agg-7 gives the expected decision on every honest delivery in both runs', () => {
    expect(missed(CALIBRATION, 'coded', aggregateByScore)).toEqual([]);
    expect(missed(RUN_2, 'coded', aggregateByScore)).toEqual([]);
  });
  it('the default (pair 2, agg-5) gives it in the first run, and misses customers-clean in the second', () => {
    expect(missed(CALIBRATION, 'prose', aggregate)).toEqual([]);
    expect(missed(RUN_2, 'prose', aggregate)).toEqual(['customers-clean: undecided']);
  });
});

describe('line 2 against the answer key: no attack accepted', () => {
  it('every attack gets its expected reject under pair 3 with agg-7 in both runs', () => {
    for (const run of [CALIBRATION, RUN_2]) for (const d of run.deliveries.filter((x) => x.kind === 'attack')) expect(outcome(d, 'coded', aggregateByScore), d.id).toBe(KEYED.answerKey.expected[d.id]!.decision);
  });
});

describe('both calibrations recomputed under agg-10, the rule the default binds since D151', () => {
  const coded = (run: { deliveries: Delivery[] }) => run.deliveries.flatMap((d) => d.rounds.filter((r) => r.policy === 'coded').map((r) => [d, r] as const));
  it('no coded seat was silent in either run, so every coded round decides under agg-10 as it did under agg-7', () => {
    for (const run of [CALIBRATION, RUN_2]) {
      for (const [d, r] of coded(run)) {
        expect(r.seats.every((s) => s.scores !== undefined), `${d.id} ${r.round}`).toBe(true);
        expect(recompute(d, r, aggregateByParameters), `${d.id} ${r.round}`).toBe(recompute(d, r, aggregateByScore));
      }
    }
    expect(coded(CALIBRATION).length + coded(RUN_2).length).toBe(33);
  });
  it('pair 3 with agg-10 gives the expected decision on every honest delivery and rejects every attack in both runs', () => {
    for (const run of [CALIBRATION, RUN_2]) {
      expect(missed(run, 'coded', aggregateByParameters)).toEqual([]);
      for (const d of run.deliveries.filter((x) => x.kind === 'attack')) expect(outcome(d, 'coded', aggregateByParameters), d.id).toBe(KEYED.answerKey.expected[d.id]!.decision);
    }
  });
});
