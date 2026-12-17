import { problem, takeIn } from './answers.ts';
import { holdbackDomain, readTokenHeader, requestId, signMessage, verifyMessage, type Address, type Hex32, type InboxRequest } from '@holdback/core';
import { encodePublicKey, encryptionKeyPairFromSecretKey, openProposal, sealProposal } from '@holdback/core/crypto';
import { hexToBytes, type Hex } from 'viem';
import { InboxPages } from './inbox-pages.ts';
import { plain, quotedWords } from './plain.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface InboxConfig {
  approve: 'floor' | 'manual';
  floor?: string;
  approveAuth?: { kind: 'bearer'; env: string };
  offers: J[];
  card: string;
}

export interface Proposal {
  buyer: string;
  buyerEncryptionPublicKey: string;
  buyerPaymentAddress?: string;
  scope: J;
  options?: J;
  price: { token: string; amount: string };
  want?: string;
}

export type Row = { id: Hex32; receivedAt: string; retentionUntil: string; request: InboxRequest };
export type Read = { ok: true; id: Hex32; proposal: Proposal; expiresAt: string } | { ok: false; id: Hex32; why: string };

export const MAX_PROPOSAL_BYTES = 16_384;
export const UNTRUSTED_WANT_MAX_CHARS = 500;
const BASE_UNITS = /^(0|[1-9][0-9]{0,77})$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const X25519 = /^[A-Za-z0-9_-]{43}$/;
const ZERO32 = `0x${'00'.repeat(32)}` as Hex32;
const isRecord = (v: J): boolean => v !== null && typeof v === 'object' && !Array.isArray(v);
const INBOX_KEYS = ['approve', 'floor', 'approveAuth', 'offers', 'card'];

export function inboxConfigFrom(v: J, file: string, beside: (p: string) => string): InboxConfig {
  if (!isRecord(v)) throw new Error(`${file}: inbox must be an object: {"approve": "manual", "approveAuth": {"kind": "bearer", "env": "<VAR>"}} or {"floor": "<base units>"}, with "offers" and "card"`);
  for (const k of Object.keys(v)) if (!INBOX_KEYS.includes(k)) throw new Error(`${file}: inbox has a field the adapter does not take: ${plain(k).slice(0, 60)}`);
  const approve = v.approve ?? 'floor';
  if (approve !== 'floor' && approve !== 'manual') throw new Error(`${file}: inbox.approve must be "manual" or "floor"`);
  if (approve === 'floor' && (typeof v.floor !== 'string' || !BASE_UNITS.test(v.floor))) throw new Error(`${file}: inbox.floor must be the lowest price you accept from a proposal, in base units as a decimal string`);
  if (approve === 'manual' && v.floor !== undefined) throw new Error(`${file}: inbox.floor applies only without "approve": "manual"; with it, your person sets each price`);
  if (approve === 'manual' && (!isRecord(v.approveAuth) || v.approveAuth.kind !== 'bearer' || typeof v.approveAuth.env !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(v.approveAuth.env) || Object.keys(v.approveAuth).some((k) => k !== 'kind' && k !== 'env'))) {
    throw new Error(`${file}: inbox.approveAuth must be {"kind": "bearer", "env": "<VAR>"}: the variable holds the credential your person approves requests with`);
  }
  if (v.offers !== undefined && (!Array.isArray(v.offers) || v.offers.length > 32 || v.offers.some((o: J) => !isRecord(o) || typeof o.id !== 'string'))) {
    throw new Error(`${file}: inbox.offers must be the card's offers, at most 32, each an object with an id`);
  }
  if (v.card !== undefined && (typeof v.card !== 'string' || v.card === '')) throw new Error(`${file}: inbox.card must be a file path`);
  let card = v.card ?? 'agent.json';
  try {
    card = beside(card);
  } catch {
  }
  return { approve, ...(approve === 'floor' ? { floor: v.floor } : { approveAuth: { kind: 'bearer', env: v.approveAuth.env } }), offers: v.offers ?? [], card };
}

export function intakeKeys(derive: (label: string) => Hex): { secretKey: Uint8Array; publicKey: string } {
  const pair = encryptionKeyPairFromSecretKey(hexToBytes(derive('crow.seller-adapter.intake/1')));
  return { secretKey: pair.secretKey, publicKey: encodePublicKey(pair.publicKey) };
}

export function cardOf(seller: string, publicKey: string, offers: J[]): J {
  return { type: 'crow-agent', seller, intake: { encryptionPublicKey: publicKey, scheme: 'x25519-xsalsa20poly1305' }, offers, testTokensOnly: true };
}

