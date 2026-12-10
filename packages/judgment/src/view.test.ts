import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { applyView, parsePointer, validateView, ViewNotApplied, type JudgedView } from './view.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
const view = (include: string[], exclude?: string[]): JudgedView => ({ kind: 'select-1', include, ...(exclude ? { exclude } : {}) });
const apply = (v: JudgedView, text: string) => dec.decode(applyView(v, enc.encode(text)));

const REPORT = JSON.stringify(
  {
    job: { id: 'j1', status: 'done' },
    findings: [
      { title: 'Reentrancy', markdown: '## Root cause\n...', poc_files: [{ path: 'a.t.sol', content: 'x'.repeat(50) }], status_reason: 'kept' },
      { title: 'Overflow', markdown: '## Impact', poc_files: [] },
    ],
    artifacts: [{ name: 'trace', content: 'y'.repeat(80) }],
  },
  null,
  2,
);

describe('a judged view selects from a JSON delivery (ADR-0070)', () => {
  it.each<[string, JudgedView, string, string]>([
    ['the whole delivery, written compactly', view(['']), '{ "a" : [1, 2.50, -0, 1e3] ,"b":"x" }', '{"a":[1,2.50,-0,1e3],"b":"x"}'],
    ['one member', view(['/b']), '{"a":1,"b":{"c":true}}', '{"b":{"c":true}}'],
    ['a list item by index', view(['/1']), '[10,20,30]', '[20]'],
    ['every item through a wildcard, one field each', view(['/*/t']), '[{"t":1,"u":2},{"u":3},{"t":4}]', '[{"t":1},{"t":4}]'],
    ['an exclude inside an include', view([''], ['/findings/*/poc_files', '/artifacts']), REPORT, JSON.stringify({ job: { id: 'j1', status: 'done' }, findings: [{ title: 'Reentrancy', markdown: '## Root cause\n...', status_reason: 'kept' }, { title: 'Overflow', markdown: '## Impact' }] })],
    ['an included object whose members are all excluded stays as {}', view(['/a'], ['/a/*']), '{"a":{"x":1,"y":2},"b":3}', '{"a":{}}'],
    ['an exclude wins over an include of the same value', view(['/a'], ['/a']), '{"a":1}', 'null'],
    ['a view that reaches nothing is null', view(['/missing']), '{"a":1}', 'null'],
    ['a scalar delivery the empty pointer selects', view(['']), ' "text" ', '"text"'],
    ['a key with escapes keeps its bytes and still matches', view([''], ['/poc']), '{"\\u0070oc":1,"\\u0071":2}', '{"\\u0071":2}'],
    ['escaped pointer tokens ~0 and ~1', view(['/a~1b', '/c~0d']), '{"a/b":1,"c~d":2,"e":3}', '{"a/b":1,"c~d":2}'],
    ['a numeric token also names an object key', view(['/0']), '{"0":"zero","1":"one"}', '{"0":"zero"}'],
    ['a leading-zero token names no list item', view(['/01']), '[1,2]', 'null'],
    ['strings keep their escapes and their bytes', view(['']), '["\\n\\u00e9\\/", "é"]', '["\\n\\u00e9\\/","é"]'],
    ['duplicate keys are kept as delivered', view(['/a']), '{"a":1,"a":2}', '{"a":1,"a":2}'],
    ['a deep exclude under a kept subtree', view(['/a'], ['/a/b/c/d']), '{"a":{"b":{"c":{"d":1,"e":2}}}}', '{"a":{"b":{"c":{"e":2}}}}'],
  ])('%s', (_name, v, input, expected) => {
    expect(apply(v, input)).toBe(expected);
    expect(JSON.parse(apply(v, input))).toEqual(JSON.parse(expected));
  });

  it.each<[string, string]>([
    ['trailing text', '{"a":1} x'],
    ['two values', '1 2'],
    ['an empty delivery', '   '],
    ['an unterminated string', '{"a":"x'],
    ['a raw control character in a string', '{"a":"x\ty"}'],
    ['an unknown escape', '["\\x41"]'],
    ['a short \\u escape', '["\\u12"]'],
    ['a leading zero', '[01]'],
    ['a trailing comma', '[1,]'],
    ['a missing colon', '{"a" 1}'],
    ['a single-quoted string', "{'a':1}"],
    ['a byte-order mark', '﻿{}'],
    ['NaN', '[NaN]'],
    ['an unclosed list', '[[1]'],
  ])('refuses a delivery that is not JSON: %s', (_name, input) => {
    expect(() => apply(view(['']), input)).toThrow(ViewNotApplied);
    expect(() => apply(view(['/a']), input)).toThrow(ViewNotApplied);
  });

  it('refuses bytes that are not UTF-8, even in a part the view drops', () => {
    const bytes = new Uint8Array([...enc.encode('{"a":1,"b":"'), 0xff, ...enc.encode('"}')]);
    expect(() => applyView(view(['/a']), bytes)).toThrow('not valid UTF-8');
  });

  it('checks the view against its own rules before reading the delivery', () => {
    expect(validateView(view(['']))).toBeUndefined();
    expect(validateView({ kind: 'select-2', include: [''] })).toMatch(/kind must be select-1/);
    expect(validateView({ kind: 'select-1', include: [] })).toMatch(/1 to 32/);
    expect(validateView({ kind: 'select-1', include: Array(33).fill('') })).toMatch(/1 to 32/);
    expect(validateView({ kind: 'select-1', include: ['a'] })).toMatch(/not a JSON pointer/);
    expect(validateView({ kind: 'select-1', include: ['/a~2'] })).toMatch(/~0 or ~1/);
    expect(validateView({ kind: 'select-1', include: [`/${'a/'.repeat(32)}a`] })).toMatch(/more than 32 tokens/);
    expect(validateView({ kind: 'select-1', include: [`/${'a'.repeat(1024)}`] })).toMatch(/at most 1024/);
    expect(validateView({ kind: 'select-1', include: [''], code: 'x' })).toMatch(/does not take: code/);
    expect(() => applyView({ kind: 'select-1', include: [] }, enc.encode('{}'))).toThrow(ViewNotApplied);
    expect(parsePointer('/a/*/b~1c')).toEqual(['a', expect.any(Symbol), 'b/c']);
  });
});

