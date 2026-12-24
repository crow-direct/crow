import { holdbackDomain, readTokenHeader, requestId, signMessage, verifyMessage, type Address, type HoldbackDomain, type InboxRequest, type TokenAmount } from '@holdback/core';
import { generateEncryptionKeyPair, openProposal, sealProposal } from '@holdback/core/crypto';
import { Holdback } from '@holdback/sdk';
import { Deal, simActor, type SimActor } from '@holdback/settlement/sim';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { asOperation, holdOf, world, START, type World } from './_world.js';
import { INBOX_LIMITS, MemoryInboxStore, type InboxStore, type NewRequest, type StoredRequest } from './inbox.js';
import type { RunningOperator } from './server.js';

const DOMAIN = holdbackDomain(31337);
const ZERO32 = `0x${'00'.repeat(32)}` as const;
const LATER = '2026-11-08T09:00:00Z';
let w: World;
let n = 0;
beforeEach(async () => {
  w = await world();
});
afterEach(async () => w.close());

const nonce = () => `0x${(++n).toString(16).padStart(64, '0')}` as `0x${string}`;
const sellerKeys = generateEncryptionKeyPair();

async function proposal(price: TokenAmount, buyer: Address) {
  const body = { type: 'crow-proposal', buyer, offer: 'robot-episode', price };
  return sealProposal(new TextEncoder().encode(JSON.stringify(body)), sellerKeys.publicKey);
}

async function signed(by: SimActor, to: Address, over: Partial<Omit<InboxRequest, 'signature'>> = {}, domain: HoldbackDomain = DOMAIN): Promise<InboxRequest> {
  const m: Omit<InboxRequest, 'signature'> = { type: 'Request', from: by.address, to, sealed: await proposal({ token: 'tUSD', amount: '1999000000' } as TokenAmount, by.address), nonce: nonce(), expiresAt: LATER, ...over } as Omit<InboxRequest, 'signature'>;
  return { ...m, signature: await signMessage(by.key, domain, m) } as InboxRequest;
}

async function token(viewer: SimActor, op: RunningOperator, over: Record<string, unknown> = {}): Promise<string> {
  const t = { type: 'ReadToken' as const, viewer: viewer.address, commitmentId: ZERO32, audience: op.operator.receiptSigner, nonce: nonce(), expiresAt: LATER, ...over };
  const clean = Object.fromEntries(Object.entries(t).filter(([, v]) => v !== undefined)) as typeof t;
  return readTokenHeader({ ...clean, signature: await signMessage(viewer.key, DOMAIN, clean) } as never);
}

const post = (op: RunningOperator, body: unknown, key = `k-${++n}`) =>
  fetch(`${op.url}/v1/requests`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key }, body: JSON.stringify(body) });
const list = async (op: RunningOperator, auth?: string) => fetch(`${op.url}/v1/requests`, { headers: auth ? { authorization: auth } : {} });
const items = async (op: RunningOperator, auth: string) => ((await (await list(op, auth)).json()) as { items: Array<StoredRequest & { request: InboxRequest }> }).items;

async function openStream(op: RunningOperator, auth?: string) {
  const ac = new AbortController();
  const pending = fetch(`${op.url}/v1/events?from=999999`, { signal: ac.signal, headers: auth ? { authorization: auth } : {} }).catch(() => null);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let text = '';
  const timeout = (ms: number) => new Promise<null>((res) => setTimeout(() => res(null), Math.max(0, ms)));
  const until = async (needle: string, ms = 1500): Promise<boolean> => {
    const end = Date.now() + ms;
    if (!reader) {
      const r = await Promise.race([pending, timeout(ms)]);
      if (!r?.body) return false;
      reader = r.body.getReader();
    }
    while (!text.includes(needle) && Date.now() < end) {
      const next = await Promise.race([reader.read(), timeout(end - Date.now())]);
      if (!next || next.done) break;
      text += new TextDecoder().decode(next.value);
    }
    return text.includes(needle);
  };
  return { status: async () => (await pending)?.status, until, text: () => text, close: () => ac.abort() };
}

