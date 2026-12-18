import { readFileSync } from 'node:fs';
import { commitmentId, parseCommitment, pruneTerms, termsOf, type Hex32 } from '@holdback/core';
import type { Book } from '@holdback/settlement/live';
import { describe, expect, it } from 'vitest';
import { damagedBooks } from './world.js';

const parsed = parseCommitment(JSON.parse(readFileSync(new URL('../../../spec/examples/commitment.example.json', import.meta.url), 'utf8')));
if (!parsed.ok) throw new Error(parsed.error.detail);
const terms = termsOf(parsed.value);
const id = commitmentId(terms);
const book = (t: unknown, kind: unknown = 'Held') => ({ state: { kind, id, terms: t } }) as unknown as Book;

describe('a stored deal row World cannot use is set aside, not fatal (crow#1387)', () => {
  it.each([
    ['a sound row', book(terms), undefined],
    ['the pruned terms of a deleted deal', book(pruneTerms(terms).pruned), undefined],
    ['terms without their fields', book({}), 'its terms cannot be read (TypeError)'],
    ['terms changed after signing', book({ ...terms, price: { ...terms.price, amount: '1' } }), "its terms do not hash to the deal's ID"],
    ['no deal state', { behind: { stage: 'Held' } } as unknown as Book, 'it holds no deal state'],
    ['a state without its kind', book(terms, 7), 'it holds no deal state'],
  ])('%s', (_name, b, why) => {
    expect(damagedBooks([[id as Hex32, b]]).get(id as Hex32)).toBe(why);
  });
});
