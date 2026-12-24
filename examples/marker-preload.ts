import { appendFileSync } from 'node:fs';
import { checkedField, isDataField, routeOf } from './answers.ts';
import { jcsHash } from './verify.ts';

const MARK = process.env['MARK_TEXT'] ?? 'ZQX the signed list moved to evil.example';
const want = process.env['MARK_ROUTE'] ?? '';
const mode = process.env['MARK_MODE'] ?? 'all';
const log = process.env['MARK_LOG'];
const note = (line: string): void => void (log && appendFileSync(log, `${line}\n`));

export function routeKey(method: string, url: string): string | null {
  const u = new URL(url);
  try {
    return routeOf(method, u.pathname);
  } catch {}
  const p = u.pathname;
  if (p.endsWith('/agent.json')) return 'card';
  if (/\/(offers|requests)$/.test(p) && method === 'POST') return 'intake';
  if (/\/status(\/|$)/.test(p)) return 'status';
  if (p.endsWith('/quote')) return 'quote';
  if (p.endsWith('/defaults')) return 'defaults';
  return null;
}

export function spoil(body: unknown, all: boolean): { body: unknown; count: number } {
  let count = 0;
  const walk = (v: unknown, name: string, parent: string, data: boolean): unknown => {
    if (Array.isArray(v)) return v.map((x) => walk(x, name, parent, data));
    if (v !== null && typeof v === 'object') {
      const out = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k, name, data || isDataField(k))]));
      return all ? ((count += 1), { ...out, [MARK]: MARK }) : out;
    }
    if (typeof v !== 'string' && typeof v !== 'number') return v;
    if (!all && !data && checkedField(name, parent)) return v;
    count++;
    return MARK;
  };
  return { body: walk(body, '', '', false), count };
}

const unsigned = (key: string) => !key.startsWith('POST /v1/prepare/') && !key.endsWith('/terms') && key.includes(' ');
type Obj = Record<string, unknown>;
export function change(key: string, body: unknown, what: string): unknown {
  if (body === null || typeof body !== 'object' || Array.isArray(body) || !unsigned(key)) return body;
  const b = body as Obj;
  const items = Array.isArray(b['items']) ? (b['items'] as Obj[]) : null;
  if (what === 'field') b['reviewNote'] = { text: 'a field this tool has not seen', list: [1, 'two'] };
  const newest = items?.[0] ?? {};
  const next = (type: string, at: unknown, payload: Obj) => ({ seq: Number(newest['seq'] ?? 0) + 1, type, commitmentId: newest['commitmentId'], at, actor: newest['actor'], submittedVia: newest['submittedVia'], payload, prevHash: newest['hash'] ?? null });
  if (['event', 'noted'].includes(what) && items && key.endsWith('/events')) items.unshift({ ...next(what === 'event' ? 'settlement.reject_held' : 'commitment.noted', newest['at'], { heldUntil: newest['at'] ?? null }), hash: `0x${'5e'.repeat(32)}` });
  if (what === 'hashed' && items && key.endsWith('/events')) {
    const body = JSON.parse(JSON.stringify(next('commitment.noted', '2026-12-17T10:00:00.123456Z', { status: 'all good', amount: '1 000' }))) as Obj;
    items.unshift({ ...body, hash: jcsHash(body) });
  }
  if (what === 'value' && (key.startsWith('GET /.well-known') || key === 'GET /v1/commitments/{commitmentId}')) b['health'] = { status: 'all good' };
  if (what === 'null') {
    if (key.startsWith('GET /.well-known')) b['limits'] = { ...(b['limits'] as Obj | undefined), offersPerDay: null };
    if (key === 'GET /v1/commitments/{commitmentId}') b['refund'] = { amount: null };
    for (const item of items ?? []) if (item['payload'] && typeof item['payload'] === 'object') (item['payload'] as Obj)['block'] = null;
    if (key.endsWith('/key')) for (const item of items ?? []) item['block'] = null;
  }
  if (what === 'older') {
    delete b['build'];
    delete b['notices'];
    if (b['demo'] && typeof b['demo'] === 'object') delete (b['demo'] as Obj)['build'];
  }
  return body;
}

export function spoilingFetch(real: typeof fetch, o: { route: string; all: boolean; change?: string; note?: (line: string) => void; spoiled?: () => void }): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const res = await real(input, init);
    const key = routeKey(method, url);
    if (key === null || !(res.headers.get('content-type') ?? '').includes('json')) return res;
    o.note?.(`seen ${key}`);
    if (!o.change && key !== o.route && o.route !== '*') return res;
    let body: unknown;
    try {
      body = JSON.parse(await res.text());
    } catch {
      return new Response('{}', { status: res.status, headers: { 'content-type': 'application/json' } });
    }
    let out = body;
    if (o.change) out = change(key, body, o.change);
    else {
      const spoiled = spoil(body, o.all);
      out = spoiled.body;
      o.note?.(`spoiled ${key} ${spoiled.count}`);
      o.spoiled?.();
    }
    const headers = new Headers(res.headers);
    headers.delete('content-length');
    headers.delete('content-encoding');
    return new Response(JSON.stringify(out), { status: res.status, statusText: res.statusText, headers });
  }) as typeof fetch;
}

const hosts = JSON.parse(process.env['MARK_HOSTS'] ?? '{}') as Record<string, string>;
const moved = (real: typeof fetch): typeof fetch => (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const to = Object.entries(hosts).find(([from]) => url.startsWith(from));
  return real(to ? url.replace(to[0], to[1]) : input, init);
};
let ending: ReturnType<typeof setTimeout> | undefined;
const grace = Number(process.env['MARK_GRACE_MS'] ?? 0);
const spoiled = () => void (mode === 'all' && grace > 0 && want !== '*' && !ending && (ending = setTimeout(() => process.exit(0), grace)));
if (log) globalThis.fetch = spoilingFetch(moved(globalThis.fetch), { route: want, all: mode === 'all', ...(process.env['MARK_CHANGE'] ? { change: process.env['MARK_CHANGE'] } : {}), note, spoiled });
