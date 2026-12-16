import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomFillSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import nacl from 'tweetnacl';
import { generatePrivateKey } from 'viem/accounts';
import { packFiles } from '@holdback/core/crypto';
import { FILES_LIMITS } from '@holdback/judgment';
import { Agent } from '../../../examples/agent.ts';
import { asExpected, bytesOf, fileOffer, flight, KINDS, MAX_BYTES, runDeal, SIZES, view, WINDOW_SEC, type Desk, type Offered } from './files-deals.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const HOST = 'https://files.example.com';
const MIB = 1_048_576;
const only = process.argv.slice(2);
const runs = (name: string) => only.length === 0 || only.includes(name);

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const started = Date.now();
const log = (s: string) => console.log(`[${((Date.now() - started) / 1000).toFixed(1).padStart(6)}s] ${s}`);
const mib = (n: number) => Math.round((n / MIB) * 10) / 10;
const work = mkdtempSync(join(tmpdir(), 'files-rehearsal-'));

const held = new Map<string, Uint8Array>();
const reads: Array<{ at: number; path: string; status: number }> = [];
const answer = (method: string, url: string, body?: Uint8Array): Response => {
  if (!url.startsWith(`${HOST}/`)) return new Response('no route to this host in the rehearsal', { status: 599 });
  const { pathname } = new URL(url);
  const has = held.get(pathname);
  if (method === 'GET') {
    reads.push({ at: Date.now(), path: pathname, status: has ? 200 : 404 });
    return has ? new Response(Uint8Array.from(has)) : new Response(null, { status: 404 });
  }
  if (method !== 'PUT' || !body) return new Response(null, { status: 405 });
  if (has) return new Response(null, { status: 409 });
  if (createHash('sha256').update(body).digest('hex') !== pathname.slice(-64)) return new Response(null, { status: 400 });
  held.set(pathname, body);
  return new Response(null, { status: 201 });
};
const local = (async (url: string, init?: RequestInit) => answer(init?.method ?? 'GET', url, init?.body as Uint8Array | undefined)) as typeof fetch;

