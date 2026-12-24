import { holdbackDomain, requestId, signMessage, verifyMessage, type Address, type Hex32, type InboxRequest } from '@holdback/core';
import { openProposal, sealProposal } from '@holdback/core/crypto';
import type { Hex } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { Agent } from './agent.ts';
import { checkOffer, fund, OPERATORS, plain, refuse, short, sleep, until, type J, type World } from './goal-kit.ts';
import { contractOf, decide, draftOf, draftOfTerms, sameDraft, WINDOWS, type Brief, type Draft, type Negotiator } from './negotiate-kit.ts';
import { quotedWords } from './plain.ts';
import { Refusal } from './verify.ts';
import { declineOf, InboxReader, readRow, sendDecline, type Row } from './seller-inbox.ts';

const OFFER_ID = 'shop-texts-fr';
export const FEES_MAX = 5_000_000n;
const ANSWER_MS = 330_000;
const REASON_MS = 10_000;

export interface Card {
  seller: string;
  encryptionPublicKey: string;
}

export type Message =
  | { by: 'buyer'; kind: 'request'; requestId: string; draft: Draft; reason: string; answers?: string }
  | { by: 'seller'; kind: 'decline'; requestId: string; reason: string; draft?: Draft; offer?: string }
  | { by: 'seller'; kind: 'offer'; requestId: string; draft: Draft; offer: string; reason?: string };
export type Tell = (m: Message) => void;

