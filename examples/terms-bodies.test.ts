import { readFileSync } from 'node:fs';
import { parseCommitment } from '@holdback/core';
import { describe, expect, it } from 'vitest';
import { TERMS_DEFS } from './terms-schema.ts';
import { bodiesProblem } from './verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const example = (name: string): J => JSON.parse(readFileSync(new URL(`../spec/examples/${name}`, import.meta.url), 'utf8'));
const BASE = example('commitment.example.json');
const SIGNATURE = example('commitment.signature-valid.example.json').acceptance.deterministicChecks.find((c: J) => c.type === 'signature_valid');
const HASH = `sha256:${'ab'.repeat(32)}`;
const CHECKS: J[] = [
  { id: 'cols', type: 'csv_columns_exact', required: true, columns: ['a', 'b'] },
  { id: 'rows', type: 'row_count_range', required: true, min: 1, max: 9 },
  { id: 'key', type: 'unique_key', required: true, columns: ['a'] },
  { id: 'nulls', type: 'null_rate_max', required: false, column: 'a', maxBps: 10 },
  { id: 'regex', type: 'regex_match_rate_min', required: true, column: 'a', pattern: '^x$', minBps: 9000 },
  { id: 'date', type: 'iso8601_date_column', required: true, column: 'a' },
  { id: 'schema', type: 'json_schema', required: true, schema: { type: 'object', properties: { price: { token: 'tUSD', amount: '1' } } } },
  { id: 'price', type: 'json_schema', required: true, schema: { type: 'object', properties: { price: { type: 'object', properties: { token: { type: 'string' }, amount: { type: 'string' } } } } } },
  { id: 'ref', type: 'reference_row_match_min', required: true, reference: { uri: 'https://files.example/a?b=1#c', sha256: HASH }, keyColumn: 'a', minBps: 9500 },
  { id: 'hidden', type: 'hidden_characters_max', required: true, max: { tag: 0, bidi: 0, total: 3 } },
  { id: 'path', type: 'passes_through', required: true, series: [{ column: 'x' }, { pointer: '/track/y' }], waypoints: [[0, 1], [5, 6]], tolerance: 1 },
  { id: 'steps', type: 'monotonic_column', required: true, series: { column: 'a' }, minStep: 0, maxStep: 5 },
  { id: 'lengths', type: 'equal_lengths', required: true, series: [{ pointer: '/a' }, { pointer: '/b' }] },
  { id: 'files', type: 'files_present', required: true, list: '/files', stores: ['https://files.example/a/'], maxBytes: 100, maxFiles: 3 },
  SIGNATURE,
];
const BODIES = {
  deliverable: { kind: 'dataset', description: 'a list', format: 'text/csv', inputs: [{ uri: 'ipfs://bafy/a', sha256: HASH }], notes: 'n', salt: `0x${'01'.repeat(32)}`, sellerEncryptionPublicKey: 'A'.repeat(43) },
  acceptance: { deterministicChecks: CHECKS, rubric: { criteria: [{ id: 'fit', description: 'fits', weight: 10000, anchors: { 0: 'no', 2: 'some', 4: 'yes' } }], passThreshold: 300 }, sealedChecks: { count: 1, commitment: `0x${'02'.repeat(32)}`, weightBps: 100 }, salt: `0x${'03'.repeat(32)}` },
};
const apiTakes = (bodies: J): boolean => parseCommitment(JSON.parse(JSON.stringify({ ...BASE, disclosure: { level: 'public' }, deliverable: bodies.deliverable, acceptance: bodies.acceptance }))).ok;

const GONE = Symbol('gone');
const SWAPS: unknown[] = [GONE, null, 0, -1, 1.5, 10_001, 2 ** 53, '', 'x', 'UPPER', 'a b', 'x'.repeat(5000), 'http://[::1', 'urn:x', '/path', '\u{1f426}'.repeat(128), '\u{1f426}'.repeat(129), [], {}, true, `0x${'Ab'.repeat(20)}`, '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045', { token: 'tUSD', amount: '01' }, { token: 'tUSD', amount: '9'.repeat(78) }, { token: '', amount: '1' }, 'rows', 'ed25519', 'raw', 'made_up_kind'];
type Path = Array<string | number>;
const paths = (v: J, at: Path = []): Path[] => (v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [[...at, Array.isArray(v) ? Number(k) : k], ...paths(x, [...at, Array.isArray(v) ? Number(k) : k])]) : []);
const changed = (path: Path, edit: (parent: J, key: string | number) => void): J => {
  const copy = structuredClone(BODIES) as J;
  edit(path.slice(0, -1).reduce((o: J, k) => o[k], copy), path.at(-1)!);
  return copy;
};

