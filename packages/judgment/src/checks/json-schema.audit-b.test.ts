import Ajv2020 from 'ajv/dist/2020.js';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { compileJsonSchema } from './json-schema.js';

const NAMES = ['a', 'b', 'c', 'd'] as const;
const TYPES = ['null', 'boolean', 'object', 'array', 'number', 'integer', 'string'] as const;
const scalar = fc.constantFrom<unknown>(null, true, false, 0, 1, -1, 2, 1.5, 3, 1e21, -0, '', 'a', 'ab', 'abc', '\u{1F600}', 'b');
const object = (value: fc.Arbitrary<unknown>, maxKeys: number): fc.Arbitrary<unknown> => fc.uniqueArray(fc.tuple(fc.constantFrom(...NAMES), value), { maxLength: maxKeys, selector: ([k]) => k }).map((entries) => Object.fromEntries(entries));
const value = fc.letrec<{ v: unknown }>((tie) => ({ v: fc.oneof({ depthSize: 'small' }, scalar, fc.array(tie('v'), { maxLength: 3 }), object(tie('v'), 3)) })).v;
const bound = fc.constantFrom(-1, 0, 1, 1.5, 2);
const size = fc.integer({ min: 0, max: 3 });
const schema: fc.Arbitrary<unknown> = fc.letrec<{ s: unknown }>((tie) => {
  const sub = tie('s');
  const keyword = fc.oneof(
    { depthSize: 'small' },
    fc.oneof(fc.constantFrom(...TYPES), fc.uniqueArray(fc.constantFrom(...TYPES), { minLength: 1, maxLength: 3 })).map((t) => ['type', t] as const),
    fc.uniqueArray(fc.constantFrom(...NAMES), { maxLength: 2 }).map((r) => ['required', r] as const),
    bound.map((n) => ['minimum', n] as const),
    bound.map((n) => ['maximum', n] as const),
    bound.map((n) => ['exclusiveMinimum', n] as const),
    bound.map((n) => ['exclusiveMaximum', n] as const),
    size.map((n) => ['minItems', n] as const),
    size.map((n) => ['maxItems', n] as const),
    size.map((n) => ['minLength', n] as const),
    size.map((n) => ['maxLength', n] as const),
    value.map((v) => ['const', v] as const),
    fc.array(value, { minLength: 1, maxLength: 3 }).map((v) => ['enum', v] as const),
    fc.constantFrom('a', '^a', 'b$', '^ab?$', '.', '^$', '[a-b]+').map((p) => ['pattern', p] as const),
    fc.boolean().map((b) => ['uniqueItems', b] as const),
    object(sub, 2).map((p) => ['properties', p] as const),
    sub.map((s) => ['additionalProperties', s] as const),
    sub.map((s) => ['items', s] as const),
    fc.array(sub, { minLength: 1, maxLength: 2 }).map((s) => ['allOf', s] as const),
    fc.array(sub, { minLength: 1, maxLength: 2 }).map((s) => ['anyOf', s] as const),
    fc.array(sub, { minLength: 1, maxLength: 2 }).map((s) => ['oneOf', s] as const),
    sub.map((s) => ['not', s] as const),
  );
  return { s: fc.oneof({ depthSize: 'small' }, fc.boolean(), fc.array(keyword, { maxLength: 4 }).map((kws) => Object.fromEntries(kws) as unknown)) };
}).s;

