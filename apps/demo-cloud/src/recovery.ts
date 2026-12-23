import { sha256 } from '@holdback/core/crypto';
import type { StoredRows } from './storage.js';

export const RECOVERY_PATH = '/recovery';
export const RECOVERY_ALARM_MS = 60_000;
const HISTORY_MS = 30 * 86_400_000;
const RESTART_AFTER_MS = 250;
const KEY = /^[0-9a-f]{64}$/;
const BOOKMARK = /^[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{32}$/;
const FINAL = new Set(['Released', 'Refunded', 'Settled', 'Expired']);

export interface RecoverableStorage extends StoredRows {
  getCurrentBookmark?(): Promise<string>;
  getBookmarkForTime?(at: number): Promise<string>;
  onNextSessionRestoreBookmark?(bookmark: string): Promise<string>;
}

export interface RecoverableState {
  storage: RecoverableStorage;
  abort?(reason?: string): void;
}

export type Row = [string, unknown];

export interface Carry {
  keep(rows: Row[]): Promise<void>;
  take(): Promise<Row[]>;
  drop(): Promise<void>;
}

export const UNTAGGED_PREFIX = 'tgu:';
const UNTAGGED_PER_ROW = 1000;
export const CARRIED = ['dk:', 'dkp:', 'jd:', 'jr:', 'jrr:', 'hr:', 'dl:', 'dlo:', 'vd:', 'vo:', 'ehr:', 'tg:', UNTAGGED_PREFIX, 'eh'] as const;

export interface EventsIssued {
  next: number;
  lastHash: string | null;
  at: number;
}
const KEPT = 'carried:';
const KEPT_FOR_MS = 30 * 86_400_000;
const dealOf = (key: string): string | undefined => (key.startsWith('dk:') || key.startsWith('jd:') ? key.split('|')[1] : undefined);

export async function carriedRows(storage: StoredRows, now: () => number = Date.now): Promise<Row[]> {
  const rows: Row[] = [];
  for (const prefix of CARRIED) if (prefix !== 'eh' && prefix !== UNTAGGED_PREFIX) for (const [k, v] of await storage.list({ prefix })) rows.push([k, v]);
  const tagged = new Set(rows.filter(([k]) => k.startsWith('tg:')).map(([k]) => k.slice(3)));
  const untagged = [...(await dealsEverPosted(storage))].filter((id) => !tagged.has(id)).sort();
  for (let i = 0; i < untagged.length; i += UNTAGGED_PER_ROW) rows.push([`${UNTAGGED_PREFIX}${String(i / UNTAGGED_PER_ROW).padStart(6, '0')}`, untagged.slice(i, i + UNTAGGED_PER_ROW)]);
  const events = [...(await storage.list<Array<{ hash?: string }>>({ prefix: 'e:' })).values()].flat();
  const before = await storage.get<EventsIssued>('eh');
  const issued: EventsIssued = { next: events.length, lastHash: events.at(-1)?.hash ?? null, at: now() };
  rows.push(['eh', before && before.next > issued.next ? before : issued]);
  rows.push(['rs', { at: now() }]);
  return rows;
}

async function dealsEverPosted(storage: StoredRows): Promise<Set<string>> {
  const ids = new Set<string>([...(await storage.list({ prefix: 'b:' })).keys()].map((k) => k.slice(2)));
  for (const row of (await storage.list<string[]>({ prefix: UNTAGGED_PREFIX })).values()) for (const id of Array.isArray(row) ? row : []) ids.add(id);
  for (const entry of (await storage.list<{ op?: string; submission?: { kind?: string; commitment?: { id?: unknown } } }>({ prefix: 'j:' })).values()) {
    const id = entry?.op === 'submit' && entry.submission?.kind === 'offer' ? entry.submission.commitment?.id : undefined;
    if (typeof id === 'string') ids.add(id);
  }
  return ids;
}

const decidedAt = (v: unknown): number => Date.parse(String((v as { decidedAt?: unknown } | null)?.decidedAt ?? ''));

interface VerdictRow {
  secret?: unknown;
  decided: unknown[];
}

function mergeVerdict(here: VerdictRow | undefined, carried: VerdictRow): VerdictRow {
  if (!here) return carried;
  const kept = (carried.decided?.length ?? 0) > (here.decided?.length ?? 0) ? carried : here;
  if (here.secret !== undefined && carried.secret !== undefined) return kept;
  const { secret: _erased, ...rest } = kept; // eslint-disable-line @typescript-eslint/no-unused-vars
  return rest as VerdictRow;
}

async function markRestored(storage: StoredRows, at: number): Promise<number> {
  const was = (await storage.get<{ at: number }>('rs'))?.at;
  if (was !== undefined && was >= at) return was;
  await storage.put({ rs: { at } });
  return at;
}

export async function carryBack(storage: StoredRows, rows: readonly Row[]): Promise<number> {
  const out: Record<string, unknown> = {};
  const deleted = new Set([...rows.map(([k]) => k), ...(await storage.list({ prefix: 'dl:' })).keys()].filter((k) => k.startsWith('dl:')).map((k) => k.slice(3)));
  const verdicts = new Map<string, VerdictRow>();
  for (const [k, v] of rows) {
    if (!k.startsWith('vd:')) continue;
    const here = await storage.get<VerdictRow>(k);
    const kept = mergeVerdict(here, v as VerdictRow);
    verdicts.set(k.slice(3), kept);
    if (JSON.stringify(kept) !== JSON.stringify(here)) out[k] = kept;
  }
  let restoredAt: number | undefined;
  for (const [k, v] of rows) {
    if (k === 'rs') {
      restoredAt = (v as { at?: unknown } | null)?.at as number | undefined;
      continue;
    }
    if (!CARRIED.some((p) => k.startsWith(p)) || k.startsWith('vd:')) continue;
    if (k.startsWith('vo:')) {
      if (verdicts.get(k.slice(3))?.secret && (await storage.get(k)) === undefined) out[k] = v;
      continue;
    }
    const deal = dealOf(k);
    if (deal !== undefined && deleted.has(deal)) continue;
    const here = await storage.get(k);
    if (k.startsWith(UNTAGGED_PREFIX)) {
      const both = [...new Set([...(Array.isArray(here) ? (here as string[]) : []), ...(Array.isArray(v) ? (v as string[]) : [])])];
      if (!Array.isArray(here) || both.length > here.length) out[k] = both;
      continue;
    }
    const later = k === 'eh' ? (v as EventsIssued).next > ((here as EventsIssued | undefined)?.next ?? -1) : k.startsWith('jr:') && decidedAt(v) > decidedAt(here);
    if (here === undefined || later) out[k] = v;
  }
  const keys = Object.keys(out);
  for (let i = 0; i < keys.length; i += 100) await storage.put(Object.fromEntries(keys.slice(i, i + 100).map((k) => [k, out[k]])));
  if (typeof restoredAt === 'number') await markRestored(storage, restoredAt);
  const erased = [...verdicts].filter(([, v]) => v.secret === undefined).map(([id]) => `vo:${id}`);
  for (let i = 0; i < erased.length; i += 100) await storage.delete(erased.slice(i, i + 100));
  return keys.length;
}

export const encodeRows = (rows: readonly Row[]): string => JSON.stringify(rows, (_k, v: unknown) => (v instanceof Uint8Array ? { $bytes: btoa(String.fromCharCode(...v)) } : v));
export const decodeRows = (text: string): Row[] =>
  JSON.parse(text, (_k, v: unknown) => (v && typeof v === 'object' && typeof (v as { $bytes?: unknown }).$bytes === 'string' && Object.keys(v).length === 1 ? Uint8Array.from(atob((v as { $bytes: string }).$bytes), (c) => c.charCodeAt(0)) : v)) as Row[];

export function carryThrough(object: { fetch(r: Request): Promise<Response> }, key: string): Carry {
  const call = async (action: string, rows?: readonly Row[]) => {
    const res = await object.fetch(new Request(`https://carry.invalid${RECOVERY_PATH}`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ action, ...(rows ? { rows: encodeRows(rows) } : {}) }) }));
    if (!res.ok) throw new Error(`the carry object answered ${res.status} to ${action}`);
    return (await res.json()) as { rows?: string };
  };
  return {
    keep: async (rows) => void (await call('carry-keep', rows)),
    take: async () => decodeRows((await call('carry-take')).rows ?? '[]'),
    drop: async () => void (await call('carry-drop')),
  };
}

