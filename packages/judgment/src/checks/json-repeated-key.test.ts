import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { stageOne } from '../pipeline.js';
import type { JudgmentCheck } from '../terms.js';
import { UntrustedData } from '../untrusted.js';
import { runChecks } from './index.js';
import { parseDelivery, REPEATED_KEY } from './signature-valid.js';

const json = (text: string) => ({ data: UntrustedData.wrap(text), mime: 'application/json' as const });
const SCHEMA: JudgmentCheck = { id: 'shape', type: 'json_schema', required: true, schema: { type: 'object', properties: { ok: { const: true } }, required: ['ok'] } };
const UNIQUE: JudgmentCheck = { id: 'uniq', type: 'unique_key', required: true, columns: ['id'] };
const ROWS: JudgmentCheck = { id: 'rows', type: 'row_count_range', required: true, min: 1, max: 10 };
const EMPTY_RUBRIC = { criteria: [], passThreshold: 0 };

describe('a JSON delivery that repeats a key has more than one reading', () => {
  it('fails json_schema, though its last reading alone would pass', () => {
    const out = runChecks([SCHEMA], json('{"ok":false,"ok":true}'));
    expect(out.outcomes).toEqual([{ checkId: 'shape', required: true, passed: false, detail: REPEATED_KEY }]);
    expect(runChecks([SCHEMA], json('{"ok":true}')).outcomes[0]!.passed).toBe(true);
  });

  it('fails the table checks, though its last reading alone would pass', () => {
    const out = runChecks([UNIQUE, ROWS], json('[{"id":1,"id":2},{"id":1}]'));
    expect(out.outcomes.map((o) => [o.passed, o.detail])).toEqual([
      [false, REPEATED_KEY],
      [false, REPEATED_KEY],
    ]);
    expect(runChecks([UNIQUE, ROWS], json('[{"id":2},{"id":1}]')).outcomes.every((o) => o.passed)).toBe(true);
  });

  it('is not accepted at stage one with an empty rubric', () => {
    const acceptance = { deterministicChecks: [SCHEMA], rubric: EMPTY_RUBRIC };
    expect(stageOne({ raw: UntrustedData.wrap('{"ok":false,"ok":true}'), mime: 'application/json' }, acceptance).next).toBe('reject');
    expect(stageOne({ raw: UntrustedData.wrap('{"ok":true}'), mime: 'application/json' }, acceptance).next).toBe('accept');
  });

  it.each([
    ['at the top', '{"a":1,"a":2}', true],
    ['nested in an object', '{"a":{"b":1,"b":1}}', true],
    ['nested in an array', '[1,{"k":[],"k":[]}]', true],
    ['written with an escape', '{"a":1,"\\u0061":2}', true],
    ['the same key in two objects', '[{"a":1},{"a":2}]', false],
    ['the same text as a key and as a value', '{"a":"a","b":"a"}', false],
    ['a key that only looks repeated inside a string', '{"a":"{\\"a\\":1,\\"a\\":2}"}', false],
  ])('reads %s', (_name, text, repeated) => {
    expect(parseDelivery(text)).toEqual(repeated ? { ok: false, repeated: true } : { ok: true, value: JSON.parse(text) });
  });

  it('reads every document that repeats no key exactly as JSON.parse does (property)', () => {
    fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        const text = JSON.stringify(value);
        expect(parseDelivery(text)).toEqual({ ok: true, value: JSON.parse(text) });
      }),
      { seed: 11, numRuns: 500 },
    );
  });

  it('still says a text that is not JSON is not JSON', () => {
    expect(parseDelivery('{"a":1,')).toEqual({ ok: false });
    expect(runChecks([SCHEMA], json('{"ok":')).outcomes[0]!.detail).toBe('deliverable is not valid JSON');
  });
});
