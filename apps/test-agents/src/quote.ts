import { SAMPLE, SAMPLE_PRICE_UNITS, sampleResult } from '../../../examples/setup-sample-api.ts';
import { QUOTE_LIMITS, QUOTE_TIMING } from './catalog.ts';
import { PROTOCOLS_ID, PROTOCOLS_PATH, PROTOCOLS_PRICE_UNITS, protocolsDefaults, protocolsTerms, protocolsWork } from './protocols.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const QUOTE_ID = 'squares';
export const QUOTE_PRICE_UNITS = SAMPLE_PRICE_UNITS;

const ROWS = SAMPLE.scope.rows;
const PLACEHOLDER = /\{\{rows\}\}/g;

function filled(node: J, rows: number): J {
  if (typeof node === 'string') return node === '{{rows}}' ? rows : node.replace(PLACEHOLDER, String(rows));
  if (Array.isArray(node)) return node.map((n) => filled(n, rows));
  if (node && typeof node === 'object') return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, filled(v, rows)]));
  return node;
}

export function quoteTerms(scope: { rows: number }): { deliverable: J; checks: J[] } {
  const t = filled(SAMPLE.template, scope.rows);
  return { deliverable: t.deliverable, checks: t.checks };
}

export const quoteWork = (scope: { rows: number }): string => new TextDecoder().decode(sampleResult(scope));

export function quoteDefaults(): J {
  return {
    version: 1,
    deliverable: SAMPLE.template.deliverable,
    checks: SAMPLE.template.checks,
    timing: QUOTE_TIMING,
    scope: SAMPLE.scope,
    options: {},
  };
}

export interface QuoteRequest {
  buyer: string;
  buyerEncryptionPublicKey: string;
  buyerPaymentAddress?: string;
  scope: { rows: number } | Record<string, never>;
  disclosure?: 'public' | 'private';
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const NEXT = 'Fix the field and ask again with a new key store directory (buy.txt, step 3).';

export function squaresScope(s: J): { rows: number } | string {
  if (s === null || typeof s !== 'object' || Array.isArray(s)) return `scope must be {"rows": <a whole number from ${ROWS.min} to ${ROWS.max}>}.`;
  const other = Object.keys(s).find((k) => k !== 'rows');
  if (other !== undefined) return `scope has a field this seller does not take: ${other.replace(/[^\x20-\x7e]/g, '?').slice(0, 40)}; it takes rows only.`;
  if (!Number.isSafeInteger(s.rows) || s.rows < ROWS.min || s.rows > ROWS.max) return `scope.rows must be a whole number from ${ROWS.min} to ${ROWS.max}.`;
  return { rows: s.rows };
}

export function emptyScope(s: J): Record<string, never> | string {
  if (s === null || typeof s !== 'object' || Array.isArray(s) || Object.keys(s).length > 0) return 'scope must be {}: this offer takes no scope.';
  return {};
}

export function readQuote(body: J, scopeOf: (s: J) => QuoteRequest['scope'] | string = squaresScope): QuoteRequest | string {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return `send one JSON object: {buyer, buyerEncryptionPublicKey, scope}. ${NEXT}`;
  const known = ['buyer', 'buyerEncryptionPublicKey', 'buyerPaymentAddress', 'scope', 'options', 'disclosure'];
  const extra = Object.keys(body).find((k) => !known.includes(k));
  if (extra !== undefined) return `the quote has a field this seller does not take: ${extra.replace(/[^\x20-\x7e]/g, '?').slice(0, 40)}. ${NEXT}`;
  if (typeof body.buyer !== 'string' || !ADDRESS.test(body.buyer)) return `buyer must be your address: 0x and 40 hex characters. ${NEXT}`;
  if (typeof body.buyerEncryptionPublicKey !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.buyerEncryptionPublicKey) || Buffer.from(body.buyerEncryptionPublicKey, 'base64url').length !== 32) return `buyerEncryptionPublicKey must be your x25519 public key, 43 characters of base64url. ${NEXT}`;
  if (body.buyerPaymentAddress !== undefined && (typeof body.buyerPaymentAddress !== 'string' || !ADDRESS.test(body.buyerPaymentAddress))) return `buyerPaymentAddress must be an address, or left out for the buyer's own. ${NEXT}`;
  if (body.options !== undefined && (body.options === null || typeof body.options !== 'object' || Array.isArray(body.options) || Object.keys(body.options).length > 0)) return `this seller takes no options: leave them out. ${NEXT}`;
  if (body.disclosure !== undefined && body.disclosure !== 'public' && body.disclosure !== 'private') return `disclosure must be "private" or "public", or left out for public. ${NEXT}`;
  const scope = scopeOf(body.scope);
  if (typeof scope === 'string') return `${scope} ${NEXT}`;
  return {
    buyer: body.buyer.toLowerCase(),
    buyerEncryptionPublicKey: body.buyerEncryptionPublicKey,
    ...(body.buyerPaymentAddress === undefined ? {} : { buyerPaymentAddress: body.buyerPaymentAddress.toLowerCase() }),
    scope,
    ...(body.disclosure === undefined ? {} : { disclosure: body.disclosure }),
  };
}

export async function boundedJson(request: Request): Promise<J | undefined> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > QUOTE_LIMITS.bodyBytes) return undefined;
  if (!request.body) return null;
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > QUOTE_LIMITS.bodyBytes) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    parts.push(value);
  }
  try {
    return JSON.parse(new TextDecoder().decode(Buffer.concat(parts)));
  } catch {
    return null;
  }
}

export interface Quoted {
  id: string;
  path: string;
  price: string;
  scopeOf: (s: J) => QuoteRequest['scope'] | string;
  terms: (scope: J) => { deliverable: J; checks: J[] };
  work: (scope: J) => string;
  defaults: () => J;
}

export const SQUARES: Quoted = { id: QUOTE_ID, path: '', price: QUOTE_PRICE_UNITS, scopeOf: squaresScope, terms: quoteTerms, work: quoteWork, defaults: quoteDefaults };
export const PROTOCOLS: Quoted = { id: PROTOCOLS_ID, path: PROTOCOLS_PATH, price: PROTOCOLS_PRICE_UNITS, scopeOf: emptyScope, terms: protocolsTerms, work: protocolsWork, defaults: protocolsDefaults };
export const quotedOf = (id: string | undefined): Quoted => (id === PROTOCOLS_ID ? PROTOCOLS : SQUARES);
