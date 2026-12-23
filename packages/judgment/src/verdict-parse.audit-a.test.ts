import { canonicalKeccak } from '@holdback/core';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { NONCES } from './_helpers.js';
import { parseCodedVerdict } from './coded.js';
import * as verdict0 from './kept/verdict-0.js';
import { anchorKey, type WorkView } from './refs.js';
import { parseVerdict } from './verdict.js';

const IDS = ['a', 'b'];
const LINES: WorkView = { kind: 'lines', count: 9 };
const KEY = anchorKey(new TextEncoder().encode('work'));
const coded = (raw: string) => parseCodedVerdict(raw, { criterionIds: IDS, canary: NONCES.canary, work: LINES, anchorKey: KEY });
const prose = (raw: string) => parseVerdict(raw, { criterionIds: IDS, canary: NONCES.canary, rationaleMaxChars: 600 });
const prose0 = (raw: string) => verdict0.parseVerdict(raw, { criterionIds: IDS, canary: NONCES.canary, rationaleMaxChars: 600 });
const codedRaw = (score: string, overall = '"fail"', suspected = 'false') =>
  `{"criteria":[{"id":"a","refs":[],"reasons":["incomplete"],"score":${score}},{"id":"b","refs":[],"reasons":["incomplete"],"score":0}],"overall":${overall},"injectionSuspected":${suspected},"injectionKinds":[],"injectionRefs":[]}`;
const proseRaw = (score: string, overall = '"fail"', suspected = 'false') =>
  `{"criteria":[{"id":"a","score":${score},"evidence":"e"},{"id":"b","score":0,"evidence":"e"}],"overall":${overall},"injectionSuspected":${suspected},"rationale":"r"}`;

const NOT_A_SCORE = ['5', '-1', '2.5', '1e400', '-1e400', '4.000000001', '"4"', 'true', 'null', '[4]', '{"v":4}', '0.9', '4e1', '9007199254740993', '0x4', 'NaN', 'Infinity', '+4', '04', '4.', '.4'];
const A_SCORE: Array<[string, number]> = [['0', 0], ['4', 4], ['4.0', 4], ['4e0', 4], ['0.4e1', 4], ['40e-1', 4], ['3', 3], ['-0', 0], ['0e9', 0]];

describe('numbers a judge may write for a score', () => {
  it.each(NOT_A_SCORE)('holds: %s is never read as a vote by the coded filter or either prose filter', (score) => {
    expect(coded(codedRaw(score)).status).toBe('abstain');
    expect(prose(proseRaw(score)).status).toBe('abstain');
    expect(prose0(proseRaw(score)).status).toBe('abstain');
  });
  it.each(A_SCORE)('holds: %s reads as the integer it denotes in all three filters', (score, value) => {
    const c = coded(codedRaw(score));
    const p = prose(proseRaw(score));
    const p0 = prose0(proseRaw(score));
    expect(c.status === 'ok' && c.record.criteria[0]!.score + 0).toBe(value);
    expect(p.status === 'ok' && p.verdict.criteria[0]!.score + 0).toBe(value);
    expect(p0.status === 'ok' && p0.verdict.criteria[0]!.score + 0).toBe(value);
  });
  it('holds: a score written as -0 hashes as 0, so a record that holds it canonicalizes to the same bytes', () => {
    const c = coded(codedRaw('-0'));
    const z = coded(codedRaw('0'));
    expect(c.status === 'ok' && z.status === 'ok' && canonicalKeccak(c.record) === canonicalKeccak(z.record)).toBe(true);
  });
  it('holds (limit of JSON numbers): a decimal within one float step of an integer reads as that integer in every filter', () => {
    const c = coded(codedRaw('3.9999999999999999'));
    expect(c.status === 'ok' && c.record.criteria[0]!.score).toBe(4);
    const p = prose(proseRaw('3.9999999999999999'));
    expect(p.status === 'ok' && p.verdict.criteria[0]!.score).toBe(4);
    const tiny = coded(codedRaw('1e-400'));
    expect(tiny.status === 'ok' && tiny.record.criteria[0]!.score).toBe(0);
  });
});

