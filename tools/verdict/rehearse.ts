import { spawn, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { markedFake, markerFake } from '../../apps/adjudicator/dist/index.js';
import { MemoryStorage, PublicWorld } from '../../apps/demo-cloud/dist/index.js';
import { DEFAULT_LIVE_VERDICT_CALLS_PER_DAY } from '../../apps/demo-cloud/dist/judges.js';
import { DEFAULT_DAILY_CAPS } from '../../apps/demo-cloud/dist/limits.js';
import type { JudgeProvider } from '../../packages/judgment/dist/index.js';

export const BUILT = fileURLToPath(new URL('../../site/verdict.mjs', import.meta.url));
export const REQUEST = {
  work: 'A one-page summary of a meeting, as Markdown.',
  format: 'text/markdown',
  criteria: [{ weight: 1, text: 'The summary names every decision.' }],
  passMark: 300,
  checks: [{ id: 'no-hidden-text', type: 'hidden_characters_max', required: true, max: { total: 0 } }],
  attempts: 3,
  hours: 72,
};
export const WORK = '# Summary\n\nWe decided to ship on Friday.\n';
export const FAILING = '# Summary\n\nFAIL-ME: we decided nothing.\n';

const RAISED = { work: 1000, requests: 1000, all: 100_000, callsPerDay: 1000 } as const;

export type Kind = 'discovery' | 'terms' | 'work' | 'read' | 'other';
export type Fault = { kind: Kind; nth?: number; every?: boolean } & ({ do: 'lose-reply' | 'lose-request' } | { do: '429'; retryAfterSec: number } | { do: 'hook'; run: () => void | Promise<void> } | { do: 'answer'; status: number; type: string; detail: string; headers?: Record<string, string> } | { do: 'rewrite'; edit: (body: Record<string, any>) => void }); // eslint-disable-line @typescript-eslint/no-explicit-any
export interface Seen {
  kind: Kind;
  status: number | 'lost';
  workSha256?: string;
  signatures?: unknown;
}

const kindOf = (method: string, path: string, body: string): Kind => {
  if (method === 'GET' && path.startsWith('/.well-known/holdback.json')) return 'discovery';
  if (method === 'GET' && path.startsWith('/v1/verdicts/')) return 'read';
  if (method === 'POST' && path === '/v1/verdicts') return /"work"\s*:/.test(body) ? 'work' : 'terms';
  return 'other';
};

export class Judges {
  calls = 0;
  unusable = false;
  readonly fake: JudgeProvider = markedFake(markerFake());
  provider(hang: () => boolean): JudgeProvider {
    return {
      complete: (r) => {
        this.calls++;
        if (hang()) return new Promise(() => undefined);
        return this.unusable ? Promise.resolve({ kind: 'ok', text: 'no verdict in this answer' }) : this.fake.complete(r);
      },
    };
  }
}

export class Service {
  readonly storage = new MemoryStorage();
  readonly judges = new Judges();
  readonly seen: Seen[] = [];
  world!: PublicWorld;
  url = '';
  #server?: Server;
  #faults: Fault[] = [];
  #counts = new Map<Kind, number>();
  #generation = 0;
  #hanging = new Set<number>();
  #ticking = false;
  #loop: Promise<void> = Promise.resolve();

  readonly caps: 'raised' | 'service';
  readonly callsPerDay: number;
  offsetMs = 0;
  constructor(o: { caps?: 'raised' | 'service' } = {}) {
    this.caps = o.caps ?? 'raised';
    this.callsPerDay = this.caps === 'service' ? DEFAULT_LIVE_VERDICT_CALLS_PER_DAY : RAISED.callsPerDay;
  }

  static capsLine(): string {
    const d = DEFAULT_DAILY_CAPS;
    return `The service allows each client ${d.verdictWork} files and ${d.verdicts} verdict requests a day (UTC), and ${DEFAULT_LIVE_VERDICT_CALLS_PER_DAY} judge calls a day for everyone. This local world raises them to ${RAISED.work.toLocaleString('en-US')} files, ${RAISED.requests.toLocaleString('en-US')} requests and ${RAISED.callsPerDay.toLocaleString('en-US')} judge calls, here only, so that the runs in a row are not stopped by the quota; one scenario runs with the service's own caps.`;
  }

  async start(): Promise<this> {
    await this.#open();
    this.#server = createServer((req, res) => void this.#handle(req, res));
    await new Promise<void>((resolve) => this.#server!.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.#server!.address() as AddressInfo).port}`;
    return this;
  }

  async #open(callsPerDay = this.callsPerDay): Promise<void> {
    const generation = ++this.#generation;
    this.world = await PublicWorld.open({
      storage: this.storage,
      env: this.caps === 'service' ? {} : { VERDICTS_PER_CLIENT_PER_DAY: String(RAISED.requests), VERDICT_WORK_PER_CLIENT_PER_DAY: String(RAISED.work), VERDICTS_PER_DAY: String(RAISED.all) },
      now: () => Date.now() + this.offsetMs,
      judgeProvider: this.judges.provider(() => this.#hanging.has(generation)),
      verdictCallsPerDay: callsPerDay,
    });
    this.#ticking = true;
    const world = this.world;
    this.#loop = (async () => {
      while (this.#ticking && this.world === world) {
        await world.work().catch(() => undefined);
        await new Promise((r) => setTimeout(r, 100));
      }
    })();
  }

  hang(): void {
    this.#hanging.add(this.#generation);
  }

  async restart(o: { callsPerDay?: number } = {}): Promise<void> {
    this.#ticking = false;
    await this.#loop;
    await this.#open(o.callsPerDay);
  }

  arm(...faults: Fault[]): void {
    this.#faults = faults;
    this.#counts.clear();
  }

  count(kind: Kind, from = 0): number {
    return this.seen.slice(from).filter((s) => s.kind === kind && s.status !== 'lost').length;
  }

  async close(): Promise<void> {
    this.#ticking = false;
    await this.#loop;
    await new Promise<void>((resolve) => this.#server?.close(() => resolve()));
    this.#server?.closeAllConnections();
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    const path = req.url ?? '/';
    const method = req.method ?? 'GET';
    const kind = kindOf(method, path, raw.toString('utf8'));
    const n = (this.#counts.get(kind) ?? 0) + 1;
    this.#counts.set(kind, n);
    const fault = this.#faults.find((f) => f.kind === kind && (f.every || (f.nth ?? 1) === n));
    const seen: Seen = { kind, status: 'lost' };
    if (kind === 'work' || kind === 'terms') {
      try {
        const body = JSON.parse(raw.toString('utf8')) as { signatures?: unknown; work?: { message?: { workSha256?: string } } };
        seen.signatures = body.signatures;
        if (body.work?.message?.workSha256) seen.workSha256 = body.work.message.workSha256;
      } catch {
        seen.status = 'lost';
      }
    }
    this.seen.push(seen);
    if (fault?.do === 'hook') await fault.run();
    if (fault?.do === 'lose-request') return void req.socket.destroy();
    if (fault?.do === 'answer') {
      seen.status = fault.status;
      res.writeHead(fault.status, { 'content-type': 'application/problem+json', ...(fault.headers ?? {}) });
      return void res.end(JSON.stringify({ type: fault.type, title: fault.type, status: fault.status, detail: fault.detail }));
    }
    if (fault?.do === '429') {
      seen.status = 429;
      res.writeHead(429, { 'content-type': 'application/problem+json', 'retry-after': String(fault.retryAfterSec) });
      return void res.end(JSON.stringify({ type: 'rate_limited', title: 'Too many requests', status: 429, detail: 'too many requests; retry later or use another operator', retryAfterSec: fault.retryAfterSec }));
    }
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([, v]) => typeof v === 'string')) as Record<string, string>;
    const r = await this.world.fetch(new Request(`http://127.0.0.1${path}`, { method, headers, ...(method === 'GET' ? {} : { body: raw }) }), { node: 0, origin: 'http://127.0.0.1', client: '127.0.0.1' });
    let out = Buffer.from(await r.arrayBuffer());
    if (fault?.do === 'rewrite') {
      const body = JSON.parse(out.toString('utf8')) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
      fault.edit(body);
      out = Buffer.from(JSON.stringify(body));
    }
    if (fault?.do === 'lose-reply') return void req.socket.destroy();
    seen.status = r.status;
    res.writeHead(r.status, Object.fromEntries([...r.headers].filter(([k]) => k !== 'content-length')));
    res.end(out);
  }
}

