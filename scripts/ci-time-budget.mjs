import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export function elapsedSeconds(run, jobs) {
  const start = Date.parse(run.run_attempt > 1 ? run.run_started_at : run.created_at);
  const ends = jobs.filter((j) => j.status === 'completed' && j.completed_at).map((j) => Date.parse(j.completed_at));
  return Math.round((Math.max(start, ...ends) - start) / 1000);
}

export function verdict(seconds, limitMinutes) {
  const span = (s) => `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
  const ok = seconds <= limitMinutes * 60;
  return { ok, line: `ci-time-budget: ${ok ? 'pass' : 'fail'}, ${span(seconds)} against a ${limitMinutes} min limit` };
}

function main() {
  const [repo, run, attempt, limit] = process.argv.slice(2);
  const gh = (path) => JSON.parse(execFileSync('gh', ['api', `repos/${repo}/actions/runs/${run}/attempts/${attempt}${path}`], { encoding: 'utf8' }));
  const { ok, line } = verdict(elapsedSeconds(gh(''), gh('/jobs?per_page=100').jobs), Number(limit));
  console.log(line);
  process.exit(ok ? 0 : 1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
