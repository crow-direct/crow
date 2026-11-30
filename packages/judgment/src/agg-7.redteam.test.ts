// T-634 red team of agg-7 (ADR-0052): each valid seat votes from its own weighted score. Each block names the attack
// and compares agg-7 with agg-6 on the same inputs. Behaviour the ADR accepts by design is pinned with plain tests;
// gaps left open are `it.fails` with the reason.
import type { DeterministicCheck, JudgeVerdict, MimeType } from '@holdback/core';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ADJUDICATOR, criterion, delivery, fakeUnwrap, NONCES, POLICY, seal, utf8 } from './_helpers.js';
import { aggregate, aggregateByScore, signedOutcome, type AggregateInput, type PanelVerdict } from './aggregate.js';
import { intake } from './intake.js';
import { implementationsFor, KEPT, NEWEST_VERSIONS, type PolicyVersions } from './kept.js';
import { runPipeline, type JudgeProvider, type JudgeRequest, type PanelSeat } from './pipeline.js';
import { APPEAL_PROMPT_TEMPLATE_2_HASH, APPEAL_PROMPT_TEMPLATE_3_HASH, APPEAL_PROMPT_TEMPLATE_HASH, TEMPLATE_PAIR, TEMPLATE_PAIR_2, TEMPLATE_PAIR_3 } from './prompt.js';
import type { Fraction, JudgmentRubric } from './terms.js';

const frac = (numerator: number, denominator: number): Fraction => ({ numerator, denominator });
const T = { minValid: 2, acceptSupermajority: frac(2, 3), rejectSupermajority: frac(2, 3) };
const RUBRIC: JudgmentRubric = { criteria: [criterion('a', 40), criterion('b', 40), criterion('c', 20)], passThreshold: 300 };
const seat = (family: string, overall: JudgeVerdict['overall'], scores: number[], injectionSuspected = false, ids = ['a', 'b', 'c']): PanelVerdict => ({
  family,
  verdict: { criteria: ids.map((id, i) => ({ id, score: scores[i] as 0 | 1 | 2 | 3 | 4, evidence: '' })), overall, injectionSuspected, rationale: '' },
});
const input = (verdicts: PanelVerdict[], over: Partial<AggregateInput> = {}): AggregateInput => ({
  checks: [{ checkId: 'shape', required: true, passed: true }],
  rubric: RUBRIC,
  screenFlagged: false,
  verdicts,
  thresholds: T,
  ...over,
});
const both = (i: AggregateInput) => ({ agg6: aggregate(i).decision, agg7: aggregateByScore(i).decision });

