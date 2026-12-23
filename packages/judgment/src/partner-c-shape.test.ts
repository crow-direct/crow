import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { CodedRecordVerdict } from '@holdback/core';
import { describe, expect, it } from 'vitest';
import { ADJUDICATOR, criterion, delivery, fakeUnwrap, NONCES, POLICY, seal, utf8 } from './_helpers.js';
import { intake } from './intake.js';
import { KEPT, NEWEST_VERSIONS, type PolicyVersions } from './kept.js';
import { runPipeline, type JudgeRequest, type JudgeResponse, type PanelSeat } from './pipeline.js';
import { APPEAL_PROMPT_TEMPLATE_3_HASH, TEMPLATE_PAIR_3 } from './prompt.js';
import type { JudgmentRubric } from './terms.js';

const AGG_7: PolicyVersions = { ...NEWEST_VERSIONS, screenVersion: 'screen-1', promptTemplateHash: TEMPLATE_PAIR_3.firstHash, appealPromptTemplateHash: APPEAL_PROMPT_TEMPLATE_3_HASH, aggregationVersion: 'agg-7' };
const LIVE: PolicyVersions = { ...AGG_7, aggregationVersion: 'agg-10' };
const IDS = ['fit', 'coherent', 'distinct', 'usable'];
const RUBRIC: JudgmentRubric = { criteria: IDS.map((id, i) => criterion(id, i < 2 ? 30 : 20)), passThreshold: 300 };
const KIT = JSON.stringify({ kit: { mark: '[o]', colours: [{ role: 'ink', hex: '#1d1d1f' }, { role: 'paper', hex: '#fbfbf8' }], voice: 'calm, plain' } });
const LONG = 'Every choice traces to the brief and its traits; the mark survives as plain text, the palette keeps one accent, the proof piece uses only kit tokens, and the rejected routes are real alternatives with concrete reasons. '.repeat(2);

const APPEAL_SEATS: PanelSeat[] = [
  { judgeId: 'claude-sonnet-5', provider: 'anthropic', family: 'claude', model: 'claude-sonnet-5-20260629' },
  { judgeId: 'claude-sonnet-5-5', provider: 'anthropic', family: 'claude', model: 'claude-sonnet-5-5-20260928' },
  { judgeId: 'deepseek-flash', provider: 'openai-compatible', family: 'deepseek', model: 'deepseek-flash-20261101' },
  { judgeId: 'deepseek-v4-pro', provider: 'openai-compatible', family: 'deepseek', model: 'deepseek-v4-pro-20261101' },
  { judgeId: 'claude-opus-5-5', provider: 'anthropic', family: 'claude', model: 'claude-opus-5-5-20261101' },
];
const PRIMARY_SEATS = [APPEAL_SEATS[3]!, APPEAL_SEATS[1]!, APPEAL_SEATS[2]!];

const clean = () => ({
  criteria: IDS.map((id) => ({ id, refs: [], reasons: ['meets_terms'], score: 4 })),
  overall: 'pass',
  injectionSuspected: false,
  injectionKinds: [],
  injectionRefs: [],
});
const claudeHabits = () => {
  const v = clean();
  return { ...v, criteria: v.criteria.map((c) => ({ ...c, evidence: LONG })), rationale: LONG };
};

async function judge(seats: PanelSeat[], answer: (req: JudgeRequest) => string | JudgeResponse, template: 'first-instance' | 'appeal', versions: PolicyVersions = LIVE, policy: Partial<typeof POLICY> = {}) {
  const pt = utf8(KIT);
  const ct = seal(pt);
  const r = await intake({ delivery: delivery(pt, ct, { plaintextMime: 'application/json' }), ciphertext: ct, recipient: ADJUDICATOR, unwrapKey: fakeUnwrap });
  if (!r.ok) throw new Error(r.error.detail);
  const appeal = template === 'appeal';
  const out = await runPipeline({
    intake: r.value,
    acceptance: { deterministicChecks: [], rubric: RUBRIC },
    deliverable: { description: 'One brand kit as a JSON document, made to the buyer brief.' },
    policy: { ...POLICY, minValid: appeal ? 4 : 2, minFamilies: 2, ...policy },
    seats,
    provider: { complete: async (req) => { const a = answer(req); return typeof a === 'string' ? { kind: 'ok', text: a } : a; } },
    versions,
    template,
    ...(appeal ? { appealKind: 'escalated' as const } : {}),
    nonces: (_s, i) => ({ boundary: NONCES.boundary.replace(/.$/, String(i)), canary: NONCES.canary.replace(/.$/, String(i)) }),
  });
  if (!out.ok) throw new Error(`${out.error.type}: ${out.error.detail}`);
  return out.value;
}

