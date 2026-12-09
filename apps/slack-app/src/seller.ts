import type { Alerts } from './alerts.ts';
import { buyRequestLine } from './sellerwatch.ts';
import type { SlackApi } from './slack.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface QuoteRequest {
  id: string;
  buyer: { agent: string; name?: string; about?: string };
  task: string;
  scope: Record<string, string | number | boolean>;
  budgetBaseUnits?: string;
  deliverBy?: string;
  expiresAt?: string;
  catalogueBaseUnits?: string;
}

export type OwnerAnswer = { offerBaseUnits: string } | { decline: true };
export type OfferSink = ((requestId: string, answer: { offerBaseUnits: string }, by: string) => Promise<{ ok: true; note?: string } | { ok: false; why: string }>) & { decline?: (requestId: string, by: string) => Promise<void> };

export const stubSink: OfferSink = async () => ({ ok: false, why: 'offers from Slack wait for the seller tool (rows N268, N236); nothing was offered' });

export interface SellerConfig {
  teamId: string;
  channel: string;
  owners: string[];
  botUserId: string;
  decimals: number;
  symbol: string;
  name?: string;
}

const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/`{3,}/g, "'''").replace(/[\r\n\u0085\u2028\u2029]+/g, ' ').replace(/[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]|[\u{E0000}-\u{E007F}]/gu, '');
const COLOR = { waiting: '#9a9a9a', offered: '#2f6fd6', declined: '#9a9a9a', failed: '#c0392b' } as const;

export function toBaseUnits(text: string, decimals: number): string | null {
  const m = /^(\d{1,30})(?:\.(\d+))?$/.exec(text);
  if (!m || (m[2] ?? '').length > decimals) return null;
  const v = BigInt(m[1]!) * 10n ** BigInt(decimals) + BigInt((m[2] ?? '').padEnd(decimals, '0') || '0');
  return v > 0n ? v.toString() : null;
}

export function fromBaseUnits(base: string, decimals: number): string {
  const n = BigInt(base);
  const d = 10n ** BigInt(decimals);
  const frac = String(n % d).padStart(decimals, '0').replace(/0+$/, '');
  return `${n / d}${frac ? `.${frac.length < 2 ? frac.padEnd(2, '0') : frac}` : '.00'}`;
}

export function readAnswer(text: string, c: Pick<SellerConfig, 'decimals' | 'symbol'>): OwnerAnswer | null {
  const t = text.trim();
  if (/^(?:no|decline|pass)\.?$/i.test(t)) return { decline: true };
  const m = new RegExp(String.raw`^offer\s+at\s+(\S+?)(?:\s+${c.symbol.replace(/[^A-Za-z0-9]/g, '')})?\.?$`, 'i').exec(t);
  if (!m) return null;
  const base = toBaseUnits(m[1]!, c.decimals);
  return base ? { offerBaseUnits: base } : null;
}

export class CrowSellerApp {
  private readonly api: Pick<SlackApi, 'post' | 'update' | 'ephemeral'>;
  private readonly sink: OfferSink;
  private readonly c: SellerConfig;
  private readonly open = new Map<string, { req: QuoteRequest; ts: string; done: boolean }>();

  private readonly deals = new Map<string, { req: QuoteRequest; ts: string; seen: Set<string> }>();
  private readonly alerts?: Alerts;
  private readonly operator: string;
  private readonly fetcher: typeof fetch;

  constructor(api: Pick<SlackApi, 'post' | 'update' | 'ephemeral'>, sink: OfferSink, c: SellerConfig, o: { alerts?: Alerts; operator?: string; fetch?: typeof fetch } = {}) {
    this.api = api;
    this.sink = sink;
    this.c = c;
    if (o.alerts) this.alerts = o.alerts;
    this.operator = (o.operator ?? 'https://api.crow.direct').replace(/\/+$/, '');
    this.fetcher = o.fetch ?? fetch;
  }

  get following(): string[] {
    return [...this.deals.keys()];
  }

  async tickDeals(): Promise<void> {
    for (const [id, d] of this.deals) {
      let state = '';
      try {
        const res = await this.fetcher(`${this.operator}/v1/commitments/${id}`, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
        state = String(((await res.json().catch(() => null)) as J)?.escrowState ?? '');
      } catch {
        continue;
      }
      const said = DEAL_STATES[state];
      if (!said || d.seen.has(state)) continue;
      d.seen.add(state);
      await this.alerts?.post(`${said}: ${esc(d.req.task)} for agent ${esc(d.req.buyer.agent)}.`, { channel: this.c.channel, ts: d.ts });
      if (FINAL.includes(state)) this.deals.delete(id);
    }
  }

  private status(req: QuoteRequest, line: string, color: string): { text: string; attachments: J[] } {
    const who = req.buyer.name ? `${esc(req.buyer.name)} (agent ${esc(req.buyer.agent)})` : `agent ${esc(req.buyer.agent)}`;
    const scope = Object.entries(req.scope).map(([k, v]) => `${esc(k)}: ${esc(v)}`).join(', ');
    const head = `Quote request from ${who} for ${esc(req.task)}${scope ? ` (${scope})` : ''}.`;
    return { text: head, attachments: [{ color, text: line, mrkdwn_in: [] }] };
  }

  async ask(req: QuoteRequest): Promise<string> {
    const owners = this.c.owners.map((o) => `<@${o}>`).join(' ');
    const rows = [req.buyer.about ? `About: ${esc(req.buyer.about).slice(0, 200)}` : '', req.budgetBaseUnits ? `Proposed price: ${fromBaseUnits(req.budgetBaseUnits, this.c.decimals)} ${this.c.symbol}${req.catalogueBaseUnits ? ` (catalogue ${fromBaseUnits(req.catalogueBaseUnits, this.c.decimals)} ${this.c.symbol})` : ''}` : '', req.deliverBy ? `Deliver by: ${esc(req.deliverBy)}` : '', req.expiresAt ? `Answer by: ${esc(req.expiresAt)}` : ''].filter(Boolean).join('\n');
    const s = this.status(req, `Status: waiting for an owner. Reply in this thread with "@Crow offer at <price>" or "@Crow no".`, COLOR.waiting);
    const ts = await this.api.post({ channel: this.c.channel, text: `${owners} ${s.text}${rows ? `\n${rows}` : ''}`, attachments: s.attachments });
    if (this.open.size >= 500) this.open.delete(this.open.keys().next().value!);
    this.open.set(ts, { req, ts, done: false });
    await this.alerts?.post(`${owners} ${buyRequestLine(req, this.c.name ?? "Crow's seller", { symbol: this.c.symbol, decimals: this.c.decimals })}`, { channel: this.c.channel, ts });
    return ts;
  }

  async more(n: number): Promise<void> {
    const line = `${n} more buy request${n === 1 ? '' : 's'} arrived at once. They are not posted one by one; answer them at the seller tool.`;
    await this.api.post({ channel: this.c.channel, text: line });
    await this.alerts?.post(line);
  }

  async handle(env: J): Promise<boolean> {
    if (env?.type !== 'events_api' || env.payload?.event?.type !== 'app_mention') return false;
    const e = env.payload.event;
    if (env.payload.team_id !== this.c.teamId || e.channel !== this.c.channel || !e.thread_ts) return false;
    const item = this.open.get(String(e.thread_ts));
    if (!item) return false;
    if (e.bot_id || (e.user_team && e.user_team !== this.c.teamId)) return true;
    if (!this.c.owners.includes(e.user)) {
      await this.api.ephemeral({ channel: e.channel, user: e.user, thread_ts: e.thread_ts, text: 'Only the listed owners can answer a quote request.' });
      return true;
    }
    const text = String(e.text ?? '').replace(new RegExp(`<@${this.c.botUserId}(?:\\|[^>]*)?>`, 'g'), '');
    const answer = readAnswer(text, this.c);
    if (!answer) {
      await this.api.ephemeral({ channel: e.channel, user: e.user, thread_ts: e.thread_ts, text: `Reply "@Crow offer at 2.50" (in ${this.c.symbol}, at most ${this.c.decimals} decimals) or "@Crow no".` });
      return true;
    }
    if (item.done) {
      await this.api.ephemeral({ channel: e.channel, user: e.user, thread_ts: e.thread_ts, text: 'This request was already answered.' });
      return true;
    }
    item.done = true;
    if ('decline' in answer) {
      await this.sink.decline?.(item.req.id, `slack:${this.c.teamId}:${e.user}`).catch(() => {});
      await this.api.update({ channel: e.channel, ts: item.ts, ...this.status(item.req, `Status: Declined by <@${e.user}>. Nothing is sent; the request lapses on its own.`, COLOR.declined) });
      return true;
    }
    const r = await this.sink(item.req.id, answer, `slack:${this.c.teamId}:${e.user}`);
    if (!r.ok) item.done = false;
    const s = r.ok ? this.status(item.req, `Status: Offered ${fromBaseUnits(answer.offerBaseUnits, this.c.decimals)} ${this.c.symbol} by <@${e.user}>.`, COLOR.offered) : this.status(item.req, `Status: not sent. ${esc(r.why)}`, COLOR.failed);
    await this.api.update({ channel: e.channel, ts: item.ts, ...s });
    if (r.ok) {
      await this.alerts?.post(`Offer sent: ${fromBaseUnits(answer.offerBaseUnits, this.c.decimals)} ${this.c.symbol} for ${esc(item.req.task)} by <@${e.user}>.`, { channel: e.channel, ts: item.ts });
      if (typeof r.note === 'string' && /^0x[0-9a-f]{64}$/.test(r.note) && this.deals.size < 200) this.deals.set(r.note, { req: item.req, ts: item.ts, seen: new Set() });
    } else await this.alerts?.post(`Offer not sent for ${esc(item.req.task)}: ${esc(r.why)}.`, { channel: e.channel, ts: item.ts });
    return true;
  }
}

const DEAL_STATES: Record<string, string> = { Held: 'Funded by the buyer', Delivered: 'Delivered', Released: 'Released: the seller is paid', Refunded: 'Refunded to the buyer', Settled: 'Settled' };
const FINAL = ['Released', 'Refunded', 'Settled'];

type Run = (args: string[]) => Promise<{ code: number; lines: J[]; stderr: string }>;
const AMOUNT = /^[1-9][0-9]{0,30}$/;

export function commandSink(run: Run): OfferSink {
  return async (requestId, answer, by) => {
    if (!/^0x[0-9a-f]{64}$/.test(requestId) || !AMOUNT.test(answer.offerBaseUnits)) return { ok: false, why: 'the request or the price is malformed' };
    const r = await run(['offer', requestId, answer.offerBaseUnits, '--by', by]);
    const c = r.lines.find((l) => typeof l?.commitmentId === 'string');
    if (r.code === 0 && c && /^0x[0-9a-f]{64}$/.test(c.commitmentId)) return { ok: true, note: c.commitmentId };
    return { ok: false, why: String(r.stderr.trim().split('\n').at(-1) ?? 'the seller tool refused').replace(/[^\x20-\x7e]/g, '?').slice(0, 200) };
  };
}

export function requestFrom(x: J): QuoteRequest | null {
  if (!x || !/^0x[0-9a-f]{64}$/.test(String(x.id)) || !/^0x[0-9a-fA-F]{40}$/.test(String(x.buyer))) return null;
  const text = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : undefined);
  const amount = (v: unknown) => (typeof v === 'string' && AMOUNT.test(v) ? v : undefined);
  const r: QuoteRequest = { id: String(x.id), buyer: { agent: String(x.buyer).toLowerCase(), ...(text(x.want, 200) ? { about: text(x.want, 200)! } : {}) }, task: text(x.task, 60) ?? 'unnamed task', scope: {} };
  const price = amount(x.priceBaseUnits), cat = amount(x.catalogueBaseUnits);
  if (price) r.budgetBaseUnits = price;
  if (cat) r.catalogueBaseUnits = cat;
  if (text(x.expiresAt, 40)) r.expiresAt = text(x.expiresAt, 40)!;
  return r;
}

export const ASKS_PER_POLL = 3;
export const MAX_ASKED = 2000;

export async function pollPending(app: CrowSellerApp, tool: SellerTool | Run, asked: Set<string>): Promise<number> {
  const lines = typeof tool === 'function' ? (await tool(['pending'])).lines : await tool.pending();
  const pending = new Set<string>();
  const fresh: QuoteRequest[] = [];
  for (const line of lines) {
    const req = requestFrom(line);
    if (!req || pending.has(req.id) || pending.size >= MAX_ASKED) continue;
    pending.add(req.id);
    if (!asked.has(req.id)) fresh.push(req);
  }
  for (const id of asked) if (!pending.has(id)) asked.delete(id);
  for (const req of fresh) asked.add(req.id);
  for (const req of fresh.slice(0, ASKS_PER_POLL)) await app.ask(req);
  if (fresh.length > ASKS_PER_POLL) await app.more(fresh.length - ASKS_PER_POLL);
  return Math.min(fresh.length, ASKS_PER_POLL);
}

export interface SellerTool {
  pending(): Promise<J[]>;
  sink: OfferSink;
}

export function commandTool(run: Run): SellerTool {
  return { pending: async () => (await run(['pending'])).lines, sink: commandSink(run) };
}

export function httpTool(base: string, credential: string, f: typeof fetch = fetch): SellerTool {
  const u = new URL(base);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))) throw new Error('the seller tool must be https, or http on this machine');
  const root = base.replace(/\/+$/, '');
  const call = async (method: string, path: string, body?: J) => {
    const res = await f(`${root}${path}`, { method, redirect: 'error', headers: { authorization: `Bearer ${credential}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30_000) });
    return { status: res.status, body: (await res.json().catch(() => null)) as J };
  };
  const sink = (async (requestId: string, answer: { offerBaseUnits: string }, by: string) => {
    if (!/^0x[0-9a-f]{64}$/.test(requestId) || !AMOUNT.test(answer.offerBaseUnits)) return { ok: false as const, why: 'the request or the price is malformed' };
    const r = await call('POST', `/requests/${requestId}/approve`, { price: answer.offerBaseUnits, by });
    if (r.status >= 200 && r.status < 300 && /^0x[0-9a-f]{64}$/.test(String(r.body?.commitmentId))) return { ok: true as const, note: String(r.body.commitmentId) };
    return { ok: false as const, why: `the seller tool answered ${r.status}${typeof r.body?.detail === 'string' ? `: ${r.body.detail.replace(/[^\x20-\x7e]/g, '?').slice(0, 160)}` : ''}` };
  }) as OfferSink;
  sink.decline = async (requestId, by) => { if (/^0x[0-9a-f]{64}$/.test(requestId)) await call('POST', `/requests/${requestId}/decline`, { by }); };
  return {
    sink,
    async pending() {
      const r = await call('GET', '/requests');
      const items: J[] = Array.isArray(r.body?.items) ? r.body.items : [];
      return items.filter((x) => x?.status === 'pending').map((x) => ({ id: String(x.requestId ?? '').toLowerCase(), buyer: x.buyer, task: 'robot run', priceBaseUnits: x.proposed?.amount, catalogueBaseUnits: x.catalogue?.amount, want: x.want, expiresAt: x.expiresAt }));
    },
  };
}
