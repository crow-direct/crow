import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { sha256, utf8 } from '../_helpers.js';
import { fileListIn, type FilesCheck } from '../files.js';
import { decodePlaintext } from '../intake.js';
import { hasRepeatedKey } from '../json-keys.js';
import { stageOne } from '../pipeline.js';
import { workView } from '../refs.js';
import type { JudgmentCheck } from '../terms.js';
import { UntrustedData } from '../untrusted.js';
import { runChecks, type CheckOutcome } from './index.js';

type Mime = 'text/csv' | 'application/json';
const one = (check: Record<string, unknown>, text: string, mime: Mime = 'application/json', references?: Map<string, Uint8Array>): CheckOutcome =>
  runChecks([{ id: 'c', required: true, ...check } as JudgmentCheck], { data: UntrustedData.wrap(text), mime, ...(references ? { references } : {}) }).outcomes[0]!;
const referenceCheck = (reference: string, keyColumn: string): [Record<string, unknown>, Map<string, Uint8Array>] => {
  const hash = sha256(utf8(reference));
  return [{ type: 'reference_row_match_min', reference: { uri: `file:///${hash}`, sha256: hash }, keyColumn, minBps: 10_000 }, new Map([[hash, utf8(reference)]])];
};

describe('audit-b json: a delivery that repeats a key has two readings', () => {
  const TWO_READINGS = '{"ok":false,"ok":true}';

  it('holds: the files check and the judges\' view already refuse a repeated key', () => {
    expect(hasRepeatedKey(TWO_READINGS)).toBe(true);
    const files: FilesCheck = { id: 'f', required: true, type: 'files_present', list: '/files', stores: ['https://store.example/'], maxBytes: 1, maxFiles: 1 };
    expect(fileListIn(files, '{"files":1,"files":2}')).toEqual({ ok: false, error: 'the delivery repeats a key, so it has more than one reading' });
    expect(workView({ data: UntrustedData.wrap(TWO_READINGS), mime: 'application/json' })).toEqual({ kind: 'none' });
  });
});

describe('audit-b json: numbers a double cannot hold', () => {
  it('holds: the same number spelled two ways is one number (1, 1.0, 1e0)', () => {
    expect(one({ type: 'json_schema', schema: { const: 1 } }, '1.0').passed).toBe(true);
    expect(one({ type: 'json_schema', schema: { uniqueItems: true } }, '[1,1.0,1e0]').passed).toBe(false);
  });

  it.fails('open VJ-14: const does not accept a different integer (9007199254740992 for 9007199254740993)', () => {
    const schema = JSON.parse('{"const":9007199254740993}') as unknown;
    expect(one({ type: 'json_schema', schema }, '9007199254740992').passed).toBe(false);
  });

  it.fails('open VJ-14: enum does not accept a different 19-digit id', () => {
    const schema = JSON.parse('{"properties":{"id":{"enum":[1234567890123456789]}}}') as unknown;
    expect(one({ type: 'json_schema', schema }, '{"id":1234567890123456700}').passed).toBe(false);
  });

  it.fails('open VJ-14: maximum does not accept a number one above it', () => {
    const schema = JSON.parse('{"maximum":9007199254740992}') as unknown;
    expect(one({ type: 'json_schema', schema }, '9007199254740993').passed).toBe(false);
  });

  it.fails('open VJ-14: unique_key does not call two different 19-digit ids a duplicate', () => {
    const out = one({ type: 'unique_key', columns: ['id'] }, '[{"id":1234567890123456789},{"id":1234567890123456790}]');
    expect(out.detail ?? '').not.toMatch(/duplicate/);
  });

  it.fails('open VJ-14: uniqueItems does not call 0.1 and 0.10000000000000001 the same item', () => {
    const out = one({ type: 'json_schema', schema: { uniqueItems: true } }, '[0.1,0.10000000000000001]');
    expect(out.detail ?? '').not.toMatch(/not unique/);
  });

  it.fails('open VJ-14: reference_row_match_min does not match a row whose 19-digit key differs from the reference', () => {
    const [check, references] = referenceCheck('[{"id":1234567890123456789,"v":"x"}]', 'id');
    expect(one(check, '[{"id":1234567890123456700,"v":"x"}]', 'application/json', references).passed).toBe(false);
  });

  it('holds: the same ids in a CSV are read as text, digit for digit', () => {
    const [check, references] = referenceCheck('id,v\n1234567890123456789,x\n', 'id');
    expect(one(check, 'id,v\n1234567890123456700,x\n', 'text/csv', references).passed).toBe(false);
    expect(one({ type: 'unique_key', columns: ['id'] }, 'id\n1234567890123456789\n1234567890123456790\n', 'text/csv').passed).toBe(true);
  });

  it('holds: a pointer series refuses an integer beyond the safe range instead of rounding it', () => {
    expect(one({ type: 'monotonic_column', series: { pointer: '' } }, '[1,9007199254740993]')).toMatchObject({ passed: false, detail: 'series: row 2 is not an integer' });
  });
});

