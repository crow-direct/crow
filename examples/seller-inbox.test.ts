import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { holdbackDomain, requestId, signMessage, type InboxRequest } from '@holdback/core';
import { generateEncryptionKeyPair, sealProposal } from '@holdback/core/crypto';
import { startSimWorld, type SimWorld } from '@holdback/operator';
import type { Hex } from 'viem';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Agent } from './agent.ts';
import { config as shipped, startSellerAdapter, type RunningAdapter, type SellerAdapterConfig } from './seller-adapter.ts';
import { startStubSellerApi, type StubSellerApi } from './seller-adapter-stub.ts';
import { priceFor, readRow, type Row } from './seller-inbox.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const SAMPLE = JSON.parse(readFileSync(new URL('../fixtures/data/audit-report/report.json', import.meta.url), 'utf8'));
const SCOPE = { commit: SAMPLE.commit as string, files: SAMPLE.filesReviewed as string[], lines: 3000 };
const CATALOGUE = '2000000000';
const FLOOR = '1900000000';

let world: SimWorld;
let stub: StubSellerApi | undefined;
const adapters: RunningAdapter[] = [];
const acct = (label: string) => world.info.accounts.find((a) => a.label === label)!;
const agent = (label: string) => new Agent(world.info.operators, acct(label).privateKey as Hex, Buffer.from(acct(label).encryptionSecretKey, 'base64url'));
let n = 0;
const nonce = () => `0x${(++n).toString(16).padStart(64, '0')}` as Hex;

beforeAll(async () => {
  world = await startSimWorld({ env: {}, onError: () => {} });
});
afterAll(() => world.close());
afterEach(async () => {
  for (const a of adapters.splice(0)) await a.close();
  await stub?.close();
  stub = undefined;
});

async function adapter(overrides: Partial<SellerAdapterConfig> = {}) {
  stub ??= await startStubSellerApi({ port: 0 });
  const [primary, fallback, appeal] = world.info.adjudicators.map((a) => a.address);
  const dir = mkdtempSync(join(tmpdir(), 't658-'));
  const lines: string[] = [];
  const card = join(dir, 'agent.json');
  const running = await startSellerAdapter(
    {
      ...shipped,
      port: 0,
      sellerApi: stub.api,
      clubId: world.info.clubId,
      adjudicators: { primary: primary!, fallback: fallback!, appeal: appeal! },
      journal: join(dir, 'journal.json'),
      pollMs: 50,
      log: (line) => lines.push(line),
      inbox: { floor: FLOOR, offers: [{ id: 'audit', terms: { price: { token: 'tUSD', amount: CATALOGUE } } }], card },
      ...overrides,
    },
    { HOLDBACK_KEY: acct('seller-1').privateKey, HOLDBACK_OPERATORS: world.info.operators.join(',') },
  );
  adapters.push(running);
  return { running, lines, card: JSON.parse(readFileSync(card, 'utf8')) };
}

async function domainOf(): Promise<ReturnType<typeof holdbackDomain>> {
  const d = (await (await fetch(`${world.info.operators[0]}/.well-known/holdback.json`)).json()) as J;
  return holdbackDomain(d.domain.chainId, d.domain.verifyingContract);
}

async function request(asker: Agent, to: string, sellerKey: string, proposal: J, over: Partial<InboxRequest> = {}): Promise<InboxRequest> {
  const domain = await domainOf();
  const now = await asker.settlementNow();
  const sealed = await sealProposal(new TextEncoder().encode(JSON.stringify(proposal)), sellerKey);
  const m = { type: 'Request' as const, from: asker.address, to, sealed, nonce: nonce(), expiresAt: new Date(Math.floor(now / 1000) * 1000 + 3_600_000).toISOString().replace('.000Z', 'Z'), ...over } as Omit<InboxRequest, 'signature'>;
  return { ...m, signature: await signMessage(acctKeyOf(asker) as Hex, domain, m) } as InboxRequest;
}
const keys = new Map<string, string>();
const acctKeyOf = (a: Agent) => keys.get(a.address)!;
const buyerAgent = (label: string) => {
  const a = agent(label);
  keys.set(a.address, acct(label).privateKey);
  return a;
};

const proposalOf = (buyer: Agent, amount: string, scope: J = SCOPE) => ({
  type: 'crow-proposal', buyer: buyer.address, buyerEncryptionPublicKey: buyer.encryptionPublicKey, offer: 'audit', scope, terms: { price: { token: 'tUSD', amount } },
});

async function postAll(r: InboxRequest): Promise<void> {
  for (const api of world.info.operators) {
    const res = await fetch(`${api}/v1/requests`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify(r) });
    expect(res.status, await res.clone().text()).toBe(200);
  }
}

async function offersTo(buyer: Agent): Promise<J[]> {
  const page = await buyer.call('GET', `/v1/commitments?party=${buyer.address}&role=buyer`);
  return Promise.all(page.items.map((s: J) => buyer.call('GET', `/v1/commitments/${s.commitmentId}/terms`)));
}

