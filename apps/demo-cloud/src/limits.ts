import { canonicalKeccak, type Hex32, type Sha256 } from '@holdback/core';
import { INBOX_LIMITS, MAX_REGISTRATION_BYTES, PROBLEM_BASE, PROBLEMS, type ApiProblemType, type QuotaSubject, type QuotaTake } from '@holdback/operator';
import type { WorldStorage } from './storage.js';

export const FLOOD_CEILING = { limit: 500, periodSec: 10 } as const;

export const DEFAULT_DAILY_CAPS = { fundedDeals: 100, ciphertextBytes: 268_435_456, fundedDealsAll: 200, requests: 100, requestsAll: 2000, verdicts: 12, verdictsAll: 200, verdictWork: 4 } as const;

export const DEFAULT_TAGGED = { readsPerMin: 600, writesPerMin: 60, deals: 300, fundedDeals: 100, faucetGrants: 60 } as const;

export const DEFAULT_JUDGED_DEALS_PER_PAIR = 3;

export const DEFAULT_RATE = { reads: 1200, writes: 120 } as const;

export interface DailyCapLimits {
  fundedDeals: number;
  ciphertextBytes: number;
  fundedDealsAll: number;
  requests?: number;
  requestsAll?: number;
  verdicts?: number;
  verdictsAll?: number;
  verdictWork?: number;
  taggedDeals?: number;
  taggedFundedDeals?: number;
}

export function clientKey(ip: string): string {
  if (!ip.includes(':')) return ip;
  const [head = '', tail] = ip.toLowerCase().split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = tail === undefined ? h : [...h, ...Array<string>(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return `${groups.slice(0, 4).map((g) => g.padStart(4, '0')).join(':')}::/64`;
}

const BOTH_NODES = -1;
const DAY_MS = 86_400_000;
const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export function secondsToUtcMidnight(ms: number): number {
  return Math.max(1, Math.ceil((Date.parse(`${dayOf(ms)}T00:00:00Z`) + DAY_MS - ms) / 1000));
}

export function wholeNumberVar(env: Readonly<Record<string, string | undefined>>, name: string, fallback: number): number {
  const v = env[name];
  if (v === undefined) return fallback;
  if (!/^(0|[1-9][0-9]{0,14})$/.test(v)) throw new Error(`${name} must be a whole number of 0 or more, not ${JSON.stringify(v)}`);
  return Number(v);
}

export function problemResponse(type: ApiProblemType, detail: string, members: { retryAfterSec?: number; maxBytes?: number } = {}): Response {
  const status = PROBLEMS[type].status;
  const body = { type, title: PROBLEMS[type].title, status, detail, instance: `urn:holdback:request:${crypto.randomUUID()}`, ...members };
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/problem+json',
      link: `<${PROBLEM_BASE}${type}>; rel="type"`,
      ...(members.retryAfterSec !== undefined ? { 'retry-after': String(members.retryAfterSec) } : {}),
    },
  });
}

export const MAX_BODY_BYTES = 1_048_576;

export const bodyCapOf = (path: string): number => {
  const p = path.replace(/\/+$/, '');
  return p === '/v1/adjudicators' ? MAX_REGISTRATION_BYTES : p === '/v1/requests' ? INBOX_LIMITS.maxBodyBytes : MAX_BODY_BYTES;
};

export function oversized(request: Request, path: string): Response | null {
  if (request.method === 'GET' || request.method === 'HEAD') return null;
  const declared = request.headers.get('content-length');
  const cap = bodyCapOf(path);
  if (declared === null || !/^[0-9]+$/.test(declared) || Number(declared) <= cap) return null;
  return problemResponse('payload_too_large', `request bodies to ${path} are limited to ${cap} bytes at this operator; this one declares ${declared}`, { maxBytes: cap });
}

export function emptySegment(url: URL): Response | null {
  return url.pathname.includes('//') ? problemResponse('not_found', `no route ${url.pathname}: a path here has no empty segment`) : null;
}

export async function admitted(flood: { limit(o: { key: string }): Promise<{ success: boolean }> }, key: string, timeoutMs = 100): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const open = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(true), timeoutMs)));
  try {
    return await Promise.race([flood.limit({ key }).then((r) => r.success, () => true), open]);
  } finally {
    clearTimeout(timer);
  }
}

