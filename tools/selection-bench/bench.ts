import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { liveModel, STUB_POLICIES, stubModel, type StubPolicy } from './models.ts';
import { buildReport, renderReport } from './report.ts';
import { costMicroUsd, runFamily, worstCaseMicroUsd } from './run.ts';
import { buildTrials, HERE, loadConfig, loadTasks, sha256, type Config, type Trial } from './trials.ts';

const USAGE = `node tools/selection-bench/bench.ts <command> [options]

  build                       write every page and prompt, with sha256 hashes, to <out>/build
  plan                        project each family's cost from the measured prompts
  run --family <id> --stub <policy>   run a family with a stub model (${STUB_POLICIES.join(', ')})
  run --family <id> --live    run a family live; refused unless bench.json says liveApproved: true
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

export async function main(argv: string[], env: Readonly<Record<string, string | undefined>> = process.env): Promise<number> {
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
    if (values.live) {
      if (!config.liveApproved) {
        console.error('live runs are refused: bench.json says liveApproved: false. Rafa approves a live run after his and Fable\'s review, by a reviewed commit that sets it to true.');
        return 3;
      }
      const m = liveModel(family, env);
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
      ...(values.limit ? { limit: Number(values.limit) } : {}),
      log: (l) => console.error(l),
    });
    console.log(`${family.id}: ${s.ran} calls run, ${s.skipped} already recorded, USD ${(s.spentMicroUsd / 1e6).toFixed(4)} spent${s.stoppedAtCap ? ', stopped at the cap' : ''}. Records: ${s.file}`);
    return s.stoppedAtCap ? 4 : 0;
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
