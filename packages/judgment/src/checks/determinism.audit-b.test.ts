import { generateKeyPairSync, sign } from 'node:crypto';
import { inspect } from 'node:util';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { sha256, utf8 } from '../_helpers.js';
import { preDecision } from '../aggregate.js';
import type { FilesResult } from '../files.js';
import { HIDDEN_GLOBAL } from '../hidden.js';
import { decodePlaintext } from '../intake.js';
import { normalizeText } from '../normalize.js';
import type { JudgmentCheck } from '../terms.js';
import { UntrustedData } from '../untrusted.js';
import { CHECK_BUDGET, CHECK_TYPES, runChecks, validateCheck, type CheckRun, type CheckType } from './index.js';
import { StepBudget } from './safe-regex.js';

type Mime = 'text/csv' | 'application/json';
interface Case {
  checks: Array<Record<string, unknown>>;
  text: string;
  mime: Mime;
  references?: Array<[string, string]>;
  files?: Array<[string, FilesResult]>;
  budget: number;
}

const execute = (c: Case): CheckRun & { spent: number } => {
  const budget = new StepBudget(c.budget);
  const out = runChecks(c.checks as unknown as JudgmentCheck[], {
    data: UntrustedData.wrap(c.text),
    mime: c.mime,
    ...(c.references ? { references: new Map(c.references.map(([k, v]) => [k, utf8(v)])) } : {}),
    ...(c.files ? { files: new Map(c.files) } : {}),
  }, budget);
  return { ...out, spent: c.budget - budget.remaining };
};

const NAMES = ['a', 'b', 'id', 'email', 'd', '', '__proto__', 'constructor', 'a b', 'é', 'A'] as const;
const CELLS = ['', '1', '2', '3', '-4', '05', '1.5', '1e3', 'x', 'ada@example.com', '2024-02-29', '2023-02-29', '2024-01-02T03:04:05Z', 'null', ' N/A ', '\u200b', '\u3164', '\u{E0041}', '\ufe0f', '\u202e', 'é', '\u{1F600}', 'a,b', 'q"q', 'l1\nl2', '9007199254740993', '\u0000', 'NaN'] as const;
const name = fc.constantFrom(...NAMES);
const cell = fc.constantFrom(...CELLS);
const csvField = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);
const tidyCsv = fc.tuple(fc.uniqueArray(name, { minLength: 1, maxLength: 4 }), fc.integer({ min: 0, max: 6 })).chain(([header, rows]) =>
  fc.array(fc.array(cell, { minLength: header.length, maxLength: header.length }), { minLength: rows, maxLength: rows }).map((body) => [header, ...body].map((r) => r.map(csvField).join(',')).join('\n')),
);
const noisyCsv = fc.string({ unit: fc.constantFrom('a', 'b', 'id', '1', '2', ',', ',', '\n', '\n', '\r', '"', ' ', 'é', '\u200b', '\u{E0041}', '\ufe0f', '-', 'null', '2024-01-02'), maxLength: 40 });
const csvText = fc.oneof(tidyCsv, tidyCsv, noisyCsv);

