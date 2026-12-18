import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface JobStubOptions {
  key: string;
  readsUntilComplete?: number;
  fail?: boolean;
  failFirstStart?: boolean;
  startsDown?: boolean;
  keyIgnored?: boolean;
  fileList?: J;
  files?: Record<string, string | Uint8Array>;
  brokenFiles?: string[];
  runId?: J;
  estimateOverride?: J;
  workspaces?: boolean;
  reportsWorkspace?: string;
  seedRuns?: Array<{ id: J; input: J; workspace?: string; state?: 'complete' | 'running' | 'error' }>;
  notesStatus?: number;
  notesBody?: J;
  outputs?: Record<string, J>;
}

export interface JobStub {
  url: string;
  base: string;
  requests: Array<{ method: string; path: string; apiKey: string | undefined; requestKey: string | undefined; body: J }>;
  workspacesNamed: string[];
  runs(): Array<{ id: J; key: string; reference: string }>;
  fixFiles(): void;
  startsUp(): void;
  close(): Promise<void>;
}

export const DEFAULT_FILES: Record<string, string> = {
  'poc/overflow.t.sol': '// proof: the counter overflows at 2**256 - 1\n',
  'poc/reentry.t.sol': '// proof: withdraw re-enters before the balance is cleared\n',
};

export async function startJobStub(o: JobStubOptions): Promise<JobStub> {
  const requests: JobStub['requests'] = [];
  const runs = new Map<string, { id: J; key: string; reference: string; input: J; reads: number; workspace?: string; state?: 'complete' | 'running' | 'error' }>();
  for (const r of o.seedRuns ?? []) runs.set(`seed-${String(r.id)}`, { id: r.id, key: `seed-${String(r.id)}`, reference: 'seeded', input: r.input, reads: 0, ...(r.workspace === undefined ? {} : { workspace: r.workspace }), state: r.state ?? 'complete' });
  const workspacesNamed: string[] = [];
  let broken = new Set(o.brokenFiles ?? []);
  let startsSeen = 0;
  let startsDown = o.startsDown === true;
  const files = o.files ?? DEFAULT_FILES;

  const server = createServer((req, res) => {
    const send = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const text = Buffer.concat(chunks).toString('utf8');
      const body = text ? JSON.parse(text) : undefined;
      const path = new URL(req.url ?? '/', 'http://stub').pathname;
      const header = (h: string) => (typeof req.headers[h] === 'string' ? (req.headers[h] as string) : undefined);
      requests.push({ method: req.method ?? '', path, apiKey: header('x-api-key'), requestKey: header('x-request-key'), body });
      if (path === '/elsewhere') return send(200, { detail: 'a request outside the base URL' });
      if (path === '/api/v2/moved') return void res.writeHead(302, { location: `${url}/elsewhere` }).end();
      if (!path.startsWith('/api/v2/')) return send(404, { detail: 'not found' });
      if (header('x-api-key') !== o.key) return send(401, { detail: 'X-Api-Key is missing or wrong' });
      let route = path.slice('/api/v2/'.length);
      let account: string | undefined;
      if (o.workspaces) {
        const w = /^workspaces\/([^/]+)\/(estimates|runs)$/.exec(route);
        if (w) {
          account = decodeURIComponent(w[1]!);
          workspacesNamed.push(account);
          route = w[2]!;
        } else if (route === 'estimates' || route === 'runs') return send(404, { detail: 'estimates and runs live under workspaces/<id>/' });
      }
      if (req.method === 'POST' && route === 'estimates') {
        const depth = Number(body?.depth);
        if (typeof body?.target !== 'string' || !Number.isSafeInteger(depth)) return send(422, { detail: 'target and depth are required' });
        const units = (100_000_000n + 50_000_000n * BigInt(depth)).toString();
        return send(200, { estimate: { id: `est-${requests.length}`, cost: { units }, validSeconds: 600, turnaroundSeconds: 86_400 * depth, ...o.estimateOverride } });
      }
      if (req.method === 'POST' && route === 'runs') {
        const key = header('x-request-key');
        if (!key) return send(400, { detail: 'POST runs needs X-Request-Key' });
        if (startsDown) return send(503, { detail: 'the seller API is down' });
        if (o.keyIgnored) runs.set(`${key}#${runs.size}`, { id: o.runId ?? 41 + runs.size, key, reference: body?.reference, input: body?.input, reads: 0 });
        else if (!runs.has(key)) runs.set(key, { id: o.runId ?? 41 + runs.size, key, reference: body?.reference, input: body?.input, reads: 0, ...(account === undefined ? {} : { workspace: account }) });
        startsSeen++;
        if (o.failFirstStart && startsSeen === 1) return send(503, { detail: 'the run was made, but the answer was lost' });
        return send(201, { run: { id: [...runs.values()].filter((r) => r.key === key).at(-1)!.id } });
      }
      const byRef = /^references\/([^/]+)\/runs$/.exec(route);
      if (req.method === 'GET' && byRef) return send(200, { runs: [...runs.values()].filter((r) => r.reference === decodeURIComponent(byRef[1]!)).map((r) => ({ id: r.id })) });
      const file = /^runs\/([^/]+)\/files\/(.+)$/.exec(route);
      if (req.method === 'GET' && file) {
        const name = file[2]!.split('/').map(decodeURIComponent).join('/');
        if (broken.has(name)) return send(500, { detail: 'the file store is down' });
        const content = files[name];
        if (content === undefined) return send(404, { detail: 'no such file' });
        return res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(content);
      }
      const notes = /^runs\/([^/]+)\/notes$/.exec(route);
      if (req.method === 'GET' && notes) {
        const run = [...runs.values()].find((r) => String(r.id) === decodeURIComponent(notes[1]!));
        if (!run) return send(404, { detail: 'no such run' });
        if (o.notesStatus !== undefined) return send(o.notesStatus, o.notesBody ?? { detail: 'the notes store is down' });
        return send(200, o.notesBody ?? [{ kind: 'note', run: run.id, text: `notes on ${run.input?.target}` }]);
      }
      const read = /^runs\/([^/]+)$/.exec(route);
      if (req.method === 'GET' && read) {
        const run = [...runs.values()].find((r) => String(r.id) === decodeURIComponent(read[1]!));
        if (!run) return send(404, { detail: 'no such run' });
        const n = run.reads++;
        const until = o.readsUntilComplete ?? 2;
        const named = o.reportsWorkspace ?? run.workspace;
        const where = named === undefined ? {} : { workspace: named };
        if (run.state === 'running' || (run.state === undefined && n < until)) return send(200, { run: { id: run.id, state: run.state ?? (n === 0 ? 'queued' : 'running'), input: run.input, ...where } });
        if (run.state === 'error' || o.fail) return send(200, { run: { id: run.id, state: 'error', input: run.input, ...where }, detail: 'the job ran out of memory' });
        const given = o.outputs && typeof run.input?.target === 'string' && Object.hasOwn(o.outputs, run.input.target) ? o.outputs[run.input.target] : undefined;
        const output = given ?? { summary: `Reviewed ${run.input?.target} to depth ${run.input?.depth}.`, target: run.input?.target, proofs: o.fileList ?? Object.keys(DEFAULT_FILES) };
        return send(200, { run: { id: run.id, state: 'complete', input: run.input, ...where }, output });
      }
      return send(404, { detail: 'not found' });
    })().catch((e: Error) => send(400, { detail: e.message }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    base: `${url}/api/v2/`,
    requests,
    workspacesNamed,
    runs: () => [...runs.values()].map(({ id, key, reference }) => ({ id, key, reference })),
    fixFiles: () => void (broken = new Set()),
    startsUp: () => void (startsDown = false),
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

export function jobStubSellerApi(base: string, extra: { files?: J } = {}): J {
  return {
    baseUrl: base,
    auth: { env: 'JOBS_API_KEY', header: 'X-Api-Key' },
    quote: {
      method: 'POST',
      path: 'estimates',
      body: { target: '{{scope.target}}', depth: '{{scope.depth}}', client: '{{buyer}}' },
      read: { amount: '/estimate/cost/units', quoteId: '/estimate/id', deliverWithinSec: '/estimate/turnaroundSeconds', validForSec: '/estimate/validSeconds' },
    },
    start: {
      method: 'POST',
      path: 'runs',
      idempotencyHeader: 'X-Request-Key',
      body: { estimate: '{{quoteId}}', reference: '{{commitmentId}}', input: '{{scope}}' },
      read: { jobId: '/run/id' },
    },
    result: {
      method: 'GET',
      path: 'runs/{{jobId}}',
      status: { by: 'field', pointer: '/run/state', running: ['queued', 'running'], done: ['complete'], failed: ['error', 'cancelled'] },
      report: '/output',
      files: { list: '/proofs', path: 'runs/{{jobId}}/files/{{file}}', into: '/proofs', maxCount: 5, maxTotalBytes: 65_536, ...extra.files },
    },
  };
}
