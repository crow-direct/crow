import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { JudgmentCheck } from '../terms.js';
import { UntrustedData } from '../untrusted.js';
import { parseCsv } from './csv.js';
import { CHECK_BUDGET, runChecks } from './index.js';
import { StepBudget } from './safe-regex.js';

const wideHeaderShortRows = (columns: number, rows: number): string => `${','.repeat(columns - 1)}\n${'\n'.repeat(rows)}`;

function pushesDuring<T>(work: () => T): { result: T; pushed: number } {
  const original = Array.prototype.push;
  let pushed = 0;
  Array.prototype.push = function counted(this: unknown[], ...items: unknown[]): number {
    pushed += items.length;
    return original.apply(this, items);
  };
  try {
    return { result: work(), pushed };
  } finally {
    Array.prototype.push = original;
  }
}

const ROWS: JudgmentCheck = { id: 'rows', required: true, type: 'row_count_range', min: 0, max: 10 };

describe('audit-b csv: a wide header with short rows', () => {
  it('holds: the delivery is refused as ragged', () => {
    const out = runChecks([ROWS], { data: UntrustedData.wrap(wideHeaderShortRows(50, 50)), mime: 'text/csv' });
    expect(out.outcomes[0]).toEqual({ checkId: 'rows', required: true, passed: false, detail: 'CSV: row 1 has 1 fields; the header has 50' });
    expect(out.inconclusive).toEqual([]);
  });

  it('holds: a well-formed CSV stores at most one cell per character (property)', () => {
    const cell = fc.constantFrom('', 'a', '12', '"q,""x"', 'é');
    const table = fc.integer({ min: 1, max: 6 }).chain((width) => fc.array(fc.array(cell, { minLength: width, maxLength: width }), { minLength: 1, maxLength: 20 }));
    fc.assert(
      fc.property(table, (rows) => {
        const text = rows.map((r) => r.join(',')).join('\n');
        const { result, pushed } = pushesDuring(() => parseCsv(text, new StepBudget(CHECK_BUDGET)));
        expect(result.ok).toBe(true);
        expect(pushed).toBeLessThanOrEqual(2 * text.length + 2);
      }),
      { seed: 5, numRuns: 300 },
    );
  });
});
