import { describe, expect, it } from 'vitest';
import { preDecision } from '../aggregate.js';
import type { JudgmentCheck } from '../terms.js';
import { UntrustedData } from '../untrusted.js';
import { runChecks, validateCheck, type CheckOutcome } from './index.js';

const CSV = 'a,b\n1,2\n3,4\n';
const run = (checks: Array<Record<string, unknown>>, text = CSV, mime: 'text/csv' | 'application/json' = 'text/csv') => runChecks(checks as unknown as JudgmentCheck[], { data: UntrustedData.wrap(text), mime });
const one = (check: Record<string, unknown>, text = CSV): CheckOutcome => run([{ id: 'c', required: true, ...check }], text).outcomes[0]!;
const EMPTY = { criteria: [], passThreshold: 0 };

describe('audit-b hostile terms: check definitions the commitment schema would refuse', () => {
  it('holds: a type the registry does not name fails, also a name Object.prototype carries', () => {
    for (const type of ['Row_count_range', 'row_count_range ', '', 'constructor', '__proto__', 'toString', 'hasOwnProperty', 'eval']) {
      expect(one({ type, min: 0, max: 9 })).toMatchObject({ passed: false, detail: expect.stringMatching(/^check invalid: unknown check type/) as unknown });
      expect(validateCheck({ id: 'c', required: true, type } as unknown as JudgmentCheck)).toMatch(/^unknown check type/);
    }
    for (const type of [5, null, undefined, {}, ['row_count_range']]) expect(one({ type, min: 0, max: 9 }).passed, String(type)).toBe(false);
  });

  it('holds: rates and limits that are negative, huge, fractional or not numbers are refused where the check validates them', () => {
    for (const bad of [-1, 10_001, 1.5, Number.NaN, Infinity, '5000', null, undefined, [0], {}]) {
      expect(one({ type: 'null_rate_max', column: 'a', maxBps: bad }).passed, `maxBps ${String(bad)}`).toBe(false);
      expect(one({ type: 'regex_match_rate_min', column: 'a', pattern: '.*', minBps: bad }).passed, `minBps ${String(bad)}`).toBe(false);
    }
    for (const bad of [-1, 1.5, Number.NaN, Infinity, 2 ** 53, '5', null, [0], {}]) {
      expect(one({ type: 'hidden_characters_max', max: { total: bad } }).passed, `max ${String(bad)}`).toBe(false);
      expect(one({ type: 'monotonic_column', series: { column: 'a' }, minStep: bad }).passed, `minStep ${String(bad)}`).toBe(false);
      expect(one({ type: 'monotonic_column', series: { column: 'a' }, maxStep: bad }).passed, `maxStep ${String(bad)}`).toBe(false);
      expect(one({ type: 'passes_through', series: [{ column: 'a' }], waypoints: [[1]], tolerance: bad }).passed, `tolerance ${String(bad)}`).toBe(false);
      if (bad !== -1) expect(one({ type: 'passes_through', series: [{ column: 'a' }], waypoints: [[bad]], tolerance: 9 }).passed, `waypoint ${String(bad)}`).toBe(false);
    }
    expect(one({ type: 'passes_through', series: [{ column: 'a' }], waypoints: [[1]], tolerance: 0 }).passed).toBe(true);
    expect(one({ type: 'monotonic_column', series: { column: 'a' }, minStep: 2, maxStep: 2 }).passed).toBe(true);
  });

  it('holds: a column the header does not carry is not found, for the empty name and for names Object.prototype carries', () => {
    for (const column of ['', '__proto__', 'constructor', 'toString', 'length', '0']) {
      for (const check of [{ type: 'null_rate_max', column, maxBps: 10_000 }, { type: 'iso8601_date_column', column }, { type: 'unique_key', columns: [column] }, { type: 'regex_match_rate_min', column, pattern: '.*', minBps: 0 }]) {
        expect(one(check)).toMatchObject({ passed: false, detail: `column ${column} not found` });
      }
      expect(one({ type: 'monotonic_column', series: { column } })).toMatchObject({ passed: false, detail: 'series: column not found' });
    }
    expect(one({ type: 'unique_key', columns: [''] }, ',b\n1,2\n3,4\n').passed).toBe(true);
  });

  it('holds: an optional check that fails never rejects and never lets an empty rubric accept', () => {
    const out = run([{ id: 'must', required: true, type: 'row_count_range', min: 2, max: 2 }, { id: 'may', required: false, type: 'row_count_range', min: 9, max: 9 }]);
    expect(out.outcomes.map((o) => o.passed)).toEqual([true, false]);
    expect(preDecision(out.outcomes, EMPTY, out.inconclusive)).toBe('panel');
    const both = run([{ id: 'must', required: true, type: 'row_count_range', min: 9, max: 9 }, { id: 'may', required: false, type: 'row_count_range', min: 2, max: 2 }]);
    expect(preDecision(both.outcomes, EMPTY, both.inconclusive)).toBe('reject');
  });

  it('holds: checks that share one id are each decided, and a failing one still rejects', () => {
    const out = run([
      { id: 'same', required: true, type: 'row_count_range', min: 2, max: 2 },
      { id: 'same', required: true, type: 'row_count_range', min: 9, max: 9 },
      { id: 'same', required: true, type: 'regex_match_rate_min', column: 'a', pattern: '(a*)*b', minBps: 0 },
    ]);
    expect(out.outcomes.map((o) => [o.checkId, o.passed])).toEqual([['same', true], ['same-2', false], ['same-3', true]]);
    expect(preDecision(out.outcomes, EMPTY, out.inconclusive)).toBe('reject');
  });

  it.fails('open VJ-18: runChecks answers with a failed check, not a throw, when a reference check carries no reference', () => {
    const attempt = () => run([{ id: 'c', required: true, type: 'reference_row_match_min', keyColumn: 'a', minBps: 0 }]);
    expect(attempt).not.toThrow();
    expect(attempt().outcomes[0]!.passed).toBe(false);
  });

  it.fails('open VJ-18: row_count_range refuses bounds that are not whole numbers of 0 or more', () => {
    for (const [min, max] of [['0', '9'], [null, 5], [[0], [9]], [0.5, 2.5], [-5, 1e308], [0, Infinity]] as const) {
      expect(one({ type: 'row_count_range', min, max }).passed, `${String(min)}..${String(max)}`).toBe(false);
    }
  });

  it.fails('open VJ-18: csv_columns_exact and regex_match_rate_min refuse parameters of the wrong type', () => {
    expect(one({ type: 'csv_columns_exact', columns: 'ab' }).passed).toBe(false);
    expect(one({ type: 'regex_match_rate_min', column: 'a', pattern: ['.*'], minBps: 10_000 }).passed).toBe(false);
  });

  it.fails('open VJ-18: validateCheck names what is wrong with a check that has no type or a pattern that is not text, instead of throwing', () => {
    expect(() => validateCheck({ id: 'c', required: true } as unknown as JudgmentCheck)).not.toThrow();
    expect(() => validateCheck({ id: 'c', required: true, type: 'regex_match_rate_min', column: 'a', pattern: 5, minBps: 0 } as unknown as JudgmentCheck)).not.toThrow();
  });
});