const jsonScalar = fc.constantFrom<unknown>(null, true, false, 0, 1, 2, -3, 1.5, 1e21, 9007199254740993, '', 'x', '1', '2024-01-02', ' null ', '\u200b', '\ud800', '\u{1F600}');
const plainObject = (entries: Array<[string, unknown]>): unknown => JSON.parse(`{${entries.map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v) ?? 'null'}`).join(',')}}`) as unknown;
const record = (value: fc.Arbitrary<unknown>, maxKeys: number) => fc.uniqueArray(fc.tuple(name, value), { maxLength: maxKeys, selector: ([k]) => k }).map(plainObject);
const jsonValue = fc.letrec<{ v: unknown }>((tie) => ({
  v: fc.oneof({ depthSize: 'small' }, jsonScalar, fc.array(tie('v'), { maxLength: 4 }), record(tie('v'), 3)),
})).v;
const jsonRows = fc.uniqueArray(name, { minLength: 1, maxLength: 3 }).chain((keys) => fc.array(fc.tuple(...keys.map(() => jsonScalar)).map((vs) => plainObject(keys.map((k, i) => [k, vs[i]]))), { maxLength: 5 }));
const intArrays = fc.dictionary(fc.constantFrom('a', 'b', 'x'), fc.array(fc.oneof(fc.integer({ min: -5, max: 9 }), fc.constantFrom<unknown>(1.5, '1', null, 9007199254740993)), { maxLength: 6 }), { maxKeys: 3 });
const stringify = (v: unknown) => JSON.stringify(v);
const jsonText = fc.oneof(jsonRows.map(stringify), jsonValue.map(stringify), intArrays.map(stringify), fc.constantFrom('', '{', '[1,', 'null', '{"a":1,"a":2}', '[{"a":1e999}]', '\ufeff[]', '[[[[[[[[[[[[1]]]]]]]]]]]]'));

const GOOD_CSV = 'a,b\n1,2\n3,4\n';
const GOOD_JSON = '{"a":[1,2,3],"b":[1,2,4],"x":[]}';
const delivery: fc.Arbitrary<{ text: string; mime: Mime }> = fc.oneof(
  fc.constantFrom({ text: GOOD_CSV, mime: 'text/csv' as const }, { text: GOOD_JSON, mime: 'application/json' as const }),
  csvText.map((text) => ({ text, mime: 'text/csv' as const })),
  jsonText.map((text) => ({ text, mime: 'application/json' as const })),
  fc.tuple(fc.oneof(csvText, jsonText), fc.constantFrom<Mime>('text/csv', 'application/json')).map(([text, mime]) => ({ text, mime })),
);

const bps = fc.oneof(fc.constantFrom<unknown>(0, 1, 3333, 5000, 9999, 10_000), fc.constantFrom<unknown>(-1, 10_001, 1.5, Number.NaN, Infinity, '5000', null, undefined));
const count = fc.oneof(fc.integer({ min: 0, max: 8 }), fc.constantFrom<unknown>(-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER, 2 ** 60, '1', null));
const PATTERNS = ['.*', '^\\d+$', '[a-z]+@[a-z]+\\.com', '(a|b)*c', '(a*)*b', '^$', '', '\\d{4}-\\d{2}-\\d{2}', '[^,]+', '(a)\\1', '(?=a)', 'a{1,5000}', '[z-a]', '\\p{L}', '(.{0,50}){0,20}x', 'é+', '\u{1F600}?'];
const pointer = fc.constantFrom('', '/a', '/b', '/x', '/0', '/a/0', '/__proto__', '/constructor', '/~0', '/~1', 'a', '/~2', '/length');
const series = fc.oneof(pointer.map((p) => ({ pointer: p })), name.map((c) => ({ column: c })), fc.constantFrom<unknown>({ pointer: '/a', column: 'a' }, {}, null, 'a'));
const smallInt = fc.oneof(fc.integer({ min: -3, max: 9 }), fc.constantFrom<unknown>(1.5, '1', Number.MAX_SAFE_INTEGER, 2 ** 53));
const schema: fc.Arbitrary<unknown> = fc.letrec<{ s: unknown }>((tie) => {
  const sub = tie('s');
  const keyword = fc.oneof(
    { depthSize: 'small' },
    fc.constantFrom('null', 'boolean', 'object', 'array', 'number', 'integer', 'string', 'tuple').map((t) => ['type', t] as const),
    fc.array(name, { maxLength: 2 }).map((r) => ['required', r] as const),
    fc.constantFrom(-1, 0, 1.5, 2).map((n) => ['minimum', n] as const),
    fc.constantFrom(-1, 0, 1.5, 2).map((n) => ['exclusiveMaximum', n] as const),
    fc.integer({ min: 0, max: 3 }).map((n) => ['minItems', n] as const),
    fc.integer({ min: 0, max: 3 }).map((n) => ['maxLength', n] as const),
    jsonValue.map((v) => ['const', v] as const),
    fc.array(jsonValue, { maxLength: 3 }).map((v) => ['enum', v] as const),
    fc.constantFrom(...PATTERNS).map((p) => ['pattern', p] as const),
    fc.boolean().map((b) => ['uniqueItems', b] as const),
    record(sub, 2).map((p) => ['properties', p] as const),
    sub.map((s) => ['additionalProperties', s] as const),
    sub.map((s) => ['items', s] as const),
    fc.array(sub, { minLength: 1, maxLength: 2 }).map((s) => ['anyOf', s] as const),
    fc.array(sub, { minLength: 1, maxLength: 2 }).map((s) => ['oneOf', s] as const),
    sub.map((s) => ['not', s] as const),
    fc.constantFrom(['$ref', '#'] as const, ['format', 'email'] as const, ['title', 't'] as const, ['__proto__', {}] as const),
  );
  return { s: fc.oneof({ depthSize: 'small' }, fc.boolean(), fc.array(keyword, { maxLength: 4 }).map((kws) => plainObject(kws.map(([k, v]) => [k, v])))) };
}).s;

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const SPKI = publicKey.export({ type: 'spki', format: 'der' });
const SIGNED = '{"n":1}';
const SIGNATURE = sign(null, Buffer.from(SIGNED), privateKey).toString('base64');
const good = <T>(value: T, ...others: T[]) => fc.oneof({ weight: 3, arbitrary: fc.constant(value) }, { weight: 1, arbitrary: fc.constantFrom(value, ...others) });
const signedDoc = fc.record({
  key: good(SPKI.toString('base64'), `${SPKI.toString('base64')}=`, 'AAAA', ''),
  text: good(SIGNED, '{"n":2}', '{"n":1.0}', 'x', '\ud800'),
  sig: good(SIGNATURE, SIGNATURE.replace(/^./, (c) => (c === 'A' ? 'B' : 'A')), 'AAAA', ''),
  value: good<unknown>({ n: 1 }, { n: 2 }, [1], null),
});
const signatureCheck = fc.record({
  alg: good('ed25519', 'ecdsa-p256-sha256', 'rsa'),
  format: good('raw', 'der'),
  encoding: good('utf8', 'base64'),
  jsonEquals: good<string | undefined>(undefined, '/value', '/missing'),
}).map((p) => ({
  type: 'signature_valid',
  alg: p.alg,
  publicKey: { pointer: '/key', format: 'spki-base64', spkiSha256: sha256(new Uint8Array(SPKI)) },
  message: { pointer: '/text', encoding: p.encoding, ...(p.jsonEquals === undefined ? {} : { jsonEquals: p.jsonEquals }) },
  signature: { pointer: '/sig', encoding: 'base64', format: p.format },
}));

const REFERENCES = ['a,b\n1,2\n3,4\n', 'id,email\n1,ada@example.com\n', 'a\n', '', 'a,b\n1\n', '[{"a":1,"b":"2"}]', '[]', '\u{E0041}'];
const reference = good(...(REFERENCES as [string, ...string[]]));
const FILE_RESULTS: Array<FilesResult | undefined> = [undefined, { ok: true, files: 2, bytes: 10 }, { ok: false, detail: 'file 1 does not match its SHA-256' }];

type Built = { check: Record<string, unknown>; references?: Array<[string, string]>; files?: Array<[string, FilesResult]> };
const plain = (a: fc.Arbitrary<Record<string, unknown>>, ...known: Array<Record<string, unknown>>): fc.Arbitrary<Built> => (known.length ? fc.oneof(a, fc.constantFrom(...known)) : a).map((check) => ({ check }));
const KINDS: Record<CheckType, fc.Arbitrary<Built>> = {
  csv_columns_exact: plain(fc.array(name, { maxLength: 4 }).map((columns) => ({ type: 'csv_columns_exact', columns })), { type: 'csv_columns_exact', columns: ['a', 'b'] }),
  row_count_range: plain(fc.tuple(count, count).map(([min, max]) => ({ type: 'row_count_range', min, max }))),
  unique_key: plain(fc.array(name, { maxLength: 3 }).map((columns) => ({ type: 'unique_key', columns }))),
  null_rate_max: plain(fc.tuple(name, bps).map(([column, maxBps]) => ({ type: 'null_rate_max', column, maxBps }))),
  regex_match_rate_min: plain(fc.tuple(name, fc.constantFrom(...PATTERNS), bps).map(([column, pattern, minBps]) => ({ type: 'regex_match_rate_min', column, pattern, minBps }))),
  iso8601_date_column: plain(name.map((column) => ({ type: 'iso8601_date_column', column }))),
  json_schema: plain(schema.map((s) => ({ type: 'json_schema', schema: s }))),
  reference_row_match_min: fc.tuple(reference, good<string>(...NAMES), bps, good(true, false), good(true, false)).map(([ref, keyColumn, minBps, supplied, honest]) => {
    const hash = sha256(utf8(ref));
    return { check: { type: 'reference_row_match_min', reference: { uri: `file:///${hash}`, sha256: hash }, keyColumn, minBps }, ...(supplied ? { references: [[hash, honest ? ref : `${ref}x`] as [string, string]] } : {}) };
  }),
  hidden_characters_max: plain(fc.dictionary(fc.constantFrom('tag', 'bidi', 'variationSelector', 'otherIgnorable', 'total', 'other', '__proto__'), count, { maxKeys: 3 }).map((max) => ({ type: 'hidden_characters_max', max }))),
  signature_valid: plain(signatureCheck),
  passes_through: plain(fc.tuple(fc.array(series, { maxLength: 3 }), fc.array(fc.array(smallInt, { maxLength: 3 }), { maxLength: 3 }), smallInt).map(([s, waypoints, tolerance]) => ({ type: 'passes_through', series: s, waypoints, tolerance })), { type: 'passes_through', series: [{ pointer: '/a' }, { column: 'b' }], waypoints: [[1, 2], [3, 4]], tolerance: 1 }, { type: 'passes_through', series: [{ pointer: '/a' }], waypoints: [[1], [3]], tolerance: 0 }),
  monotonic_column: plain(fc.tuple(series, fc.option(smallInt, { nil: undefined }), fc.option(smallInt, { nil: undefined })).map(([s, minStep, maxStep]) => ({ type: 'monotonic_column', series: s, ...(minStep === undefined ? {} : { minStep }), ...(maxStep === undefined ? {} : { maxStep }) }))),
  equal_lengths: plain(fc.array(series, { maxLength: 4 }).map((s) => ({ type: 'equal_lengths', series: s })), { type: 'equal_lengths', series: [{ pointer: '/a' }, { pointer: '/b' }] }),
  files_present: fc.tuple(pointer, fc.constantFrom(...FILE_RESULTS), fc.constantFrom<unknown>(1, 0, 1000)).map(([list, result, maxBytes]) => ({
    check: { type: 'files_present', list, stores: ['https://store.example/'], maxBytes, maxFiles: 1 },
    ...(result ? { files: [['c', result] as [string, FilesResult]] } : {}),
  })),
};