export function flooded(): Response {
  return problemResponse(
    'rate_limited',
    `this operator takes at most ${FLOOD_CEILING.limit} requests per ${FLOOD_CEILING.periodSec} s from one client (an IPv4 address or an IPv6 /64); retry after ${FLOOD_CEILING.periodSec} s, or send the same request to another operator`,
    { retryAfterSec: FLOOD_CEILING.periodSec },
  );
}

interface CapRow {
  funded: number;
  seen: string[];
  bytes: number;
  requests?: number;
  verdicts?: number;
  verdictWork?: number;
  taggedDeals?: number;
}

export type TakeRefusal = 'client' | 'global';

type Pool = 'all' | 'tagged';

export type Take = { ok: true; counted: boolean } | { ok: false; retryAfterSec: number; reason?: TakeRefusal };

export class DailyCaps {
  private readonly rows = new Map<string, Promise<CapRow>>();
  private day = '';

  constructor(
    private readonly storage: WorldStorage,
    private readonly now: () => number,
    private readonly secret: string,
    readonly limits: DailyCapLimits,
  ) {}

  private keyOf(node: number | Pool, client: string): string {
    return typeof node === 'string' ? `lc:${this.day}:${node}` : `lc:${this.day}:${node}:${canonicalKeccak({ limitsClient: client, secret: this.secret }).slice(2, 34)}`;
  }

  private async row(node: number | Pool, client: string): Promise<{ key: string; row: CapRow }> {
    const today = dayOf(this.now());
    if (today !== this.day) {
      this.day = today;
      this.rows.clear();
      const old = [...(await this.storage.list({ prefix: 'lc:', end: `lc:${today}` })).keys()];
      for (let i = 0; i < old.length; i += 128) await this.storage.delete(old.slice(i, i + 128));
    }
    const key = this.keyOf(node, client);
    let row = this.rows.get(key);
    if (!row) {
      row = this.storage.get<CapRow>(key).then((r) => r ?? { funded: 0, seen: [], bytes: 0 });
      this.rows.set(key, row);
      const read = row;
      read.catch(() => {
        if (this.rows.get(key) === read) this.rows.delete(key);
      });
    }
    return { key, row: await row };
  }

  private async pair(node: number, client: string, pool: Pool = 'all'): Promise<{ key: string; row: CapRow; all: { key: string; row: CapRow } }> {
    for (;;) {
      const one = await this.row(node, client);
      const all = await this.row(pool, '');
      const day = `lc:${this.day}:`;
      if (one.key.startsWith(day) && all.key.startsWith(day)) return { ...one, all };
    }
  }

  private refused(reason?: TakeRefusal): Take {
    return { ok: false, retryAfterSec: secondsToUtcMidnight(this.now()), ...(reason ? { reason } : {}) };
  }

  get taggedCaps(): { deals: number; fundedDeals: number } {
    return { deals: this.limits.taggedDeals ?? DEFAULT_TAGGED.deals, fundedDeals: this.limits.taggedFundedDeals ?? DEFAULT_TAGGED.fundedDeals };
  }

  async takeTaggedDeal(): Promise<Take> {
    const { key, row } = await this.row('tagged', '');
    if ((row.taggedDeals ?? 0) >= this.taggedCaps.deals) return this.refused('global');
    row.taggedDeals = (row.taggedDeals ?? 0) + 1;
    await this.storage.put({ [key]: row });
    return { ok: true, counted: true };
  }

  async settleTaggedDeal(accepted: boolean): Promise<void> {
    if (accepted) return;
    const { key, row } = await this.row('tagged', '');
    row.taggedDeals = Math.max(0, (row.taggedDeals ?? 0) - 1);
    await this.storage.put({ [key]: row });
  }

