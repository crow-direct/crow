import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { API_PROBLEM_TYPES, PROBLEMS as SERVED } from '../apps/operator/src/problems.ts';
import { DEAL_STATES, PROBLEMS } from '../examples/answers.ts';

it('the tools have their own words for every problem type an operator answers in phase one, and know every state of a deal (crow#1328)', () => {
  const aboutBonds = API_PROBLEM_TYPES.filter((t) => /\bbond\b/.test(SERVED[t].title));
  expect(aboutBonds).toHaveLength(1);
  expect(Object.keys(PROBLEMS).sort()).toEqual(API_PROBLEM_TYPES.filter((t) => !aboutBonds.includes(t)).sort());
  const schema = readFileSync(new URL('../spec/schemas/commitment-state.schema.json', import.meta.url), 'utf8');
  const states = [...schema.matchAll(/"enum":\s*(\[[^\]]*"AcceptedByAdjudicator"[^\]]*\])/g)].map((m) => JSON.parse(m[1]!) as string[]);
  expect(states.length).toBeGreaterThan(0);
  for (const list of states) expect([...list].sort()).toEqual([...DEAL_STATES].sort());
});
