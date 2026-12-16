import { encodeAbiParameters, encodeFunctionData, hashTypedData, parseAbi, recoverMessageAddress, recoverTypedDataAddress, type Address, type Hex } from 'viem';
import { commitmentIdOf, typedOf, type Domain } from '../../../examples/verify.ts';
import { exactUsd } from './money.ts';
import type { ShownHashes } from './shown-order.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const APPROVAL_MARGIN_S = 60;
export const LONGEST_APPROVAL_S = 86_400;
const ID = /^0x[0-9a-f]{64}$/;
const SIGNATURE = /^0x[0-9a-fA-F]{130}$/;
const UNITS = /^[1-9][0-9]{0,29}$/;
const ZERO = `0x${'00'.repeat(32)}` as Hex;
const STAGES = ['None', 'Held', 'Delivered', 'FallbackJudging', 'Escalated', 'Released', 'Refunded', 'Settled', 'Rejected'] as const;
export type Stage = (typeof STAGES)[number];
export const stageOf = (n: number): Stage => STAGES[n] ?? 'None';

export const PAYMENT_ABI = parseAbi([
  'struct EarlyAccept { uint8 attempt; bytes32 deliveryHash; bool afterReject; bytes32 nonce; uint64 expiresAt; bytes signature; }',
  'struct Payout { address to; uint256 amount; }',
  'struct Mutual { bool hasDelivery; bytes32 deliveryHash; Payout[] payouts; bool releaseKey; bool afterReject; bytes32 nonce; uint64 expiresAt; bytes buyerSignature; bytes sellerSignature; }',
  'function approveAccept(bytes32 id, address buyer, EarlyAccept m)',
  'function approveMutual(bytes32 id, address buyer, Mutual m)',
  'function withdrawApproval(bytes32 id, address buyer)',
  'function principalAcceptMessage(bytes32 id, address buyer, EarlyAccept m) view',
  'function principalMutualMessage(bytes32 id, address buyer, Mutual m) view',
]);

export interface PaymentAsk {
  kind: 'pay' | 'split';
  vault: Address;
  deal: Hex;
  nonce: Hex;
  until: number;
  agentSignature: Hex;
  terms: J;
  record?: { hash: Hex; signature: Hex };
  toSeller?: bigint;
  file?: boolean;
  sellerSignature?: Hex;
}

export interface PaymentView {
  kind: 'pay' | 'split';
  stage: 'waiting' | 'late' | 'judging' | 'sent-back' | 'rejected';
  price: string;
  fee: string;
  feeBack: boolean;
  toSeller: string;
  toVault: string;
  file: boolean;
  decideBy: number;
  returnsAt: number | null;
  deliverBy: number;
  live: boolean;
  check: ShownHashes;
}

export interface Relay {
  path: string;
  body: J;
}

export interface DealPayment {
  view: PaymentView;
  agent: Address;
  approval: Hex;
  digest: Hex;
  relay: Relay;
  toSeller: bigint;
}

export interface DealOnChain {
  stage: Stage;
  attempt: number;
  t1: number;
  decider: number;
  deliveryHash: Hex;
  sentBack: boolean;
  approval: Hex;
}

export interface DealReads {
  domain: Domain;
  module: Address;
  token: Address;
  open(vault: Address, deal: Hex): Promise<{ grant: bigint; module: Address; amount: bigint; top: boolean; paymentsOn: boolean }>;
  deal(vault: Address, deal: Hex): Promise<DealOnChain>;
  signsFor(vault: Address, who: Address, grant: bigint): Promise<boolean>;
}

const incomplete = (): never => { throw new RangeError('This request is not complete. Ask your agent for a new one.'); };

type Fields = { [key: string]: true | Fields };
const MONEY: Fields = { token: true, amount: true };
const TERMS_FIELDS: Fields = {
  schemaVersion: true, clubId: true, rulebookHash: true, buyer: true, seller: true, buyerPaymentAddress: true, sellerPayoutAddress: true, price: MONEY,
  prunedTerms: { deliverableHash: true, acceptanceHash: true },
  adjudication: { adjudicator: true, fallbackAdjudicator: true, appealAdjudicator: true, policyId: true, fee: MONEY, registryHash: true, policyHash: true },
  timing: { offerExpiresAt: true, fundBy: true, deliverBy: true, judgeBy: true, fallbackBy: true, appealWindowSec: true, appealDecideSec: true, rejectGraceSec: true, maxSubmissions: true },
  settlement: { mode: true, token: true, release: true }, remedy: { onReject: true }, disclosure: { level: true }, buyerEncryptionPublicKey: true, nonce: true, createdAt: true,
};
export function onlyKnown(x: J, fields: Fields): boolean {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return false;
  return Object.keys(x).length === Object.keys(fields).length && Object.entries(fields).every(([k, f]) => (f === true ? ['string', 'number'].includes(typeof x[k]) : onlyKnown(x[k], f)));
}

