import { randomInt } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const SAMPLE_PRICE_UNITS = '1000000';
export const SAMPLE = Object.freeze({
  scope: { rows: { type: 'integer', min: 3, max: 50 } } as const,
  firstScope: { rows: 5 },
  template: {
    deliverable: { kind: 'dataset', description: "Crow's sample product, worth nothing: squares.csv, the squares of the whole numbers from 1 to {{rows}}, one row per number.", format: 'text/csv' },
    checks: [
      { id: 'cols', type: 'csv_columns_exact', required: true, columns: ['n', 'square'] },
      { id: 'rows', type: 'row_count_range', required: true, min: '{{rows}}', max: '{{rows}}' },
      { id: 'uniq', type: 'unique_key', required: true, columns: ['n'] },
    ],
  },
});

export function sampleResult(scope: { rows: number }): Uint8Array {
  const lines = ['n,square'];
  for (let n = 1; n <= scope.rows; n++) lines.push(`${n},${n * n}`);
  return new TextEncoder().encode(`${lines.join('\n')}\n`);
}

export interface SampleApi {
  url: string;
  api: { quote: string; start: string; result: string };
  close(): Promise<void>;
}

async function json(req: IncomingMessage): Promise<J> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 65_536) throw new Error('the request is over 65,536 bytes');
    chunks.push(c as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export const PINNED_PORTS = Object.freeze({ first: 20000, last: 32767, tries: 50 });

async function bindsOnLoopback(port: number): Promise<boolean> {
  const probe = createServer();
  const bound = await new Promise<boolean>((resolve, reject) => {
    probe.once('error', (e: NodeJS.ErrnoException) => (e.code === 'EADDRINUSE' ? resolve(false) : reject(e)));
    probe.listen(port, '127.0.0.1', () => resolve(true));
  });
  if (bound) await new Promise<void>((resolve) => probe.close(() => resolve()));
  return bound;
}

export async function freePort(pick: () => number = () => randomInt(PINNED_PORTS.first, PINNED_PORTS.last + 1)): Promise<number> {
  for (let tried = 0; tried < PINNED_PORTS.tries; tried += 1) {
    const port = pick();
    if (await bindsOnLoopback(port)) return port;
  }
  throw new Error(`no free port from ${PINNED_PORTS.first} to ${PINNED_PORTS.last} on the loopback address after ${PINNED_PORTS.tries} tries`);
}

export const sampleAddresses = (port: number) => ({ quote: `http://127.0.0.1:${port}/quote`, start: `http://127.0.0.1:${port}/jobs`, result: `http://127.0.0.1:${port}/jobs/{jobId}/result` });

export async function startSampleApi(token: string, port = 0): Promise<SampleApi> {
  const rowsOf = (scope: J): number => {
    const rows = scope?.rows;
    if (!Number.isSafeInteger(rows) || rows < SAMPLE.scope.rows.min || rows > SAMPLE.scope.rows.max) throw new Error(`scope.rows must be a whole number from ${SAMPLE.scope.rows.min} to ${SAMPLE.scope.rows.max}`);
    return rows;
  };
  const server = createServer((req, res) => {
    const send = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    void (async () => {
      const path = new URL(req.url ?? '/', 'http://sample').pathname;
      if (req.method === 'POST' && path === '/quote') {
        const rows = rowsOf((await json(req)).scope);
        return send(200, { quoteId: `sample-${rows}`, price: { token, amount: SAMPLE_PRICE_UNITS } });
      }
      if (req.method === 'POST' && path === '/jobs') {
        const key = String(req.headers['idempotency-key'] ?? '');
        if (!key) return send(400, { detail: 'POST /jobs needs an Idempotency-Key' });
        return send(200, { jobId: `squares-${rowsOf((await json(req)).scope)}` });
      }
      const result = /^\/jobs\/squares-([1-9][0-9]?)\/result$/.exec(path);
      if (req.method === 'GET' && result) return res.writeHead(200, { 'content-type': 'text/csv' }).end(sampleResult({ rows: rowsOf({ rows: Number(result[1]) }) }));
      if (req.method === 'GET' && /^\/jobs\/[^/]+\/result$/.test(path)) return send(404, { detail: 'no such job' });
      return send(404, { detail: 'not found' });
    })().catch((e: Error) => send(400, { detail: e.message }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', (e: NodeJS.ErrnoException) => reject(e.code === 'EADDRINUSE' ? new Error(`port ${port} on the loopback address is in use, and the sample API needs it: stop the program that holds it, or another run of this command`) : e));
    server.listen(port, '127.0.0.1', resolve);
  });
  const bound = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${bound}`,
    api: sampleAddresses(bound),
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
