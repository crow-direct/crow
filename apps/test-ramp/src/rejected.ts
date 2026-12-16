import { encodeAbiParameters, encodeFunctionData, parseAbi, recoverTypedDataAddress, type Address, type Hex } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { Agent } from '../../../examples/agent.ts';
import { commitmentIdOf, isProjection, latestDelivery, typedOf, type Domain } from '../../../examples/verify.ts';
import { exactUsd } from './money.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const APPROVAL_MARGIN_S = 60;
const KEY_FAILED = 'intake refused the delivery: buyer_key_mismatch';
const ID = /^0x[0-9a-f]{64}$/;
const SIGNATURE = /^0x[0-9a-fA-F]{130}$/;
const UNITS = /^[1-9][0-9]{0,29}$/;

const MODULE_ABI = parseAbi([
  'struct EarlyAccept { uint8 attempt; bytes32 deliveryHash; bool afterReject; bytes32 nonce; uint64 expiresAt; bytes signature; }',
  'struct Payout { address to; uint256 amount; }',
  'struct Mutual { bool hasDelivery; bytes32 deliveryHash; Payout[] payouts; bool releaseKey; bool afterReject; bytes32 nonce; uint64 expiresAt; bytes buyerSignature; bytes sellerSignature; }',
  'function approveAccept(bytes32 id, address buyer, EarlyAccept m)',
  'function approveMutual(bytes32 id, address buyer, Mutual m)',
  'function principalAcceptMessage(bytes32 id, address buyer, EarlyAccept m) view',
  'function principalMutualMessage(bytes32 id, address buyer, Mutual m) view',
]);

export interface RejectedAsk {
  kind: 'pay' | 'split';
  vault: Address;
  deal: Hex;
  nonce: Hex;
  until: number;
  agentSignature: Hex;
  toSeller?: bigint;
  sellerSignature?: Hex;
}

export interface RejectedView {
  kind: 'pay' | 'split';
  ordered: string;
  reasons: string[];
  opens: 'yes' | 'key-failed' | 'unknown';
  price: string;
  fee: string;
  toSeller: string;
  toVault: string;
  decideBy: number;
  returnsAt: number;
}

export interface Relay {
  path: string;
  body: J;
  until: number;
}

export interface RejectedDeal {
  view: RejectedView;
  agent: Address;
  approval: Hex;
  relay: Relay;
  toSeller: bigint;
}

export interface RejectedReads {
  operators: string[];
  domain: Domain;
  module: Address;
  token: Address;
  openDeal(vault: Address, deal: Hex): Promise<{ grant: bigint; module: Address }>;
  signsFor(vault: Address, who: Address, grant: bigint): Promise<boolean>;
  fetchAgent?: Agent;
}

export function rejectedAsk(params: URLSearchParams, kind: 'pay' | 'split', vault: Address): RejectedAsk {
  const deal = (params.get('deal') ?? '').toLowerCase();
  const nonce = (params.get('nonce') ?? '').toLowerCase();
  const until = params.get('until') ?? '';
  const agentSignature = params.get('agentSig') ?? '';
  if (!ID.test(deal) || !ID.test(nonce) || !/^[0-9]{10}$/.test(until) || !SIGNATURE.test(agentSignature)) throw new RangeError('This request is not complete. Ask your agent for a new one.');
  const ask: RejectedAsk = { kind, vault, deal: deal as Hex, nonce: nonce as Hex, until: Number(until), agentSignature: agentSignature as Hex };
  if (kind === 'pay') return ask;
  const toSeller = params.get('toSeller') ?? '';
  const sellerSignature = params.get('sellerSig') ?? '';
  if (!UNITS.test(toSeller) || !SIGNATURE.test(sellerSignature)) throw new RangeError('A split needs the amount and the seller\'s signature. Ask your agent for a new request.');
  return { ...ask, toSeller: BigInt(toSeller), sellerSignature: sellerSignature as Hex };
}