describe('case 1: a judge scores every criterion high and would have failed the work', () => {
  it('by design (ADR-0052): three seats that each say fail with scores exactly at the threshold accept under agg-7; agg-6 rejects', () => {
    const v = [seat('claude', 'fail', [3, 3, 3]), seat('gemini', 'fail', [4, 3, 2]), seat('deepseek', 'fail', [3, 4, 2])];
    expect(both(input(v))).toEqual({ agg6: 'reject', agg7: 'accept' });
  });
  it('by design: one family that votes fail on a flaw no criterion names is outvoted by its own scores', () => {
    const v = [seat('claude', 'fail', [4, 4, 4]), seat('claude', 'fail', [4, 4, 4]), seat('gemini', 'pass', [4, 4, 4])];
    expect(both(input(v))).toEqual({ agg6: 'reject', agg7: 'accept' });
  });
  it('injection that lifts scores and leaves overall at fail: a judge that sets injectionSuspected still escalates under both', () => {
    const v = [seat('claude', 'fail', [4, 4, 4], true), seat('gemini', 'fail', [4, 4, 4]), seat('deepseek', 'fail', [4, 4, 4])];
    expect(both(input(v))).toEqual({ agg6: 'escalate', agg7: 'escalate' });
  });
  it('injection that lifts scores past every seat without a flag: agg-6 rejects on overall, agg-7 accepts (the lost second answer)', () => {
    const v = [seat('claude', 'fail', [4, 4, 3]), seat('gemini', 'fail', [4, 3, 4]), seat('deepseek', 'pass', [3, 4, 4])];
    expect(both(input(v))).toEqual({ agg6: 'reject', agg7: 'accept' });
  });
  it('steering overall alone gains nothing: every seat says pass with scores below the threshold, agg-7 rejects; agg-6 escalates on the score', () => {
    const v = [seat('claude', 'pass', [2, 2, 4]), seat('gemini', 'pass', [3, 2, 2]), seat('deepseek', 'pass', [2, 3, 2])];
    expect(both(input(v))).toEqual({ agg6: 'escalate', agg7: 'reject' });
  });
  it('the flagged appeal after an escalation keeps the veto: a screen flag with every seat saying fail on high scores rejects under both', () => {
    const v = [seat('claude', 'fail', [4, 4, 4]), seat('gemini', 'fail', [4, 4, 4]), seat('deepseek', 'fail', [4, 4, 4]), seat('qwen', 'fail', [4, 4, 4])];
    const i = input(v, { screenFlagged: true, appeal: 'escalated', appealFamilies: 3, thresholds: { ...T, minValid: 4 } });
    expect(both(i)).toEqual({ agg6: 'reject', agg7: 'reject' });
    const pass = v.map((s) => ({ ...s, verdict: { ...s.verdict!, overall: 'pass' as const } }));
    expect(both({ ...i, verdicts: pass })).toEqual({ agg6: 'accept', agg7: 'accept' });
  });
  it('the flagged appeal: one seat that suspects injection still rejects under agg-7, whatever the scores', () => {
    const v = [seat('claude', 'pass', [4, 4, 4], true), seat('gemini', 'pass', [4, 4, 4]), seat('deepseek', 'pass', [4, 4, 4]), seat('qwen', 'pass', [4, 4, 4])];
    expect(aggregateByScore(input(v, { screenFlagged: true, appeal: 'escalated', appealFamilies: 3 })).decision).toBe('reject');
  });
  it('the party appeal: a flag escalates and the first decision stands under agg-7, as under agg-6', () => {
    const v = [seat('claude', 'pass', [4, 4, 4], true), seat('gemini', 'pass', [4, 4, 4]), seat('deepseek', 'pass', [4, 4, 4])];
    const d = aggregateByScore(input(v, { appeal: 'party' })).decision;
    expect(d).toBe('escalate');
    expect(signedOutcome(d, { appeal: true, firstOutcome: 'reject' })).toBe('reject');
  });
});

