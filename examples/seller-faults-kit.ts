import { appendFileSync, existsSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSellerAdapter, type Deal, type Journal, type SellerAdapterCore } from './seller-adapter-core.ts';
import { loadConfig } from './seller-adapter.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export type Fault = 'pass' | 'down' | 'lose-reply' | 'hold' | 'hold-reply' | { status: number; body?: J } | { delayMs: number } | { rewrite: (body: J) => J };
export interface Seen {
  method: string;
  path: string;
  body?: string;
  status?: number;
  fault: string;
}
export interface FaultProxy {
  url: string;
  seen: Seen[];
  rule(fn: (method: string, path: string) => Fault): void;
  onReply(fn: ((method: string, path: string, status: number) => void) | undefined): void;
  close(): Promise<void>;
}

export async function startFaultProxy(target: string): Promise<FaultProxy> {
  const to = new URL(target);
  const seen: Seen[] = [];
  let rule: (method: string, path: string) => Fault = () => 'pass';
  let replied: ((method: string, path: string, status: number) => void) | undefined;
  const sockets = new Set<import('node:net').Socket>();
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const method = req.method ?? 'GET';
      const path = new URL(req.url ?? '/', 'http://proxy').pathname;
      const fault = rule(method, path);
      const entry: Seen = { method, path, ...(method === 'POST' && (req.headers['content-type'] ?? '').includes('json') ? { body: Buffer.concat(chunks).toString('utf8') } : {}), fault: typeof fault === 'string' ? fault : 'status' in fault ? `status ${fault.status}` : 'rewrite' in fault ? 'rewrite' : `delay ${fault.delayMs} ms` };
      seen.push(entry);
      if (fault === 'down') return void res.socket?.destroy();
      if (fault === 'hold') return;
      if (typeof fault === 'object' && 'status' in fault) return void res.writeHead(fault.status, { 'content-type': 'application/json' }).end(JSON.stringify(fault.body ?? { type: 'unavailable', detail: 'a fault the test injects' }));
      if (typeof fault === 'object' && 'delayMs' in fault) await new Promise((r) => setTimeout(r, fault.delayMs));
      const upstream = await new Promise<{ status: number; headers: Record<string, string>; body: Buffer }>((resolve, reject) => {
        const out = httpRequest({ host: to.hostname, port: to.port, method, path: req.url, headers: { ...req.headers, host: to.host } }, (r) => {
          const parts: Buffer[] = [];
          r.on('data', (c: Buffer) => parts.push(c));
          r.on('end', () => resolve({ status: r.statusCode ?? 502, headers: Object.fromEntries(Object.entries(r.headers).filter(([k, v]) => typeof v === 'string' && k !== 'transfer-encoding' && k !== 'connection')) as Record<string, string>, body: Buffer.concat(parts) }));
          r.on('error', reject);
        });
        out.on('error', reject);
        out.end(Buffer.concat(chunks));
      });
      entry.status = upstream.status;
      replied?.(method, path, upstream.status);
      if (fault === 'lose-reply') return void res.socket?.destroy();
      if (fault === 'hold-reply') return;
      if (typeof fault === 'object' && 'rewrite' in fault) {
        const text = JSON.stringify(fault.rewrite(JSON.parse(upstream.body.toString('utf8'))));
        const { 'content-length': _, ...headers } = upstream.headers; // eslint-disable-line @typescript-eslint/no-unused-vars
        return void res.writeHead(upstream.status, headers).end(text);
      }
      res.writeHead(upstream.status, upstream.headers).end(upstream.body);
    })().catch(() => res.socket?.destroy());
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}${to.pathname === '/' ? '' : to.pathname.replace(/\/$/, '')}`,
    seen,
    rule: (fn) => void (rule = fn),
    onReply: (fn) => void (replied = fn),
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

export interface AdapterRun {
  core: SellerAdapterCore;
  lines: string[];
  operators: FaultProxy[];
  api: FaultProxy;
  dead: boolean;
  crash(): Promise<void>;
  stop(): Promise<void>;
  deal(id: string): Deal | undefined;
  quote(body: J, key?: string): Promise<{ status: number; body: J }>;
}

export interface Disk {
  file: string;
  dir: string;
  read(): Journal | undefined;
  api?: FaultProxy;
}

export function sellerFiles(o: { template: J; scope: J; sellerApi: J; extra?: J }): Disk {
  const dir = mkdtempSync(join(tmpdir(), 'seller-faults-'));
  writeFileSync(join(dir, 'template.json'), JSON.stringify(o.template));
  const file = join(dir, 'seller.json');
  const journal = join(dir, 'journal.json');
  writeFileSync(file, JSON.stringify({ port: 0, pollMs: 50, journal, template: 'template.json', scope: o.scope, redelivery: { refetchEverySec: 0 }, sellerApi: o.sellerApi, ...o.extra }));
  return { file, dir, read: () => (existsSync(journal) ? (JSON.parse(readFileSync(journal, 'utf8')) as Journal) : undefined) };
}

export async function adapterRun(disk: Disk, o: { operators: readonly string[]; jobApi: string; env: Record<string, string>; crashWhen?: (j: Journal) => boolean; maxRecordBytes?: number }): Promise<AdapterRun> {
  const c = loadConfig(disk.file);
  const operators = await Promise.all(o.operators.map(startFaultProxy));
  const api = (disk.api ??= await startFaultProxy(o.jobApi));
  api.rule(() => 'pass');
  api.onReply(undefined);
  const lines: string[] = [];
  const timer: { id?: ReturnType<typeof setInterval> } = {};
  const run: AdapterRun = {
    core: undefined as never,
    lines,
    operators,
    api,
    dead: false,
    crash: async () => {
      if (run.dead) return;
      run.dead = true;
      clearInterval(timer.id);
      api.rule(() => 'down');
      await Promise.all(operators.map((p) => p.close()));
    },
    stop: async () => {
      clearInterval(timer.id);
      if (!run.dead) {
        run.dead = true;
        api.rule(() => 'down');
        await Promise.all(operators.map((p) => p.close()));
      }
      await run.core?.close();
    },
    deal: (id) => run.core.deals().find((d) => d.id === id),
    quote: async (body, key) => {
      const res = await run.core.handle(new Request('http://seller.test/quote', { method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) }, body: JSON.stringify(body) }));
      return { status: res.status, body: await res.json() };
    },
  };
  const sellerApi = JSON.parse(JSON.stringify(c.sellerApi));
  const base = String(sellerApi.baseUrl);
  sellerApi.baseUrl = base.replace(new URL(o.jobApi).origin, new URL(api.url).origin);
  run.core = await createSellerAdapter({ ...c, sellerApi, log: (l) => lines.push(l) }, { ...o.env, HOLDBACK_OPERATORS: operators.map((p) => p.url).join(',') }, {
    readText: (p) => readFileSync(p, 'utf8'),
    loadJournal: () => disk.read(),
    saveJournal: (journal) => {
      if (run.dead) return;
      const path = c.journal;
      writeFileSync(`${path}.tmp`, JSON.stringify(journal, null, 2));
      renameSync(`${path}.tmp`, path);
      if (o.crashWhen?.(journal)) void run.crash();
    },
    journalPath: c.journal,
    ...(o.maxRecordBytes === undefined ? {} : { maxRecordBytes: o.maxRecordBytes }),
  });
  timer.id = setInterval(() => run.dead || run.core.wake(), c.pollMs);
  run.core.wake();
  return run;
}

export async function until(what: string, ok: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) if (await ok()) return;
  throw new Error(`timed out waiting for ${what}`);
}

export interface Ledger {
  commitmentId: string;
  end: string;
  payerDebit: string;
  hold: string;
  sellerCredit: string;
  refund: string;
  adjudicationFee: string;
  operatorFee: string;
  gas: string;
  gasPaidBy: string;
  fileSha256: string | null;
  settledAt: string | null;
}

const sum = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n);
const lc = (a: unknown) => String(a).toLowerCase();

export function ledgerOf(events: J[], terms: J, end: string, gas: { wei: bigint; paidBy: string } = { wei: 0n, paidBy: 'none: SimChain has no gas' }, measuredPayerDebit?: bigint): Ledger {
  const postings = (type: string) => events.filter((e) => e.type === type).flatMap((e) => e.payload?.postings ?? []);
  const amount = (p: J) => BigInt(p.amount.amount);
  const payer = lc(terms.buyerPaymentAddress);
  const settled = ['settlement.released', 'settlement.refunded', 'settlement.reclaimed', 'commitment.settled'].flatMap(postings);
  const adjudicators = [terms.adjudication.adjudicator, terms.adjudication.fallbackAdjudicator, terms.adjudication.appealAdjudicator].map(lc);
  const funded = postings('hold.funded').filter((p) => lc(p.from) === payer);
  const hold = events.filter((e) => e.type === 'hold.funded').map((e) => BigInt(e.payload.amount.amount));
  const fee = events.filter((e) => e.type === 'fee.operator').map((e) => BigInt(e.payload.amount.amount));
  return {
    commitmentId: lc(events.find((e) => e.commitmentId)?.commitmentId ?? ''),
    end,
    payerDebit: (measuredPayerDebit ?? sum(funded.map(amount)) + sum(fee)).toString(),
    hold: sum(hold).toString(),
    sellerCredit: sum(settled.filter((p) => lc(p.to) === lc(terms.sellerPayoutAddress)).map(amount)).toString(),
    refund: sum(settled.filter((p) => lc(p.to) === payer).map(amount)).toString(),
    adjudicationFee: sum(settled.filter((p) => adjudicators.includes(lc(p.to))).map(amount)).toString(),
    operatorFee: sum(fee).toString(),
    gas: gas.wei.toString(),
    gasPaidBy: gas.paidBy,
    fileSha256: events.find((e) => e.type === 'delivery.submitted')?.payload?.plaintextSha256 ?? null,
    settledAt: events.find((e) => ['settlement.released', 'settlement.refunded', 'settlement.reclaimed', 'commitment.settled'].includes(e.type))?.at ?? null,
  };
}

export function checkLedger(l: Ledger, terms: J): string[] {
  const price = BigInt(terms.price.amount);
  const adj = BigInt(terms.adjudication.fee.amount);
  const n = (k: keyof Ledger) => BigInt(l[k] as string);
  const wrong: string[] = [];
  const want = (what: string, got: bigint, expected: bigint) => got !== expected && wrong.push(`${what}: ${got} base units, not ${expected}`);
  want('payer debit = hold + operator fee', n('payerDebit'), n('hold') + n('operatorFee'));
  want('hold = price + adjudication fee', n('hold'), price + adj);
  if (l.end === 'Released') {
    want('seller credit = price', n('sellerCredit'), price);
    want('adjudication fee paid', n('adjudicationFee'), adj);
    want('refund', n('refund'), 0n);
  } else if (l.end === 'Refunded') {
    want('seller credit', n('sellerCredit'), 0n);
    want('refund + adjudication fee = hold', n('refund') + n('adjudicationFee'), n('hold'));
  }
  return wrong;
}

export function writeLedger(row: string, l: Ledger): void {
  const file = process.env['REHEARSAL_LEDGER'];
  if (file) appendFileSync(file, `${JSON.stringify({ row, ...l })}\n`);
}
