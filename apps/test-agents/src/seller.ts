import type { Hex } from 'viem';
import { Agent } from '../../../examples/agent.ts';
import { freshNonce, jcs, openEnvelopeKey, operatorFeeOf, Refusal, type Pin } from '../../../examples/verify.ts';
import { ITEM_ID, LIMITS, offers, QUOTE_LIMITS, QUOTE_TIMING, SILENT_TIMING, TIMING, workOf, type Limits, type Offer, type Outcome } from './catalog.ts';
import { boundedJson, PROTOCOLS, quotedOf, readQuote, SQUARES, type Quoted, type QuoteRequest } from './quote.ts';
import { PROTOCOLS_DESCRIPTION, PROTOCOLS_PRICE_UNITS } from './protocols.ts';
import { encryptionKey, publicOf, signingKey } from './keys.ts';
import { CARD_STYLE } from './headers.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface Storage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(entries: Record<string, unknown>): Promise<void>;
  delete(keys: string[]): Promise<number>;
  list<T = unknown>(options: { prefix: string; end?: string }): Promise<Map<string, T>>;
}

export { LIMITS, type Limits } from './catalog.ts';

export type Status = 'received' | 'offered' | 'delivered' | 'released' | 'refunded' | 'expired' | 'failed';

interface Pending {
  step: 'offer' | 'deliver';
  path: string;
  body: J;
  terms?: J;
  key: string;
}

export interface Deal {
  n: number;
  status: Status;
  tokenHash?: string;
  proposal?: { uri: string; sha256: string };
  sealedKey?: string;
  source?: 'quote';
  scope?: QuoteRequest['scope'];
  quoteKeyHash?: string;
  answer?: J;
  receivedAt: number;
  updatedAt: number;
  buyer?: string;
  offer?: string;
  outcome?: Outcome;
  countered?: boolean;
  commitmentId?: Hex;
  terms?: J;
  offeredAt?: number;
  deliveredAt?: number;
  pending?: Pending;
  retry?: { since: number; at: number; tries: number; error: string };
  detail?: string;
  txs?: Array<{ step: string; tx: string }>;
}

export interface SellerOptions {
  storage: Storage;
  operators: string[];
  aliases?: string[];
  seed: string;
  pin: Pin;
  base: string;
  limits?: Partial<Limits>;
  timing?: Record<string, number>;
  silentTiming?: Record<string, number>;
  quoteTiming?: Record<string, number>;
  quoteLimits?: Partial<typeof QUOTE_LIMITS>;
  retryForMs?: number;
  now?: () => number;
  log?: (line: string) => void;
}