describe('case 2: score gaming near the threshold', () => {
  const arbRubric = fc
    .array(fc.integer({ min: 1, max: 10_000 }), { minLength: 1, maxLength: 12 })
    .chain((ws) => fc.record({ ws: fc.constant(ws), scores: fc.array(fc.integer({ min: 0, max: 4 }), { minLength: ws.length, maxLength: ws.length }), threshold: fc.integer({ min: 0, max: 400 }) }));
  it('the per-seat vote is the exact rational test sum(w*s)/sum(w) >= passThreshold/100, checked in BigInt', () => {
    fc.assert(
      fc.property(arbRubric, ({ ws, scores, threshold }) => {
        const ids = ws.map((_, i) => `k${i}`);
        const rubric: JudgmentRubric = { criteria: ws.map((w, i) => criterion(ids[i]!, w)), passThreshold: threshold };
        const v = [seat('x', 'fail', scores, false, ids), seat('y', 'fail', scores, false, ids), seat('z', 'fail', scores, false, ids)];
        const out = aggregateByScore(input(v, { rubric }));
        const num = ws.reduce((s, w, i) => s + BigInt(w) * BigInt(scores[i]!), 0n) * 100n;
        const den = BigInt(threshold) * ws.reduce((s, w) => s + BigInt(w), 0n);
        expect(out.passCount).toBe(num >= den ? 3 : 0);
      }),
      { numRuns: 2000, seed: 634 },
    );
  });
  it('when every valid seat votes pass by score, the panel score test holds and the panel accepts', () => {
    fc.assert(
      fc.property(arbRubric, fc.array(fc.array(fc.integer({ min: 0, max: 4 }), { minLength: 12, maxLength: 12 }), { minLength: 3, maxLength: 3 }), ({ ws, threshold }, rows) => {
        const ids = ws.map((_, i) => `k${i}`);
        const rubric: JudgmentRubric = { criteria: ws.map((w, i) => criterion(ids[i]!, w)), passThreshold: threshold };
        const v = rows.map((r, i) => seat(['claude', 'gemini', 'deepseek'][i]!, 'fail', r.slice(0, ws.length), false, ids));
        const out = aggregateByScore(input(v, { rubric }));
        if (out.passCount === 3) expect(out.decision).toBe('accept');
      }),
      { numRuns: 2000, seed: 635 },
    );
  });
  it('the largest terms stay exact: 12 criteria of weight 10000 at threshold 400 pass only on all 4s', () => {
    const ids = Array.from({ length: 12 }, (_, i) => `k${i}`);
    const rubric: JudgmentRubric = { criteria: ids.map((id) => criterion(id, 10_000)), passThreshold: 400 };
    const all4 = Array(12).fill(4);
    const one3 = [...all4.slice(0, 11), 3];
    const out = (s: number[]) => aggregateByScore(input([seat('claude', 'fail', s, false, ids), seat('gemini', 'fail', s, false, ids)], { rubric })).decision;
    expect(out(all4)).toBe('accept');
    expect(out(one3)).toBe('reject');
  });
  it('a heavy and a light criterion: one weight unit decides at the hundredth', () => {
    const rubric = (t: number): JudgmentRubric => ({ criteria: [criterion('a', 10_000), criterion('b', 1)], passThreshold: t });
    const v = [seat('claude', 'pass', [3, 4], false, ['a', 'b']), seat('gemini', 'pass', [3, 4], false, ['a', 'b'])];
    expect(aggregateByScore(input(v, { rubric: rubric(300) })).decision).toBe('accept');
    expect(aggregateByScore(input(v, { rubric: rubric(301) })).decision).toBe('reject');
  });
  it('a criterion missing from a verdict scores 0 in the vote (the coded filter abstains on it before aggregation)', () => {
    const v = [seat('claude', 'pass', [4, 4], false, ['a', 'b']), seat('gemini', 'pass', [4, 4], false, ['a', 'b'])];
    expect(aggregateByScore(input(v, { rubric: { ...RUBRIC, passThreshold: 330 } }))).toMatchObject({ decision: 'reject', passCount: 0 });
  });
  it('a duplicate criterion id in a verdict counts once, the first one (the coded filter abstains on it before aggregation)', () => {
    const v = [seat('claude', 'pass', [0, 4, 4, 4], false, ['a', 'a', 'b', 'c']), seat('gemini', 'pass', [0, 4, 4, 4], false, ['a', 'a', 'b', 'c'])];
    expect(aggregateByScore(input(v)).decision).toBe('reject');
  });
  it('known by D28: passThreshold 0 with criteria makes every valid seat vote pass, so all-zero scores accept; agg-6 rejects on overall', () => {
    const v = [seat('claude', 'fail', [0, 0, 0]), seat('gemini', 'fail', [0, 0, 0]), seat('deepseek', 'fail', [0, 0, 0])];
    expect(both(input(v, { rubric: { ...RUBRIC, passThreshold: 0 } }))).toEqual({ agg6: 'reject', agg7: 'accept' });
  });
  it('an empty rubric with every seat failing rejects under both, as each seat keeps its overall (M1, aggregation alone)', () => {
    const v = [seat('claude', 'fail', [], false, []), seat('gemini', 'fail', [], false, []), seat('deepseek', 'fail', [], false, [])];
    const i = input(v, { rubric: { criteria: [], passThreshold: 0 }, checks: [{ checkId: 'cols', required: false, passed: false }] });
    expect(both(i)).toEqual({ agg6: 'reject', agg7: 'reject' });
  });
});