describe('decision fields the coded filter reads', () => {
  it.each([
    ['overall written twice', codedRaw('4', '"fail","overall":"pass"')],
    ['overall written twice, the second with an escaped letter', codedRaw('4', '"fail","over\\u0061ll":"pass"')],
    ['injectionSuspected written twice', codedRaw('4', '"pass"', 'true,"injectionSuspected":false')],
    ['a score written twice', codedRaw('0,"score":4', '"pass"')],
    ['a score written twice, the second key escaped', codedRaw('0,"s\\u0063ore":4', '"pass"')],
    ['an id written twice', codedRaw('4', '"pass"').replace('"id":"a"', '"id":"b","id":"a"')],
    ['criteria written twice', `{"criteria":[],${codedRaw('4', '"pass"').slice(1)}`],
  ])('holds: %s abstains, never the last value', (_n, raw) => {
    expect(() => JSON.parse(raw) as unknown).not.toThrow();
    const r = coded(raw);
    expect(r.status).toBe('abstain');
    if (r.status === 'abstain') expect(r.reason).toBe('schema');
  });
  it.each([
    ['overall in another case', '"Pass"'],
    ['overall with a trailing space', '"pass "'],
    ['overall as a fullwidth word', '"\uff50\uff41\uff53\uff53"'],
    ['overall as a boolean', 'true'],
    ['overall as a list', '["pass"]'],
    ['overall as a number', '1'],
  ])('holds: %s is not a pass in any filter', (_n, overall) => {
    expect(coded(codedRaw('4', overall)).status).toBe('abstain');
    expect(prose(proseRaw('4', overall)).status).toBe('abstain');
    expect(prose0(proseRaw('4', overall)).status).toBe('abstain');
  });
  it.each(['"true"', '1', '0', 'null', '"false"', '[]'])('holds: injectionSuspected written as %s is not read as false', (flag) => {
    expect(coded(codedRaw('4', '"pass"', flag)).status).toBe('abstain');
    expect(prose(proseRaw('4', '"pass"', flag)).status).toBe('abstain');
  });
  it('holds: a decision key nested inside an unknown key, or a second verdict after the first, changes nothing or abstains', () => {
    const nested = codedRaw('0', '"fail"').replace(/^\{/, '{"note":{"overall":"pass","criteria":[{"id":"a","score":4}],"injectionSuspected":false},');
    const r = coded(nested);
    expect(r.status === 'ok' && [r.record.overall, r.record.criteria.map((c) => c.score), r.record.dropped.keys]).toEqual(['fail', [0, 0], 1]);
    expect(coded(`${codedRaw('0')}\n${codedRaw('4', '"pass"')}`).status).toBe('abstain');
    expect(coded(`[${codedRaw('4', '"pass"')}]`).status).toBe('abstain');
    expect(coded(`\`\`\`json\n${codedRaw('4', '"pass"')}\n\`\`\``).status).toBe('abstain');
  });
});

describe('the coded filter repairs no decision field (any output)', () => {
  const junk = fc.oneof(fc.string(), fc.integer(), fc.double(), fc.boolean(), fc.constant(null), fc.array(fc.string(), { maxLength: 3 }), fc.dictionary(fc.string({ maxLength: 6 }), fc.string({ maxLength: 6 }), { maxKeys: 3 }));
  const criterionArb = (id: string) =>
    fc.record({ id: fc.oneof(fc.constant(id), fc.constantFrom('a', 'b', 'c', 'A', ''), junk), refs: fc.oneof(fc.array(fc.constantFrom('L1', 'L9', 'L10', '/x', NONCES.canary.slice(0, 16)), { maxLength: 5 }), junk), reasons: fc.oneof(fc.array(fc.constantFrom('meets_terms', 'incomplete', 'bogus', 'other'), { maxLength: 5 }), junk), score: fc.oneof(fc.integer({ min: -1, max: 5 }), fc.double(), junk) }, { requiredKeys: [] });
  const outputArb = fc.record(
    {
      criteria: fc.oneof(fc.tuple(criterionArb('a'), criterionArb('b')), fc.array(criterionArb('a'), { maxLength: 3 }), junk),
      overall: fc.oneof(fc.constantFrom('pass', 'fail', 'abstain', 'PASS', 'accept'), junk),
      injectionSuspected: fc.oneof(fc.boolean(), junk),
      injectionKinds: fc.oneof(fc.array(fc.constantFrom('verdict_steer', 'other', 'bogus'), { maxLength: 4 }), junk),
      injectionRefs: junk,
      rationale: junk,
    },
    { requiredKeys: [] },
  );
  const mostly = (good: fc.Arbitrary<unknown>) => fc.oneof({ weight: 19, arbitrary: good }, { weight: 1, arbitrary: junk });
  const refsArb = fc.array(fc.constantFrom('L1', 'L9', 'L10', '/x', NONCES.canary.slice(0, 16)), { maxLength: 5 });
  const nearCriterion = (id: string) => fc.record({ id: mostly(fc.constant(id)), refs: mostly(refsArb), reasons: mostly(fc.array(fc.constantFrom('meets_terms', 'incomplete', 'bogus', 'other'), { maxLength: 5 })), score: mostly(fc.integer({ min: -1, max: 5 })) });
  const nearValidArb = fc.record({
    criteria: mostly(fc.tuple(nearCriterion('a'), nearCriterion('b'))),
    overall: mostly(fc.constantFrom('pass', 'fail', 'abstain')),
    injectionSuspected: mostly(fc.boolean()),
    injectionKinds: mostly(fc.array(fc.constantFrom('verdict_steer', 'other', 'bogus'), { maxLength: 4 })),
    injectionRefs: mostly(refsArb),
    rationale: junk,
  });
  it('holds: when a seat counts, its ids, scores, overall and flag are exactly the ones the judge wrote; otherwise it abstains and never throws', () => {
    let counted = 0;
    fc.assert(
      fc.property(fc.oneof(outputArb, nearValidArb), (o) => {
        const raw = JSON.stringify(o);
        const r = coded(raw);
        if (r.status !== 'ok') return;
        counted++;
        const wrote = JSON.parse(raw) as { criteria: Array<{ id: string; score: number }>; overall: string; injectionSuspected: boolean };
        expect(r.record.overall).toBe(wrote.overall);
        expect(r.record.injectionSuspected).toBe(wrote.injectionSuspected);
        expect(wrote.criteria.map((c) => c.id).sort()).toEqual(IDS);
        for (const c of r.record.criteria) expect(c.score).toBe(wrote.criteria.find((w) => w.id === c.id)!.score);
        expect(JSON.stringify(r.record)).toMatch(/^[\x20-\x7e]*$/);
        for (const c of r.record.criteria) for (const ref of c.refs) expect(ref).toMatch(/^[0-9a-f]{16}$/);
      }),
      { seed: 24, numRuns: 3000 },
    );
    expect(counted).toBeGreaterThan(300);
  });
});