async function until<T>(what: string, ok: () => Promise<T | undefined>, timeoutMs = 15_000): Promise<T> {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
    const v = await ok();
    if (v !== undefined) return v;
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe('the seller tool answers proposals in the request inbox (T-658, ADR-0057)', () => {
  it('writes a card with the selling address and the intake key, and offers at a proposed price at or above the floor', async () => {
    const { running, card } = await adapter();
    expect(card).toMatchObject({ type: 'crow-agent', seller: acct('seller-1').address.toLowerCase(), intake: { scheme: 'x25519-xsalsa20poly1305', encryptionPublicKey: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) }, offers: [{ id: 'audit' }] });
    const buyer = buyerAgent('buyer-1');
    const r = await request(buyer, card.seller, card.intake.encryptionPublicKey, proposalOf(buyer, '1999000000'));
    await postAll(r);
    const id = requestId(await domainOf(), r);
    const offer = await until('the offer', async () => (await offersTo(buyer)).find((t) => t.nonce === id));
    expect(offer.seller).toBe(card.seller);
    expect(offer.buyer).toBe(buyer.address);
    expect(offer.price).toEqual({ token: 'tUSD', amount: '1999000000' });
    expect(running.deals().find((d) => d.id === offer.id)?.requestId).toBe(id);
  });

  it('counters a proposal below the floor at the catalogue price, and the countered deal funds and ends Released', async () => {
    const { card } = await adapter();
    const buyer = buyerAgent('buyer-2');
    const r = await request(buyer, card.seller, card.intake.encryptionPublicKey, proposalOf(buyer, '1500000000'));
    await postAll(r);
    const id = requestId(await domainOf(), r);
    const offer = await until('the counter', async () => (await offersTo(buyer)).find((t) => t.nonce === id));
    expect(offer.price).toEqual({ token: 'tUSD', amount: CATALOGUE });
    await buyer.waitFor(offer.id, ['AcceptedByAdjudicator']);
    const terms = { ...offer };
    delete terms.id;
    delete terms.signatures;
    await buyer.agreeAndFund(terms, 2_200_000_000n);
    expect((await buyer.waitFor(offer.id, ['Released', 'Refunded'], 30_000)).escrowState).toBe('Released');
  }, 60_000);

  it('ignores a scope the seller does not take, a request posted again, and a proposal sealed to another key', async () => {
    const { running, card, lines } = await adapter();
    const buyer = buyerAgent('buyer-1');
    const bad = await request(buyer, card.seller, card.intake.encryptionPublicKey, proposalOf(buyer, '1999000000', { commit: 'nope' }));
    const wrongKey = await request(buyer, card.seller, generateEncryptionKeyPair().publicKey as never, proposalOf(buyer, '1999000000'));
    const good = await request(buyer, card.seller, card.intake.encryptionPublicKey, proposalOf(buyer, '1950000000'));
    for (const r of [bad, wrongKey, good]) await postAll(r);
    const domain = await domainOf();
    await until('the good offer', async () => (await offersTo(buyer)).find((t) => t.nonce === requestId(domain, good)));
    await until('both ignored', async () => (lines.filter((l) => / is ignored: | gets no offer: /.test(l)).length >= 2 ? true : undefined));
    expect(lines.some((l) => l.includes(requestId(domain, wrongKey)) && l.includes("does not open with this seller's intake key"))).toBe(true);
    await postAll(good);
    await new Promise((res) => setTimeout(res, 400));
    expect((await offersTo(buyer)).filter((t) => t.nonce === requestId(domain, good))).toHaveLength(1);
    expect(running.deals().filter((d) => d.requestId === requestId(domain, good))).toHaveLength(1);
  });

  it('refuses inbox with a per-deal signing key: the offer must come from the address requests go to', async () => {
    await expect(adapter({ signingKey: 'per-deal' })).rejects.toThrow(/signingKey "standing"/);
  });
});

describe('attack.inbox-forged-row: the seller tool trusts no operator for a row', () => {
  it('refuses a row whose ID is not its digest, a request to another seller, an expired one and one whose fields changed after signing', async () => {
    const domain = await domainOf();
    const buyer = buyerAgent('buyer-2');
    const seller = acct('seller-1').address.toLowerCase();
    const pair = generateEncryptionKeyPair();
    const pub = Buffer.from(pair.publicKey).toString('base64url');
    const r = await request(buyer, seller, pub, proposalOf(buyer, '1999000000'));
    const id = requestId(domain, r);
    const now = Date.now();
    const read = (row: Partial<Row>, to = seller) => readRow({ id, receivedAt: '', retentionUntil: '', request: r, ...row } as Row, { domain, to, now: Math.min(now, Date.parse(r.expiresAt) - 1000), secretKey: pair.secretKey });
    expect((await read({})).ok).toBe(true);
    expect(await read({ id: `0x${'ab'.repeat(32)}` as never })).toMatchObject({ ok: false, why: expect.stringMatching(/not its own digest/) });
    expect(await read({}, acct('seller-2').address)).toMatchObject({ ok: false, why: expect.stringMatching(/not to this seller/) });
    const changed = { ...r, sealed: await sealProposal(new TextEncoder().encode(JSON.stringify(proposalOf(buyer, '1'))), pub) };
    expect(await read({ id: requestId(domain, changed), request: changed })).toMatchObject({ ok: false, why: 'the signature does not recover to from' });
    expect(await readRow({ id, receivedAt: '', retentionUntil: '', request: r }, { domain, to: seller, now: Date.parse(r.expiresAt) + 1000, secretKey: pair.secretKey })).toMatchObject({ ok: false, why: expect.stringMatching(/expired/) });
  });

  it('prices at the proposal only at or above the floor and in the settlement token', () => {
    const cat = { token: 'tUSD', amount: CATALOGUE };
    expect(priceFor({ token: 'tUSD', amount: FLOOR }, cat, FLOOR)).toEqual({ price: { token: 'tUSD', amount: FLOOR }, countered: false });
    expect(priceFor({ token: 'tUSD', amount: '1899999999' }, cat, FLOOR)).toEqual({ price: cat, countered: true });
    expect(priceFor({ token: 'OTHER', amount: '9000000000' }, cat, FLOOR)).toEqual({ price: cat, countered: true });
  });
});
