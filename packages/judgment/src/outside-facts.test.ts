import { describe, expect, it } from 'vitest';
import { outsideFacts } from './outside-facts.js';
import type { JudgmentAcceptance } from './terms.js';

const acceptance = (checks: unknown[], criteria: string[]): JudgmentAcceptance => ({ deterministicChecks: checks, rubric: { passThreshold: 300, criteria: criteria.map((description, i) => ({ id: `c${i + 1}`, description, weight: 1, anchors: { '0': 'a', '2': 'b', '4': 'c' } })) } }) as unknown as JudgmentAcceptance;
const matches = (id: string, column: string, pattern: string) => ({ id, type: 'regex_match_rate_min', required: true, column, pattern, minBps: 10_000 });
const warned = (description: string, a: JudgmentAcceptance) => outsideFacts({ description, acceptance: a }).map((w) => w.where);

const COFFEE = 'geolocation gives the EUDR polygon or point in decimal degrees for every listed mapped plot. deforestation_free must be exactly YES for every lot, meaning a dated satellite check shows no forest clearance on any listed plot since 2020-12-31. pesticide_test_lab names an accredited laboratory. pesticide_result must be exactly PASS for every lot.';

describe('terms that ask for proof the judges cannot check', () => {
  it('warns about every unprovable part of the contract of 2026-12-11 whose seller invented its farm records', () => {
    const a = acceptance(
      [{ id: 'rows', type: 'row_count_range', required: true, min: 3, max: 3 }, matches('def_yes', 'deforestation_free', '^YES$'), matches('pest_pass', 'pesticide_result', '^PASS$'), matches('price_basis', 'price_basis_per_kg', '^index_floor350_cap430$')],
      [
        'The plan clearly lists the three lots with months, quantities, farms and plots so an accountant can follow it.',
        'Every kilogram is traceable to a geolocated plot with a dated no-deforestation check.',
        'A customs officer could follow the EUDR origin evidence from the file without further explanation.',
        'The price basis per lot is stated and the 3.50 floor and 4.30 ceiling are applied.',
        'The file is internally consistent, complete and free of contradictions.',
      ],
    );
    expect(warned(COFFEE, a)).toEqual(['check def_yes', 'check pest_pass', 'judged point 2', 'judged point 3', 'the work']);
  });

  it.each([
    ['a translation', 'French texts for an online tea shop. Rinse it with water only and dry it at once, or it will rust.', [matches('length', 'text_fr', '^.{1,180}$'), matches('sku', 'sku', '^TEA-0[1-4]$')], ['The four French texts accurately and completely convey the meaning of the English sources; reasonable stylistic choices are not penalized.', 'TEA-02 clearly states it is dishwasher-safe but not microwave-safe.']],
    ['a code review', "A written security review of the booking app below. req.session.user; app.post('/login'); status(401)", [{ id: 'h', type: 'hidden_characters_max', required: true, max: { total: 0 } }], ['Every finding gives the steps that would reproduce it.', 'Nothing is claimed that the code does not show.']],
    ['labels', 'One row per return note, with the reason.', [matches('reason', 'reason', '^(size|colour|damaged|other)$')], ['The label follows from the words of the note.']],
  ])('stays quiet on %s, which the file can prove', (_name, description, checks, criteria) => {
    expect(warned(description, acceptance(checks, criteria))).toEqual([]);
  });

  it.each([['^(YES|NO)$', 1], ['^(?:pass|fail)$', 1], ['true', 1], ['^YES.+$', 0], ['x'.repeat(5000), 0], ['((((a+)+)+)+', 0]])('reads the pattern %.20s as a claim %i times', (pattern, n) => {
    expect(warned('a table', acceptance([matches('c', 'col', pattern)], []))).toHaveLength(n);
  });

  it('reads a JSON field that may only say one thing', () => {
    const schema = (inspected: unknown) => ({ id: 's', type: 'json_schema', required: true, schema: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, inspected } } } });
    expect(warned('a list', acceptance([schema({ const: true })], []))).toEqual(['check s']);
    expect(warned('a list', acceptance([schema({ enum: ['a', 'b'] })], []))).toEqual([]);
  });
});
