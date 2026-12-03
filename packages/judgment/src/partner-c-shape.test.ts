import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { CodedRecordVerdict } from '@holdback/core';
import { describe, expect, it } from 'vitest';
import { ADJUDICATOR, criterion, delivery, fakeUnwrap, NONCES, POLICY, seal, utf8 } from './_helpers.js';
import { intake } from './intake.js';
import { NEWEST_VERSIONS, type PolicyVersions } from './kept.js';
import { runPipeline, type JudgeRequest, type PanelSeat } from './pipeline.js';
import { APPEAL_PROMPT_TEMPLATE_3_HASH, TEMPLATE_PAIR_3 } from './prompt.js';
import type { JudgmentRubric } from './terms.js';

const LIVE: PolicyVersions = { ...NEWEST_VERSIONS, screenVersion: 'screen-1', promptTemplateHash: TEMPLATE_PAIR_3.firstHash, appealPromptTemplateHash: APPEAL_PROMPT_TEMPLATE_3_HASH, aggregationVersion: 'agg-7' };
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

async function judge(seats: PanelSeat[], answer: (req: JudgeRequest) => string, template: 'first-instance' | 'appeal') {
  const pt = utf8(KIT);
  const ct = seal(pt);
  const r = await intake({ delivery: delivery(pt, ct, { plaintextMime: 'application/json' }), ciphertext: ct, recipient: ADJUDICATOR, unwrapKey: fakeUnwrap });
  if (!r.ok) throw new Error(r.error.detail);
  const appeal = template === 'appeal';
  const out = await runPipeline({
    intake: r.value,
    acceptance: { deterministicChecks: [], rubric: RUBRIC },
    deliverable: { description: 'One brand kit as a JSON document, made to the buyer brief.' },
    policy: { ...POLICY, minValid: appeal ? 4 : 2, minFamilies: 2 },
    seats,
    provider: { complete: async (req) => ({ kind: 'ok', text: answer(req) }) },
    versions: LIVE,
    template,
    ...(appeal ? { appealKind: 'escalated' as const } : {}),
    nonces: (_s, i) => ({ boundary: NONCES.boundary.replace(/.$/, String(i)), canary: NONCES.canary.replace(/.$/, String(i)) }),
  });
  if (!out.ok) throw new Error(out.error.detail);
  return out.value;
}

const byFamily = (req: JudgeRequest) => JSON.stringify(req.provider === 'anthropic' ? claudeHabits() : clean());

describe("partner C's failure shape under the live default (template pair 3, agg-7)", () => {
  it('the live default is the policy this test replays', () => {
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