  async takeFunding(node: number, client: string, fingerprint: string, pool: Pool = 'all'): Promise<Take> {
    const { key, row, all } = await this.pair(node, client, pool);
    if (row.seen.includes(fingerprint)) return { ok: true, counted: false };
    if (row.funded >= this.limits.fundedDeals) return this.refused('client');
    if (all.row.funded >= (pool === 'tagged' ? this.taggedCaps.fundedDeals : this.limits.fundedDealsAll)) return this.refused('global');
    row.funded++;
    all.row.funded++;
    row.seen.push(fingerprint);
    await this.storage.put({ [key]: row, [all.key]: all.row });
    return { ok: true, counted: true };
  }

  async settleFunding(node: number, client: string, fingerprint: string, accepted: boolean, pool: Pool = 'all'): Promise<void> {
    if (accepted) return;
    const { key, row, all } = await this.pair(node, client, pool);
    const i = row.seen.indexOf(fingerprint);
    if (i < 0) return;
    row.seen.splice(i, 1);
    row.funded = Math.max(0, row.funded - 1);
    all.row.funded = Math.max(0, all.row.funded - 1);
    await this.storage.put({ [key]: row, [all.key]: all.row });
  }

  async takeBytes(node: number, client: string, bytes: number, stored: () => Promise<boolean>): Promise<Take> {
    if (await stored()) return { ok: true, counted: false };
    const { key, row } = await this.row(node, client);
    if (row.bytes + bytes > this.limits.ciphertextBytes) return this.refused();
    row.bytes += bytes;
    await this.storage.put({ [key]: row });
    return { ok: true, counted: true };
  }

  get requestCaps(): { perClient: number; all: number } {
    return { perClient: this.limits.requests ?? DEFAULT_DAILY_CAPS.requests, all: this.limits.requestsAll ?? DEFAULT_DAILY_CAPS.requestsAll };
  }

  get verdictCaps(): { perClient: number; all: number } {
    return { perClient: this.limits.verdicts ?? DEFAULT_DAILY_CAPS.verdicts, all: this.limits.verdictsAll ?? DEFAULT_DAILY_CAPS.verdictsAll };
  }

  takeRequest(node: number, client: string): Promise<Take> {
    return this.takeOne('requests', this.requestCaps, node, client);
  }

  settleRequest(node: number, client: string, accepted: boolean): Promise<void> {
    return this.settleOne('requests', node, client, accepted);
  }

  get verdictWorkCap(): number {
    return this.limits.verdictWork ?? DEFAULT_DAILY_CAPS.verdictWork;
  }

  async takeVerdict(client: string, what: 'terms' | 'work'): Promise<Take | { ok: false; retryAfterSec: number; reason: 'work' }> {
    const one = await this.takeOne('verdicts', this.verdictCaps, BOTH_NODES, client);
    if (!one.ok || what === 'terms') return one;
    const work = await this.takeOne('verdictWork', { perClient: this.verdictWorkCap, all: Infinity }, BOTH_NODES, client);
    if (work.ok) return work;
    await this.settleOne('verdicts', BOTH_NODES, client, false);
    return { ok: false, retryAfterSec: work.retryAfterSec, reason: 'work' };
  }

  async settleVerdict(client: string, what: 'terms' | 'work', accepted: boolean): Promise<void> {
    await this.settleOne('verdicts', BOTH_NODES, client, accepted);
    if (what === 'work') await this.settleOne('verdictWork', BOTH_NODES, client, accepted);
  }

  private async takeOne(what: 'requests' | 'verdicts' | 'verdictWork', caps: { perClient: number; all: number }, node: number, client: string): Promise<Take> {
    const { key, row, all } = await this.pair(node, client);
    if ((row[what] ?? 0) >= caps.perClient) return this.refused('client');
    if ((all.row[what] ?? 0) >= caps.all) return this.refused('global');
    row[what] = (row[what] ?? 0) + 1;
    all.row[what] = (all.row[what] ?? 0) + 1;
    await this.storage.put({ [key]: row, [all.key]: all.row });
    return { ok: true, counted: true };
  }

  private async settleOne(what: 'requests' | 'verdicts' | 'verdictWork', node: number, client: string, accepted: boolean): Promise<void> {
    if (accepted) return;
    const { key, row, all } = await this.pair(node, client);
    row[what] = Math.max(0, (row[what] ?? 0) - 1);
    all.row[what] = Math.max(0, (all.row[what] ?? 0) - 1);
    await this.storage.put({ [key]: row, [all.key]: all.row });
  }

