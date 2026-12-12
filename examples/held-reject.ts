import { readFileSync } from 'node:fs';
import { Agent } from './agent.ts';
import { isMain } from './entry.ts';
import { pinnedAgent } from './pinned-agent.ts';
import { freshNonce, latestDelivery, Refusal, typedOf } from './verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const ID = /^0x[0-9a-fA-F]{64}$/;
const HELD = /signs the reject at (\S+?)[,.]? /;

export interface HeldView {
  commitmentId: string;
  escrowState: string;
  held: boolean;
  signsAt: string | null;
  graceEndsAt?: string;
  reasons: string[];
  keyFailed: boolean | null;
  moves: string[];
}

export const KEY_FAILED = 'the adjudicator rejected this work because the key the seller committed to you failed its check, so it may not open the work. Paying now releases that same key';
export const REASON_UNKNOWN = 'no operator serves a judgment record that the adjudicator signed for this delivery, so this tool cannot say why it was rejected. If the key failed, paying now releases a key that may not open the work';
const KEY_REASON = 'intake refused the delivery: buyer_key_mismatch';

export async function heldView(agent: Agent, id: string): Promise<HeldView> {
  const state = await agent.call('GET', `/v1/commitments/${id}`);
  const judged = ['Rejected', 'Delivered', 'Escalated'].includes(state.escrowState);
  const posted = judged ? await agent.trusted(`/v1/commitments/${id}/events?limit=200`, (x) => latestDelivery(x.items)) : null;
  const records: J[] = posted ? await agent.signedRecords(id as `0x${string}`, await agent.readTerms(id as `0x${string}`), String(posted.deliveryHash)) : [];
  const rejects = records.filter((r) => r.aggregate?.decision === 'reject');
  if (state.escrowState === 'Rejected' && !state.deadlines?.rejectGraceEndsAt) throw new Refusal('refusing: the operator is behind the chain and does not say when the grace period ends; ask another operator');
  const graceEndsAt: string | undefined = state.escrowState === 'Rejected' ? String(state.deadlines.rejectGraceEndsAt) : undefined;
  const open = state.escrowState === 'Delivered' || state.escrowState === 'Escalated';
  const held = graceEndsAt !== undefined || (open && rejects.length > 0);
  const notice = (state.notices ?? []).map(String).find((n: string) => HELD.test(n)) as string | undefined;
  const reasons: string[] = held ? [...new Set(rejects.flatMap((r) => (r.aggregate.reasons ?? []).map(String)))] as string[] : [];
  const keyFailed = !held ? false : rejects.length === 0 ? null : reasons.includes(KEY_REASON);
  const moves = !held ? [] : state.escrowState !== 'Escalated' ? ['--accept <delivery.json>', '--settle <toSellerBps>'] : ['--settle <toSellerBps>'];
  return { commitmentId: id, escrowState: state.escrowState, held, signsAt: notice ? HELD.exec(notice)![1]! : null, ...(graceEndsAt ? { graceEndsAt } : {}), reasons, keyFailed, moves };
}

export async function settlementFor(agent: Agent, id: string, toSellerBps: number, expiresAt: string, afterReject: boolean): Promise<J> {
  if (!Number.isSafeInteger(toSellerBps) || toSellerBps < 0 || toSellerBps > 10_000) throw new Refusal('refusing: toSellerBps is a whole number from 0 to 10000');
  const terms = await agent.readTerms(id as `0x${string}`);
  const posted = await agent.trusted(`/v1/commitments/${id}/events?limit=200`, (x) => latestDelivery(x.items));
  if (!posted?.deliveryHash) throw new Refusal(`refusing: no delivery is posted on ${id}`);
  const price = BigInt(terms.price.amount);
  const toSeller = (price * BigInt(toSellerBps)) / 10_000n;
  const payouts = [
    { to: terms.sellerPayoutAddress ?? terms.seller, amount: { token: terms.price.token, amount: toSeller.toString() } },
    { to: terms.buyerPaymentAddress ?? terms.buyer, amount: { token: terms.price.token, amount: (price - toSeller).toString() } },
  ].filter((p) => p.amount.amount !== '0');
  return { type: 'MutualSettlement', commitmentId: id, deliveryHash: String(posted.deliveryHash).toLowerCase(), payouts, releaseKey: toSeller > 0n, ...(terms.schemaVersion === '0.8' ? {} : { afterReject }), nonce: freshNonce(), expiresAt };
}

export async function deliveryFrom(agent: Agent, adapter: string, id: string): Promise<J> {
  const at = Math.floor(Date.now() / 1000);
  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('hex');
  const signature = await agent.account.signMessage({ message: `crow.delivery:${id}:${at}:${nonce}` });
  const url = `${adapter.replace(/\/+$/, '').replace(/\/quote$/, '')}/deals/${id}/delivery?at=${at}&nonce=${nonce}&signature=${signature}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (res.status === 404) throw new Refusal(`refusing: the seller's adapter does not share this delivery with you now (404); ask the seller for its signed delivery, or settle (--settle)`);
  if (!res.ok) throw new Refusal(`refusing: the seller's adapter answered ${res.status}; try again, or ask the seller for its signed delivery`);
  const body = (await res.json()) as J;
  if (String(body?.commitmentId).toLowerCase() !== id || !/^0x[0-9a-f]{64}$/.test(String(body?.deliveryHash))) throw new Refusal('refusing: the seller\'s adapter answered no delivery hash for this deal');
  return body;
}