export function paymentAsk(params: URLSearchParams, kind: 'pay' | 'split', vault: Address): PaymentAsk {
  const deal = (params.get('deal') ?? '').toLowerCase();
  const nonce = (params.get('nonce') ?? '').toLowerCase();
  const until = params.get('until') ?? '';
  const agentSignature = params.get('agentSig') ?? '';
  if (!ID.test(deal) || !ID.test(nonce) || !/^[0-9]{10}$/.test(until) || !SIGNATURE.test(agentSignature)) incomplete();
  let terms: J;
  try {
    terms = JSON.parse(Buffer.from(params.get('terms') ?? '', 'base64url').toString('utf8'));
  } catch {
    incomplete();
  }
  if (!onlyKnown(terms, TERMS_FIELDS)) incomplete();
  const ask: PaymentAsk = { kind, vault, deal: deal as Hex, nonce: nonce as Hex, until: Number(until), agentSignature: agentSignature as Hex, terms };
  const recordHash = (params.get('record') ?? '').toLowerCase(), recordSignature = params.get('recordSig') ?? '';
  if (recordHash || recordSignature) {
    if (!ID.test(recordHash) || !SIGNATURE.test(recordSignature)) incomplete();
    ask.record = { hash: recordHash as Hex, signature: recordSignature as Hex };
  }
  if (kind === 'pay') return ask;
  const toSeller = params.get('toSeller') ?? '', sellerSignature = params.get('sellerSig') ?? '', file = params.get('file');
  if (!UNITS.test(toSeller) || !SIGNATURE.test(sellerSignature) || (file !== '1' && file !== '0')) throw new RangeError("A split needs the amount, whether you get the file, and the seller's signature. Ask your agent for a new request.");
  return { ...ask, toSeller: BigInt(toSeller), file: file === '1', sellerSignature: sellerSignature as Hex };
}

