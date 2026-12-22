import { describe, expect, it } from 'vitest';
import { JUDGED_MAX_PLAINTEXT_BYTES } from '../intake.js';
import type { JudgmentCheck } from '../terms.js';
import { UntrustedData } from '../untrusted.js';
import { CHECK_BUDGET, runChecks } from './index.js';
import { compileJsonSchema, MAX_SCHEMA_NODES } from './json-schema.js';
import { StepBudget } from './safe-regex.js';

const FULL = process.env['AUDIT_FULL'] === '1';
const SHARE = 25;
const LIMIT_MS = 5000;

const fill = (head: string, unit: string, tail: string): string => `${head}${unit.repeat(Math.floor((JUDGED_MAX_PLAINTEXT_BYTES - head.length - tail.length) / unit.length))}${tail}`;

interface Shape {
  name: string;
  check: Record<string, unknown>;
  text: string;
  mime: 'text/csv' | 'application/json';
}

const manyConsts = { allOf: Array.from({ length: 900 }, () => ({ not: { const: 1 } })) };
const SHAPES: Shape[] = [
  { name: 'json_schema, 900 const keywords, a delivery of empty objects', check: { type: 'json_schema', schema: manyConsts }, text: fill('[', '{},', '0]'), mime: 'application/json' },
  { name: 'json_schema, 900 const keywords, a delivery of empty arrays', check: { type: 'json_schema', schema: manyConsts }, text: fill('[', '[],', '0]'), mime: 'application/json' },
];
const REGEX: Shape = { name: 'regex_match_rate_min, 2,400 optional dots, cells of 10,000 characters', check: { type: 'regex_match_rate_min', column: 'a', pattern: '.{0,1000}.{0,1000}.{0,400}x', minBps: 0 }, text: fill('a\n', `${'a'.repeat(10_000)}\n`, ''), mime: 'text/csv' };
const REGEX_LIMIT_MS = 20_000;

const cpuMs = (): number => {
  const used = process.cpuUsage();
  return (used.user + used.system) / 1000;
};

function timed(shape: Shape, units: number): { ms: number; spent: number; inconclusive: boolean } {
  const budget = new StepBudget(units);
  const started = cpuMs();
  const out = runChecks([{ id: 'c', required: true, ...shape.check } as JudgmentCheck], { data: UntrustedData.wrap(shape.text), mime: shape.mime }, budget);
  return { ms: cpuMs() - started, spent: units - budget.remaining, inconclusive: out.inconclusive.length === 1 };
}

function wholeBudgetMs(shape: Shape): number {
  const whole = timed(shape, CHECK_BUDGET);
  console.log(`${shape.name}: ${Math.round(whole.ms)} ms of processor time for ${whole.spent} units`);
  expect(whole.inconclusive).toBe(true);
  return Math.round(whole.ms);
}

describe('audit-b budget: the processor time one delivery can take before its checks answer', () => {
  it('holds: each shape is within the limits (1 MiB delivery, schema nodes, pattern states)', () => {
    expect(compileJsonSchema(manyConsts).ok).toBe(true);
    expect(1 + 2 * 900).toBeLessThanOrEqual(MAX_SCHEMA_NODES);
    for (const s of [...SHAPES, REGEX]) expect(new TextEncoder().encode(s.text).length).toBeLessThanOrEqual(JUDGED_MAX_PLAINTEXT_BYTES);
  });

  it('holds: each shape runs out of budget at the full budget instead of answering (shown on 1/25 of it)', () => {
    for (const s of [...SHAPES, REGEX]) expect(timed(s, CHECK_BUDGET / SHARE).inconclusive, s.name).toBe(true);
  });

  for (const s of SHAPES) {
    it.skipIf(!FULL)(`open VJ-15: spending the whole check budget takes more than ${LIMIT_MS} ms of processor time today: ${s.name}`, () => {
      expect(wholeBudgetMs(s)).toBeGreaterThan(LIMIT_MS);
    }, 300_000);
  }

  it.skipIf(!FULL)(`holds: the pattern engine spends the whole budget in under ${REGEX_LIMIT_MS} ms of processor time: ${REGEX.name}`, () => {
    expect(wholeBudgetMs(REGEX)).toBeLessThan(REGEX_LIMIT_MS);
  }, 300_000);
});