export async function main(args: readonly string[], env: Record<string, string | undefined> = process.env): Promise<number> {
  const [id, flag, value] = args;
  const known = [undefined, '--accept', '--settle', '--submit'];
  if (!id || !ID.test(id) || !known.includes(flag) || (flag !== undefined && !value)) {
    console.error('usage: node examples/held-reject.ts <commitmentId> [--accept <delivery.json> | --settle <toSellerBps> | --submit <file>]');
    return 2;
  }
  const key = env['HOLDBACK_KEY'];
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) {
    console.error('HOLDBACK_KEY must be the buyer\'s signing key: 0x and 64 hex digits');
    return 2;
  }
  const enc = env['HOLDBACK_ENCRYPTION_KEY'] ? Buffer.from(env['HOLDBACK_ENCRYPTION_KEY'], 'base64url') : new Uint8Array(32);
  const operators = (env['HOLDBACK_OPERATORS'] || 'https://api.crow.direct,https://api2.crow.direct').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
  const id_ = id.toLowerCase();
  try {
    const agent = await pinnedAgent(operators, key as `0x${string}`, enc);
    const view = await heldView(agent, id_);
    if (flag === undefined) {
      console.log(JSON.stringify(view, null, 2));
      return view.held ? 0 : 3;
    }
    if (flag === '--submit') {
      const body = JSON.parse(readFileSync(value!, 'utf8'));
      if (!body.buyerSignature || !body.sellerSignature) throw new Refusal('refusing: the settlement needs both signatures, buyerSignature and sellerSignature');
      const state = await agent.call('POST', `/v1/commitments/${id_}/settlements`, body);
      console.log(JSON.stringify({ escrowState: state.escrowState }));
      return 0;
    }
    if (!view.held) throw new Refusal(`refusing: no reject is held on ${id_} (it is ${view.escrowState})`);
    if (flag === '--accept') {
      if (view.escrowState === 'Escalated') throw new Refusal('refusing: after an escalation the buyer alone cannot accept; settle with the seller instead (--settle)');
      const terms = await agent.readTerms(id_ as `0x${string}`);
      if (/^https?:\/\//.test(value!)) {
        if (view.keyFailed !== false) throw new Refusal(`refusing: ${view.keyFailed === null ? REASON_UNKNOWN : KEY_FAILED}. To check it yourself, open your own envelope (--accept <delivery.json>)`);
        const vouched = await deliveryFrom(agent, value!, id_);
        const posted = await agent.trusted(`/v1/commitments/${id_}/events?limit=200`, (x) => latestDelivery(x.items));
        if (!posted || String(posted.deliveryHash).toLowerCase() !== String(vouched.deliveryHash).toLowerCase() || Number(posted.attempt) !== Number(vouched.attempt)) {
          throw new Refusal('refusing: the delivery hash the seller\'s adapter names is not the one both operators posted');
        }
        const nonce = freshNonce();
        const prepared = await agent.call('POST', '/v1/prepare/early-accept', { commitmentId: id_, nonce });
        const state = await agent.signAndSubmit(prepared, { kind: 'early-accept', terms, nonce, deliveryHash: String(posted.deliveryHash).toLowerCase() as `0x${string}`, afterReject: view.graceEndsAt !== undefined });
        console.log(JSON.stringify({ escrowState: state.escrowState, envelopeChecked: false }));
        return 0;
      }
      if (!env['HOLDBACK_ENCRYPTION_KEY']) throw new Refusal('refusing: --accept <delivery.json> opens your own envelope first, so it needs HOLDBACK_ENCRYPTION_KEY');
      const delivery = JSON.parse(readFileSync(value!, 'utf8'));
      const state = await agent.earlyAccept(terms, delivery);
      console.log(JSON.stringify({ escrowState: state.escrowState, envelopeChecked: true }));
      return 0;
    }
    const expiresAt = view.graceEndsAt ?? view.signsAt ?? (await agent.call('GET', `/v1/commitments/${id_}`)).deadlines?.judgeBy;
    const m = await settlementFor(agent, id_, Number(value), expiresAt, view.graceEndsAt !== undefined);
    if (view.keyFailed !== false && m.releaseKey) console.error(`warning: ${view.keyFailed === null ? REASON_UNKNOWN : KEY_FAILED}. Sign only if you already hold the work, or the seller gave you its key another way.`);
    const buyerSignature = await agent.account.signTypedData(typedOf('MutualSettlement', m, agent.domain));
    console.log(JSON.stringify({ ...m, buyerSignature, sellerSignature: null }, null, 2));
    return 0;
  } catch (e) {
    if (e instanceof Refusal) {
      console.error(e.message);
      return 3;
    }
    console.error(`error: ${(e as Error).message}`);
    return 1;
  }
}

if (isMain(import.meta.url, 'held-reject')) process.exitCode = await main(process.argv.slice(2));