describe('audit-b csv: a column name that appears twice', () => {
  const TWICE = 'id,email,email\n1,ada@example.com,NOT-AN-EMAIL\n2,bob@example.com,NOT-AN-EMAIL\n';

  it('holds: the series checks refuse a column name that appears twice', () => {
    expect(one({ type: 'monotonic_column', series: { column: 'id' } }, 'id,id\n1,9\n2,8\n', 'text/csv')).toMatchObject({ passed: false, detail: 'series: the column name appears twice' });
    expect(one({ type: 'passes_through', series: [{ column: 'id' }], waypoints: [[1]], tolerance: 0 }, 'id,id\n1,9\n', 'text/csv')).toMatchObject({ passed: false, detail: 'series 1: the column name appears twice' });
  });

  it.fails('open VJ-14: regex_match_rate_min does not pass on the first of two columns with one name', () => {
    expect(one({ type: 'regex_match_rate_min', column: 'email', pattern: '[a-z]+@[a-z]+\\.com', minBps: 10_000 }, TWICE, 'text/csv').passed).toBe(false);
  });

  it.fails('open VJ-14: unique_key does not pass on the first of two columns with one name', () => {
    expect(one({ type: 'unique_key', columns: ['id'] }, 'id,id\n1,7\n2,7\n', 'text/csv').passed).toBe(false);
  });

  it.fails('open VJ-14: null_rate_max and iso8601_date_column do not pass on the first of two columns with one name', () => {
    expect(one({ type: 'null_rate_max', column: 'd', maxBps: 0 }, 'd,d\n2024-01-02,\n', 'text/csv').passed).toBe(false);
    expect(one({ type: 'iso8601_date_column', column: 'd' }, 'd,d\n2024-01-02,tomorrow\n', 'text/csv').passed).toBe(false);
  });

  it.fails('open VJ-14: reference_row_match_min does not pass on the first of two key columns with one name', () => {
    const [check, references] = referenceCheck('k,v\n1,x\n', 'k');
    expect(one(check, 'k,v,k,v\n1,x,2,y\n', 'text/csv', references).passed).toBe(false);
  });

  it('holds: csv_columns_exact, when the terms carry it, refuses the extra column', () => {
    expect(one({ type: 'csv_columns_exact', columns: ['id', 'email'] }, TWICE, 'text/csv').passed).toBe(false);
  });
});

