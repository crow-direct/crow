import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicClient, http, type PublicClient } from 'viem';
import { Program, verdictFolder } from './parties.ts';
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
  send?: (c: VerdictContext) => Promise<{ code: number | string; out: string } | void>;
  expect?: RegExp;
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
  const marks = { buyer: c.buyer.out.length, seller: c.seller.out.length, errors: c.world.errors.length };
  let id: string | null = null;
  let outcome: string | null = null;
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
    if (id && judge) {
      const third = await c.buyer.run(['check', id, '--work', 'work.md', '--judge', judge]);
      if (third.code !== 0 || !third.out.includes('THIS VERDICT CHECKS OUT')) problems.push(`check with the judge's address from discovery (${judge}) exited ${third.code}: ${third.out.trim().split('\n')[0]}`);
    }
    const after = await c.rulesLogs();
    if (after !== before) problems.push(`money: the verdict moved the chain: ${after - before} new logs on the rules contract`);
  } catch (e) {
    problems.push(String((e as Error).message));
  }
  const warn = /\bwarn|problem|retry|could not|failed|refus|stuck|timed out|NOT CHECKED/i;
  const warnings = [...c.buyer.out.slice(marks.buyer).split('\n').filter((l) => !l.startsWith('$ node') && warn.test(l)).map((l) => `buyer: ${l.slice(0, 300)}`), ...c.seller.out.slice(marks.seller).split('\n').filter((l) => !l.startsWith('$ node') && warn.test(l)).map((l) => `seller: ${l.slice(0, 300)}`), ...c.world.errors.slice(marks.errors).map((l) => `operators: ${l.slice(0, 300)}`)];
  const clean = problems.length === 0 && warnings.length === 0;
  return { run, id, outcome, clean, problems, warnings, ms: Date.now() - t0, steps, ...(clean ? {} : { tails: { buyer: c.buyer.out.slice(marks.buyer).slice(-6000), seller: c.seller.out.slice(marks.seller).slice(-6000), operators: c.world.errors.slice(marks.errors).join('\n').slice(-3000) } }) };
}
