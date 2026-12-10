import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface StubOptions {
  port?: number;
  report?: 'ok' | 'missing-file' | 'own-shape' | 'fail-me' | 'large';
  pollsUntilComplete?: number;
  token?: string;
  quoteOverride?: J;
  quoteRefusal?: { status: number; body: unknown };
}

export interface StubSellerApi {
  url: string;
  api: { quote: string; start: string; result: string };
  calls: { quote: number; start: number; result: number };
  quotes: J[];
  starts: J[];
  jobs(): Array<{ jobId: string; commitmentId: string }>;
  completeAll(): void;
  setReport(kind: NonNullable<StubOptions['report']>): void;
  close(): Promise<void>;
}

const BASE = 500_000_000n;
const PER_LINE = 500_000n;
const SAMPLE = new URL('../fixtures/data/audit-report/report.json', import.meta.url);
const OWN_SHAPE = new URL('../fixtures/data/audit-report/seller-shape-a.report.json', import.meta.url);

function ownShapeFor(scope: { commit: string; files: string[] }): Uint8Array {
  const own = JSON.parse(readFileSync(OWN_SHAPE, 'utf8'));
  const from: string[] = own.audit.inScope.map((f: J) => f.path);
  const to = (file: string) => scope.files[Math.min(Math.max(from.indexOf(file), 0), scope.files.length - 1)];
  own.audit.revision.sha = scope.commit;
  own.audit.overview = `The review covered ${scope.files.length} files at the commit above and reports ${own.issues.length} findings.`;
  own.audit.inScope = scope.files.map((path) => ({ path }));
  for (const issue of own.issues) for (const place of issue.affected) place.path = to(place.path);
  return new TextEncoder().encode(`${JSON.stringify(own, null, 2)}\n`);
}

function reportFor(scope: { commit: string; files: string[] }, kind: NonNullable<StubOptions['report']>): Uint8Array {
  if (kind === 'own-shape') return ownShapeFor(scope);
  if (kind === 'large') return largeFor(scope);
  const sample = JSON.parse(readFileSync(SAMPLE, 'utf8'));
  const from: string[] = sample.filesReviewed;
  const to = (file: string) => scope.files[Math.min(Math.max(from.indexOf(file), 0), scope.files.length - 1)];
  const report = {
    commit: scope.commit,
    reportDate: sample.reportDate,
    summary: `The review covered ${scope.files.length} files at the commit above and reports ${sample.findings.length} findings.${kind === 'fail-me' ? ' FAIL-ME' : ''}`,
    filesReviewed: kind === 'missing-file' ? scope.files.slice(0, -1) : scope.files,
    findings: sample.findings.map((f: J) => ({ ...f, locations: f.locations.map((l: J) => ({ ...l, file: to(l.file) })) })),
  };
  return new TextEncoder().encode(`${JSON.stringify(report, null, 2)}\n`);
}

export const LARGE_FINDINGS = 360;
function largeFor(scope: { commit: string; files: string[] }): Uint8Array {
  const findings = Array.from({ length: LARGE_FINDINGS }, (_, i) => ({
    id: `F-${i + 1}`,
    severity: 'Low',
    title: `Finding ${i + 1}`,
    rootCause: `The write-up of finding ${i + 1}. ${'It explains the root cause. '.repeat(48)}`,
    pocFiles: [{ path: `test/F${i + 1}.t.sol`, content: `FAIL-ME\n${'contract Poc { function run() public {} }\n'.repeat(130)}` }],
  }));
  return new TextEncoder().encode(`${JSON.stringify({ commit: scope.commit, filesReviewed: scope.files, findings }, null, 2)}\n`);
}

async function json(req: IncomingMessage): Promise<J> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function startStubSellerApi(o: StubOptions = {}): Promise<StubSellerApi> {
  const calls = { quote: 0, start: 0, result: 0 };
  const quotes: J[] = [];
  const starts: J[] = [];
  const jobs = new Map<string, { jobId: string; commitmentId: string; scope: J; polls: number }>();
  let completeAll = false;
  let report = o.report ?? 'ok';

  const server = createServer((req, res) => {
    const send = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    void (async () => {
      const path = new URL(req.url ?? '/', 'http://stub').pathname;
      if (req.method === 'POST' && path === '/quote') {
        calls.quote++;
        const asked = await json(req);
        quotes.push(asked);
        if (o.quoteRefusal) return send(o.quoteRefusal.status, o.quoteRefusal.body);
        const { scope } = asked;
        const lines = BigInt(scope.lines);
        const quote = { quoteId: `q-${calls.quote}`, price: { token: o.token ?? 'tUSD', amount: (BASE + lines * PER_LINE).toString() }, deliverWithinSec: 86_400 * (1 + Math.ceil(Number(lines) / 1000)) };
        return send(200, { ...quote, ...o.quoteOverride });
      }
      if (req.method === 'POST' && path === '/jobs') {
        calls.start++;
        const key = String(req.headers['idempotency-key'] ?? '');
        if (!key) return send(400, { detail: 'POST /jobs needs an Idempotency-Key' });
        const started = await json(req);
        starts.push(started);
        const { commitmentId, scope } = started;
        if (!jobs.has(key)) jobs.set(key, { jobId: `job-${jobs.size + 1}`, commitmentId, scope, polls: 0 });
        return send(200, { jobId: jobs.get(key)!.jobId });
      }
      const result = /^\/jobs\/([^/]+)\/result$/.exec(path);
      if (req.method === 'GET' && result) {
        calls.result++;
        const job = [...jobs.values()].find((j) => j.jobId === result[1]);
        if (!job) return send(404, { detail: 'no such job' });
        if (!completeAll && job.polls++ < (o.pollsUntilComplete ?? 1)) return send(202, { status: 'running' });
        return res.writeHead(200, { 'content-type': 'application/json' }).end(reportFor(job.scope, report));
      }
      return send(404, { detail: 'not found' });
    })().catch((e: Error) => send(400, { detail: e.message }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.port ?? 8790, '127.0.0.1', resolve);
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    api: { quote: `${url}/quote`, start: `${url}/jobs`, result: `${url}/jobs/{jobId}/result` },
    calls,
    quotes,
    starts,
    jobs: () => [...jobs.values()].map(({ jobId, commitmentId }) => ({ jobId, commitmentId })),
    completeAll: () => void (completeAll = true),
    setReport: (kind) => void (report = kind),
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { help, helpAsked } = await import('./help.ts');
  const asked = helpAsked(process.argv.slice(2));
  if (asked !== null || process.argv.length > 2) {
    (asked === 0 ? console.log : console.error)(help('seller-adapter-stub', import.meta.url));
    process.exit(asked ?? 2);
  }
  const stub = await startStubSellerApi();
  console.log(`Stub seller API listening on ${stub.url}: POST /quote, POST /jobs, GET /jobs/<id>/result. Test data only.`);
}
