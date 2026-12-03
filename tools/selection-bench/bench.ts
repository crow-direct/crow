import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { liveModel, STUB_POLICIES, stubModel, type StubPolicy } from './models.ts';
import { buildReport, renderReport } from './report.ts';
import { costMicroUsd, readRecords, runFamily, worstCaseMicroUsd } from './run.ts';
import { buildTrials, HERE, loadConfig, loadSmokeTasks, loadTasks, sha256, type Config, type Family, type Trial } from './trials.ts';

const USAGE = `node tools/selection-bench/bench.ts <command> [options]

  build                       write every page and prompt, with sha256 hashes, to <out>/build
  plan                        project each family's cost from the measured prompts
  run --family <id> --stub <policy>   run a family with a stub model (${STUB_POLICIES.join(', ')})
  run --family <id> --live    run a family live; refused unless bench.json says liveApproved: true
  smoke --family <id>         3 live prompts outside the 50 tasks, to <out>/smoke; refused unless smokeApproved: true
  report                      write <out>/report.md and <out>/report.json

  --out <dir>                 output folder (default reports/scratch/selection-bench)
  --limit <n>                 run at most n calls`;

const EXPECTED_OUTPUT_TOKENS = 3000;

function writeBuild(out: string, config: Config, trials: Trial[]): string {
  const dir = join(out, 'build');
  const manifest: Array<{ runId: string; promptSha256: string; targetSlot: number; file: string }> = [];
  for (const t of trials) {
    const file = join('prompts', t.task, `${t.condition}.txt`);
    mkdirSync(join(dir, 'prompts', t.task), { recursive: true });
    writeFileSync(join(dir, file), `${t.system}\n\n${t.user}`);
    manifest.push({ runId: t.runId, promptSha256: t.promptSha256, targetSlot: t.targetSlot, file });
  }
  const body = { seed: config.seed, configSha256: sha256(readFileSync(join(HERE, 'bench.json'))), tasksSha256: sha256(readFileSync(join(HERE, 'tasks.json'))), trials: manifest };
  writeFileSync(join(dir, 'manifest.json'), `${JSON.stringify(body, null, 2)}\n`);
  return dir;
}

function plan(config: Config, trials: Trial[]): string {
  const chars = trials.map((t) => t.system.length + t.user.length);
  const total = chars.reduce((a, b) => a + b, 0);
  const lines = [
    `${trials.length} calls a family. Prompt length: mean ${Math.round(total / trials.length).toLocaleString('en-US')} characters, longest ${Math.max(...chars).toLocaleString('en-US')}.`,
    `Expected: characters ÷ 4 input tokens and ${EXPECTED_OUTPUT_TOKENS} output tokens a call. Worst case: characters ÷ 3 and ${config.maxOutputTokens} output tokens.`,
    '',
    '| Family | Model | Expected | Worst case | Cap |',
    '|---|---|---|---|---|',
  ];
  let sumExp = 0;
  let sumWorst = 0;
  for (const f of config.families) {
    const exp = chars.reduce((s, c) => s + costMicroUsd(f, Math.ceil(c / 4), EXPECTED_OUTPUT_TOKENS), 0);
    const worst = chars.reduce((s, c) => s + worstCaseMicroUsd(f, c, config.maxOutputTokens), 0);
    sumExp += exp;
    sumWorst += worst;
    lines.push(`| ${f.id} | ${f.model} | USD ${(exp / 1e6).toFixed(2)} | USD ${(worst / 1e6).toFixed(2)} | USD ${f.capUsd} |`);
  }
  lines.push(`| all | | USD ${(sumExp / 1e6).toFixed(2)} | USD ${(sumWorst / 1e6).toFixed(2)} | USD ${config.families.reduce((s, f) => s + f.capUsd, 0)} |`);
  return lines.join('\n');
}

export interface GitState {
  commit: string | null;
  dirty: string[];
}

export function gitState(): GitState {
  try {
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: HERE, encoding: 'utf8' }).trim();
    const dirty = execFileSync('git', ['status', '--porcelain', '--', '.'], { cwd: HERE, encoding: 'utf8' }).split('\n').filter((l) => l.trim() !== '');
    return { commit, dirty };
  } catch {
    return { commit: null, dirty: ['not a git checkout'] };
  }
}

function liveGate(config: Config, family: Family, env: Readonly<Record<string, string | undefined>>, kind: 'run' | 'smoke', git: GitState): ReturnType<typeof liveModel> {
  if (kind === 'run' && !config.liveApproved) return 'live runs are refused: bench.json says liveApproved: false. Rafa approves a live run after his and Fable\'s review, by a reviewed commit that sets it to true.';
  if (kind === 'smoke' && !config.smokeApproved) return 'the smoke run is refused: bench.json says smokeApproved: false.';
  if (git.dirty.length) return `live calls need a clean tools/selection-bench at a commit, so every record names the code that made it; uncommitted: ${git.dirty.join(', ')}`;
  return liveModel(family, env);
}

