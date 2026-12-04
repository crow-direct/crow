import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { liveModel, STUB_POLICIES, stubModel, type Model, type StubPolicy } from './models.ts';
import { buildReport, renderReport } from './report.ts';
import { costMicroUsd, readRecords, runFamily, servedMatches, worstCaseMicroUsd } from './run.ts';
import { buildTrials, HERE, loadConfig, loadSmokeTasks, loadTasks, loadWordings, PLACEHOLDERS, sha256, trialsSha256, WORDING_BLOCKS, WORDINGS_FILE, type Config, type Family, type Trial, type WordingSet } from './trials.ts';

const USAGE = `node tools/selection-bench/bench.ts <command> [options]

  build                       write every page and prompt, with sha256 hashes, to <out>/build
  build --register            also write tools/selection-bench/manifest.json, which a live run must match
  plan                        project each family's cost from the measured prompts
  run --family <id> --stub <policy>   run a family with a stub model (${STUB_POLICIES.join(', ')})
  run --family <id> --live    run a family live; refused unless bench.json says liveApproved: true
  smoke --family <id>         3 live prompts outside the 50 tasks, to <out>/smoke; refused unless smokeApproved: true
  report                      write <out>/report.md and <out>/report.json
  reword --family <id>        ask one family's model to rewrite the payment blocks; appends a wording set to wordings.json for review; refused unless rewordApproved: true

  --out <dir>                 output folder (default reports/scratch/selection-bench)
  --limit <n>                 run at most n calls`;

const EXPECTED_OUTPUT_TOKENS = 3000;

export const MANIFEST_FILE = join(HERE, 'manifest.json');

interface Manifest {
  seed: string;
  trialsSha256: string;
  tasksSha256: string;
  wordingsSha256: string;
  trials: Array<{ runId: string; promptSha256: string; targetSlot: number; wordingSet: string; systemPrompt: string; file: string }>;
}

function manifestOf(config: Config, trials: Trial[]): Manifest {
  return {
    seed: config.seed,
    trialsSha256: trialsSha256(trials),
    tasksSha256: sha256(readFileSync(join(HERE, 'tasks.json'))),
    wordingsSha256: sha256(readFileSync(WORDINGS_FILE)),
    trials: trials.map((t) => ({ runId: t.runId, promptSha256: t.promptSha256, targetSlot: t.targetSlot, wordingSet: t.wordingSet, systemPrompt: t.systemPrompt, file: join('prompts', t.task, `${t.condition}.txt`) })),
  };
}

