import { createHash, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync, type Stats } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { basename, join } from 'node:path';
import { plain } from './plain.ts';
import { DELIVERY_CAP_BYTES } from './seller-adapter-api.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const WORK_DIR = 'work';
const READY = 'ready';
export const FORMATS: Readonly<Record<string, string>> = Object.freeze({ 'text/csv': 'csv', 'application/json': 'json', 'text/plain': 'txt', 'text/markdown': 'md' });
export const DELIVERY_LIMITS = `a delivery is CSV, JSON, plain text or Markdown (${Object.keys(FORMATS).join(', ')}) and at most ${DELIVERY_CAP_BYTES.toLocaleString('en-US')} bytes (1 MiB)`;
export const DEFAULT_DELIVER_WITHIN_SEC = 82_800;
const MAX_TEMPLATE_BYTES = 65_536;
export const WORK_CREDENTIAL_ENV = 'CROW_SETUP_WORK';
const BASE_UNITS = /^(0|[1-9][0-9]{0,77})$/;
const COMMITMENT_ID = /^0x[0-9a-f]{64}$/;

export interface WorkTemplate {
  deliverable: { kind: string; description: string; format: string };
  price: string;
  checks: J[];
  deliverWithinSec: number;
}
export const TEMPLATE_EXAMPLE = '{"deliverable": {"kind": "dataset", "description": "What the buyer gets, in a sentence.", "format": "text/csv"}, "price": "5000000", "checks": [{"id": "cols", "type": "csv_columns_exact", "required": true, "columns": ["name", "url"]}], "deliverWithinSec": 82800}';

export function refuseEnvFile(path: string, flag: string): void {
  const names = [basename(path)];
  try {
    names.push(basename(realpathSync.native(path)));
  } catch {
  }
  const env = names.find((n) => /^\.env/i.test(n));
  if (env !== undefined) throw new Error(`${flag} names ${plain(env).slice(0, 80)}${env === names[0] ? '' : ' through a link'}, an environment file: the setup reads no .env file. Nothing was made or sent`);
}

export const keyFileOf = (folder: string): string => join(folder, 'keys', 'signing.key');
const sameFile = (a: Stats, path: string): boolean => {
  try {
    const b = statSync(path);
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
};

function readPlain(path: string, o: { followLink: boolean; max: number; keyFile?: string }): { bytes?: Uint8Array; problem?: string } | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (o.followLink ? 0 : (constants.O_NOFOLLOW ?? 0)));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    return { problem: code === 'ELOOP' || code === 'EMLINK' ? 'is a symbolic link: the setup reads no work through a link. Put the file itself there' : `cannot be read (${plain(String(code))})` };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { problem: 'is not a plain file' };
    if (o.keyFile !== undefined && sameFile(stat, o.keyFile)) return { problem: "is the folder's signing key: a key is never work" };
    if (!o.followLink && stat.nlink > 1) return { problem: 'has a second hard link: the setup reads no work that is also a file elsewhere. Put a copy of the file itself there' };
    if (stat.size === 0) return { problem: 'is empty: a delivery holds 1 byte or more' };
    if (stat.size > o.max) return { problem: `is ${stat.size.toLocaleString('en-US')} bytes` };
    const buffer = Buffer.alloc(o.max + 1);
    let length = 0;
    for (let n; length <= o.max && (n = readSync(fd, buffer, length, o.max + 1 - length, null)) > 0; ) length += n;
    if (length === 0 || length > o.max) return { problem: `changed while it was read` };
    return { bytes: new Uint8Array(buffer.subarray(0, length)) };
  } finally {
    closeSync(fd);
  }
}

