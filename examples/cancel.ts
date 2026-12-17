import { keccak256, recoverTypedDataAddress, stringToBytes, type Hex } from 'viem';
import { commitmentIdOf, type Domain } from './verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const CANCEL_TTL_SEC = 300;
export const REASON_CODES = ['cannot-deliver', 'checks-cannot-pass', 'start-unknown', 'seller-withdrew'] as const;
export type ReasonCode = (typeof REASON_CODES)[number];
const ZERO32 = `0x${'0'.repeat(64)}` as Hex;

export function reasonCodeHex(code: ReasonCode | undefined): Hex | undefined {
  if (code === undefined) return undefined;
  if (!(REASON_CODES as readonly string[]).includes(code)) throw new RangeError(`the reason code is one of ${REASON_CODES.join(', ')}; a seller tool sends no free text (ADR-0073 decision 6)`);
  return `0x${Buffer.from(code, 'ascii').toString('hex').padEnd(64, '0')}` as Hex;
}

export interface CancelMessage {
  type: 'Cancel';
  commitmentId: Hex;
  seller: string;
  reasonCode?: Hex;
  nonce: Hex;
  expiresAt: string;
}

export function cancelFor(terms: J, o: { now: number; reason?: ReasonCode; ttlSec?: number; salt?: string }): CancelMessage {
  const commitmentId = commitmentIdOf(terms);
  const ttl = Math.min(o.ttlSec ?? CANCEL_TTL_SEC, CANCEL_TTL_SEC);
  const expiresAt = new Date(Math.floor(o.now / 1000) * 1000 + ttl * 1000).toISOString().replace('.000Z', 'Z');
  const reasonCode = reasonCodeHex(o.reason);
  return { type: 'Cancel', commitmentId, seller: String(terms.seller).toLowerCase(), ...(reasonCode ? { reasonCode } : {}), nonce: keccak256(stringToBytes(`cancel/${commitmentId}/${o.salt ?? o.now}`)), expiresAt };
}

const CANCEL_TYPE = ['commitmentId:bytes32', 'seller:address', 'reasonCode:bytes32', 'nonce:bytes32', 'expiresAt:uint64'].map((x) => ({ name: x.split(':')[0]!, type: x.split(':')[1]! }));

export const cancelTyped = (m: CancelMessage, domain: Domain): J => ({
  domain,
  types: { Cancel: CANCEL_TYPE },
  primaryType: 'Cancel',
  message: { commitmentId: m.commitmentId, seller: m.seller, reasonCode: m.reasonCode ?? NO_REASON, nonce: m.nonce, expiresAt: BigInt(Date.parse(m.expiresAt) / 1000) },
});

export const cancelPath = (m: { commitmentId: string }): string => `/v1/commitments/${m.commitmentId}/cancel`;

export function sellersWords(reasonCode: unknown): string {
  if (typeof reasonCode !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(reasonCode) || BigInt(reasonCode) === 0n) return 'the seller gave no reason code';
  const bytes = Buffer.from(reasonCode.slice(2), 'hex');
  const end = bytes.indexOf(0) === -1 ? bytes.length : bytes.indexOf(0);
  const text = bytes.subarray(0, end).toString('latin1');
  const known = (REASON_CODES as readonly string[]).includes(text) && bytes.subarray(end).every((b) => b === 0);
  return known ? `the seller's reason code, its own data and not ours: [${text}]` : `the seller's reason code, its own data and not ours, shown as bytes only: ${reasonCode.toLowerCase()}`;
}

export interface CancelledReading {
  refunded: true;
  cancelHash: string | null;
  reason: string;
  at: string | null;
}

export function cancelledIn(events: readonly J[]): CancelledReading | null {
  const e = [...events].reverse().find((x) => x?.type === 'settlement.cancelled');
  if (!e) return null;
  return { refunded: true, cancelHash: typeof e.payload?.cancelHash === 'string' ? e.payload.cancelHash : null, reason: sellersWords(e.payload?.reasonCode), at: typeof e.at === 'string' ? e.at : null };
}

export const NO_REASON = ZERO32;

export interface SignedCancel {
  message: CancelMessage;
  signature: Hex;
}

export interface CancelDeps {
  terms: J;
  domain: Domain;
  now: number;
  reason?: ReasonCode;
  kept?: SignedCancel;
  stateOf(): Promise<string>;
  sign(m: CancelMessage, reason: ReasonCode | undefined): Promise<SignedCancel>;
  keep(signed: SignedCancel): void;
  submit(path: string, body: J): Promise<J>;
}

export class CancelRefused extends Error {
  readonly type: 'not_held' | 'past_deliver_by' | 'bad_signature';
  constructor(type: CancelRefused['type'], detail: string) {
    super(detail);
    this.type = type;
  }
}

export const cancelLive = (s: SignedCancel | undefined, now: number): boolean => !!s && Date.parse(s.message.expiresAt) > now;

export async function cancelDeal(d: CancelDeps): Promise<{ signed: SignedCancel; state: J; again: boolean }> {
  const live = (s: SignedCancel | undefined): s is SignedCancel => !!s && Date.parse(s.message.expiresAt) > d.now + 30_000;
  if (live(d.kept)) return { signed: d.kept, state: await d.submit(cancelPath(d.kept.message), { ...d.kept.message, signature: d.kept.signature }), again: true };
  if (d.now >= Date.parse(d.terms.timing.deliverBy)) throw new CancelRefused('past_deliver_by', `deliverBy ${d.terms.timing.deliverBy} has passed: anyone may reclaim the hold now, and a cancel is refused`);
  const state = await d.stateOf();
  if (state !== 'Held') throw new CancelRefused('not_held', `every operator reads the deal ${String(state)}: a seller cancels only a Held deal with nothing delivered`);
  const want = cancelFor(d.terms, { now: d.now, ...(d.reason ? { reason: d.reason } : {}) });
  const signed = await d.sign(want, d.reason);
  const m = signed.message;
  const sameDeal = m.type === 'Cancel' && m.commitmentId.toLowerCase() === want.commitmentId.toLowerCase() && m.seller.toLowerCase() === want.seller && (m.reasonCode ?? NO_REASON).toLowerCase() === (want.reasonCode ?? NO_REASON).toLowerCase();
  const short = Date.parse(m.expiresAt) > d.now && Date.parse(m.expiresAt) <= d.now + (CANCEL_TTL_SEC + 60) * 1000;
  const by = await recoverTypedDataAddress({ ...cancelTyped(m, d.domain), signature: signed.signature }).catch(() => null);
  if (!sameDeal || !short || !by || by.toLowerCase() !== want.seller) throw new CancelRefused('bad_signature', 'the signed cancel is not the one this seller asked for, under its own key, for this deal, with a short expiry: nothing was sent');
  d.keep(signed);
  return { signed, state: await d.submit(cancelPath(m), { ...m, signature: signed.signature }), again: false };
}