const refused = (check: Record<string, unknown>): boolean => {
  try {
    return validateCheck(check as unknown as JudgmentCheck) !== undefined;
  } catch {
    return true;
  }
};
const budget = fc.constantFrom(CHECK_BUDGET, CHECK_BUDGET, 200_000, 1000, 100, 10, 0);
const withDelivery = (kind: CheckType) => (kind === 'signature_valid' ? fc.oneof(delivery, signedDoc.map((d) => ({ text: JSON.stringify(d), mime: 'application/json' as const }))) : delivery);

describe('audit-b determinism: one check, the same bytes and the same terms, run twice', () => {
  it('names every check kind the registry runs', () => {
    expect(Object.keys(KINDS).sort()).toEqual([...CHECK_TYPES].sort());
  });

  for (const kind of Object.keys(KINDS) as CheckType[]) {
    it(`holds: ${kind} gives one outcome, one detail and one spend, with other runs in between, and never passes a check validateCheck refuses (property)`, () => {
      const seenPassed = new Set<boolean>();
      fc.assert(
        fc.property(KINDS[kind], withDelivery(kind), fc.boolean(), budget, KINDS.regex_match_rate_min, delivery, (built, d, required, units, otherCheck, otherDelivery) => {
          const c: Case = { checks: [{ id: 'c', required, ...built.check }], ...d, ...(built.references ? { references: built.references } : {}), ...(built.files ? { files: built.files } : {}), budget: units };
          const before = inspect(c, { depth: null });
          const first = execute(c);
          execute({ checks: [{ id: 'o', required: true, ...otherCheck.check }, { id: 'h', required: true, type: 'hidden_characters_max', max: { total: 0 } }], ...otherDelivery, budget: CHECK_BUDGET });
          const second = execute(c);
          expect(second).toEqual(first);
          expect(inspect(c, { depth: null })).toBe(before);
          expect(first.outcomes).toHaveLength(1);
          expect(first.outcomes[0]).toMatchObject({ checkId: 'c', required });
          expect(first.spent).toBeGreaterThanOrEqual(0);
          if (first.inconclusive.length) expect(first.outcomes[0]!.passed).toBe(false);
          if (units === CHECK_BUDGET) expect(first.inconclusive).toEqual([]);
          if (refused(c.checks[0]!)) expect(first.outcomes[0]!.passed).toBe(false);
          seenPassed.add(first.outcomes[0]!.passed);
        }),
        { seed: 20_261_222, numRuns: 1500 },
      );
      expect([...seenPassed].sort()).toEqual([false, true]);
    });
  }

  it('holds: a list of mixed checks gives the same outcomes twice, and stage one the same next step (property)', () => {
    const anyKind = fc.constantFrom(...(Object.keys(KINDS) as CheckType[])).chain((k) => KINDS[k]);
    fc.assert(
      fc.property(fc.array(fc.tuple(anyKind, fc.constantFrom('c', 'c', 'd', 'c-2'), fc.boolean()), { minLength: 1, maxLength: 6 }), delivery, budget, (list, d, units) => {
        const c: Case = {
          checks: list.map(([b, id, required]) => ({ id, required, ...b.check })),
          ...d,
          references: list.flatMap(([b]) => b.references ?? []),
          files: list.flatMap(([b]) => b.files ?? []),
          budget: units,
        };
        const before = inspect(c, { depth: null });
        const first = execute(c);
        const second = execute(c);
        expect(second).toEqual(first);
        expect(inspect(c, { depth: null })).toBe(before);
        expect(new Set(first.outcomes.map((o) => o.checkId)).size).toBe(list.length);
        const rubric = { criteria: [], passThreshold: 0 };
        const next = preDecision(first.outcomes, rubric, first.inconclusive);
        expect(preDecision(second.outcomes, rubric, second.inconclusive)).toBe(next);
        if (next === 'accept') expect(first.outcomes.every((o) => o.passed) && first.inconclusive.length === 0).toBe(true);
        if (first.outcomes.some((o) => o.required && !o.passed && !first.inconclusive.includes(o.checkId))) expect(next).toBe('reject');
      }),
      { seed: 31_337, numRuns: 3000 },
    );
  });

  it('holds: the budget is counted in steps: a busy wait between two runs changes nothing', () => {
    const c: Case = { checks: [{ id: 'c', required: true, type: 'regex_match_rate_min', column: 'a', pattern: '(a*)*b', minBps: 0 }], text: `a\n${'a'.repeat(5000)}\n`, mime: 'text/csv', budget: 20_000 };
    const first = execute(c);
    const until = performance.now() + 300;
    while (performance.now() < until);
    expect(execute(c)).toEqual(first);
    expect(first.inconclusive).toEqual(['c']);
    expect(first.spent).toBeGreaterThan(20_000);
  });

  it.fails('open VJ-14: two orders of the same schema keywords give the same decision under one budget', () => {
    const doc = `[${'0,'.repeat(5000)}0]`;
    const run = (schemaText: string) => execute({ checks: [{ id: 'c', required: true, type: 'json_schema', schema: JSON.parse(schemaText) as unknown }], text: doc, mime: 'application/json', budget: 2000 });
    const typeFirst = run('{"type":"object","const":[1]}');
    const constFirst = run('{"const":[1],"type":"object"}');
    const rubric = { criteria: [], passThreshold: 0 };
    expect(preDecision(typeFirst.outcomes, rubric, typeFirst.inconclusive)).toBe('reject');
    expect(preDecision(constFirst.outcomes, rubric, constFirst.inconclusive)).toBe(preDecision(typeFirst.outcomes, rubric, typeFirst.inconclusive));
  });
});