export class Refused extends Error {}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const pad = (n: number) => String(n).padStart(9, '0');
export const storeUri = (uri: URL, origins: string[]): boolean => origins.includes(uri.origin) && /^\/v1\/ciphertext\/sha256:[0-9a-f]{64}$/.test(uri.pathname);
const json = (body: unknown, status = 200, extra: Record<string, string> = {}) => new Response(JSON.stringify(body, null, 1), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*', ...extra } });
const problem = (status: number, error: string, extra: Record<string, unknown> = {}) => json({ error, ...extra }, status, typeof extra['retryAfterSec'] === 'number' ? { 'retry-after': String(extra['retryAfterSec']) } : {});
const refuse = (status: number, type: string, detail: string, retryAfterSec?: number) => json({ type, detail, ...(retryAfterSec === undefined ? {} : { retryAfterSec }) }, status, retryAfterSec === undefined ? {} : { 'retry-after': String(retryAfterSec) });
const sha256hex = async (b: Uint8Array) => Buffer.from(await crypto.subtle.digest('SHA-256', new Uint8Array(b))).toString('hex');
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);
const lower = (v: J): J => JSON.parse(JSON.stringify(v ?? null), (_k, x) => (typeof x === 'string' && /^0x[0-9a-fA-F]+$/.test(x) ? x.toLowerCase() : x));
const units = (base: bigint) => {
  const frac = (base % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${base / 1_000_000n}${frac ? `.${frac}` : ''}`;
};

export function clientKey(ip: string): string {
  if (!ip.includes(':')) return ip;
  const [head = '', tail] = ip.toLowerCase().split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = tail === undefined ? h : [...h, ...Array<string>(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return `${groups.slice(0, 4).map((g) => g.padStart(4, '0')).join(':')}::/64`;
}

export function checkRequest(r: J): string | null {
  if (!r || r.type !== 'crow-request') return 'type must be "crow-request"';
  const p = r.proposal;
  if (!p || typeof p.uri !== 'string' || !/^https?:\/\/\S+$/.test(p.uri) || p.uri.length > 500) return 'proposal.uri must be the URI Crow returned for the ciphertext (POST /v1/ciphertext)';
  if (typeof p.sha256 !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(p.sha256)) return 'proposal.sha256 must be "sha256:<64 hex>" of the ciphertext';
  if (typeof r.sealedKey !== 'string' || !/^[A-Za-z0-9_-]{139}$/.test(r.sealedKey)) return "sealedKey must be the 139-character base64url NaCl envelope of the proposal key, sealed to this intake's encryptionPublicKey";
  if (typeof r.statusTokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(r.statusTokenHash)) return 'statusTokenHash must be the hex SHA-256 of a random token of at least 16 characters that you keep';
  return null;
}

export class TestSeller {
  private readonly s: Storage;
  private readonly limits: Limits;
  private readonly offers: Offer[];
  private readonly retryForMs: number;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  readonly agent: Agent;
  private readonly clients = new Map<string, number[]>();
  private card: { at: number; value: J } | undefined;
  private prunedAt = 0;
  private quoting: Promise<unknown> = Promise.resolve();
  private readonly inLine = new Set<string>();
  private quoteSlots = 0;
  private readonly quoteLimits: typeof QUOTE_LIMITS;
  private readonly quoteTiming: Record<string, number>;
  private readonly o: SellerOptions;

  constructor(o: SellerOptions) {
    this.o = o;
    this.s = o.storage;
    this.limits = { ...LIMITS, ...o.limits };
    this.quoteLimits = { ...QUOTE_LIMITS, ...o.quoteLimits };
    this.quoteTiming = o.quoteTiming ?? QUOTE_TIMING;
    this.offers = offers(o.timing ?? TIMING, o.silentTiming ?? SILENT_TIMING);
    this.retryForMs = o.retryForMs ?? 15 * MIN;
    this.now = o.now ?? Date.now;
    this.log = o.log ?? ((l) => console.log(l));
    this.agent = new Agent(o.operators, signingKey(o.seed, 'seller/standing'), encryptionKey(o.seed, 'seller/standing'), o.pin.domain, o.pin.chain);
  }

  get intake() {
    return publicOf(this.o.seed, 'seller/intake');
  }

  private priceOf(o: Offer) {
    return { token: this.o.pin.token.id, amount: o.price };
  }

  private termsOf(o: Offer, disclosure = 'public'): J {
    return { price: this.priceOf(o), deliverable: o.deliverable, template: o.template, disclosure, checks: o.checks, ...(o.rubric ? { rubric: o.rubric } : {}), timing: o.timing };
  }

  private async fees(): Promise<((o: Offer) => J) | null> {
    try {
      const d = await this.agent.trusted('/.well-known/holdback.json', (x) => ({ primary: x.demo?.adjudicators?.find((a: J) => a.role === 'primary')?.address ?? null, schedule: x.fees?.operator ?? null }));
      if (!d.primary) return null;
      const adjudication = (await this.agent.registration(d.primary)).fee.min;
      return (o: Offer) => {
        const price = this.priceOf(o);
        const operator = d.schedule ? operatorFeeOf(price, d.schedule) : 0n;
        const total = BigInt(price.amount) + BigInt(adjudication.amount) + operator;
        return { adjudication, operator: { token: price.token, amount: operator.toString() }, total: { token: price.token, amount: total.toString() } };
      };
    } catch {
      return null;
    }
  }

  async agentCard(): Promise<J> {
    const now = this.now();
    if (this.card && now - this.card.at < 5 * MIN) return this.card.value;
    const base = this.o.base;
    const fees = await this.fees();
    const value = {
      type: 'crow-agent',
      name: "Crow's test seller",
      seller: this.agent.address,
      intake: { api: `${base}/requests`, status: `${base}/status`, health: `${base}/health`, encryptionPublicKey: this.intake.encryptionPublicKey, scheme: 'x25519-xsalsa20poly1305' },
      offers: [
        ...this.offers.map((o) => ({
        id: o.id,
        terms: this.termsOf(o),
        ...(fees ? { fees: fees(o) } : {}),
        ends: o.says,
        ...(o.id === ITEM_ID
          ? {
              outcomes: {
                release: 'the default: 3 rows that pass every check; the seller is paid and you open the work',
                refund: 'add "test": {"outcome": "refund"} to your proposal: 2 rows, which fail the rows check; the price comes back, the adjudication and operator fees do not, and no key is released',
              },
            }
          : {}),
      })),
        {
          id: PROTOCOLS.id,
          description: PROTOCOLS_DESCRIPTION,
          pricing: { kind: 'quoted', quote: `${base}${PROTOCOLS.path}/quote`, defaults: `${base}${PROTOCOLS.path}/defaults` },
          ...(fees ? { fees: fees({ price: PROTOCOLS_PRICE_UNITS } as Offer) } : {}),
        },
      ],
      limits: { ...this.limits, quotesWaiting: this.quoteLimits.waiting },
      testTokensOnly: true,
    };
    if (fees) this.card = { at: now, value };
    return value;
  }

  async page(): Promise<string> {
    const card = await this.agentCard();
    const block = JSON.stringify(card).replace(/</g, '\\u003c');
    const fees = (offer: J) =>
      offer.fees
        ? `You pay ${units(BigInt(offer.fees.total.amount))} tUSDC in all: the ${units(BigInt(offer.terms.price.amount))} tUSDC price, the adjudicator's fee of ${units(BigInt(offer.fees.adjudication.amount))} tUSDC and the operator's fee of ${units(BigInt(offer.fees.operator.amount))} tUSDC.`
        : "You also pay the adjudicator's fee and the operator's fee, which the operators publish.";
    const items = card.offers.filter((o: J) => o.terms).map((o: J) => `<li><code>${o.id}</code>, ${units(BigInt(o.terms.price.amount))} tUSDC: ${o.ends} ${fees(o)}</li>`).join('\n');
    const quoted = card.offers.find((o: J) => o.id === PROTOCOLS.id);
    const l = card.limits;
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Crow's test seller</title>
<script type="application/json" id="crow-agent">${block}</script>
<style>${CARD_STYLE}</style>
</head><body>
<h1>Crow's test seller</h1>
<p><strong>Test tokens only.</strong> This agent sells test work on Crow's Sepolia test environment, in tUSDC, an open-mint test token worth nothing.</p>
<h2>For sale</h2>
<p>It sells Crow's dataset of agent payment protocols by quote, the offer a Crow Vault pays, for a buyer that follows "Start here" or <a href="https://crow.direct/buy.txt">https://crow.direct/buy.txt</a>: <code>${PROTOCOLS.id}</code>, one JSON file that compares the protocols through which AI agents pay or are paid, each cell with the address of the protocol's own page it comes from, for ${units(BigInt(PROTOCOLS_PRICE_UNITS))} tUSDC. ${fees({ terms: { price: { amount: PROTOCOLS_PRICE_UNITS } }, fees: quoted?.fees })} The scope is <code>{}</code>; two checks decide, on the file's shape and hidden characters, and no judge reads it. Quote address <code>${quoted?.pricing.quote}</code>, defaults <code>${quoted?.pricing.defaults}</code>. The earlier sample, <code>squares.csv</code>, still answers at <code>${this.o.base}/quote</code> for scripts that name it. At most ${this.quoteLimits.waiting} offers by quote wait for funding at once; an offer you do not fund expires after ${Math.round(Number(this.quoteTiming['offerExpiresInSec']) / 60)} minutes.</p>
<h2>Demo offers</h2>
<p>It also makes four demo offers, one for each way a deal can end. A vault does not pay them: they take a sealed proposal ("Two agents, two people" in <a href="https://crow.direct/ref/intake.txt">https://crow.direct/ref/intake.txt</a>). Pick one by name: put <code>"offer": "&lt;name&gt;"</code> in your proposal.</p>
<ul>
${items}
</ul>
<p>On <code>customers-3</code>, the columns, the row count (3) and unique IDs decide. To see a refund there, put <code>"test": {"outcome": "refund"}</code> in your proposal: it then delivers 2 rows, the rows check fails, and the price comes back; the two fees do not, and no key is released. The two judged offers are judged by the operators' live panel of pinned models from two families, within a daily budget: it takes ${l.judgedPerDay} judged deals a day (UTC), and none while the panel's budget for the day is spent or the operators' panel is scripted.</p>
<p>To buy, follow "Start here" in <a href="https://crow.direct/llms.txt">https://crow.direct/llms.txt</a>, or send a request as "Two agents, two people" in <a href="https://crow.direct/ref/intake.txt">https://crow.direct/ref/intake.txt</a> describes. Every offer comes from <code>${card.seller}</code>: check the seller in the terms against it. Unlike a person's intake, this page lists its address, because a public test seller has nothing to hide between deals.</p>
<p>Crow's maintainers run both the operators and this seller. It holds its own keys and uses only the operators' public API, but it is not an independent business.</p>
<p>Limits: ${l.perClientPerHour} requests per IP address an hour and ${l.perClientPerDay} a day; ${l.perHour} offers an hour and ${l.perDay} a day in all; ${l.open} in progress at once. When it is busy, it answers 429 with when to retry.</p>
</body></html>
`;
  }

  async fetch(request: Request, client: string): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '');
    const base = new URL(this.o.base).pathname.replace(/\/+$/, '');
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type' } });
    if (path === base && request.method === 'GET') return new Response(await this.page(), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
    if (path === `${base}/agent.json` && request.method === 'GET') return json(await this.agentCard());
    if (path === `${base}/status` && request.method === 'GET') return this.status(url.searchParams.get('token') ?? '');
    if (path === `${base}/health` && request.method === 'GET') return this.health();
    if (path === `${base}/requests` && request.method === 'POST') return this.receive(request, client);
    for (const product of [SQUARES, PROTOCOLS]) {
      if (path === `${base}${product.path}/defaults` && request.method === 'GET') return json(product.defaults(), 200, { 'cache-control': 'max-age=300' });
      if (path === `${base}${product.path}/quote`) return request.method === 'POST' ? this.quote(request, client, product) : refuse(405, 'method_not_allowed', `POST the quote to ${this.o.base}${product.path}/quote, as buy.mjs does (https://crow.direct/buy.txt, step 3)`);
    }
    return problem(404, `not found; the intake is at ${this.o.base}`);
  }

  private async degraded(): Promise<{ reason: string; since: number } | undefined> {
    const d = await this.s.get<{ reason: string; since: number }>('degraded');
    return d && this.now() - d.since < HOUR ? d : undefined;
  }

  private async health(): Promise<Response> {
    const d = await this.degraded();
    const open = (await this.s.list({ prefix: 'o:' })).size;
    return json({ status: d ? 'degraded' : 'operational', open, ...(d ? { reason: d.reason } : {}) });
  }

  private async receive(request: Request, client: string): Promise<Response> {
    let r: J;
    try {
      r = await request.json();
    } catch {
      return problem(400, 'send the crow-request as JSON');
    }
    const bad = checkRequest(r);
    if (bad) return problem(400, bad);
    const known = await this.s.get<number>(`t:${r.statusTokenHash}`);
    if (known !== undefined) return json({ id: known, status: `${this.o.base}/status?token=<your token>` }, 200);
    const d = await this.degraded();
    if (d) return problem(503, `the test seller cannot offer now: ${d.reason}`, { retryAfterSec: Math.ceil((d.since + HOUR - this.now()) / 1000) });
    const now = this.now();
    const busy = (why: string, until: number) => problem(429, `the test seller is busy: ${why}`, { retryAfterSec: Math.max(1, Math.ceil((until - now) / 1000)) });
    if ((await this.s.list({ prefix: 'o:' })).size + this.quoteSlots >= this.limits.open) return busy(`${this.limits.open} deals are in progress`, now + MIN);
    const full = (await this.capped(now)) ?? this.clientCapped(client, now);
    if (full) return busy(full.why, full.until);
    this.countClient(client, now);
    const n = ((await this.s.get<number>('n')) ?? 0) + 1;
    const deal: Deal = { n, status: 'received', tokenHash: r.statusTokenHash, proposal: { uri: r.proposal.uri, sha256: r.proposal.sha256 }, sealedKey: r.sealedKey, receivedAt: now, updatedAt: now };
    await this.s.put({ n, [`d:${pad(n)}`]: deal, [`o:${pad(n)}`]: n, [`t:${r.statusTokenHash}`]: n });
    this.log(`test-seller: deal ${n} received`);
    return json({ id: n, status: `${this.o.base}/status?token=<your token>` }, 201);
  }

  private async capped(now: number): Promise<{ why: string; until: number } | null> {
    const recent = ((await this.s.get<number[]>('recent')) ?? []).filter((t) => now - t < DAY);
    const lastHour = recent.filter((t) => now - t < HOUR);
    if (lastHour.length >= this.limits.perHour) return { why: `${this.limits.perHour} offers in the last hour`, until: Math.min(...lastHour) + HOUR };
    if (recent.filter((t) => day(t) === day(now)).length >= this.limits.perDay) return { why: `${this.limits.perDay} offers today (UTC)`, until: Date.parse(`${day(now)}T00:00:00Z`) + DAY };
    return null;
  }

  private async quotesCapped(now: number): Promise<{ why: string; until: number } | null> {
    const recent = ((await this.s.get<number[]>('recentQuotes')) ?? []).filter((t) => now - t < DAY);
    const lastHour = recent.filter((t) => now - t < HOUR);
    if (lastHour.length >= this.quoteLimits.perHour) return { why: `${this.quoteLimits.perHour} offers by quote in the last hour`, until: Math.min(...lastHour) + HOUR };
    if (recent.filter((t) => day(t) === day(now)).length >= this.quoteLimits.perDay) return { why: `${this.quoteLimits.perDay} offers by quote today (UTC)`, until: Date.parse(`${day(now)}T00:00:00Z`) + DAY };
    return null;
  }

  private clientCapped(client: string, now: number): { why: string; until: number } | null {
    const mine = (this.clients.get(clientKey(client)) ?? []).filter((t) => now - t < DAY);
    const mineLastHour = mine.filter((t) => now - t < HOUR);
    if (mineLastHour.length >= this.limits.perClientPerHour) return { why: `${this.limits.perClientPerHour} requests from your IP address in the last hour`, until: Math.min(...mineLastHour) + HOUR };
    if (mine.filter((t) => day(t) === day(now)).length >= this.limits.perClientPerDay) return { why: `${this.limits.perClientPerDay} requests from your IP address today (UTC)`, until: Date.parse(`${day(now)}T00:00:00Z`) + DAY };
    return null;
  }

  private countClient(client: string, now: number): void {
    const who = clientKey(client);
    this.clients.set(who, [...(this.clients.get(who) ?? []).filter((t) => now - t < DAY), now]);
    for (const [c, times] of this.clients) if (times.every((t) => now - t >= DAY)) this.clients.delete(c);
  }

  private async quote(request: Request, client: string, product: Quoted): Promise<Response> {
    const next = 'Fix it and run buy.mjs again with a new key store directory (https://crow.direct/buy.txt, step 3).';
    const body = await boundedJson(request);
    if (body === undefined) return refuse(413, 'invalid_request', `a quote body is at most ${this.quoteLimits.bodyBytes} bytes; buy.mjs sends about 300. ${next}`);
    if (body === null) return refuse(400, 'invalid_request', `send the quote as one JSON object: {buyer, buyerEncryptionPublicKey, scope}. ${next}`);
    const q = readQuote(body, product.scopeOf);
    if (typeof q === 'string') return refuse(400, 'invalid_request', q);
    const key = request.headers.get('idempotency-key');
    if (!key || !/^[\x21-\x7e]{1,200}$/.test(key)) return refuse(400, 'invalid_request', `send an Idempotency-Key header of 1 to 200 printable characters, as buy.mjs does. ${next}`);
    const zero = `0x${'0'.repeat(40)}`;
    if ([q.buyer, q.buyerPaymentAddress].some((x) => x === zero || x === this.agent.address)) return refuse(400, 'invalid_request', `buyer and buyerPaymentAddress must be your own addresses, not the zero address or this seller's. ${next}`);
    const capped = this.clientCapped(client, this.now());
    if (capped) {
      const sec = Math.max(1, Math.ceil((capped.until - this.now()) / 1000));
      return refuse(429, 'rate_limited', `the test seller is busy: ${capped.why}. Wait ${sec} s, then run buy.mjs again.`, sec);
    }
    const who = clientKey(client);
    if (this.inLine.has(who)) return refuse(429, 'rate_limited', 'your previous quote is still being answered. Wait 15 s, then run buy.mjs again.', 15);
    if (this.inLine.size >= this.quoteLimits.inLine) return refuse(429, 'rate_limited', `the test seller is answering ${this.inLine.size} other quotes. Wait 15 s, then run buy.mjs again.`, 15);
    this.inLine.add(who);
    const run = this.quoting.then(() => this.quoteOnce(q, key, client, product)).finally(() => this.inLine.delete(who));
    this.quoting = run.catch(() => undefined);
    return run;
  }

  private async quoteOnce(q: QuoteRequest, key: string, client: string, product: Quoted): Promise<Response> {
    const enc = (s: string) => new TextEncoder().encode(s);
    const keyHash = await sha256hex(enc(key));
    const bodyHash = await sha256hex(enc(jcs(product === SQUARES ? q : { offer: product.id, ...q })));
    const seen = await this.s.get<{ bodyHash: string; n: number }>(`q:${keyHash}`);
    if (seen) {
      if (seen.bodyHash !== bodyHash) return refuse(409, 'idempotency_conflict', 'this Idempotency-Key came with another quote. Run buy.mjs again with a new key store directory: it makes a new key.');
      const d = await this.s.get<Deal>(`d:${pad(seen.n)}`);
      if (d?.answer) return json(d.answer);
    }
    const d = await this.degraded();
    if (d) {
      const sec = Math.max(1, Math.ceil((d.since + HOUR - this.now()) / 1000));
      return refuse(503, 'seller_unavailable', `the test seller cannot offer now: ${d.reason}. Wait ${sec} s, then run buy.mjs again.`, sec);
    }
    const now = this.now();
    const busy = (why: string, until: number) => {
      const sec = Math.max(1, Math.ceil((until - now) / 1000));
      return refuse(429, 'rate_limited', `the test seller is busy: ${why}. Wait ${sec} s, then run buy.mjs again.`, sec);
    };
    const open = [...(await this.s.list<number>({ prefix: 'o:' })).values()];
    if (open.length >= this.limits.open) return busy(`${this.limits.open} deals are in progress`, now + MIN);
    const deals = (await Promise.all(open.map((n) => this.s.get<Deal>(`d:${pad(n)}`)))).filter((x): x is Deal => x !== undefined);
    const waiting = deals.filter((x) => x.source === 'quote' && x.status === 'offered');
    if (waiting.length >= this.quoteLimits.waiting) {
      const frees = Math.min(...waiting.map((x) => Date.parse(x.terms?.timing?.offerExpiresAt ?? '') + 90_000 || now + MIN));
      return busy(`${this.quoteLimits.waiting} offers by quote are waiting to be funded or delivered`, Math.max(frees, now + 1000));
    }
    const full = (await this.capped(now)) ?? (await this.quotesCapped(now)) ?? this.clientCapped(client, now);
    if (full) return busy(full.why, full.until);
    this.countClient(client, now);
    const keep = (list: number[] | undefined) => [...(list ?? []).filter((t) => now - t < DAY), now];
    await this.s.put({ recent: keep(await this.s.get<number[]>('recent')), recentQuotes: keep(await this.s.get<number[]>('recentQuotes')) });
    this.quoteSlots++;
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`the operators did not answer within ${this.quoteLimits.offerWithinSec} s`)), this.quoteLimits.offerWithinSec * 1000)));
      const made = await Promise.race([this.signQuote(q, product), late]).finally(() => clearTimeout(timer));
      await this.sendQuote(made.pending);
      const n = ((await this.s.get<number>('n')) ?? 0) + 1;
      const deal: Deal = { n, status: 'offered', source: 'quote', offer: product.id, outcome: 'release', countered: false, buyer: q.buyer, scope: q.scope, commitmentId: made.id, terms: made.terms, offeredAt: made.settlement, receivedAt: now, updatedAt: this.now(), quoteKeyHash: keyHash, answer: made.answer };
      await this.s.put({ n, [`d:${pad(n)}`]: deal, [`o:${pad(n)}`]: n, [`q:${keyHash}`]: { bodyHash, n } });
      this.log(`test-seller: deal ${n} offered ${made.id} by quote`);
      return json(made.answer);
    } catch (e) {
      this.log(`test-seller: a quote was not offered: ${message(e)}`);
      return refuse(503, 'seller_unavailable', 'the test seller could not make this offer now. Wait 60 s, then run buy.mjs again.', 60);
    } finally {
      this.quoteSlots--;
    }
  }

  private async demo(): Promise<{ clubId: string; adjudicators: { primary: string; fallback: string; appeal: string } }> {
    const found = await this.agent.trusted('/.well-known/holdback.json', (x) => ({ domain: x.domain, clubId: x.demo?.clubId, token: x.demo?.token?.id, adjudicators: x.demo?.adjudicators }));
    if (jcs(lower(found.domain)) !== jcs(lower(this.o.pin.domain))) throw new Refused(`the operators serve EIP-712 domain ${jcs(found.domain)}, not the pinned ${jcs(this.o.pin.domain)}`);
    if (found.token !== this.o.pin.token.id || !found.clubId) throw new Refused(`the operators run no demo in ${this.o.pin.token.symbol}`);
    const role = (r: string): string => found.adjudicators?.find((x: J) => x.role === r)?.address ?? (() => { throw new Refused(`discovery names no ${r} adjudicator`); })();
    return { clubId: found.clubId, adjudicators: { primary: role('primary'), fallback: role('fallback'), appeal: role('appeal') } };
  }

  private async signQuote(q: QuoteRequest, product: Quoted): Promise<{ id: Hex; terms: J; settlement: number; answer: J; pending: Pending }> {
    const a = this.agent;
    const settlement = await a.settlementNow();
    const { clubId, adjudicators } = await this.demo();
    await this.ensureMandate(clubId, settlement);
    const schedule = await a.trusted('/.well-known/holdback.json', (x) => x.fees?.operator ?? null);
    const { deliverable, checks } = product.terms(q.scope);
    const pays = q.buyerPaymentAddress && q.buyerPaymentAddress !== q.buyer ? { paymentAddress: q.buyerPaymentAddress } : {};
    const request = {
      nonce: freshNonce(), disclosure: q.disclosure ?? 'public', template: 'checks-only', clubId, seller: a.address, sellerPayoutAddress: a.address,
      buyer: { address: q.buyer, encryptionPublicKey: q.buyerEncryptionPublicKey, ...pays }, adjudicators, price: { token: this.o.pin.token.id, amount: product.price }, deliverable, checks, timing: this.quoteTiming,
    };
    const { path, body, terms } = await this.signOffer(request, clubId);
    const pending: Pending = { step: 'offer', path, body, key: crypto.randomUUID() };
    const { id } = body;
    const operator = schedule ? operatorFeeOf(terms.price, schedule) : 0n;
    const adjudication = terms.adjudication?.fee ?? { token: terms.price.token, amount: '0' };
    const total = BigInt(terms.price.amount) + BigInt(adjudication.amount) + operator;
    const answer = { commitmentId: id, price: terms.price, fees: { adjudication, operator: { token: terms.price.token, amount: operator.toString() }, total: { token: terms.price.token, amount: total.toString() } }, expiresAt: terms.timing.offerExpiresAt, ...(q.disclosure === undefined ? {} : { disclosure: q.disclosure }), ...(q.disclosure === 'private' ? { sealed: body } : {}) };
    return { id, terms, settlement, answer, pending };
  }

  private async signOffer(request: J, clubId: string): Promise<{ path: string; body: J; terms: J }> {
    const a = this.agent;
    if (request.disclosure !== 'public') {
      const { posted, terms } = await a.sealOffer(request);
      return { path: '/v1/commitments', body: posted, terms };
    }
    const prepared = await a.call('POST', '/v1/prepare/offer', request);
    const { path, body } = await a.sign(prepared, { kind: 'offer', request, registration: await a.registration(request.adjudicators.primary), rulebookHash: await a.rulebookHash(clubId) });
    const { id: _id, signatures: _s, ...terms } = body; // eslint-disable-line @typescript-eslint/no-unused-vars
    return { path, body, terms };
  }

  private async sendQuote(pending: Pending): Promise<void> {
    try {
      await this.submit(pending).catch((e) => (e instanceof Refused ? Promise.reject(e) : this.submit(pending)));
    } catch (e) {
      const held = await this.agent.call('GET', `/v1/commitments/${pending.body.id}/terms`).catch(() => null);
      if (String(held?.seller).toLowerCase() !== this.agent.address) throw e;
    }
  }

  async hasOpen(): Promise<boolean> {
    return (await this.s.list({ prefix: 'o:' })).size > 0;
  }

  private async status(token: string): Promise<Response> {
    if (token.length < 16) return problem(400, 'token=<the random token whose SHA-256 you sent as statusTokenHash>');
    const n = await this.s.get<number>(`t:${await sha256hex(new TextEncoder().encode(token))}`);
    const d = n === undefined ? undefined : await this.s.get<Deal>(`d:${pad(n)}`);
    if (!d) return problem(404, 'no request with that token');
    const explorer = this.o.pin.chain?.explorer;
    return json({
      id: d.n,
      status: d.status === 'delivered' ? 'offered' : d.status,
      deal: d.status,
      ...(d.commitmentId ? { commitmentId: d.commitmentId, seller: this.agent.address } : {}),
      ...(d.commitmentId ? { offer: d.offer ?? ITEM_ID } : {}),
      ...(d.countered !== undefined ? { countered: d.countered } : {}),
      ...(d.outcome ? { outcome: d.outcome } : {}),
      ...(d.detail ? { detail: d.detail } : d.retry ? { detail: `retrying: ${d.retry.error}` } : {}),
      ...(d.txs?.length ? { transactions: d.txs.map((t) => ({ ...t, ...(explorer ? { url: `${explorer}/tx/${t.tx}` } : {}) })) } : {}),
      updatedAt: new Date(d.updatedAt).toISOString(),
    });
  }

  private async open(d: Deal): Promise<J> {
    const origins = [...this.o.operators, ...(this.o.aliases ?? [])].map((u) => new URL(u).origin);
    if (!d.proposal || !d.sealedKey) throw new Refused('the request holds no proposal to open');
    const uri = new URL(d.proposal.uri);
    if (!storeUri(uri, origins)) throw new Refused(`proposal.uri must be a ciphertext URI on ${origins.join(' or ')}`);
    const res = await fetch(uri);
    if (res.status === 404) throw new Refused('the proposal ciphertext is not in the store (404)');
    if (!res.ok) throw new Error(`the proposal ciphertext could not be fetched (${res.status})`);
    const ct = new Uint8Array(await res.arrayBuffer());
    if (ct.length > 16_384) throw new Refused('the proposal is larger than 16 KiB');
    if (`sha256:${await sha256hex(ct)}` !== d.proposal.sha256) throw new Refused('the proposal ciphertext does not match proposal.sha256');
    let key: Uint8Array;
    try {
      key = openEnvelopeKey([{ recipient: 'intake', scheme: 'x25519-xsalsa20poly1305', ciphertext: d.sealedKey }], 'intake', encryptionKey(this.o.seed, 'seller/intake'));
    } catch {
      throw new Refused("sealedKey does not open with this intake's key: seal the proposal key to the encryptionPublicKey on the intake page");
    }
    let text: string;
    try {
      const aes = await crypto.subtle.importKey('raw', new Uint8Array(key), 'AES-GCM', false, ['decrypt']);
      text = new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ct.slice(0, 12) }, aes, ct.slice(12)));
    } catch {
      throw new Refused('the proposal does not decrypt with the sealed key (iv || AES-256-GCM || tag, no associated data)');
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new Refused('the proposal is not JSON');
    }
  }

  private read(p: J, adjudicators: { primary: string; fallback: string; appeal: string }): { buyer: string; encryptionPublicKey: string; offer: Offer; outcome: Outcome; disclosure: 'public' | 'private'; countered: boolean } {
    if (p?.type !== 'crow-proposal') throw new Refused('the proposal must be {"type": "crow-proposal", …}');
    if (typeof p.buyer !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(p.buyer)) throw new Refused('proposal.buyer must be your 0x address');
    if (typeof p.buyerEncryptionPublicKey !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(p.buyerEncryptionPublicKey) || Buffer.from(p.buyerEncryptionPublicKey, 'base64url').length !== 32) throw new Refused('proposal.buyerEncryptionPublicKey must be your x25519 public key, 43 characters of base64url');
    const t = p.terms ?? {};
    const names = this.offers.map((o) => o.id).join(', ');
    const sells = (o: Offer, d: J) => d?.kind === o.deliverable.kind && d?.format === o.deliverable.format;
    let offer: Offer | undefined;
    if (p.offer !== undefined) {
      offer = this.offers.find((o) => o.id === p.offer);
      if (!offer) throw new Refused(`proposal.offer must be one of ${names}`);
    } else {
      offer = t.deliverable === undefined ? this.offers[0]! : this.offers.find((o) => sells(o, t.deliverable));
    }
    if (!offer || (t.deliverable !== undefined && !sells(offer, t.deliverable))) {
      const what = [...new Map(this.offers.map((o) => [o.deliverable.description, o])).values()].map((o) => `${o.deliverable.description} (kind ${o.deliverable.kind}, format ${o.deliverable.format})`).join('; or ');
      throw new Refused(offer ? `the offer ${offer.id} sells ${offer.deliverable.description} (kind ${offer.deliverable.kind}, format ${offer.deliverable.format})` : `this seller sells only ${what}`);
    }
    let outcome: Outcome = offer.outcome;
    if (p.test?.outcome !== undefined) {
      if (offer.id !== ITEM_ID) throw new Refused(`proposal.test.outcome works only with the offer ${ITEM_ID}; the other endings are offers of their own: ${names}`);
      if (p.test.outcome !== 'release' && p.test.outcome !== 'refund') throw new Refused('proposal.test.outcome must be "release" or "refund"');
      outcome = p.test.outcome;
    }
    const disclosure = t.disclosure === 'private' ? 'private' : 'public';
    const mine = this.termsOf(offer, disclosure);
    const want = { ...mine, adjudicators };
    const asked = { price: t.price, deliverable: t.deliverable, template: t.template, disclosure: t.disclosure, checks: t.checks, rubric: t.rubric, adjudicators: t.adjudicators ?? adjudicators, timing: t.timing ?? offer.timing };
    return { buyer: p.buyer.toLowerCase(), encryptionPublicKey: p.buyerEncryptionPublicKey, offer, outcome, disclosure, countered: jcs(lower(asked)) !== jcs(lower(want)) };
  }

  private offerOf(d: Deal): Offer {
    return this.offers.find((o) => o.id === (d.offer ?? ITEM_ID)) ?? this.offers[0]!;
  }

  private async panelCanSit(primary: string): Promise<string | null> {
    const j = (await this.agent.call('GET', '/.well-known/holdback.json')).demo?.judges;
    const size = Number((await this.agent.registration(primary)).policy?.panelSize ?? 3);
    if (j?.panel === 'unavailable') return "the operators' judge models are not all configured now, so no panel would read the work";
    if (j?.panel !== 'live') return 'the operators run a scripted panel now, so no model would read the work';
    const left = Number(j.liveCallsPerDay) - Number(j.liveCallsToday);
    if (!(left >= size)) return `today's live judge calls are spent (${j.liveCallsToday} of ${j.liveCallsPerDay}, UTC day ${j.day}; a panel takes ${size})`;
    return null;
  }

  private async save(d: Deal, patch: { [K in keyof Deal]?: Deal[K] | undefined }): Promise<Deal> {
    const next = { ...d, ...patch, updatedAt: this.now() } as Deal;
    for (const k of Object.keys(patch) as Array<keyof Deal>) if (patch[k] === undefined) delete next[k];
    const open = next.status === 'received' || next.status === 'offered' || next.status === 'delivered';
    await this.s.put({ [`d:${pad(d.n)}`]: next });
    if (!open) {
      await this.s.delete([`o:${pad(d.n)}`]);
      if (!next.deliveredAt) {
        const judged = (await this.s.get<Array<{ n: number; at: number }>>('judged')) ?? [];
        if (judged.some((x) => x.n === d.n)) await this.s.put({ judged: judged.filter((x) => x.n !== d.n) });
      }
    }
    return next;
  }

  private async submit(p: Pending): Promise<J> {
    let res: Response;
    try {
      res = await fetch(`${this.o.operators[0]}${p.path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': p.key }, body: JSON.stringify(p.body) });
    } catch (e) {
      throw new Error(`POST ${p.path}: ${message(e)}`);
    }
    const out = (await res.json().catch(() => ({}))) as J;
    if (res.ok) return out;
    if (out.type === 'relay_refused') throw new Error(`Crow's relayer declined the transaction, probably out of test ETH: ${out.detail}`);
    if (res.status === 429 || res.status >= 500) throw new Error(`POST ${p.path}: ${out.type}: ${out.detail}`);
    throw new Refused(`POST ${p.path}: ${out.type}: ${out.detail}`);
  }

  async work(): Promise<number | null> {
    await this.prune();
    const open = [...(await this.s.list<number>({ prefix: 'o:' })).values()];
    const deals = (await Promise.all(open.map((n) => this.s.get<Deal>(`d:${pad(n)}`)))).filter((d): d is Deal => d !== undefined);
    if (deals.length === 0) return null;
    let settlement: number | undefined;
    const now = this.now();
    const due = deals.filter((d) => !d.retry || d.retry.at <= now);
    if (due.length) {
      try {
        settlement = await this.agent.settlementNow();
      } catch (e) {
        this.log(`test-seller: the operators' settlement time is unavailable: ${message(e)}`);
      }
    }
    for (const d of due.filter((x) => x.status === 'received')) await this.advance(d, settlement);
    await Promise.all(due.filter((x) => x.status !== 'received').map((d) => this.advance(d, settlement)));
    const after = (await Promise.all(open.map((n) => this.s.get<Deal>(`d:${pad(n)}`)))).filter((d): d is Deal => d !== undefined && ['received', 'offered', 'delivered'].includes(d.status));
    if (after.length === 0) return null;
    const cadence = (d: Deal) => (d.retry ? Math.max(d.retry.at, now + 1000) : d.status === 'offered' && settlement !== undefined && settlement - (d.offeredAt ?? 0) > 5 * MIN ? now + 15_000 : now + 3000);
    return Math.min(...after.map(cadence));
  }

  private async advance(d: Deal, settlement: number | undefined): Promise<void> {
    try {
      if (settlement === undefined) throw new Error("the operators' settlement time is unavailable");
      if (d.status === 'received') await this.offer(d, settlement);
      else if (d.status === 'offered') await this.deliverWhenHeld(d, settlement);
      else if (d.status === 'delivered') await this.settleWhenDecided(d, settlement);
    } catch (e) {
      const latest = (await this.s.get<Deal>(`d:${pad(d.n)}`)) ?? d;
      if (e instanceof Refused || e instanceof Refusal) {
        this.log(`test-seller: deal ${d.n} failed at ${latest.status}: ${message(e)}`);
        await this.save(latest, { status: 'failed', detail: message(e), retry: undefined });
        return;
      }
      const now = this.now();
      const since = latest.retry?.since ?? now;
      const giveUpAt =
        latest.status === 'received' ? since + this.retryForMs
        : latest.status === 'offered' ? Date.parse(latest.terms.timing.deliverBy) + 10 * MIN
        : (latest.deliveredAt ?? since) + 2 * HOUR;
      if (now >= giveUpAt) {
        this.log(`test-seller: deal ${d.n} failed at ${latest.status} after ${Math.round((now - since) / MIN)} min of retries: ${message(e)}`);
        await this.save(latest, { status: 'failed', detail: `gave up after ${Math.round((now - since) / 1000)} s of retries: ${message(e)}`, retry: undefined });
        return;
      }
      const tries = (latest.retry?.tries ?? 0) + 1;
      await this.save(latest, { retry: { since, at: now + Math.min(60_000, 1000 * 2 ** tries), tries, error: message(e) } });
    }
  }

  private async ensureMandate(clubId: string, settlement: number): Promise<void> {
    const live = async () => {
      let mandates: J[] = [];
      try {
        mandates = await this.agent.trusted(`/v1/agents/${this.agent.address}`, (x) => x.mandates ?? []);
      } catch (e) {
        if (!/not_found/.test(message(e))) throw e;
      }
      const longest = Math.max(...this.offers.map((o) => Number(o.timing['deliverWithinSec'] ?? 3600)));
      return mandates.some((m) => m.clubId === clubId && Date.parse(m.scope?.expiresAt) > settlement + 2 * longest * 1000);
    };
    if (await live()) return;
    const grant = await this.submit({ step: 'offer', path: '/v1/faucet', body: { address: this.agent.address }, key: crypto.randomUUID() });
    if (grant.clubId !== clubId) throw new Refused(`the faucet admitted the seller to ${grant.clubId}, not ${clubId}`);
    if (await live()) return;
    const reason = 'its mandate has expired and the faucet did not renew it';
    await this.s.put({ degraded: { reason, since: this.now() } });
    this.log(`test-seller: degraded: ${reason}`);
    throw new Refused(`the test seller cannot offer now: ${reason}`);
  }

  private async offer(d: Deal, settlement: number): Promise<void> {
    if (!d.pending) {
      const a = this.agent;
      const found = await this.demo();
      const adjudicators = found.adjudicators;
      const want = this.read(await this.open(d), adjudicators);
      const o = want.offer;
      const now = this.now();
      const full = await this.capped(now);
      if (full) throw new Refused(`the test seller is busy: ${full.why}; try again in ${Math.max(1, Math.ceil((full.until - now) / 1000))} s`);
      const judgedToday = ((await this.s.get<Array<{ n: number; at: number }>>('judged')) ?? []).filter((x) => day(x.at) === day(now));
      const counted = judgedToday.some((x) => x.n === d.n);
      if (o.judged) {
        if (!counted && judgedToday.length >= this.limits.judgedPerDay) throw new Refused(`the test seller has made its ${this.limits.judgedPerDay} judged offers today (UTC); try again after midnight UTC, or buy ${ITEM_ID}`);
        const why = await this.panelCanSit(adjudicators.primary);
        if (why) throw new Refused(`the live judge panel cannot sit: ${why}; buy ${ITEM_ID}, which the checks decide`);
      }
      await this.s.put({ recent: [...((await this.s.get<number[]>('recent')) ?? []).filter((t) => now - t < DAY), now], ...(o.judged && !counted ? { judged: [...judgedToday, { n: d.n, at: now }] } : {}) });
      await this.ensureMandate(found.clubId, settlement);
      const request = {
        nonce: freshNonce(), disclosure: want.disclosure, template: o.template, clubId: found.clubId, seller: a.address, sellerPayoutAddress: a.address,
        buyer: { address: want.buyer, encryptionPublicKey: want.encryptionPublicKey }, adjudicators, price: this.priceOf(o), deliverable: o.deliverable, checks: o.checks, ...(o.rubric ? { rubric: o.rubric } : {}), ...(want.outcome === 'refund' && !o.judged ? { cureCap: 0 } : {}), timing: o.timing,
      };
      const made = await this.signOffer(request, found.clubId);
      d = await this.save(d, { buyer: want.buyer, offer: o.id, outcome: want.outcome, countered: want.countered, pending: { step: 'offer', ...made, key: crypto.randomUUID() } });
    }
    const p = d.pending!;
    try {
      await this.submit(p);
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      const held = await this.agent.call('GET', `/v1/commitments/${p.body.id}/terms`).catch(() => null);
      if (String(held?.seller).toLowerCase() !== this.agent.address) throw e;
    }
    const { id, signatures: _s, ...terms } = p.body; // eslint-disable-line @typescript-eslint/no-unused-vars
    await this.save(d, { status: 'offered', commitmentId: id, terms: p.terms ?? terms, offeredAt: settlement, pending: undefined, retry: undefined });
    this.log(`test-seller: deal ${d.n} offered ${id}${d.countered ? ' (counter-offer)' : ''}`);
  }

  private async deliverWhenHeld(d: Deal, settlement: number): Promise<void> {
    const a = this.agent;
    if (!d.pending) {
      const state = await a.call('GET', `/v1/commitments/${d.commitmentId}`);
      const s = state.escrowState as string;
      if (s === 'Expired' || (['Offered', 'AcceptedByAdjudicator', 'Agreed'].includes(s) && settlement > Date.parse(d.terms.timing.fundBy))) {
        await this.save(d, { status: 'expired', detail: 'the buyer did not agree and fund before the funding window closed', retry: undefined });
        this.log(`test-seller: deal ${d.n} expired unfunded`);
        return;
      }
      if (s === 'Offered' && settlement - (d.offeredAt ?? settlement) > 2 * MIN) {
        const notices = (state.notices ?? []).join(' | ');
        throw new Refused(`the adjudicator did not accept the offer within 2 minutes${notices ? `: ${notices}` : ''}`);
      }
      if (s === 'Released' || s === 'Refunded' || s === 'Settled') {
        const txs = await this.txsOf(d.commitmentId!).catch(() => [] as Array<{ step: string; tx: string }>);
        await this.save(d, { status: s === 'Released' ? 'released' : s === 'Refunded' ? 'refunded' : 'failed', detail: s === 'Refunded' ? 'the hold went back to the buyer by the reclaim: the seller did not deliver before deliverBy' : `the deal is ${s} on Crow without a delivery from this seller`, ...(txs.length ? { txs } : {}), retry: undefined });
        this.log(`test-seller: deal ${d.n} ${s} before any delivery`);
        return;
      }
      if (['Delivered', 'FallbackJudging', 'Escalated', 'Rejected', 'Defaulted'].includes(s)) {
        await this.save(d, { status: 'delivered', deliveredAt: settlement, retry: undefined });
        return;
      }
      if (s !== 'Held') {
        if (d.retry) await this.save(d, { retry: undefined });
        return;
      }
      const work = d.source === 'quote' && d.scope ? quotedOf(d.offer).work(d.scope) : workOf(this.offerOf(d), d.outcome ?? 'release');
      const deliverBy = Date.parse(d.terms.timing.deliverBy);
      if (work === null || settlement >= deliverBy) {
        if (settlement >= deliverBy + 10 * MIN) {
          const why = work === null ? 'the silent offer did not deliver, as offered' : 'the seller did not deliver before deliverBy';
          await this.save(d, { status: 'failed', detail: `${why}; the buyer can reclaim its hold (POST /v1/commitments/${d.commitmentId}/triggers/reclaim)`, retry: undefined });
          this.log(`test-seller: deal ${d.n} missed deliverBy and no one reclaimed`);
          return;
        }
        if (d.retry) await this.save(d, { retry: undefined });
        return;
      }
      const states = await Promise.all(a.sources().map((api) => a.call('GET', `/v1/commitments/${d.commitmentId}`, undefined, api)));
      if (!states.every((x) => x.escrowState === 'Held')) return;
      const { prepared, intent } = await a.prepareDelivery(d.terms, new TextEncoder().encode(work));
      const { path, body } = await a.sign(prepared, intent);
      d = await this.save(d, { pending: { step: 'deliver', path, body, key: crypto.randomUUID() } });
    }
    try {
      await this.submit(d.pending!);
    } catch (e) {
      if (!(e instanceof Refused) || !/invalid_state/.test(e.message)) throw e;
      const s = (await a.call('GET', `/v1/commitments/${d.commitmentId}`)).escrowState as string;
      if (['Offered', 'AcceptedByAdjudicator', 'Agreed', 'Held', 'Expired'].includes(s)) throw e;
    }
    await this.save(d, { status: 'delivered', deliveredAt: settlement, pending: undefined, retry: undefined });
    this.log(`test-seller: deal ${d.n} delivered (${d.outcome})`);
  }

  private async settleWhenDecided(d: Deal, settlement: number): Promise<void> {
    const a = this.agent;
    const state = (await a.call('GET', `/v1/commitments/${d.commitmentId}`)).escrowState as string;
    if (state === 'Settled') throw new Refused('the deal was settled by agreement on Crow');
    if (state !== 'Released' && state !== 'Refunded') {
      if (settlement - (d.deliveredAt ?? settlement) > 2 * HOUR) throw new Refused(`no decision within 2 hours of the delivery; the deal is ${state} on Crow`);
      if (d.retry) await this.save(d, { retry: undefined });
      return;
    }
    const txs = await this.txsOf(d.commitmentId!);
    const ended = state === 'Released' ? 'release' : 'refund';
    const why = ended === (d.outcome ?? 'release') ? undefined : await this.otherEnding(d.commitmentId!, ended);
    await this.save(d, { status: state === 'Released' ? 'released' : 'refunded', txs, ...(why ? { detail: why } : {}), retry: undefined });
    this.log(`test-seller: deal ${d.n} ${state} ${d.commitmentId}`);
  }

  private async otherEnding(id: Hex, ended: 'release' | 'refund'): Promise<string> {
    const j = await this.agent.readJudgment(id).catch(() => null);
    const members: J[] = j?.panel?.members ?? [];
    if (members.length && members.every((m) => String(m.model).startsWith('placeholder-') || /^\[fake judge/.test(String(m.verdict?.rationale ?? '')))) {
      return `the deal ended in a ${ended}, not as this offer intends: the day's live judge calls ran out before the panel sat, so scripted judges decided, and they pass every text (their model IDs start "placeholder-")`;
    }
    return `the deal ended in a ${ended}, not as this offer intends: read the judgment record (GET /v1/commitments/${id}/judgment)`;
  }

  private async txsOf(id: Hex): Promise<Array<{ step: string; tx: string }>> {
    const events: J[] = (await this.agent.call('GET', `/v1/commitments/${id}/events?limit=200`)).items;
    const what: Record<string, string> = { 'hold.funded': 'funded', 'delivery.submitted': 'delivered', 'judgment.decided': 'decided', 'settlement.reclaimed': 'reclaimed', 'settlement.cancelled': 'cancelled by the seller' };
    const seen = new Set<string>();
    return events
      .sort((x, y) => x.seq - y.seq)
      .filter((e) => typeof e.payload?.tx === 'string' && what[e.type] && !seen.has(e.payload.tx) && seen.add(e.payload.tx))
      .map((e) => ({ step: what[e.type]!, tx: e.payload.tx as string }));
  }

  private async prune(): Promise<void> {
    const now = this.now();
    if (now - this.prunedAt < HOUR) return;
    this.prunedAt = now;
    const old = [...(await this.s.list<Deal>({ prefix: 'd:' })).values()].filter((d) => !['received', 'offered', 'delivered'].includes(d.status) && now - d.updatedAt > 7 * DAY);
    for (let i = 0; i < old.length; i += 64) await this.s.delete(old.slice(i, i + 64).flatMap((d) => [`d:${pad(d.n)}`, ...(d.tokenHash ? [`t:${d.tokenHash}`] : []), ...(d.quoteKeyHash ? [`q:${d.quoteKeyHash}`] : [])]));
  }
}
