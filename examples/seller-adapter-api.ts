import { MAX_CIPHERTEXT_BYTES } from '@holdback/judgment';
import { plain, quotedWords } from './plain.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const DELIVERY_CAP_BYTES = 1_048_576;

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH';

export interface CallMapping {
  method?: Method;
  path: string;
  headers?: Record<string, string>;
  body?: J;
}
export interface QuoteMapping extends CallMapping {
  read?: { amount?: string; units?: string; token?: string; quoteId?: string; deliverWithinSec?: string; validForSec?: string };
  unitPrice?: string;
}
export interface StartMapping extends CallMapping {
  read?: { jobId?: string };
  idempotencyHeader?: string;
  repeatable?: boolean;
}
export type JobStatus =
  | { by: 'http'; running?: number[]; done?: number[]; failed?: number[] }
  | { by: 'field'; pointer: string; running: string[]; done: string[]; failed: string[] };
export interface FilesMapping {
  list: string;
  path: string;
  into: string;
  maxCount: number;
  maxTotalBytes: number;
  encoding?: 'utf8' | 'base64';
}
export interface ResultMapping extends CallMapping {
  status?: JobStatus;
  report?: string;
  reportCall?: CallMapping;
  files?: FilesMapping;
  merge?: { path: string; into: string; maxBytes?: number };
  jobScope?: Record<string, string>;
  jobMatch?: Record<string, J>;
}
export interface WorkspacePin {
  id: string;
  resultPointer?: string;
}

export class WrongWorkspace extends Error {}
export class WrongScope extends Error {
  readonly field: string | undefined;
  constructor(message: string, field?: string) {
    super(message);
    this.field = field;
  }
}

export interface SellerApiConfig {
  baseUrl?: string;
  auth?: { env: string; header: string; prefix?: string };
  quote: string | QuoteMapping;
  start: string | StartMapping;
  result: string | ResultMapping;
  workspace?: WorkspacePin;
}

export interface Values {
  buyer?: string | undefined;
  scope?: J;
  options?: J;
  commitmentId?: string | undefined;
  quoteId?: string | undefined;
  jobId?: string | undefined;
  file?: string | undefined;
  workspace?: string | undefined;
}

export class FilesNotAdded extends Error {}

export class QuoteRefused extends Error {
  readonly reason: string;
  constructor(status: number, reason: string) {
    super(`the seller API refused the quote with ${status}`);
    this.reason = reason;
  }
}

export class QuoteBusy extends Error {
  readonly status: number;
  readonly retryAfterSec: number | undefined;
  constructor(status: number, retryAfterSec: number | undefined) {
    super(`the seller API answered ${status} to the quote${retryAfterSec === undefined ? '' : `, Retry-After ${retryAfterSec} s`}`);
    this.status = status;
    this.retryAfterSec = retryAfterSec;
  }
}

export type QuoteFault = 'api_status' | 'api_unreachable' | 'api_answer';

export class QuoteFailed extends Error {
  readonly fault: QuoteFault;
  readonly apiStatus: number | undefined;
  constructor(message: string, fault: QuoteFault, apiStatus?: number) {
    super(message);
    this.fault = fault;
    this.apiStatus = apiStatus;
  }
}

const notStarted = new WeakSet<object>();
const noJob = <E extends Error>(e: E): E => {
  notStarted.add(e);
  return e;
};
export const startNotMade = (e: unknown): boolean => typeof e === 'object' && e !== null && notStarted.has(e);
const NEVER_CONNECTED = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'];

export function retryAfterSec(v: string | null, nowMs: number): number | undefined {
  const t = (v ?? '').trim();
  if (/^\d{1,9}$/.test(t)) return Number(t);
  const at = /GMT$/.test(t) ? Date.parse(t) : NaN;
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - nowMs) / 1000)) : undefined;
}

export type JobAnswer = { state: 'running'; status?: string } | { state: 'failed'; status: string } | { state: 'done'; bytes: Uint8Array };

export interface SellerApi {
  describe: string;
  readsToken: boolean;
  startRepeatable: boolean;
  startOneShotBecause?: string;
  findsJob: boolean;
  find(v: Values): Promise<string[]>;
  quote(v: Values): Promise<J>;
  start(v: Values): Promise<string>;
  result(v: Values): Promise<JobAnswer>;
  withFiles(result: Uint8Array, v: Values): Promise<Uint8Array>;
  checksJob: boolean;
  checksJobNot: string;
}

const PLACEHOLDER = /\{\{([A-Za-z][A-Za-z0-9]*)(?:\.([A-Za-z][A-Za-z0-9]*))?\}\}/g;
const WHOLE = /^\{\{([A-Za-z][A-Za-z0-9]*)(?:\.([A-Za-z][A-Za-z0-9]*))?\}\}$/;
const TOKEN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/;
const RESERVED_HEADERS = ['host', 'content-length', 'transfer-encoding', 'connection'];
const CONTROL = /[\0-\x1f\x7f]/;
const OMIT = Symbol('omit');
const isRecord = (v: J): boolean => v !== null && typeof v === 'object' && !Array.isArray(v);
export const isRedirect = (res: Response): boolean => res.type === 'opaqueredirect' || (res.status >= 300 && res.status <= 399);
const short = (v: J) => plain(String(v)).slice(0, 80);
function sameValue(a: J, b: J): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    const key = (x: J[]) => x.map((i) => JSON.stringify(i)).sort();
    const [ka, kb] = [key(a), key(b)];
    return ka.every((x, i) => x === kb[i]);
  }
  if (Array.isArray(a) || Array.isArray(b)) return false;
  if (a === undefined || b === undefined) return a === b;
  return JSON.stringify(a) === JSON.stringify(b);
}

const NAMES = {
  quote: ['buyer', 'scope', 'options', 'workspace'],
  start: ['buyer', 'scope', 'options', 'commitmentId', 'quoteId', 'workspace'],
  result: ['buyer', 'scope', 'options', 'commitmentId', 'quoteId', 'jobId', 'workspace'],
  file: ['buyer', 'scope', 'options', 'commitmentId', 'quoteId', 'jobId', 'file', 'workspace'],
  merge: ['jobId', 'workspace'],
} as const;
type Use = keyof typeof NAMES;

export interface Fields {
  scope: string[];
  options: string[];
}

