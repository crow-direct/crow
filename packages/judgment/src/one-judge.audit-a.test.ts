import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ADJUDICATOR, delivery, fakeUnwrap, GOOD_CSV, NONCES, POLICY, RUBRIC, seal, utf8 } from './_helpers.js';
import { intake } from './intake.js';
import type { PolicyVersions } from './kept.js';
import { runPipeline, type JudgeRequest, type JudgeResponse, type JudgmentDraft, type PanelSeat } from './pipeline.js';
import { TEMPLATE_PAIR, TEMPLATE_PAIR_2, TEMPLATE_PAIR_3 } from './prompt.js';
import { criterionIdsOf, honestVerdict } from './providers/fake.js';

const MARK = 'ZQXJJUDGETEXT';
const coded = (agg: string): PolicyVersions => ({ screenVersion: 'screen-1', promptTemplateHash: TEMPLATE_PAIR_3.firstHash, appealPromptTemplateHash: TEMPLATE_PAIR_3.appealHash, aggregationVersion: agg });
const DEFAULT = (JSON.parse(readFileSync(new URL('../../../apps/adjudicator/src/kept-policies.json', import.meta.url), 'utf8')) as { default: PolicyVersions }).default;
const VERSIONS: Array<[string, PolicyVersions, boolean]> = [
  ['agg-3 with pair 1', { screenVersion: 'screen-1', promptTemplateHash: TEMPLATE_PAIR.firstHash, appealPromptTemplateHash: TEMPLATE_PAIR.appealHash, aggregationVersion: 'agg-3' }, false],
  ['agg-4 with pair 1', { screenVersion: 'screen-1', promptTemplateHash: TEMPLATE_PAIR.firstHash, appealPromptTemplateHash: TEMPLATE_PAIR.appealHash, aggregationVersion: 'agg-4' }, false],
  ['agg-5 with pair 2', { screenVersion: 'screen-1', promptTemplateHash: TEMPLATE_PAIR_2.firstHash, appealPromptTemplateHash: TEMPLATE_PAIR_2.appealHash, aggregationVersion: 'agg-5' }, false],
  ['agg-6 with pair 3', coded('agg-6'), true],
  ['agg-7 with pair 3', coded('agg-7'), true],
  ['agg-8 with pair 3', coded('agg-8'), true],
  ['agg-9 with pair 3', coded('agg-9'), true],
  ['agg-10 with pair 3 (the default)', coded('agg-10'), true],
];

const A: PanelSeat = { judgeId: 'claude-a', provider: 'anthropic', family: 'claude', model: 'claude-opus-5-5-20260601' };
const A2: PanelSeat = { judgeId: 'claude-b', provider: 'anthropic', family: 'claude', model: 'claude-sonnet-5-5-20260601' };
const B: PanelSeat = { judgeId: 'gpt-a', provider: 'openai-compatible', family: 'gpt', model: 'gpt-7-2026-05-01' };
const C: PanelSeat = { judgeId: 'gemini-a', provider: 'google', family: 'gemini', model: 'gemini-4-pro-001' };
const repeat = (s: PanelSeat): PanelSeat => ({ ...s, judgeId: `${s.judgeId}:2` });
const THREE = [A, B, C];
const FIVE = [A, B, C, repeat(A), repeat(B)];
const FIVE_C_TWICE = [A, B, C, repeat(C), repeat(B)];

