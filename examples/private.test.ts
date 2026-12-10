import { startSimWorld, type SimWorld } from '@holdback/operator';
import { hashTypedData, type Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Agent } from './agent.ts';
import { commitmentIdOf, freshNonce, jcsHash, privateOfferTerms, Refusal, typedOf } from './verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const CANARY_D = 'CANARY-DELIVERABLE-q7Zx';
const CANARY_A = 'CANARY-ACCEPTANCE-m4Kp';
const CANARY_W = 'CANARY-WORK-t9Rb';
const CANARIES = [CANARY_D, CANARY_A, CANARY_W];
const PRICE = { token: 'tUSD', amount: '5000000' };

let world: SimWorld;
let buyerLT: Agent;
let sellerLT: Agent;
let outsider: Agent;
let primary: string, fallback: string, appeal: string;

function strings(v: unknown, out: string[] = [], seen = new Set<unknown>()): string[] {
  if (typeof v === 'string') out.push(v);
  else if (v instanceof Uint8Array) out.push(Buffer.from(v).toString('utf8'));
  else if (v && typeof v === 'object' && !seen.has(v)) {
    seen.add(v);
    if (v instanceof Map)
      for (const [k, x] of v) {
        strings(k, out, seen);
        strings(x, out, seen);
      }
    else if (v instanceof Set) for (const x of v) strings(x, out, seen);
    else for (const k of Object.getOwnPropertyNames(v)) strings((v as Record<string, unknown>)[k], out, seen);
  }
  return out;
}
const leaks = (v: unknown, canaries = CANARIES) => canaries.filter((c) => strings(v).some((s) => s.includes(c)));

async function rawGet(url: string, headers: Record<string, string> = {}): Promise<{ status: number; text: string }> {
  const res = await fetch(url, { headers });
  return { status: res.status, text: await res.text() };
}
async function sse(api: string, ms = 400): Promise<string> {
  const ctl = new AbortController();
  const res = await fetch(`${api}/v1/events?from=0`, { signal: ctl.signal });
  const reader = res.body!.getReader();
  let text = '';
  const stop = setTimeout(() => ctl.abort(), ms);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += Buffer.from(value).toString('utf8');
    }
  } catch {
  }
  clearTimeout(stop);
  return text;
}

interface Deal {
  id: Hex;
  terms: J;
  keys: { deliverable: Uint8Array; acceptance: Uint8Array };
  buyer: Agent;
  seller: Agent;
  buyerDelegation: J;
  sellerDelegation: J;
}

