import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_LINES = 40;

export function changedFiles(sh) {
  const base = sh('git', 'merge-base', 'HEAD', 'origin/main').trim();
  const diff = base ? sh('git', 'diff', '--name-only', base) : '';
  const untracked = sh('git', 'ls-files', '--others', '--exclude-standard');
  return [...new Set(`${diff}\n${untracked}`.split('\n').map((s) => s.trim()).filter(Boolean))].sort();
}

function firstLine(message) {
  return String(message ?? '').replace(/\x1b\[[0-9;]*m/g, '').split('\n').map((s) => s.trim()).find(Boolean) ?? '';
}

export function summarize({ report, status, seconds, log, changed }) {
  if (!changed.length) return { lines: ['near tests: no changed files against origin/main; pass paths to choose them'], code: 0 };
  if (!report) return { lines: [`near tests: vitest exited ${status} without a report; see ${log}`], code: status || 1 };
  const files = report.testResults ?? [];
  const skipped = (report.numPendingTests ?? 0) + (report.numTodoTests ?? 0);
  if (status === 0) {
    if (!files.length) return { lines: [`near tests: pass, no test file reaches the ${changed.length} changed file(s); CI runs the rest (${seconds} s)`], code: 0 };
    const skip = skipped ? `, ${skipped} skipped` : '';
    return { lines: [`near tests: pass, ${files.length} files, ${report.numPassedTests} tests${skip}, ${seconds} s; log ${log}`], code: 0 };
  }
  const out = [];
  for (const file of files) {
    const failed = (file.assertionResults ?? []).filter((a) => a.status === 'failed');
    const name = file.name.startsWith(process.cwd()) ? file.name.slice(process.cwd().length + 1) : file.name;
    if (!failed.length && file.status === 'failed') out.push(`FAIL ${name}: ${firstLine(file.message)}`);
    for (const a of failed) out.push(`FAIL ${name} > ${a.fullName}: ${firstLine(a.failureMessages?.[0])}`);
  }
  const head = `near tests: ${report.numFailedTests} failed of ${report.numTotalTests} tests in ${files.length} files, ${seconds} s`;
  const room = MAX_LINES - 2;
  const body = out.length > room ? [...out.slice(0, room - 1), `... ${out.length - room + 1} more failures`] : out;
  return { lines: [head, ...body, `full output: ${log}`], code: status || 1 };
}

function main() {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const sh = (cmd, ...args) => spawnSync(cmd, args, { cwd: root, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout ?? '';
  const args = process.argv.slice(2);
  const changed = (args.length ? args : changedFiles(sh)).filter((p) => existsSync(join(root, p)));
  const dir = join(root, 'reports', 'scratch');
  mkdirSync(dir, { recursive: true });
  const log = 'reports/scratch/near-tests.log';
  const json = join(dir, 'near-tests.json');
  rmSync(json, { force: true });
  let report = null;
  let status = 0;
  const started = Date.now();
  if (changed.length) {
    const r = spawnSync('pnpm', ['exec', 'vitest', 'related', '--run', '--passWithNoTests', '--reporter=default', '--reporter=json', `--outputFile.json=${json}`, ...changed], {
      cwd: root,
      env: { ...env, FORCE_COLOR: '0' },
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
    });
    writeFileSync(join(root, log), `${r.stdout ?? ''}${r.stderr ?? ''}`);
    status = r.status ?? 1;
    if (existsSync(json)) report = JSON.parse(readFileSync(json, 'utf8'));
  }
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const { lines, code } = summarize({ report, status, seconds, log, changed });
  console.log(lines.join('\n'));
  process.exit(code);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