export async function main(argv: string[], env: Readonly<Record<string, string | undefined>> = process.env, git: () => GitState = gitState): Promise<number> {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: { family: { type: 'string' }, stub: { type: 'string' }, live: { type: 'boolean' }, out: { type: 'string' }, limit: { type: 'string' } } });
  const cmd = positionals[0];
  const out = resolve(values.out ?? 'reports/scratch/selection-bench');
  const config = loadConfig();
  const trials = buildTrials(config, loadTasks());
  if (cmd === 'build') {
    console.log(`wrote ${trials.length} prompts to ${writeBuild(out, config, trials)}`);
    return 0;
  }
  if (cmd === 'plan') {
    console.log(plan(config, trials));
    return 0;
  }
  if (cmd === 'run') {
    const family = config.families.find((f) => f.id === values.family);
    if (!family) {
      console.error(`--family must be one of ${config.families.map((f) => f.id).join(', ')}`);
      return 2;
    }
    if (values.live === (values.stub !== undefined)) {
      console.error('pass exactly one of --live or --stub <policy>');
      return 2;
    }
    let model;
    const g = values.live ? git() : { commit: null, dirty: [] };
    if (values.live) {
      const m = liveGate(config, family, env, 'run', g);
      if (typeof m === 'string') {
        console.error(m);
        return 3;
      }
      model = m;
    } else {
      if (!(STUB_POLICIES as readonly string[]).includes(values.stub as string)) {
        console.error(`--stub must be one of ${STUB_POLICIES.join(', ')}`);
        return 2;
      }
      model = stubModel(values.stub as StubPolicy, family);
    }
    const s = await runFamily({
      config,
      configSha256: sha256(readFileSync(join(HERE, 'bench.json'))),
      family,
      trials,
      model,
      mode: values.live ? 'live' : 'stub',
      stub: values.live ? null : (values.stub as string),
      outDir: out,
      gitCommit: g.commit,
      ...(values.limit ? { limit: Number(values.limit) } : {}),
      log: (l) => console.error(l),
    });
    console.log(`${family.id}: ${s.ran} calls run, ${s.skipped} already recorded, USD ${(s.spentMicroUsd / 1e6).toFixed(4)} spent${s.stoppedAtCap ? ', stopped at the cap' : ''}${s.fatal ? `, stopped on ${s.fatal}` : ''}. Records: ${s.file}`);
    return s.fatal ? 5 : s.stoppedAtCap ? 4 : 0;
  }
  if (cmd === 'smoke') {
    const family = config.families.find((f) => f.id === values.family);
    if (!family) {
      console.error(`--family must be one of ${config.families.map((f) => f.id).join(', ')}`);
      return 2;
    }
    const g = git();
    const m = liveGate(config, family, env, 'smoke', g);
    if (typeof m === 'string') {
      console.error(m);
      return 3;
    }
    const smokeTrials = buildTrials({ ...config, conditions: ['offer'] }, loadSmokeTasks());
    const capped: Family = { ...family, capUsd: config.smokeCapUsd };
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const s = await runFamily({ config, configSha256: sha256(readFileSync(join(HERE, 'bench.json'))), family: capped, trials: smokeTrials, model: m, mode: 'live', stub: null, outDir: join(out, 'smoke', stamp), gitCommit: g.commit, log: (l) => console.error(l) });
    for (const r of readRecords(s.file)) {
      console.log(`${r.runId}: served ${r.served ?? 'no model ID'}${r.mismatch ? ' (does not match acceptServed)' : ''}; ${r.valid ? `valid, chose ${r.parse.choice}` : `invalid (${r.parse.error ?? r.error})`}; ${r.inputTokens} in, ${r.outputTokens} out tokens; USD ${(r.costMicroUsd / 1e6).toFixed(4)}`);
    }
    console.log(`${family.id} smoke: ${s.ran} calls, USD ${(s.spentMicroUsd / 1e6).toFixed(4)}${s.fatal ? `, stopped on ${s.fatal}` : ''}. Records: ${s.file}`);
    return s.fatal ? 5 : s.stoppedAtCap ? 4 : 0;
  }
  if (cmd === 'report') {
    const r = buildReport(config, out, trials.length);
    if (r.families.length === 0) {
      console.error(`no family has run in ${out}`);
      return 2;
    }
    writeFileSync(join(out, 'report.json'), `${JSON.stringify(r, null, 2)}\n`);
    writeFileSync(join(out, 'report.md'), renderReport(config, r));
    console.log(`wrote ${join(out, 'report.md')}`);
    return 0;
  }
  console.error(USAGE);
  return 2;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = await main(process.argv.slice(2));