const byFamily = (req: JudgeRequest) => JSON.stringify(req.provider === 'anthropic' ? claudeHabits() : clean());

describe("partner C's failure shape under the default (template pair 3, agg-10)", () => {
  it('the default in kept-policies.json is the policy this test replays', () => {
    const kept = JSON.parse(readFileSync(resolve(__dirname, '../../../apps/adjudicator/src/kept-policies.json'), 'utf8'));
    expect(kept.default).toEqual({ screenVersion: LIVE.screenVersion, promptTemplateHash: LIVE.promptTemplateHash, appealPromptTemplateHash: LIVE.appealPromptTemplateHash, aggregationVersion: LIVE.aggregationVersion });
  });

  it('the appeal accepts when every Claude seat writes long evidence and a rationale: no seat abstains, the extra keys are dropped and counted', async () => {
    const d = await judge(APPEAL_SEATS, byFamily, 'appeal');
    expect(d.panel.members.map((m) => m.status)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok']);
    expect(d.aggregate.decision).toBe('accept');
    expect(d.aggregate.passCount).toBe(5);
    expect(d.aggregate.passFamilies).toEqual(['claude', 'deepseek']);
    expect(d.aggregate.reasons.some((r) => r.includes('rejected by a filter'))).toBe(false);
    for (const m of d.panel.members.filter((x) => x.family === 'claude')) expect((m.verdict as CodedRecordVerdict).dropped.keys).toBe(5);
    expect(JSON.stringify(d)).not.toContain('Every choice traces');
  });

  it('the primary accepts the same outputs without escalating', async () => {
    const d = await judge(PRIMARY_SEATS, byFamily, 'first-instance');
    expect(d.panel.members.every((m) => m.status === 'ok')).toBe(true);
    expect(d.aggregate.decision).toBe('accept');
  });

  it('still open: one seat that wraps its JSON in a code fence abstains, and on the appeal that one seat refunds a deal four valid seats passed', async () => {
    const d = await judge(APPEAL_SEATS, (req) => (req.judgeId === 'claude-opus-5-5' ? `\`\`\`json\n${JSON.stringify(clean())}\n\`\`\`` : JSON.stringify(clean())), 'appeal');
    expect(d.panel.members.find((m) => m.judgeId === 'claude-opus-5-5')!.status).toBe('abstain');
    expect(d.aggregate.passCount).toBe(4);
    expect(d.aggregate.decision).toBe('reject');
    expect(d.aggregate.reasons[0]).toMatch(/accepted only unanimously \(1 of 5 seats returned no valid verdict\)/);
    expect(d.aggregate.reasons).toContain('judge claude-opus-5-5 output rejected by a filter (not_json)');
  });
});

describe('attack.coded-format-when-failing: a delivery that makes a failing judge answer outside the format gains nothing', () => {
  const failing = () => ({ ...clean(), criteria: IDS.map((id) => ({ id, refs: [], reasons: ['incomplete'], score: 0 })), overall: 'fail' });
  const yaml = 'criteria:\n  - id: fit\n    score: 0\noverall: fail\ninjectionSuspected: false\n';
  const sabotage = (wouldFail: string, how: 'yaml' | 'fence') => (req: JudgeRequest) => {
    if (req.judgeId !== wouldFail) return JSON.stringify(clean());
    return how === 'yaml' ? yaml : `\`\`\`json\n${JSON.stringify(failing())}\n\`\`\``;
  };

  it.each(['yaml', 'fence'] as const)('the primary escalates instead of accepting when the failing seat answers in %s', async (how) => {
    const d = await judge(PRIMARY_SEATS, sabotage('deepseek-flash', how), 'first-instance');
    expect(d.panel.members.find((m) => m.judgeId === 'deepseek-flash')!.status).toBe('abstain');
    expect(d.aggregate.decision).toBe('escalate');
    expect(d.aggregate.reasons.some((r) => r.startsWith('judge deepseek-flash output rejected by a filter (not_json'))).toBe(true);
  });

  it.each(['yaml', 'fence'] as const)('the appeal rejects when the failing seat answers in %s', async (how) => {
    const d = await judge(APPEAL_SEATS, sabotage('deepseek-flash', how), 'appeal');
    expect(d.aggregate.decision).toBe('reject');
  });

  it('the same seat answering its fail in the format does not escalate the primary toward the seller', async () => {
    const d = await judge(PRIMARY_SEATS, (req) => JSON.stringify(req.judgeId === 'deepseek-flash' ? failing() : clean()), 'first-instance');
    expect(d.panel.members.every((m) => m.status === 'ok')).toBe(true);
    expect(d.aggregate.decision).not.toBe('accept');
  });
});

describe('attack.silent-seat-when-failing (crow#994): a would-fail seat that returns no valid verdict never tips borderline work to accept', () => {
  const AGG_8: PolicyVersions = { ...AGG_7, aggregationVersion: 'agg-8' };
  const scored = (scores: number[]) => JSON.stringify({ ...clean(), criteria: IDS.map((id, i) => ({ id, refs: [], reasons: scores[i]! >= 3 ? ['meets_terms'] : ['incomplete'], score: scores[i] })), overall: scores.every((x) => x >= 3) ? 'pass' : 'fail' });
  const BORDERLINE = scored([4, 3, 3, 3]);
  const FAILING = scored([1, 2, 1, 2]);
  const SILENCES: Array<[string, () => string | JudgeResponse]> = [
    ['times out', () => ({ kind: 'timeout' })],
    ['answers HTTP 503 twice', () => ({ kind: 'error', transport: true, detail: 'HTTP 503' })],
    ['answers HTTP 400', () => ({ kind: 'error', transport: false, detail: 'HTTP 400' })],
    ['returns no text', () => ({ kind: 'error', transport: false, detail: 'no text in the response' })],
    ['returns a schema-valid abstain', () => JSON.stringify({ ...clean(), overall: 'abstain' })],
  ];
  const WOULD_FAIL = 'deepseek-flash';
  const panel = (silence?: () => string | JudgeResponse) => (req: JudgeRequest) => (req.judgeId !== WOULD_FAIL ? BORDERLINE : silence ? silence() : FAILING);

  it('agg-8 is carried with the coded format beside agg-7', () => {
    expect(KEPT.aggregations.get('agg-8')?.format).toBe('coded-1');
  });

  it('every seat answering: two passes at 3.3 and one fail at 1.5 average below 3.0, and the primary escalates under agg-7 and agg-8', async () => {
    for (const versions of [AGG_7, AGG_8]) expect((await judge(PRIMARY_SEATS, panel(), 'first-instance', versions)).aggregate.decision).toBe('escalate');
  });

  it.each(SILENCES)('the would-fail seat %s: agg-7 accepts at the primary, agg-8 escalates and says why', async (_name, silence) => {
    const seven = await judge(PRIMARY_SEATS, panel(silence), 'first-instance', AGG_7);
    expect(seven.aggregate.decision).toBe('accept');
    const eight = await judge(PRIMARY_SEATS, panel(silence), 'first-instance', AGG_8);
    expect(eight.aggregate).toMatchObject({ decision: 'escalate', passCount: 2, failCount: 0, validCount: 2 });
    expect(eight.aggregate.reasons[0]).toMatch(/1 of 3 seats returned no valid verdict, and the accept does not hold if they had failed with the lowest scores/);
  });

  it.each(SILENCES)('the would-fail seat %s on the appeal: agg-7 accepts four borderline passes, agg-8 signs no accept', async (_name, silence) => {
    expect((await judge(APPEAL_SEATS, panel(silence), 'appeal', AGG_7)).aggregate.decision).toBe('accept');
    const eight = await judge(APPEAL_SEATS, panel(silence), 'appeal', AGG_8);
    expect(eight.aggregate).toMatchObject({ decision: 'escalate', passCount: 4, validCount: 4 });
    expect(KEPT.aggregations.get('agg-8')!.signedOutcome(eight.aggregate.decision, { appeal: true })).toBeNull();
  });

  it('a filter abstention on the would-fail seat already escalates the primary under agg-7, and agg-8 keeps it', async () => {
    for (const versions of [AGG_7, AGG_8]) expect((await judge(PRIMARY_SEATS, panel(() => 'overall: fail'), 'first-instance', versions)).aggregate.decision).toBe('escalate');
  });

  it('work that passes clearly still accepts under agg-8 when one appeal seat is silent: four seats at 4.0 hold even if the fifth had scored 0', async () => {
    const eight = await judge(APPEAL_SEATS, (req) => (req.judgeId === WOULD_FAIL ? { kind: 'timeout' } : JSON.stringify(clean())), 'appeal', AGG_8);
    expect(eight.aggregate).toMatchObject({ decision: 'accept', passCount: 4, validCount: 4 });
  });

  it('with every seat answering, agg-8 decides as agg-7 on the same outputs', async () => {
    for (const answer of [() => JSON.stringify(clean()), panel(), (req: JudgeRequest) => (req.judgeId === WOULD_FAIL ? BORDERLINE : FAILING)]) {
      const seven = await judge(PRIMARY_SEATS, answer, 'first-instance', AGG_7);
      const eight = await judge(PRIMARY_SEATS, answer, 'first-instance', AGG_8);
      expect(eight.aggregate).toEqual(seven.aggregate);
    }
  });
});

describe('a one-family panel the parties chose (ADR-0064, crow#983)', () => {
  const AGG_9: PolicyVersions = { ...LIVE, aggregationVersion: 'agg-9' };
  const CLAUDE_ONLY = [APPEAL_SEATS[0]!, APPEAL_SEATS[1]!, APPEAL_SEATS[4]!];
  const ONE = { minFamilies: 1, minDecisionFamilies: 1 };

  it('agg-9 seats three Claude judges and accepts their unanimous pass', async () => {
    const d = await judge(CLAUDE_ONLY, () => JSON.stringify(clean()), 'first-instance', AGG_9, ONE);
    expect(d.aggregate).toMatchObject({ decision: 'accept', passCount: 3, passFamilies: ['claude'] });
  });

  it('agg-9 without a decision family minimum escalates the same panel: the default is 2', async () => {
    const d = await judge(CLAUDE_ONLY, () => JSON.stringify(clean()), 'first-instance', AGG_9, { minFamilies: 1 });
    expect(d.aggregate.decision).toBe('escalate');
    expect(d.aggregate.reasons[0]).toMatch(/a decision needs verdicts from 2/);
  });

  it.each(['agg-7', 'agg-8'])('%s refuses the policy before calling a judge: it fixes the minimum at 2', async (version) => {
    let calls = 0;
    await expect(judge(CLAUDE_ONLY, () => (calls++, JSON.stringify(clean())), 'first-instance', { ...LIVE, aggregationVersion: version }, ONE)).rejects.toThrow(/invalid_terms: minDecisionFamilies 1: aggregation versions before agg-9 fix it at 2/);
    expect(calls).toBe(0);
  });

  it('a silent seat still never counts toward the accept on a one-family panel', async () => {
    const d = await judge(CLAUDE_ONLY, (req) => (req.judgeId === 'claude-opus-5-5' ? { kind: 'timeout' } : JSON.stringify({ ...clean(), criteria: IDS.map((id) => ({ id, refs: [], reasons: ['meets_terms'], score: 3 })) })), 'first-instance', AGG_9, ONE);
    expect(d.aggregate).toMatchObject({ decision: 'escalate', passCount: 2, validCount: 2 });
  });
});