export interface Stored {
  meta: { start: string; settlement: string; rules: string | null } | null;
  deals: { total: number; open: Array<{ id: string; state: string }>; unreadable: string[] };
  deletionRecords: number;
  openRelayerRows: number;
  cursorBlock: string | null;
  guard: {
    registrations: Array<{ address: string; policy: unknown; registryHash: string | undefined }>;
    deals: Array<{ id: string; state: string; policyHash: string | undefined; registryHash: string | undefined; primary: string | undefined }>;
  };
}

type StoredBook = { state?: { kind?: string; terms?: { adjudication?: { adjudicator?: string; policyHash?: string; registryHash?: string } } }; behind?: { stage?: string } } | null;
type StoredRegistration = { record?: { address?: string; policy?: unknown; registry?: { hash?: string } } } | null;

const digest = (s: string) => sha256(new TextEncoder().encode(s));
const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });

export const stoppedForRecovery = (env: Readonly<Record<string, unknown>>): boolean => typeof env['RECOVERY_KEY'] === 'string' && env['RECOVERY_KEY'] !== '';

function stopped(): Response {
  const detail = 'This service is stopped while its operator restores its records. Nothing was sent. The money of a funded deal is in the settlement contract, which still enforces every deadline. Retry later with the same Idempotency-Key.';
  return json(503, { type: 'internal', title: 'Stopped for recovery', status: 503, detail, retryAfterSec: 300 }, { 'content-type': 'application/problem+json', 'retry-after': '300' });
}

