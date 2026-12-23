import { ed25519 } from '@noble/curves/ed25519';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { sha256, utf8 } from '../_helpers.js';
import { stageOne } from '../pipeline.js';
import type { JudgmentCheck } from '../terms.js';
import { UntrustedData } from '../untrusted.js';
import { runChecks, type CheckOutcome } from './index.js';
import { jsonDelivery, NUMBER_TOO_LARGE, REPEATED_KEY } from './signature-valid.js';

type Mime = 'text/csv' | 'application/json';
const one = (check: Record<string, unknown>, text: string, mime: Mime = 'application/json', references?: Map<string, Uint8Array>): CheckOutcome =>
  runChecks([{ id: 'c', required: true, ...check } as JudgmentCheck], { data: UntrustedData.wrap(text), mime, ...(references ? { references } : {}) }).outcomes[0]!;
const referenceCheck = (reference: string, keyColumn: string): [Record<string, unknown>, Map<string, Uint8Array>] => {
  const hash = sha256(utf8(reference));
  return [{ type: 'reference_row_match_min', reference: { uri: `file:///${hash}`, sha256: hash }, keyColumn, minBps: 10_000 }, new Map([[hash, utf8(reference)]])];
};
const unread = { passed: false, detail: NUMBER_TOO_LARGE };
const MAX = Number.MAX_SAFE_INTEGER;

const key = ed25519.utils.randomPrivateKey();
const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(ed25519.getPublicKey(key))]);
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const signature = (jsonEquals?: string) => ({
  type: 'signature_valid',
  alg: 'ed25519',
  publicKey: { pointer: '/key', format: 'spki-base64', spkiSha256: sha256(spki) },
  message: { pointer: '/msg', encoding: 'utf8', ...(jsonEquals === undefined ? {} : { jsonEquals }) },
  signature: { pointer: '/sig', encoding: 'base64', format: 'raw' },
});
const signedDelivery = (text: string, rest: string) => `{"key":"${b64(spki)}","msg":${JSON.stringify(text)},"sig":"${b64(ed25519.sign(utf8(text), key))}",${rest}}`;