function checkText(at: string, text: string, use: Use, fields: Fields, whole: boolean): void {
  const rest = text.replace(PLACEHOLDER, '');
  if (rest.includes('{{') || rest.includes('}}')) throw new Error(`${at}: a placeholder is {{name}} or {{scope.<field>}}, nothing else`);
  for (const [m, name, field] of text.matchAll(PLACEHOLDER)) {
    if (!(NAMES[use] as readonly string[]).includes(name!)) throw new Error(`${at} uses {{${name}}}, which this call cannot fill (it takes ${NAMES[use].join(', ')})`);
    if (field !== undefined) {
      if (name !== 'scope' && name !== 'options') throw new Error(`${at} uses ${m}: only scope and options have fields`);
      if (!fields[name].includes(field)) throw new Error(`${at} uses ${m}, which the ${name === 'scope' ? 'scope' : 'option'} rules do not define`);
    } else if ((name === 'scope' || name === 'options') && !(whole && m === text)) {
      throw new Error(`${at} uses {{${name}}} inside text: it stands alone, as a whole body value, or as {{${name}.<field>}}`);
    }
  }
}
function checkTemplate(at: string, node: J, use: Use, fields: Fields): void {
  if (typeof node === 'string') return checkText(at, node, use, fields, true);
  if (Array.isArray(node)) return node.forEach((n, i) => checkTemplate(`${at}[${i}]`, n, use, fields));
  if (isRecord(node)) for (const [k, v] of Object.entries(node)) checkTemplate(`${at}.${k}`, v, use, fields);
}

function valueOf(v: Values, name: string, field: string | undefined): J {
  const got = (v as J)[name];
  if (field === undefined) return got;
  return isRecord(got) && Object.hasOwn(got, field) ? got[field] : undefined;
}
const asText = (x: J): string => (x === undefined || x === null ? '' : Array.isArray(x) ? x.join(',') : String(x));

function fillBody(node: J, v: Values): J {
  if (typeof node === 'string') {
    const whole = WHOLE.exec(node);
    if (whole) {
      const x = valueOf(v, whole[1]!, whole[2]);
      return x === undefined ? OMIT : structuredClone(x);
    }
    return node.replace(PLACEHOLDER, (_m, name: string, field?: string) => asText(valueOf(v, name, field)));
  }
  if (Array.isArray(node)) return node.map((n) => fillBody(n, v)).filter((n) => n !== OMIT);
  if (isRecord(node)) return Object.fromEntries(Object.entries(node).map(([k, x]) => [k, fillBody(x, v)]).filter(([, x]) => x !== OMIT));
  return node;
}

function segment(at: string, s: string): string {
  if (s === '' || s === '.' || s === '..') throw new Error(`${at}: a path segment is empty, "." or "..", which could leave the base URL`);
  return encodeURIComponent(s);
}

function urlFor(at: string, template: string, v: Values, base: URL | undefined): URL {
  const filled = template.replace(PLACEHOLDER, (_m, name: string, field?: string) => {
    const text = asText(valueOf(v, name, field));
    if (name === 'file') return text.split('/').map((s) => segment(at, s)).join('/');
    return text === '' ? '' : segment(at, text);
  });
  let u: URL;
  try {
    u = new URL(filled);
  } catch {
    throw new Error(`${at}: not an address`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`${at}: not an http or https address`);
  if (base && !under(u, base)) throw new Error(`${at}: the address leaves the base URL ${base.href}`);
  return u;
}
function under(u: URL, base: URL): boolean {
  return u.origin === base.origin && u.username === '' && u.password === '' && u.pathname.startsWith(base.pathname);
}

export function pointerParts(at: string, p: J): string[] {
  if (typeof p !== 'string' || (p !== '' && !p.startsWith('/'))) throw new Error(`${at} must be a JSON pointer: "" or "/" and the field names`);
  return p === '' ? [] : p.slice(1).split('/').map((s) => s.replaceAll('~1', '/').replaceAll('~0', '~'));
}
function pick(node: J, parts: string[]): J {
  let x = node;
  for (const k of parts) {
    if (Array.isArray(x) && /^(0|[1-9][0-9]*)$/.test(k)) x = x[Number(k)];
    else if (isRecord(x) && Object.hasOwn(x, k)) x = x[k];
    else return undefined;
  }
  return x;
}

async function body(res: Response, what: string, cap: number | undefined): Promise<Uint8Array> {
  if (cap === undefined) return new Uint8Array(await res.arrayBuffer());
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const c of res.body ?? []) {
    size += (c as Uint8Array).length;
    if (size > cap) {
      await res.body?.cancel().catch(() => {});
      throw new QuoteFailed(`the seller API's answer to ${what} is larger than ${cap} bytes`, 'api_answer');
    }
    chunks.push(c as Uint8Array);
  }
  return new Uint8Array(Buffer.concat(chunks));
}
function json(bytes: Uint8Array, what: string): J {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error(`the seller API's answer to ${what} is not JSON`);
  }
}

interface Prepared {
  what: string;
  label: string;
  method: Method;
  url: string;
  headers: Record<string, string>;
  body: J;
}

const METHODS: readonly Method[] = ['GET', 'POST', 'PUT', 'PATCH'];
const CALL_KEYS = ['method', 'path', 'headers', 'body'];