describe('the request inbox (ADR-0057)', () => {
  it('both operators take, list and stream one signed proposal under one ID', async () => {
    const op1 = await w.operator('op-1', { inbox: new MemoryInboxStore() });
    const op2 = await w.operator('op-2', { inbox: new MemoryInboxStore() });
    const { buyer, seller } = w.cast;
    const streams = [await openStream(op1, await token(seller, op1)), await openStream(op2, await token(seller, op2))];
    const plain = await openStream(op2);
    const r = await signed(buyer, seller.address);
    const id = requestId(DOMAIN, r);
    for (const op of [op1, op2]) {
      const a = await post(op, r);
      expect(a.status).toBe(200);
      expect(await a.json()).toMatchObject({ id, retentionUntil: LATER });
    }
    for (const [i, op] of [op1, op2].entries()) {
      const got = await items(op, await token(seller, op));
      expect(got.map((x) => x.id)).toEqual([id]);
      expect(got[0]!.request).toEqual(r);
      expect(await streams[i]!.until(`"id":"${id}"`)).toBe(true);
      expect(streams[i]!.text()).toMatch(/^event: request.received\ndata: /m);
      expect(streams[i]!.text()).not.toMatch(/^id: /m);
    }
    expect(await plain.until('request.received', 300)).toBe(false);
    for (const s of [...streams, plain]) s.close();
    const opened = JSON.parse(new TextDecoder().decode(await openProposal(got1(r), sellerKeys.secretKey))) as { price: TokenAmount };
    expect(opened.price.amount).toBe('1999000000');
    const discovery = (await (await fetch(`${op1.url}/.well-known/holdback.json`)).json()) as { limits: { requests: unknown } };
    expect(discovery.limits.requests).toEqual(INBOX_LIMITS);
  });

  it('a request posted again under another key, by anyone, keeps one row and sends one notice', async () => {
    const op = await w.operator('op-1', { inbox: new MemoryInboxStore() });
    const { buyer, seller } = w.cast;
    const s = await openStream(op, await token(seller, op));
    const r = await signed(buyer, seller.address);
    const first = await (await post(op, r)).json();
    expect(await (await post(op, r)).json()).toEqual(first);
    expect(await s.until('request.received')).toBe(true);
    await new Promise((res) => setTimeout(res, 200));
    expect(s.text().match(/request\.received/g)).toHaveLength(1);
    s.close();
    expect(await items(op, await token(seller, op))).toHaveLength(1);
    expect((await post(op, { ...r, nonce: nonce() }, 'same')).status).toBe(401);
    const k = await post(op, r, 'reused');
    expect(k.status).toBe(200);
    expect((await post(op, await signed(buyer, seller.address), 'reused')).status).toBe(409);
  });

  it('an operator without an inbox answers 404 and points to another operator', async () => {
    const op = await w.operator('op-1');
    const r = await post(op, await signed(w.cast.buyer, w.cast.seller.address));
    expect(r.status).toBe(404);
    expect(((await r.json()) as { detail: string }).detail).toMatch(/another operator/);
  });
});

const got1 = (r: InboxRequest) => r.sealed;

class Withholding implements InboxStore {
  async get() {
    return undefined;
  }
  async put(row: NewRequest) {
    return { row: { ...row, seq: 0 }, stored: false };
  }
  async list() {
    return [];
  }
  async page() {
    return { rows: [], next: null };
  }
  async latest() {
    return -1;
  }
}

describe('neutrality.operator-withholds-request', () => {
  async function dealAt(price: TokenAmount, id: `0x${string}`, hb: Holdback) {
    const deal = new Deal(w.chain, w.cast, { club: w.club, price, over: { nonce: id } });
    const bal = async () => BigInt((await w.chain.balances([w.cast.seller.address]))[w.cast.seller.address]!.amount);
    const before = await bal();
    const held = await hb.hold(await holdOf(deal));
    await hb.submit(asOperation(await deal.deliver()));
    w.chain.advance(5);
    const last = await hb.submit(asOperation(await deal.decide('primary', 'accept')));
    return { held, last, paid: (await bal()) - before, deal };
  }

  it('op-1 takes the request and hides it; the seller finds it at op-2 and the deal at the proposed price ends Released', async () => {
    const op1 = await w.operator('op-1', { inbox: new Withholding() });
    const op2 = await w.operator('op-2', { inbox: new MemoryInboxStore() });
    const { buyer, seller } = w.cast;
    const r = await signed(buyer, seller.address);
    const logBefore = w.chain.log().length;
    for (const op of [op1, op2]) expect((await post(op, r)).status).toBe(200);
    expect(await items(op1, await token(seller, op1))).toEqual([]);
    const found = await items(op2, await token(seller, op2));
    expect(found).toHaveLength(1);
    const row = found[0]!;
    expect(await verifyMessage(DOMAIN, row.request, row.request.from)).toBe(true);
    const p = JSON.parse(new TextDecoder().decode(await openProposal(row.request.sealed, sellerKeys.secretKey))) as { price: TokenAmount; buyer: Address };
    expect(p.buyer.toLowerCase()).toBe(buyer.address.toLowerCase());
    expect(w.chain.log().length).toBe(logBefore);
    const { last, paid, deal } = await dealAt(p.price, row.id, new Holdback({ operators: [op1.url, op2.url] }));
    expect(deal.terms.nonce).toBe(row.id);
    expect(last.state.escrowState).toBe('Released');
    expect(paid).toBe(1_999_000_000n);
  });

  it('every operator withholds: the buyer hands the same signed JSON to the seller, which checks it alone, and the deal settles directly', async () => {
    const op1 = await w.operator('op-1', { inbox: new Withholding() });
    const { buyer, seller } = w.cast;
    const r = JSON.parse(JSON.stringify(await signed(buyer, seller.address))) as InboxRequest;
    expect((await post(op1, r)).status).toBe(200);
    expect(await verifyMessage(DOMAIN, r, r.from)).toBe(true);
    const p = JSON.parse(new TextDecoder().decode(await openProposal(r.sealed, sellerKeys.secretKey))) as { price: TokenAmount };
    const { last, paid } = await dealAt(p.price, requestId(DOMAIN, r), new Holdback({ operators: [], settlement: w.chain }));
    expect(last.state.escrowState).toBe('Released');
    expect(paid).toBe(1_999_000_000n);
  });
});