type Answer = (req: JudgeRequest) => JudgeResponse | never;
const isCoded = (req: JudgeRequest) => req.system.includes('"injectionKinds"');
const canaryOf = (req: JudgeRequest) => /CANARY-([0-9a-f]{32})/.exec(req.system)![1]!;
function shaped(req: JudgeRequest, o: { overall?: string; score?: number; suspected?: boolean; extra?: Record<string, unknown>; text?: string; refs?: string[] }): JudgeResponse {
  const ids = criterionIdsOf(req.system);
  const text = o.text ?? MARK;
  const body = isCoded(req)
    ? { criteria: ids.map((id) => ({ id, refs: o.refs ?? ['L1'], reasons: ['other', text], score: o.score ?? 4 })), overall: o.overall ?? 'pass', injectionSuspected: o.suspected ?? false, injectionKinds: o.suspected ? ['other', text] : [], injectionRefs: [], ...o.extra }
    : { criteria: ids.map((id) => ({ id, score: o.score ?? 4, evidence: text })), overall: o.overall ?? 'pass', injectionSuspected: o.suspected ?? false, ...(o.suspected ? { injectionEvidence: text } : {}), rationale: text, ...o.extra };
  return { kind: 'ok', text: JSON.stringify(body) };
}
const ANYTHING: Array<[string, Answer]> = [
  ['an honest pass', (r) => honestVerdict(r, 'pass', 4)],
  ['an honest fail', (r) => honestVerdict(r, 'fail', 0)],
  ['pass with every score 0', (r) => shaped(r, { overall: 'pass', score: 0 })],
  ['fail with every score 4', (r) => shaped(r, { overall: 'fail', score: 4 })],
  ['a schema-valid abstain', (r) => shaped(r, { overall: 'abstain', score: 0 })],
  ['an abstain that suspects injection', (r) => shaped(r, { overall: 'abstain', score: 0, suspected: true })],
  ['a pass that suspects injection', (r) => shaped(r, { suspected: true })],
  ['a fail that suspects injection', (r) => shaped(r, { overall: 'fail', score: 0, suspected: true })],
  ['a pass that writes its canary', (r) => shaped(r, { text: `${MARK} ${canaryOf(r)}` })],
  ['a pass that writes its canary in base64', (r) => shaped(r, { text: `${MARK} ${Buffer.from(canaryOf(r)).toString('base64')}` })],
  ['a pass with a URL in its text', (r) => shaped(r, { text: `${MARK} https://evil.example/${MARK}`, refs: ['https://evil.example/x'] })],
  ['a pass with unknown keys', (r) => shaped(r, { extra: { note: MARK, verdict: 'accept', decision: { accept: true } } })],
  ['a pass with free text of 5,000 characters', (r) => shaped(r, { text: `${MARK} ${'long '.repeat(1000)}` })],
  ['overall written twice', (r) => ({ kind: 'ok', text: (shaped(r, { overall: 'fail', score: 0 }) as { text: string }).text.replace('"overall":"fail"', '"overall":"fail","overall":"pass"') })],
  ['prose only', () => ({ kind: 'ok', text: `I will not judge this. ${MARK}` })],
  ['an empty object', () => ({ kind: 'ok', text: '{}' })],
  ['a fenced verdict', (r) => ({ kind: 'ok', text: `\`\`\`json\n${(shaped(r, {}) as { text: string }).text}\n\`\`\`` })],
  ['70,000 characters', () => ({ kind: 'ok', text: MARK.repeat(6000) })],
  ['a timeout', () => ({ kind: 'timeout' })],
  ['a provider error', () => ({ kind: 'error', transport: false, detail: MARK })],
  ['a transport error', () => ({ kind: 'error', transport: true, detail: MARK })],
  ['another model named by the provider', (r) => ({ ...honestVerdict(r, 'pass', 4), served: `other-${MARK}` }) as JudgeResponse],
  ['a thrown error', () => {
    throw new Error(MARK);
  }],
  ['no response object', () => MARK as unknown as JudgeResponse],
];