const plain = (x: unknown, max: number): string => {
  const t = String(x ?? '').normalize('NFKC').replace(/[\p{Cf}\p{Cc}\p{Co}\p{Cs}]/gu, ' ').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trim()}…` : t;
};

const CHECK_WORDS: Record<string, string> = {
  row_count_range: 'It has the wrong number of rows.',
  csv_columns_exact: 'It does not have the columns that were ordered.',
  unique_key: 'It has duplicate entries where each one had to be different.',
  hidden_characters_max: 'It contains hidden characters.',
  regex: 'Its text does not follow the pattern that was ordered.',
  json_schema: 'It is not in the format that was ordered.',
};

export function reasonsInWords(records: J[], terms: J): { reasons: string[]; opens: RejectedView['opens'] } {
  const said = [...new Set(records.filter((r) => r.aggregate?.decision === 'reject').flatMap((r) => (Array.isArray(r.aggregate.reasons) ? r.aggregate.reasons.map(String) : [])))] as string[];
  if (said.includes(KEY_FAILED)) return { reasons: ['The seller\'s key did not pass its check.'], opens: 'key-failed' };
  const checks: J[] = Array.isArray(terms.acceptance?.deterministicChecks) ? terms.acceptance.deterministicChecks : [];
  const reasons: string[] = [];
  for (const line of said) {
    const failed = /^required deterministic check failed: (.+)$/.exec(line);
    const judges = /^([0-9]+) of ([0-9]+) valid verdicts fail$/.exec(line);
    if (failed) for (const id of failed[1]!.split(', ')) reasons.push(CHECK_WORDS[String(checks.find((c) => c.id === id)?.type)] ?? `It failed a required check: “${plain(id, 40)}”.`);
    else if (judges) reasons.push(`${judges[1]} of ${judges[2]} judges found that it is not what was ordered.`);
  }
  return reasons.length ? { reasons: [...new Set(reasons)].slice(0, 5), opens: 'yes' } : { reasons: [], opens: 'unknown' };
}

export async function readRejected(ask: RejectedAsk, r: RejectedReads, nowS = Math.floor(Date.now() / 1000)): Promise<RejectedDeal> {
  const lc = (x: unknown): string => String(x ?? '').toLowerCase();
  const reader = r.fetchAgent ?? new Agent(r.operators, generatePrivateKey(), crypto.getRandomValues(new Uint8Array(32)), r.domain);
  const open = await r.openDeal(ask.vault, ask.deal);
  if (lc(open.module) !== lc(r.module)) throw new RangeError('This vault has no purchase like that under way. The money may already be back in your vault.');
  const state = await reader.trusted(`/v1/commitments/${ask.deal}`, (x) => ({ escrowState: x.escrowState, endsAt: x.deadlines?.rejectGraceEndsAt ?? null }));
  if (state.escrowState !== 'Rejected') throw new RangeError(state.escrowState === 'Refunded' ? 'The money is already back in your vault. There is nothing to decide.' : 'This work is not waiting on a rejection, so there is nothing to decide here.');
  const returnsAt = Math.floor(Date.parse(String(state.endsAt)) / 1000);
  if (!Number.isFinite(returnsAt)) throw new RangeError('Crow cannot read yet when the money comes back. Try again in a minute.');
  if (ask.until > returnsAt || ask.until <= nowS + APPROVAL_MARGIN_S) throw new RangeError('The time to decide is over, or too short. The money comes back to your vault by itself.');

  const served = await reader.trusted(`/v1/commitments/${ask.deal}/terms`);
  if (isProjection(served)) throw new RangeError('This purchase is private, so Crow cannot show you what was ordered. You cannot pay for it here. The money comes back to your vault by itself.');
  const { id: _id, signatures: _signatures, ...terms } = served as J; // eslint-disable-line @typescript-eslint/no-unused-vars
  if (lc(commitmentIdOf(terms)) !== ask.deal) throw new RangeError('The details of this purchase do not match it. Nothing can be paid here.');
  if (lc(terms.buyer) !== lc(ask.vault) || lc(terms.buyerPaymentAddress) !== lc(ask.vault) || lc(terms.price.token) !== lc(r.token)) throw new RangeError('This purchase was not paid from your vault.');
  const posted = await reader.trusted(`/v1/commitments/${ask.deal}/events?limit=200`, (x) => latestDelivery(x.items));
  if (!posted || !ID.test(lc(posted.deliveryHash))) throw new RangeError('Crow cannot read the delivery for this purchase yet. Try again in a minute.');
  const deliveryHash = lc(posted.deliveryHash) as Hex;

  const price = BigInt(terms.price.amount);
  const toSeller = ask.kind === 'pay' ? price : ask.toSeller!;
  if (ask.kind === 'split' && toSeller >= price) throw new RangeError('A split must leave part of the price for you. Ask your agent for a new request.');
  const expiresAt = new Date(ask.until * 1000).toISOString().replace('.000Z', 'Z');
  const amount = (n: bigint): J => ({ token: terms.price.token, amount: n.toString() });
  const message: J = ask.kind === 'pay'
    ? { type: 'EarlyAccept', commitmentId: ask.deal, buyer: lc(ask.vault), attempt: Number(posted.attempt), deliveryHash, afterReject: true, nonce: ask.nonce, expiresAt }
    : { type: 'MutualSettlement', commitmentId: ask.deal, deliveryHash, payouts: [{ to: terms.sellerPayoutAddress, amount: amount(toSeller) }, { to: terms.buyerPaymentAddress, amount: amount(price - toSeller) }], releaseKey: true, afterReject: true, nonce: ask.nonce, expiresAt };
  const typed = typedOf(message.type, message, r.domain);
  const agent = await recoverTypedDataAddress({ ...typed, signature: ask.agentSignature });
  if (!(await r.signsFor(ask.vault, agent, open.grant))) throw new RangeError('Your agent is paused, or this request is not from the agent that bought this. If you paused it, let it spend again first, then ask it for a new request.');
  if (ask.kind === 'split') {
    const seller = await recoverTypedDataAddress({ ...typed, signature: ask.sellerSignature! }).catch(() => null);
    if (lc(seller) !== lc(terms.seller)) throw new RangeError('The seller has not agreed to this split. Ask your agent to get the seller\'s agreement first.');
  }

  const until = BigInt(ask.until);
  const empty = '0x' as Hex;
  const accept = { attempt: Number(posted.attempt), deliveryHash, afterReject: true, nonce: ask.nonce, expiresAt: until, signature: empty };
  const mutual = { hasDelivery: true, deliveryHash, payouts: ask.kind === 'pay' ? [] : message.payouts.map((p: J) => ({ to: p.to as Address, amount: BigInt(p.amount.amount) })), releaseKey: true, afterReject: true, nonce: ask.nonce, expiresAt: until, buyerSignature: empty, sellerSignature: empty };
  const approval = ask.kind === 'pay'
    ? encodeFunctionData({ abi: MODULE_ABI, functionName: 'approveAccept', args: [ask.deal, ask.vault, accept] })
    : encodeFunctionData({ abi: MODULE_ABI, functionName: 'approveMutual', args: [ask.deal, ask.vault, mutual] });
  const view = ask.kind === 'pay'
    ? encodeFunctionData({ abi: MODULE_ABI, functionName: 'principalAcceptMessage', args: [ask.deal, ask.vault, accept] })
    : encodeFunctionData({ abi: MODULE_ABI, functionName: 'principalMutualMessage', args: [ask.deal, ask.vault, mutual] });
  const signature = encodeAbiParameters([{ type: 'address' }, { type: 'bytes' }, { type: 'bytes' }], [r.module, view, ask.agentSignature]);

  const judged = reasonsInWords(await reader.signedRecords(ask.deal, terms, deliveryHash).catch(() => []), terms);
  return {
    agent,
    approval,
    toSeller,
    relay: { until: ask.until, path: `/v1/commitments/${ask.deal}/${ask.kind === 'pay' ? 'accept' : 'settlements'}`, body: ask.kind === 'pay' ? { ...message, signature } : { ...message, buyerSignature: signature, sellerSignature: ask.sellerSignature } },
    view: {
      kind: ask.kind, ordered: plain(terms.deliverable?.description, 240), reasons: judged.reasons, opens: judged.opens,
      price: exactUsd(price), fee: exactUsd(BigInt(terms.adjudication.fee.amount)), toSeller: exactUsd(toSeller), toVault: exactUsd(price - toSeller),
      decideBy: ask.until, returnsAt,
    },
  };
}

export async function sendRelay(relay: Relay, operators: string[], idempotencyKey: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  for (const api of operators) {
    try {
      const res = await fetchImpl(`${api}${relay.path}`, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey }, body: JSON.stringify(relay.body), signal: AbortSignal.timeout(90_000) });
      if (res.ok) return true;
      console.error(new Date().toISOString(), 'approved payment not taken by', new URL(api).host, res.status, (await res.text()).slice(0, 300));
    } catch (e) {
      console.error(new Date().toISOString(), 'approved payment not sent to', new URL(api).host, e instanceof Error ? e.message : String(e));
    }
  }
  return false;
}
