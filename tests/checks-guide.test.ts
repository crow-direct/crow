import { ed25519 } from '@noble/curves/ed25519';
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { UntrustedData, validateCheck, type JudgmentCheck } from '../packages/judgment/src/index.ts';
import { CHECK_BUDGET, CHECK_TYPES, runChecks } from '../packages/judgment/src/checks/index.ts';
import { MAX_CANONICAL_DEPTH } from '../packages/judgment/src/checks/cost.ts';
import { MAX_COMPILE_STEPS, MAX_PATTERN_CHARS, MAX_REPEAT, MAX_STATES, MAX_SUBJECT_CHARS } from '../packages/judgment/src/checks/safe-regex.ts';
import { MAX_SCHEMA_STATES } from '../packages/judgment/src/checks/json-schema.ts';
import { SERIES_LIMITS } from '../packages/judgment/src/checks/series.ts';
import { SIGNATURE_LIMITS } from '../packages/judgment/src/checks/signature.ts';
import { SIGNATURE_WORK } from '../packages/judgment/src/checks/signature-valid.ts';
// @ts-expect-error -- plain ESM helper without type declarations
import { loadSpec } from '../scripts/spec.mjs';

const root = join(import.meta.dirname, '..');
const page = readFileSync(join(root, 'site/ref/checks.txt'), 'utf8');
const section = (title: string): string => {
  const start = page.indexOf(`\n## ${title}\n`);
  expect(start, title).toBeGreaterThan(0);
  const end = page.indexOf('\n## ', start + 1);
  return page.slice(start + 1, end < 0 ? undefined : end);
};
const jsonIn = (text: string): unknown => JSON.parse(/```json\n([\s\S]*?)\n```/.exec(text)![1]!);
const n = (value: number): string => value.toLocaleString('en-US');

const signature = jsonIn(section('Checking a signature')) as JudgmentCheck;
const data = jsonIn(section('Checking recorded data')) as JudgmentCheck[];
const run = (checks: JudgmentCheck[], delivery: string, mime: 'application/json' | 'text/csv' = 'application/json') =>
  runChecks(checks, { data: UntrustedData.wrap(delivery), mime }).outcomes;