export async function storedNow(storage: StoredRows): Promise<Stored> {
  const meta = await storage.get<{ start: string; settlement?: string; rules?: string }>('meta');
  const books = [...(await storage.list<StoredBook>({ prefix: 'b:' }))].map(([k, b]) => ({ id: k.slice(2), state: b?.behind?.stage ?? b?.state?.kind, adjudication: b?.state?.terms?.adjudication }));
  const open = books.filter((b) => b.state !== undefined && !FINAL.has(b.state));
  const registrations = [...(await storage.list<StoredRegistration>({ prefix: 'ar:' })).values()].flatMap((r) => (r?.record?.address ? [{ address: r.record.address.toLowerCase(), policy: r.record.policy, registryHash: r.record.registry?.hash }] : []));
  return {
    meta: meta ? { start: meta.start, settlement: meta.settlement ?? 'sim', rules: meta.rules ?? null } : null,
    deals: {
      total: books.length,
      open: open.map((b) => ({ id: b.id, state: b.state! })),
      unreadable: books.filter((b) => b.state === undefined).map((b) => b.id),
    },
    deletionRecords: (await storage.list({ prefix: 'dl:' })).size,
    openRelayerRows: (await storage.list({ prefix: 'lane:' })).size,
    cursorBlock: (await storage.get<{ block: string }>('cursor'))?.block ?? null,
    guard: {
      registrations,
      deals: open.map((b) => ({ id: b.id, state: b.state!, policyHash: b.adjudication?.policyHash, registryHash: b.adjudication?.registryHash, primary: b.adjudication?.adjudicator?.toLowerCase() })),
    },
  };
}

export async function recover(request: Request, env: Readonly<Record<string, unknown>>, state: RecoverableState, now: () => number = Date.now, carry?: Carry): Promise<Response> {
  const key = String(env['RECOVERY_KEY']);
  if (new URL(request.url).pathname !== RECOVERY_PATH || request.method !== 'POST') return stopped();
  const given = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!KEY.test(key) || given === undefined || digest(given) !== digest(key)) return stopped();
  const body = (await request.json().catch(() => null)) as Body | null;
  try {
    return await act(body, state, now, carry);
  } catch (e) {
    return json(502, { error: `the storage refused: ${(e as Error).message}` });
  }
}

