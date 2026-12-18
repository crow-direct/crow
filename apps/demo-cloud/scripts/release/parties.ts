import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { root, sleep } from './world.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const WARNING = /\bwarn|\berror|problem|retry|retrying|could not|couldn't|failed|refus|stuck|timed out|not landed|gave up|again in|unknown|lost|behind|differs/i;

export class Program {
  out = '';
  child: ChildProcess | null = null;
  exits: Array<number | string> = [];
  private done: Promise<number | string> = Promise.resolve(0);

  readonly name: string;
  readonly dir: string;
  private readonly file: string;
  private readonly env: Record<string, string>;

  constructor(name: string, dir: string, file: string, env: Record<string, string>) {
    this.name = name;
    this.dir = dir;
    this.file = file;
    this.env = env;
  }

  preload: string | null = null;

  start(args: string[]): Promise<number | string> {
    const pre = this.preload ? ['--import', this.preload] : [];
    this.preload = null;
    const child = spawn(process.execPath, [...pre, this.file, ...args], { cwd: this.dir, env: { PATH: process.env['PATH'] ?? '', HOME: this.dir, ...this.env }, stdio: ['ignore', 'pipe', 'pipe'] });
    this.child = child;
    this.out += `\n$ node ${pre.length ? '(fault preload) ' : ''}${this.file} ${args.join(' ')}\n`;
    child.stdout!.on('data', (d: Buffer) => (this.out += d.toString()));
    child.stderr!.on('data', (d: Buffer) => (this.out += d.toString()));
    this.done = new Promise((resolve) =>
      child.on('close', (code, signal) => {
        const e = code ?? signal ?? 'unknown';
        this.exits.push(e);
        if (this.child === child) this.child = null;
        resolve(e);
      }),
    );
    return this.done;
  }

  async run(args: string[], timeoutMs = 420_000): Promise<{ code: number | string; out: string }> {
    const from = this.out.length;
    const ended = this.start(args);
    const t = setTimeout(() => this.child?.kill('SIGKILL'), timeoutMs);
    const code = await ended;
    clearTimeout(t);
    return { code, out: this.out.slice(from) };
  }

  async until(what: RegExp, timeoutMs = 120_000, from = 0): Promise<RegExpExecArray> {
    for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(25)) {
      const m = what.exec(this.out.slice(from));
      if (m) return m;
    }
    throw new Error(`${this.name}: no ${what} in ${timeoutMs / 1000} s:\n${this.out.slice(-1500)}`);
  }

  async kill(signal: NodeJS.Signals = 'SIGKILL'): Promise<void> {
    const c = this.child;
    if (!c) return;
    c.kill(signal);
    await this.done;
  }

  warnings(): string[] {
    return this.out.split('\n').filter((l) => !l.startsWith('$ node') && WARNING.test(l));
  }
}

export interface SellerApi {
  port: number;
  starts: J[];
  results: number;
  dropStarts: number;
  dropResults: number;
  close(): Promise<void>;
}

const JOB_ENV = 'CROW_JOB_TOKEN';
const JOB_HEADER = 'X-Job-Token';
export const PRICE = '20000000';
export const MOST = '100000000';

export const SCOPE_RULES = {
  request: { type: 'string', pattern: '^\\{[\\s\\S]{10,2000}\\}\\s*$' },
  requestId: { type: 'string', pattern: '^[0-9a-f]{24}$' },
  requestDigest: { type: 'string', pattern: '^[0-9a-f]{64}$' },
};
const ofAnswer = (id: string, name: string, value: string) => ({ id, type: 'json_schema', required: true, schema: { type: 'object', required: ['answers'], properties: { answers: { type: 'object', required: [name], properties: { [name]: { const: value } } } } } });
export const TEMPLATE = {
  deliverable: { kind: 'dataset', description: 'The result of request {{requestId}}, SHA-256 {{requestDigest}}.', format: 'application/json' },
  checks: [
    { id: 'echoes-request', type: 'json_schema', required: true, schema: { type: 'object', required: ['request'], properties: { request: { const: '{{request}}' } } } },
    ofAnswer('answers-id', 'id', '{{requestId}}'),
    ofAnswer('answers-digest', 'digest', '{{requestDigest}}'),
    { id: 'plain-text', type: 'hidden_characters_max', required: true, max: { total: 0 } },
  ],
};

export function order(id = 'a1b2c3d4e5f60718293a4b5c'): { scope: J; result: string } {
  const request = `{\n  "id": "${id}",\n  "sizes": [1, 2, 3]\n}\n`;
  const scope = { request, requestId: id, requestDigest: createHash('sha256').update(request).digest('hex') };
  return { scope, result: JSON.stringify({ request, answers: { id: scope.requestId, digest: scope.requestDigest } }) };
}