export async function readPayment(ask: PaymentAsk, r: DealReads, nowS = Math.floor(Date.now() / 1000)): Promise<DealPayment> {
  const lc = (x: unknown): string => String(x ?? '').toLowerCase();
  const seconds = (x: unknown): number => Math.floor(Date.parse(String(x)) / 1000);
  const open = await r.open(ask.vault, ask.deal);
  if (lc(open.module) !== lc(r.module)) throw new RangeError('This vault has no purchase like that under way. The money may already be back in your vault.');
  if (!open.top) throw new RangeError('Your agent bought this from a smaller vault of its own, so it cannot be paid for here.');
  if (!open.paymentsOn) throw new RangeError('You turned off payments for this vault, so nothing can be paid from here. The money comes back to your vault if the work is not accepted.');

  const terms = ask.terms;
  let id = '';
  try { id = lc(commitmentIdOf(terms)); } catch { id = ''; }
  if (id !== ask.deal) throw new RangeError('The details of this purchase do not match it. Nothing can be paid here.');
  if (lc(terms.buyer) !== lc(ask.vault) || lc(terms.buyerPaymentAddress) !== lc(ask.vault) || lc(terms.price.token) !== lc(r.token)) throw new RangeError('This purchase was not paid from your vault.');
  const price = BigInt(terms.price.amount), fee = BigInt(terms.adjudication.fee.amount);
  if (price + fee !== open.amount) throw new RangeError('The details of this purchase do not match it. Nothing can be paid here.');

  const now = await r.deal(ask.vault, ask.deal);
  const rejected = now.stage === 'Rejected';
  if (now.stage === 'Refunded') throw new RangeError('The money is already back in your vault. There is nothing to decide.');
  if (now.stage === 'Released' || now.stage === 'Settled') throw new RangeError('This purchase is already finished. There is nothing to decide.');
  if (ask.kind === 'pay' && !rejected) throw new RangeError('The judges have not rejected this work, so there is nothing to decide here.');
  const returnsAt = rejected ? now.t1 + Number(terms.timing.rejectGraceSec) : null;
  if (ask.until <= nowS + APPROVAL_MARGIN_S || ask.until > nowS + LONGEST_APPROVAL_S || (returnsAt !== null && ask.until > returnsAt)) throw new RangeError('The time to decide is over, or this request is not right. If the work was rejected, the money comes back to your vault by itself.');

  const posted = now.deliveryHash !== ZERO;
  const toSeller = ask.kind === 'pay' ? price : ask.toSeller!;
  const file = ask.kind === 'pay' ? true : ask.file!;
  if (ask.kind === 'split' && toSeller >= price) throw new RangeError('A split must leave part of the price for you. Ask your agent for a new request.');
  if (file && !posted) throw new RangeError('The seller has not delivered anything yet, so a split cannot promise you the file. Ask your agent for a new request.');
  if (file && terms.settlement?.release !== 'on_decision_and_key') throw new RangeError('This seller did not set aside a key for you, so paying here cannot give you the file. Nothing can be paid here.');
  const expiresAt = new Date(ask.until * 1000).toISOString().replace('.000Z', 'Z');
  const amount = (n: bigint): J => ({ token: terms.price.token, amount: n.toString() });
  const payouts = [{ to: terms.sellerPayoutAddress as Address, amount: toSeller }, { to: terms.buyerPaymentAddress as Address, amount: price - toSeller }];
  const message: J = ask.kind === 'pay'
    ? { type: 'EarlyAccept', commitmentId: ask.deal, buyer: lc(ask.vault), attempt: now.attempt, deliveryHash: now.deliveryHash, afterReject: true, nonce: ask.nonce, expiresAt }
    : { type: 'MutualSettlement', commitmentId: ask.deal, deliveryHash: posted ? now.deliveryHash : null, payouts: payouts.map((p) => ({ to: p.to, amount: amount(p.amount) })), releaseKey: file, afterReject: rejected, nonce: ask.nonce, expiresAt };
  const typed = typedOf(message.type, message, r.domain);
  const agent = await recoverTypedDataAddress({ ...typed, signature: ask.agentSignature });
  if (!(await r.signsFor(ask.vault, agent, open.grant))) throw new RangeError('Your agent is paused or its budget has ended, or this request is not from the agent that bought this. If you paused it, let it spend again first, then ask it for a new request.');
  if (ask.kind === 'split') {
    const seller = await recoverTypedDataAddress({ ...typed, signature: ask.sellerSignature! }).catch(() => null);
    if (lc(seller) !== lc(terms.seller)) throw new RangeError("The seller has not agreed to this split. Ask your agent to get the seller's agreement first.");
  }
  const deciders = [null, terms.adjudication.adjudicator, terms.adjudication.fallbackAdjudicator, terms.adjudication.appealAdjudicator];
  let record: Hex | null = null;
  if (rejected && ask.record) {
    const by = await recoverMessageAddress({ message: { raw: ask.record.hash }, signature: ask.record.signature }).catch(() => null);
    if (by === null || lc(by) !== lc(deciders[now.decider])) throw new RangeError("The judges' reasons in this request are not theirs. Nothing can be paid here.");
    record = ask.record.hash;
  }

  const until = BigInt(ask.until), empty = '0x' as Hex;
  const accept = { attempt: now.attempt, deliveryHash: now.deliveryHash, afterReject: true, nonce: ask.nonce, expiresAt: until, signature: empty };
  const mutual = { hasDelivery: posted, deliveryHash: now.deliveryHash, payouts, releaseKey: file, afterReject: rejected, nonce: ask.nonce, expiresAt: until, buyerSignature: empty, sellerSignature: empty };
  const pay = ask.kind === 'pay';
  const approval = pay
    ? encodeFunctionData({ abi: PAYMENT_ABI, functionName: 'approveAccept', args: [ask.deal, ask.vault, accept] })
    : encodeFunctionData({ abi: PAYMENT_ABI, functionName: 'approveMutual', args: [ask.deal, ask.vault, mutual] });
  const asked = pay
    ? encodeFunctionData({ abi: PAYMENT_ABI, functionName: 'principalAcceptMessage', args: [ask.deal, ask.vault, accept] })
    : encodeFunctionData({ abi: PAYMENT_ABI, functionName: 'principalMutualMessage', args: [ask.deal, ask.vault, mutual] });
  const signature = encodeAbiParameters([{ type: 'address' }, { type: 'bytes' }, { type: 'bytes' }], [r.module, asked, ask.agentSignature]);
  const deliverBy = seconds(terms.timing.deliverBy);
  return {
    agent, approval, toSeller,
    digest: hashTypedData(typed),
    relay: { path: `/v1/commitments/${ask.deal}/${pay ? 'accept' : 'settlements'}`, body: pay ? { ...message, signature } : { ...message, buyerSignature: signature, sellerSignature: ask.sellerSignature } },
    view: {
      kind: ask.kind,
      stage: rejected ? 'rejected' : now.sentBack ? 'sent-back' : now.stage !== 'Held' ? 'judging' : nowS >= deliverBy ? 'late' : 'waiting',
      price: exactUsd(price), fee: exactUsd(fee), feeBack: !rejected, toSeller: exactUsd(toSeller), toVault: exactUsd(price - toSeller), file,
      decideBy: ask.until, returnsAt, deliverBy, live: now.approval !== ZERO,
      check: { deal: ask.deal, deliverable: lc(terms.prunedTerms.deliverableHash), acceptance: lc(terms.prunedTerms.acceptanceHash), record, deliveryHash: posted ? now.deliveryHash : null },
    },
  };
}

