import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { API_PROBLEM_TYPES } from '../apps/operator/src/problems.ts';
import { DEAL_STATES, PROBLEMS } from '../examples/answers.ts';

it('the tools have their own words for every problem type an operator answers, and know every state of a deal (crow#1328)', () => {
  expect(Object.keys(PROBLEMS).sort()).toEqual([...API_PROBLEM_TYPES].sort());
  const schema = readFileSync(new URL('../spec/schemas/commitment-state.schema.json', import.meta.url), 'utf8');
  const states = [...schema.matchAll(/"enum":\s*(\[[^\]]*"AcceptedByAdjudicator"[^\]]*\])/g)].map((m) => JSON.parse(m[1]!) as string[]);
  expect(states.length).toBeGreaterThan(0);
  for (const list of states) expect([...list].sort()).toEqual([...DEAL_STATES].sort());
});
