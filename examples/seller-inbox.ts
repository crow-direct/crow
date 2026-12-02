// The seller's side of the request inbox (ADR-0057, T-658): list the sealed proposals sent to the seller's address,
// check and open each one, and choose the offer's price by the seller's own rule. The adapter makes the offer.
import { holdbackDomain, readTokenHeader, requestId, signMessage, verifyMessage, type Address, type Hex32, type InboxRequest } from '@holdback/core';
import { encodePublicKey, encryptionKeyPairFromSecretKey, openProposal } from '@holdback/core/crypto';
import { hexToBytes, type Hex } from 'viem';
import { plain } from './plain.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/** The configuration's `inbox` block: the floor, and what the card lists. */
export interface InboxConfig {
  floor: string;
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
}

export type Row = { id: Hex32; receivedAt: string; retentionUntil: string; request: InboxRequest };
export type Read = { ok: true; id: Hex32; proposal: Proposal; expiresAt: string } | { ok: false; id: Hex32; why: string };

export const MAX_PROPOSAL_BYTES = 16_384;
const BASE_UNITS = /^(0|[1-9][0-9]{0,77})$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const X25519 = /^[A-Za-z0-9_-]{43}$/;
const ZERO32 = `0x${'00'.repeat(32)}` as Hex32;
const isRecord = (v: J): boolean => v !== null && typeof v === 'object' && !Array.isArray(v);
const INBOX_KEYS = ['floor', 'offers', 'card'];

/** Checks the `inbox` block of a seller's configuration; `beside` resolves the card's path next to the file. */
export function inboxConfigFrom(v: J, file: string, beside: (p: string) => string): InboxConfig {
  if (!isRecord(v)) throw new Error(`${file}: inbox must be an object: {"floor": "<base units>", "offers": [...], "card": "agent.json"}`);
  for (const k of Object.keys(v)) if (!INBOX_KEYS.includes(k)) throw new Error(`${file}: inbox has a field the adapter does not take: ${plain(k).slice(0, 60)}`);
  if (typeof v.floor !== 'string' || !BASE_UNITS.test(v.floor)) throw new Error(`${file}: inbox.floor must be the lowest price you accept from a proposal, in base units as a decimal string`);
  if (v.offers !== undefined && (!Array.isArray(v.offers) || v.offers.length > 32 || v.offers.some((o: J) => !isRecord(o) || typeof o.id !== 'string'))) {
    throw new Error(`${file}: inbox.offers must be the card's offers, at most 32, each an object with an id`);
  }
  if (v.card !== undefined && (typeof v.card !== 'string' || v.card === '')) throw new Error(`${file}: inbox.card must be a file path`);
  return { floor: v.floor, offers: v.offers ?? [], card: beside(v.card ?? 'agent.json') };
}

/** The intake key a proposal is sealed to, derived from the selling key so the seller keeps no second secret. */
export function intakeKeys(derive: (label: string) => Hex): { secretKey: Uint8Array; publicKey: string } {
  const pair = encryptionKeyPairFromSecretKey(hexToBytes(derive('crow.seller-adapter.intake/1')));
  return { secretKey: pair.secretKey, publicKey: encodePublicKey(pair.publicKey) };
}

/** The seller's card (site/card.schema.json): publish it on the seller's own site for buyers to read. */
export function cardOf(seller: string, publicKey: string, offers: J[]): J {
  return { type: 'crow-agent', seller, intake: { encryptionPublicKey: publicKey, scheme: 'x25519-xsalsa20poly1305' }, offers, testTokensOnly: true };
}

/** The offer's price: the proposed one at or above the floor, else the catalogue price (a counter). */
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
  };
}

/**
 * Checks one listed row by itself, trusting no operator: the ID is the request's own digest, the signature recovers to
 * `from`, `to` is this seller, it has not expired, and the sealed body opens with the intake key into a proposal.
 */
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

/** Lists the requests to `to` at each operator with a list token per operator, and drops duplicates by ID. */
export class InboxReader {
  private readonly tokens = new Map<string, { header: string; until: number }>();
  private readonly o: InboxReaderOptions;
  constructor(o: InboxReaderOptions) {
    this.o = o;
  }

  private get get(): typeof fetch {
    return this.o.fetch ?? fetch;
  }

  /** A list token for one operator (ADR-0057: zero commitmentId, audience required), reused for 10 minutes. */
  async token(api: string): Promise<string> {
    const now = await this.o.now();
    const held = this.tokens.get(api);
    if (held && held.until - now > 60_000) return held.header;
    const discovery = (await (await this.get(`${api}/.well-known/holdback.json`)).json()) as J;
    const audience = String(discovery?.receiptSigner ?? '').toLowerCase();
    if (!ADDRESS.test(audience)) throw new Error(`${new URL(api).host} serves no receiptSigner`);
    const until = Math.floor(now / 1000) * 1000 + 600_000;
    const unsigned = { type: 'ReadToken' as const, viewer: this.o.to.toLowerCase() as Address, commitmentId: ZERO32, audience: audience as Address, nonce: `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')}` as Hex32, expiresAt: new Date(until).toISOString().replace('.000Z', 'Z') as never };
    const header = readTokenHeader({ ...unsigned, signature: await signMessage(this.o.key, this.o.domain, unsigned) } as never);
    this.tokens.set(api, { header, until });
    return header;
  }

  /** Every row the operators list, one per ID; an operator that fails is reported, not fatal. */
  async list(): Promise<{ rows: Row[]; failures: string[] }> {
    const byId = new Map<string, Row>();
    const failures: string[] = [];
    for (const api of this.o.operators) {
      try {
        const res = await this.get(`${api}/v1/requests?limit=200`, { headers: { authorization: await this.token(api) } });
        const body = (await res.json()) as J;
        if (!res.ok) throw new Error(`${res.status} ${plain(String(body?.type ?? '')).slice(0, 40)}`);
        for (const row of Array.isArray(body?.items) ? body.items : []) if (typeof row?.id === 'string' && !byId.has(row.id)) byId.set(row.id, row as Row);
      } catch (e) {
        failures.push(`${new URL(api).host}: ${plain((e as Error).message).slice(0, 160)}`);
      }
    }
    return { rows: [...byId.values()], failures };
  }
}