describe('attack.request-forged-or-replayed', () => {
  let op: RunningOperator;
  let other: RunningOperator;
  const stranger = simActor('stranger', 'sim');
  beforeEach(async () => {
    op = await w.operator('op-1', { inbox: new MemoryInboxStore() });
    other = await w.operator('op-2', { inbox: new MemoryInboxStore() });
  });

  const refusal = async (res: Response) => ({ status: res.status, type: ((await res.json()) as { type: string }).type });
  const empty = async () => expect(await items(op, await token(w.cast.seller, op))).toEqual([]);

  it('a request signed by another key than from is refused, stored nowhere and charges from nothing', async () => {
    const r = await signed(stranger, w.cast.seller.address);
    expect(await refusal(await post(op, { ...r, from: w.cast.buyer.address }))).toEqual({ status: 401, type: 'invalid_signature' });
    await empty();
  });

  it.each(['to', 'sealed', 'nonce', 'expiresAt'] as const)('a request whose %s changed after signing is refused', async (field) => {
    const r = await signed(w.cast.buyer, w.cast.seller.address);
    const changed = { to: stranger.address, sealed: await proposal({ token: 'tUSD', amount: '1' } as TokenAmount, w.cast.buyer.address), nonce: nonce(), expiresAt: '2026-11-09T09:00:00Z' }[field];
    expect(await refusal(await post(op, { ...r, [field]: changed }))).toEqual({ status: 401, type: 'invalid_signature' });
    await empty();
  });

  it('a request signed under another chain or deployment is refused', async () => {
    for (const d of [holdbackDomain(11155111), holdbackDomain(31337, '0x00000000000000000000000000000000000000aa')]) {
      expect(await refusal(await post(op, await signed(w.cast.buyer, w.cast.seller.address, {}, d)))).toEqual({ status: 401, type: 'invalid_signature' });
    }
    await empty();
  });

  it('an expired request is refused', async () => {
    expect(await refusal(await post(op, await signed(w.cast.buyer, w.cast.seller.address, { expiresAt: START })))).toEqual({ status: 409, type: 'deadline_passed' });
    await empty();
  });

  it('a body over the inbox cap is refused with maxBytes', async () => {
    const r = await signed(w.cast.buyer, w.cast.seller.address);
    const res = await post(op, { ...r, sealed: { ...r.sealed, ciphertext: 'A'.repeat(INBOX_LIMITS.maxBodyBytes) } });
    expect(res.status).toBe(413);
    expect(((await res.json()) as { maxBytes: number }).maxBytes).toBe(INBOX_LIMITS.maxBodyBytes);
  });

  it('a list or a stream without the seller\'s own list token reads nothing', async () => {
    const { buyer, seller } = w.cast;
    expect((await post(op, await signed(buyer, seller.address))).status).toBe(200);
    const bad = [
      undefined,
      await token(seller, op, { expiresAt: START }),
      await token(seller, other),
      await token(seller, op, { audience: undefined }),
      await token(seller, op, { commitmentId: `0x${'11'.repeat(32)}` }),
      'Holdback-ReadToken !!',
    ];
    for (const auth of bad) expect((await refusal(await list(op, auth))).type).toBe('unauthorized');
    expect(await items(op, await token(stranger, op))).toEqual([]);
    const forgedViewer = (await token(stranger, op)).replace(/ (.*)$/, (_m, b64: string) => ` ${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(b64, 'base64url').toString()), viewer: seller.address })).toString('base64url')}`);
    expect((await refusal(await list(op, forgedViewer))).type).toBe('unauthorized');
    const s = await openStream(op, await token(seller, other));
    expect(await s.status()).toBe(401);
  });

  it('a daily cap from the quota hook refuses a client\'s request with 429 and stores nothing', async () => {
    const capped = await w.operator('op-3', { inbox: new MemoryInboxStore(), quota: async (about) => (about.kind === 'request' ? { refuse: { type: 'rate_limited', detail: 'cap', retryAfterSec: 60 } } : undefined) });
    expect(await refusal(await post(capped, await signed(w.cast.buyer, w.cast.seller.address)))).toEqual({ status: 429, type: 'rate_limited' });
    expect(await items(capped, await token(w.cast.seller, capped))).toEqual([]);
  });
});