type V = null | boolean | number | string | V[] | { [k: string]: V };
const WILD = '*';
const hits = (p: string[], path: string[]) => p.length === path.length && p.every((t, i) => t === WILD || t === path[i]);
const prefix = (p: string[], path: string[]) => p.length > path.length && path.every((s, i) => p[i] === WILD || p[i] === s);

function reference(v: V, inc: string[][], exc: string[][], path: string[] = [], keep = false): { kept: boolean; value?: V } {
  if (exc.some((p) => hits(p, path))) return { kept: false };
  const k = keep || inc.some((p) => hits(p, path));
  if (v === null || typeof v !== 'object') return k ? { kept: true, value: v } : { kept: false };
  if (!k && !inc.some((p) => prefix(p, path))) return { kept: false };
  if (Array.isArray(v)) {
    const items = v.map((x, i) => reference(x, inc, exc, [...path, String(i)], k)).filter((r) => r.kept).map((r) => r.value as V);
    return items.length || k ? { kept: true, value: items } : { kept: false };
  }
  const out: Record<string, V> = {};
  let any = false;
  for (const [key, x] of Object.entries(v)) {
    const r = reference(x, inc, exc, [...path, key], k);
    if (r.kept) {
      out[key] = r.value as V;
      any = true;
    }
  }
  return any || k ? { kept: true, value: out } : { kept: false };
}

function paths(v: V, at: string[] = []): string[][] {
  if (v === null || typeof v !== 'object') return [at];
  const kids = Array.isArray(v) ? v.map((x, i) => [String(i), x] as const) : Object.entries(v);
  return [at, ...kids.flatMap(([k, x]) => paths(x, [...at, k]))];
}
const asPointer = (p: string[]) => p.map((t) => `/${t.replace(/~/g, '~0').replace(/\//g, '~1')}`).join('');

describe('the judged view agrees with a reference selection on the parsed tree', () => {
  const key = fc.string({ maxLength: 4 }).filter((k) => k !== '*' && k !== '__proto__');
  const value = fc.letrec<{ v: V }>((tie) => ({
    v: fc.oneof({ depthSize: 'small' }, fc.constant(null), fc.boolean(), fc.integer(), fc.string({ maxLength: 6 }), fc.array(tie('v'), { maxLength: 4 }), fc.dictionary(key, tie('v'), { maxKeys: 4 })),
  })).v;

  it('the empty pointer gives the delivery, compact, whatever its spacing', () => {
    fc.assert(
      fc.property(value, (v) => {
        expect(apply(view(['']), JSON.stringify(v, null, 2))).toBe(JSON.stringify(v));
      }),
      { numRuns: 300 },
    );
  });

  it('any include and exclude pointers, wildcards included, select what the reference selects', () => {
    fc.assert(
      fc.property(value, fc.nat(), fc.nat(), fc.nat(), fc.boolean(), (v, a, b, c, wild) => {
        const all = paths(v);
        const pick = (n: number) => {
          const p = [...all[n % all.length]!];
          if (wild && p.length > 0) p[n % p.length] = WILD;
          return p;
        };
        const inc = [pick(a), pick(b)];
        const exc = c % 3 === 0 ? [] : [pick(c)];
        const got = JSON.parse(apply(view(inc.map(asPointer), exc.map(asPointer)), JSON.stringify(v, null, 1)));
        const want = reference(v, inc, exc);
        expect(got).toEqual(want.kept ? want.value : null);
      }),
      { numRuns: 1000 },
    );
  });
});