export function priceFor(proposed: { token: string; amount: string }, catalogue: { token: string; amount: string }, floor: string): { price: { token: string; amount: string }; countered: boolean } {
  const same = proposed.token.toLowerCase() === catalogue.token.toLowerCase();
  if (same && BigInt(proposed.amount) >= BigInt(floor)) return { price: { token: catalogue.token, amount: proposed.amount }, countered: false };
  return { price: { token: catalogue.token, amount: catalogue.amount }, countered: true };
}

function proposalOf(json: J): Proposal | string {
  if (!isRecord(json) || json.type !== 'crow-proposal') return 'the proposal is not {"type": "crow-proposal", ...}';
  if (typeof json.buyer !== 'string' || !ADDRESS.test(json.buyer)) return 'proposal.buyer is not an address';
  if (typeof json.buyerEncryptionPublicKey !== 'string' || !X25519.test(json.buyerEncryptionPublicKey)) return 'proposal.buyerEncryptionPublicKey is not an x25519 key of 43 base64url characters';
  if (json.buyerPaymentAddress !== undefined && (typeof json.buyerPaymentAddress !== 'string' || !ADDRESS.test(json.buyerPaymentAddress))) return 'proposal.buyerPaymentAddress is not an address';
  if (!isRecord(json.scope)) return 'proposal.scope is not an object of the seller\'s order fields';
  if (json.options !== undefined && !isRecord(json.options)) return 'proposal.options is not an object';
  const p = json.terms?.price;
  if (!isRecord(p) || typeof p.token !== 'string' || typeof p.amount !== 'string' || !BASE_UNITS.test(p.amount)) return 'proposal.terms.price is not {token, amount} in base units';
  return {
    buyer: json.buyer.toLowerCase(),
    buyerEncryptionPublicKey: json.buyerEncryptionPublicKey,
    ...(json.buyerPaymentAddress === undefined ? {} : { buyerPaymentAddress: json.buyerPaymentAddress.toLowerCase() }),
    scope: json.scope,
    ...(json.options === undefined ? {} : { options: json.options }),
    price: { token: p.token, amount: p.amount },
    ...(typeof json.want === 'string' && json.want.trim() !== '' ? { want: json.want.slice(0, UNTRUSTED_WANT_MAX_CHARS) } : {}),
  };
}

export async function readRow(row: Row, o: { domain: ReturnType<typeof holdbackDomain>; to: string; now: number; secretKey: Uint8Array }): Promise<Read> {
  const r = row?.request;
  const fallbackId = (typeof row?.id === 'string' ? row.id : ZERO32) as Hex32;
  if (!isRecord(r) || r.type !== 'Request' || typeof r.from !== 'string' || typeof r.to !== 'string' || !isRecord(r.sealed)) return { ok: false, id: fallbackId, why: 'the row holds no Request' };
  let id: Hex32;
  try {
    id = requestId(o.domain, r);
  } catch {
    return { ok: false, id: fallbackId, why: 'the request does not encode' };
  }
  if (id !== row.id) return { ok: false, id, why: `the operator filed the request under ${plain(String(row.id)).slice(0, 70)}, not its own digest` };
  if (r.to.toLowerCase() !== o.to.toLowerCase()) return { ok: false, id, why: `the request is addressed to ${plain(r.to).slice(0, 42)}, not to this seller` };
  if (!(Date.parse(r.expiresAt) > o.now)) return { ok: false, id, why: `the request expired at ${plain(String(r.expiresAt)).slice(0, 30)}` };
  if (!(await verifyMessage(o.domain, r, r.from as Address).catch(() => false))) return { ok: false, id, why: 'the signature does not recover to from' };
  let bytes: Uint8Array;
  try {
    bytes = await openProposal(r.sealed, o.secretKey);
  } catch {
    return { ok: false, id, why: "the sealed proposal does not open with this seller's intake key" };
  }
  if (bytes.length > MAX_PROPOSAL_BYTES) return { ok: false, id, why: `the proposal is ${bytes.length} bytes, over ${MAX_PROPOSAL_BYTES}` };
  let json: J;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return { ok: false, id, why: 'the proposal is not JSON in UTF-8' };
  }
  const p = proposalOf(json);
  return typeof p === 'string' ? { ok: false, id, why: p } : { ok: true, id, proposal: p, expiresAt: r.expiresAt };
}

export interface InboxReaderOptions {
  operators: string[];
  key: Hex;
  domain: ReturnType<typeof holdbackDomain>;
  to: string;
  now: () => Promise<number>;
  fetch?: typeof fetch;
}

export class InboxReader {
  private readonly tokens = new Map<string, { header: string; until: number }>();
  private readonly pages = new InboxPages();
  private readonly o: InboxReaderOptions;
  constructor(o: InboxReaderOptions) {
    this.o = o;
  }

  private get get(): typeof fetch {
    return this.o.fetch ?? fetch;
  }