export type PaymentState = 'sending' | 'unseen' | 'waiting' | 'paused' | 'paid' | 'taken-back' | 'taking-back' | 'stands' | 'replaced' | 'returned' | 'settled' | 'finished' | 'ended';
export const APPROVAL_LANDS_S = 900;
export const CONFIRM_S = 30;

export interface StoredPayment {
  vault: Address;
  deal: Hex;
  agent: Address;
  grant: string;
  digest: Hex;
  relay: Relay;
  view: PaymentView;
  approvedAt: number;
  seen: boolean;
  op: Hex;
  stoppedAt?: number;
  stoppedBy?: 'take-back' | 'newer';
  withdrawn?: true;
  goneAt?: number;
}
export type SignedPayment = Omit<StoredPayment, 'op' | 'approvedAt' | 'seen'>;

export function paymentState(p: StoredPayment, now: DealOnChain, agentLive: boolean, nowS = Math.floor(Date.now() / 1000)): PaymentState {
  const live = now.approval.toLowerCase() === p.digest.toLowerCase();
  if (now.stage === 'Released') return p.view.kind === 'pay' && live ? 'paid' : 'finished';
  if (now.stage === 'Settled') return 'settled';
  if (now.stage === 'Refunded') return 'returned';
  if (!live && now.approval !== ZERO) return 'replaced';
  const takingBack = p.stoppedBy === 'take-back';
  if (!live && p.seen) return p.withdrawn || (p.goneAt !== undefined && nowS - p.goneAt >= CONFIRM_S) ? 'taken-back' : takingBack ? 'taking-back' : 'unseen';
  if (!live && nowS - p.approvedAt >= APPROVAL_LANDS_S) return 'ended';
  if (nowS >= p.view.decideBy) return 'ended';
  if ((p.view.stage !== 'rejected' && now.stage === 'Rejected') || now.deliveryHash !== (p.view.check.deliveryHash ?? ZERO)) return 'ended';
  if (p.stoppedAt !== undefined && (live || takingBack)) return !live || (takingBack && nowS * 1000 - p.stoppedAt < 60_000) ? 'taking-back' : 'stands';
  if (live && !agentLive) return 'paused';
  if (nowS - p.approvedAt < 45) return 'sending';
  return live ? 'waiting' : 'unseen';
}

export function nextSendMs(approvedAt: number, nowS = Math.floor(Date.now() / 1000)): number {
  const age = nowS - approvedAt;
  return 1000 * (age < 120 ? 20 : age < 3600 ? 60 : age < 86_400 ? 300 : 3600);
}

export function stateWithout(now: DealOnChain): PaymentState | 'live' {
  if (now.stage === 'Released' || now.stage === 'Settled') return 'finished';
  if (now.stage === 'Refunded') return 'returned';
  return now.approval === ZERO ? 'taken-back' : 'live';
}

export async function settledAsApproved(p: StoredPayment, operators: string[], fetchImpl: typeof fetch = fetch): Promise<boolean> {
  if (p.view.kind !== 'split') return false;
  const want = p.relay.body.payouts as Array<{ to: string; amount: { amount: string } }>;
  const key = (list: J[]): string => list.map((x) => `${String(x?.to).toLowerCase()}:${String(x?.amount?.amount)}`).sort().join();
  for (const api of operators) {
    try {
      const res = await fetchImpl(`${api}/v1/commitments/${p.deal}/events?limit=200`, { signal: AbortSignal.timeout(10_000) });
      const done = ((await res.json()) as J).items?.filter((e: J) => e.type === 'commitment.settled').at(-1)?.payload;
      if (done) return key(done.payouts) === key(want) && (done.keyReleased === true) === p.view.file;
    } catch {
      continue;
    }
  }
  return false;
}

export async function sendRelay(relay: Relay, operators: Iterable<string>, idempotencyKey: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  for (const api of operators) {
    try {
      const res = await fetchImpl(`${api}${relay.path}`, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey }, body: JSON.stringify(relay.body), signal: AbortSignal.timeout(60_000) });
      if (res.ok) return true;
      console.error(new Date().toISOString(), 'approved payment not taken by', new URL(api).host, res.status, (await res.text()).slice(0, 300));
    } catch (e) {
      console.error(new Date().toISOString(), 'approved payment not sent to', new URL(api).host, e instanceof Error ? e.message : String(e));
    }
  }
  return false;
}