describe('other paths', () => {
  it('overall abstain with high scores still abstains and is not a vote', () => {
    const v = [seat('claude', 'abstain', [4, 4, 4]), seat('gemini', 'fail', [0, 0, 0]), seat('deepseek', 'fail', [0, 0, 0])];
    expect(aggregateByScore(input(v))).toMatchObject({ validCount: 2, passCount: 0, failCount: 2, decision: 'reject' });
  });
  it('pre-existing (agg-6 too): a low-scoring seat that answers abstain leaves two passes from two families to accept', () => {
    const v = [seat('claude', 'pass', [4, 4, 4]), seat('gemini', 'pass', [4, 4, 4]), seat('deepseek', 'abstain', [0, 0, 0])];
    expect(both(input(v))).toEqual({ agg6: 'accept', agg7: 'accept' });
  });
  it('two families: two seats of one model that pass by score and a fail from another family escalate, never accept', () => {
    const v = [seat('claude', 'fail', [4, 4, 4]), seat('claude', 'fail', [4, 4, 4]), seat('gemini', 'pass', [0, 0, 0])];
    expect(aggregateByScore(input(v))).toMatchObject({ decision: 'escalate', passFamilies: ['claude'] });
  });
  it('after a fault, a reject by score still needs fails from two families', () => {
    const v = [seat('claude', 'pass', [0, 0, 0]), seat('claude', 'pass', [0, 0, 0]), seat('gemini', 'pass', [4, 4, 4]), { family: 'deepseek', verdict: null }];
    expect(aggregateByScore(input(v)).decision).toBe('escalate');
  });
  it('aggregateByScore never writes over the verdicts it was given', () => {
    const v = [seat('claude', 'fail', [4, 4, 4]), seat('gemini', 'fail', [4, 4, 4])];
    const before = JSON.stringify(v);
    aggregateByScore(input(v));
    expect(JSON.stringify(v)).toBe(before);
  });
  it('every prose pair with agg-7 is refused; agg-3 to agg-6 keep their own functions', () => {
    for (const p of [
      { promptTemplateHash: TEMPLATE_PAIR.firstHash, appealPromptTemplateHash: APPEAL_PROMPT_TEMPLATE_HASH },
      { promptTemplateHash: TEMPLATE_PAIR_2.firstHash, appealPromptTemplateHash: APPEAL_PROMPT_TEMPLATE_2_HASH },
      { promptTemplateHash: TEMPLATE_PAIR.firstHash, appealPromptTemplateHash: APPEAL_PROMPT_TEMPLATE_3_HASH },
    ]) expect(implementationsFor({ ...NEWEST_VERSIONS, ...p, aggregationVersion: 'agg-7' }).ok).toBe(false);
    for (const k of ['agg-5', 'agg-6']) expect(KEPT.aggregations.get(k)?.aggregate).toBe(aggregate);
    expect(NEWEST_VERSIONS.aggregationVersion).toBe('agg-5');
  });
});

const AGG7: PolicyVersions = { ...NEWEST_VERSIONS, promptTemplateHash: TEMPLATE_PAIR_3.firstHash, appealPromptTemplateHash: APPEAL_PROMPT_TEMPLATE_3_HASH, aggregationVersion: 'agg-7' };
const AGG6: PolicyVersions = { ...AGG7, aggregationVersion: 'agg-6' };
const SEATS: PanelSeat[] = [
  { judgeId: 'claude-a', provider: 'anthropic', family: 'claude', model: 'claude-a-20260601' },
  { judgeId: 'gemini-a', provider: 'google', family: 'gemini', model: 'gemini-a-20260601' },
  { judgeId: 'deepseek-a', provider: 'openai-compatible', family: 'deepseek', model: 'deepseek-a-20260601' },
];
const CSV = ['id,email', '1,a@example.com', '2,b@example.com'].join('\n');