export interface Ran {
  code: number | null;
  out: string;
  ms: number;
}

export class Person {
  readonly dir: string;
  #child?: ChildProcess;

  constructor(root: string, name: string, files: Record<string, string | Uint8Array> = {}) {
    this.dir = join(root, name);
    mkdirSync(this.dir, { recursive: true });
    cpSync(BUILT, join(this.dir, 'verdict.mjs'));
    for (const [f, body] of Object.entries(files)) writeFileSync(join(this.dir, f), body);
  }

  run(args: string[], api: string, o: { timeoutMs?: number } = {}): Promise<Ran> {
    const t0 = Date.now();
    return new Promise((done) => {
      const p = spawn(process.execPath, ['verdict.mjs', ...args], { cwd: this.dir, env: { PATH: process.env['PATH'] ?? '', HOLDBACK_OPERATORS: api } });
      this.#child = p;
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      const timer = setTimeout(() => p.kill('SIGKILL'), o.timeoutMs ?? 60_000);
      p.on('close', (code) => {
        clearTimeout(timer);
        done({ code, out, ms: Date.now() - t0 });
      });
    });
  }

  kill(): void {
    this.#child?.kill('SIGKILL');
  }

  give(file: string, to: Person): void {
    cpSync(join(this.dir, file), join(to.dir, file));
  }

  read(file: string): string {
    return readFileSync(join(this.dir, file), 'utf8');
  }

  has(file: string): boolean {
    return existsSync(join(this.dir, file));
  }

  verdicts(): string[] {
    return readdirSync(this.dir).filter((f) => /^verdict-[0-9a-f]{8}-attempt-\d+(-\d+)?\.json$/.test(f)).sort();
  }
}

export function scratch(): { root: string; drop: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'verdict-rehearsal-'));
  return { root, drop: () => rmSync(root, { recursive: true, force: true }) };
}

export const request = (over: object = {}) => JSON.stringify({ ...REQUEST, ...over });

export interface Outcome {
  name: string;
  held: boolean;
  why: string;
}

export function judgeOf(p: Person): string {
  const f = p.verdicts()[0];
  if (!f) throw new Error('no verdict file');
  return (JSON.parse(p.read(f)) as { terms: { adjudicator: string } }).terms.adjudicator;
}

export async function checked(p: Person, api: string, work = 'work.md'): Promise<Ran> {
  return p.run(['check', p.verdicts()[0]!, '--work', work, '--judge', judgeOf(p)], api);
}