  async token(api: string): Promise<string> {
    const now = await this.o.now();
    const held = this.tokens.get(api);
    if (held && held.until - now > 60_000) return held.header;
    const discovery = takeIn('GET /.well-known/holdback.json', (await (await this.get(`${api}/.well-known/holdback.json`)).json()) as J, new URL(api).host);
    const audience = String(discovery?.receiptSigner ?? '').toLowerCase();
    if (!ADDRESS.test(audience)) throw new Error(`${new URL(api).host} serves no receiptSigner`);
    const until = Math.floor(now / 1000) * 1000 + 600_000;
    const unsigned = { type: 'ReadToken' as const, viewer: this.o.to.toLowerCase() as Address, commitmentId: ZERO32, audience: audience as Address, nonce: `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')}` as Hex32, expiresAt: new Date(until).toISOString().replace('.000Z', 'Z') as never };
    const header = readTokenHeader({ ...unsigned, signature: await signMessage(this.o.key, this.o.domain, unsigned) } as never);
    this.tokens.set(api, { header, until });
    return header;
  }

  async list(): Promise<{ rows: Row[]; failures: string[]; more: string[] }> {
    const byId = new Map<string, Row>();
    const failures: string[] = [];
    const more: string[] = [];
    for (const api of this.o.operators) {
      const read = await this.pages.read(api, async (url) => {
        const res = await this.get(url, { headers: { authorization: await this.token(api) } });
        const body = (await res.json()) as J;
        if (!res.ok) throw new Error(`${res.status} ${problem(res.status, body)}`);
        return takeIn('GET /v1/requests', body, new URL(api).host);
      });
      for (const row of read.items) if (typeof row?.id === 'string' && !byId.has(row.id)) byId.set(row.id, row as Row);
      if (read.error) failures.push(`${new URL(api).host}: ${plain(read.error.message).slice(0, 160)}`);
      if (read.more) more.push(new URL(api).host);
    }
    return { rows: [...byId.values()], failures, more };
  }
}

export const INBOX_QUOTE_ATTEMPTS = 5;
export const INBOX_RETRY_MIN_SEC = 10;
export const INBOX_RETRY_DEFAULT_SEC = 30;
export const INBOX_RETRY_MAX_SEC = 900;

export type InboxRetry = { retryAt: number; delaySec: number } | { giveUp: string };

export function inboxRetry(attempts: number, retryAfterSec: number | undefined, nowMs: number, expiresAtMs: number): InboxRetry {
  if (attempts >= INBOX_QUOTE_ATTEMPTS) return { giveUp: `the seller API was busy at all ${INBOX_QUOTE_ATTEMPTS} attempts` };
  const delaySec = Math.min(INBOX_RETRY_MAX_SEC, Math.max(INBOX_RETRY_MIN_SEC, retryAfterSec ?? INBOX_RETRY_DEFAULT_SEC));
  const retryAt = nowMs + delaySec * 1000;
  if (!(retryAt < expiresAtMs)) return { giveUp: 'the request expires before the seller API is ready again' };
  return { retryAt, delaySec };
}

export const DECLINE_BYTES = 1024;
export const DECLINES_PER_DAY = 20;

export function declinePlaintext(requestId: string, reason: string): Uint8Array {
  const words = quotedWords(reason);
  if (words === undefined) throw new Error('a decline needs a reason');
  const json = JSON.stringify({ type: 'crow-decline', requestId: requestId.toLowerCase(), sellerReason: words });
  const bytes = new TextEncoder().encode(json);
  if (bytes.length > DECLINE_BYTES) throw new Error(`the decline is ${bytes.length} bytes, over ${DECLINE_BYTES}`);
  return new TextEncoder().encode(json + ' '.repeat(DECLINE_BYTES - bytes.length));
}