describe('audit-b csv and json: shapes that could change a reading', () => {
  const judged = (bytes: Uint8Array, mime: Mime, checks: Array<Record<string, unknown>>) => {
    const decoded = decodePlaintext(bytes, mime);
    if (!decoded.ok) return decoded.error.code;
    return stageOne(decoded.value, { deterministicChecks: checks.map((c, i) => ({ id: `c${i}`, required: true, ...c })) as JudgmentCheck[], rubric: { criteria: [], passThreshold: 0 } }).next;
  };
  const COLUMNS = { type: 'csv_columns_exact', columns: ['a', 'b'] };

  it('holds: a UTF-8 byte-order mark before the header does not change the header', () => {
    expect(judged(new Uint8Array([0xef, 0xbb, 0xbf, ...utf8('a,b\n1,2\n')]), 'text/csv', [COLUMNS])).toBe('accept');
  });

  it('holds: CRLF, LF and lone CR line ends give the same rows', () => {
    for (const eol of ['\n', '\r\n', '\r']) expect(judged(utf8(['a,b', '1,2', '3,4'].join(eol) + eol), 'text/csv', [COLUMNS, { type: 'row_count_range', min: 2, max: 2 }])).toBe('accept');
  });

  it('holds: invalid UTF-8 is refused before any check reads it (property)', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 64 }), (bytes) => {
        let valid = true;
        try {
          new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch {
          valid = false;
        }
        const out = judged(bytes, 'text/csv', [{ type: 'row_count_range', min: 0, max: 1_000_000 }]);
        if (!valid) expect(out).toBe('not_utf8');
        else expect(out).not.toBe('not_utf8');
      }),
      { seed: 9, numRuns: 2000 },
    );
  });

  it('holds: a NUL byte stays in its cell and is matched as a character', () => {
    expect(one({ type: 'regex_match_rate_min', column: 'a', pattern: 'x.y', minBps: 10_000 }, 'a\nx\u0000y\n', 'text/csv')).toMatchObject({ passed: true, detail: 'match 1/1' });
    expect(one({ type: 'unique_key', columns: ['a'] }, 'a\nx\u0000\nx\n', 'text/csv').passed).toBe(true);
  });

  it('holds: __proto__ and constructor in a delivery are plain keys and leave Object.prototype alone', () => {
    const doc = '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"a":[{"__proto__":1,"toString":2}]}';
    expect(one({ type: 'json_schema', schema: JSON.parse('{"required":["__proto__","constructor"],"properties":{"__proto__":{"required":["polluted"]}},"additionalProperties":{"type":["object","array"]}}') as unknown }, doc).passed).toBe(true);
    expect(one({ type: 'json_schema', schema: { required: ['toString'] } }, '{}').passed).toBe(false);
    expect(one({ type: 'json_schema', schema: { additionalProperties: false } }, '{"__proto__":1}').passed).toBe(false);
    expect(one({ type: 'unique_key', columns: ['__proto__'] }, '[{"__proto__":1},{"__proto__":1}]')).toMatchObject({ passed: false, detail: 'duplicate key at row 2' });
    expect(one({ type: 'unique_key', columns: ['constructor'] }, '[{"a":1}]')).toMatchObject({ passed: false, detail: 'column constructor not found' });
    expect(one({ type: 'null_rate_max', column: '__proto__', maxBps: 0 }, 'a\n1\n', 'text/csv')).toMatchObject({ passed: false, detail: 'column __proto__ not found' });
    expect(one({ type: 'equal_lengths', series: [{ pointer: '/constructor' }, { pointer: '/a' }] }, doc)).toMatchObject({ passed: false, detail: 'series 1: not an array' });
    expect(one({ type: 'equal_lengths', series: [{ pointer: '/toString' }, { pointer: '/a' }] }, doc)).toMatchObject({ passed: false, detail: 'series 1: nothing at the pointer' });
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('holds: a lone surrogate written as a JSON escape fails const, enum and uniqueItems closed', () => {
    for (const schema of [{ const: 'x' }, { enum: ['x'] }, { not: { const: 'x' } }]) expect(one({ type: 'json_schema', schema }, '"\\ud800"')).toMatchObject({ passed: false, detail: 'check could not be evaluated on this input' });
    expect(one({ type: 'json_schema', schema: { uniqueItems: true } }, '["\\ud800"]').passed).toBe(false);
  });

  it('holds: a series column reads only plain decimal integers', () => {
    for (const cell of ['1e999', '0x10', ' 1 ', '"1,000"', '-0', 'NaN', 'Infinity', '+1', '01', '1.0', '١']) {
      expect(one({ type: 'monotonic_column', series: { column: 'n' } }, `n\n${cell}\n`, 'text/csv'), cell).toMatchObject({ passed: false, detail: 'series: row 1 is not an integer' });
    }
    for (const value of ['1e999', '"1"', '1.5', 'null', 'true']) {
      expect(one({ type: 'monotonic_column', series: { pointer: '' } }, `[${value}]`), value).toMatchObject({ passed: false, detail: 'series: row 1 is not an integer' });
    }
  });

  it('holds: a path or column that selects nothing fails; it never passes as empty', () => {
    expect(one({ type: 'monotonic_column', series: { pointer: '/missing' } }, '{}').passed).toBe(false);
    expect(one({ type: 'equal_lengths', series: [{ pointer: '/a' }, { pointer: '/b' }] }, '{}').passed).toBe(false);
    expect(one({ type: 'passes_through', series: [{ pointer: '/a' }], waypoints: [[0]], tolerance: 0 }, '{"a":[]}').passed).toBe(false);
    for (const check of [{ type: 'null_rate_max', column: 'x', maxBps: 10_000 }, { type: 'regex_match_rate_min', column: 'x', pattern: '.*', minBps: 0 }, { type: 'iso8601_date_column', column: 'x' }, { type: 'unique_key', columns: ['x'] }]) {
      expect(one(check, 'a\n1\n', 'text/csv')).toMatchObject({ passed: false, detail: 'column x not found' });
    }
  });
});