  async settleBytes(node: number, client: string, bytes: number, accepted: boolean): Promise<void> {
    if (accepted || bytes === 0) return;
    const { key, row } = await this.row(node, client);
    row.bytes = Math.max(0, row.bytes - bytes);
    await this.storage.put({ [key]: row });
  }
}

const PRE_FUNDING_STATES: ReadonlySet<string> = new Set(['Offered', 'AcceptedByAdjudicator', 'Agreed']);

export function dailyCapQuota(
  caps: DailyCaps,
  node: number,
  escrowState: (commitmentId: Hex32) => Promise<string | null>,
  stored: (id: Sha256) => Promise<boolean>,
): (about: QuotaSubject) => Promise<QuotaTake> {
  const refuse = (detail: string, retryAfterSec: number): QuotaTake => ({ refuse: { type: 'rate_limited', detail, retryAfterSec } });
  return async (about) => {
    const { client } = about;
    if (about.kind === 'ciphertext') {
      const { id, bytes } = about;
      const t = await caps.takeBytes(node, client, bytes, () => stored(id));
      if (!t.ok) return refuse(`this operator stores at most ${caps.limits.ciphertextBytes} bytes of new ciphertext a day (UTC) per client (an IPv4 address or an IPv6 /64), and this upload of ${bytes} bytes would pass it. Retry after 00:00 UTC, upload to another operator, or keep the ciphertext in a store of your own: the delivery names its URI`, t.retryAfterSec);
      return t.counted ? { settle: (ok) => caps.settleBytes(node, client, bytes, ok) } : undefined;
    }
    if (about.kind === 'request') {
      const t = await caps.takeRequest(node, client);
      if (!t.ok && t.reason === 'global') return refuse(`this operator keeps at most ${caps.requestCaps.all} new inbox requests a day (UTC) across all clients, and today's are used. Retry after 00:00 UTC, or post the same signed request to another operator`, t.retryAfterSec);
      if (!t.ok) return refuse(`this operator keeps at most ${caps.requestCaps.perClient} new inbox requests a day (UTC) per client (an IPv4 address or an IPv6 /64), and this client has reached it. Retry after 00:00 UTC, or post the same signed request to another operator`, t.retryAfterSec);
      return { settle: (ok) => caps.settleRequest(node, client, ok) };
    }
    if (about.kind === 'verdict') {
      const { what } = about;
      const t = await caps.takeVerdict(client, what);
      if (t.ok) return { settle: (ok) => caps.settleVerdict(client, what, ok) };
      const who = 'per client (an IPv4 address or an IPv6 /64) across both operators, and this client has reached it';
      const limit =
        t.reason === 'work' ? `judges at most ${caps.verdictWorkCap} pieces of work for signed verdicts a day (UTC) ${who}`
        : t.reason === 'global' ? `takes at most ${caps.verdictCaps.all} new signed-verdict messages a day (UTC) across all clients, and today's are used`
        : `takes at most ${caps.verdictCaps.perClient} new signed-verdict messages a day (UTC) ${who}. New terms and new work each count as one`;
      return refuse(`this operator ${limit}. No attempt was used: retry after 00:00 UTC`, t.retryAfterSec);
    }
    const { op } = about;
    const tagged = about.tag !== undefined;
    const made = tagged && (op.kind === 'offer' || op.kind === 'hold') && (await escrowState(op.commitment.id).catch(() => 'unknown')) === null;
    if (made) {
      const t = await caps.takeTaggedDeal();
      if (!t.ok) return refuse(`this operator takes at most ${caps.taggedCaps.deals} new tagged deals a day (UTC) across all clients (tags.limits in discovery), and today's are used. Nothing was posted: retry after 00:00 UTC. Untagged deals are not counted here`, t.retryAfterSec);
    }
    const unmade = made ? (ok: boolean) => caps.settleTaggedDeal(ok) : undefined;
    const deal = op.kind === 'hold' ? op.commitment.id : op.kind === 'fund' || (op.kind === 'agree' && op.fund) ? op.message.commitmentId : null;
    if (deal === null) return unmade ? { settle: unmade } : undefined;
    const state = await escrowState(deal).catch(() => null);
    if (state && !PRE_FUNDING_STATES.has(state)) return unmade ? { settle: unmade } : undefined;
    const fingerprint = canonicalKeccak({ idempotencyKey: about.idempotencyKey, path: about.path, body: about.body ?? null });
    const pool: Pool = tagged ? 'tagged' : 'all';
    const t = await caps.takeFunding(node, client, fingerprint, pool);
    if (!t.ok) await unmade?.(false);
    if (!t.ok && t.reason === 'global' && tagged) {
      const d = caps.taggedCaps.fundedDeals;
      return refuse(`the relayer funds at most ${d} tagged deal${d === 1 ? '' : 's'} a day (UTC) across all clients (tags.limits in discovery), and today's are used. Nothing about the deal changed: retry after 00:00 UTC, or submit it to the settlement layer (on a chain, the rules contract) yourself and pay your own gas. Untagged deals are not counted here`, t.retryAfterSec);
    }
    if (!t.ok && t.reason === 'global') {
      const d = caps.limits.fundedDealsAll;
      return refuse(`the relayer funds at most ${d} deal${d === 1 ? '' : 's'} a day (UTC) across all clients, and today's are used. Nothing about the deal changed: retry after 00:00 UTC, or submit it to the settlement layer (on a chain, the rules contract) yourself and pay your own gas`, t.retryAfterSec);
    }
    if (!t.ok) {
      const d = caps.limits.fundedDeals;
      return refuse(`this operator relays at most ${d} funded deal${d === 1 ? '' : 's'} a day (UTC) per client (an IPv4 address or an IPv6 /64), and this client has reached it. Nothing about the deal changed: retry after 00:00 UTC, send the same signed request to another operator, or submit it to the settlement layer (on a chain, the rules contract) yourself`, t.retryAfterSec);
    }
    if (!t.counted) return unmade ? { settle: unmade } : undefined;
    return { settle: async (ok) => void (await Promise.all([caps.settleFunding(node, client, fingerprint, ok, pool), unmade?.(ok)])) };
  };
}

