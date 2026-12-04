import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { classify, namedPaths, parseRules } from '../scripts/test-classes.mjs';

const RULES = parseRules(`
test **/*.test.ts
test contracts/test/**
test fixtures/scenarios/**
test tests/**
evidence contracts/test/**
evidence fixtures/scenarios/attack.*
evidence **/*redteam*
evidence named-in notes/*.md
spec **/properties.test.ts
spec fixtures/scenarios/**
working tests/metrics/**
guard tests/**
`);
const NAMED = new Map([['notes/*.md', namedPaths(['The check lives in `apps/operator/src/idempotency.test.ts`.'])]]);

describe('test classes', () => {
  it.each([
    ['packages/core/src/state.ts', null],
    ['packages/core/src/state.test.ts', 'working'],
    ['contracts/test/unit/Rules.t.sol', 'evidence'],
    ['fixtures/scenarios/attack.stale-reveal.scenario.yaml', 'evidence'],
    ['fixtures/scenarios/happy-path.expect.md', 'spec'],
    ['packages/judgment/src/redteam.test.ts', 'evidence'],
    ['apps/operator/src/idempotency.test.ts', 'evidence'],
    ['packages/settlement/sim/properties.test.ts', 'spec'],
    ['tests/metrics/ci-runs.test.ts', 'working'],
    ['tests/id-check.test.ts', 'guard'],
  ])('%s is %s', (path, cls) => {
    expect(classify(path, RULES, NAMED)).toBe(cls);
  });

  it('refuses a malformed rule, and parses the repository rules', () => {
    expect(() => parseRules('evidence')).toThrow(/line 1/);
    expect(() => parseRules('test named-in notes/*.md')).toThrow(/line 1/);
    const rules = parseRules(readFileSync(new URL('../ci/test-classes.txt', import.meta.url), 'utf8'));
    expect(classify('apps/demo-cloud/src/timeouts.anvil.test.ts', rules)).toBe('evidence');
    expect(classify('packages/core/src/state.ts', rules)).toBeNull();
  });
});