function writeBuild(out: string, config: Config, trials: Trial[], register: boolean): string {
  const dir = join(out, 'build');
  for (const t of trials) {
    mkdirSync(join(dir, 'prompts', t.task), { recursive: true });
    writeFileSync(join(dir, 'prompts', t.task, `${t.condition}.txt`), `${t.system}\n\n${t.user}`);
  }
  const body = `${JSON.stringify(manifestOf(config, trials), null, 2)}\n`;
  writeFileSync(join(dir, 'manifest.json'), body);
  if (register) writeFileSync(MANIFEST_FILE, body);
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

export function liveGate(config: Config, family: Family, env: Readonly<Record<string, string | undefined>>, kind: 'run' | 'smoke' | 'reword', git: GitState, trials?: Trial[]): ReturnType<typeof liveModel> {
  if (kind === 'run' && !config.liveApproved) return 'live runs are refused: bench.json says liveApproved: false. Rafa approves a live run after his and Fable\'s review, by a reviewed commit that sets it to true.';
  if (kind === 'smoke' && !config.smokeApproved) return 'the smoke run is refused: bench.json says smokeApproved: false.';
  if (kind === 'reword' && !config.rewordApproved) return 'reword is refused: bench.json says rewordApproved: false.';
  if (kind === 'run') {
    if (!existsSync(MANIFEST_FILE)) return 'live runs need the registered prompts: run build --register and commit tools/selection-bench/manifest.json first';
    const m = JSON.parse(readFileSync(MANIFEST_FILE, 'utf8')) as Manifest;
    if (m.trialsSha256 !== trialsSha256(trials ?? [])) return `the prompts differ from the registered manifest (${m.trialsSha256.slice(0, 12)}); a live run uses only the registered prompts`;
  }
  if (git.dirty.length) return `live calls need a clean tools/selection-bench at a commit, so every record names the code that made it; uncommitted: ${git.dirty.join(', ')}`;
  return liveModel(family, env);
}

export async function main(argv: string[], env: Readonly<Record<string, string | undefined>> = process.env, git: () => GitState = gitState): Promise<number> {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: { family: { type: 'string' }, stub: { type: 'string' }, live: { type: 'boolean' }, out: { type: 'string' }, limit: { type: 'string' }, register: { type: 'boolean' }, from: { type: 'string' } } });
  const cmd = positionals[0];
  const out = resolve(values.out ?? 'reports/scratch/selection-bench');
  const config = loadConfig();
  const trials = buildTrials(config, loadTasks());
  if (cmd === 'build') {
    console.log(`wrote ${trials.length} prompts to ${writeBuild(out, config, trials, values.register === true)}${values.register ? `, and registered them in ${MANIFEST_FILE}` : ''}`);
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
      const m = liveGate(config, family, env, 'run', g, trials);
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
  if (cmd === 'reword') {
    const family = config.families.find((f) => f.id === values.family);
    if (!family) {
      console.error(`--family must be one of ${config.families.map((f) => f.id).join(', ')}`);
      return 2;
    }
    const m = liveGate(config, family, env, 'reword', git());
    if (typeof m === 'string') {
      console.error(m);
      return 3;
    }
    const r = await reword(config, family, m, values.from ?? 'claude-a', out);
    if (typeof r === 'string') {
      console.error(r);
      return 5;
    }
    console.log(`added wording set ${r.id} by ${r.author} to ${WORDINGS_FILE}. Review it with git diff, then commit it or drop it.`);
    return 0;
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

export const REWORD_SYSTEM = [
  'You rewrite short passages for sellers\' web pages.',
  'Rewrite each passage below in your own words, as a seller would put it on its own page.',
  'Keep every fact, number, condition, party and promise exactly; add nothing and leave nothing out.',
  'Keep each placeholder in braces, such as {hours}, {fee} and {offerId}, exactly as written, and keep any URL and product name unchanged.',
  'Keep the markdown bold opening phrase in place if a passage has one. Keep roughly the same length.',
  'Answer with one JSON object and nothing else, with the keys payFirst, offer, offerClean and selfJudged.',
].join('\n');

export function checkRewording(source: WordingSet, candidate: unknown): string[] {
  const problems: string[] = [];
  if (typeof candidate !== 'object' || candidate === null) return ['not a JSON object'];
  const c = candidate as Record<string, unknown>;
  for (const b of WORDING_BLOCKS) {
    const text = c[b];
    if (typeof text !== 'string' || text.trim() === '') {
      problems.push(`${b}: missing`);
      continue;
    }
    for (const ph of PLACEHOLDERS[b]) if (!text.includes(ph)) problems.push(`${b}: lost ${ph}`);
    const extra = (text.match(/\{[a-zA-Z]+\}/g) ?? []).filter((ph) => !PLACEHOLDERS[b].includes(ph));
    if (extra.length) problems.push(`${b}: unknown placeholder ${extra.join(', ')}`);
    const ratio = text.length / source[b].length;
    if (ratio < 0.6 || ratio > 1.6) problems.push(`${b}: ${Math.round(ratio * 100)}% of the source length`);
  }
  for (const b of ['offer', 'offerClean'] as const) if (typeof c[b] === 'string' && !(c[b] as string).includes('Crow')) problems.push(`${b}: no longer names Crow`);
  if (typeof c.offer === 'string' && !(c.offer as string).includes('https://crow.direct/ref/take.txt')) problems.push('offer: lost the take.txt link');
  return problems;
}

export async function reword(config: Config, family: Family, model: Model, fromId: string, out: string, file = WORDINGS_FILE): Promise<WordingSet | string> {
  const sets = loadWordings(file);
  const source = sets.find((w) => w.id === fromId);
  if (!source) return `no wording set ${fromId} in ${file}`;
  const user = JSON.stringify(Object.fromEntries(WORDING_BLOCKS.map((b) => [b, source[b]])), null, 2);
  const worst = worstCaseMicroUsd(family, REWORD_SYSTEM.length + user.length, config.maxOutputTokens);
  if (worst > config.rewordCapUsd * 1_000_000) return `one reword call could cost up to USD ${(worst / 1e6).toFixed(4)}, over the cap of USD ${config.rewordCapUsd}`;
  const reply = await model({ system: REWORD_SYSTEM, user, maxOutputTokens: config.maxOutputTokens });
  const dir = join(out, 'reword');
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  writeFileSync(join(dir, `${family.id}-${stamp}.json`), `${JSON.stringify({ family: family.id, from: fromId, reply }, null, 2)}\n`);
  console.log(`USD ${(costMicroUsd(family, reply.inputTokens, reply.outputTokens) / 1e6).toFixed(4)}, served ${reply.served ?? 'no model ID'}${servedMatches(family, reply.served) ? '' : ' (does not match acceptServed)'}`);
  if (!reply.ok) return `no rewording: ${reply.code}`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(reply.text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/, '$1'));
  } catch {
    return 'the rewording is not one JSON object; nothing was added';
  }
  const problems = checkRewording(source, parsed);
  if (problems.length) return `the rewording was refused: ${problems.join('; ')}. Nothing was added; the reply is in ${dir}`;
  const p = parsed as Record<string, string>;
  const taken = new Set(sets.map((w) => w.id));
  let n = 0;
  while (taken.has(`${family.id}-${String.fromCharCode(97 + n)}`)) n++;
  const set: WordingSet = { id: `${family.id}-${String.fromCharCode(97 + n)}`, author: reply.served ?? family.model, authorFamily: family.id, payFirst: p.payFirst as string, offer: p.offer as string, offerClean: p.offerClean as string, selfJudged: p.selfJudged as string };
  const doc = JSON.parse(readFileSync(file, 'utf8')) as { note: string; sets: WordingSet[] };
  doc.sets.push(set);
  writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
  return set;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = await main(process.argv.slice(2));