describe('VJ-14: a JSON number beyond the safe integer range is not read', () => {
  it('const does not accept a different integer (9007199254740992 for 9007199254740993)', () => {
    const schema = JSON.parse('{"const":9007199254740993}') as unknown;
    expect(one({ type: 'json_schema', schema }, '9007199254740992')).toMatchObject(unread);
  });

  it('enum does not accept a different 19-digit id', () => {
    const schema = JSON.parse('{"properties":{"id":{"enum":[1234567890123456789]}}}') as unknown;
    expect(one({ type: 'json_schema', schema }, '{"id":1234567890123456700}')).toMatchObject(unread);
  });

  it('maximum does not accept a number one above it', () => {
    const schema = JSON.parse('{"maximum":9007199254740992}') as unknown;
    expect(one({ type: 'json_schema', schema }, '9007199254740993')).toMatchObject(unread);
  });

  it('unique_key does not call two different 19-digit ids a duplicate', () => {
    const out = one({ type: 'unique_key', columns: ['id'] }, '[{"id":1234567890123456789},{"id":1234567890123456790}]');
    expect(out.detail ?? '').not.toMatch(/duplicate/);
    expect(out).toMatchObject(unread);
  });

  it('reference_row_match_min does not match a row whose 19-digit key differs from the reference', () => {
    const [check, references] = referenceCheck('[{"id":1234567890123456789,"v":"x"}]', 'id');
    expect(one(check, '[{"id":1234567890123456700,"v":"x"}]', 'application/json', references)).toMatchObject(unread);
    expect(one(check, '[{"id":"1234567890123456700","v":"x"}]', 'application/json', references)).toMatchObject({ passed: false, detail: 'reference: the reference file holds a number too large to read exactly' });
  });

  it('names the reference file when the reference file holds the number, and the delivery when the delivery does', () => {
    const delivered = '[{"id":"1","v":"x"}]';
    const [large, withLarge] = referenceCheck('[{"id":"1","v":"x","meta":{"ns":1734825600000000000}}]', 'id');
    expect(one(large, delivered, 'application/json', withLarge)).toEqual({ checkId: 'c', required: true, passed: false, detail: 'reference: the reference file holds a number too large to read exactly' });
    const [both, withBoth] = referenceCheck('[{"id":1234567890123456789,"v":"y","v":"x"}]', 'id');
    expect(one(both, delivered, 'application/json', withBoth)).toMatchObject({ passed: false, detail: 'reference: the reference file repeats a key, so it has more than one reading' });
    const [sound, withSound] = referenceCheck(delivered, 'id');
    expect(one(sound, '[{"id":"1","v":"x","n":1234567890123456789}]', 'application/json', withSound).detail).toBe(NUMBER_TOO_LARGE);
    expect(one(sound, '[{"id":"1","v":"y","v":"x"}]', 'application/json', withSound).detail).toBe(REPEATED_KEY);
    expect(one(sound, delivered, 'application/json', withSound)).toMatchObject({ passed: true, detail: 'reference match 1/1' });
  });

  it.each([
    ['a fraction of zero', '9007199254740993.0', '{"maximum":9007199254740992}'],
    ['an exponent of zero', '9007199254740993e0', '{"maximum":9007199254740992}'],
    ['a decimal exponent', '9.007199254740992e15', '{"const":9007199254740993}'],
    ['a fraction that rounds up to 2^53', '9007199254740991.5', '{"const":9007199254740992}'],
    ['a negative sign', '-9007199254740993', '{"minimum":-9007199254740992}'],
    ['an exponent beyond every double', '1e999', '{"type":"number"}'],
  ])('a schema does not accept such a number written with %s', (_name, text, schema) => {
    expect(one({ type: 'json_schema', schema: JSON.parse(schema) as unknown }, text)).toMatchObject(unread);
  });

  it('cannot meet terms that type a 64-bit id as a number: the number is refused and the string fails the type', () => {
    const typed = (type: string) => ({ type: 'json_schema', schema: { type: 'object', required: ['id'], properties: { id: { type } } } });
    expect(one(typed('integer'), '{"id":1234567890123456789}')).toMatchObject(unread);
    expect(one(typed('integer'), '{"id":"1234567890123456789"}')).toMatchObject({ passed: false, detail: 'schema: /id: expected integer' });
    expect(one(typed('number'), '{"id":"1234567890123456789"}')).toMatchObject({ passed: false, detail: 'schema: /id: expected number' });
    expect(one(typed('string'), '{"id":"1234567890123456789"}')).toEqual({ checkId: 'c', required: true, passed: true });
  });

  it('regex_match_rate_min does not match the rounded digits of a different number', () => {
    expect(one({ type: 'regex_match_rate_min', column: 'id', pattern: '1234567890123456800', minBps: 10_000 }, '[{"id":1234567890123456789}]')).toMatchObject(unread);
  });

  const ELSEWHERE = '[{"id":1,"day":"2024-01-02","meta":{"trace":[{"ns":1734825600000000000}]}},{"id":2,"day":null,"meta":null}]';

  it('refuses the number wherever it sits, for each check that compares what a JSON number holds', () => {
    expect(one({ type: 'json_schema', schema: { type: 'array' } }, ELSEWHERE)).toMatchObject(unread);
    expect(one({ type: 'unique_key', columns: ['id'] }, ELSEWHERE)).toMatchObject(unread);
    expect(one({ type: 'regex_match_rate_min', column: 'id', pattern: '[0-9]', minBps: 10_000 }, ELSEWHERE)).toMatchObject(unread);
    const [check, references] = referenceCheck('[{"id":1,"day":"2024-01-02","meta":null}]', 'id');
    expect(one(check, ELSEWHERE, 'application/json', references)).toMatchObject(unread);
  });

  it('leaves the checks that compare no number reading that delivery as before', () => {
    const doc = '{"rows":[1,2],"big":[1,9007199254740993],"k":"","m":"","s":""}';
    expect(jsonDelivery(doc)).toEqual({ ok: true, value: JSON.parse(doc) });
    expect(one({ type: 'row_count_range', min: 2, max: 2 }, ELSEWHERE)).toMatchObject({ passed: true, detail: '2 rows' });
    expect(one({ type: 'null_rate_max', column: 'day', maxBps: 5000 }, ELSEWHERE)).toMatchObject({ passed: true, detail: 'null 1/2' });
    expect(one({ type: 'iso8601_date_column', column: 'day' }, ELSEWHERE)).toMatchObject({ passed: true });
    expect(one({ type: 'monotonic_column', series: { column: 'id' }, minStep: 1 }, ELSEWHERE)).toMatchObject({ passed: true, detail: '2 rows in order' });
    expect(one({ type: 'monotonic_column', series: { column: 'id' } }, '[{"id":9007199254740992}]')).toMatchObject({ passed: false, detail: 'series: row 1 is not an integer' });
    expect(one({ type: 'monotonic_column', series: { pointer: '/rows' } }, doc)).toMatchObject({ passed: true, detail: '2 rows in order' });
    expect(one({ type: 'monotonic_column', series: { pointer: '/big' } }, doc)).toMatchObject({ passed: false, detail: 'series: row 2 is not an integer' });
    expect(one({ type: 'equal_lengths', series: [{ pointer: '/rows' }, { pointer: '/big' }] }, doc).passed).toBe(true);
    expect(one({ type: 'passes_through', series: [{ pointer: '/big' }], waypoints: [[1]], tolerance: 0 }, doc)).toMatchObject({ passed: false, detail: 'series 1: row 2 is not an integer' });
    expect(one({ type: 'signature_valid', alg: 'ed25519', publicKey: { pointer: '/k', format: 'spki-base64', spkiSha256: `sha256:${'0'.repeat(64)}` }, message: { pointer: '/m', encoding: 'utf8' }, signature: { pointer: '/s', encoding: 'base64', format: 'raw' } }, doc).detail).toBe('publicKey: fingerprint differs from the terms');
  });

  it('is not accepted at stage one with an empty rubric', () => {
    const acceptance = { deterministicChecks: [{ id: 'cap', type: 'json_schema', required: true, schema: JSON.parse('{"maximum":9007199254740992}') as unknown } as JudgmentCheck], rubric: { criteria: [], passThreshold: 0 } };
    expect(stageOne({ raw: UntrustedData.wrap('9007199254740993'), mime: 'application/json' }, acceptance).next).toBe('reject');
    expect(stageOne({ raw: UntrustedData.wrap('9007199254740991'), mime: 'application/json' }, acceptance).next).toBe('accept');
  });

  it('names a repeated key first when a delivery has both faults', () => {
    expect(one({ type: 'unique_key', columns: ['a'] }, '[{"a":9007199254740993,"a":1}]').detail).toBe(REPEATED_KEY);
    expect(one({ type: 'json_schema', schema: {} }, '{"a":1,"a":9007199254740993}').detail).toBe(REPEATED_KEY);
  });
});