describe('site/ref/checks.txt and the check code', () => {
  it('lists every kind stage 1 runs, and no other', () => {
    const line = page.split('\n').find((l) => l.startsWith('The check types: '))!;
    const listed = [...line.split(' Each takes ')[0]!.matchAll(/`([a-z0-9]+(?:_[a-z0-9]+)+)` \(/g)].map((m) => m[1]!);
    expect([...listed].sort()).toEqual([...CHECK_TYPES].sort());
  });

  it('shows a signature check and three data checks that the schema and the engine accept', () => {
    const { ajv, schemas } = loadSpec();
    const validate = ajv.getSchema(`${schemas.get('commitment')}#/$defs/DeterministicCheck`)!;
    const filled = JSON.parse(JSON.stringify(signature).replace('<64 hex>', 'a'.repeat(64))) as JudgmentCheck;
    expect(data.map((c) => c.type)).toEqual(['equal_lengths', 'monotonic_column', 'passes_through']);
    for (const check of [filled, ...data]) {
      expect(validateCheck(check), check.id).toBeUndefined();
      expect(validate(check), `${check.id}: ${JSON.stringify(validate.errors)}`).toBe(true);
    }
  });

  it('shows data checks that pass a recording through their waypoints and fail a changed one', () => {
    const recording = { t_ms: [0, 16, 32], q1_mdeg: [10000, 20000, 30000], q2_mdeg: [-45000, -30000, -20000] };
    expect(run(data, JSON.stringify({ telemetry: recording })).map((o) => o.passed)).toEqual([true, true, true]);
    const changed = { t_ms: [32, 16, 0], q1_mdeg: [10000, 20000], q2_mdeg: [-45000, -30000] };
    expect(run(data, JSON.stringify({ telemetry: changed })).map((o) => o.detail)).toEqual([
      'series 2 has 2 entries; series 1 has 3',
      'row 2 is lower than row 1',
      'reached 1 of 2 waypoints in order; waypoint 2 is not within tolerance after row 1',
    ]);
  });

  it('states the limits the code holds', () => {
    const limits = section('Pattern and work limits');
    expect(limits).toContain(`${n(MAX_PATTERN_CHARS)} characters; repeat counts up to ${n(MAX_REPEAT)}; compiled, ${n(MAX_STATES)} states and ${n(MAX_COMPILE_STEPS)} compile steps`);
    expect(limits).toContain(`${n(MAX_SCHEMA_STATES)} states together`);
    expect(limits).toContain(`No pattern reads a string over ${n(MAX_SUBJECT_CHARS)} code points`);
    expect(limits).toContain(`\`a pattern met a string over ${MAX_SUBJECT_CHARS} code points\``);
    expect(limits).toContain(`"maxLength": ${MAX_SUBJECT_CHARS}`);
    expect(limits).toContain(`share ${n(CHECK_BUDGET)} work units`);
    const signed = section('Checking a signature');
    expect(signed).toContain(`at most ${n(SIGNATURE_LIMITS.publicKey)} characters, the signature string at most ${SIGNATURE_LIMITS.signature} (DER at most ${SIGNATURE_LIMITS.derBytes} bytes, raw exactly ${SIGNATURE_LIMITS.rawBytes})`);
    expect(signed).toContain(`pointer at most ${SIGNATURE_LIMITS.pointer}`);
    expect(signed).toContain(`${n(SIGNATURE_WORK.perVerification)} per verification`);
    const recorded = section('Checking recorded data');
    expect(recorded).toContain(`name at most ${SERIES_LIMITS.column} characters`);
    expect(recorded).toContain(`\`series\`, 2 to ${SERIES_LIMITS.series}, \`pointer\` only`);
    expect(recorded).toContain(`\`series\`, 1 to ${SERIES_LIMITS.series}, one per axis; \`waypoints\`, 1 to ${n(SERIES_LIMITS.waypoints)}`);
  });

  it('states the nesting cap and its lines as the code writes them', () => {
    const limits = section('Pattern and work limits');
    expect(limits).toContain(`nested deeper than ${n(MAX_CANONICAL_DEPTH)} levels`);
    const nest = (arrays: number, inner = '') => `${'['.repeat(arrays)}${inner}${']'.repeat(arrays)}`;
    const column: JudgmentCheck = { id: 'rows', type: 'row_count_range', required: true, min: 1, max: 1 };
    const unique: JudgmentCheck = { id: 'items', type: 'json_schema', required: true, schema: { uniqueItems: true } };
    const constant: JudgmentCheck = { id: 'pin', type: 'json_schema', required: true, schema: { const: [] } };
    const enumerated: JudgmentCheck = { id: 'one-of', type: 'json_schema', required: true, schema: { enum: [[]] } };
    const cell = (value: string) => run([column], `[{"c":${value}}]`)[0]!;
    expect(cell(nest(MAX_CANONICAL_DEPTH)).passed).toBe(true);
    const cellLine = `JSON row 0 has a cell nested deeper than ${MAX_CANONICAL_DEPTH} levels`;
    expect(cell(nest(MAX_CANONICAL_DEPTH + 1)).detail).toBe(cellLine);
    expect(cell(nest(MAX_CANONICAL_DEPTH, '1')).detail).toBe(cellLine);
    expect(limits).toContain(cellLine.replace('row 0', 'row <n>'));
    const valueLine = `a value is nested deeper than ${MAX_CANONICAL_DEPTH} levels`;
    expect(run([unique], `[${nest(MAX_CANONICAL_DEPTH)}]`)[0]!.passed).toBe(true);
    expect(run([unique], `[${nest(MAX_CANONICAL_DEPTH + 1)}]`)[0]!.detail).toBe(valueLine);
    for (const check of [constant, enumerated]) expect(run([check], nest(MAX_CANONICAL_DEPTH + 1))[0]!.detail, check.id).toBe(valueLine);
    expect(limits).toContain(`\`${valueLine}\``);
  });

  it('states what a delivered file must not hold, with the lines the code writes', () => {
    const rules = section('What a delivered file must not hold');
    const check = (c: object): JudgmentCheck => ({ id: 'c', required: true, ...c }) as JudgmentCheck;
    const schema = (s: object) => check({ type: 'json_schema', schema: s });
    const fingerprint = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const told = (line: string | undefined, [found, written]: [string, string] = ['', '']) => {
      expect(line).toContain(found);
      expect(rules, line).toContain(`\`${line!.replace(found, written)}\``);
    };
    const NAME: [string, string] = ['column id ', 'column <name> '];
    const detail = (c: JudgmentCheck, delivery: string, mime: 'application/json' | 'text/csv' = 'application/json') => run([c], delivery, mime)[0]!.detail;
    const against = (reference: string, delivery: string, mime: 'application/json' | 'text/csv' = 'application/json') => {
      const bytes = new TextEncoder().encode(reference);
      const sha256 = fingerprint(bytes);
      const c = check({ type: 'reference_row_match_min', reference: { uri: `file:///${sha256}`, sha256 }, keyColumn: 'id', minBps: 10_000 });
      return runChecks([c], { data: UntrustedData.wrap(delivery), mime, references: new Map([[sha256, bytes]]) }).outcomes[0]!.detail;
    };

    told(detail(schema({}), '{"id":9007199254740993}'));
    told(against('[{"id":9007199254740993}]', '[{"id":"1"}]'));
    expect(run([schema({ const: 9007199254740991 })], '9007199254740991.4')[0]!.passed).toBe(true);
    expect(detail(schema({ const: 9007199254740992 }), '9007199254740991.5')).toBe(detail(schema({}), '{"id":9007199254740993}'));
    expect(rules).toContain('`9007199254740991.4` is read, as 9007199254740991, and `9007199254740991.5` is refused, because it reads as 9007199254740992');
    told(detail(schema({ properties: { id: { type: 'integer' } } }), '{"id":"9007199254740993"}'));
    expect(run([schema({ properties: { id: { type: 'string' } } })], '{"id":"9007199254740993"}')[0]!.passed).toBe(true);

    const key = ed25519.utils.randomPrivateKey();
    const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(ed25519.getPublicKey(key))]);
    const text = '{"id":9007199254740993}';
    const signed = { key: spki.toString('base64'), msg: text, sig: Buffer.from(ed25519.sign(new TextEncoder().encode(text), key)).toString('base64'), manifest: { id: '9007199254740993' } };
    const bound = check({ type: 'signature_valid', alg: 'ed25519', publicKey: { pointer: '/key', format: 'spki-base64', spkiSha256: fingerprint(spki) }, message: { pointer: '/msg', encoding: 'utf8', jsonEquals: '/manifest' }, signature: { pointer: '/sig', encoding: 'base64', format: 'raw' } });
    told(detail(bound, JSON.stringify(signed)));
    expect(detail(bound, JSON.stringify(signed).replace('"9007199254740993"}}', '9007199254740993}}'))).toBe(detail(schema({}), '{"id":9007199254740993}'));
    for (const line of ['the delivery holds a number too large to read exactly', 'message: holds a number too large to read exactly']) expect(section('Checking a signature')).toContain(`\`${line}\``);

    told(detail(check({ type: 'null_rate_max', column: 'id', maxBps: 0 }), 'id,id\n1,2\n', 'text/csv'), NAME);
    told(against('id,id\n1,1\n', 'id\n1\n', 'text/csv'), NAME);
    told(detail(check({ type: 'monotonic_column', series: { column: 'id' } }), 'id,id\n1,2\n', 'text/csv'));
    told(detail(check({ type: 'passes_through', series: [{ column: 'id' }], waypoints: [[1]], tolerance: 0 }), 'id,id\n1,2\n', 'text/csv'), ['series 1:', 'series N:']);

    told(detail(schema({}), '{"id":1,"id":2}'));
    told(against('[{"id":"1","id":"1"}]', '[{"id":"1"}]'));
    const twice = '{"id":1,"id":2}';
    told(detail(bound, JSON.stringify({ ...signed, msg: twice, sig: Buffer.from(ed25519.sign(new TextEncoder().encode(twice), key)).toString('base64') })));
  });

  it('is right that a pattern that meets a longer string fails the check, and what lets a branch take one', () => {
    const long = 'a'.repeat(MAX_SUBJECT_CHARS + 1);
    const check = (schema: object): JudgmentCheck => ({ id: 'no-word', type: 'json_schema', required: true, schema });
    const outcome = (rule: object) => run([check({ properties: { s: rule } })], JSON.stringify({ s: long }))[0]!;
    const unread = { checkId: 'no-word', required: true, passed: false, detail: `a pattern met a string over ${MAX_SUBJECT_CHARS} code points` };
    for (const rule of [{ not: { pattern: 'secret' } }, { anyOf: [{ pattern: 'secret' }, { type: 'string' }] }, { oneOf: [{ pattern: 'secret' }, { type: 'string' }] }]) {
      expect(outcome(rule), JSON.stringify(rule)).toEqual(unread);
    }
    expect(outcome({ anyOf: [{ pattern: '^b', maxLength: MAX_SUBJECT_CHARS }, { minLength: MAX_SUBJECT_CHARS + 1 }] }).passed).toBe(true);
    expect(run([check({ not: { pattern: 'secret' } })], JSON.stringify('a'.repeat(MAX_SUBJECT_CHARS)))[0]!.passed).toBe(true);
    const column: JudgmentCheck = { id: 'cells', type: 'regex_match_rate_min', required: true, column: 's', pattern: 'a*', minBps: 5000 };
    expect(run([column], JSON.stringify([{ s: long }, { s: 'a' }]))[0]!.detail).toBe('match 1/2');
  });
});