async function privateDeal(level: 'private' | 'judgment' = 'private', o: { until?: 'Held'; mark?: string } = {}): Promise<Deal> {
  const mark = o.mark ?? '';
  const clubId = world.info.clubId;
  const { deal: buyer, delegation: buyerDelegation } = await buyerLT.dealKeys(clubId, 'buyer', PRICE);
  const { deal: seller, delegation: sellerDelegation } = await sellerLT.dealKeys(clubId, 'seller', PRICE);
  await sellerLT.checkDelegation(buyerDelegation, { dealKey: buyer.address, dealEncryptionKey: buyer.encryptionPublicKey, clubId, role: 'buyer', price: PRICE });
  const offer = await seller.offerPrivate({
    clubId,
    buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
    adjudicators: { primary, fallback, appeal },
    price: PRICE,
    deliverable: { kind: 'dataset', description: `customers.csv ${CANARY_D}${mark}`, format: 'text/csv', notes: `deliver by noon ${CANARY_D}${mark}` },
    acceptance: { deterministicChecks: [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', `${CANARY_A}${mark}`] }], rubric: { criteria: [], passThreshold: 0 } },
    level,
  });
  expect(offer.state.escrowState).toBe('Offered');
  const opened = await buyer.openTerms(offer.id);
  expect(opened).toEqual(offer.terms);
  await buyerLT.checkDelegation(sellerDelegation, { dealKey: opened.seller, dealEncryptionKey: opened.deliverable.sellerEncryptionPublicKey, clubId, role: 'seller', price: opened.price });
  await buyer.call('POST', '/v1/faucet', { address: buyer.address, amount: '20000000' });
  await buyer.waitFor(offer.id, ['AcceptedByAdjudicator']);
  const held = await buyer.agreeAndFund(opened, 10_000_000n);
  expect(held.escrowState).toBe('Held');
  const d = { id: offer.id, terms: offer.terms, keys: offer.keys, buyer, seller, buyerDelegation, sellerDelegation };
  if (o.until !== 'Held') await release(d, mark);
  return d;
}

async function release(d: Deal, mark = ''): Promise<void> {
  const { delivery } = await d.seller.deliverAndShare(d.terms, new TextEncoder().encode(`customer_id,${CANARY_A}${mark}\n1,${CANARY_W}${mark}\n`));
  const done = await d.buyer.earlyAccept(d.terms, delivery);
  expect(done.escrowState).toBe('Released');
}

let deal: Deal;

beforeAll(async () => {
  world = await startSimWorld({ env: {}, onError: () => {} });
  const acct = (l: string) => world.info.accounts.find((a) => a.label === l)!;
  const lt = (l: string) => new Agent(world.info.operators, acct(l).privateKey, Buffer.from(acct(l).encryptionSecretKey, 'base64url'));
  buyerLT = lt('buyer-1');
  sellerLT = lt('seller-1');
  outsider = lt('buyer-2');
  [primary, fallback, appeal] = world.info.adjudicators.map((a) => a.address) as [string, string, string];
  deal = await privateDeal();
}, 60_000);
afterAll(() => world.close());

describe('private deals over HTTP (ADR-0024, T-207 stage 2a)', () => {
  it('pseudonymous.certificate-checked-before-agree: per-deal keys settle, and a forged or mismatched certificate is refused', async () => {
    expect(deal.terms.buyer).toBe(deal.buyer.address);
    expect(deal.terms.buyer).not.toBe(buyerLT.address);
    expect(deal.terms.disclosure.level).toBe('private');
    const { agent: _agent, signature: _sig, ...rest } = deal.sellerDelegation; // eslint-disable-line @typescript-eslint/no-unused-vars
    const selfSigned = { ...rest, agent: deal.seller.address, signature: await deal.seller.account.signTypedData(typedOf('Delegation', { ...rest, agent: deal.seller.address }, deal.seller.domain)) };
    const want = { dealKey: deal.terms.seller, dealEncryptionKey: deal.terms.deliverable.sellerEncryptionPublicKey, clubId: world.info.clubId, role: 'seller' as const, price: PRICE };
    await expect(buyerLT.checkDelegation(selfSigned, want)).rejects.toThrow(/not_found|no mandate/);
    await expect(buyerLT.checkDelegation(deal.sellerDelegation, { ...want, dealKey: deal.buyer.address })).rejects.toThrow(Refusal);
    await expect(buyerLT.checkDelegation(deal.sellerDelegation, { ...want, price: { token: 'tUSD', amount: '5000001' } })).rejects.toThrow(/cap/);
  });

  it('attack.third-party-reads-private-deal: no canary in any unauthenticated read, the event stream or a receipt, at either operator', async () => {
    const id = deal.id;
    const routes = [
      `/v1/commitments/${id}`,
      `/v1/commitments/${id}/terms`,
      `/v1/commitments/${id}/events?limit=200`,
      `/v1/commitments/${id}/receipts?limit=200`,
      `/v1/commitments/${id}/recipients`,
      `/v1/commitments/${id}/judgment`,
      `/v1/commitments/${id}/key?recipient=${deal.terms.buyer}`,
      `/v1/commitments?party=${deal.terms.buyer}`,
      `/v1/commitments`,
      '/v1/status',
      '/.well-known/holdback.json',
    ];
    for (const api of world.info.operators) {
      for (const r of routes) {
        const got = await rawGet(`${api}${r}`);
        expect(leaks(got.text), `${api}${r}`).toEqual([]);
      }
      expect(leaks(await sse(api)), `${api}/v1/events`).toEqual([]);
      const projection = JSON.parse((await rawGet(`${api}/v1/commitments/${id}/terms`)).text);
      expect(Object.keys(projection).sort()).toEqual(['adjudication', 'buyer', 'commitmentId', 'disclosure', 'hashes', 'price', 'seller', 'settlement', 'timing']);
      expect(projection.hashes.deliverableHash).toBeDefined();
      expect(JSON.stringify(projection)).not.toContain('privateTerms');
      expect((await rawGet(`${api}/v1/commitments/${id}/judgment`)).status).toBe(401);
    }
  });

  it('refuses a ReadToken from someone who is not a party: 401 unauthorized', async () => {
    const api = world.info.operators[0]!;
    const res = await rawGet(`${api}/v1/commitments/${deal.id}/terms`, { authorization: await outsider.readToken(deal.id, api) });
    expect(res.status).toBe(401);
    expect(JSON.parse(res.text).type).toBe('unauthorized');
    expect(leaks(res.text)).toEqual([]);
  });

  it('error.read-token-audience: a token for one operator is refused at the other', async () => {
    const [op1, op2] = world.info.operators as [string, string];
    const token = await deal.buyer.readToken(deal.id, op1);
    expect((await rawGet(`${op1}/v1/commitments/${deal.id}/terms`, { authorization: token })).status).toBe(200);
    const replay = await rawGet(`${op2}/v1/commitments/${deal.id}/terms`, { authorization: token });
    expect(replay.status).toBe(401);
    expect(JSON.parse(replay.text).detail).toContain('not this one');
  });

  it('a party reads ciphertext only: the full sealed terms carry no plaintext either', async () => {
    const sealed = await deal.buyer.readPrivate(`/v1/commitments/${deal.id}/terms`, deal.id);
    expect(sealed.privateTerms.deliverable.envelopes.length).toBe(2);
    expect(leaks(sealed)).toEqual([]);
  });

  it('attack.operator-reads-private-deal: no canary in the operators\' state or the settlement log, and settlement still checks every signature', async () => {
    expect(leaks([world.operators.map((o) => o.operator), world.chain])).toEqual([]);
    const sealed = await deal.buyer.readPrivate(`/v1/commitments/${deal.id}/terms`, deal.id);
    const { id: _id, signatures: _s, ...rest } = sealed; // eslint-disable-line @typescript-eslint/no-unused-vars
    const forged = { ...rest, nonce: freshNonce().toLowerCase() };
    const forgedId = commitmentIdOf({ ...deal.terms, nonce: forged.nonce });
    await expect(deal.seller.call('POST', '/v1/commitments', { ...forged, id: forgedId, signatures: { seller: sealed.signatures.seller } })).rejects.toThrow(/invalid_signature/);
  });

  it('publish.judgment-discloses-acceptance-only: two keys, so publishing the acceptance leaves the deliverable sealed', async () => {
    const d = await privateDeal('private', { until: 'Held' });
    const outsiderView = async () => (await rawGet(`${world.info.operators[0]}/v1/commitments/${d.id}/terms`)).text;
    expect(leaks(await outsiderView())).toEqual([]);
    const m = { commitmentId: d.id, level: 'judgment' as const, nonce: freshNonce().toLowerCase() as Hex, expiresAt: new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z') };
    const publish = { type: 'Publish', ...m, buyerSignature: await d.buyer.signPublish(m), sellerSignature: await d.seller.signPublish(m) };
    const b64 = (k: Uint8Array) => Buffer.from(k).toString('base64url');
    await expect(d.seller.disclose(d.id, { publish, keys: { deliverableKey: b64(d.keys.deliverable) } })).rejects.toThrow(/judgment/);
    await expect(d.seller.disclose(d.id, { publish, keys: { acceptanceKey: b64(d.keys.deliverable) } })).rejects.toThrow(/invalid_terms/);
    await d.seller.disclose(d.id, { publish, keys: { acceptanceKey: b64(d.keys.acceptance) } });
    const view = JSON.parse(await outsiderView());
    expect(view.disclosure.level).toBe('judgment');
    expect(view.disclosed.acceptance).toEqual(d.terms.acceptance);
    expect(leaks(view)).toEqual([CANARY_A]);
    const lone = { ...publish, level: 'public', buyerSignature: publish.sellerSignature };
    await expect(d.seller.disclose(d.id, { publish: lone, keys: { deliverableKey: b64(d.keys.deliverable) } })).rejects.toThrow(/unauthorized|invalid_signature/);
    const m2 = { ...m, level: 'public' as const, nonce: freshNonce().toLowerCase() as Hex };
    const pub = { type: 'Publish', ...m2, buyerSignature: await d.buyer.signPublish(m2), sellerSignature: await d.seller.signPublish(m2) };
    await d.buyer.disclose(d.id, { publish: pub, keys: { deliverableKey: b64(d.keys.deliverable) } });
    const full = JSON.parse(await outsiderView());
    expect(full.disclosed.deliverable).toEqual(d.terms.deliverable);
    expect(leaks(full)).toEqual([CANARY_D, CANARY_A]);
  });

  it('crow#1076: once the rails delete a disclosed deal, no operator keeps its bodies or a response that carries them, and a replay names the deletion record', async () => {
    const mark = '-crow1076';
    const canaries = CANARIES.map((c) => `${c}${mark}`);
    const d = await privateDeal('private', { until: 'Held', mark });
    const m = { commitmentId: d.id, level: 'public' as const, nonce: freshNonce().toLowerCase() as Hex, expiresAt: new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z') };
    const publish = { type: 'Publish', ...m, buyerSignature: await d.buyer.signPublish(m), sellerSignature: await d.seller.signPublish(m) };
    const b64 = (k: Uint8Array) => Buffer.from(k).toString('base64url');
    const body = JSON.stringify({ commitmentId: d.id, publish, keys: { acceptanceKey: b64(d.keys.acceptance), deliverableKey: b64(d.keys.deliverable) } });
    const disclose = (api: string, key: string) => fetch(`${api}/v1/commitments/${d.id}/disclosure`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key }, body });
    for (const api of world.info.operators) expect(leaks(await (await disclose(api, 'crow1076-disclose')).json(), canaries)).toEqual([CANARY_D + mark, CANARY_A + mark]);
    expect(leaks(world.operators.map((o) => o.operator), canaries)).toEqual([CANARY_D + mark, CANARY_A + mark]);

    const account = async () => (await (await fetch(`${world.url}/accounts`, { method: 'POST' })).json()) as J;
    const [s, b] = [await account(), await account()];
    const [seller, buyer] = [s, b].map((x) => new Agent([...world.info.operators], x.privateKey, Buffer.from(x.encryptionSecretKey, 'base64url')));
    const relayed = `${CANARY_D}${mark}-relayed`;
    const offer = await seller!.offer({
      template: 'checks-only', clubId: world.info.clubId, seller: seller!.address, buyer: { address: buyer!.address, encryptionPublicKey: buyer!.encryptionPublicKey },
      adjudicators: { primary, fallback, appeal }, price: PRICE, deliverable: { kind: 'dataset', description: `customers ${relayed}`, format: 'text/csv' },
      checks: [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id'] }], timing: { offerExpiresInSec: 60, fundWithinSec: 90, deliverWithinSec: 120 },
    });
    await buyer!.waitFor(offer.id, ['AcceptedByAdjudicator']);
    await buyer!.agreeAndFund(offer.terms, 10_000_000n);
    await seller!.deliverAndShare(offer.terms, new TextEncoder().encode('customer_id\n1\n'));
    await release(d, mark);
    const api = world.info.operators[0]!;
    for (const id of [d.id, offer.id as Hex]) {
      for (const end = Date.now() + 10_000; Date.now() < end && (await rawGet(`${api}/v1/commitments/${id}/deletion`)).status !== 200; ) await new Promise((r) => setTimeout(r, 50));
      expect((await rawGet(`${api}/v1/commitments/${id}/deletion`)).status).toBe(200);
    }
    const record = JSON.parse((await rawGet(`${api}/v1/commitments/${d.id}/deletion`)).text);
    expect(record.items.map((i: J) => i.kind).sort()).toEqual(expect.arrayContaining(['cached_response', 'terms_body']));
    expect(leaks(world.operators.map((o) => o.operator), [...canaries, relayed])).toEqual([]);
    for (const op of world.info.operators) {
      for (const key of ['crow1076-disclose', 'crow1076-after']) {
        const res = await disclose(op, key);
        const problem = (await res.json()) as J;
        expect([res.status, problem.type, problem.state], `${op} ${key}`).toEqual([409, 'invalid_state', 'Released']);
        expect(problem.detail).toContain(`/v1/commitments/${d.id}/deletion`);
      }
    }
    expect(leaks(world.operators.map((o) => o.operator), canaries)).toEqual([]);
    expect(leaks(JSON.parse((await rawGet(`${api}/v1/commitments/${d.id}/terms`)).text), canaries)).toEqual([]);
  });

  it('the recipe: the agent builds the terms and typed data with no operator call, and the hash-only prepare agrees', async () => {
    const api = world.info.operators[0]!;
    const registration = await sellerLT.registration(primary);
    const input = {
      clubId: world.info.clubId,
      rulebookHash: await sellerLT.rulebookHash(world.info.clubId),
      seller: sellerLT.address,
      buyer: { address: buyerLT.address, encryptionPublicKey: buyerLT.encryptionPublicKey },
      adjudicators: { primary, fallback, appeal },
      registration,
      price: PRICE,
      deliverable: { kind: 'dataset', description: 'x', format: 'text/csv' },
      acceptance: { deterministicChecks: [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['a'] }], rubric: { criteria: [], passThreshold: 0 } },
      sellerEncryptionPublicKey: sellerLT.encryptionPublicKey,
      createdAt: '2026-11-01T10:00:00Z',
      nonce: `0x${'5a'.repeat(32)}` as Hex,
      salts: { deliverable: `0x${'6b'.repeat(32)}` as Hex, acceptance: `0x${'7c'.repeat(32)}` as Hex },
    };
    const terms = privateOfferTerms(input);
    expect(privateOfferTerms(input)).toEqual(terms);
    const id = commitmentIdOf(terms);
    const digest = hashTypedData(typedOf('CommitmentTerms', terms, sellerLT.domain));
    const prepared = await sellerLT.call('POST', '/v1/prepare/offer', {
      hashOnly: true,
      clubId: input.clubId,
      seller: input.seller,
      buyer: input.buyer,
      adjudicators: input.adjudicators,
      price: PRICE,
      disclosure: 'private',
      deliverableHash: jcsHash(terms.deliverable),
      acceptanceHash: jcsHash(terms.acceptance),
      createdAt: input.createdAt,
      nonce: input.nonce,
    }, api);
    expect(prepared.commitmentId).toBe(id);
    expect(prepared.sign[0].digest).toBe(digest);
    expect(JSON.stringify(prepared)).not.toContain('"deliverable":{');
  });
});