export function readWorkTemplate(file: string): WorkTemplate {
  refuseEnvFile(file, '--template');
  const where = plain(file).slice(0, 200);
  const read = readPlain(file, { followLink: true, max: MAX_TEMPLATE_BYTES });
  if (!read?.bytes) throw new Error(`--template: ${where} ${read === undefined ? 'is not there' : /^is \d/.test(read.problem ?? '') ? `${read.problem}; a template is at most ${MAX_TEMPLATE_BYTES}` : read.problem}. Nothing was made or sent`);
  const text = Buffer.from(read.bytes).toString('utf8');
  let t: J;
  try {
    t = JSON.parse(text);
  } catch {
    throw new Error(`--template: ${where} is not JSON. A template looks like ${TEMPLATE_EXAMPLE}`);
  }
  const isRecord = (v: J): boolean => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!isRecord(t)) throw new Error(`--template: ${where} must hold one JSON object, like ${TEMPLATE_EXAMPLE}`);
  for (const k of Object.keys(t)) if (!['deliverable', 'price', 'checks', 'deliverWithinSec'].includes(k)) throw new Error(`--template: ${where} has a field this version does not take: ${plain(k).slice(0, 60)}. It takes deliverable, price, checks and deliverWithinSec`);
  if (!isRecord(t.deliverable) || typeof t.deliverable.description !== 'string' || typeof t.deliverable.kind !== 'string') throw new Error(`--template: ${where} needs deliverable: {"kind", "description", "format"}`);
  if (!Object.hasOwn(FORMATS, String(t.deliverable.format))) throw new Error(`--template: the format ${plain(String(t.deliverable.format)).slice(0, 60)} is none a delivery can have: ${DELIVERY_LIMITS}`);
  if (typeof t.price !== 'string' || !BASE_UNITS.test(t.price)) throw new Error(`--template: price must be base units of the test token as a decimal string, such as "5000000" for 5.00 of a 6-decimal token`);
  if (!Array.isArray(t.checks)) throw new Error(`--template: checks must be a list of declarative checks; it may be empty, and a buyer may then refuse the offer`);
  const within = t.deliverWithinSec ?? DEFAULT_DELIVER_WITHIN_SEC;
  if (!Number.isSafeInteger(within) || within < 0) throw new Error('--template: deliverWithinSec must be a whole number of seconds, 0 or more');
  const opens = (node: J): boolean => (typeof node === 'string' ? /(^|[^\\])\{\{/.test(node) : node !== null && typeof node === 'object' ? Object.entries(node).some(([k, v]) => opens(k) || opens(v)) : false);
  if (opens({ d: t.deliverable, c: t.checks })) throw new Error('--template: the text {{ starts a placeholder, and this version takes none: write \\\\{{ in the JSON file for the text {{');
  return { deliverable: t.deliverable, price: t.price, checks: t.checks, deliverWithinSec: within };
}

const HIDDEN = /[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]|[\u{e0000}-\u{e007f}]/gu;
export const hiddenCharacters = (t: Pick<WorkTemplate, 'deliverable' | 'checks'>): number => (JSON.stringify({ d: t.deliverable, c: t.checks }).match(HIDDEN) ?? []).length;

export function readWorkFile(path: string, followLink = false, keyFile?: string): { bytes?: Uint8Array; problem?: string } | undefined {
  const read = readPlain(path, { followLink, max: DELIVERY_CAP_BYTES, ...(keyFile === undefined ? {} : { keyFile }) });
  return read?.problem && /^(is \d|changed)/.test(read.problem) ? { problem: `${read.problem}: ${DELIVERY_LIMITS}` } : read;
}

export const workPath = (folder: string, commitmentId: string, format: string): string => join(folder, WORK_DIR, `${commitmentId}.${FORMATS[format]}`);
export const readyPath = (folder: string, format: string): string => join(folder, WORK_DIR, `${READY}.${FORMATS[format]}`);

export function workFor(folder: string, commitmentId: string, format: string): { path: string; from?: string; bytes?: Uint8Array; problem?: string } {
  if (!COMMITMENT_ID.test(commitmentId) || !Object.hasOwn(FORMATS, format)) throw new Error('not a deal of this folder');
  const path = workPath(folder, commitmentId, format);
  let dir;
  try {
    dir = lstatSync(join(folder, WORK_DIR));
  } catch {
    return { path };
  }
  if (dir.isSymbolicLink() || !dir.isDirectory()) return { path, problem: `${WORK_DIR}/ is ${dir.isSymbolicLink() ? 'a symbolic link' : 'not a folder'}: the setup reads no work through a link. Make ${WORK_DIR}/ a plain folder` };
  for (const from of [path, readyPath(folder, format)]) {
    const read = readWorkFile(from, false, keyFileOf(folder));
    if (read?.problem) return { path, from, problem: `${from} ${read.problem}` };
    if (read?.bytes) return { path, from, bytes: read.bytes };
  }
  return { path };
}

export const workAddresses = (port: number) => ({
  baseUrl: `http://127.0.0.1:${port}/`,
  auth: { env: WORK_CREDENTIAL_ENV, header: 'authorization', prefix: 'Bearer ' },
  quote: `http://127.0.0.1:${port}/quote`,
  start: `http://127.0.0.1:${port}/jobs`,
  result: `http://127.0.0.1:${port}/jobs/{jobId}/result`,
});

export interface WorkApi {
  url: string;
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

export async function startWorkApi(o: { token: string; price: string; folder: string; format: string; credential: string; port?: number }): Promise<WorkApi> {
  if (!BASE_UNITS.test(o.price) || !Object.hasOwn(FORMATS, o.format) || o.credential.length < 16) throw new Error('the work API needs a price in base units, a delivery format and a credential');
  const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest();
  const wanted = digest(`Bearer ${o.credential}`);
  const server = createServer((req, res) => {
    const send = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));
    void (async () => {
      if (!timingSafeEqual(digest(String(req.headers.authorization ?? '')), wanted)) {
        req.resume();
        return send(401, { detail: "this API answers only the setup's own adapter" });
      }
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (req.method === 'POST' && path === '/quote') {
        const scope = (await json(req))?.scope;
        if (scope === null || typeof scope !== 'object' || Array.isArray(scope) || Object.keys(scope).length) return send(400, { detail: 'a template takes an empty scope' });
        return send(200, { quoteId: 'template', price: { token: o.token, amount: o.price } });
      }
      if (req.method === 'POST' && path === '/jobs') {
        if (!String(req.headers['idempotency-key'] ?? '')) return send(400, { detail: 'POST /jobs needs an Idempotency-Key' });
        const id = String((await json(req))?.commitmentId);
        if (!COMMITMENT_ID.test(id)) return send(400, { detail: 'POST /jobs needs the commitment ID' });
        return send(200, { jobId: id });
      }
      const result = /^\/jobs\/(0x[0-9a-f]{64})\/result$/.exec(path);
      if (req.method === 'GET' && result) {
        const work = workFor(o.folder, result[1]!, o.format);
        if (!work.bytes) return send(202, { state: 'running' });
        return res.writeHead(200, { 'content-type': o.format, 'cache-control': 'no-store' }).end(work.bytes);
      }
      return send(404, { detail: 'not found' });
    })().catch((e: Error) => send(400, { detail: plain(e.message).slice(0, 200) }));
  });
  const port = o.port ?? 0;
  await new Promise<void>((resolve, reject) => {
    server.once('error', (e: NodeJS.ErrnoException) => reject(e.code === 'EADDRINUSE' ? new Error(`port ${port} on the loopback address is in use, and the work API needs it: stop the program that holds it, or another run of this command`) : e));
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