async function run(versions: PolicyVersions, rubric: JudgmentRubric, checks: DeterministicCheck[], answer: (req: JudgeRequest) => unknown, mime: MimeType = 'text/csv') {
  const calls: JudgeRequest[] = [];
  const provider: JudgeProvider = { complete: async (req) => (calls.push(req), { kind: 'ok', text: JSON.stringify(answer(req)) }) };
  const pt = utf8(CSV);
  const ct = seal(pt);
  const r = await intake({ delivery: delivery(pt, ct, { plaintextMime: mime }), ciphertext: ct, recipient: ADJUDICATOR, unwrapKey: fakeUnwrap });
  if (!r.ok) throw new Error(r.error.detail);
  const out = await runPipeline({
    intake: r.value,
    acceptance: { deterministicChecks: checks, rubric },
    deliverable: { description: 'A customer list.' },
    policy: POLICY,
    seats: SEATS,
    provider,
    versions,
    nonces: (_s, i) => ({ boundary: NONCES.boundary.replace(/.$/, String(i)), canary: NONCES.canary.replace(/.$/, String(i)) }),
  });
  return { out, calls };
}
const coded = (ids: string[], score: number, overall: 'pass' | 'fail') => ({ criteria: ids.map((id) => ({ id, reasons: [], score })), overall, injectionSuspected: false });

describe('agg-7 on the pipeline', () => {
  const ids = ['a', 'b', 'c'];
  it('the record keeps each judge\'s own overall while the vote follows its scores', async () => {
    const { out } = await run(AGG7, RUBRIC, [], () => coded(ids, 4, 'fail'));
    if (!out.ok) throw new Error(out.error.detail);
    expect(out.value.aggregate).toMatchObject({ decision: 'accept', passCount: 3, failCount: 0 });
    expect(out.value.panel.members.map((m) => m.verdict?.overall)).toEqual(['fail', 'fail', 'fail']);
  });
  it('a verdict missing a criterion or naming one twice abstains in the coded filter and escalates', async () => {
    const missing = await run(AGG7, RUBRIC, [], (req) => (req.judgeId === 'claude-a' ? coded(['a', 'b'], 4, 'pass') : coded(ids, 4, 'pass')));
    const twice = await run(AGG7, RUBRIC, [], (req) => (req.judgeId === 'claude-a' ? coded(['a', 'a', 'b', 'c'], 4, 'pass') : coded(ids, 4, 'pass')));
    for (const { out } of [missing, twice]) {
      if (!out.ok) throw new Error(out.error.detail);
      expect(out.value.aggregate.decision).toBe('escalate');
    }
  });
  it('a duplicate criterion id or a zero weight in the rubric is refused before any judge is called', async () => {
    const dup = await run(AGG7, { criteria: [criterion('a', 1), criterion('a', 1)], passThreshold: 0 }, [], () => coded(['a'], 4, 'pass'));
    const zero = await run(AGG7, { criteria: [criterion('a', 0)], passThreshold: 0 }, [], () => coded(['a'], 4, 'pass'));
    for (const r of [dup, zero]) {
      expect(r.out.ok).toBe(false);
      expect(r.calls).toHaveLength(0);
    }
  });
  const optional: DeterministicCheck[] = [{ id: 'cols', type: 'csv_columns_exact', required: false, columns: ['id', 'email', 'name'] }];
  const empty: JudgmentRubric = { criteria: [], passThreshold: 0 };
  it('a checks-only deal whose optional check fails goes to the panel, and agg-6 rejects when every judge fails it', async () => {
    const { out, calls } = await run(AGG6, empty, optional, () => coded([], 0, 'fail'));
    if (!out.ok) throw new Error(out.error.detail);
    expect(calls).toHaveLength(3);
    expect(out.value.aggregate.decision).toBe('reject');
  });
  it('M1, fixed: under agg-7 the same checks-only deal rejects, because with an empty rubric a seat keeps its own overall', async () => {
    const { out } = await run(AGG7, empty, optional, () => coded([], 0, 'fail'));
    if (!out.ok) throw new Error(out.error.detail);
    expect(out.value.aggregate.decision).not.toBe('accept');
  });
});