describe('audit-b determinism: intake', () => {
  it('holds: normalizing the same text twice gives the same result, and leaves the shared pattern at its start (property)', () => {
    const text = fc.string({ unit: fc.constantFrom('a', ' ', '\n', 'é', '\uff21', '\u200b', '\u200d', '\ufe0f', '\ufe00', '\u{E0041}', '\u{E0100}', '\u{1F3F4}', '\u{E0067}', '\u{E007F}', '\u{1F600}', '\u0915', '\u202e', '\ufdfa', '1', '#'), maxLength: 60 });
    fc.assert(
      fc.property(text, text, (a, b) => {
        const first = normalizeText(a);
        expect(HIDDEN_GLOBAL.lastIndex).toBe(0);
        normalizeText(b);
        expect(normalizeText(a)).toEqual(first);
        expect(HIDDEN_GLOBAL.lastIndex).toBe(0);
        const decoded = decodePlaintext(utf8(a), 'text/plain');
        const again = decodePlaintext(utf8(a), 'text/plain');
        expect(decoded.ok && again.ok && decoded.value.raw.reveal() === again.value.raw.reveal() && decoded.value.data.reveal() === again.value.data.reveal()).toBe(true);
      }),
      { seed: 77, numRuns: 3000 },
    );
  });
});
