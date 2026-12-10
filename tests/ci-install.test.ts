import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = new URL('../', import.meta.url).pathname;
const script = join(root, 'ci/pnpm-install.sh');

const FAKE_PNPM = `#!/usr/bin/env bash
n=$(( $(cat "$FAKE_DIR/count" 2>/dev/null || echo 0) + 1 ))
echo "$n" > "$FAKE_DIR/count"
echo "$*" >> "$FAKE_DIR/args"
line=$(sed -n "\${n}p" "$FAKE_DIR/plan")
echo "\${line#* }"
exit "\${line%% *}"
`;

const NOT_FOUND = '1 ERR_PNPM_TARBALL_HTTP_STATUS Tarball server returned HTTP 404 for https://registry.npmjs.org/@scure/bip39/-/bip39-1.6.0.tgz';

function run(plan: string[], args: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'ci-install-'));
  writeFileSync(join(dir, 'pnpm'), FAKE_PNPM);
  chmodSync(join(dir, 'pnpm'), 0o755);
  writeFileSync(join(dir, 'plan'), `${plan.join('\n')}\n`);
  const r = spawnSync('bash', [script, ...args], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_DIR: dir, CI_INSTALL_WAIT_SECONDS: '0' },
  });
  const calls = readFileSync(join(dir, 'args'), 'utf8').trim().split('\n');
  return { status: r.status, out: `${r.stdout}${r.stderr}`, calls };
}

describe('ci/pnpm-install.sh retries a registry fault and nothing else (crow#1054)', () => {
  it.each([
    { name: 'a clean install runs once', plan: ['0 done'], status: 0, calls: 1, says: undefined },
    { name: 'a 404 from the registry, then a clean install', plan: [NOT_FOUND, '0 done'], status: 0, calls: 2, says: 'registry fault on attempt 1 of 3' },
    { name: 'a dropped connection twice, then a clean install', plan: ['1 ECONNRESET', '1 ERR_PNPM_META_FETCH_FAIL socket hang up', '0 done'], status: 0, calls: 3, says: 'attempt 2 of 3' },
    { name: 'a registry fault on every attempt stops after three', plan: [NOT_FOUND, NOT_FOUND, NOT_FOUND, '0 never reached'], status: 1, calls: 3, says: 'registry fault on all 3 attempts' },
    { name: 'a lockfile that does not match fails at once', plan: ['1 ERR_PNPM_OUTDATED_LOCKFILE Cannot install with "frozen-lockfile"', '0 never reached'], status: 1, calls: 1, says: 'not retrying' },
    { name: 'an integrity mismatch fails at once', plan: ['1 ERR_PNPM_TARBALL_INTEGRITY Got unexpected checksum', '0 never reached'], status: 1, calls: 1, says: 'not retrying' },
  ])('$name', ({ plan, status, calls, says }) => {
    const r = run(plan);
    expect(r.status).toBe(status);
    expect(r.calls).toHaveLength(calls);
    if (says) expect(r.out).toContain(says);
  });

  it('passes its arguments after --frozen-lockfile on every attempt', () => {
    const r = run([NOT_FOUND, '0 done'], ['--filter', 'crow-slack-app']);
    expect(r.calls).toEqual(['install --frozen-lockfile --filter crow-slack-app', 'install --frozen-lockfile --filter crow-slack-app']);
  });
});

describe('the workflows install through the retry script', () => {
  const workflows = readdirSync(join(root, '.github/workflows')).map((f) => readFileSync(join(root, '.github/workflows', f), 'utf8'));

  it('no workflow runs pnpm install directly', () => {
    for (const text of workflows) expect(text).not.toMatch(/run:\s*pnpm install/);
  });

  it('a job that installs part of the workspace does not use the shared pnpm store cache, so it cannot save a partial store', () => {
    const ci = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');
    const jobs = ci.split(/\n {2}(?=[\w-]+:\n)/);
    const partial = jobs.filter((job) => /pnpm-install\.sh --filter/.test(job));
    expect(partial.length).toBeGreaterThan(0);
    for (const job of partial) expect(job).not.toMatch(/cache: pnpm/);
  });
});
