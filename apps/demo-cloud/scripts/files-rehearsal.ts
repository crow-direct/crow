import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomFillSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import nacl from 'tweetnacl';
import { generatePrivateKey } from 'viem/accounts';
import { packFiles } from '@holdback/core/crypto';
import { FILES_LIMITS, filesWindowSec } from '@holdback/judgment';
import { Agent } from '../../../examples/agent.ts';
import { packFolder } from '../../../examples/pack-files.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const HOST = 'https://files.example.com';
const MIB = 1_048_576;
const PHOTOS = 24;
const PHOTO_BYTES = 10 * MIB;
const LOG_BYTES = 16_000_000;
const MAX_BYTES = FILES_LIMITS.maxBytes;
const WINDOW_SEC = filesWindowSec(MAX_BYTES);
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

function flight(): string {
  const folder = join(work, 'flight');
  mkdirSync(join(folder, 'photos'), { recursive: true });
  for (let n = 1; n <= PHOTOS; n++) {
    const photo = randomFillSync(Buffer.alloc(PHOTO_BYTES));
    photo.set([0xff, 0xd8, 0xff, 0xe1]);
    writeFileSync(join(folder, 'photos', `DJI_${String(n).padStart(4, '0')}.JPG`), photo);
  }
  writeFileSync(join(folder, 'flight-log.txt'), randomFillSync(Buffer.alloc(LOG_BYTES)));
  return folder;
}