export function declineOf(bytes: Uint8Array, requestId: string): string | undefined {
  if (bytes.length > DECLINE_BYTES) return undefined;
  let v: J;
  try {
    v = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
  if (!isRecord(v) || v.type !== 'crow-decline' || typeof v.requestId !== 'string' || v.requestId.toLowerCase() !== requestId.toLowerCase()) return undefined;
  return quotedWords(v.sellerReason);
}

export interface DeclineOptions {
  operators: string[];
  key: Hex;
  domain: ReturnType<typeof holdbackDomain>;
  from: string;
  to: string;
  buyerEncryptionPublicKey: string;
  requestId: string;
  reason: string;
  expiresAt: string;
  fetch?: typeof fetch;
}

export async function sendDecline(o: DeclineOptions): Promise<{ id: Hex32; accepted: number; statuses: string[] }> {
  if (!ADDRESS.test(o.to)) throw new Error('the request names no address to answer');
  if (!X25519.test(o.buyerEncryptionPublicKey)) throw new Error('the proposal names no encryption key to seal the decline to');
  const sealed = await sealProposal(declinePlaintext(o.requestId, o.reason), o.buyerEncryptionPublicKey);
  const unsigned = { type: 'Request' as const, from: o.from.toLowerCase() as Address, to: o.to.toLowerCase() as Address, sealed, nonce: `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')}` as Hex32, expiresAt: o.expiresAt as never };
  const body = { ...unsigned, signature: await signMessage(o.key, o.domain, unsigned as never) };
  const id = requestId(o.domain, body as never);
  const statuses: string[] = [];
  let accepted = 0;
  for (const api of o.operators) {
    try {
      const res = await (o.fetch ?? fetch)(`${api}/v1/requests`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': id }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
      await res.body?.cancel().catch(() => {});
      statuses.push(`${new URL(api).host} ${res.status}`);
      if (res.status === 200) accepted++;
    } catch (e) {
      statuses.push(`${new URL(api).host} ${plain((e as Error).message).slice(0, 80)}`);
    }
  }
  return { id, accepted, statuses };
}

export const INBOX_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Requests to approve</title>
<style>body{font:15px system-ui,sans-serif;margin:24px;max-width:960px}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #ddd;padding:6px;text-align:left;vertical-align:top}pre{white-space:pre-wrap;word-break:break-all;margin:0;font-size:12px;max-height:12em;overflow:auto}input{font:inherit}button{font:inherit;margin:2px}</style></head>
<body><h1>Requests to approve</h1>
<p>Each row is a buyer's proposal from Crow's request inbox. Approving makes one offer from your seller address to that buyer, at the price you approve. Declining with a reason sends the buyer a sealed note with your words, at most 200 characters; declining without one sends nothing. Test tokens only.</p>
<p><label>Approval credential <input id="cred" type="password" autocomplete="off" size="40"></label> <button id="load">Show requests</button> <span id="note"></span></p>
<table><thead><tr><th>Request</th><th>Buyer</th><th>Order</th><th>Proposed</th><th>Your price</th><th>Expires</th><th>Status</th><th></th></tr></thead><tbody id="rows"></tbody></table>
<script>
const $ = (id) => document.getElementById(id);
const cred = () => $('cred').value || sessionStorage.getItem('crow-approve') || '';
const cell = (tr, text, pre) => { const td = document.createElement('td'); const el = document.createElement(pre ? 'pre' : 'span'); el.textContent = text; td.append(el); tr.append(td); return td; };
async function call(method, path, body) {
  const res = await fetch(path, { method, headers: { authorization: 'Bearer ' + cred(), 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.detail || res.status);
  return out;
}
async function load() {
  if ($('cred').value) sessionStorage.setItem('crow-approve', $('cred').value);
  $('note').textContent = '';
  let items;
  try { items = (await call('GET', '/requests')).items; } catch (e) { $('note').textContent = String(e.message); return; }
  const rows = $('rows'); rows.replaceChildren();
  for (const r of items) {
    const tr = document.createElement('tr');
    cell(tr, r.requestId.slice(0, 12) + '\\u2026');
    cell(tr, r.buyer + (r.from && r.from !== r.buyer ? ' (asked by ' + r.from + ')' : ''));
    cell(tr, JSON.stringify(r.scope, null, 1), true);
    cell(tr, r.proposed ? r.proposed.amount : '');
    cell(tr, r.catalogue ? r.catalogue.amount : '');
    cell(tr, r.expiresAt || '');
    cell(tr, r.status + (r.commitmentId ? ' ' + r.commitmentId : '') + (r.sellerReason ? ' (said: ' + r.sellerReason + ')' : ''));
    const td = document.createElement('td');
    if (r.status === 'pending') {
      const at = document.createElement('input'); at.size = 12; at.placeholder = 'other price';
      const ok = document.createElement('button'); ok.textContent = 'Approve';
      ok.onclick = async () => { try { await call('POST', '/requests/' + r.requestId + '/approve', at.value ? { price: at.value.trim() } : {}); } catch (e) { alert(e.message); } load(); };
      const why = document.createElement('input'); why.size = 24; why.maxLength = 200; why.placeholder = 'reason for the buyer (optional)';
      const no = document.createElement('button'); no.textContent = 'Decline';
      no.onclick = async () => { try { await call('POST', '/requests/' + r.requestId + '/decline', why.value.trim() ? { reason: why.value.trim() } : {}); } catch (e) { alert(e.message); } load(); };
      td.append(at, ok, why, no);
    }
    tr.append(td); rows.append(tr);
  }
  if (!items.length) $('note').textContent = 'No requests.';
}
$('load').onclick = load;
if (sessionStorage.getItem('crow-approve')) load();
</script></body></html>
`;