describe('VJ-14: signature_valid with jsonEquals compares no rounded number', () => {
  const ROUNDED = signedDelivery('{"order":9007199254740993}', '"manifest":{"order":9007199254740992}');

  it('does not accept a signed 9007199254740993 for the 9007199254740992 the delivery holds', () => {
    expect(one(signature('/manifest'), ROUNDED)).toMatchObject(unread);
  });

  it('refuses the number wherever the delivery holds it', () => {
    expect(one(signature('/manifest'), signedDelivery('{"order":1}', '"manifest":{"order":1},"trace":[{"ns":1734825600000000000}]'))).toMatchObject(unread);
  });

  it('names the signed text when only the signed text holds the number', () => {
    const asString = signedDelivery('{"order":9007199254740993}', '"manifest":{"order":"9007199254740993"}');
    expect(one(signature('/manifest'), asString)).toMatchObject({ passed: false, detail: 'message: holds a number too large to read exactly' });
    expect(one(signature('/manifest'), signedDelivery('[1e999]', '"manifest":[1]'))).toMatchObject({ passed: false, detail: 'message: holds a number too large to read exactly' });
  });

  it('passes the same number sent as a string on both sides', () => {
    expect(one(signature('/manifest'), signedDelivery('{"order":"9007199254740993"}', '"manifest":{"order":"9007199254740993"}'))).toEqual({ checkId: 'c', required: true, passed: true });
    expect(one(signature('/manifest'), signedDelivery('{"order":"9007199254740993"}', '"manifest":{"order":"9007199254740992"}'))).toMatchObject({ passed: false, detail: 'message: differs from the value at jsonEquals' });
  });

  it('reads numbers inside the range as before, the largest safe integer and a respelled decimal included', () => {
    const inside = signedDelivery('{"order":9007199254740991,"lat":52.50,"low":-9007199254740991}', '"manifest":{"low":-9007199254740991.0,"lat":5.25e1,"order":9007199254740991}');
    expect(one(signature('/manifest'), inside)).toEqual({ checkId: 'c', required: true, passed: true });
    expect(one(signature('/manifest'), signedDelivery('{"order":2}', '"manifest":{"order":3}'))).toMatchObject({ passed: false, detail: 'message: differs from the value at jsonEquals' });
  });

  it('reads signature_valid without jsonEquals as before: it parses no signed text and compares no number', () => {
    expect(one(signature(), ROUNDED)).toEqual({ checkId: 'c', required: true, passed: true });
    expect(one(signature(), signedDelivery('[1e999]', '"trace":[{"ns":1734825600000000000}]'))).toEqual({ checkId: 'c', required: true, passed: true });
  });

  it('names a repeated key first, then the number, then the steps of the signature', () => {
    expect(one(signature('/manifest'), signedDelivery('{"order":1}', '"manifest":{"order":1},"a":9007199254740993,"a":1')).detail).toBe(REPEATED_KEY);
    expect(one(signature('/absent'), ROUNDED).detail).toBe(NUMBER_TOO_LARGE);
    expect(one(signature('/manifest'), signedDelivery('{"a":9007199254740993,"a":1}', '"manifest":{"a":1}')).detail).toBe('message: the signed message repeats a key, so it has more than one reading');
    expect(one({ ...signature('/manifest'), publicKey: { pointer: '/absent', format: 'spki-base64', spkiSha256: sha256(spki) } }, ROUNDED).detail).toBe(NUMBER_TOO_LARGE);
  });
});