export interface Pair {
  seller: string;
  buyer: string;
}

export class JudgedDealsPerPair {
  private queue: Promise<unknown> = Promise.resolve();
  private day = '';

  constructor(
    private readonly storage: WorldStorage,
    private readonly now: () => number,
    private readonly secret: string,
    readonly perDay: number,
  ) {}

  private keyOf(day: string, pair: Pair): string {
    return `ja:${day}:${canonicalKeccak({ judgedSeller: pair.seller.toLowerCase(), judgedBuyer: pair.buyer.toLowerCase(), secret: this.secret }).slice(2, 34)}`;
  }

  private serial<T>(f: () => Promise<T>): Promise<T> {
    const step = this.queue.then(f);
    this.queue = step.catch(() => undefined);
    return step;
  }

  private async ids(pair: Pair): Promise<{ key: string; ids: string[] }> {
    const today = dayOf(this.now());
    if (today !== this.day) {
      this.day = today;
      const old = [...(await this.storage.list({ prefix: 'ja:', end: `ja:${today}` })).keys()];
      for (let i = 0; i < old.length; i += 128) await this.storage.delete(old.slice(i, i + 128));
    }
    const key = this.keyOf(today, pair);
    return { key, ids: (await this.storage.get<string[]>(key)) ?? [] };
  }

  check(pair: Pair, id: string): Promise<boolean> {
    return this.serial(async () => {
      const { ids } = await this.ids(pair);
      return ids.includes(id) || ids.length < this.perDay;
    });
  }

  take(pair: Pair, id: string): Promise<boolean> {
    return this.serial(async () => {
      const { key, ids } = await this.ids(pair);
      if (ids.includes(id)) return true;
      if (ids.length >= this.perDay) return false;
      await this.storage.put({ [key]: [...ids, id] });
      return true;
    });
  }

  giveBack(pair: Pair, id: string): Promise<void> {
    return this.serial(async () => {
      const { key, ids } = await this.ids(pair);
      if (ids.includes(id)) await this.storage.put({ [key]: ids.filter((x) => x !== id) });
    });
  }
}