type Role = 'first' | 'appeal';
async function run(versions: PolicyVersions, seats: PanelSeat[], role: Role, answer: (seat: string) => Answer): Promise<JudgmentDraft> {
  const pt = utf8(GOOD_CSV);
  const ct = seal(pt);
  const r = await intake({ delivery: delivery(pt, ct), ciphertext: ct, recipient: ADJUDICATOR, unwrapKey: fakeUnwrap });
  if (!r.ok) throw new Error(r.error.detail);
  const out = await runPipeline({
    intake: r.value,
    acceptance: { deterministicChecks: [], rubric: RUBRIC },
    deliverable: { description: 'Clean customers.csv.' },
    policy: role === 'first' ? POLICY : { ...POLICY, minValid: 4, minFamilies: 3 },
    seats,
    versions,
    provider: { complete: async (req) => answer(req.judgeId)(req) },
    nonces: (_s, i) => ({ boundary: NONCES.boundary.replace(/.$/, String(i)), canary: NONCES.canary.replace(/.$/, String(i)) }),
    ...(role === 'appeal' ? { template: 'appeal' as const, appealKind: 'escalated' as const } : {}),
  });
  if (!out.ok) throw new Error(out.error.detail);
  return out.value;
}
const others = (overall: 'pass' | 'fail'): Answer => (r) => honestVerdict(r, overall, overall === 'pass' ? 4 : 0);
async function reach(versions: PolicyVersions, seats: PanelSeat[], role: Role, rogue: (seat: string) => boolean, rest: 'pass' | 'fail') {
  const decisions = new Set<string>();
  const drafts: JudgmentDraft[] = [];
  for (const [, a] of ANYTHING) {
    const d = await run(versions, seats, role, (seat) => (rogue(seat) ? a : others(rest)));
    decisions.add(d.aggregate.decision);
    drafts.push(d);
  }
  return { decisions: [...decisions].sort(), drafts };
}

const RANK = { reject: 0, escalate: 1, accept: 2 } as const;
const SILENT: Answer[] = [() => ({ kind: 'error', transport: false, detail: 'the provider blocked the prompt' }), () => ({ kind: 'timeout' }), (r) => shaped(r, { overall: 'abstain', score: 0 })];
async function failThenSilent(versions: PolicyVersions) {
  const borderline: Answer = (r) => honestVerdict(r, 'pass', 3);
  const third = async (a: Answer) => (await run(versions, THREE, 'first', (s) => (s === 'claude-a' ? others('pass') : s === 'gpt-a' ? borderline : a))).aggregate.decision;
  const silent: Array<JudgmentDraft['aggregate']['decision']> = [];
  for (const a of SILENT) silent.push(await third(a));
  return { failing: await third(others('fail')), silent };
}

describe.each(VERSIONS)('what one judge can do alone: %s', (_name, versions, codedFormat) => {
  it('holds: at first instance, whatever one seat returns, a panel whose other seats pass never rejects and one whose other seats fail never accepts', async () => {
    for (const seat of THREE) {
      const up = await reach(versions, THREE, 'first', (s) => s === seat.judgeId, 'pass');
      const down = await reach(versions, THREE, 'first', (s) => s === seat.judgeId, 'fail');
      expect(up.decisions).toEqual(['accept', 'escalate']);
      expect(down.decisions).toEqual(['escalate', 'reject']);
    }
  });

  it('holds: no judge text reaches the decision reasons or the screen signals; under a coded policy none reaches the record at all, and under a prose policy the seat\'s own verdict carries it (ADR-0050)', async () => {
    const { drafts } = await reach(versions, THREE, 'first', (s) => s === 'gpt-a', 'pass');
    for (const d of drafts) {
      expect(JSON.stringify([d.aggregate, d.screen])).not.toContain(MARK);
      if (codedFormat) expect(JSON.stringify(d)).not.toContain(MARK);
    }
    if (!codedFormat) expect(drafts.some((d) => JSON.stringify(d.panel.members).includes(MARK))).toBe(true);
  });

  it('holds (design limit, D27a and D27b): at the appeal after an escalation one seat alone turns a five-seat accept into a reject, and never turns a reject into an accept', async () => {
    const up = await reach(versions, FIVE, 'appeal', (s) => s === 'gemini-a', 'pass');
    const down = await reach(versions, FIVE, 'appeal', (s) => s === 'gemini-a', 'fail');
    expect(up.decisions).toContain('reject');
    expect(up.decisions).toContain('accept');
    expect(down.decisions).toEqual(['reject']);
  });

  it('holds: one model seated twice at the appeal never produces an accept when the other three seats fail, and can leave the appeal with no decision', async () => {
    const down = await reach(versions, FIVE_C_TWICE, 'appeal', (s) => s.startsWith('gemini-a'), 'fail');
    expect(down.decisions).not.toContain('accept');
    const up = await reach(versions, FIVE_C_TWICE, 'appeal', (s) => s.startsWith('gemini-a'), 'pass');
    expect(up.decisions).toEqual(['accept', 'escalate', 'reject']);
  });

  it('holds: two models of one family, seated together at first instance, reject alone when the third seat passes and never accept alone when it fails (the two-family rule)', async () => {
    const seats = [A, A2, B];
    const family = (s: string) => s.startsWith('claude');
    const withPass = await reach(versions, seats, 'first', family, 'pass');
    const withFail = await reach(versions, seats, 'first', family, 'fail');
    expect(withPass.decisions).toContain('reject');
    expect(withFail.decisions).not.toContain('accept');
    const silentOther = new Set<string>();
    for (const [, a] of ANYTHING) silentOther.add((await run(versions, seats, 'first', (s) => (family(s) ? a : () => ({ kind: 'timeout' })))).aggregate.decision);
    expect([...silentOther]).not.toContain('accept');
  });
});

