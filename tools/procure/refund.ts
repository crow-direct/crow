import { commitmentIdOf, jcs, typedOf, type Domain } from '../../examples/verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const REFUND_MIN_LEFT_SEC = 600;
const ID = /^0x[0-9a-f]{64}$/;
const BASE = /^[1-9][0-9]{0,77}$/;
const KEY_SIGNATURE = /^0x[0-9a-fA-F]{130}$/;
const lc = (x: unknown) => String(x ?? '').toLowerCase();
const shown = (x: unknown, n = 80) => String(x ?? 'none').replace(/[^\x20-\x7e]/g, '?').slice(0, n);

export interface RefundSeen {
  commitmentId: string;
  vault: string;
  domain: Domain;
  token: string;
  operators: number;
  terms: J[];
  states: string[];
  nowMs: number;
}

export interface RefundPlan {
  message: J;
  sellerSignature: string;
  price: string;
  total: string;
  to: string;
  seller: string;
  nonce: string;
  expiresAt: string;
}

export type Recover = (typed: J, signature: string) => Promise<string>;
export type PlanResult = { ok: true; plan: RefundPlan } | { ok: false; problems: string[] };

export function planSummary(p: RefundPlan): Omit<RefundPlan, 'message' | 'sellerSignature'> {
  return { price: p.price, total: p.total, to: p.to, seller: p.seller, nonce: p.nonce, expiresAt: p.expiresAt };
}

export async function refundPlan(answer: J, seen: RefundSeen, recover: Recover): Promise<PlanResult> {
  const s = answer?.settlement;
  if (!s || typeof s !== 'object' || Array.isArray(s)) return { ok: false, problems: ["the seller's answer holds no settlement object"] };
  const p: string[] = [];
  const id = lc(seen.commitmentId);
  const vault = lc(seen.vault);
  if (lc(s.commitmentId) !== id || (answer.commitmentId !== undefined && lc(answer.commitmentId) !== id)) p.push(`deal: the settlement is for ${shown(s.commitmentId)}, not this job's deal ${id}`);
  if (s.type !== undefined && s.type !== 'MutualSettlement') p.push(`type: the message is ${shown(s.type)}, not a MutualSettlement`);
  if (s.deliveryHash !== null) p.push('delivery: the settlement names a delivery; a refund names none (deliveryHash null)');
  if (s.releaseKey !== false) p.push('key: the settlement releases a key; a refund releases none (releaseKey false)');
  if (s.afterReject !== undefined && s.afterReject !== false) p.push('reject: the settlement applies only after a reject; a refund of undelivered work does not (afterReject false)');
  if (s.buyerSignature !== null && s.buyerSignature !== undefined) p.push('buyer slot: the settlement already carries a buyer signature');
  if (typeof s.nonce !== 'string' || !ID.test(s.nonce)) p.push('nonce: the nonce is not 0x and 64 lowercase hex digits');
  const expires = typeof s.expiresAt === 'string' ? Date.parse(s.expiresAt) : NaN;
  if (!Number.isFinite(expires)) p.push(`time: expiresAt ${shown(s.expiresAt)} is not a date`);
  else if (expires - seen.nowMs < REFUND_MIN_LEFT_SEC * 1000) p.push(`time: the settlement expires at ${shown(s.expiresAt)}, less than ${REFUND_MIN_LEFT_SEC} s from now; ask the seller for a fresh one`);
  if (typeof s.sellerSignature !== 'string' || !KEY_SIGNATURE.test(s.sellerSignature)) p.push("seller slot: the seller's signature is not a key's 65-byte signature");

  const states = seen.states.map((x) => shown(x, 40));
  if (states.length !== seen.operators || states.length === 0 || states.some((x) => x !== 'Held')) p.push(`state: the operators read ${states.join(', ') || 'nothing'}, not Held at each of ${seen.operators}; a refund by agreement before any delivery needs Held`);

  if (seen.terms.length !== seen.operators || seen.terms.length === 0) return { ok: false, problems: [...p, `terms: ${seen.terms.length} of ${seen.operators} operators served the terms`] };
  if (new Set(seen.terms.map((t) => jcs(t))).size !== 1) return { ok: false, problems: [...p, 'terms: the operators serve different terms for this deal'] };
  const t = seen.terms[0];
  let termsId = '';
  try { termsId = lc(commitmentIdOf(t)); } catch { termsId = ''; }
  if (termsId !== id) return { ok: false, problems: [...p, 'terms: the served terms do not hash to this deal ID'] };
  if (lc(t.buyer) !== vault || lc(t.buyerPaymentAddress) !== vault) p.push(`buyer: the terms name buyer ${shown(t.buyer)} and payment address ${shown(t.buyerPaymentAddress)}, not the vault ${vault}`);
  const price = String(t.price?.amount ?? '');
  const fee = String(t.adjudication?.fee?.amount ?? '');
  const token = lc(seen.token);
  if (!BASE.test(price) || lc(t.price?.token) !== token || lc(t.adjudication?.fee?.token) !== token || !/^(0|[1-9][0-9]{0,77})$/.test(fee)) p.push(`terms: the price and the fee are not base units of the pinned token ${token}`);

  const payouts = Array.isArray(s.payouts) ? s.payouts : [];
  const only = payouts.length === 1 ? payouts[0] : undefined;
  if (!only) p.push(`payees: the settlement names ${payouts.length} payouts; a refund names one, the vault`);
  else {
    if (typeof only.to !== 'string' || lc(only.to) !== vault) p.push(`payee: the settlement pays ${shown(only.to)}, not the vault ${vault}`);
    if (typeof only.amount?.token !== 'string' || lc(only.amount.token) !== token) p.push(`token: the payout is in ${shown(only.amount?.token)}, not the pinned token ${token}`);
    if (typeof only.amount?.amount !== 'string' || only.amount.amount !== price) p.push(`amount: the payout is ${shown(only.amount?.amount)} base units, not the whole price ${price}`);
  }
  if (p.length) return { ok: false, problems: p };

  const message = { type: 'MutualSettlement', commitmentId: id, deliveryHash: null, payouts: [{ to: only.to, amount: { token: only.amount.token, amount: only.amount.amount } }], releaseKey: false, ...(s.afterReject === undefined ? {} : { afterReject: false }), nonce: s.nonce, expiresAt: s.expiresAt };
  let by = '';
  try { by = lc(await recover(typedOf('MutualSettlement', message, seen.domain), s.sellerSignature)); } catch { by = ''; }
  if (!/^0x[0-9a-f]{40}$/.test(by) || by !== lc(t.seller)) return { ok: false, problems: [`signer: the seller's signature recovers to ${by || 'no address'}, not the terms' seller ${lc(t.seller)}, over this settlement under the pinned domain (chain ${seen.domain.chainId}, contract ${lc(seen.domain.verifyingContract)})`] };
  return { ok: true, plan: { message, sellerSignature: s.sellerSignature, price, total: (BigInt(price) + BigInt(fee)).toString(), to: vault, seller: lc(t.seller), nonce: s.nonce, expiresAt: s.expiresAt } };
}
