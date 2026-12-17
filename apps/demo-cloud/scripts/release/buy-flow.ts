import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicClient, http, type Hex, type PublicClient } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { LIVE_ABIS } from '@holdback/settlement/live';
import { reconcile, type FeeSchedule } from './money.ts';
import { buyerFolder, freePort, MOST, order, Program, sellerApi, sellerFolder, sellerProgram, token, type SellerApi } from './parties.ts';
import { LocalWorld, sleep, type WorldOptions } from './world.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const BANNER = /A refused result alerts by the log; the adapter fetches it again/;
const STAGES = ['None', 'Held', 'Delivered', 'FallbackJudging', 'Escalated', 'Released', 'Refunded', 'Settled'];

export interface RunResult {
  run: number;
  id: string | null;
  outcome: string | null;
  clean: boolean;
  problems: string[];
  warnings: string[];
  ms: number;
  steps: string[];
  tails?: Record<string, string>;
}

export interface Hooks {
  quote?: (c: BuyContext, args: string[]) => Promise<{ out: string; code: number | string }>;
  approve?: (c: BuyContext, args: string[]) => Promise<{ args: string[]; out: string; code: number | string }>;
  during?: (c: BuyContext) => Promise<void>;
  expect?: { outcome?: string; stage?: string; work?: boolean };
}

export class BuyContext {
  world!: LocalWorld;
  api!: SellerApi;
  seller!: Program;
  buyer!: Program;
  sellerKey = generatePrivateKey();
  jobToken = token();
  quoteUrl = '';
  defaultsUrl = '';
  client!: PublicClient;
  deals: string[] = [];
  readonly order = order();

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
    this.api = await sellerApi(this.jobToken, () => this.order.result, { tokenId: String(this.world.deployment.token.address).toLowerCase() });
    const sellerDir = join(this.dir, 'seller');
    sellerFolder(sellerDir, this.api.port, await freePort());
    this.seller = sellerProgram(sellerDir, { ...this.env(), HOLDBACK_KEY: this.sellerKey }, this.jobToken);
    await this.startSeller();
    const buyerDir = join(this.dir, 'buyer');
    buyerFolder(buyerDir);
    this.buyer = new Program('buy.mjs', buyerDir, join(buyerDir, 'buy.mjs'), this.env());
  }

  async startSeller(): Promise<void> {
    const from = this.seller.out.length;
    void this.seller.start(['seller.json']);
    const m = await this.seller.until(/serves POST (http:\/\/127\.0\.0\.1:\d+)\/quote/, 120_000, from);
    this.quoteUrl = `${m[1]}/quote`;
    this.defaultsUrl = `${m[1]}/defaults`;
  }

  get sellerAddress(): string {
    return privateKeyToAccount(this.sellerKey).address.toLowerCase();
  }

  async stage(id: string): Promise<string> {
    const d = (await this.client.readContract({ address: this.world.deployment.rules as Hex, abi: LIVE_ABIS.rules as J, functionName: 'dealOf', args: [id as Hex] })) as J;
    return STAGES[Number(d.stage)] ?? String(d.stage);
  }

  async operatorsSay(id: string): Promise<string[]> {
    return Promise.all(
      this.world.urls.map(async (u) => {
        try {
          const r = await fetch(`${u}/v1/commitments/${id}`, { signal: AbortSignal.timeout(10_000) });
          const j = (await r.json()) as J;
          return String(j.escrowState ?? `${r.status} ${j.type ?? ''}`.trim());
        } catch (e) {
          return `unanswered: ${(e as Error).message}`;
        }
      }),
    );
  }

  async feeSchedule(): Promise<FeeSchedule | null> {
    const d = (await (await fetch(`${this.world.urls[0]}/.well-known/holdback.json`, { signal: AbortSignal.timeout(30_000) })).json()) as J;
    const f = d.fees?.operator;
    return f ? { to: f.to, bps: f.bps, min: BigInt(f.min), max: f.max === null ? null : BigInt(f.max) } : null;
  }

  async close(): Promise<void> {
    await this.seller.kill('SIGTERM').catch(() => undefined);
    await this.buyer?.kill().catch(() => undefined);
    await this.api.close();
    await this.world.close();
  }
}

const lastJson = (out: string): J | null => {
  for (const line of out.trim().split('\n').reverse()) {
    if (!line.startsWith('{')) continue;
    try {
      const j = JSON.parse(line);
      if (j.outcome !== undefined || j.approval !== undefined) return j;
    } catch {
      continue;
    }
  }
  return null;
};

export async function settledEverywhere(c: BuyContext, id: string, want: string, ms = 120_000): Promise<{ chain: string; ops: string[] }> {
  let chain = '';
  let ops: string[] = [];
  for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) {
    chain = await c.stage(id).catch((e) => `unread: ${(e as Error).message}`);
    ops = await c.operatorsSay(id);
    if (chain === want && ops.every((s) => s === want)) break;
  }
  return { chain, ops };
}

