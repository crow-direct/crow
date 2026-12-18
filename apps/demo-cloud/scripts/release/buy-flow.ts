import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { createPublicClient, http, type Hex, type PublicClient } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { LIVE_ABIS } from '@holdback/settlement/live';
import { reconcile, type FeeSchedule } from './money.ts';
import { buyerFolder, freePort, outsideGit, MOST, order, Program, sellerApi, sellerFolder, sellerProgram, token, type SellerApi } from './parties.ts';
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
  evidence?: J;
  tails?: Record<string, string>;
}

export interface Hooks {
  quote?: (c: BuyContext, args: string[]) => Promise<{ out: string; code: number | string }>;
  approve?: (c: BuyContext, args: string[]) => Promise<{ args: string[]; out: string; code: number | string }>;
  during?: (c: BuyContext) => Promise<void>;
  expect?: { outcome?: string; stage?: string; work?: boolean };
  resumeBoth?: boolean;
  fault?: string;
  extraProblems?: (c: BuyContext) => string[];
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

  readonly alerts: Array<{ at: number; body: J }> = [];
  private alertServer: Server | null = null;

  private async alertReceiver(): Promise<string> {
    this.alertServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (d: Buffer) => chunks.push(d));
      req.on('end', () => {
        try {
          this.alerts.push({ at: Date.now(), body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        } catch {
          this.alerts.push({ at: Date.now(), body: { unreadable: true } });
        }
        res.writeHead(204).end();
      });
    });
    await new Promise<void>((resolve) => this.alertServer!.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.alertServer.address() as AddressInfo).port}/alerts`;
  }

  async start(): Promise<void> {
    outsideGit(this.dir);
    this.world = await LocalWorld.start(this.opts);
    this.client = createPublicClient({ transport: http(this.world.rpcUrl) }) as PublicClient;
    this.api = await sellerApi(this.jobToken, () => (this.opts.badWork || this.api.results <= (this.opts.badFirst ?? 0) ? JSON.stringify({ request: 'not the request', answers: {} }) : this.order.result), { ...(this.opts.stuckJob ? { pollsBefore: 1e9 } : {}), tokenId: String(this.world.deployment.token.address).toLowerCase(), ...(this.opts.sellerTiming?.['deliverWithinSec'] ? { deliverWithinSec: this.opts.sellerTiming['deliverWithinSec'] } : {}) });
    const sellerDir = join(this.dir, 'seller');
    const extra = { ...(this.opts.sellerConfig ?? {}) };
    if (extra['alerts'] === 'receiver') extra['alerts'] = { callback: await this.alertReceiver() };
    sellerFolder(sellerDir, this.api.port, await freePort(), this.opts.sellerTiming, this.opts.rubric, extra);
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

  async balances(addresses: string[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const a of addresses) out[a] = String(await this.client.readContract({ address: this.world.deployment.token.address as Hex, abi: LIVE_ABIS.token as J, functionName: 'balanceOf', args: [a as Hex] }));
    return out;
  }

  async parties(): Promise<Record<string, string>> {
    const d = (await (await fetch(`${this.world.urls[0]}/.well-known/holdback.json`, { signal: AbortSignal.timeout(30_000) })).json()) as J;
    const store = String(await this.client.readContract({ address: this.world.deployment.escrow as Hex, abi: LIVE_ABIS.escrow as J, functionName: 'getTokenStore', args: [this.world.deployment.rules as Hex] })).toLowerCase();
    const named: Record<string, string> = { seller: this.sellerAddress, escrow: store };
    for (const [role, a] of Object.entries(d.defaultAdjudicators ?? {})) named[`judge ${role}`] = String(a).toLowerCase();
    if (d.fees?.operator?.to) named['operator fee'] = String(d.fees.operator.to).toLowerCase();
    return named;
  }

  async close(): Promise<void> {
    await this.seller.kill('SIGTERM').catch(() => undefined);
    await this.buyer?.kill().catch(() => undefined);
    await this.api.close();
    if (this.alertServer) await new Promise<void>((resolve) => (this.alertServer!.closeAllConnections(), this.alertServer!.close(() => resolve())));
    await this.world.close();
  }
}

export const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');

export function checkReceipt(dir: string, out: string, id: string): { problems: string[]; redacted: J } {
  const lines = out.split('\n').filter((l) => l.startsWith('{') && l.includes('"record"'));
  const said = lines.length ? JSON.parse(lines.at(-1)!).record : null;
  if (!said?.file) return { problems: [`no receipt (deal record) saved: ${lines.at(-1) ?? 'none printed'}`], redacted: null };
  const path = String(said.file).startsWith('/') ? String(said.file) : join(dir, String(said.file));
  if (!existsSync(path)) return { problems: [`the receipt ${path} is missing`], redacted: null };
  const r = JSON.parse(readFileSync(path, 'utf8')) as J;
  const problems: string[] = [];
  if (r.record !== 'holdback-deal-record/1') problems.push(`the receipt is not a holdback-deal-record/1: ${r.record}`);
  if (String(r.commitmentId).toLowerCase() !== id.toLowerCase()) problems.push(`the receipt names ${r.commitmentId}, not ${id}`);
  const checks = (r.checks ?? []) as J[];
  for (const k of checks.filter((x) => x.ok === false)) problems.push(`the receipt's check failed: ${k.check}: ${String(k.how ?? k.why ?? '').slice(0, 200)}`);
  if ((r.disagreements ?? []).length) problems.push(`the operators disagree in the receipt: ${(r.disagreements as J[]).map((d) => d.section).join(', ')}`);
  const redacted = { file: path.split('/').slice(-2).join('/'), sha256: sha(readFileSync(path)), record: r.record, commitmentId: r.commitmentId, party: r.party, writtenAt: r.writtenAt, outcome: r.row?.outcome ?? r.outcome?.state ?? null, settledAt: r.row?.settledAt ?? null, transactions: r.row?.transactions ?? null, checks: { passed: checks.filter((x) => x.ok === true).length, notCheckable: checks.filter((x) => x.ok === null).map((x) => x.check), failed: checks.filter((x) => x.ok === false).map((x) => x.check) }, operators: (r.operators ?? []).map((o: J) => ({ operatorId: o.operatorId, receiptSigner: o.receiptSigner, answered: o.answered })) };
  return { problems, redacted };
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
  const commands: string[] = [];
  const evidence: J = { fault: hooks.fault ?? 'none', commands };
  try {
    const quote = [c.quoteUrl, 'deals', JSON.stringify(c.order.scope), MOST, c.defaultsUrl];
    const q = hooks.quote ? await hooks.quote(c, quote) : await c.buyer.run(quote);
    commands.push(`node buy.mjs <quote URL> deals '<scope>' ${MOST} <defaults URL>`);
    steps.push(`quote: exit ${q.code}`);
    const shown = lastJson(q.out);
    id = shown?.commitmentId ?? null;
    if (q.code !== 3 || !id) throw new Error(`buy.mjs quote exited ${q.code}, not 3 with an offer:\n${q.out.slice(-1200)}`);
    c.deals.push(id);
    const line = q.out.split('\n').find((l) => !l.startsWith('{') && / buy\.mjs approve /.test(l));
    if (!line) throw new Error(`buy.mjs printed no approve command:\n${q.out.slice(-800)}`);
    const words = line.trim().split(/\s+/);
    const approve = words.slice(words.indexOf('approve'));
    const named = await c.parties();
    const before = await c.balances(Object.values(named));
    evidence.initial = { block: String(await c.client.getBlockNumber({ cacheTime: 0 })), balances: Object.fromEntries(Object.entries(named).map(([k, a]) => [k, before[a]])) };
    const during = hooks.during?.(c).catch((e: Error) => void problems.push(`the fault did not happen: ${e.message}`));
    let a = hooks.approve ? await hooks.approve(c, approve) : await c.buyer.run(approve).then((r) => ({ ...r, args: approve }));
    await during;
    steps.push(`${a.args[0]}: exit ${a.code}`);
    commands.push(`node buy.mjs ${a.args.join(' ')}`);
    if (hooks.resumeBoth) {
      await settledEverywhere(c, id, 'Released', 120_000);
      const byDir = await c.buyer.run(['resume', 'deals']);
      steps.push(`resume deals: exit ${byDir.code}`);
      commands.push('node buy.mjs resume deals');
      const byId = await c.buyer.run(['resume', 'deals', id]);
      steps.push(`resume deals <id>: exit ${byId.code}`);
      commands.push(`node buy.mjs resume deals ${id}`);
      if (lastJson(byDir.out)?.work !== c.order.result) problems.push(`buy.mjs resume deals (the folder form) exited ${byDir.code} without the work: ${byDir.out.trim().split('\n').at(-1)!.slice(0, 200)}`);
      if (lastJson(byId.out)?.work !== c.order.result) problems.push(`buy.mjs resume deals <id> exited ${byId.code} without the work: ${byId.out.trim().split('\n').at(-1)!.slice(0, 200)}`);
      a = [byId, byDir].map((r, k) => ({ ...r, args: k === 0 ? ['resume', 'deals', id!] : ['resume', 'deals'] })).find((r) => r.code === 0 && lastJson(r.out)?.work) ?? { ...byId, args: ['resume', 'deals', id] };
    }
    const done = lastJson(a.out);
    outcome = done?.outcome ?? null;
    if (a.code !== 0) problems.push(`buy.mjs ${a.args[0]} exited ${a.code}`);
    if (outcome !== want) problems.push(`the buyer saw ${outcome}, not ${want}`);
    const known = sha(c.order.result);
    evidence.file = { expectedSha256: known, savedSha256: null as string | null };
    if (hooks.expect?.work !== false) {
      const saved = done?.saved?.work as string | undefined;
      const path = saved ? (saved.startsWith('/') ? saved : join(c.buyer.dir, saved)) : null;
      if (!path || !existsSync(path)) problems.push(`the work file was not saved: ${JSON.stringify(done?.saved ?? null)}`);
      else {
        evidence.file.savedSha256 = sha(readFileSync(path));
        if (evidence.file.savedSha256 !== known) problems.push(`the saved work ${path} has SHA-256 ${evidence.file.savedSha256}, not the known ${known}`);
      }
    }
    const receipt = checkReceipt(c.buyer.dir, a.out, id);
    problems.push(...receipt.problems);
    evidence.receipt = receipt.redacted;
    const starts = c.api.starts.filter((s) => String(s.commitmentId).toLowerCase() === id!.toLowerCase());
    const keys = new Set(starts.map((s) => String(s.idempotencyKey)));
    if (starts.length === 0) problems.push("the seller's API was never asked to start this job");
    if (starts.some((s) => !s.idempotencyKey)) problems.push("a start reached the seller's API without an Idempotency-Key");
    if (keys.size > 1) problems.push(`the seller's API was asked to start this job under ${keys.size} idempotency keys, so it may run it ${keys.size} times`);
    const end = await settledEverywhere(c, id, hooks.expect?.stage ?? want);
    if (end.chain !== (hooks.expect?.stage ?? want)) problems.push(`on chain: ${end.chain}`);
    end.ops.forEach((s, i) => s !== (hooks.expect?.stage ?? want) && problems.push(`operator ${i + 1} says ${s}`));
    const money = await reconcile({ client: c.client, file: c.world.deployment, toBlock: await c.client.getBlockNumber({ cacheTime: 0 }), onlyIds: new Set([id.toLowerCase()]), fee: await c.feeSchedule(), gas: true });
    for (const d of money.differences) problems.push(`money: ${d}`);
    for (const u of money.unread) problems.push(`money unread: ${u}`);
    const after = await c.balances(Object.values(named));
    const deal = money.deals[0];
    const delta = Object.fromEntries(Object.entries(named).map(([k, x]) => [k, String(BigInt(after[x]!) - BigInt(before[x]!))]));
    evidence.ledger = { fromEvents: deal ? { buyerDebit: deal.buyerDebit, hold: deal.terms ? String(BigInt(deal.terms.price) + BigInt(deal.terms.fee)) : null, sellerCredit: deal.sellerPayout, refund: deal.refund, judgeFee: deal.judgeFee, operatorFee: deal.operatorFee, gasWei: deal.gasWei, outcome: deal.outcome } : null, balanceDeltas: delta };
    if (deal?.outcome === 'accepted' && deal.terms && delta['seller'] !== deal.terms.price) problems.push(`the seller's balance rose by ${delta['seller']}, not the price ${deal.terms.price}`);
    if (delta['escrow'] !== '0' && deal?.outcome !== 'open') problems.push(`the escrow's token store changed by ${delta['escrow']} over a closed deal`);
    evidence.decision = deal?.decision ?? null;
    if (deal) {
      const times = async (b: string | null) => (b ? new Date(Number((await c.client.getBlock({ blockNumber: BigInt(b) })).timestamp) * 1000).toISOString() : null);
      evidence.timestamps = { started: new Date(t0).toISOString(), fundedBlock: deal.fundedBlock, fundedAt: await times(deal.fundedBlock), closedBlock: deal.closedBlock, closedAt: await times(deal.closedBlock), ended: new Date().toISOString() };
    }
    problems.push(...(hooks.extraProblems?.(c) ?? []));
  } catch (e) {
    problems.push(String((e as Error).message));
  }
  const warnings = [...c.buyer.out.slice(marks.buyer).split('\n').filter((l) => /^\$ node/.test(l) === false && /\bwarn|problem|retry|could not|failed|refus|stuck|timed out/i.test(l) && !l.includes('"record"')).map((l) => `buyer: ${l.slice(0, 300)}`), ...c.seller.out.slice(marks.seller).split('\n').filter((l) => !BANNER.test(l) && /\bwarn|\berror|problem|retry|could not|failed|refus|stuck|timed out|lost/i.test(l)).map((l) => `seller: ${l.slice(0, 300)}`), ...c.world.errors.slice(marks.errors).map((l) => `operators: ${l.slice(0, 300)}`)];
  const clean = problems.length === 0 && warnings.length === 0;
  return { run, id, outcome, clean, problems, warnings, ms: Date.now() - t0, steps, evidence, ...(clean ? {} : { tails: { buyer: c.buyer.out.slice(marks.buyer).slice(-6000), seller: c.seller.out.slice(marks.seller).slice(-6000), operators: c.world.errors.slice(marks.errors).join('\n').slice(-3000) } }) };
}