describe('audit-b json schema: the supported subset', () => {
  it('holds: on generated schemas and values it decides as Ajv (draft 2020-12) decides (property)', () => {
    const ajv = new Ajv2020.default({ strict: false, unicodeRegExp: true, ownProperties: true });
    let compared = 0;
    fc.assert(
      fc.property(schema, fc.array(value, { minLength: 1, maxLength: 5 }), (s, values) => {
        const ours = compileJsonSchema(s);
        expect(ours.ok, JSON.stringify(s)).toBe(true);
        if (!ours.ok) return;
        const theirs = ajv.compile(s as object | boolean);
        for (const v of values) {
          compared++;
          expect(ours.value(v) === undefined, `${JSON.stringify(s)} on ${JSON.stringify(v)}`).toBe(theirs(v));
        }
      }),
      { seed: 77, numRuns: 8000 },
    );
    expect(compared).toBeGreaterThan(15_000);
  }, 120_000);

  it('holds: every keyword outside the subset is refused, so none passes by being ignored (property)', () => {
    const SUPPORTED = new Set(['$schema', 'title', 'description', '$comment', 'examples', 'default', 'type', 'required', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minItems', 'maxItems', 'minLength', 'maxLength', 'const', 'enum', 'pattern', 'uniqueItems', 'properties', 'additionalProperties', 'items', 'allOf', 'anyOf', 'oneOf', 'not']);
    const DRAFT = ['$ref', '$id', '$anchor', '$defs', '$dynamicRef', '$dynamicAnchor', '$vocabulary', 'definitions', 'format', 'multipleOf', 'minProperties', 'maxProperties', 'patternProperties', 'propertyNames', 'dependentRequired', 'dependentSchemas', 'dependencies', 'prefixItems', 'additionalItems', 'contains', 'minContains', 'maxContains', 'unevaluatedItems', 'unevaluatedProperties', 'if', 'then', 'else', 'contentEncoding', 'contentMediaType', 'contentSchema', 'readOnly', 'writeOnly', 'deprecated', 'nullable', 'Type', 'TYPE', 'type ', 'required\u200b', '', '__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf'];
    const keyword = fc.oneof(fc.constantFrom(...DRAFT), fc.string({ maxLength: 12 })).filter((k) => !SUPPORTED.has(k));
    const keywordValue = fc.constantFrom<unknown>(true, false, {}, [], 1, 'x', null, { type: 'string' }, [{ type: 'string' }]);
    const wrap = fc.constantFrom<(s: unknown) => unknown>((s) => s, (s) => ({ items: s }), (s) => ({ properties: { a: s } }), (s) => ({ anyOf: [true, s] }), (s) => ({ not: { not: s } }), (s) => ({ additionalProperties: s }));
    fc.assert(
      fc.property(keyword, keywordValue, wrap, fc.boolean(), (k, v, around, withType) => {
        const inner = JSON.parse(`{${withType ? '"type":"object",' : ''}${JSON.stringify(k)}:${JSON.stringify(v)}}`) as unknown;
        const out = compileJsonSchema(around(inner));
        expect(out.ok, JSON.stringify(k)).toBe(false);
      }),
      { seed: 3, numRuns: 3000 },
    );
  });

  it('holds: names Object.prototype carries are read as own properties only', () => {
    const passes = (schemaText: string, valueText: string) => {
      const compiled = compileJsonSchema(JSON.parse(schemaText) as unknown);
      if (!compiled.ok) throw new Error(compiled.error);
      return compiled.value(JSON.parse(valueText) as unknown) === undefined;
    };
    for (const inherited of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf', '']) {
      const key = JSON.stringify(inherited);
      expect(passes(`{"required":[${key}]}`, '{}'), inherited).toBe(false);
      expect(passes(`{"required":[${key}]}`, `{${key}:1}`), inherited).toBe(true);
      expect(passes(`{"properties":{${key}:false}}`, '{}'), inherited).toBe(true);
      expect(passes(`{"properties":{${key}:{"const":1}}}`, `{${key}:2}`), inherited).toBe(false);
      expect(passes(`{"properties":{${key}:true},"additionalProperties":false}`, `{${key}:2}`), inherited).toBe(true);
      expect(passes('{"additionalProperties":false}', `{${key}:2}`), inherited).toBe(false);
      expect(passes(`{"const":{${key}:1}}`, `{${key}:1}`), inherited).toBe(true);
      expect(passes(`{"const":{${key}:1}}`, '{}'), inherited).toBe(false);
    }
    expect(({} as Record<string, unknown>)['const']).toBeUndefined();
  });

  it('holds: a keyword applies to its own type only, as the draft says: a schema without type passes other types', () => {
    const compiled = compileJsonSchema({ required: ['rows'], properties: { rows: { minItems: 100 } }, minLength: 5, minimum: 3 });
    if (!compiled.ok) throw new Error(compiled.error);
    for (const other of [null, true, [], 7]) expect(compiled.value(other)).toBeUndefined();
    expect(compiled.value({})).toBe('missing rows');
  });
});