function bundle(): string {
  const out = join(work, 'bundle');
  const r = spawnSync('pnpm', ['exec', 'wrangler', 'deploy', '--dry-run', '--outdir', out, '-c', here('../wrangler.op1.jsonc')], { cwd: here('../../../'), encoding: 'utf8', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  if (r.status !== 0) throw new Error(`the Worker did not bundle: ${r.stderr}`);
  return join(out, 'worker.js');
}

class Meter {
  private socket!: WebSocket;
  private next = 1;
  private timer: ReturnType<typeof setInterval> | undefined;
  peak = { heap: 0, buffers: 0, isolate: 0, rss: 0 };

  private readonly url: string;

  constructor(url: string) {
    this.url = url;
  }

  async open(): Promise<void> {
    const targets = (await (await fetch(`${this.url}/json`)).json()) as J[];
    const ws = targets.find((t) => String(t.id).includes('op1'))?.webSocketDebuggerUrl as string;
    this.socket = new WebSocket(ws);
    await new Promise((ok, no) => {
      this.socket.addEventListener('open', ok, { once: true });
      this.socket.addEventListener('error', () => no(new Error(`no inspector at ${ws}`)), { once: true });
    });
    let busy = false;
    this.timer = setInterval(() => {
      if (busy) return;
      busy = true;
      void this.read().finally(() => (busy = false));
    }, 50);
  }

  private send(method: string): Promise<J> {
    const id = this.next++;
    return new Promise((ok) => {
      const hear = (m: MessageEvent) => {
        const answer = JSON.parse(String(m.data)) as J;
        if (answer.id !== id) return;
        this.socket.removeEventListener('message', hear);
        ok(answer.result);
      };
      this.socket.addEventListener('message', hear);
      this.socket.send(JSON.stringify({ id, method }));
    });
  }

  async read(): Promise<{ heap: number; buffers: number; isolate: number; rss: number }> {
    const u = await this.send('Runtime.getHeapUsage');
    const buffers = Number(u.backingStorageSize ?? 0);
    const now = { heap: Number(u.usedSize), buffers, isolate: Number(u.usedSize) + buffers, rss: rssOf() };
    for (const k of Object.keys(now) as Array<keyof typeof now>) this.peak[k] = Math.max(this.peak[k], now[k]);
    return now;
  }

  async settle(): Promise<{ heap: number; buffers: number; isolate: number; rss: number }> {
    await this.send('HeapProfiler.collectGarbage');
    const now = await this.read();
    this.peak = { ...now };
    return now;
  }

  close(): void {
    clearInterval(this.timer);
    this.socket.close();
  }
}

function rssOf(): number {
  const rows = execFileSync('ps', ['-axo', 'ppid=,rss=,comm='], { encoding: 'utf8' }).split('\n');
  return rows.map((r) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(r)).filter((m) => m && Number(m[1]) === process.pid && m[3]!.includes('workerd')).reduce((n, m) => n + Number(m![2]) * 1024, 0);
}

const named = { key: generatePrivateKey(), box: nacl.randomBytes(32) };
const script = bundle();
const require = createRequire(createRequire(import.meta.url).resolve('wrangler/package.json'));
const { convertV4MiniflareOptions, Miniflare } = require('miniflare') as J;
const { privateKeyToAccount } = await import('viem/accounts');
const mf = new Miniflare(convertV4MiniflareOptions({
  name: 'op1',
  modules: [{ type: 'ESModule', path: 'worker.js', contents: readFileSync(script, 'utf8') }],
  compatibilityDate: '2025-09-15',
  compatibilityFlags: ['nodejs_compat'],
  durableObjects: { WORLD: { className: 'World', useSQLite: true } },
  bindings: { NODE_INDEX: '0', SETTLEMENT: 'sim', MIN_WINDOW_SEC: '60', RATE_READS_PER_MIN: '100000', RATE_WRITES_PER_MIN: '10000', FILES_SELLERS: privateKeyToAccount(named.key).address },
  host: '127.0.0.1',
  port: 0,
  inspectorPort: 0,
  outboundService: async (req: J) => answer(req.method, req.url, req.method === 'PUT' ? new Uint8Array(await req.arrayBuffer()) : undefined),
  handleStructuredLogs: (l: J) => writeFileSync(join(work, 'worker.log'), `${l.level} ${l.message}\n`, { flag: 'a' }),
}));
const base = String(await mf.ready).replace(/\/+$/, '');
const urls = [base, base.replace('127.0.0.1', 'localhost')];
const inspector = String(await mf.getInspectorURL()).replace(/^ws/, 'http').replace(/\/+$/, '');
const index = ((await (await fetch(`${base}/.well-known/holdback.json`)).json()) as J).demo;
const meter = new Meter(inspector);
await meter.open();

const agent = (key = generatePrivateKey(), box = nacl.randomBytes(32)) => new Agent(urls, key, box);
const seller = agent(named.key, named.box);
const funded = async (a: Agent) => (await a.call('POST', '/v1/faucet', { address: a.address }), a);
await funded(seller);
const [primary, fallback, appeal] = index.adjudicators.map((a: J) => a.address);
const kinds = ((await seller.call('GET', '/v1/adjudicators')).items as J[]).map((a) => a.checkKinds.includes('files_present'));
log(`checkKinds names files_present on ${kinds.filter(Boolean).length} of ${kinds.length} judges`);

const desk: Desk = {
  seller, buyer: () => funded(agent()), clubId: index.clubId, judges: [primary, fallback, appeal], token: 'tUSD', stores: `${HOST}/`, send: local, say: log,
  links: (names, folder) => names.split('\n').filter(Boolean).map((n) => `${HOST}/${folder}${n}?grant=rehearsal`),
};
const noticesOf = async (o: Offered): Promise<string[]> => (await view(o)).notices ?? [];

const results: J[] = [];
async function measured(name: string, act: () => Promise<J>): Promise<void> {
  if (!runs(name)) return;
  reads.length = 0;
  const before = await meter.settle();
  const r = await act();
  const peak = { ...meter.peak };
  const row = { name, ...r, memoryMiB: { before: mib(before.isolate), peak: mib(peak.isolate), peakHeap: mib(peak.heap), peakBuffers: mib(peak.buffers), processPeak: mib(peak.rss) } };
  results.push(row);
  log(JSON.stringify(row));
  held.clear();
}
const sec = (ms: number) => Math.round(ms / 100) / 10;
const fetchSec = () => (reads.length ? sec(reads.at(-1)!.at - reads[0]!.at) : 0);

if (KINDS.some(runs)) log(`files: ${SIZES.real.photos} photos of ${SIZES.real.photoBytes} bytes and a log of ${SIZES.real.logBytes} bytes, ${bytesOf(SIZES.real)} bytes in all; terms allow ${MAX_BYTES}; each judge has ${WINDOW_SEC} s`);
const files = KINDS.some(runs) ? flight(join(work, 'flight'), 'real') : '';
for (const kind of KINDS) {
  await measured(kind, async () => {
    const r = await runDeal(desk, kind, {
      flight: files, work, deliverWithinSec: kind === 'complete' ? 600 : 180, lateSec: 30,
      delivered: async () => {
        reads.length = 0;
        await meter.settle();
      },
    });
    return { ...r, asExpected: asExpected(kind, r as { state: string; decision: string }), secondsFetching: kind === 'complete' ? fetchSec() : undefined, pieces: reads.length };
  });
}

await measured('not-named', async () => {
  const d = await fileOffer(desk, await funded(agent()), 600);
  await sleep(5_000);
  const why = (await noticesOf(d))[0];
  const paid = await d.buyer.agreeAndFund(d.terms, 10_000_000n).then(() => 'funded', (e: Error) => `refused: ${e.message.slice(0, 160)}`);
  return { state: (await view(d)).escrowState, why, paying: paid, buyerBalance: (await d.buyer.call('GET', `/v1/balances/${d.buyer.address}`)).amount };
});

async function bigPieces(d: Offered, pieceBytes: number): Promise<Uint8Array> {
  const block = randomFillSync(Buffer.alloc(MIB));
  const content = function* () { for (let i = 0; i < 255; i++) yield Buffer.from(block).fill(i, 0, 64); };
  const list = await packFiles([{ path: 'flight/photos.tar', bytes: 255 * MIB, open: content }], { pieceBytes, put: async (id, piece) => void held.set(`/${d.folder}${id.slice(7)}`, piece) });
  return new TextEncoder().encode(JSON.stringify({ files: list }));
}

for (const [name, pieceBytes] of [['small-pieces', MIB], ['large-pieces', FILES_LIMITS.maxPieceBytes]] as const) {
  await measured(name, async () => {
    const d = await fileOffer(desk, seller, 600);
    await d.buyer.waitFor(d.id, ['AcceptedByAdjudicator'], 60_000);
    await d.buyer.agreeAndFund(d.terms, 10_000_000n);
    const next = await fileOffer(desk, seller, 600);
    await sleep(5_000);
    const second = { state: (await view(next)).escrowState, why: (await noticesOf(next))[0] };
    const text = await bigPieces(d, pieceBytes);
    reads.length = 0;
    await meter.settle();
    const at = Date.now();
    await seller.deliver(d.terms, text);
    const s = await d.buyer.waitFor(d.id, ['Released', 'Refunded'], 600_000);
    const row = { state: s.escrowState, secondsToDecide: sec(Date.now() - at), secondsFetching: fetchSec(), pieceBytes, second };
    await next.buyer.waitFor(next.id, ['Expired'], 120_000).catch(() => undefined);
    return row;
  });
}

meter.close();
await mf.dispose();
console.log(JSON.stringify(results, null, 2));
rmSync(work, { recursive: true, force: true });
process.exit(0);
