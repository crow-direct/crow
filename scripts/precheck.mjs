import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const GUARDS = ['tests/cut-feature-alignment.test.ts', 'tests/ci-gated.test.ts', 'tests/docs-tests.test.ts', 'tests/id-check.test.ts', 'tests/no-comments.test.ts', 'tests/record-copies.test.ts'];

const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
const sh = (cmd, ...args) => spawnSync(cmd, args, { cwd: root, env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
const base = sh('git', 'merge-base', 'HEAD', 'origin/main').stdout.trim();

const steps = [
  ['types (pnpm typecheck)', () => sh('pnpm', 'run', '-s', 'typecheck')],
  ['committed site files match a fresh build', () => {
    const b = sh(process.execPath, 'site/build.mjs');
    if (b.status !== 0) return b;
    const changed = sh('git', 'status', '--porcelain', '--', 'site').stdout.trim();
    return { status: changed ? 1 : 0, stdout: changed && `node site/build.mjs changed these files: commit them\n${changed}` };
  }],
  ['lint', () => sh('pnpm', 'exec', 'eslint', '.')],
  ['guard tests', () => sh('pnpm', 'exec', 'vitest', 'run', ...GUARDS)],
  ['secrets since origin/main', () => {
    const r = sh('gitleaks', 'git', '--no-banner', '--redact', `--log-opts=--no-merges ${base}..HEAD`, '.');
    return r.error ? { status: 0, stdout: 'gitleaks is not installed: skipped, CI still runs it' } : r;
  }],
];

let failed = 0;
for (const [name, run] of steps) {
  const t = Date.now();
  const r = run();
  const secs = ((Date.now() - t) / 1000).toFixed(1);
  console.log(`${r.status === 0 ? 'pass' : 'FAIL'}  ${name} (${secs} s)`);
  if (r.status !== 0) {
    failed++;
    console.log(`${r.stdout ?? ''}${r.stderr ?? ''}`.trim().split('\n').slice(-30).join('\n'));
  }
}
console.log(failed ? `precheck: ${failed} step(s) failed; fix them before you push` : 'precheck: pass');
process.exit(failed ? 1 : 0);