export function sellerApiClient(api: J, env: Readonly<Record<string, string | undefined>>, fields: Fields, fetcher?: typeof fetch): SellerApi {
  if (!isRecord(api)) throw new Error('sellerApi must be an object: your API\'s quote, start and result calls');
  for (const k of Object.keys(api)) if (!['baseUrl', 'auth', 'quote', 'start', 'result', 'workspace'].includes(k)) throw new Error(`sellerApi has a field the adapter does not take: ${short(k)}`);
  let workspace: { id: string; segment: string; resultAt: string[] | undefined } | undefined;
  if (api.workspace !== undefined) {
    const w = api.workspace;
    if (!isRecord(w)) throw new Error('sellerApi.workspace must be an object: id and an optional resultPointer');
    for (const k of Object.keys(w)) if (!['id', 'resultPointer'].includes(k)) throw new Error(`sellerApi.workspace has a field the adapter does not take: ${short(k)}`);
    if (typeof w.id !== 'string' || !/^[\x21-\x7e]{1,200}$/.test(w.id) || w.id.includes('/') || w.id === '.' || w.id === '..') throw new Error('sellerApi.workspace.id must be 1 to 200 printable characters with no slash');
    const segmentsOf = (path: string): string[] => path.split(/[?#]/)[0]!.split('/');
    const carries = (path: unknown) => typeof path === 'string' && segmentsOf(path).includes('{{workspace}}');
    for (const k of ['quote', 'start'] as const) {
      const call = api[k];
      if (!isRecord(call) || !carries(call.path)) throw new Error(`sellerApi.${k}.path must carry {{workspace}} as one whole path segment: sellerApi.workspace pins the account every quote and start runs in`);
    }
    const rmap: J = isRecord(api.result) ? api.result : {};
    if (isRecord(rmap.reportCall) && !carries(rmap.reportCall.path)) throw new Error('sellerApi.result.reportCall.path must carry {{workspace}} as one whole path segment, as the quote and start do');
    if (isRecord(rmap.files) && !carries(rmap.files.path)) throw new Error('sellerApi.result.files.path must carry {{workspace}} as one whole path segment, as the quote and start do');
    const parentIn = (path: string) => {
      const segs = segmentsOf(path);
      return segs[segs.indexOf('{{workspace}}') - 1];
    };
    const parent = parentIn((api.quote as J).path as string);
    if (parent !== parentIn((api.start as J).path as string)) throw new Error('sellerApi.quote.path and sellerApi.start.path name the account under different segments: both write <collection>/{{workspace}}');
    if (parent !== undefined && parent !== '' && !parent.includes('{{')) {
      const all = [api.quote, api.start, api.result, rmap.reportCall, rmap.files, rmap.merge].map((cl: J) => (typeof cl === 'string' ? cl : isRecord(cl) ? cl.path : undefined)).filter((x): x is string => typeof x === 'string');
      for (const path of all) {
        const segs = segmentsOf(path);
        segs.forEach((seg, i) => {
          if (seg === parent && segs[i + 1] !== '{{workspace}}') throw new Error(`sellerApi: the path ${short(path)} names an account under ${short(parent)} that is not {{workspace}}`);
        });
      }
    }
    for (const k of ['quote', 'start', 'result'] as const) {
      const call = api[k];
      const paths = [typeof call === 'string' ? call : isRecord(call) ? call.path : undefined, isRecord(call) && isRecord(call.reportCall) ? call.reportCall.path : undefined, isRecord(call) && isRecord(call.files) ? call.files.path : undefined, isRecord(call) && isRecord(call.merge) ? call.merge.path : undefined];
      for (const path of paths) {
        if (typeof path === 'string' && path.split(/[/?#]/).some((seg: string) => seg === w.id || seg === encodeURIComponent(w.id))) {
          throw new Error(`sellerApi.${k}: a path names the workspace as text; write {{workspace}}, so the paths and sellerApi.workspace.id can never differ`);
        }
      }
    }
    workspace = { id: w.id, segment: encodeURIComponent(w.id), resultAt: w.resultPointer === undefined ? undefined : pointerParts('sellerApi.workspace.resultPointer', w.resultPointer) };
  } else if (JSON.stringify(api).includes('{{workspace}}')) {
    throw new Error('sellerApi uses {{workspace}}, and sellerApi.workspace names none: add {"id": "<the account>"}');
  }
  const mapped = ['quote', 'start', 'result'].some((k) => isRecord(api[k]));
  let base: URL | undefined;
  if (api.baseUrl !== undefined) {
    try {
      base = new URL(api.baseUrl);
    } catch {
    }
    if (typeof api.baseUrl !== 'string' || !base || (base.protocol !== 'http:' && base.protocol !== 'https:')) throw new Error('sellerApi.baseUrl must be an http or https address');
    if (base.username || base.password || base.search || base.hash) throw new Error('sellerApi.baseUrl carries no user, query or fragment: put the credential in sellerApi.auth');
    if (!base.pathname.endsWith('/')) base = new URL(`${base.href}/`);
  } else if (mapped || api.auth !== undefined) {
    throw new Error('sellerApi.baseUrl is required with a mapping or a credential: every request goes under it');
  }

  let auth: { header: string; value: string; env: string } | undefined;
  if (api.auth !== undefined) {
    const a = api.auth;
    if (!isRecord(a)) throw new Error('sellerApi.auth must be an object: env, header and an optional prefix');
    for (const k of Object.keys(a)) if (!['env', 'header', 'prefix'].includes(k)) throw new Error(`sellerApi.auth has a field the adapter does not take: ${short(k)}`);
    if (typeof a.env !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(a.env)) throw new Error('sellerApi.auth.env must name an environment variable');
    if (typeof a.header !== 'string' || !TOKEN.test(a.header) || RESERVED_HEADERS.includes(a.header.toLowerCase())) throw new Error('sellerApi.auth.header must be a header name');
    if (a.prefix !== undefined && (typeof a.prefix !== 'string' || CONTROL.test(a.prefix))) throw new Error('sellerApi.auth.prefix must be text with no control characters');
    const value = env[a.env];
    if (!value) throw new Error(`set ${a.env} to your seller API's credential: sellerApi.auth names it`);
    if (CONTROL.test(value)) throw new Error(`${a.env} holds a control character, which a header cannot carry`);
    auth = { header: a.header.toLowerCase(), value: `${a.prefix ?? ''}${value}`, env: a.env };
  }

  const LABELS: Record<string, string> = { 'sellerApi.quote': 'the quote', 'sellerApi.start': 'the start', 'sellerApi.start.find': 'the job lookup', 'sellerApi.result': 'the result', 'sellerApi.result.reportCall': 'the report call', 'sellerApi.result.files': 'a file', 'sellerApi.result.merge': 'the artifacts call' };
  const prepare = (at: string, c: J, use: Use, defaults: { method: Method; body: J }, extraKeys: string[], reserved: string[]): Prepared => {
    if (typeof c === 'string') {
      const url = c.split('{jobId}').join('{{jobId}}');
      checkText(at, url, use, fields, false);
      urlFor(at, url, { jobId: 'x', commitmentId: 'x', quoteId: 'x', buyer: 'x' }, base);
      return { what: at, label: LABELS[at]!, method: defaults.method, url, headers: {}, body: defaults.method === 'GET' ? undefined : defaults.body };
    }
    if (!isRecord(c)) throw new Error(`${at} must be an address or a call: method, path, headers, body`);
    for (const k of Object.keys(c)) if (![...CALL_KEYS, ...extraKeys].includes(k)) throw new Error(`${at} has a field the adapter does not take: ${short(k)}`);
    const method = c.method ?? defaults.method;
    if (!METHODS.includes(method)) throw new Error(`${at}.method must be ${METHODS.join(', ')}`);
    if (typeof c.path !== 'string') throw new Error(`${at}.path must be a path under sellerApi.baseUrl`);
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(c.path) || c.path.includes('\\')) throw new Error(`${at}.path: a path under sellerApi.baseUrl, not an address`);
    const url = `${base!.href}${c.path.replace(/^\/+/, '')}`;
    checkText(`${at}.path`, url, use, fields, false);
    urlFor(`${at}.path`, url, { jobId: 'x', commitmentId: 'x', quoteId: 'x', buyer: 'x', file: 'x' }, base);
    const headers: Record<string, string> = Object.create(null);
    if (c.headers !== undefined) {
      if (!isRecord(c.headers)) throw new Error(`${at}.headers must be an object of header names and text`);
      for (const [k, v] of Object.entries(c.headers)) {
        const name = k.toLowerCase();
        if (!TOKEN.test(k) || RESERVED_HEADERS.includes(name)) throw new Error(`${at}.headers: ${short(k)} is not a header the adapter sends`);
        if (name === auth?.header || reserved.includes(name)) throw new Error(`${at}.headers: ${short(k)} is set by the adapter (the credential or the idempotency key)`);
        if (typeof v !== 'string' || CONTROL.test(v)) throw new Error(`${at}.headers.${k} must be text with no control characters`);
        checkText(`${at}.headers.${k}`, v, use, fields, false);
        headers[name] = v;
      }
    }
    let template: J = c.body === undefined ? defaults.body : c.body === null ? undefined : c.body;
    if (method === 'GET') {
      if (c.body !== undefined && c.body !== null) throw new Error(`${at}.body: a GET carries no body`);
      template = undefined;
    }
    if (template !== undefined) checkTemplate(`${at}.body`, template, use, fields);
    return { what: at, label: LABELS[at]!, method, url, headers, body: template };
  };

  const pointers = (at: string, read: J, keys: Record<string, string>): Record<string, string[]> => {
    if (read !== undefined && !isRecord(read)) throw new Error(`${at} must be an object of JSON pointers`);
    for (const k of Object.keys(read ?? {})) if (!Object.hasOwn(keys, k)) throw new Error(`${at} has a field the adapter does not take: ${short(k)}`);
    return Object.fromEntries(Object.entries(keys).map(([k, d]) => [k, pointerParts(`${at}.${k}`, read?.[k] ?? d)]));
  };

  const q = api.quote;
  const quote = prepare('sellerApi.quote', q, 'quote', { method: 'POST', body: { scope: '{{scope}}', options: '{{options}}' } }, ['read', 'unitPrice'], []);
  const quoteRead = pointers('sellerApi.quote.read', isRecord(q) ? q.read : undefined, { amount: '/price/amount', units: '', token: '/price/token', quoteId: '/quoteId', deliverWithinSec: '/deliverWithinSec', validForSec: '' });
  const unitsAt = isRecord(q) && isRecord(q.read) && q.read.units !== undefined ? String(q.read.units) : undefined;
  const unitPrice: J = isRecord(q) ? q.unitPrice : undefined;
  if (unitPrice !== undefined && unitsAt === undefined) throw new Error('sellerApi.quote.unitPrice needs sellerApi.quote.read.units, the pointer to the count the answer prices');
  if (unitsAt !== undefined && unitPrice === undefined) throw new Error('sellerApi.quote.read.units needs sellerApi.quote.unitPrice, the price of one unit in base units');
  if (unitsAt !== undefined && isRecord(q) && q.read.amount !== undefined) throw new Error('sellerApi.quote.read takes units or amount, not both');
  if (unitPrice !== undefined && (typeof unitPrice !== 'string' || !/^(0|[1-9][0-9]{0,77})$/.test(unitPrice))) throw new Error('sellerApi.quote.unitPrice must be base units as a decimal string, such as "1500000" for 1.50 of a 6-decimal token');
  const readsToken = !isRecord(q) || q.read === undefined || q.read.token !== undefined;
  const validFor = isRecord(q) && q.read?.validForSec !== undefined;

  const s = api.start;
  const idem = isRecord(s) && s.idempotencyHeader !== undefined ? s.idempotencyHeader : 'Idempotency-Key';
  if (typeof idem !== 'string' || !TOKEN.test(idem) || RESERVED_HEADERS.includes(idem.toLowerCase()) || idem.toLowerCase() === auth?.header) throw new Error('sellerApi.start.idempotencyHeader must be a header name other than the credential\'s');
  const start = prepare('sellerApi.start', s, 'start', { method: 'POST', body: { commitmentId: '{{commitmentId}}', quoteId: '{{quoteId}}', scope: '{{scope}}', options: '{{options}}' } }, ['read', 'idempotencyHeader', 'repeatable', 'find'], [idem.toLowerCase()]);
  const findMap: J = isRecord(s) ? s.find : undefined;
  if (findMap !== undefined && (!isRecord(findMap) || typeof findMap.path !== 'string' || !findMap.path.includes('{{commitmentId}}'))) throw new Error('sellerApi.start.find must be a call whose path names {{commitmentId}}: the lookup that lists the jobs started for one deal');
  const find = findMap === undefined ? undefined : prepare('sellerApi.start.find', findMap, 'start', { method: 'GET', body: undefined }, ['read'], []);
  const findRead = pointers('sellerApi.start.find.read', isRecord(findMap) ? findMap.read : undefined, { jobs: '/jobs', jobId: '/id' });
  if (isRecord(s) && s.repeatable !== undefined && typeof s.repeatable !== 'boolean') throw new Error('sellerApi.start.repeatable must be true or false');
  const startRepeatable = !isRecord(s) ? true : s.repeatable ?? s.idempotencyHeader !== undefined;
  const startOneShotBecause = startRepeatable ? undefined : isRecord(s) && s.repeatable === false ? 'the mapping says "repeatable": false' : 'the mapping names no idempotencyHeader';
  const startRead = pointers('sellerApi.start.read', isRecord(s) ? s.read : undefined, { jobId: '/jobId' });

  const r = api.result;
  const result = prepare('sellerApi.result', r, 'result', { method: 'GET', body: undefined }, ['status', 'report', 'reportCall', 'files', 'merge', 'jobScope', 'jobMatch'], []);
  const rm: J = isRecord(r) ? r : {};
  let status: { by: 'http'; running: number[]; done: number[]; failed: number[] } | { by: 'field'; pointer: string[]; running: string[]; done: string[]; failed: string[] } = { by: 'http', running: [202], done: [200], failed: [] };
  if (rm.status !== undefined) {
    const st = rm.status;
    if (!isRecord(st)) throw new Error('sellerApi.result.status must be an object: by "http" or by "field"');
    if (st.by === 'http') {
      for (const k of Object.keys(st)) if (!['by', 'running', 'done', 'failed'].includes(k)) throw new Error(`sellerApi.result.status has a field the adapter does not take: ${short(k)}`);
      const codes = (k: string, d: number[]): number[] => {
        const x = st[k] ?? d;
        if (!Array.isArray(x) || !x.every((n: J) => Number.isSafeInteger(n) && n >= 200 && n <= 599)) throw new Error(`sellerApi.result.status.${k} must be a list of HTTP status codes`);
        if (x.some((n: number) => n >= 300 && n <= 399)) throw new Error(`sellerApi.result.status.${k} names a 3xx code: the adapter refuses every redirect, so that code can never mean a job's state`);
        return x;
      };
      status = { by: 'http', running: codes('running', [202]), done: codes('done', [200]), failed: codes('failed', []) };
      const all = [...status.running, ...status.done, ...status.failed];
      if (new Set(all).size !== all.length) throw new Error('sellerApi.result.status: an HTTP status code is in more than one list');
      if (!status.done.every((n) => n >= 200 && n < 300)) throw new Error('sellerApi.result.status.done must be 2xx codes: the answer holds the result');
    } else if (st.by === 'field') {
      for (const k of Object.keys(st)) if (!['by', 'pointer', 'running', 'done', 'failed'].includes(k)) throw new Error(`sellerApi.result.status has a field the adapter does not take: ${short(k)}`);
      const words = (k: string): string[] => {
        const x = st[k];
        if (!Array.isArray(x) || !x.every((w: J) => typeof w === 'string' && w !== '')) throw new Error(`sellerApi.result.status.${k} must be a list of status values`);
        return x;
      };
      status = { by: 'field', pointer: pointerParts('sellerApi.result.status.pointer', st.pointer), running: words('running'), done: words('done'), failed: words('failed') };
      const all = [...status.running, ...status.done, ...status.failed];
      if (new Set(all).size !== all.length) throw new Error('sellerApi.result.status: a status value is in more than one list');
      if (status.done.length === 0) throw new Error('sellerApi.result.status.done must name one or more values');
    } else {
      throw new Error('sellerApi.result.status.by must be "http" or "field"');
    }
  }
  const reportAt = rm.report === undefined ? undefined : pointerParts('sellerApi.result.report', rm.report);
  const reportCall = rm.reportCall === undefined ? undefined : prepare('sellerApi.result.reportCall', rm.reportCall, 'result', { method: 'GET', body: undefined }, [], []);
  let files: (Omit<FilesMapping, 'list' | 'into' | 'path'> & { list: string[]; into: string[]; same: boolean; call: Prepared; encoding: 'utf8' | 'base64' }) | undefined;
  if (rm.files !== undefined) {
    const f = rm.files;
    if (!isRecord(f)) throw new Error('sellerApi.result.files must be an object: list, path, into, maxCount, maxTotalBytes');
    for (const k of Object.keys(f)) if (!['list', 'path', 'into', 'maxCount', 'maxTotalBytes', 'encoding'].includes(k)) throw new Error(`sellerApi.result.files has a field the adapter does not take: ${short(k)}`);
    const into = pointerParts('sellerApi.result.files.into', f.into);
    if (into.length === 0) throw new Error('sellerApi.result.files.into must name a field inside the result, not the whole result');
    if (!(Number.isSafeInteger(f.maxCount) && f.maxCount > 0)) throw new Error('sellerApi.result.files.maxCount must be a positive whole number');
    if (!(Number.isSafeInteger(f.maxTotalBytes) && f.maxTotalBytes > 0 && f.maxTotalBytes <= DELIVERY_CAP_BYTES)) throw new Error(`sellerApi.result.files.maxTotalBytes must be a positive whole number of bytes, at most the delivery cap of ${DELIVERY_CAP_BYTES}`);
    if (f.encoding !== undefined && f.encoding !== 'utf8' && f.encoding !== 'base64') throw new Error('sellerApi.result.files.encoding must be utf8 or base64');
    if (typeof f.path !== 'string' || !/\{\{file\}\}/.test(f.path)) throw new Error('sellerApi.result.files.path must be a path under sellerApi.baseUrl with {{file}} where the file\'s path goes');
    const call = prepare('sellerApi.result.files', { path: f.path }, 'file', { method: 'GET', body: undefined }, [], []);
    files = { list: pointerParts('sellerApi.result.files.list', f.list), into, same: f.list === f.into, call, maxCount: f.maxCount, maxTotalBytes: f.maxTotalBytes, encoding: f.encoding ?? 'utf8' };
  }
  let merge: { call: Prepared; into: string[]; carries: boolean; maxBytes: number } | undefined;
  if (rm.merge !== undefined) {
    const m = rm.merge;
    if (!isRecord(m)) throw new Error('sellerApi.result.merge must be an object: path, into and maxBytes');
    for (const k of Object.keys(m)) if (!['path', 'into', 'maxBytes'].includes(k)) throw new Error(`sellerApi.result.merge has a field the adapter does not take: ${short(k)}`);
    if (rm.reportCall !== undefined) throw new Error('sellerApi.result.merge and sellerApi.result.reportCall cannot both be set: the artifacts call adds to the result call\'s answer, which a report call replaces');
    if (typeof m.path !== 'string' || !m.path.split(/[/?#]/).includes('{{jobId}}')) throw new Error('sellerApi.result.merge.path must be a path under sellerApi.baseUrl with {{jobId}} as one whole segment');
    const into = pointerParts('sellerApi.result.merge.into', m.into);
    if (into.length === 0) throw new Error('sellerApi.result.merge.into must name a field inside the result, not the whole result');
    const carries = m.path.split(/[?#]/)[0]!.split('/').includes('{{workspace}}');
    if (workspace && !carries && !workspace.resultAt) throw new Error('sellerApi.result.merge needs sellerApi.workspace.resultPointer, or {{workspace}} in its path: the call runs only after the job is known to be in the pinned workspace');
    if (m.maxBytes !== undefined && !(Number.isSafeInteger(m.maxBytes) && m.maxBytes > 0 && m.maxBytes <= MAX_CIPHERTEXT_BYTES)) throw new Error(`sellerApi.result.merge.maxBytes must be a positive whole number of bytes, at most ${MAX_CIPHERTEXT_BYTES}`);
    merge = { call: prepare('sellerApi.result.merge', { path: m.path }, 'merge', { method: 'GET', body: undefined }, [], []), into, carries, maxBytes: m.maxBytes ?? DELIVERY_CAP_BYTES };
  }
  let jobScope: Array<[string, string[]]> | undefined;
  if (rm.jobScope !== undefined) {
    const s = rm.jobScope;
    if (!isRecord(s) || Object.keys(s).length === 0) throw new Error('sellerApi.result.jobScope must name one or more scope fields, each with a JSON pointer into the result answer');
    jobScope = Object.entries(s).map(([k, p]) => {
      if (!fields.scope.includes(k)) throw new Error(`sellerApi.result.jobScope names ${short(k)}, which the scope rules do not define`);
      return [k, pointerParts(`sellerApi.result.jobScope.${k}`, p)];
    });
  }
  let jobMatch: Array<[string, string[], J]> | undefined;
  if (rm.jobMatch !== undefined) {
    const m = rm.jobMatch;
    if (!isRecord(m) || Object.keys(m).length === 0) throw new Error('sellerApi.result.jobMatch must map one or more JSON pointers into the result answer to the value each must hold');
    jobMatch = Object.entries(m).map(([p, want]) => [p, pointerParts(`sellerApi.result.jobMatch ${short(p)}`, p), want]);
  }
  const startText = JSON.stringify({ url: start.url, headers: start.headers, body: start.body ?? null });
  const startScope = new Set<string>();
  let startOptions = false;
  for (const [, n, f] of startText.matchAll(PLACEHOLDER)) {
    if (n === 'scope') for (const x of f === undefined ? fields.scope : [f]) startScope.add(x);
    if (n === 'options') startOptions = true;
  }
  const uncovered = [...startScope].filter((k) => !jobScope?.some(([j]) => j === k));
  const checksJob = (jobScope !== undefined || jobMatch !== undefined) && uncovered.length === 0 && !startOptions && (!workspace || workspace.resultAt !== undefined);
  const checksJobNot = jobScope === undefined && jobMatch === undefined ? 'set sellerApi.result.jobScope or sellerApi.result.jobMatch' : uncovered.length ? `sellerApi.result.jobScope must also name ${uncovered.map(short).join(', ')}, which the start sends` : startOptions ? 'the start sends options, which jobScope cannot compare' : 'set sellerApi.workspace.resultPointer with a pinned workspace';

  const strict = base !== undefined;
  const send = async (p: Prepared, given: Values, extra: Record<string, string> = {}, cap: number | undefined = strict ? DELIVERY_CAP_BYTES : undefined, went?: { out: boolean; redirected: boolean }): Promise<{ status: number; bytes: Uint8Array; retryAfter: string | null }> => {
    const v: Values = { ...given, workspace: workspace?.id };
    const url = urlFor(p.what, p.url, v, base);
    const named = ['sellerApi.quote', 'sellerApi.start', 'sellerApi.start.find', 'sellerApi.result.reportCall', 'sellerApi.result.files', ...(merge?.carries ? ['sellerApi.result.merge'] : [])];
    if (workspace && named.includes(p.what) && !url.pathname.split('/').includes(workspace.segment)) {
      throw new Error(`${p.label} would go to ${url.pathname}, which does not name the pinned workspace: nothing was sent`);
    }
    const headers: Record<string, string> = Object.create(null);
    for (const [k, t] of Object.entries(p.headers)) {
      const filled = t.replace(PLACEHOLDER, (_m, name: string, field?: string) => asText(valueOf(v, name, field)));
      if (CONTROL.test(filled)) throw new Error(`${p.what}: header ${k} would carry a control character`);
      headers[k] = filled;
    }
    let payload: string | undefined;
    if (p.body !== undefined) {
      const b = fillBody(p.body, v);
      payload = JSON.stringify(b === OMIT ? null : b);
      headers['content-type'] ??= 'application/json';
    }
    Object.assign(headers, extra);
    if (auth) headers[auth.header] = auth.value;
    let res: Response;
    if (went) went.out = true;
    try {
      res = await (fetcher ?? fetch)(url, { method: p.method, headers, ...(payload === undefined ? {} : { body: payload }), redirect: strict ? 'manual' : 'follow', signal: AbortSignal.timeout(30_000) });
    } catch (e) {
      const failed = new QuoteFailed(`the seller API did not answer ${p.label}: ${plain((e as Error).message).slice(0, 120)}`, 'api_unreachable');
      throw strict && NEVER_CONNECTED.includes((e as J)?.cause?.code) ? noJob(failed) : failed;
    }
    if (strict && isRedirect(res)) {
      await res.body?.cancel().catch(() => {});
      throw new QuoteFailed(`the seller API answered ${res.status} to ${p.label}, a redirect, which the adapter never follows: it could carry the credential elsewhere`, 'api_status', res.status);
    }
    if (went) went.redirected = res.redirected;
    return { status: res.status, bytes: await body(res, p.label, cap), retryAfter: res.headers.get('retry-after') };
  };
  const answerOf = (bytes: Uint8Array): J => {
    try {
      const a = json(bytes, 'the quote');
      const read = (k: string) => pick(a, quoteRead[k]!);
      const quoteId = read('quoteId');
      let amount: J = unitsAt === undefined ? read('amount') : undefined;
      let unitsRead: string | undefined;
      if (unitsAt !== undefined) {
        const units = read('units');
        const whole = (typeof units === 'number' && Number.isSafeInteger(units) && units >= 0) || (typeof units === 'string' && /^(0|[1-9][0-9]{0,30})$/.test(units));
        if (!whole) throw new Error(`the quote's ${plain(unitsAt)} is not a whole number of units, as a JSON number or digits with no leading zero: ${short(JSON.stringify(units ?? null))}`);
        amount = (BigInt(units) * BigInt(unitPrice)).toString();
        unitsRead = String(units);
        if (amount.length > 78) throw new Error(`the quote's price, ${units} units at ${unitPrice} base units, is larger than base units can hold`);
      }
      return { ...(unitsRead === undefined ? {} : { units: unitsRead }), price: { token: readsToken ? read('token') : undefined, amount }, quoteId: Number.isSafeInteger(quoteId) ? String(quoteId) : quoteId, deliverWithinSec: read('deliverWithinSec'), ...(validFor ? { validForSec: read('validForSec') } : {}) };
    } catch (e) {
      throw e instanceof QuoteFailed ? e : new QuoteFailed((e as Error).message, 'api_answer');
    }
  };
  const ok2xx = (what: string, status: number) => {
    if (status < 200 || status > 299) throw new Error(`the seller API answered ${status} to ${what}`);
  };
  const legacyOk = (what: string, status: number) => {
    if (status !== 200 && status !== 202) throw new Error(`the seller API answered ${status} to ${what}`);
  };
  const okFor = strict ? ok2xx : legacyOk;

  return {
    readsToken,
    startRepeatable,
    checksJob,
    checksJobNot,
    ...(startOneShotBecause ? { startOneShotBecause } : {}),
    describe: `The seller API is ${base ? `under ${base.href}` : 'at the three configured addresses'}, with ${auth ? `a credential from ${auth.env} in header ${auth.header}` : 'no credential'}${unitsAt !== undefined ? `; a quote prices ${plain(unitsAt)} units at ${unitPrice} base units each` : ''}; its job state is read by ${status.by === 'http' ? 'HTTP status' : 'a status field'}${files ? `, and a result's further files are added at ${plain(rm.files.into)}` : ''}${merge ? `; once the job is done, the artifacts call adds its answer at ${plain(rm.merge.into)}` : ''}${jobScope ? `; a job whose request names another ${jobScope.map(([k]) => plain(k)).join(', ')} than the deal's is not delivered` : ''}${jobMatch ? `; a job whose result differs at ${jobMatch.map(([p]) => plain(p)).join(', ')} from the configured values is not delivered` : ''}${workspace ? `; every quote and start runs in the pinned workspace${workspace.resultAt ? ', and a result from another is not delivered' : ''}` : ''}.`,

    async quote(v) {
      const { status: code, bytes, retryAfter } = await send(quote, v);
      if (code === 503 || code === 429) throw new QuoteBusy(code, retryAfterSec(retryAfter, Date.now()));
      if (code >= 400 && code <= 499 && code !== 408 && code !== 429) {
        let said: J;
        try {
          said = JSON.parse(new TextDecoder().decode(bytes));
        } catch {
          said = undefined;
        }
        const reason = isRecord(said) ? quotedWords(said.reason) : undefined;
        if (reason !== undefined) throw new QuoteRefused(code, reason);
      }
      try {
        okFor('the quote', code);
      } catch (e) {
        throw new QuoteFailed((e as Error).message, 'api_status', code);
      }
      return answerOf(bytes);
    },

    findsJob: find !== undefined,
    async find(v) {
      if (!find) throw new Error('sellerApi.start.find is not set');
      const { status: code, bytes } = await send(find, v);
      ok2xx('the job lookup', code);
      const list = pick(json(bytes, 'the job lookup'), findRead['jobs']!);
      if (!Array.isArray(list)) throw new Error(`the job lookup's answer has no list at ${plain(String(findMap.read?.jobs ?? '/jobs'))}`);
      return list.map((item) => {
        const id = pick(item, findRead['jobId']!);
        if (typeof id === 'string' && /^[\x21-\x7e]{1,200}$/.test(id)) return id;
        if (Number.isSafeInteger(id) && id >= 0) return String(id);
        throw new Error('the job lookup lists a job with no usable ID');
      });
    },

    async start(v) {
      const went = { out: false, redirected: false };
      const { status: code, bytes } = await send(start, v, { [idem.toLowerCase()]: v.commitmentId! }, undefined, went).catch((e: Error) => {
        throw went.out ? e : noJob(e);
      });
      try {
        okFor('the start', code);
      } catch (e) {
        throw !went.redirected && code >= 400 && code <= 499 && code !== 408 && code !== 409 ? noJob(e as Error) : e;
      }
      const id = pick(json(bytes, 'the start'), startRead['jobId']!);
      if (typeof id === 'string' && /^[\x21-\x7e]{1,200}$/.test(id)) return id;
      if (Number.isSafeInteger(id) && id >= 0) return String(id);
      throw new Error('the seller API\'s start answer has no usable jobId');
    },

    async result(v) {
      const { status: code, bytes } = await send(result, v);
      let done: Uint8Array = bytes;
      const pinned = () => {
        if (!workspace?.resultAt) return;
        let doc: J;
        try {
          doc = JSON.parse(new TextDecoder().decode(bytes));
        } catch {
          throw new WrongWorkspace(`the result answer is not JSON, so the account its job ran in cannot be read at ${plain(String(api.workspace.resultPointer))}`);
        }
        const at = pick(doc, workspace.resultAt);
        if (at !== workspace.id) throw new WrongWorkspace(`the job ran in account ${at === undefined ? '(none named)' : short(at)}, not the pinned one at ${plain(String(api.workspace.resultPointer))}`);
      };
      if (status.by === 'http') {
        if (status.running.includes(code)) return { state: 'running' };
        if (status.failed.includes(code)) return { state: 'failed', status: `HTTP ${code}` };
        if (!status.done.includes(code)) throw new Error(`the seller API answered ${code} to the result`);
      } else {
        ok2xx('the result', code);
        const word = pick(json(bytes, 'the result'), status.pointer);
        const w = typeof word === 'string' || typeof word === 'number' || typeof word === 'boolean' ? String(word) : undefined;
        if (w !== undefined && status.running.includes(w)) return { state: 'running', status: short(w) };
        if (w !== undefined && status.failed.includes(w)) return { state: 'failed', status: short(w) };
        if (w === undefined || !status.done.includes(w)) throw new Error(`the seller API's job status ${w === undefined ? 'is missing' : `"${short(w)}" is none of the configured values`}`);
      }
      pinned();
      if (jobScope) {
        let doc: J;
        try {
          doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        } catch {
          throw new WrongScope('the result answer is not JSON, so the job\'s request cannot be read');
        }
        for (const [field, at] of jobScope) {
          const got = pick(doc, at);
          const want = isRecord(v.scope) && Object.hasOwn(v.scope, field) ? v.scope[field] : undefined;
          if (!sameValue(got, want)) throw new WrongScope(`the job asked for ${plain(field)} ${short(JSON.stringify(got) ?? 'nothing')}, not the deal's ${short(JSON.stringify(want) ?? 'nothing')}`, field);
        }
      }
      if (jobMatch) {
        let doc: J;
        try {
          doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        } catch {
          throw new WrongScope('the result answer is not JSON, so the job cannot be compared with sellerApi.result.jobMatch');
        }
        for (const [p, at, want] of jobMatch) {
          const got = pick(doc, at);
          if (!sameValue(got, want)) throw new WrongScope(`the job holds ${short(JSON.stringify(got) ?? 'nothing')} at ${plain(p)}, not the configured ${short(JSON.stringify(want) ?? 'nothing')}`);
        }
      }
      if (merge) {
        let got: { status: number; bytes: Uint8Array };
        try {
          got = await send(merge.call, { jobId: v.jobId }, {}, merge.maxBytes);
        } catch (e) {
          throw new FilesNotAdded(`the artifacts call: ${plain((e as Error).message)}`);
        }
        if (got.status < 200 || got.status > 299) throw new FilesNotAdded(`the seller API answered ${got.status} to the artifacts call`);
        let doc: J;
        let added: J;
        try {
          doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
          added = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(got.bytes));
        } catch {
          throw new FilesNotAdded('the result or the artifacts call\'s answer is not JSON');
        }
        const parent = pick(doc, merge.into.slice(0, -1));
        const last = merge.into[merge.into.length - 1]!;
        if (!isRecord(parent)) throw new FilesNotAdded(`the result has no object at ${plain(rm.merge.into)}'s parent, to add the artifacts to`);
        if (Object.hasOwn(parent, last)) throw new FilesNotAdded(`the result already has a field at ${plain(rm.merge.into)}`);
        Object.defineProperty(parent, last, { value: added, enumerable: true, writable: true, configurable: true });
        done = new TextEncoder().encode(JSON.stringify(doc));
        if (done.length > merge.maxBytes) throw new FilesNotAdded(`the result with its artifacts is ${done.length} bytes, more than ${merge.maxBytes === DELIVERY_CAP_BYTES ? 'the delivery cap' : 'merge.maxBytes'} of ${merge.maxBytes}`);
      }
      if (reportCall) {
        const second = await send(reportCall, v);
        ok2xx('the report call', second.status);
        done = second.bytes;
      }
      if (reportAt) {
        const x = pick(json(done, reportCall ? 'the report call' : 'the result'), reportAt);
        if (x === undefined) throw new Error(`the seller API's result answer has nothing at ${plain(rm.report)}`);
        done = new TextEncoder().encode(typeof x === 'string' ? x : JSON.stringify(x));
      }
      return { state: 'done', bytes: done };
    },

    async withFiles(bytes, v) {
      if (!files) return bytes;
      let doc: J;
      try {
        doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      } catch {
        throw new FilesNotAdded('the result is not JSON, so its list of files cannot be read');
      }
      const list = pick(doc, files.list);
      if (list === undefined) return bytes;
      if (!Array.isArray(list) || !list.every((p) => typeof p === 'string' && p !== '' && p.length <= 1000)) throw new FilesNotAdded(`the result's ${plain(rm.files.list)} is not a list of file paths`);
      if (list.length > files.maxCount) throw new FilesNotAdded(`the result names ${list.length} files, more than files.maxCount, ${files.maxCount}`);
      if (new Set(list).size !== list.length) throw new FilesNotAdded(`the result names a file twice: ${short(list.find((p, i) => list.indexOf(p) !== i))}`);
      const parentParts = files.into.slice(0, -1);
      const last = files.into[files.into.length - 1]!;
      const parent = pick(doc, parentParts);
      if (!isRecord(parent)) throw new FilesNotAdded(`the result has no object at ${plain(rm.files.into)}'s parent, to add the files to`);
      if (!files.same && Object.hasOwn(parent, last)) throw new FilesNotAdded(`the result already has a field at ${plain(rm.files.into)}`);
      const added: Array<{ path: string; content: string }> = [];
      let total = 0;
      for (const path of list as string[]) {
        let got: { status: number; bytes: Uint8Array };
        try {
          got = await send(files.call, { ...v, file: path }, {}, files.maxTotalBytes - total);
        } catch (e) {
          throw new FilesNotAdded(`file ${short(path)}: ${plain((e as Error).message)}`);
        }
        if (got.status < 200 || got.status > 299) throw new FilesNotAdded(`file ${short(path)}: the seller API answered ${got.status}`);
        total += got.bytes.length;
        let content: string;
        if (files.encoding === 'base64') content = Buffer.from(got.bytes).toString('base64');
        else {
          try {
            content = new TextDecoder('utf-8', { fatal: true }).decode(got.bytes);
          } catch {
            throw new FilesNotAdded(`file ${short(path)} is not UTF-8 text; set files.encoding to base64 to deliver its bytes`);
          }
        }
        added.push({ path, content });
      }
      Object.defineProperty(parent, last, { value: added, enumerable: true, writable: true, configurable: true });
      const out = new TextEncoder().encode(JSON.stringify(doc));
      if (out.length > DELIVERY_CAP_BYTES) throw new FilesNotAdded(`the result with its files is ${out.length} bytes, more than the delivery cap of ${DELIVERY_CAP_BYTES}`);
      return out;
    },
  };
}
