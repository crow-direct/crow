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
}

export async function createCheckoutSession(
  fetchFn: typeof fetch,
  secretKey: string,
  input: { vault: string; cents: bigint; successUrl: string; cancelUrl: string },
): Promise<CheckoutSession> {
  if (!secretKey.startsWith('sk_test_')) throw new Error('refusing: not a Stripe test key');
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
  const res = await fetchFn('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: { authorization: `Bearer ${secretKey}`, 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!res.ok) throw new Error(`Stripe refused the Checkout Session: HTTP ${res.status}`);
  const json = (await res.json()) as { id: string; url: string; livemode: boolean };
  if (json.livemode) throw new Error('refusing: Stripe returned a live-mode session');
  return { id: json.id, url: json.url };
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

export function completedSession(event: unknown): CompletedSession | null {
  const e = event as { type?: string; livemode?: boolean; data?: { object?: Record<string, unknown> } };
  if (e.type !== 'checkout.session.completed') return null;
  const o = e.data?.object ?? {};
  const metadata = (o['metadata'] ?? {}) as Record<string, unknown>;
  const amount = o['amount_total'];
  if (typeof o['id'] !== 'string' || typeof amount !== 'number' || !Number.isSafeInteger(amount)) throw new Error('webhook: session is missing id or amount_total');
  return {
    id: o['id'],
    livemode: e.livemode !== false || o['livemode'] !== false,
    paymentStatus: String(o['payment_status']),
    currency: String(o['currency']),
    amountTotal: BigInt(amount),
    vault: String(metadata['vault'] ?? ''),
  };
}
