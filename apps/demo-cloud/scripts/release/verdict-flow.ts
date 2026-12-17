import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicClient, http, type PublicClient } from 'viem';
import { outsideGit, Program, verdictFolder } from './parties.ts';
import type { RunResult } from './buy-flow.ts';
import { LocalWorld, type WorldOptions } from './world.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const REQUEST = {
  work: 'Written instructions for watering three office plants while the office is closed, in Markdown, at most 150 words. The facts: the fern gets 200 ml every 2 days; the cactus gets 50 ml once; the ivy gets no water; the watering can is under the sink.',
  format: 'text/markdown',
  criteria: [
    { weight: 60, text: 'For each plant, the instructions give the amount and timing the facts give.' },
    { weight: 40, text: 'The instructions say the watering can is under the sink.' },
  ],
  passMark: 300,
  checks: [{ id: 'no-hidden-text', type: 'hidden_characters_max', required: true, max: { total: 0 } }],
  attempts: 2,
  hours: 72,
};
export const WORK = '# Watering\n\n- Fern: 200 ml every 2 days.\n- Cactus: 50 ml, once.\n- Ivy: no water.\n\nThe watering can is under the sink.\n';

export interface VerdictHooks {
  send?: (c: VerdictContext) => Promise<{ code: number | string; out: string; problems?: string[]; recovered?: string[] }>;
  expect?: RegExp;
  fault?: string;
}

const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');

async function checkMatrix(c: VerdictContext, file: string, judge: string, outcome: string): Promise<string[]> {
  const dir = join(c.dir, 'third-person');
  rmSync(dir, { recursive: true, force: true });
  verdictFolder(dir);
  copyFileSync(join(c.buyer.dir, file), join(dir, file));
  writeFileSync(join(dir, 'work.md'), readFileSync(join(c.buyer.dir, 'work.md')));
  writeFileSync(join(dir, 'changed.md'), `${readFileSync(join(c.buyer.dir, 'work.md'), 'utf8')}\nChanged.\n`);
  const third = new Program('verdict.mjs (third person)', dir, join(dir, 'verdict.mjs'), {});
  const problems: string[] = [];
  const rows: Array<[string[], number, RegExp | null, string]> = [
    [['check', file, '--judge', judge, '--work', 'work.md'], 0, new RegExp(`THIS VERDICT CHECKS OUT[\\s\\S]*${outcome}`), 'the right judge and the exact file'],
    [['check', file, '--judge', judge, '--work', 'changed.md'], 1, /DOES NOT CHECK OUT/, 'a changed file'],
    [['check', file, '--judge', `0x${'11'.repeat(20)}`, '--work', 'work.md'], 1, /DOES NOT CHECK OUT/, 'another judge'],
    [['check', file, '--work', 'work.md'], 2, /NOT CHECKED/, 'no judge'],
    [['check', file, '--judge', judge], 0, /NOT CHECKED: WHICH FILE WAS JUDGED/, 'no file'],
  ];
  for (const [args, code, says, what] of rows) {
    const r = await third.run(args, 60_000);
    if (r.code !== code || (says && !says.test(r.out))) problems.push(`check with ${what} exited ${r.code}, not ${code}${says ? `, or said nothing like ${says}` : ''}: ${r.out.trim().split('\n').slice(-1)[0]!.slice(0, 160)}`);
  }
  return problems;
}

export class VerdictContext {
  world!: LocalWorld;
  buyer!: Program;
  seller!: Program;
  client!: PublicClient;
  chainEvents = 0;

  readonly dir: string;
  readonly opts: WorldOptions;

  constructor(dir: string, opts: WorldOptions = {}) {
    this.dir = dir;
    this.opts = opts;
  }

  env(): Record<string, string> {
    return { HOLDBACK_OPERATORS: this.world.urls.join(','), HOLDBACK_DEPLOYMENT: this.world.deploymentJson() };
  }