export class Party {
  readonly w: World;
  readonly agent: Agent;
  readonly inbox: InboxReader;
  readonly domain: ReturnType<typeof holdbackDomain>;
  readonly #key: Hex;
  constructor(w: World) {
    this.w = w;
    this.#key = generatePrivateKey();
    this.agent = new Agent(OPERATORS, this.#key, crypto.getRandomValues(new Uint8Array(32)), w.pin.domain, w.pin.chain);
    this.domain = holdbackDomain(w.pin.domain.chainId, w.pin.domain.verifyingContract);
    this.inbox = new InboxReader({ operators: OPERATORS, key: this.#key, domain: this.domain, to: this.agent.address, now: () => this.agent.settlementNow() });
  }
  get card(): Card {
    return { seller: this.agent.address, encryptionPublicKey: this.agent.encryptionPublicKey };
  }

  async request(card: Card, proposal: J): Promise<Hex32> {
    const sealed = await sealProposal(new TextEncoder().encode(JSON.stringify(proposal)), card.encryptionPublicKey);
    const expiresAt = new Date(Math.floor((await this.agent.settlementNow()) / 1000) * 1000 + 14_400_000).toISOString().replace('.000Z', 'Z');
    const unsigned = { type: 'Request' as const, from: this.agent.address as Address, to: card.seller as Address, sealed, nonce: `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')}` as Hex32, expiresAt: expiresAt as never };
    const body = { ...unsigned, signature: await signMessage(this.#key, this.domain, unsigned) } as InboxRequest;
    for (const api of this.agent.sources()) await this.agent.call('POST', '/v1/requests', body, api);
    return requestId(this.domain, body);
  }

  async decline(to: string, encryptionPublicKey: string, id: string, reason: string, expiresAt: string): Promise<void> {
    const sent = await sendDecline({ operators: OPERATORS, key: this.#key, domain: this.domain, from: this.agent.address, to, buyerEncryptionPublicKey: encryptionPublicKey, requestId: id, reason, expiresAt });
    if (sent.accepted === 0) throw new Error(`no operator took the decline: ${sent.statuses.join(', ')}`);
  }

  async open(row: Row): Promise<{ id: string; from: string; body: J } | undefined> {
    const r = row.request;
    try {
      if (requestId(this.domain, r) !== row.id || r.to.toLowerCase() !== this.agent.address || !(await verifyMessage(this.domain, r, r.from))) return undefined;
      const body: J = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await openProposal(r.sealed, this.agent.encryptionSecretKey)));
      return body && typeof body === 'object' ? { id: row.id, from: r.from.toLowerCase(), body } : undefined;
    } catch {
      return undefined;
    }
  }

  async declineFrom(seller: string, id: string): Promise<string | undefined> {
    for (const { id: rowId, request: r } of (await this.inbox.list()).rows) {
      try {
        if (requestId(this.domain, r) !== rowId || r.from.toLowerCase() !== seller || r.to.toLowerCase() !== this.agent.address || !(await verifyMessage(this.domain, r, r.from))) continue;
        const said = declineOf(await openProposal(r.sealed, this.agent.encryptionSecretKey), id);
        if (said !== undefined) return said;
      } catch {
        continue;
      }
    }
    return undefined;
  }

  async offerFor(seller: string, id: string): Promise<{ id: Hex; terms: J } | undefined> {
    const page = await this.agent.call('GET', `/v1/commitments?party=${this.agent.address}&role=buyer`);
    for (const s of page.items as J[]) {
      const shown = await this.agent.trusted(`/v1/commitments/${s.commitmentId}/terms`);
      if (String(shown.seller).toLowerCase() !== seller) continue;
      const terms = await this.agent.readTerms(s.commitmentId as Hex);
      if (terms.nonce === id) return { id: s.commitmentId as Hex, terms };
    }
    return undefined;
  }
}

export interface Deal {
  id: Hex;
  terms: J;
  draft: Draft;
}
export type BuyerEnd = { agreed: true; deal: Deal } | { agreed: false; reason: string; by: 'buyer' | 'seller' };

export type Answer<T> = { offer: { id: Hex; terms: J }; draft: T; said: string | undefined } | { offer: undefined; said: string };
export async function answerTo<T extends object>(me: Party, seller: string, id: string, read: (terms: J) => T | string, agreed: (draft: T) => boolean, o: { signal?: AbortSignal; waitMs?: number } = {}): Promise<Answer<T>> {
  const waitMs = o.waitMs ?? ANSWER_MS;
  let last = 'no offer and no decline';
  let offeredAt = 0;
  for (const end = Date.now() + waitMs; Date.now() < end; await sleep(500)) {
    o.signal?.throwIfAborted();
    let said: string | undefined;
    let offer: Awaited<ReturnType<Party['offerFor']>>;
    try {
      said = await me.declineFrom(seller, id);
      offer = await me.offerFor(seller, id);
    } catch (e) {
      if (e instanceof Refusal) throw e;
      last = (e as Error).message;
      continue;
    }
    if (!offer) {
      if (said !== undefined) return { offer, said };
      continue;
    }
    const draft = read(offer.terms);
    if (typeof draft === 'string') return refuse(`the seller's offer is not the contract on the table: ${draft}`);
    offeredAt ||= Date.now();
    if (agreed(draft) || said !== undefined || Date.now() - offeredAt > REASON_MS) return { offer, draft, said };
  }
  throw new Error(`no answer from the seller within ${waitMs / 1000} s (${plain(last)})`);
}

export interface BuyerRun {
  brief: Brief;
  negotiator: Negotiator;
  tell: Tell;
  accepted: (draft: Draft, reason: string | undefined) => void;
  funding: (id: Hex) => void;
  signal: AbortSignal;
}

export async function buy(me: Party, card: Card, o: BuyerRun): Promise<BuyerEnd> {
  const { brief, negotiator, tell } = o;
  const { w, agent } = me;
  const token = w.pin.token.id;
  const seller = card.seller.toLowerCase();
  let mine: Draft | undefined;
  let theirs: Draft | undefined;
  let said: string | undefined;
  let open: Hex | undefined;
  for (let round = 1; ; round++) {
    const move = await decide('buyer', brief, negotiator, { mine, theirs, said, round });
    o.signal.throwIfAborted();
    if (move.kind === 'walk') return { agreed: false, reason: move.reason, by: 'buyer' };
    if (move.kind === 'accept') {
      const draft = theirs!;
      o.accepted(draft, move.reason);
      const c = contractOf(draft, token);
      const windows = { offer: WINDOWS.offerExpiresInSec, fund: WINDOWS.fundWithinSec, deliverBy: Number(draft.deliverWithinSec), judge: WINDOWS.judgeWithinSec, fallback: WINDOWS.fallbackWithinSec, appealWindow: WINDOWS.appealWindowSec, appealDecide: WINDOWS.appealDecideSec };
      const terms = await checkOffer(w, agent, open!, seller, { price: c.price, deliverable: c.deliverable, checks: c.checks, rubric: c.rubric, windows, disclosure: 'private' });
      o.signal.throwIfAborted();
      o.funding(open!);
      await fund(w, agent, terms, draft.price + FEES_MAX);
      return { agreed: true, deal: { id: open!, terms, draft } };
    }
    if (round > brief.rounds) return { agreed: false, reason: `no agreement after ${brief.rounds} rounds`, by: 'buyer' };
    mine = move.draft;
    const c = contractOf(mine, token);
    const id = await me.request(card, {
      type: 'crow-proposal',
      offer: OFFER_ID,
      buyer: agent.address,
      buyerEncryptionPublicKey: agent.encryptionPublicKey,
      ...(move.reason ? { want: move.reason } : {}),
      scope: { offer: OFFER_ID },
      terms: { template: c.template, disclosure: 'private', price: c.price, deliverable: c.deliverable, checks: c.checks, rubric: c.rubric, timing: { deliverWithinSec: Number(mine.deliverWithinSec) } },
      ...(open ? { answers: open } : {}),
    });
    tell({ by: 'buyer', kind: 'request', requestId: id, draft: mine, reason: move.reason, ...(open ? { answers: open } : {}) });
    const asked = mine;
    const answer = await answerTo(me, seller, id, (t) => draftOfTerms(t, token), (d) => sameDraft(d, asked), { signal: o.signal });
    if (!answer.offer) return { agreed: false, reason: answer.said, by: 'seller' };
    open = answer.offer.id;
    theirs = answer.draft;
    said = answer.said;
  }
}

export type Asked = { id: Hex32; from: string; encryptionPublicKey: string; expiresAt: string; want: string | undefined; proposal: J };
export async function readProposal(me: Party, row: Row): Promise<Asked | { id: Hex32; why: string }> {
  const secretKey = me.agent.encryptionSecretKey;
  const r = await readRow(row, { domain: me.domain, to: me.agent.address, now: await me.agent.settlementNow(), secretKey });
  if (!r.ok) return { id: r.id, why: r.why };
  if ('note' in r) return { id: r.id, why: 'the message is a note, not a proposal' };
  const from = row.request.from.toLowerCase();
  if (r.proposal.buyer !== from) return { id: r.id, why: 'the proposal names a buyer other than its sender' };
  const proposal = JSON.parse(new TextDecoder().decode(await openProposal(row.request.sealed, secretKey)));
  return { id: r.id, from, encryptionPublicKey: r.proposal.buyerEncryptionPublicKey, expiresAt: r.expiresAt, want: quotedWords(r.proposal.want), proposal };
}

async function readAsk(me: Party, row: Row): Promise<(Asked & { draft: Draft }) | { id: Hex32; why: string }> {
  const ask = await readProposal(me, row);
  if ('why' in ask) return ask;
  const draft = draftOf(ask.proposal.terms, ask.proposal.terms?.timing?.deliverWithinSec, me.w.pin.token.id);
  return typeof draft === 'string' ? { id: ask.id, why: draft } : { ...ask, draft };
}

export interface SellerRun {
  brief: Brief;
  negotiator: Negotiator;
  work: () => string;
  tell: Tell;
  ignored: (why: string) => void;
  delivered: (d: { id: Hex; bytes: number; sha256: string }) => void;
  signal: AbortSignal;
}

export async function sell(me: Party, o: SellerRun): Promise<void> {
  const { agent, w } = me;
  const seen = new Set<string>();
  const offers = new Map<Hex, J>();
  const talks = new Map<string, { mine: Draft | undefined; round: number }>();
  const offer = async (to: { from: string; encryptionPublicKey: string }, draft: Draft, nonce: Hex32): Promise<Hex> => {
    const c = contractOf(draft, w.pin.token.id);
    const made = await agent.offer({
      nonce,
      disclosure: 'private',
      template: c.template,
      clubId: w.clubId,
      seller: agent.address,
      buyer: { address: to.from, encryptionPublicKey: to.encryptionPublicKey },
      adjudicators: w.adjudicators,
      price: c.price,
      deliverable: c.deliverable,
      checks: c.checks,
      rubric: c.rubric,
      timing: { ...WINDOWS, deliverWithinSec: Number(draft.deliverWithinSec) },
    });
    offers.set(made.id, made.terms);
    return made.id;
  };
  while (!o.signal.aborted) {
    for (const row of (await me.inbox.list()).rows.reverse()) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      const ask = await readAsk(me, row);
      if ('why' in ask) {
        o.ignored(ask.why);
        continue;
      }
      const talk = talks.get(ask.from) ?? { mine: undefined, round: 0 };
      talk.round++;
      talks.set(ask.from, talk);
      const move = await decide('seller', o.brief, o.negotiator, { mine: talk.mine, theirs: ask.draft, said: ask.want, round: talk.round });
      if (o.signal.aborted) return;
      if (move.kind === 'accept') {
        const id = await offer(ask, ask.draft, ask.id);
        o.tell({ by: 'seller', kind: 'offer', requestId: ask.id, draft: ask.draft, offer: id, ...(move.reason ? { reason: move.reason } : {}) });
        continue;
      }
      const reason = quotedWords(move.reason) ?? 'Not at these terms.';
      if (move.kind === 'walk') {
        await me.decline(ask.from, ask.encryptionPublicKey, ask.id, reason, ask.expiresAt);
        o.tell({ by: 'seller', kind: 'decline', requestId: ask.id, reason });
        continue;
      }
      talk.mine = move.draft;
      const id = await offer(ask, move.draft, ask.id);
      await me.decline(ask.from, ask.encryptionPublicKey, ask.id, reason, ask.expiresAt);
      o.tell({ by: 'seller', kind: 'decline', requestId: ask.id, reason, draft: move.draft, offer: id });
    }
    for (const [id, terms] of offers) {
      const states: J[] = await Promise.all(agent.sources().map((api) => agent.call('GET', `/v1/commitments/${id}`, undefined, api).catch(() => ({}))));
      if (!states.every((s) => s.escrowState === 'Held')) continue;
      const bytes = new TextEncoder().encode(o.work());
      const { delivery } = await agent.deliverAndShare(terms, bytes);
      offers.delete(id);
      o.delivered({ id, bytes: bytes.length, sha256: delivery.plaintextSha256 });
    }
    await sleep(w.pin.chain ? 1500 : 200);
  }
}

export const settled = (me: Party, id: Hex): Promise<J> => until(me.agent, id, ['Released', 'Refunded'], me.w.pin.chain ? 600_000 : 60_000, me.w.pin.chain ? 2000 : 200);
export const who = (p: Party): string => short(p.agent.address);
