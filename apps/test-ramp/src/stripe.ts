import { createHmac, timingSafeEqual } from 'node:crypto';

export interface CheckoutSession {
  id: string;
  url: string;
}

export interface CompletedSession {
  id: string;
  livemode: boolean;
  paymentStatus: string;
  currency: string;
  amountTotal: bigint;
  vault: string;
  paymentIntent?: string;
  bankFailed?: boolean;
}

const API = 'https://api.stripe.com/v1';

function requireTestKey(secretKey: string): void {
  if (!secretKey.startsWith('sk_test_')) throw new Error('refusing: not a Stripe test key');
}

async function post(fetchFn: typeof fetch, secretKey: string, path: string, body: URLSearchParams, idempotencyKey?: string): Promise<Record<string, unknown>> {
  requireTestKey(secretKey);
  const headers: Record<string, string> = { authorization: `Bearer ${secretKey}`, 'content-type': 'application/x-www-form-urlencoded' };
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  const res = await fetchFn(`${API}${path}`, { method: 'POST', headers, body });
  const json = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    const e = (json['error'] ?? {}) as Record<string, unknown>;
    const why = [e['code'], e['param'], e['message']].filter((x) => typeof x === 'string' && x.length > 0).join(' · ');
    throw new Error(`Stripe refused ${path}: HTTP ${res.status}${why ? `: ${why}` : ''}`);
  }
  if (json['livemode'] === true) throw new Error('refusing: Stripe returned a live-mode object');
  return json;
}

export async function createCheckoutSession(
  fetchFn: typeof fetch,
  secretKey: string,
  input: { vault: string; cents: bigint; successUrl: string; cancelUrl: string; methods?: string[] },
): Promise<CheckoutSession> {
  const methods = input.methods && input.methods.length > 0 ? input.methods : ['us_bank_account', 'card'];
  const body = new URLSearchParams({
    mode: 'payment',
    success_url: input.successUrl,
    cancel_url: input.cancelUrl,
    submit_type: 'pay',
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': 'usd',
    'line_items[0][price_data][unit_amount]': input.cents.toString(),
    'line_items[0][price_data][product_data][name]': 'Crow Vault deposit (test network)',
    'metadata[vault]': input.vault,
    'payment_intent_data[metadata][vault]': input.vault,
  });
  methods.forEach((m, i) => body.set(`allowed_payment_method_types[${i}]`, m));
  if (methods.includes('us_bank_account')) body.set('payment_method_options[us_bank_account][verification_method]', 'instant');
  const json = await post(fetchFn, secretKey, '/checkout/sessions', body);
  return { id: String(json['id']), url: String(json['url']) };
}

export async function refund(fetchFn: typeof fetch, secretKey: string, input: { paymentIntent: string; cents: bigint; key: string }): Promise<string> {
  const body = new URLSearchParams({ payment_intent: input.paymentIntent, amount: input.cents.toString() });
  const json = await post(fetchFn, secretKey, '/refunds', body, input.key);
  return String(json['id']);
}

export function verifyWebhook(payload: string, header: string, secret: string, nowSec: number, toleranceSec = 300): unknown {
  const parts = new Map<string, string[]>();
  for (const item of header.split(',')) {
    const [k, v] = item.split('=', 2);
    if (!k || !v) continue;
    parts.set(k, [...(parts.get(k) ?? []), v]);
  }
  const t = parts.get('t')?.[0];
  const sigs = parts.get('v1') ?? [];
  if (!t || !/^[0-9]+$/.test(t) || sigs.length === 0) throw new Error('webhook: malformed Stripe-Signature header');
  if (Math.abs(nowSec - Number(t)) > toleranceSec) throw new Error('webhook: timestamp outside tolerance');
  const expected = createHmac('sha256', secret).update(`${t}.${payload}`).digest();
  const ok = sigs.some((s) => {
    const got = Buffer.from(s, 'hex');
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
  if (!ok) throw new Error('webhook: signature does not match');
  return JSON.parse(payload);
}

const SESSION_EVENTS = new Set(['checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.async_payment_failed']);

export function completedSession(event: unknown): CompletedSession | null {
  const e = event as { type?: string; livemode?: boolean; data?: { object?: Record<string, unknown> } };
  if (!e.type || !SESSION_EVENTS.has(e.type)) return null;
  const o = e.data?.object ?? {};
  const metadata = (o['metadata'] ?? {}) as Record<string, unknown>;
  const amount = o['amount_total'];
  if (typeof o['id'] !== 'string' || typeof amount !== 'number' || !Number.isSafeInteger(amount)) throw new Error('webhook: session is missing id or amount_total');
  const out: CompletedSession = {
    id: o['id'],
    livemode: e.livemode !== false || o['livemode'] !== false,
    paymentStatus: String(o['payment_status']),
    currency: String(o['currency']),
    amountTotal: BigInt(amount),
    vault: String(metadata['vault'] ?? ''),
  };
  if (typeof o['payment_intent'] === 'string') out.paymentIntent = o['payment_intent'];
  if (e.type === 'checkout.session.async_payment_failed') out.bankFailed = true;
  return out;
}