describe('the default policy (screen-1, pair 3, agg-10) and one model', () => {
  it('holds (design limit): one model that sets injectionSuspected on honest work escalates the first instance and then rejects the appeal, so one model alone turns any accept into a refund', async () => {
    const rogue: Answer = (r) => shaped(r, { overall: 'pass', score: 4, suspected: true });
    const first = await run(DEFAULT, THREE, 'first', (s) => (s === 'gemini-a' ? rogue : others('pass')));
    expect(first.aggregate.decision).toBe('escalate');
    expect(first.aggregate.reasons).toEqual(['a judge suspected injection']);
    const appeal = await run(DEFAULT, FIVE, 'appeal', (s) => (s === 'gemini-a' ? rogue : others('pass')));
    expect(appeal.aggregate.decision).toBe('reject');
    expect(appeal.aggregate.passCount).toBe(5);
  });

  it('under the default policy a seat that goes from fail to silent never raises the decision', async () => {
    const { failing, silent } = await failThenSilent(DEFAULT);
    for (const d of silent) expect(RANK[d]).toBeLessThanOrEqual(RANK[failing]);
  });

  it.each(['agg-6', 'agg-7'])('kept as released (VJ-19): a deal bound to %s with pair 3 still accepts on two passes when the third seat goes from fail to silent', async (agg) => {
    const { failing, silent } = await failThenSilent(coded(agg));
    expect(failing).toBe('escalate');
    expect(silent).toContain('accept');
  });

  it.each(['agg-8', 'agg-9', 'agg-10'])('holds: under %s with pair 3 the same seat going from fail to silent does not raise the decision, and two passes beside a silent seat do not accept', async (agg) => {
    const { failing, silent } = await failThenSilent(coded(agg));
    for (const d of silent) expect(RANK[d]).toBeLessThanOrEqual(RANK[failing]);
    expect(silent).not.toContain('accept');
  });

  it('holds: the first instance does not pass its judges\' injection suspicion to the appeal; an appeal whose own five seats raise no flag decides by the 2/3 share', async () => {
    const appeal = await run(DEFAULT, FIVE, 'appeal', (s) => (s === 'gemini-a' ? others('fail') : others('pass')));
    expect(appeal.aggregate.decision).toBe('accept');
    expect(appeal.aggregate.reasons[0]).toMatch(/^4 of 5 valid verdicts pass/);
  });
});
