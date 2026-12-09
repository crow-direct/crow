import { describe, expect, it } from 'vitest';
import { MAX_LINES, changedFiles, summarize } from '../scripts/near-tests.mjs';

const log = 'reports/scratch/near-tests.log';
const file = (name: string, results: { fullName: string; status: string; failureMessages?: string[] }[], extra = {}) => ({
  name,
  status: results.some((r) => r.status === 'failed') ? 'failed' : 'passed',
  assertionResults: results,
  ...extra,
});
const pass = { fullName: 'adds', status: 'passed' };
const fail = (n: number) => ({ fullName: `case ${n}`, status: 'failed', failureMessages: [`AssertionError: expected ${n} to be 0\n    at stack`] });

describe('pnpm near: the tests beside a change, once, quietly', () => {
  it.each([
    {
      case: 'no change',
      input: { report: null, status: 0, seconds: '0.0', log, changed: [] },
      code: 0,
      lines: ['near tests: no changed files against origin/main; pass paths to choose them'],
    },
    {
      case: 'a source change that no test reaches',
      input: { report: { testResults: [], numPassedTests: 0 }, status: 0, seconds: '1.2', log, changed: ['site/home.css'] },
      code: 0,
      lines: ['near tests: pass, no test file reaches the 1 changed file(s); CI runs the rest (1.2 s)'],
    },
    {
      case: 'a source change: one line on a pass',
      input: { report: { testResults: [file('a.test.ts', [pass]), file('b.test.ts', [pass])], numPassedTests: 2, numPendingTests: 1 }, status: 0, seconds: '3.4', log, changed: ['packages/core/src/a.ts'] },
      code: 0,
      lines: [`near tests: pass, 2 files, 2 tests, 1 skipped, 3.4 s; log ${log}`],
    },
    {
      case: 'a test change that fails, and a file that fails to load',
      input: {
        report: { testResults: [file('a.test.ts', [pass, fail(1)]), file('b.test.ts', [], { status: 'failed', message: 'Error: Cannot find module x\n at y' })], numFailedTests: 1, numTotalTests: 2 },
        status: 1,
        seconds: '2.0',
        log,
        changed: ['a.test.ts'],
      },
      code: 1,
      lines: ['near tests: 1 failed of 2 tests in 2 files, 2.0 s', 'FAIL a.test.ts > case 1: AssertionError: expected 1 to be 0', 'FAIL b.test.ts: Error: Cannot find module x', `full output: ${log}`],
    },
  ])('$case', ({ input, code, lines }) => {
    expect(summarize(input)).toEqual({ code, lines });
  });

  it(`caps a failing run at ${MAX_LINES} lines and keeps the log path and the exit code`, () => {
    const results = Array.from({ length: 100 }, (_, i) => fail(i));
    const out = summarize({ report: { testResults: [file('big.test.ts', results)], numFailedTests: 100, numTotalTests: 100 }, status: 1, seconds: '9.9', log, changed: ['big.test.ts'] });
    expect(out.code).toBe(1);
    expect(out.lines).toHaveLength(MAX_LINES);
    expect(out.lines.at(-2)).toBe('... 63 more failures');
    expect(out.lines.at(-1)).toBe(`full output: ${log}`);
  });

  it('takes committed, uncommitted and untracked changes against the merge base', () => {
    const calls: string[] = [];
    const sh = (...args: string[]) => {
      calls.push(args.join(' '));
      if (args[1] === 'merge-base') return 'abc\n';
      if (args[1] === 'diff') return 'b.ts\na.ts\n';
      return 'c.ts\na.ts\n';
    };
    expect(changedFiles(sh)).toEqual(['a.ts', 'b.ts', 'c.ts']);
    expect(calls.slice(0, 2)).toEqual(['git merge-base HEAD origin/main', 'git diff --name-only abc']);
    expect(calls[2]).toMatch(/--others --exclude-standard$/);
  });
});