describe('VJ-14: a JSON delivery inside the safe range reads exactly as before', () => {
  it.each([
    ['the largest safe integer', String(MAX), MAX],
    ['the smallest safe integer', String(-MAX), -MAX],
    ['the largest safe integer with a fraction of zero', `${MAX}.0`, MAX],
    ['a fraction that rounds down to the largest safe integer', '9007199254740991.4', MAX],
    ['a decimal of 17 significant digits', '0.10000000000000001', 0.1],
    ['a small number with an exponent', '1e-400', 0],
    ['digits beyond the range inside a string', '"1234567890123456789"', '1234567890123456789'],
    ['digits beyond the range inside a key', '{"1234567890123456789":1}', { '1234567890123456789': 1 }],
    ['an escaped quote before such digits in a string', '["\\"",":1234567890123456789,\\"",2]', ['"', ':1234567890123456789,"', 2]],
  ])('reads %s', (_name, text, value) => {
    expect(jsonDelivery(text)).toEqual({ ok: true, value });
    expect(one({ type: 'json_schema', schema: { const: value } }, text).passed).toBe(true);
  });

  it('keeps comparing the same number spelled two ways as one number (1, 1.0, 1e0)', () => {
    expect(one({ type: 'json_schema', schema: { const: 1 } }, '1.0').passed).toBe(true);
    expect(one({ type: 'json_schema', schema: { uniqueItems: true } }, '[1,1.0,1e0]')).toMatchObject({ passed: false, detail: 'schema: items not unique' });
  });

  it('still reads a decimal as its nearest double: 0.1 and 0.10000000000000001 stay one item', () => {
    expect(one({ type: 'json_schema', schema: { uniqueItems: true } }, '[0.1,0.10000000000000001]')).toMatchObject({ passed: false, detail: 'schema: items not unique' });
    expect(one({ type: 'json_schema', schema: { const: 0.1 } }, '0.10000000000000001').passed).toBe(true);
  });

  it('keeps the ids of a CSV as text, digit for digit', () => {
    const [check, references] = referenceCheck('id,v\n1234567890123456789,x\n', 'id');
    expect(one(check, 'id,v\n1234567890123456700,x\n', 'text/csv', references)).toMatchObject({ passed: false, detail: 'reference match 0/1 below 10000 bps' });
    expect(one(check, 'id,v\n1234567890123456789,x\n', 'text/csv', references)).toMatchObject({ passed: true, detail: 'reference match 1/1' });
    expect(one({ type: 'unique_key', columns: ['id'] }, 'id\n1234567890123456789\n1234567890123456790\n', 'text/csv').passed).toBe(true);
  });

  const inside = fc.letrec<{ value: unknown }>((tie) => ({
    value: fc.oneof(
      { depthSize: 'small', withCrossShrink: true },
      fc.oneof(fc.boolean(), fc.constant(null), fc.string(), fc.maxSafeInteger(), fc.double({ min: -MAX, max: MAX, noNaN: true })),
      fc.array(tie('value'), { maxLength: 4 }),
      fc.dictionary(fc.string(), tie('value'), { maxKeys: 4 }),
    ),
  })).value;
  const outside = fc.oneof(
    fc.bigInt({ min: BigInt(MAX) + 1n, max: 10n ** 30n }).map(String),
    fc.bigInt({ min: BigInt(MAX) + 1n, max: 10n ** 30n }).map((n) => `-${n}`),
    fc.bigInt({ min: BigInt(MAX) + 1n, max: 10n ** 30n }).map((n) => `${n}.0`),
    fc.double({ min: 2 ** 53, max: Number.MAX_VALUE, noNaN: true }).map((n) => JSON.stringify(n)),
  );

  it('reads every document whose numbers are inside the range exactly as JSON.parse does (property)', () => {
    fc.assert(
      fc.property(inside, fc.constantFrom(0, 2), (value, indent) => {
        const text = JSON.stringify(value, null, indent);
        const parsed = JSON.parse(text) as unknown;
        expect(jsonDelivery(text)).toEqual({ ok: true, value: parsed });
        expect(one({ type: 'json_schema', schema: { const: parsed } }, text)).toEqual({ checkId: 'c', required: true, passed: true });
      }),
      { seed: 14, numRuns: 1000 },
    );
  });

  it('signature_valid with jsonEquals passes every signed value inside the range, as before (property)', () => {
    fc.assert(
      fc.property(inside, (value) => {
        const text = JSON.stringify(value);
        expect(one(signature('/manifest'), signedDelivery(text, `"manifest":${text}`))).toEqual({ checkId: 'c', required: true, passed: true });
      }),
      { seed: 14, numRuns: 200 },
    );
  });

  it('signature_valid with jsonEquals refuses every signed value once it holds one number outside the range (property)', () => {
    fc.assert(
      fc.property(inside, outside, (value, literal) => {
        const text = `[${literal},${JSON.stringify(value)}]`;
        expect(one(signature('/manifest'), signedDelivery(text, `"manifest":${text}`))).toMatchObject(unread);
        expect(one(signature('/manifest'), signedDelivery(text, '"manifest":"as a string"'))).toMatchObject({ passed: false, detail: 'message: holds a number too large to read exactly' });
        expect(one(signature(), signedDelivery(text, `"manifest":${text}`))).toEqual({ checkId: 'c', required: true, passed: true });
      }),
      { seed: 14, numRuns: 200 },
    );
  });

  it('refuses every such document once one number outside the range is put in it (property)', () => {
    fc.assert(
      fc.property(inside, outside, fc.constantFrom(0, 1, 2), (value, literal, place) => {
        const text = JSON.stringify(value);
        const withIt = [`[${literal},${text}]`, `{"a":${text},"b":{"c":[${literal}]}}`, `{"a":${text},"b":${literal}}`][place]!;
        expect(one({ type: 'json_schema', schema: {} }, withIt)).toMatchObject(unread);
        expect(jsonDelivery(withIt)).toEqual({ ok: true, value: JSON.parse(withIt) });
      }),
      { seed: 14, numRuns: 1000 },
    );
  });

  it('gives the same outcomes as before for tables of safe integers (property)', () => {
    const row = fc.record({ id: fc.maxSafeInteger(), n: fc.integer({ min: -1000, max: 1000 }) });
    fc.assert(
      fc.property(fc.array(row, { minLength: 1, maxLength: 8 }), (rows) => {
        const ids = rows.map((r) => r.id);
        const unique = new Set(ids).size === ids.length;
        const text = JSON.stringify(rows);
        expect(one({ type: 'unique_key', columns: ['id'] }, text).passed).toBe(unique);
        expect(one({ type: 'row_count_range', min: 1, max: 8 }, text)).toEqual({ checkId: 'c', required: true, passed: true, detail: `${rows.length} rows` });
        expect(one({ type: 'json_schema', schema: { items: { properties: { id: { enum: ids }, n: { minimum: -1000, maximum: 1000 } } } } }, text).passed).toBe(true);
        expect(one({ type: 'json_schema', schema: { items: { properties: { id: { const: ids[0] } } } } }, text).passed).toBe(ids.every((i) => i === ids[0]));
        expect(one({ type: 'monotonic_column', series: { column: 'n' } }, text).passed).toBe(rows.every((r, i) => i === 0 || rows[i - 1]!.n <= r.n));
        const [check, references] = referenceCheck(text, 'id');
        if (unique) expect(one(check, text, 'application/json', references)).toMatchObject({ passed: true, detail: `reference match ${rows.length}/${rows.length}` });
      }),
      { seed: 14, numRuns: 300 },
    );
  });
});