  async start(): Promise<void> {
    outsideGit(this.dir);
    this.world = await LocalWorld.start(this.opts);
    this.client = createPublicClient({ transport: http(this.world.rpcUrl) }) as PublicClient;
    for (const who of ['buyer', 'seller']) verdictFolder(join(this.dir, who));
    this.buyer = new Program('verdict.mjs (buyer)', join(this.dir, 'buyer'), join(this.dir, 'buyer', 'verdict.mjs'), this.env());
    this.seller = new Program('verdict.mjs (seller)', join(this.dir, 'seller'), join(this.dir, 'seller', 'verdict.mjs'), this.env());
    writeFileSync(join(this.seller.dir, 'request.json'), JSON.stringify(REQUEST, null, 2));
    writeFileSync(join(this.seller.dir, 'work.md'), WORK);
  }

  give(from: Program, file: string, to: Program): void {
    copyFileSync(join(from.dir, file), join(to.dir, file));
  }

  archive(run: number): void {
    for (const p of [this.buyer, this.seller]) {
      const to = join(p.dir, `run-${run}`);
      mkdirSync(to, { recursive: true });
      for (const f of readdirSync(p.dir)) if (f === 'terms.json' || f === 'buyer.card.json' || /^verdict-.*\.json$/.test(f) || (p === this.buyer && f === 'work.md')) renameSync(join(p.dir, f), join(to, f));
      if (!existsSync(join(this.seller.dir, 'work.md'))) writeFileSync(join(this.seller.dir, 'work.md'), WORK);
    }
  }

  async rulesLogs(): Promise<number> {
    return (await this.client.getLogs({ address: this.world.deployment.rules as `0x${string}`, fromBlock: BigInt(this.world.deployment.fromBlock), toBlock: 'latest' })).length;
  }

  async close(): Promise<void> {
    await this.world.close();
  }
}