export async function sellerApi(token: string, result: () => string, o: { tokenId: string; pollsBefore?: number; deliverWithinSec?: number }): Promise<SellerApi> {
  const api: SellerApi = { port: 0, starts: [], results: 0, dropStarts: 0, dropResults: 0, close: async () => {} };
  const polls = new Map<string, number>();
  const body = async (req: IncomingMessage): Promise<J> => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  };
  const server: Server = createServer((req, res) => {
    const send = (status: number, value: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(typeof value === 'string' ? value : JSON.stringify(value));
    if (req.headers[JOB_HEADER.toLowerCase()] !== token) return void send(401, { error: 'token' });
    void (async () => {
      if (req.method === 'POST' && req.url === '/quote') return send(200, { quoteId: 'q-1', price: { token: o.tokenId, amount: PRICE }, deliverWithinSec: o.deliverWithinSec ?? 7200 });
      if (req.method === 'POST' && req.url === '/jobs') {
        const b = await body(req);
        api.starts.push({ ...b, idempotencyKey: req.headers['idempotency-key'] ?? null });
        if (api.dropStarts > 0) {
          api.dropStarts--;
          return void req.socket.destroy();
        }
        return send(200, { jobId: b.commitmentId });
      }
      const m = /^\/jobs\/(0x[0-9a-f]{64})\/result$/.exec(req.url ?? '');
      if (req.method === 'GET' && m) {
        const n = (polls.get(m[1]!) ?? 0) + 1;
        polls.set(m[1]!, n);
        if (n <= (o.pollsBefore ?? 1)) return send(202, { status: 'running' });
        api.results++;
        if (api.dropResults > 0) {
          api.dropResults--;
          return void req.socket.destroy();
        }
        return send(200, result());
      }
      return send(404, { error: 'no such call' });
    })().catch((e: Error) => send(500, { error: e.message }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  api.port = (server.address() as AddressInfo).port;
  api.close = () => new Promise((resolve) => (server.closeAllConnections(), server.close(() => resolve())));
  return api;
}

export async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return port;
}

export const RUBRIC = { criteria: [{ id: 'answers', description: 'The result answers the request it echoes: the same id and the same digest.', weight: 100, anchors: { '0': 'Neither matches.', '2': 'One matches.', '4': 'Both match.' } }], passThreshold: 300 };

export function sellerFolder(dir: string, apiPort: number, port: number, timing: Record<string, number> = {}, rubric = false, extra: Record<string, unknown> = {}): string {
  mkdirSync(dir, { recursive: true });
  copyFileSync(join(root, 'site/serve.mjs'), join(dir, 'serve.mjs'));
  const base = `http://127.0.0.1:${apiPort}/`;
  writeFileSync(join(dir, 'template.json'), JSON.stringify(rubric ? { ...TEMPLATE, rubric: RUBRIC } : TEMPLATE, null, 2));
  const config = {
    port,
    template: 'template.json',
    scope: SCOPE_RULES,
    sellerApi: { baseUrl: base, auth: { env: JOB_ENV, header: JOB_HEADER }, quote: `${base}quote`, start: `${base}jobs`, result: `${base}jobs/{jobId}/result` },
    signingKey: 'standing',
    timing: { offerExpiresInSec: 900, fundWithinSec: 1800, deliverWithinSec: 7200, judgeWithinSec: 300, fallbackWithinSec: 300, appealWindowSec: 0, appealDecideSec: 300, ...timing },
    rubricTiming: { judgeWithinSec: 300, appealDecideSec: 300, ...timing },
    journal: 'seller-adapter.journal.json',
    pollMs: 200,
    redelivery: { refetchEverySec: 60 },
    ...extra,
  };
  writeFileSync(join(dir, 'seller.json'), JSON.stringify(config, null, 2));
  return join(dir, 'seller.json');
}

export function sellerProgram(dir: string, env: Record<string, string>, jobToken: string): Program {
  return new Program('serve.mjs', dir, join(dir, 'serve.mjs'), { ...env, [JOB_ENV]: jobToken });
}

export function buyerFolder(dir: string): void {
  mkdirSync(join(dir, 'node_modules'), { recursive: true });
  copyFileSync(join(root, 'site/buy.mjs'), join(dir, 'buy.mjs'));
  for (const p of ['viem', 'tweetnacl']) {
    const at = join(dir, 'node_modules', p);
    if (!existsSync(at)) symlinkSync(realpathSync(join(root, 'examples/node_modules', p)), at);
  }
}

export function verdictFolder(dir: string): void {
  mkdirSync(dir, { recursive: true });
  copyFileSync(join(root, 'site/verdict.mjs'), join(dir, 'verdict.mjs'));
}

export const token = () => randomBytes(32).toString('base64url');

export function outsideGit(dir: string): void {
  const r = spawnSync('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' });
  if (r.stdout.trim() === 'true') throw new Error(`${dir} is inside a Git working tree; the parties' folders must not be (the seller's tools refuse keys inside one)`);
}

export function clientFault(dir: string, o: { method: string; path: string; times: number; then: 'throw' | 'exit' }): string {
  const file = join(dir, `client-fault-${randomBytes(4).toString('hex')}.mjs`);
  writeFileSync(
    file,
    [
      `let left = ${o.times};`,
      'const original = globalThis.fetch;',
      'globalThis.fetch = async (input, init) => {',
      '  const u = new URL(String(input?.url ?? input));',
      "  if (!['127.0.0.1', 'localhost'].includes(u.hostname)) throw new Error('the rehearsal lets no request leave this machine');",
      '  const r = await original(input, init);',
      `  if ((init?.method ?? 'GET') === ${JSON.stringify(o.method)} && new RegExp(${JSON.stringify(o.path)}).test(u.pathname) && r.ok && left-- > 0) {`,
      '    await r.arrayBuffer();',
      "    process.stderr.write('FAULT: a successful reply was lost on the client side\\n');",
      o.then === 'exit' ? '    process.exit(93);' : "    throw new TypeError('fetch failed');",
      '  }',
      '  return r;',
      '};',
      '',
    ].join('\n'),
  );
  return file;
}
