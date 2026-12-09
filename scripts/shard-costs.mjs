import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const MIN_SECONDS = 2;

export function parseDurations(logs) {
  const ms = {};
  for (const text of logs) {
    for (const line of text.replace(/\x1b\[[0-9;]*m/g, '').split('\n')) {
      const m = line.match(/\s[✓❯×]\s+(\S+\.test\.\w+)\s+\(\d+ tests?[^)]*\)\s+(\d+)ms/);
      if (m) ms[m[1]] = Math.max(ms[m[1]] ?? 0, Number(m[2]));
    }
  }
  return Object.fromEntries(
    Object.entries(ms)
      .map(([f, v]) => [f, Math.round(v / 1000)])
      .filter(([, s]) => s >= MIN_SECONDS)
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)),
  );
}

function main() {
  const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  const run = process.argv[2] ?? gh('run', 'list', '--workflow', 'ci.yml', '--branch', 'main', '--event', 'push', '--status', 'success', '--limit', '1', '--json', 'databaseId', '--jq', '.[0].databaseId').trim();
  const jobs = JSON.parse(gh('api', `repos/{owner}/{repo}/actions/runs/${run}/jobs?per_page=100`)).jobs.filter((j) => j.name.startsWith('test ('));
  if (!jobs.length) throw new Error(`run ${run} has no test shard jobs`);
  const costs = parseDurations(jobs.map((j) => gh('api', `repos/{owner}/{repo}/actions/jobs/${j.id}/logs`)));
  const out = fileURLToPath(new URL('../ci/test-costs.json', import.meta.url));
  writeFileSync(out, `${JSON.stringify({ run: Number(run), unit: 'seconds', costs }, null, 2)}\n`);
  console.log(`ci/test-costs.json: ${Object.keys(costs).length} files of ${MIN_SECONDS} s or more, from ci run ${run}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