export async function verdictOnce(c: VerdictContext, run: number, hooks: VerdictHooks = {}): Promise<RunResult> {
  const t0 = Date.now();
  const problems: string[] = [];
  const steps: string[] = [];
  const marks = { buyer: c.buyer.out.length, seller: c.seller.out.length, errors: c.world.errors.length, seen: c.world.seen.length };
  let id: string | null = null;
  let outcome: string | null = null;
  const evidence: J = { fault: hooks.fault ?? 'none', commands: ['node verdict.mjs card', 'node verdict.mjs offer request.json work.md --buyer buyer.card.json --yes', 'node verdict.mjs sign terms.json --yes', 'node verdict.mjs send terms.json work.md --yes', 'node verdict.mjs read terms.json work.md'] };
  const startBlock = await c.client.getBlockNumber({ cacheTime: 0 });
  const step = async (who: Program, args: string[], want = 0) => {
    const r = await who.run(args);
    steps.push(`${who.name} ${args[0]}: exit ${r.code}`);
    if (r.code !== want) throw new Error(`${who.name} ${args.join(' ')} exited ${r.code}, not ${want}:\n${r.out.slice(-1500)}`);
    return r.out;
  };
  try {
    if (run > 1) c.archive(run - 1);
    const before = await c.rulesLogs();
    await step(c.buyer, ['card']);
    c.give(c.buyer, 'buyer.card.json', c.seller);
    await step(c.seller, ['offer', 'request.json', 'work.md', '--buyer', 'buyer.card.json', '--yes']);
    c.give(c.seller, 'terms.json', c.buyer);
    await step(c.buyer, ['sign', 'terms.json', '--yes']);
    c.give(c.buyer, 'terms.json', c.seller);
    const sent = (await hooks.send?.(c)) ?? (await c.seller.run(['send', 'terms.json', 'work.md', '--yes']));
    steps.push(`seller send: exit ${sent.code}`);
    if (sent.recovered) evidence.commands.push(...sent.recovered);
    problems.push(...(sent.problems ?? []));
    const want = hooks.expect ?? /ACCEPTED, attempt 1 of 2/;
    outcome = /ACCEPTED|REJECTED|NOT SETTLED/.exec(sent.out)?.[0] ?? null;
    if (sent.code !== 0 || !want.test(sent.out)) throw new Error(`the seller's send ended ${sent.code}, without ${want}:\n${sent.out.slice(-1500)}`);
    c.give(c.seller, 'work.md', c.buyer);
    const read = await step(c.buyer, ['read', 'terms.json', 'work.md']);
    if (!read.includes('THIS VERDICT CHECKS OUT')) problems.push('the buyer\'s read does not say THIS VERDICT CHECKS OUT');
    const verdicts = readdirSync(c.buyer.dir).filter((f) => /^verdict-[0-9a-f]{8}-attempt-\d+\.json$/.test(f));
    id = verdicts.sort().at(-1) ?? null;
    if (!id) problems.push('the buyer saved no verdict file');
    const discovery = (await (await fetch(`${c.world.urls[0]}/.well-known/holdback.json`)).json()) as J;
    const judge = String(discovery.signedVerdicts?.adjudicator ?? '');
    if (!judge) problems.push('discovery names no signedVerdicts.adjudicator, so nobody can check the verdict as a third person');
    if (id && judge) problems.push(...(await checkMatrix(c, id, judge, outcome ?? '')));
    if (id) {
      const v = JSON.parse(readFileSync(join(c.buyer.dir, id), 'utf8')) as J;
      const seller = readdirSync(c.seller.dir).filter((f) => /^verdict-[0-9a-f]{8}-attempt-\d+\.json$/.test(f)).sort().at(-1);
      const theirs = seller ? (JSON.parse(readFileSync(join(c.seller.dir, seller), 'utf8')) as J) : null;
      if (!theirs || JSON.stringify(theirs.verdict) !== JSON.stringify(v.verdict)) problems.push("the buyer's and the seller's saved verdicts differ");
      if (v.verdict?.attempt !== 1) problems.push(`the verdict is attempt ${v.verdict?.attempt}, not 1`);
      evidence.decision = { verdictFile: id, termsId: v.verdict?.termsId, workId: v.verdict?.workId, attempt: v.verdict?.attempt, outcome: v.verdict?.outcome, recordHash: v.verdict?.recordHash, adjudicator: v.verdict?.adjudicator, decidedAt: v.verdict?.decidedAt };
      evidence.receipt = { file: id, sha256: sha(readFileSync(join(c.buyer.dir, id))), format: v.format, outcome: v.verdict?.outcome, attempt: v.verdict?.attempt, termsSha256: sha(readFileSync(join(c.buyer.dir, 'terms.json'))) };
    }
    evidence.file = { expectedSha256: sha(WORK), judgedSha256: sha(readFileSync(join(c.buyer.dir, 'work.md'))) };
    const after = await c.rulesLogs();
    if (after !== before) problems.push(`money: the verdict moved the chain: ${after - before} new logs on the rules contract`);
    const head = await c.client.getBlockNumber({ cacheTime: 0 });
    const logs = await c.client.getLogs({ fromBlock: startBlock + 1n, toBlock: head });
    if (logs.length) problems.push(`money: ${logs.length} logs on chain during the verdict, from ${[...new Set(logs.map((l) => l.address))].join(', ')}`);
    evidence.ledger = { logsOnChain: logs.length, blocks: `${startBlock + 1n} to ${head}` };
    const writes = [...new Set(c.world.seen.slice(marks.seen).filter((s) => s.method !== 'GET').map((s) => s.path.split('?')[0]))];
    evidence.writeRoutes = writes;
    if (writes.some((w) => w !== '/v1/verdicts')) problems.push(`the verdict wrote to ${writes.join(', ')}; only /v1/verdicts may take a write`);
    evidence.timestamps = { started: new Date(t0).toISOString(), decidedAt: evidence.decision?.decidedAt ?? null, ended: new Date().toISOString() };
  } catch (e) {
    problems.push(String((e as Error).message));
  }
  const warn = /\bwarn|problem|retry|could not|failed|refus|stuck|timed out|NOT CHECKED/i;
  const warnings = [...c.buyer.out.slice(marks.buyer).split('\n').filter((l) => !l.startsWith('$ node') && warn.test(l)).map((l) => `buyer: ${l.slice(0, 300)}`), ...c.seller.out.slice(marks.seller).split('\n').filter((l) => !l.startsWith('$ node') && warn.test(l)).map((l) => `seller: ${l.slice(0, 300)}`), ...c.world.errors.slice(marks.errors).map((l) => `operators: ${l.slice(0, 300)}`)];
  const clean = problems.length === 0 && warnings.length === 0;
  return { run, id, outcome, clean, problems, warnings, ms: Date.now() - t0, steps, evidence, ...(clean ? {} : { tails: { buyer: c.buyer.out.slice(marks.buyer).slice(-6000), seller: c.seller.out.slice(marks.seller).slice(-6000), operators: c.world.errors.slice(marks.errors).join('\n').slice(-3000) } }) };
}
