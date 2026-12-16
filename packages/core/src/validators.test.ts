import { readdirSync, readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { describe, expect, it } from 'vitest';
import { holdbackDomain, requestId, typedDataOf } from './eip712.js';
import { parseCommitment, parseDelivery, parseMessage, readCommitment, readDelivery, UNTRUSTED } from './parse.js';
import { parseSignedVerdict, parseVerdictPost, parseVerdictReceipt, parseVerdictTerms, parseVerdictView, readSignedVerdict, readVerdictPost, readVerdictReceipt, readVerdictTerms, readVerdictView } from './signed-verdict.js';
import { messageTypes, schemaFiles, termsBodiesSource, UNTRUSTED_KEYWORD, validatorsSource } from './validators-codegen.js';
import { plainValidators, signedTimestamp, signedValidators, type SchemaValidator } from './validators.js';

const GENERATED = new URL('./validators.generated.ts', import.meta.url);
const EXAMPLES = new URL('../../../spec/examples/', import.meta.url);

function runtimeCompile(signed: boolean, inlineRefs = false): Map<string, SchemaValidator> {
  const ajv = new Ajv2020.default({ strict: true, allErrors: false, validateSchema: false, inlineRefs, code: { optimize: false } });
  ajv.addKeyword({ keyword: UNTRUSTED, schemaType: 'boolean' });
  if (signed) {
    addFormats.default(ajv, ['uri']);
    ajv.addFormat('date-time', signedTimestamp);
  } else {
    addFormats.default(ajv);
  }
  const schemas = schemaFiles();
  for (const { schema } of schemas) ajv.addSchema(schema);
  return new Map(schemas.map(({ name, schema }) => [name, ajv.getSchema(schema.$id) as SchemaValidator]));
}

type Path = (string | number)[];
const DELETE = Symbol('delete');
const SWAPS: unknown[] = [DELETE, null, 0, -1, 1.5, 2 ** 53, '', 'x', '0x', [], {}, true, '2026-11-06T12:00:00Z', '2026-11-06T12:00:00.500Z', '2026-11-06 12:00:00'];

function paths(value: unknown, at: Path = [], out: Path[] = []): Path[] {
  if (at.length > 0) out.push(at);
  if (Array.isArray(value)) value.forEach((v, i) => paths(v, [...at, i], out));
  else if (value !== null && typeof value === 'object') for (const [k, v] of Object.entries(value)) paths(v, [...at, k], out);
  return out;
}

function swapped(root: unknown, path: Path, swap: unknown): unknown {
  const copy = structuredClone(root);
  let parent = copy as Record<string | number, unknown>;
  for (const k of path.slice(0, -1)) parent = parent[k] as Record<string | number, unknown>;
  const last = path[path.length - 1]!;
  if (swap !== DELETE) parent[last] = structuredClone(swap);
  else if (Array.isArray(parent)) parent.splice(last as number, 1);
  else delete parent[last];
  return copy;
}

function cases(): { schema: string; label: string; value: unknown }[] {
  const out: { schema: string; label: string; value: unknown }[] = [];
  for (const file of readdirSync(EXAMPLES).filter((f) => f.endsWith('.example.json')).sort()) {
    const schema = file.split('.')[0]!;
    const example: unknown = JSON.parse(readFileSync(new URL(file, EXAMPLES), 'utf8'));
    out.push({ schema, label: file, value: example });
    for (const value of [null, 'x', 1, [], {}]) out.push({ schema, label: `${file} as ${JSON.stringify(value)}`, value });
    for (const path of paths(example)) for (const swap of SWAPS) out.push({ schema, label: `${file} /${path.join('/')} = ${swap === DELETE ? '(removed)' : JSON.stringify(swap)}`, value: swapped(example, path, swap) });
    for (const path of [[], ...paths(example)] as Path[]) {
      const copy = structuredClone(example) as Record<string | number, unknown>;
      let at: unknown = copy;
      for (const k of path) at = (at as Record<string | number, unknown>)[k];
      if (at !== null && typeof at === 'object' && !Array.isArray(at)) {
        (at as Record<string, unknown>)['zzExtra'] = 1;
        out.push({ schema, label: `${file} /${path.join('/')} + zzExtra`, value: copy });
      }
    }
  }
  return out;
}

describe('validators.generated.ts', () => {
  it('is what spec/schemas generate today', () => {
    const fresh = readFileSync(GENERATED, 'utf8') === validatorsSource();
    expect(fresh, 'packages/core/src/validators.generated.ts is stale: run node packages/core/scripts/validators.ts').toBe(true);
  });

  it('leaves examples/terms-schema.ts, the client files\' copy of the two terms bodies, at what spec/schemas say today', () => {
    const fresh = readFileSync(new URL('../../../examples/terms-schema.ts', import.meta.url), 'utf8') === termsBodiesSource();
    expect(fresh, 'examples/terms-schema.ts is stale: run node packages/core/scripts/validators.ts').toBe(true);
  });

  it('marks untrusted strings with the keyword parse.ts exports', () => {
    expect(UNTRUSTED_KEYWORD).toBe(UNTRUSTED);
  });

  it('has one validator per schema file in each set', () => {
    const names = schemaFiles()
      .map((s) => s.name)
      .sort();
    const files = (set: Record<string, unknown>) => Object.keys(set).filter((k) => !k.startsWith('messages#') && !k.startsWith('judge-verdict#') && !k.startsWith('signed-verdict#')).sort();
    expect(files(signedValidators)).toEqual(names);
    expect(files(plainValidators)).toEqual(names);
    expect(Object.keys(plainValidators).filter((k) => k.startsWith('judge-verdict#')).sort()).toEqual(['judge-verdict#coded', 'judge-verdict#prose']);
    expect(Object.keys(signedValidators).filter((k) => k.startsWith('signed-verdict#')).sort()).toEqual(['post', 'read', 'receipt', 'terms', 'view'].map((k) => `signed-verdict#${k}`));
    const types = messageTypes(schemaFiles()).map((t) => `messages#${t.type}`).sort();
    expect(types.length).toBeGreaterThan(10);
    expect(Object.keys(signedValidators).filter((k) => k.startsWith('messages#')).sort()).toEqual(types);
    for (const file of readdirSync(EXAMPLES).filter((f) => f.startsWith('messages.') && f.endsWith('.example.json'))) {
      const { type } = JSON.parse(readFileSync(new URL(file, EXAMPLES), 'utf8')) as { type: string };
      expect(types, file).toContain(`messages#${type}`);
    }
  });
});

describe('the precompiled validators', () => {
  const all = cases();
  for (const [set, precompiled, signed] of [['signed', signedValidators, true], ['plain', plainValidators, false]] as const) {
    it(`match the runtime compile on every example and mutation (${set} set)`, () => {
      const oracle = runtimeCompile(signed);
      const inlined = runtimeCompile(signed, true);
      const mismatches: string[] = [];
      let refused = 0;
      for (const c of all) {
        const want = oracle.get(c.schema)!;
        const got = precompiled[c.schema]!;
        const ok = want(c.value);
        if (!ok) refused++;
        const a = JSON.stringify({ ok, errors: want.errors });
        const b = JSON.stringify({ ok: got(c.value), errors: got.errors });
        if (a !== b) mismatches.push(`${c.label}: runtime ${a}, precompiled ${b}`);
        const old = inlined.get(c.schema)!;
        const first = (v: SchemaValidator) => JSON.stringify(v.errors?.[0] ? [v.errors[0].instancePath, v.errors[0].message] : null);
        if (old(c.value) !== ok || first(old) !== first(want)) mismatches.push(`${c.label}: the inlined compile answers ${first(old)}, this one ${first(want)}`);
      }
      expect(mismatches.slice(0, 5)).toEqual([]);
      expect(refused).toBeGreaterThan(all.length / 2);
    });
  }

  it.each([
    ['2026-12-09T10:30:00Z', true],
    ['2026-12-09T10:30:00.0Z', true],
    ['2026-12-09T10:30:00.000Z', true],
    ['2026-12-09T10:30:00+01:00', true],
    ['2026-12-09T10:30:00-00:00', true],
    ['2028-02-29T23:59:59Z', true],
    ['2026-12-31T23:59:59-23:59', true],
    ['9999-12-31T23:59:59Z', true],
    ['2026-02-29T00:00:00Z', false],
    ['2026-02-30T00:00:00.000Z', false],
    ['2026-04-31T00:00:00+02:00', false],
    ['2100-02-29T00:00:00Z', false],
    ['2026-12-32T00:00:00Z', false],
    ['2026-13-01T00:00:00Z', false],
    ['2026-00-10T00:00:00Z', false],
    ['2026-12-09T24:00:00Z', false],
    ['2026-12-09T23:59:60Z', false],
    ['2026-12-09T10:30:00.0001Z', false],
    [`2026-12-09T10:30:00.${'0'.repeat(20)}1Z`, false],
    ['2026-12-09T10:30:00.001Z', false],
    ['2026-12-09t10:30:00z', false],
    ['2026-12-09 10:30:00Z', false],
    ['1969-12-31T23:59:59Z', false],
  ])('signed timestamp %s: %s (crow#1255)', (t, ok) => {
    const request = JSON.parse(readFileSync(new URL('messages.request.example.json', EXAMPLES), 'utf8')) as Record<string, unknown>;
    expect([signedTimestamp(t), parseMessage({ ...request, expiresAt: t }).ok]).toEqual([ok, ok]);
    if (!ok) return;
    expect(Number(typedDataOf({ ...request, expiresAt: t } as never).message['expiresAt'])).toBe(Date.parse(t) / 1000);
  });

  it('still hashes a stored message whose date does not exist, to the second it was signed for (crow#1255)', () => {
    const request = JSON.parse(readFileSync(new URL('messages.request.example.json', EXAMPLES), 'utf8')) as Record<string, unknown>;
    const id = (expiresAt: string) => requestId(holdbackDomain(31337), { ...request, expiresAt } as never);
    expect(id('2026-02-29T00:00:00Z')).toBe(id('2026-03-01T00:00:00Z'));
  });

  const commitment = JSON.parse(readFileSync(new URL('commitment.example.json', EXAMPLES), 'utf8')) as Record<string, unknown> & { timing: Record<string, unknown>; deliverable: Record<string, unknown> };
  const withTime = (fallbackBy: string) => ({ ...commitment, timing: { ...commitment.timing, fallbackBy } });

  it('reads a stored date that does not exist, and gives the message back as it was signed (crow#1255)', () => {
    const stored = withTime('2027-02-29T00:00:00Z');
    expect(parseCommitment(stored).ok).toBe(false);
    expect(readCommitment(stored)).toEqual({ ok: true, value: stored });
    for (const bad of ['2027-02-32T00:00:00Z', '2027-02-28T00:00:00.5Z', '2027-02-28', '1969-12-31T00:00:00Z']) expect(readCommitment(withTime(bad)).ok, bad).toBe(false);
    expect(readCommitment({ ...stored, extra: 1 }).ok).toBe(false);
  });

  it('attack.stored-reader-skips-a-limit: a stored message meets every other rule of the schema (crow#1255)', () => {
    const description = `2027-03-01T00:00:00.${'0'.repeat(5_000)}Z`;
    for (const read of [parseCommitment, readCommitment]) expect(read({ ...commitment, deliverable: { ...commitment.deliverable, description } }).ok).toBe(false);
  });

  it('attack.last-second-of-9999: a stored message is read whenever a new one is taken (crow#1255)', () => {
    for (const read of [parseCommitment, readCommitment]) expect(read(withTime('9999-12-31T23:59:59-00:01')).ok).toBe(true);
  });

  it.each([
    ['delivery', 'delivery.example.json', parseDelivery, readDelivery],
    ['signed verdict request', null, parseVerdictPost, readVerdictPost],
    ['verdict terms', null, parseVerdictTerms, readVerdictTerms],
    ['verdict receipt', null, parseVerdictReceipt, readVerdictReceipt],
    ['verdict view', null, parseVerdictView, readVerdictView],
    ['signed verdict', null, parseSignedVerdict, readSignedVerdict],
  ])('a stored %s has a reader of its own, with the same schema (crow#1255)', (_name, example, parse, read) => {
    expect(read).not.toBe(parse);
    expect(read({})).toEqual(parse({}));
    if (example === null) return;
    const d = { ...(JSON.parse(readFileSync(new URL(example, EXAMPLES), 'utf8')) as object), submittedAt: '2026-02-30T00:00:00Z' };
    expect([parse(d).ok, read(d).ok]).toEqual([false, true]);
  });

  it('read date-time differently in the two sets, as before', () => {
    const t = '2026-11-06T12:00:00.500Z';
    expect(signedTimestamp(t)).toBe(false);
    const record = JSON.parse(readFileSync(new URL('event.example.json', EXAMPLES), 'utf8')) as { at?: string };
    expect(typeof record.at).toBe('string');
    expect(plainValidators.event!({ ...record, at: t })).toBe(true);
    expect(signedValidators.event!({ ...record, at: t })).toBe(false);
  });
});
