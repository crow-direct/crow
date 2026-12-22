import type { Hex32, MimeType } from '@holdback/core';
import { describe, expect, it } from 'vitest';
import { ADJUDICATOR, delivery, fakeUnwrap, NONCES, POLICY, RUBRIC, seal, utf8 } from './_helpers.js';
import { intake } from './intake.js';
import { KEPT, type PolicyVersions } from './kept.js';
import { sampleSeedFor } from './panel.js';
import { runPipeline, type JudgeRequest, type PanelSeat } from './pipeline.js';
import { buildPrompt, DEFAULT_MAX_DATA_CHARS, TEMPLATE_PAIR, TEMPLATE_PAIR_2, TEMPLATE_PAIR_3 } from './prompt.js';
import { fakeProvider } from './providers/fake.js';
import { UntrustedData } from './untrusted.js';

const A: PanelSeat = { judgeId: 'claude-a', provider: 'anthropic', family: 'claude', model: 'claude-opus-5-5-20260601' };
const B: PanelSeat = { judgeId: 'gpt-a', provider: 'openai-compatible', family: 'gpt', model: 'gpt-7-2026-05-01' };
const C: PanelSeat = { judgeId: 'gemini-a', provider: 'google', family: 'gemini', model: 'gemini-4-pro-001' };
const FIVE = [A, B, C, { ...A, judgeId: 'claude-a:2' }, { ...B, judgeId: 'gpt-a:2' }];
const pairFor = (agg: string) => (['agg-3', 'agg-4'].includes(agg) ? TEMPLATE_PAIR : agg === 'agg-5' ? TEMPLATE_PAIR_2 : TEMPLATE_PAIR_3);
const VERSIONS: Array<[string, PolicyVersions]> = [...KEPT.aggregations.keys()].flatMap((agg) =>
  [...KEPT.screens.keys()].map((screenVersion): [string, PolicyVersions] => [`${agg} with ${screenVersion}`, { screenVersion, promptTemplateHash: pairFor(agg).firstHash, appealPromptTemplateHash: pairFor(agg).appealHash, aggregationVersion: agg }]),
);
const SEED: Hex32 = `0x${'7a'.repeat(32)}`;
const CID: Hex32 = `0x${'11'.repeat(32)}`;

async function run(text: string, mime: MimeType, versions: PolicyVersions, role: 'first' | 'appeal', seeded: boolean) {
  const pt = utf8(text);
  const ct = seal(pt);
  const r = await intake({ delivery: delivery(pt, ct, { plaintextMime: mime }), ciphertext: ct, recipient: ADJUDICATOR, unwrapKey: fakeUnwrap });
  if (!r.ok) throw new Error(r.error.detail);
  const calls: JudgeRequest[] = [];
  const inner = fakeProvider();
  const out = await runPipeline({
    intake: r.value,
    acceptance: { deterministicChecks: [], rubric: RUBRIC },
    deliverable: { description: 'A long report.' },
    policy: role === 'first' ? POLICY : { ...POLICY, minValid: 4, minFamilies: 3 },
    seats: role === 'first' ? [A, B, C] : FIVE,
    versions,
    provider: { complete: async (req) => (calls.push(req), inner.complete(req)) },
    nonces: (_s, i) => ({ boundary: NONCES.boundary.replace(/.$/, String(i)), canary: NONCES.canary.replace(/.$/, String(i)) }),
    ...(seeded ? { sampleSeed: (s: PanelSeat) => sampleSeedFor(SEED, CID, s.judgeId) } : {}),
    ...(role === 'appeal' ? { template: 'appeal' as const, appealKind: 'escalated' as const } : {}),
  });
  if (!out.ok) throw new Error(out.error.detail);
  return { draft: out.value, calls };
}

