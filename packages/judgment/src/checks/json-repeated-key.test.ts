import { sha256 } from '@holdback/core/crypto';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { hasRepeatedKey, repeatedKeys, type JsonPath } from '../json-keys.js';
import { stageOne } from '../pipeline.js';
import type { JudgmentCheck } from '../terms.js';
import { UntrustedData } from '../untrusted.js';
import { runChecks } from './index.js';
import { jsonDelivery, REPEATED_KEY } from './signature-valid.js';
import { toTable } from './table.js';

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

  it('fails a table read straight from the text', () => {
    expect(toTable('[{"id":1,"id":2},{"id":1}]', 'application/json')).toEqual({ ok: false, error: REPEATED_KEY });
    expect(toTable('[{"id":2},{"id":1}]', 'application/json')).toMatchObject({ ok: true, value: { columns: ['id'], rows: 2 } });
  });

  it.each<[string, JudgmentCheck, string, string]>([
    ['monotonic_column', { id: 'order', type: 'monotonic_column', required: true, series: { pointer: '/t' } }, '{"t":[3,2,1],"t":[1,2,3]}', '{"t":[1,2,3]}'],
    ['equal_lengths', { id: 'lengths', type: 'equal_lengths', required: true, series: [{ pointer: '/t' }, { pointer: '/q' }] }, '{"t":[1],"t":[1,2],"q":[1,2]}', '{"t":[1,2],"q":[1,2]}'],
  ])('fails %s over a pointer, though its last reading alone would pass', (_type, check, repeated, plain) => {
    expect(runChecks([check], json(repeated)).outcomes.map((o) => [o.passed, o.detail])).toEqual([[false, REPEATED_KEY]]);
    expect(runChecks([check], json(plain)).outcomes[0]!.passed).toBe(true);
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
    expect(jsonDelivery(text)).toEqual(repeated ? { ok: false, repeated: true } : { ok: true, value: JSON.parse(text) });
  });

  it('reads every document that repeats no key exactly as JSON.parse does (property)', () => {
    fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        const text = JSON.stringify(value);
        expect(jsonDelivery(text)).toEqual({ ok: true, value: JSON.parse(text) });
      }),
      { seed: 11, numRuns: 500 },
    );
  });

  it('still says a text that is not JSON is not JSON', () => {
    expect(jsonDelivery('{"a":1,')).toEqual({ ok: false });
    expect(runChecks([SCHEMA], json('{"ok":')).outcomes[0]!.detail).toBe('deliverable is not valid JSON');
  });
});

describe('a reference file that repeats a key has more than one reading', () => {
  const reference = (text: string) => {
    const bytes = new TextEncoder().encode(text);
    const check: JudgmentCheck = { id: 'ref', type: 'reference_row_match_min', required: true, reference: { uri: 'file:///ref', sha256: sha256(bytes) }, keyColumn: 'id', minBps: 10_000 };
    return runChecks([check], { ...json('[{"id":"1"},{"id":"2"}]'), references: new Map([[check.reference.sha256, bytes]]) }).outcomes[0]!;
  };

  it('fails the check with a line that names the reference file, though its last reading alone would match', () => {
    expect(reference('[{"id":"9","id":"1"},{"id":"2"}]')).toEqual({ checkId: 'ref', required: true, passed: false, detail: 'reference: the reference file repeats a key, so it has more than one reading' });
    expect(reference('[{"id":"1"},{"id":"2"}]').passed).toBe(true);
  });
});

describe('the scan for a repeated key', () => {
  type Node = number | string | Node[] | { entries: [string, Node][] };
  const node = fc.letrec<{ node: Node }>((tie) => ({
    node: fc.oneof(
      { depthSize: 'small' },
      fc.integer({ min: 0, max: 9 }),
      fc.constantFrom('a', '{"a":1,"a":2}', 'x"],{'),
      fc.array(tie('node'), { maxLength: 3 }),
      fc.record({ entries: fc.array(fc.tuple(fc.constantFrom('a', 'b', 'c"'), tie('node')), { maxLength: 4 }) }),
    ),
  })).node;
  const write = (n: Node): string => {
    if (typeof n !== 'object') return JSON.stringify(n);
    return Array.isArray(n) ? `[${n.map(write).join(',')}]` : `{${n.entries.map(([k, v]) => `${JSON.stringify(k)}:${write(v)}`).join(',')}}`;
  };
  const repeatsIn = (n: Node, path: JsonPath = []): [JsonPath, string][] => {
    if (typeof n !== 'object') return [];
    if (Array.isArray(n)) return n.flatMap((x, i) => repeatsIn(x, [...path, i]));
    return n.entries.flatMap(([k, v], i) => [...(n.entries.slice(0, i).some(([earlier]) => earlier === k) ? [[path, k] as [JsonPath, string]] : []), ...repeatsIn(v, [...path, k])]);
  };

  it('reports each repeat with its path, in the order of the text (property)', () => {
    fc.assert(
      fc.property(node, (n) => {
        const seen: [JsonPath, string][] = [];
        repeatedKeys(write(n), (path, key) => void seen.push([path, key]));
        expect(seen).toEqual(repeatsIn(n));
      }),
      { seed: 13, numRuns: 1000 },
    );
  });

  it('makes a set of keys only when an object holds a second key, so a deep nest costs no set per level', () => {
    const made = vi.spyOn(globalThis, 'Set');
    try {
      const depth = 200_000;
      expect(hasRepeatedKey(`${'{"":'.repeat(depth)}0${'}'.repeat(depth)}`)).toBe(false);
      expect(made).toHaveBeenCalledTimes(0);
      expect(hasRepeatedKey('{"a":{"b":1,"c":2,"d":3},"e":[{"f":1}]}')).toBe(false);
      expect(made).toHaveBeenCalledTimes(2);
    } finally {
      made.mockRestore();
    }
  });
});
