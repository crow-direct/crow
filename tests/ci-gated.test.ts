import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CI_ANVIL_LISTS, CI_DOCS_LIST, CI_MACOS_LIST, gatedOutsideCi, readCiPaths } from '../scripts/health.mjs';

const root = new URL('../', import.meta.url).pathname;

const EXEMPT: Record<string, string> = {
  'apps/adjudicator/src/drand-fork.test.ts': 'needs SEPOLIA_FORK_RPC: a public RPC, which CI does not configure',
  'apps/demo-cloud/src/live-fork.test.ts': 'needs BASE_SEPOLIA_FORK_RPC: a public RPC, which CI does not configure',
  'examples/base-fork.test.ts': 'needs BASE_SEPOLIA_FORK_RPC: a public RPC, which CI does not configure',
  'examples/e2e-round.test.ts': "the round driver's anvil half: minutes long and load-sensitive; runs locally",
  'examples/e2e-scenarios-direct.test.ts': "the round driver's anvil half: minutes long and load-sensitive; runs locally",
  'examples/e2e-scenarios-escalation.test.ts': "the round driver's anvil half: minutes long and load-sensitive; runs locally",
  'examples/e2e-scenarios-returns.test.ts': "the round driver's anvil half: minutes long and load-sensitive; runs locally",
  'examples/e2e-scenarios-silent.test.ts': "the round driver's anvil half: minutes long and load-sensitive; runs locally",
  'examples/e2e-settle.test.ts': "the round driver's anvil half: minutes long and load-sensitive; runs locally",
  'tests/metrics/pitch-evidence-direct.test.ts': 'a measurement run by scripts/metrics/pitch-evidence.mjs direct, not a regression gate (T-425)',
  'tests/metrics/pitch-evidence-leak.test.ts': 'a measurement run by scripts/metrics/pitch-evidence.mjs leak, not a regression gate (T-425)',
  'packages/core/src/store/store.test.ts': 'gated on mkfifo and on not being root: both hold on the CI runners',
  'examples/setup-list.test.ts': 'one case gated on not being root and not Windows: both hold on the CI runners',
  'tests/listing-check.test.ts': 'one case gated on openssl being present: the CI runners carry it',
  'tests/infra-runner.test.ts': 'one case gated on flock (util-linux) being present: the Linux CI runners carry it, macOS does not',
  'tests/outside-scan.test.ts': "two cases need Crow's private repository, which CI must not have; the public checks run in the shards",
  'packages/judgment/src/partner-c-record.test.ts': "needs the partner's deal record from Crow's private repository, which CI must not have",
  'packages/judgment/src/redteam.test.ts': 'an opt-in performance run (HOLDBACK_PERF=1), off by design',
  'packages/judgment/src/checks/budget-time.audit-b.test.ts': 'three opt-in measurements of processor time (AUDIT_FULL=1): a time limit is not stable across machines',
};

const tracked = execFileSync('git', ['ls-files', 'apps/', 'packages/', 'examples/', 'tools/', 'tests/'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  .split('\n')
  .filter((p) => p.endsWith('.test.ts'));
const tests = tracked.map((path) => ({ path, text: readFileSync(`${root}${path}`, 'utf8') }));
const named = readCiPaths(...CI_ANVIL_LISTS, CI_MACOS_LIST);
const workflow = readFileSync(`${root}.github/workflows/ci.yml`, 'utf8');

describe('gated test files and CI', () => {
  it('the anvil and macOS lists name test paths that exist, so a renamed file cannot drop out of its job unseen', () => {
    for (const list of [...CI_ANVIL_LISTS, CI_MACOS_LIST]) expect(readCiPaths(list).length).toBeGreaterThan(0);
    expect(named.filter((p) => !existsSync(`${root}${p}`))).toEqual([]);
  });

  it('the workflow reads every list in ci/ and names no test path itself', () => {
    for (const list of [...CI_ANVIL_LISTS, CI_DOCS_LIST, CI_MACOS_LIST]) expect(workflow).toContain(list);
    expect(workflow.match(/[\w./-]+\.test\.ts/g) ?? []).toEqual([]);
  });

  it.each([
    ['docs/operations.md', false],
    ['README.md', false],
    ['apps/slack-app/src/app.ts', false],
    ['apps/demo-cloud/src/worker.ts', true],
    ['packages/core/src/index.ts', true],
    ['pnpm-lock.yaml', true],
  ])('the Worker end-to-end deal runs for %s: %s', (path, runs) => {
    expect(new RegExp(workflow.match(/WORKERS='([^']+)'/)![1]).test(path)).toBe(runs);
  });

  it('every gated test file is named in CI or exempt here with a reason', () => {
    const outside = gatedOutsideCi(tests, named).sort();
    expect(outside.filter((p) => !(p in EXEMPT))).toEqual([]);
    expect(Object.keys(EXEMPT).filter((p) => !outside.includes(p))).toEqual([]);
    for (const reason of Object.values(EXEMPT)) expect(reason.length).toBeGreaterThan(20);
  });
});