function bundle(): string {
  const out = join(work, 'bundle');
  const r = spawnSync('pnpm', ['exec', 'wrangler', 'deploy', '--dry-run', '--outdir', out, '-c', here('../wrangler.op1.jsonc')], { cwd: here('../../../'), encoding: 'utf8', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  if (r.status !== 0) throw new Error(`the Worker did not bundle: ${r.stderr}`);
  return join(out, 'worker.js');
}

class Meter {
  private socket!: WebSocket;
  private next = 1;
  private readonly waiting = new Map<number, (r: J) => void>();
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
    this.socket.addEventListener('message', (m) => {
      const r = JSON.parse(String(m.data)) as J;
      this.waiting.get(r.id)?.(r.result);
      this.waiting.delete(r.id);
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
    return new Promise((ok) => (this.waiting.set(id, ok), this.socket.send(JSON.stringify({ id, method }))));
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

let deal = 0;
async function offer(from: Agent, deliverWithinSec: number): Promise<{ id: `0x${string}`; terms: J; buyer: Agent; folder: string }> {
  const buyer = await funded(agent());
  const folder = `${HOST}/deal-${++deal}/`;
  const o = await from.offer({
    disclosure: 'public', template: 'checks-only', clubId: index.clubId, seller: from.address,
    buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey }, adjudicators: { primary, fallback, appeal },
    price: { token: 'tUSD', amount: '5000000' }, deliverable: { kind: 'dataset', description: 'One flight: photos and a log', format: 'application/json' },
    checks: [{ id: 'files', type: 'files_present', required: true, list: '/files', stores: [folder], maxBytes: MAX_BYTES, maxFiles: 100 }],
    timing: { offerExpiresInSec: 60, fundWithinSec: 90, deliverWithinSec, judgeWithinSec: WINDOW_SEC, fallbackWithinSec: WINDOW_SEC, appealWindowSec: 0, appealDecideSec: 60 },
  });
  return { ...o, buyer, folder };
}
const notices = async (d: { id: string; buyer: Agent }): Promise<string[]> => (await d.buyer.call('GET', `/v1/commitments/${d.id}`)).notices ?? [];
const stateOf = async (d: { id: string; buyer: Agent }): Promise<string> => (await d.buyer.call('GET', `/v1/commitments/${d.id}`)).escrowState;

async function sold(deliverWithinSec: number) {
  const d = await offer(seller, deliverWithinSec);
  await d.buyer.waitFor(d.id, ['AcceptedByAdjudicator'], 60_000);
  await d.buyer.agreeAndFund(d.terms, 10_000_000n);
  return d;
}

async function packed(d: Awaited<ReturnType<typeof sold>>): Promise<Uint8Array> {
  const at = join(work, `deal-${d.id.slice(2, 10)}`);
  mkdirSync(at);
  writeFileSync(join(at, 'terms.json'), JSON.stringify(d.terms));
  const run = (links?: string) => packFolder({ terms: join(at, 'terms.json'), folder: join(work, 'flight'), out: join(at, 'packed'), fetch: local, say: () => undefined, waitMs: 100, ...(links ? { links } : {}) });
  await run();
  writeFileSync(join(at, 'links.txt'), readFileSync(join(at, 'packed/pieces.txt'), 'utf8').split('\n').filter(Boolean).map((n) => `${d.folder}${n}?grant=rehearsal`).join('\n'));
  const code = await run(join(at, 'links.txt'));
  if (code !== 0) throw new Error(`pack-files ended with ${code}`);
  const text = readFileSync(join(at, 'packed/delivery.json'));
  rmSync(at, { recursive: true, force: true });
  return new Uint8Array(text);
}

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
const done = (d: { id: `0x${string}`; buyer: Agent }, sec: number) => d.buyer.waitFor(d.id, ['Released', 'Refunded'], sec * 1000);
const sec = (ms: number) => Math.round(ms / 100) / 10;
const fetchSec = () => (reads.length ? sec(reads.at(-1)!.at - reads[0]!.at) : 0);
const missPiece = (folder: string, text: Uint8Array) => {
  const id = (JSON.parse(new TextDecoder().decode(text)) as J).files.pieces[100].slice(7);
  const path = `${new URL(folder).pathname}${id}`;
  const piece = held.get(path)!;
  held.delete(path);
  return { path, piece };
};

if (['complete', 'missing', 'late'].some(runs)) {
  flight();
  log(`files: ${PHOTOS} photos of ${PHOTO_BYTES} bytes and a log of ${LOG_BYTES} bytes, ${PHOTOS * PHOTO_BYTES + LOG_BYTES} bytes in all; terms allow ${MAX_BYTES}; each judge has ${WINDOW_SEC} s`);
}

await measured('complete', async () => {
  const d = await sold(600);
  const text = await packed(d);
  reads.length = 0;
  await meter.settle();
  const at = Date.now();
  await seller.deliver(d.terms, text);
  const s = await done(d, 600);
  const spent = sec(Date.now() - at);
  const opened = (JSON.parse(await d.buyer.openDelivery(d.id)) as J).files.files.length;
  return { state: s.escrowState, secondsToDecide: spent, secondsFetching: fetchSec(), pieces: reads.length, filesListed: opened };
});

await measured('missing', async () => {
  const d = await sold(120);
  const text = await packed(d);
  missPiece(d.folder, text);
  reads.length = 0;
  await seller.deliver(d.terms, text);
  const s = await done(d, 900);
  const judgment = await d.buyer.call('GET', `/v1/commitments/${d.id}/judgment`);
  return { state: s.escrowState, secondsAfterDeliverBy: sec(Date.now() - Date.parse(d.terms.timing.deliverBy)), decidedBy: judgment.role, why: judgment.deterministic.find((c: J) => c.checkId === 'files').detail, pieces: reads.length };
});

await measured('late', async () => {
  const d = await sold(120);
  const text = await packed(d);
  const gone = missPiece(d.folder, text);
  reads.length = 0;
  await seller.deliver(d.terms, text);
  let said: string | undefined;
  for (const end = Date.now() + 60_000; !said && Date.now() < end; await sleep(500)) said = (await notices(d)).find((n) => n.includes('for cure'));
  await sleep(Math.max(0, Date.parse(d.terms.timing.deliverBy) - Date.now() - 30_000));
  held.set(gone.path, gone.piece);
  const at = Date.now();
  const s = await done(d, 900);
  return { state: s.escrowState, secondsAfterUpload: sec(Date.now() - at), uploadedBeforeDeliverBySec: sec(Date.parse(d.terms.timing.deliverBy) - at), notice: said, pieces: reads.length };
});

await measured('not-named', async () => {
  const other = await funded(agent());
  const d = await offer(other, 600);
  await sleep(5_000);
  const why = (await notices(d))[0];
  const paid = await d.buyer.agreeAndFund(d.terms, 10_000_000n).then(() => 'funded', (e: Error) => `refused: ${e.message.slice(0, 160)}`);
  return { state: await stateOf(d), why, paying: paid, buyerBalance: (await d.buyer.call('GET', `/v1/balances/${d.buyer.address}`)).amount };
});

async function bigPieces(d: Awaited<ReturnType<typeof sold>>, pieceBytes: number): Promise<Uint8Array> {
  const block = randomFillSync(Buffer.alloc(MIB));
  const content = function* () { for (let i = 0; i < 255; i++) yield Buffer.from(block).fill(i, 0, 64); };
  const list = await packFiles([{ path: 'flight/photos.tar', bytes: 255 * MIB, open: content }], { pieceBytes, put: async (id, piece) => void held.set(`${new URL(d.folder).pathname}${id.slice(7)}`, piece) });
  return new TextEncoder().encode(JSON.stringify({ files: list }));
}

for (const [name, pieceBytes] of [['small-pieces', MIB], ['large-pieces', FILES_LIMITS.maxPieceBytes]] as const) {
  await measured(name, async () => {
    const d = await sold(600);
    const next = await offer(seller, 600);
    await sleep(5_000);
    const second = { state: await stateOf(next), why: (await notices(next))[0] };
    const text = await bigPieces(d, pieceBytes);
    reads.length = 0;
    await meter.settle();
    const at = Date.now();
    await seller.deliver(d.terms, text);
    const s = await done(d, 600);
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
