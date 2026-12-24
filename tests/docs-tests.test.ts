import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CI_DOCS_LIST, readCiPaths } from '../scripts/health.mjs';

const root = new URL('../', import.meta.url).pathname;

const MENTIONS_ONLY: Record<string, string> = {
  'apps/demo-cloud/src/feedback-store.test.ts': "'docs' is a feedback kind in test data",
  'apps/demo/src/transcript/honesty.test.ts': 'names docs/neutrality.md in a test title only',
  'apps/operator/src/operator.test.ts': 'names docs/team.md in a describe title only',
  'packages/settlement/evm/post-delivery-first.test.ts': 'lists code files with ls-files, no docs',
  'tests/audit-report-template.test.ts': 'README.md is a file name in test data',
  'tests/base-mainnet-refused.test.ts': 'lists source files with ls-files, no docs',
  'tests/strict-date-readers.test.ts': 'lists code directories with ls-files, no docs',
  'tests/ci-gated.test.ts': 'lists code directories with ls-files, no docs',
  'tests/health.test.ts': 'docs/api.md is a path string in test data',
  'tests/infra-party.test.ts': 'lists infra/ and config/ with ls-files, no docs',
  'tests/metrics/ci-runs.test.ts': 'docs paths are pull request file lists in test data',
  'tests/metrics/one-click.test.ts': 'a .md name appears in an expected URL only',
  'tests/site-fonts.test.ts': 'lists font files with ls-files, no docs',
  'tests/site-status.test.ts': 'SECURITY.md appears in an expected URL only',
  'tools/duet/approvals.test.ts': "names the docs in a test title only",
  'tools/duet/duet.test.ts': "'the docs' is an owner label in test data",
  'tools/sim/world.test.ts': 'docs/quickstart.md is a string the brief must contain',
};

const READS_DOCS = /docs\/|docs'|ls-files|[A-Z][A-Za-z_-]*\.md\b/;

const named = readCiPaths(CI_DOCS_LIST);

const tracked = execFileSync('git', ['ls-files', 'apps/', 'packages/', 'examples/', 'tools/', 'tests/'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  .split('\n')
  .filter((p) => p.endsWith('.test.ts'));
const readers = tracked.filter((p) => READS_DOCS.test(readFileSync(`${root}${p}`, 'utf8')));

describe('the docs tests job', () => {
  it('lists test paths that exist in ci/docs-tests.txt', () => {
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((p) => !existsSync(`${root}${p}`))).toEqual([]);
  });

  it('runs every test file that names a doc, unless the file only mentions one', () => {
    expect(readers.filter((p) => !named.includes(p) && !(p in MENTIONS_ONLY)).sort()).toEqual([]);
  });

  it('lists no file as mentions-only that the job runs or that no longer names a doc', () => {
    expect(Object.keys(MENTIONS_ONLY).filter((p) => named.includes(p) || !readers.includes(p))).toEqual([]);
  });
});
