import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Script, createContext } from 'node:vm';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { JudgmentCheck } from '../terms.js';
import { UntrustedData } from '../untrusted.js';
import { runChecks } from './index.js';
import { BudgetExhausted, compileSafeRegex, countsAsMatch, MAX_PATTERN_CHARS, MAX_STATES, MAX_SUBJECT_CHARS, StepBudget, SubjectTooLong } from './safe-regex.js';

const context = createContext({ p: '', s: '' });
const script = new Script("[new RegExp('^(?:' + p + ')$', 'u').test(s), new RegExp(p, 'u').test(s)]");
function native(pattern: string, subject: string): [boolean, boolean] | 'refused' | 'slow' {
  context.p = pattern;
  context.s = subject;
  try {
    return script.runInContext(context, { timeout: 250 }) as [boolean, boolean];
  } catch (e) {
    return (e as { code?: string }).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' ? 'slow' : 'refused';
  }
}

const literal = fc.constantFrom('a', 'b', 'Z', '0', '9', '_', ' ', '-', ',', ':', '@', '#', 'é', '\u{1F600}', '\n', '\t', '\u00a0', '=', '!', '<', '>', '~', '"', "'", '&', '%', ';');
const escape = fc.constantFrom('\\d', '\\D', '\\w', '\\W', '\\s', '\\S', '\\t', '\\n', '\\r', '\\f', '\\v', '\\.', '\\\\', '\\$', '\\^', '\\*', '\\+', '\\?', '\\(', '\\)', '\\[', '\\]', '\\{', '\\}', '\\|', '\\/');
const classItem = fc.oneof(
  fc.constantFrom('a', 'b', 'z', '0', '9', '_', ' ', '.', '$', '^', '*', '+', '?', '(', ')', '{', '}', '|', ',', 'é', '\u{1F600}', '\\d', '\\w', '\\s', '\\D', '\\W', '\\S', '\\-', '\\]', '\\\\', '\\^', '\\n', '\\t'),
  fc.constantFrom('a-c', '0-5', 'a-z', 'A-Z', ' -~', 'é-ÿ', '\u{1F600}-\u{1F64F}', '\\t-\\r', '!-/'),
);
const charClass = fc.tuple(fc.boolean(), fc.array(classItem, { maxLength: 4 }), fc.constantFrom('', '', '-')).map(([negated, items, dash]) => `[${negated ? '^' : ''}${items.join('')}${dash}]`);
const quantifier = fc.constantFrom('', '', '', '*', '+', '?', '{0}', '{2}', '{0,1}', '{1,3}', '{2,}', '*?', '+?', '??', '{1,2}?');
const { alternation } = fc.letrec<{ part: string; sequence: string; alternation: string }>((tie) => ({
  part: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    fc.tuple(fc.oneof(literal, escape, charClass, fc.constant('.')), quantifier).map(([a, q]) => a + q),
    fc.tuple(tie('alternation'), quantifier, fc.boolean()).map(([inner, q, plain]) => `(${plain ? '?:' : ''}${inner})${q}`),
  ),
  sequence: fc.array(tie('part'), { maxLength: 4 }).map((xs) => xs.join('')),
  alternation: fc.array(tie('sequence'), { minLength: 1, maxLength: 3 }).map((xs) => xs.join('|')),
}));
const pattern = fc.tuple(fc.boolean(), alternation, fc.boolean()).map(([start, body, end]) => `${start ? '^' : ''}${body}${end ? '$' : ''}`).filter((p) => p.length <= MAX_PATTERN_CHARS);
const subject = fc.string({
  unit: fc.constantFrom('a', 'b', 'c', 'z', 'Z', '0', '5', '9', '_', ' ', '-', '.', ',', '$', '^', '\\', '\n', '\r', '\t', '\u2028', '\u00a0', '\ufeff', 'é', 'ÿ', '\u{1F600}', '\ud800', '\udc00', '*', '+', '?', '(', ')', '[', ']', '{', '}', '|', '/', '@', '!', '~', '\u000b', '\u000c'),
  maxLength: 6,
});