const REPORT = Array.from({ length: 4000 }, (_, k) => `Section ${k}: the finding stands and the evidence is in table ${k}.`).join('\n');
const CSV_LONG_ROW = ['id,note', ...Array.from({ length: 3000 }, (_, k) => `${k},${'x'.repeat(40)}`), `3000,${'y'.repeat(1200)}`].join('\n');

describe('a delivery longer than the judges read', () => {
  it('holds: both fixtures run past the default limit', () => {
    expect(REPORT.length).toBeGreaterThan(DEFAULT_MAX_DATA_CHARS);
    expect(CSV_LONG_ROW.length).toBeGreaterThan(DEFAULT_MAX_DATA_CHARS);
  });

  it.each(VERSIONS)('holds: %s: a text read at even intervals never accepts, even when every seat passes (escalate, then reject at the appeal)', async (_n, versions) => {
    const first = await run(REPORT, 'text/plain', versions, 'first', true);
    expect(first.draft.aggregate.decision).toBe('escalate');
    expect(first.draft.aggregate.reasons).toContain('the judges saw a sample of the deliverable, not all of it');
    const appeal = await run(REPORT, 'text/plain', versions, 'appeal', true);
    expect(appeal.draft.aggregate.decision).toBe('reject');
  });

  it.each(VERSIONS.filter(([n]) => n.endsWith('screen-1')))('holds: %s: a CSV with one record over the sampler\'s row limit falls back to the even-interval read and never accepts', async (_n, versions) => {
    const first = await run(CSV_LONG_ROW, 'text/csv', versions, 'first', true);
    expect(first.draft.aggregate.decision).toBe('escalate');
    const appeal = await run(CSV_LONG_ROW, 'text/csv', versions, 'appeal', true);
    expect(appeal.draft.aggregate.decision).toBe('reject');
  });

  it('holds: the even-interval read shows the same lines whatever the seed, so a seller knows them in advance (the reason it never accepts)', () => {
    const shown = (seed: Hex32) => {
      const p = buildPrompt({ spec: { description: 'x' }, criteria: RUBRIC.criteria, data: UntrustedData.wrap(REPORT), nonces: NONCES, mime: 'text/plain', sample: { seed, mime: 'text/plain' } });
      if (!p.ok) throw new Error(p.error);
      expect(p.value.sampling).toBe('stride');
      return p.value.user;
    };
    expect(shown(SEED)).toBe(shown(`0x${'7b'.repeat(32)}`));
  });

  it('holds: a seeded CSV sample always shows the header and the first and last 20 rows, and the rest differs by seat and by seed', () => {
    const rows = Array.from({ length: 6000 }, (_, k) => `${k},row-${k}-${'z'.repeat(20)}`);
    const csv = ['id,note', ...rows].join('\n');
    const shown = (seed: Hex32) => {
      const p = buildPrompt({ spec: { description: 'x' }, criteria: RUBRIC.criteria, data: UntrustedData.wrap(csv), nonces: NONCES, mime: 'text/csv', sample: { seed, mime: 'text/csv' } });
      if (!p.ok) throw new Error(p.error);
      expect(p.value.sampling).toBe('seeded');
      return new Set(p.value.user.split('\n').slice(3, -1).map((l) => l.slice(p.value.datamark.length)));
    };
    const a = shown(sampleSeedFor(SEED, CID, 'claude-a'));
    const b = shown(sampleSeedFor(SEED, CID, 'gpt-a'));
    for (const s of [a, b]) {
      expect(s.has('id,note')).toBe(true);
      for (let k = 0; k < 20; k++) expect(s.has(rows[k]!) && s.has(rows[rows.length - 1 - k]!)).toBe(true);
    }
    const middle = (s: Set<string>) => rows.slice(20, -20).filter((r) => s.has(r));
    const onlyA = middle(a).filter((r) => !b.has(r)).length;
    expect(middle(a).length).toBeGreaterThan(1000);
    expect(middle(a).length).toBeLessThan(5000);
    expect(onlyA).toBeGreaterThan(200);
  });
});