describe('bodiesProblem: the client files check the bodies only the parties and the adjudicators can read', () => {
  it('covers one check of every kind the schema has', () => {
    expect([...new Set(CHECKS.map((c) => c.type))].sort()).toEqual((TERMS_DEFS as J).DeterministicCheck.oneOf.map((x: J) => x.properties.type.const).sort());
  });

  it('takes and refuses the same bodies as the API, over every field removed, added or replaced', () => {
    expect([bodiesProblem(BODIES), apiTakes(BODIES)]).toEqual([null, true]);
    const differ: string[] = [];
    let refused = 0, taken = 0;
    const compare = (label: string, bodies: J) => {
      const [mine, api] = [bodiesProblem(bodies) === null, apiTakes(bodies)];
      if (mine !== api) differ.push(`${label}: the client files ${mine ? 'take' : 'refuse'} it, the API ${api ? 'takes' : 'refuses'} it`);
      if (api) taken++;
      else refused++;
    };
    for (const path of paths(BODIES)) {
      for (const swap of SWAPS) compare(`/${path.join('/')} = ${String(JSON.stringify(swap) ?? 'gone').slice(0, 60)}`, changed(path, (o, k) => void (swap !== GONE ? (o[k] = swap) : Array.isArray(o) ? o.splice(k as number, 1) : delete o[k])));
      compare(`/${path.join('/')} + extra`, changed(path, (o, k) => void (o[k] && typeof o[k] === 'object' && (Array.isArray(o[k]) ? o[k].push(o[k][0]) : (o[k].extra = 1)))));
    }
    for (const n of [12, 13, 20, 21]) {
      compare(`${n} checks`, { ...BODIES, acceptance: { ...BODIES.acceptance, deterministicChecks: Array.from({ length: n }, (_, i) => ({ ...CHECKS[0], id: `c${i}` })) } });
      compare(`${n} criteria`, { ...BODIES, acceptance: { ...BODIES.acceptance, rubric: { ...BODIES.acceptance.rubric, criteria: Array.from({ length: n }, (_, i) => ({ ...BODIES.acceptance.rubric.criteria[0], id: `c${i}` })) } } });
    }
    expect(differ).toEqual([]);
    expect(refused).toBeGreaterThan(1000);
    expect(taken).toBeGreaterThan(100);
  });

  const priced = (schema: J) => ({ ...BODIES, acceptance: { ...BODIES.acceptance, deterministicChecks: [{ id: 's', type: 'json_schema', required: true, schema }] } });
  it.each([
    ['a description of a price', { properties: { token: { type: 'string' }, amount: { type: 'string' } } }, true],
    ['an example amount that is no base-units number', { default: { token: 'USD', amount: '12.50' } }, true],
    ['an inexact integer', { properties: { token: {}, amount: { maximum: 2 ** 53 } } }, false],
    ['an address with a bad checksum', { properties: { token: { const: `0x${'Ab'.repeat(20)}` }, amount: {} } }, false],
  ])('in the schema of a json_schema check, %s: taken %s (crow#1212)', (_name, schema, taken) => {
    expect([bodiesProblem(priced(schema)) === null, apiTakes(priced(schema))]).toEqual([taken, taken]);
  });

  it('still refuses a bad price beside such a check (crow#1212)', () => {
    const acceptance = priced({ properties: { token: {}, amount: {} } }).acceptance;
    const terms = { ...BASE, acceptance };
    expect(parseCommitment(terms).ok).toBe(true);
    for (const amount of ['01', '-1', '1.5', '9'.repeat(78)]) expect(parseCommitment({ ...terms, price: { ...BASE.price, amount } }).ok, amount).toBe(false);
  });

  it.each([
    ['a missing field', { acceptance: { ...BODIES.acceptance, deterministicChecks: [{ id: 'rows', type: 'row_count_range', required: true, min: 1 }] } }, '/acceptance/deterministicChecks/0 must have the property max'],
    ['a field of another check kind', { acceptance: { ...BODIES.acceptance, deterministicChecks: [CHECKS[0], { ...CHECKS[1], columns: ['a'] }] } }, '/acceptance/deterministicChecks/1 must not have the property "columns"'],
    ['a check kind nobody runs', { acceptance: { ...BODIES.acceptance, deterministicChecks: [{ id: 'x', type: 'made_up', required: true }] } }, /^\/acceptance\/deterministicChecks\/0\/type must be one of csv_columns_exact, /],
    ['two checks with one id', { acceptance: { ...BODIES.acceptance, deterministicChecks: [CHECKS[0], CHECKS[0]] } }, '/acceptance/deterministicChecks uses the id cols for more than one check'],
    ['no rubric', { acceptance: { deterministicChecks: [], rubric: undefined } }, '/acceptance must have the property rubric'],
    ['no deliverable', { deliverable: undefined }, '/ must have the property deliverable'],
  ])('names the field and the reason for %s', (_name, over, want) => {
    const said = bodiesProblem({ ...BODIES, ...over });
    if (typeof want === 'string') expect(said).toBe(want);
    else expect(said).toMatch(want);
  });
});