export async function buyOnce(c: BuyContext, run: number, hooks: Hooks = {}): Promise<RunResult> {
  const t0 = Date.now();
  const problems: string[] = [];
  const steps: string[] = [];
  const marks = { seller: c.seller.out.length, buyer: c.buyer.out.length, errors: c.world.errors.length };
  const want = hooks.expect?.outcome ?? 'Released';
  let id: string | null = null;
  let outcome: string | null = null;
  try {
    const quote = [c.quoteUrl, 'deals', JSON.stringify(c.order.scope), MOST, c.defaultsUrl];
    const q = hooks.quote ? await hooks.quote(c, quote) : await c.buyer.run(quote);
    steps.push(`quote: exit ${q.code}`);
    const shown = lastJson(q.out);
    id = shown?.commitmentId ?? null;
    if (q.code !== 3 || !id) throw new Error(`buy.mjs quote exited ${q.code}, not 3 with an offer:\n${q.out.slice(-1200)}`);
    c.deals.push(id);
    const line = q.out.split('\n').find((l) => !l.startsWith('{') && / buy\.mjs approve /.test(l));
    if (!line) throw new Error(`buy.mjs printed no approve command:\n${q.out.slice(-800)}`);
    const words = line.trim().split(/\s+/);
    const approve = words.slice(words.indexOf('approve'));
    const during = hooks.during?.(c).catch((e: Error) => void problems.push(`the fault did not happen: ${e.message}`));
    const a = hooks.approve ? await hooks.approve(c, approve) : await c.buyer.run(approve).then((r) => ({ ...r, args: approve }));
    await during;
    steps.push(`${a.args[0]}: exit ${a.code}`);
    const done = lastJson(a.out);
    outcome = done?.outcome ?? null;
    if (a.code !== 0) problems.push(`buy.mjs ${a.args[0]} exited ${a.code}`);
    if (outcome !== want) problems.push(`the buyer saw ${outcome}, not ${want}`);
    if (hooks.expect?.work !== false) {
      if (done?.work !== c.order.result) problems.push('the work the buyer opened is not the exact file');
      const saved = done?.saved?.work as string | undefined;
      const path = saved ? (saved.startsWith('/') ? saved : join(c.buyer.dir, saved)) : null;
      if (!path || !existsSync(path)) problems.push(`the work file was not saved: ${JSON.stringify(done?.saved)}`);
      else if (readFileSync(path, 'utf8') !== c.order.result) problems.push(`the saved work ${path} is not the exact file`);
    }
    const recLine = c.buyer.out.slice(marks.buyer).split('\n').find((l) => l.includes('"record"'));
    const record = recLine ? JSON.parse(recLine).record : null;
    if (!record?.saved && !record?.path && !record?.file) problems.push(`no receipt (deal record) saved: ${recLine ?? 'none printed'}`);
    else if (record.problems?.length) problems.push(`the receipt has problems: ${record.problems.join('; ')}`);
    const starts = c.api.starts.filter((s) => String(s.commitmentId).toLowerCase() === id!.toLowerCase());
    const keys = new Set(starts.map((s) => String(s.idempotencyKey)));
    if (starts.length === 0) problems.push("the seller's API was never asked to start this job");
    if (starts.some((s) => !s.idempotencyKey)) problems.push("a start reached the seller's API without an Idempotency-Key");
    if (keys.size > 1) problems.push(`the seller's API was asked to start this job under ${keys.size} idempotency keys, so it may run it ${keys.size} times`);
    const end = await settledEverywhere(c, id, hooks.expect?.stage ?? want);
    if (end.chain !== (hooks.expect?.stage ?? want)) problems.push(`on chain: ${end.chain}`);
    end.ops.forEach((s, i) => s !== (hooks.expect?.stage ?? want) && problems.push(`operator ${i + 1} says ${s}`));
    const money = await reconcile({ client: c.client, file: c.world.deployment, toBlock: await c.client.getBlockNumber({ cacheTime: 0 }), onlyIds: new Set([id.toLowerCase()]), fee: await c.feeSchedule() });
    for (const d of money.differences) problems.push(`money: ${d}`);
    for (const u of money.unread) problems.push(`money unread: ${u}`);
  } catch (e) {
    problems.push(String((e as Error).message));
  }
  const warnings = [...c.buyer.out.slice(marks.buyer).split('\n').filter((l) => /^\$ node/.test(l) === false && /\bwarn|problem|retry|could not|failed|refus|stuck|timed out/i.test(l) && !l.includes('"record"')).map((l) => `buyer: ${l.slice(0, 300)}`), ...c.seller.out.slice(marks.seller).split('\n').filter((l) => !BANNER.test(l) && /\bwarn|\berror|problem|retry|could not|failed|refus|stuck|timed out|lost/i.test(l)).map((l) => `seller: ${l.slice(0, 300)}`), ...c.world.errors.slice(marks.errors).map((l) => `operators: ${l.slice(0, 300)}`)];
  const clean = problems.length === 0 && warnings.length === 0;
  return { run, id, outcome, clean, problems, warnings, ms: Date.now() - t0, steps, ...(clean ? {} : { tails: { buyer: c.buyer.out.slice(marks.buyer).slice(-6000), seller: c.seller.out.slice(marks.seller).slice(-6000), operators: c.world.errors.slice(marks.errors).join('\n').slice(-3000) } }) };
}
