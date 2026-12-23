#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const vault = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repo = resolve(vault, '..');
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const fail = (message) => {
  console.error(message);
  process.exit(1);
};

const listPath = resolve(value('--list', join(vault, 'script', 'mutants.json')));
const build = value('--build', 'fast');
const jobs = value('--jobs', '3');
const timeoutMin = Number(value('--timeout-min', '30'));
const [shard, shards] = value('--shard', '1/1').split('/').map(Number);
const only = value('--only', '');
const scratchRoot = resolve(value('--scratch', join(repo, 'reports', 'scratch', 'vault-mutation')));
const seed = '0x7a01';

const list = JSON.parse(readFileSync(listPath, 'utf8'));
const mutants = list.mutants;
const light = flag('--light');
const ids = new Set();
for (const m of mutants) {
  if (ids.has(m.id)) fail(`repeated mutant id ${m.id}`);
  ids.add(m.id);
}
const occurrences = (text, find) => text.split(find).length - 1;
const stale = (m) => occurrences(readFileSync(join(vault, m.file), 'utf8'), m.find) !== 1;

if (flag('--check')) {
  const bad = mutants.filter(stale);
  for (const m of bad) console.log(`stale ${m.id} ${m.file}: ${m.what}`);
  console.log(`${mutants.length - bad.length} of ${mutants.length} mutants apply exactly once`);
  process.exit(bad.length === 0 ? 0 : 1);
}

const hashTree = (dir) =>
  readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name))
    .sort()
    .map((p) => [p.slice(dir.length), createHash('sha256').update(readFileSync(p)).digest('hex')]);
const sha = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const srcHash = () => sha(hashTree(join(vault, 'src')));
const srcBefore = srcHash();