describe('audit-b safe regex: meaning', () => {
  it('holds: every accepted pattern answers as RegExp with the u flag does, on text with line ends, astral and lone-surrogate characters (property)', () => {
    let compared = 0;
    fc.assert(
      fc.property(pattern, fc.array(subject, { minLength: 1, maxLength: 6 }), (p, subjects) => {
        const ours = compileSafeRegex(p);
        for (const s of subjects) {
          const theirs = native(p, s);
          if (theirs === 'slow') continue;
          if (theirs === 'refused') {
            expect(ours.ok, `${JSON.stringify(p)} is refused by RegExp`).toBe(false);
            return;
          }
          if (!ours.ok) return;
          compared++;
          expect([ours.value.fullMatch(s), ours.value.search(s)], `${JSON.stringify(p)} on ${JSON.stringify(s)}`).toEqual(theirs);
        }
      }),
      { seed: 4242, numRuns: 6000 },
    );
    expect(compared).toBeGreaterThan(10_000);
  }, 120_000);

  it('holds: features with a meaning the engine does not model are refused, not read as something else', () => {
    const refused = ['(a)\\1', '(?<n>a)\\k<n>', '(?=a)', '(?!a)', '(?<=a)b', '(?<!a)b', '(?i)a', '(?i:a)', '(?<n>a)', '\\b', '\\B', '[\\b]', '\\p{L}', '\\P{L}', '\\u0041', '\\u{1F600}', '\\x41', '\\cA', '\\0', '\\k', 'a^b', 'a$b', '(^a)', '(a$)', 'a|^b', '[[a]&&[b]]', '[a-\\d]', '[\\d-z]', 'a{,2}', 'a{2', '{', '}', ']', 'a**', 'a{2}{3}', 'x{1001}', '(x{1000}){5}', '\\'];
    for (const p of refused) expect(compileSafeRegex(p).ok, p).toBe(false);
    expect(compileSafeRegex('a'.repeat(MAX_PATTERN_CHARS)).ok).toBe(true);
    expect(compileSafeRegex('a'.repeat(MAX_PATTERN_CHARS + 1)).ok).toBe(false);
  });

  it('holds: no source file of the package builds a RegExp at run time', () => {
    const root = fileURLToPath(new URL('..', import.meta.url));
    const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
    expect(files.length).toBeGreaterThan(30);
    const building = files.filter((f) => /\bRegExp\s*\(/.test(readFileSync(join(root, f), 'utf8')));
    expect(building).toEqual([]);
  });

  it('holds: both places that read a pattern from the terms refuse what compileSafeRegex refuses', () => {
    const run = (check: Record<string, unknown>, text: string, mime: 'text/csv' | 'application/json') => runChecks([{ id: 'c', required: true, ...check } as JudgmentCheck], { data: UntrustedData.wrap(text), mime }).outcomes[0]!;
    for (const p of ['(a)\\1', '(?=a)', '(?<=a)b', '\\p{L}', '(x{1000}){6}', 'a'.repeat(201)]) {
      expect(run({ type: 'regex_match_rate_min', column: 'a', pattern: p, minBps: 0 }, 'a\nx\n', 'text/csv')).toMatchObject({ passed: false, detail: expect.stringMatching(/^check invalid: pattern refused/) as unknown });
      expect(run({ type: 'json_schema', schema: { not: { pattern: p } } }, '"x"', 'application/json')).toMatchObject({ passed: false, detail: expect.stringMatching(/^check invalid: schema refused: pattern/) as unknown });
    }
  });
});

describe('audit-b safe regex: work', () => {
  const PATTERNS = ['(a+)+$', '(a|a)*b', '(a*)*b', '(a|aa)+c', '(.*){20}x', '(?:a?){50}a{50}', '.{0,300}.{0,300}x', '(\\w+\\s?)+$', '[^b]*b[^b]*'];

  it('holds: a match spends the same steps every time, and the same budget runs out at the same step (property)', () => {
    const compiled = PATTERNS.map((p) => {
      const r = compileSafeRegex(p);
      if (!r.ok) throw new Error(r.error);
      return r.value;
    });
    fc.assert(
      fc.property(fc.nat(PATTERNS.length - 1), fc.string({ unit: fc.constantFrom('a', 'a', 'a', 'b', ' ', 'x'), maxLength: 400 }), fc.constantFrom<'fullMatch' | 'search'>('fullMatch', 'search'), fc.nat(PATTERNS.length - 1), (i, s, mode, j) => {
        const spend = (units: number) => {
          const budget = new StepBudget(units);
          try {
            return { answer: compiled[i]![mode](s, budget), spent: units - budget.remaining };
          } catch (e) {
            if (!(e instanceof BudgetExhausted)) throw e;
            return { answer: 'out', spent: units - budget.remaining };
          }
        };
        const whole = spend(Number.MAX_SAFE_INTEGER);
        compiled[j]!.search(`${s}zz`, new StepBudget(Number.MAX_SAFE_INTEGER));
        expect(spend(Number.MAX_SAFE_INTEGER)).toEqual(whole);
        expect(compiled[i]![mode](s)).toBe(whole.answer);
        expect(spend(whole.spent)).toEqual(whole);
        if (whole.spent > 0) {
          const short = spend(whole.spent - 1);
          expect(short.answer).toBe('out');
          expect(spend(whole.spent - 1)).toEqual(short);
        }
      }),
      { seed: 99, numRuns: 1500 },
    );
  });

  it('holds: the work of one match is at most states times code points, with room for empty moves', () => {
    for (const p of PATTERNS) {
      const r = compileSafeRegex(p);
      if (!r.ok) throw new Error(r.error);
      expect(r.value.states).toBeLessThanOrEqual(3 * MAX_STATES);
      for (const s of ['a'.repeat(2000), `${'a'.repeat(1999)}!`, 'ab'.repeat(1000)]) {
        const budget = new StepBudget(Number.MAX_SAFE_INTEGER);
        r.value.search(s, budget);
        r.value.fullMatch(s, budget);
        expect(Number.MAX_SAFE_INTEGER - budget.remaining).toBeLessThanOrEqual(2 * 4 * (r.value.states + 1) * (s.length + 1));
      }
    }
  });

  it('holds: a subject over the cap never counts as a match and never passes a schema pattern, whatever the pattern', () => {
    const any = compileSafeRegex('[\\s\\S]*');
    if (!any.ok) throw new Error(any.error);
    for (const n of [MAX_SUBJECT_CHARS + 1, 2 * MAX_SUBJECT_CHARS, 2 * MAX_SUBJECT_CHARS + 1, 100_000]) {
      expect(countsAsMatch(any.value, 'a'.repeat(n)), String(n)).toBe(false);
      expect(() => any.value.search('a'.repeat(n))).toThrow(SubjectTooLong);
    }
    expect(countsAsMatch(any.value, 'a'.repeat(MAX_SUBJECT_CHARS))).toBe(true);
    const run = (schema: unknown) => runChecks([{ id: 'c', required: true, type: 'json_schema', schema } as JudgmentCheck], { data: UntrustedData.wrap(JSON.stringify('a'.repeat(MAX_SUBJECT_CHARS + 1))), mime: 'application/json' });
    for (const schema of [{ pattern: 'a' }, { not: { pattern: 'b' } }, { anyOf: [{ pattern: 'b' }, true] }, { oneOf: [{ pattern: 'b' }, { type: 'string' }] }]) {
      const out = run(schema);
      expect(out.outcomes[0]).toEqual({ checkId: 'c', required: true, passed: false, detail: `a pattern met a string over ${MAX_SUBJECT_CHARS} code points` });
      expect(out.inconclusive).toEqual([]);
    }
  });
});