type Body = { action?: unknown; at?: unknown; bookmark?: unknown; rows?: unknown };

async function act(body: Body | null, state: RecoverableState, now: () => number, carry?: Carry): Promise<Response> {
  const { storage } = state;
  if (body?.action === 'carry-keep') {
    if (typeof body.rows !== 'string') return json(400, { error: '`rows` must be the encoded rows' });
    const fresh: Record<string, unknown> = {};
    for (const [k, v] of decodeRows(body.rows)) if ((await storage.get(KEPT + k)) === undefined) fresh[KEPT + k] = { at: now(), v };
    const keys = Object.keys(fresh);
    for (let i = 0; i < keys.length; i += 100) await storage.put(Object.fromEntries(keys.slice(i, i + 100).map((k) => [k, fresh[k]])));
    return json(200, { kept: keys.length });
  }
  if (body?.action === 'carry-take') {
    const kept = [...(await storage.list<{ at: number; v: unknown }>({ prefix: KEPT }))];
    return json(200, { rows: encodeRows(kept.filter(([, w]) => now() - w.at < KEPT_FOR_MS).map(([k, w]): Row => [k.slice(KEPT.length), w.v])) });
  }
  if (body?.action === 'carry-drop') {
    const keys = [...(await storage.list({ prefix: KEPT })).keys()];
    for (let i = 0; i < keys.length; i += 100) await storage.delete(keys.slice(i, i + 100));
    return json(200, { dropped: keys.length });
  }
  if (body?.action === 'restored') {
    const at = typeof body.at === 'string' && Number.isFinite(Date.parse(body.at)) && Date.parse(body.at) <= now() ? Date.parse(body.at) : now();
    const kept = await markRestored(storage, at);
    return json(200, { restoredAt: new Date(kept).toISOString() });
  }
  if (body?.action === 'carry') {
    if (!carry) return json(200, { carriedBack: 0 });
    const carriedBack = await carryBack(storage, await carry.take());
    await carry.drop();
    console.warn(`demo world: recovery: put back ${carriedBack} rows the restore would have lost`);
    return json(200, { carriedBack });
  }
  if (body?.action === 'look') {
    if (!storage.getCurrentBookmark || !storage.getBookmarkForTime) return json(501, { error: 'this runtime keeps no restore history' });
    let before: { at: string; bookmark: string } | undefined;
    if (body.at !== undefined) {
      const at = typeof body.at === 'string' ? Date.parse(body.at) : NaN;
      if (!(at < now() && at > now() - HISTORY_MS)) return json(400, { error: '`at` must be a time in the last 30 days, such as 2026-12-17T09:30:00Z' });
      before = { at: new Date(at).toISOString(), bookmark: await storage.getBookmarkForTime(at) };
    }
    const current = await storage.getCurrentBookmark();
    const summary = await storedNow(storage).then((stored) => ({ stored }), (e: unknown) => ({ stored: null, storedError: `the stored data could not be summed up: ${(e as Error).message}` }));
    return json(200, { now: current, ...(before ? { before } : {}), ...summary });
  }
  if (body?.action === 'restore') {
    if (!storage.onNextSessionRestoreBookmark || !state.abort) return json(501, { error: 'this runtime keeps no restore history' });
    if (typeof body.bookmark !== 'string' || !BOOKMARK.test(body.bookmark)) return json(400, { error: '`bookmark` must be one that `look` returned' });
    const rows = carry ? await carriedRows(storage, now) : [];
    if (carry) await carry.keep(rows);
    const undo = await storage.onNextSessionRestoreBookmark(body.bookmark);
    console.warn(`demo world: recovery: restoring bookmark ${body.bookmark}; to undo it, restore ${undo}`);
    setTimeout(() => state.abort!('recovery: the object restarts to restore its storage'), RESTART_AFTER_MS);
    return json(202, { restoring: body.bookmark, undo, carried: carry ? rows.length : null });
  }
  return json(400, { error: '`action` must be `look`, `restore`, `carry` or `restored`' });
}