const run = `${light ? 'light' : build}-${flag('--quick') ? 'quick-' : flag('--rest') ? 'rest-' : ''}${shard}of${shards}`;
const copy = join(scratchRoot, run);
const resultsPath = join(scratchRoot, `mutation-${run}.json`);
if (!copy.startsWith(join(repo, 'reports')) && !flag('--scratch')) fail(`refusing to write outside reports/: ${copy}`);
const saved = flag('--resume') && existsSync(copy) && existsSync(resultsPath) ? JSON.parse(readFileSync(resultsPath, 'utf8')) : null;
if (saved) {
  cpSync(join(vault, 'src'), join(copy, 'src'), { recursive: true });
} else {
  rmSync(copy, { recursive: true, force: true });
  mkdirSync(copy, { recursive: true });
  for (const name of ['src', 'test', 'script', 'deployments', 'foundry.toml', 'remappings.txt']) {
    cpSync(join(vault, name), join(copy, name), { recursive: true });
  }
  symlinkSync(join(vault, 'lib'), join(copy, 'lib'));
  rmSync(join(copy, 'test', 'symbolic'), { recursive: true, force: true });
}
if (light && !saved) {
  const keep = new Set(list.lightTests);
  const all = readdirSync(join(copy, 'test'), { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && e.name.endsWith('.sol'))
    .map((e) => join(e.parentPath, e.name));
  for (const file of all) if (!keep.has(file.slice(copy.length + 1))) rmSync(file);
  rmSync(join(copy, 'script', 'Deploy.s.sol'));
}

const fastSkip = ['test/Vectors.t.sol', 'test/fuzz/Arithmetic.fuzz.t.sol'];
const toml = join(copy, 'foundry.toml');
const fullToml = readFileSync(toml, 'utf8');
if (build === 'fast' && !light && !saved) {
  for (const file of fastSkip) rmSync(join(copy, file), { force: true });
  if (!/^optimizer = true$/m.test(fullToml)) fail(`${toml} has no optimizer line to adjust`);
  writeFileSync(
    toml,
    `${fullToml.replace(/^optimizer = true$/m, 'optimizer = false')}
[profile.default.optimizer_details]
peephole = false
inliner = false
jumpdestRemover = false
orderLiterals = false
deduplicate = false
cse = false
constantOptimizer = false
yul = true

[profile.default.optimizer_details.yulDetails]
stackAllocation = true
optimizerSteps = ""
`,
  );
}

const forge = (extra) => {
  const started = Date.now();
  const r = spawnSync('forge', ['test', '-j', jobs, '--fuzz-seed', seed, '--json', ...extra], {
    cwd: copy,
    encoding: 'utf8',
    maxBuffer: 1 << 30,
    timeout: timeoutMin * 60_000,
    env: { ...process.env, FOUNDRY_PROFILE: 'default' },
  });
  const seconds = Math.round((Date.now() - started) / 1000);
  if (r.error && r.error.code === 'ETIMEDOUT') return { verdict: 'timeout', seconds };
  const line = r.stdout.split('\n').find((l) => l.startsWith('{'));
  if (!line) return { verdict: 'not compiled', seconds, detail: (r.stderr || r.stdout).slice(-4000) };
  const failed = [];
  let passed = 0;
  for (const [suite, s] of Object.entries(JSON.parse(line))) {
    for (const [test, t] of Object.entries(s.test_results)) {
      if (t.status === 'Failure') failed.push(`${suite.split(':').pop()}.${test.split('(')[0]}`);
      if (t.status === 'Success') passed += 1;
    }
  }
  return { verdict: failed.length ? 'failed' : 'passed', failed, passed, seconds };
};

console.log(`baseline (${light ? 'light tests, full' : build} build) in ${copy}`);
let baseline = saved ? { verdict: 'passed', passed: saved.baseline.passed, failed: saved.baseline.leftOut, seconds: 0 } : forge([]);
for (let i = 0; build === 'fast' && !light && baseline.verdict === 'not compiled' && i < 8; i += 1) {
  const at = /YulException[\s\S]*?--> (test\/[^:\s]+\.sol)/.exec(baseline.detail || '');
  if (!at || !existsSync(join(copy, at[1]))) break;
  console.log(`left out of the fast build (stack too deep without the optimizer): ${at[1]}`);
  rmSync(join(copy, at[1]));
  fastSkip.push(at[1]);
  baseline = forge([]);
}
if (baseline.verdict !== 'passed' && baseline.verdict !== 'failed') {
  fail(`the baseline did not run: ${baseline.verdict}\n${baseline.detail || ''}`);
}
const skip = [...new Set(baseline.failed.map((f) => f.split('.').pop()))];
console.log(`baseline: ${baseline.passed} passed, ${baseline.failed.length} failed and left out, ${baseline.seconds} s`);
const filter = skip.length ? ['--no-match-test', `^(${skip.join('|')})$`] : [];

const chosen = mutants
  .filter((m) => !light || !m.file.includes('modules/holdback'))
  .filter((m) => !flag('--quick') || m.quick)
  .filter((m) => !flag('--rest') || !m.quick)
  .filter((m, i) => (only ? only.split(',').includes(m.id) : i % shards === shard - 1))
  .sort((a, b) => (only ? only.split(',').indexOf(a.id) - only.split(',').indexOf(b.id) : 0))
  .filter((m) => !stale(m) || console.log(`stale ${m.id}`));
const results = saved ? saved.results : [];
for (const m of chosen) {
  if (results.some((r) => r.id === m.id)) continue;
  const path = join(copy, m.file);
  const original = readFileSync(path, 'utf8');
  writeFileSync(path, original.replace(m.find, () => m.replace));
  const r = forge(['--fail-fast', ...filter]);
  writeFileSync(path, original);
  if (srcHash() !== srcBefore) fail('the checkout\'s vault/src changed during the run');
  const verdict = r.verdict === 'failed' ? 'killed' : r.verdict === 'passed' ? 'survived' : r.verdict;
  results.push({ id: m.id, file: m.file, what: m.what, money: Boolean(m.money), verdict, by: (r.failed || []).slice(0, 3), seconds: r.seconds });
  console.log(`${m.id} ${verdict} ${r.seconds} s ${(r.failed || [])[0] || ''} | ${m.what}`);
  writeFileSync(resultsPath, JSON.stringify({ build, seed, shard: `${shard}/${shards}`, baseline: { passed: baseline.passed, leftOut: skip, filesLeftOut: build === 'fast' && !light ? fastSkip : [], light }, results }, null, 2));
}
const count = (v) => results.filter((r) => r.verdict === v).length;
console.log(`${results.length} mutants: ${count('killed')} killed, ${count('survived')} survived, ${count('not compiled')} not compiled, ${count('timeout')} timeout`);
console.log(`results: ${resultsPath}`);