describe('VJ-14: a column name that appears more than once is not read by name', () => {
  const TWICE = 'id,email,email\n1,ada@example.com,NOT-AN-EMAIL\n2,bob@example.com,NOT-AN-EMAIL\n';
  const twice = (name: string) => ({ passed: false, detail: `column ${name} appears more than once` });

  it('regex_match_rate_min does not pass on the first of two columns with one name', () => {
    expect(one({ type: 'regex_match_rate_min', column: 'email', pattern: '[a-z]+@[a-z]+\\.com', minBps: 10_000 }, TWICE, 'text/csv')).toMatchObject(twice('email'));
  });

  it('unique_key does not pass on the first of two columns with one name', () => {
    expect(one({ type: 'unique_key', columns: ['id'] }, 'id,id\n1,7\n2,7\n', 'text/csv')).toMatchObject(twice('id'));
    expect(one({ type: 'unique_key', columns: ['a', 'id'] }, 'a,id,id\n1,1,7\n2,2,7\n', 'text/csv')).toMatchObject(twice('id'));
  });

  it('null_rate_max and iso8601_date_column do not pass on the first of two columns with one name', () => {
    expect(one({ type: 'null_rate_max', column: 'd', maxBps: 0 }, 'd,d\n2024-01-02,\n', 'text/csv')).toMatchObject(twice('d'));
    expect(one({ type: 'iso8601_date_column', column: 'd' }, 'd,d\n2024-01-02,tomorrow\n', 'text/csv')).toMatchObject(twice('d'));
  });

  it('reference_row_match_min does not pass on the first of two key columns with one name', () => {
    const [check, references] = referenceCheck('k,v\n1,x\n', 'k');
    expect(one(check, 'k,v,k,v\n1,x,2,y\n', 'text/csv', references)).toMatchObject(twice('k'));
  });

  it('reference_row_match_min does not compare the first of two value columns with one name', () => {
    const [check, references] = referenceCheck('k,v\n1,x\n', 'k');
    expect(one(check, 'k,v,v\n1,x,y\n', 'text/csv', references)).toMatchObject(twice('v'));
    expect(one(check, 'k,v,w,w\n1,x,y,z\n', 'text/csv', references)).toMatchObject({ passed: true, detail: 'reference match 1/1' });
  });

  it('reference_row_match_min refuses a reference whose own header repeats a name', () => {
    const [byKey, keyed] = referenceCheck('k,k,v\n1,1,x\n', 'k');
    expect(one(byKey, 'k,v\n1,x\n', 'text/csv', keyed)).toMatchObject({ passed: false, detail: 'reference: column k appears more than once' });
    const [byValue, valued] = referenceCheck('k,v,v\n1,x,x\n', 'k');
    expect(one(byValue, 'k,v\n1,x\n', 'text/csv', valued)).toMatchObject({ passed: false, detail: 'reference: column v appears more than once' });
  });

  it('answers as the series checks already do', () => {
    expect(one({ type: 'monotonic_column', series: { column: 'id' } }, 'id,id\n1,9\n2,8\n', 'text/csv')).toMatchObject({ passed: false, detail: 'series: the column name appears twice' });
    expect(one({ type: 'passes_through', series: [{ column: 'id' }], waypoints: [[1]], tolerance: 0 }, 'id,id\n1,9\n', 'text/csv')).toMatchObject({ passed: false, detail: 'series 1: the column name appears twice' });
  });

  it('leaves a check alone when the repeated name is not the one it reads', () => {
    expect(one({ type: 'regex_match_rate_min', column: 'id', pattern: '[0-9]+', minBps: 10_000 }, TWICE, 'text/csv')).toMatchObject({ passed: true, detail: 'match 2/2' });
    expect(one({ type: 'unique_key', columns: ['id'] }, TWICE, 'text/csv')).toMatchObject({ passed: true });
    expect(one({ type: 'row_count_range', min: 2, max: 2 }, TWICE, 'text/csv')).toMatchObject({ passed: true, detail: '2 rows' });
    expect(one({ type: 'csv_columns_exact', columns: ['id', 'email', 'email'] }, TWICE, 'text/csv').passed).toBe(true);
    expect(one({ type: 'csv_columns_exact', columns: ['id', 'email'] }, TWICE, 'text/csv').passed).toBe(false);
  });

  it('still says a column that is absent is not found', () => {
    expect(one({ type: 'null_rate_max', column: 'x', maxBps: 0 }, TWICE, 'text/csv')).toMatchObject({ passed: false, detail: 'column x not found' });
  });

  it('gives the same outcomes as before for headers whose names are all different (property)', () => {
    const cell = fc.constantFrom('', '1', '2', 'a', '2024-01-02', 'null');
    const table = fc.uniqueArray(fc.constantFrom('a', 'b', 'c', 'd', 'e'), { minLength: 1, maxLength: 5 }).chain((header) => fc.tuple(fc.constant(header), fc.array(fc.array(cell, { minLength: header.length, maxLength: header.length }), { minLength: 1, maxLength: 6 })));
    fc.assert(
      fc.property(table, ([header, rows]) => {
        const text = `${[header, ...rows].map((r) => r.join(',')).join('\n')}\n`;
        const name = header[0]!;
        const first = rows.map((r) => r[0]!);
        const nulls = first.filter((c) => c === '' || c === 'null').length;
        const matches = first.filter((c) => /^[0-9]+$/.test(c)).length;
        const keys = rows.map((r) => JSON.stringify(r.map((c) => (c === '' ? null : c))));
        expect(one({ type: 'null_rate_max', column: name, maxBps: 10_000 }, text, 'text/csv')).toMatchObject({ passed: true, detail: `null ${nulls}/${rows.length}` });
        expect(one({ type: 'regex_match_rate_min', column: name, pattern: '^[0-9]+$', minBps: 0 }, text, 'text/csv')).toMatchObject({ passed: true, detail: `match ${matches}/${rows.length}` });
        expect(one({ type: 'iso8601_date_column', column: name }, text, 'text/csv').passed).toBe(first.every((c) => c === '' || c === '2024-01-02'));
        expect(one({ type: 'unique_key', columns: header }, text, 'text/csv').passed).toBe(new Set(keys).size === keys.length);
        expect(one({ type: 'csv_columns_exact', columns: header }, text, 'text/csv').passed).toBe(true);
      }),
      { seed: 14, numRuns: 300 },
    );
  });
});
