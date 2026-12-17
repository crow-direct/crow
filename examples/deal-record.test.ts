import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isPruned } from '@holdback/core';
import { startSimWorld, type SimWorld } from '@holdback/operator';
import type { Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Agent } from './agent.ts';
import { dealRecord, lateWorkLine, lateWorkOf, type DealRecord } from './deal-record.ts';
import { deliveryHashOf, freshNonce, typedOf, type Intent } from './verify.ts';
import { cancelFor, cancelPath } from './cancel.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const PRICE = { token: 'tUSD', amount: '25000000' };
const FEE = '1000000';
const CHECKS = [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] }];
const GOOD = 'customer_id,email\n1,ada@example.com\n2,alan@example.com\n';
const BAD = 'name\nada\n';
const DELIVER_WITHIN_SEC = 120;
const MONEY = /^(0|[1-9][0-9]*)$/;

let world: SimWorld;
const dirs: string[] = [];
const realFetch = globalThis.fetch;
const sent: Array<{ method: string; url: string }> = [];
let watching = false;

beforeAll(async () => {
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    if (watching) sent.push({ method: init?.method ?? 'GET', url: input instanceof Request ? input.url : String(input) });
    return realFetch(input, init);
  };
  world = await startSimWorld({ env: {}, onError: () => {} });
});
afterAll(async () => {
  globalThis.fetch = realFetch;
  await world.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

type Deal = { id: Hex; terms: J; buyer: Agent; buyerKey: string; seller: Agent; delivery: J | null; plaintext: string | null };
let n = 0;
async function deal(work: string | null | 'cancel'): Promise<Deal> {
  const account = async () => (await (await realFetch(`${world.url}/accounts`, { method: 'POST' })).json()) as J;
  const s = await account(), b = await account();
  const seller = new Agent([...world.info.operators], s.privateKey, Buffer.from(s.encryptionSecretKey, 'base64url'));
  const buyer = new Agent([...world.info.operators], b.privateKey, Buffer.from(b.encryptionSecretKey, 'base64url'));
  const a = world.info.adjudicators;
  const offer = await seller.offer({
    disclosure: 'public',
    template: 'checks-only', clubId: world.info.clubId, seller: seller.address,
    buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
    adjudicators: { primary: a[0]!.address, fallback: a[1]!.address, appeal: a[2]!.address },
    price: PRICE, deliverable: { kind: 'dataset', description: `customers, deal ${++n}`, format: 'text/csv' }, checks: CHECKS, cureCap: 0,
    timing: { offerExpiresInSec: 60, fundWithinSec: 90, deliverWithinSec: DELIVER_WITHIN_SEC },
  });
  await buyer.waitFor(offer.id, ['AcceptedByAdjudicator']);
  await buyer.agreeAndFund(offer.terms, 10n ** 12n);
  let delivery: J | null = null;
  if (work === 'cancel') {
    await buyer.waitFor(offer.id, ['Held']);
    const m = cancelFor(offer.terms, { now: Date.parse(((await (await realFetch(`${world.url}/clock`)).json()) as J).now), reason: 'cannot-deliver' });
    await seller.call('POST', cancelPath(m), { ...m, signature: await seller.account.signTypedData(typedOf('Cancel', m, seller.domain)) });
  } else if (work !== null) delivery = (await seller.deliverAndShare(offer.terms, new TextEncoder().encode(work))).delivery;
  else {
    await buyer.waitFor(offer.id, ['Held']);
    world.advance(DELIVER_WITHIN_SEC + 1);
    await buyer.call('POST', `/v1/commitments/${offer.id}/triggers/reclaim`, {});
  }
  await buyer.waitFor(offer.id, ['Released', 'Refunded']);
  for (;;) {
    const s = await buyer.call('GET', `/v1/commitments/${offer.id}`);
    if (s.finalAt && !s.deadlines?.appealBy) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  return { id: offer.id, terms: offer.terms, buyer, buyerKey: b.encryptionSecretKey, seller, delivery, plaintext: work === 'cancel' ? null : work };
}

const checks = (r: DealRecord) => Object.fromEntries(r.checks.map((c) => [c.check, c.ok]));
const failed = (r: DealRecord) => r.checks.filter((c) => c.ok === false);
const amounts = (v: J): J[] => (Array.isArray(v) ? v.flatMap(amounts) : v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => (k === 'amount' && (x === null || typeof x !== 'object') ? [x] : amounts(x))) : []);

const ALWAYS = ['all operators answered', 'domain is pinned', 'commitment ID', "seller's terms signature", 'termsHash in events', 'event hashes', 'operator receipts', 'hold is price plus fee', 'operator fee', 'postings conserve the hold', 'postings follow the outcome'];
const JUDGED = ['judgment recordHash', "adjudicator's record signature", 'judgment names the delivery', 'ciphertext sha256'];

describe('deal-record.ts writes one verified record of a finished deal (T-333)', () => {
  let released: Deal, refunded: Deal, reclaimed: Deal, cancelled: Deal;
  beforeAll(async () => {
    released = await deal(GOOD);
    refunded = await deal(BAD);
    reclaimed = await deal(null);
    cancelled = await deal('cancel');
  }, 60_000);

  it('a Released deal: the buyer with its own key verifies every field, the plaintext included', async () => {
    const r = await dealRecord(released.id, { operators: [...world.info.operators], party: 'buyer', encryptionSecretKey: released.buyerKey });
    expect(failed(r)).toEqual([]);
    const c = checks(r);
    for (const name of [...ALWAYS, ...JUDGED, 'plaintext sha256']) expect(c[name], name).toBe(true);
    expect(r.checks.find((x) => x.check === 'delivery hash')).toMatchObject({ ok: null, why: expect.stringContaining('delivery body') });
    expect(r.disagreements).toEqual([]);
    expect(r.outcome).toMatchObject({ escrowState: 'Released', reclaimed: false });
    expect(r.terms.commitmentId).toBe(released.id);
    expect(r.terms.signatures.seller.signer).toBe(released.seller.address);
    expect(r.judgment).toMatchObject({ outcome: 'accept', decision: 'accept', deterministic: [{ checkId: 'cols', passed: true }], panel: { ran: false } });
    expect(r.settlement.postings).toEqual([
      { to: released.seller.address, amount: PRICE, why: 'price to the seller' },
      { to: world.info.adjudicators[0]!.address, amount: { token: 'tUSD', amount: FEE }, why: expect.any(String) },
    ]);
    expect(r.steps.map((s) => s.step)).toEqual(['commitment.offered', 'adjudicator.accepted', 'commitment.agreed', 'hold.funded', 'delivery.submitted', 'key.released', 'judgment.decided', 'settlement.released', 'key.released']);
    expect(r.row).toMatchObject({ commitmentId: released.id, buyer: released.buyer.address, seller: released.seller.address, price: PRICE, adjudicationFee: { token: 'tUSD', amount: FEE }, operatorFee: { token: 'tUSD', amount: '0' }, outcome: 'Released', panelDecision: 'accept', transactions: [] });
    for (const at of ['offeredAt', 'agreedAt', 'fundedAt', 'deliveredAt', 'decidedAt', 'settledAt']) expect(r.row[at as keyof typeof r.row], at).toMatch(/^\d{4}-\d\d-\d\dT/);
    const text = JSON.stringify(r);
    expect(text).not.toContain(released.buyerKey);
    expect(text).not.toContain('ada@example.com');
    for (const a of amounts(r)) expect(a).toMatch(MONEY);
  });

  it("a Released deal: the seller, with its signed delivery body, recomputes the delivery hash and recovers its own signature", async () => {
    const r = await dealRecord(released.id, { operators: [...world.info.operators], party: 'seller', delivery: released.delivery });
    expect(failed(r)).toEqual([]);
    const c = checks(r);
    for (const name of [...ALWAYS, ...JUDGED, 'delivery hash', "seller's delivery signature"]) expect(c[name], name).toBe(true);
    expect(r.checks.find((x) => x.check === 'plaintext sha256')).toMatchObject({ ok: null, why: expect.stringContaining('buyer') });
    expect(r.delivery).toMatchObject({ attempt: 1, deliveryHash: expect.stringMatching(/^0x[0-9a-f]{64}$/), signer: released.seller.address });
  });

  it('a Refunded deal: the failed check, the decision and the refund, with the plaintext marked not released', async () => {
    const r = await dealRecord(refunded.id, { operators: [...world.info.operators], party: 'buyer', encryptionSecretKey: refunded.buyerKey });
    expect(failed(r)).toEqual([]);
    const c = checks(r);
    for (const name of [...ALWAYS, ...JUDGED]) expect(c[name], name).toBe(true);
    expect(r.checks.find((x) => x.check === 'plaintext sha256')).toMatchObject({ ok: null, why: expect.stringContaining('not released') });
    expect(r.outcome).toMatchObject({ escrowState: 'Refunded', reclaimed: false });
    expect(r.judgment).toMatchObject({ outcome: 'reject', decision: 'reject', deterministic: [{ checkId: 'cols', passed: false, detail: expect.stringContaining('expected') }] });
    expect(r.settlement.postings[0]).toEqual({ to: refunded.buyer.address, amount: PRICE, why: 'price back to the buyer' });
    expect(r.row).toMatchObject({ outcome: 'Refunded', panelDecision: 'reject' });
  });

  it('a reclaimed deal: reclaimed, no judgment, price and fee back to the buyer', async () => {
    const r = await dealRecord(reclaimed.id, { operators: [...world.info.operators], party: 'buyer', encryptionSecretKey: reclaimed.buyerKey });
    expect(failed(r)).toEqual([]);
    const c = checks(r);
    for (const name of ALWAYS) expect(c[name], name).toBe(true);
    for (const name of JUDGED) expect(c[name], name).toBeUndefined();
    expect(r.outcome).toMatchObject({ escrowState: 'Refunded', reclaimed: true });
    expect(r.judgment).toBeNull();
    expect(r.delivery).toBeNull();
    expect(r.settlement.postings).toEqual([{ to: reclaimed.buyer.address, amount: { token: 'tUSD', amount: '26000000' }, why: expect.any(String) }]);
    expect(r.row).toMatchObject({ outcome: 'Refunded', reclaimed: true, panelDecision: null, deliveredAt: null, decidedAt: null });
  });

  it("a deal the seller cancelled before delivery (ADR-0073): no judgment, the whole hold back to the buyer, every check passes", async () => {
    const r = await dealRecord(cancelled.id, { operators: [...world.info.operators], party: 'buyer', encryptionSecretKey: cancelled.buyerKey });
    expect(failed(r)).toEqual([]);
    const c = checks(r);
    for (const name of [...ALWAYS, 'postings follow the outcome']) expect(c[name], name).toBe(true);
    for (const name of JUDGED) expect(c[name], name).toBeUndefined();
    expect(r.outcome).toMatchObject({ escrowState: 'Refunded', reclaimed: false });
    expect(r.settlement.postings).toEqual([{ to: cancelled.buyer.address, amount: { token: 'tUSD', amount: '26000000' }, why: expect.any(String) }]);
    expect(r.steps.map((x: J) => x.step)).toContain('settlement.cancelled');
  });

  it('sends GET requests only, and only to configured operators, even when an operator records the ciphertext elsewhere', async () => {
    const liar = await proxy(world.info.operators[1]!, { ciphertextUri: 'http://127.0.0.2:9/v1/ciphertext/x' });
    try {
      sent.length = 0;
      watching = true;
      const r = await dealRecord(released.id, { operators: [world.info.operators[0]!, liar.url], party: 'buyer', encryptionSecretKey: released.buyerKey });
      watching = false;
      expect(sent.length).toBeGreaterThan(0);
      expect(sent.filter((s) => s.method !== 'GET')).toEqual([]);
      const origins = new Set([new URL(world.info.operators[0]!).origin, new URL(liar.url).origin]);
      expect(sent.filter((s) => !origins.has(new URL(s.url).origin))).toEqual([]);
      expect(r.disagreements.map((d) => d.section)).toContain('delivery');
      expect(r.checks.filter((x) => x.check === 'ciphertext sha256').every((x) => x.ok === true)).toBe(true);
    } finally {
      watching = false;
      await liar.close();
    }
  });

  it('names an operator that serves another state, and keeps that section per operator', async () => {
    const liar = await proxy(world.info.operators[1]!, { state: 'Released' });
    try {
      const r = await dealRecord(refunded.id, { operators: [world.info.operators[0]!, liar.url], party: 'buyer' });
      const d = r.disagreements.find((x) => x.section === 'outcome');
      expect(d?.operators.sort()).toEqual([world.info.operators[0]!, liar.url].sort());
      expect((r.outcome as J).byOperator[liar.url].escrowState).toBe('Released');
      expect((r.outcome as J).byOperator[world.info.operators[0]!].escrowState).toBe('Refunded');
      expect(r.row.outcome).toBeNull();
    } finally {
      await liar.close();
    }
  });

  it('fails the commitment ID check for the operator that serves tampered terms, and names it', async () => {
    const liar = await proxy(world.info.operators[1]!, { tamperPrice: '1' });
    try {
      const r = await dealRecord(released.id, { operators: [world.info.operators[0]!, liar.url], party: 'seller' });
      expect(r.checks.filter((x) => x.ok === false).map((x) => [x.check, x.operator])).toEqual(expect.arrayContaining([['commitment ID', liar.url]]));
      expect(r.checks.find((x) => x.check === 'commitment ID' && x.operator === world.info.operators[0])?.ok).toBe(true);
      expect(r.disagreements.map((x) => x.section)).toContain('terms');
    } finally {
      await liar.close();
    }
  });

  it('agrees on the terms when one operator already serves them pruned after the final state, and keeps the whole body', async () => {
    const { id: _id, signatures: _sig, ...whole } = released.terms as J; // eslint-disable-line @typescript-eslint/no-unused-vars
    expect(isPruned((await (await realFetch(`${world.info.operators[0]}/v1/commitments/${released.id}/terms`)).json()) as J)).toBe(true);
    const unpruned = await proxy(world.info.operators[1]!, { whole });
    try {
      for (const operators of [[world.info.operators[0]!, unpruned.url], [unpruned.url, world.info.operators[0]!]]) {
        const r = await dealRecord(released.id, { operators, party: 'seller' });
        expect(r.disagreements.map((x) => x.section), operators.join(' ')).not.toContain('terms');
        expect(r.checks.filter((x) => x.check === 'commitment ID').every((x) => x.ok === true)).toBe(true);
        expect((r.terms as J).signed.deliverable).toBeDefined();
        expect((r.terms as J).signed.prunedTerms).toBeUndefined();
        expect(r.row.price).toEqual((r.terms as J).signed.price);
      }
    } finally {
      await unpruned.close();
    }
  });

  it('marks an operator that does not answer, and writes the record from the others', async () => {
    const r = await dealRecord(released.id, { operators: [world.info.operators[0]!, 'http://127.0.0.1:9'], party: 'seller' });
    expect(r.checks.find((x) => x.check === 'all operators answered')).toMatchObject({ ok: false, why: expect.stringContaining('127.0.0.1:9') });
    expect(r.operators.find((o) => o.api === 'http://127.0.0.1:9')?.answered).toBe(false);
    expect(r.outcome).toMatchObject({ escrowState: 'Released' });
  });

  it('runs as a command: writes the record to a file, reads the key from the environment and never writes it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'deal-record-'));
    dirs.push(dir);
    const out = join(dir, 'record.json');
    const script = join(import.meta.dirname, 'deal-record.ts');
    const env = { ...process.env, HOLDBACK_OPERATORS: world.info.operators.join(','), HOLDBACK_ENCRYPTION_KEY: released.buyerKey };
    const code = await new Promise<number>((resolve) => spawn(process.execPath, [script, released.id, '--as', 'buyer', '--out', out], { env, stdio: 'ignore' }).on('exit', (c) => resolve(c ?? 1)));
    expect(code).toBe(0);
    const text = readFileSync(out, 'utf8');
    expect(text).not.toContain(released.buyerKey);
    const r = JSON.parse(text) as DealRecord;
    expect(failed(r)).toEqual([]);
    expect(checks(r)['plaintext sha256']).toBe(true);
  });
});

async function proxy(target: string, lie: { state?: string; tamperPrice?: string; ciphertextUri?: string; noPostings?: boolean; txs?: Record<string, string>; refuseEvents?: { times: number; status: number }; refuseCiphertext?: boolean; whole?: J }): Promise<{ url: string; close(): Promise<void> }> {
  let refusals = 0;
  const server = createServer(async (req, res) => {
    const path = req.url ?? '/';
    if (lie.refuseCiphertext && path.startsWith('/v1/ciphertext/')) {
      res.writeHead(503, { 'content-type': 'application/problem+json' }).end(JSON.stringify({ type: 'internal', status: 503 }));
      return;
    }
    if (lie.refuseEvents && /\/events/.test(path) && refusals < lie.refuseEvents.times) {
      refusals++;
      const s = lie.refuseEvents.status;
      res.writeHead(s, { 'content-type': 'application/problem+json' }).end(JSON.stringify({ type: s === 429 ? 'rate_limited' : 'internal', status: s, ...(s === 429 ? { retryAfterSec: 0 } : {}) }));
      return;
    }
    const up = await realFetch(`${target}${path}`, { method: req.method! });
    let text = Buffer.from(await up.arrayBuffer()).toString();
    if (up.ok && (up.headers.get('content-type') ?? '').includes('json')) {
      let body = JSON.parse(text);
      if (lie.state && /^\/v1\/commitments\/0x[0-9a-f]{64}$/.test(path)) body.escrowState = lie.state;
      if (lie.tamperPrice && /\/terms$/.test(path)) body.price.amount = lie.tamperPrice;
      if (lie.whole && /\/terms$/.test(path)) { const { id, signatures } = body; body = { ...lie.whole, id, signatures }; }
      if (lie.ciphertextUri && /\/events/.test(path)) for (const e of body.items) if (e.type === 'delivery.submitted') e.payload.ciphertext.uri = lie.ciphertextUri;
      if (lie.noPostings && /\/events/.test(path)) for (const e of body.items) if (e.payload) delete e.payload.postings;
      if (lie.txs && /\/events/.test(path)) for (const e of body.items) if (lie.txs[e.type]) e.payload = { ...e.payload, tx: lie.txs[e.type] };
      text = JSON.stringify(body);
    }
    res.writeHead(up.status, { 'content-type': up.headers.get('content-type') ?? 'application/json' }).end(text);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

describe('deal-record.ts never reads a refused read as missing data (T-492)', () => {
  let refunded: Deal;
  beforeAll(async () => {
    refunded = await deal(BAD);
  }, 60_000);
  const both = (url: string) => [world.info.operators[0]!, url];

  it('retries a 429 and a 500 on the events read, and the refund is in the record', async () => {
    for (const status of [429, 500]) {
      const busy = await proxy(world.info.operators[1]!, { refuseEvents: { times: 2, status } });
      try {
        const r = await dealRecord(refunded.id, { operators: both(busy.url), party: 'buyer' });
        expect(r.checks.find((x) => x.check === 'every read answered'), String(status)).toMatchObject({ ok: true });
        expect(r.row, String(status)).toMatchObject({ outcome: 'Refunded', refundedTo: refunded.buyer.address.toLowerCase() });
        expect(r.disagreements.map((d) => d.section).filter((s) => ['terms', 'outcome', 'settlement'].includes(s)), String(status)).toEqual([]);
      } finally {
        await busy.close();
      }
    }
  }, 30_000);

  it('names a read still refused after its retries as a failed check, instead of a record that says no refund', async () => {
    const down = await proxy(world.info.operators[1]!, { refuseEvents: { times: 99, status: 429 } });
    try {
      const r = await dealRecord(refunded.id, { operators: both(down.url), party: 'buyer' });
      const c = r.checks.find((x) => x.check === 'every read answered');
      expect(c).toMatchObject({ ok: false, why: expect.stringContaining(`${down.url}: /v1/commitments/${refunded.id}/events answered 429 after 3 tries`) });
      expect(c?.why).toContain('refundedTo may read null');
    } finally {
      await down.close();
    }
  }, 30_000);

  it("reads only the configured operators' public routes: a ciphertext ID that would leave them is never fetched", async () => {
    const liar = await proxy(world.info.operators[1]!, { ciphertextUri: 'https://elsewhere.example/x' });
    watching = true;
    sent.length = 0;
    try {
      const r = await dealRecord(refunded.id, { operators: both(liar.url), party: 'buyer' });
      expect(sent.every((s) => s.method === 'GET' && [world.info.operators[0]!, liar.url].some((o) => s.url.startsWith(`${o}/`)))).toBe(true);
      expect(r.checks.find((x) => x.check === 'every read answered')).toMatchObject({ ok: true });
    } finally {
      watching = false;
      await liar.close();
    }
  }, 30_000);

  it('names a ciphertext no operator would serve, instead of only "no operator serves it"', async () => {
    const a = await proxy(world.info.operators[0]!, { refuseCiphertext: true });
    const b = await proxy(world.info.operators[1]!, { refuseCiphertext: true });
    try {
      const r = await dealRecord(refunded.id, { operators: [a.url, b.url], party: 'buyer' });
      expect(r.checks.find((x) => x.check === 'ciphertext sha256')).toMatchObject({ ok: null });
      expect(r.checks.find((x) => x.check === 'every read answered')).toMatchObject({ ok: false, why: expect.stringMatching(/\/v1\/ciphertext\/sha256:[0-9a-f]{64} answered 503 after 3 tries/) });
    } finally {
      await a.close();
      await b.close();
    }
  }, 60_000);
});

describe('deal-record.ts when a release\'s event carries no postings (T-390)', () => {
  it('on SimChain, fails the postings checks when every operator drops a release\'s postings', async () => {
    const released = await deal(GOOD);
    const fronts = await Promise.all(world.info.operators.map((op) => proxy(op, { noPostings: true })));
    try {
      const r = await dealRecord(released.id, { operators: fronts.map((f) => f.url), party: 'buyer' });
      const by = Object.fromEntries(r.checks.map((c) => [c.check, c]));
      expect(by['postings conserve the hold']?.ok).toBe(false);
      expect(by['postings follow the outcome']?.ok).toBe(false);
      expect(r.row).toMatchObject({ outcome: 'Released', paidTo: null });
    } finally {
      await Promise.all(fronts.map((f) => f.close()));
    }
  }, 60_000);
});

describe('deal-record.ts names who was paid after an early accept and a default outcome (T-627)', () => {
  const silence = (role: string, silent: boolean) => fetch(`${world.url}/adjudicators/${role}`, { method: 'POST', body: JSON.stringify({ silent }) });
  const TIMING = { offerExpiresInSec: 60, fundWithinSec: 90, deliverWithinSec: DELIVER_WITHIN_SEC, judgeWithinSec: 120, fallbackWithinSec: 120 };
  async function delivered(silent: string[]) {
    const account = async () => (await (await realFetch(`${world.url}/accounts`, { method: 'POST' })).json()) as J;
    const s = await account(), b = await account();
    const seller = new Agent([...world.info.operators], s.privateKey, Buffer.from(s.encryptionSecretKey, 'base64url'));
    const buyer = new Agent([...world.info.operators], b.privateKey, Buffer.from(b.encryptionSecretKey, 'base64url'));
    const a = world.info.adjudicators;
    const offer = await seller.offer({
      disclosure: 'public',
      template: 'checks-only', clubId: world.info.clubId, seller: seller.address,
      buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
      adjudicators: { primary: a[0]!.address, fallback: a[1]!.address, appeal: a[2]!.address },
      price: PRICE, deliverable: { kind: 'dataset', description: `customers, deal ${++n}`, format: 'text/csv' }, checks: CHECKS, cureCap: 0, timing: TIMING,
    });
    await buyer.waitFor(offer.id, ['AcceptedByAdjudicator']);
    await buyer.agreeAndFund(offer.terms, 10n ** 12n);
    for (const role of silent) await silence(role, true);
    const { delivery } = await seller.deliverAndShare(offer.terms, new TextEncoder().encode(GOOD));
    return { id: offer.id as Hex, terms: offer.terms, buyer, buyerKey: b.encryptionSecretKey as string, seller, delivery };
  }
  const final = async (d: { id: Hex; buyer: Agent }) => {
    for (let i = 0; i < 100 && !(await d.buyer.call('GET', `/v1/commitments/${d.id}`)).finalAt; i++) await new Promise((r) => setTimeout(r, 100));
  };

  it("an early accept: paidTo is the seller's payout address, the fee back to the buyer is no refund, and both postings checks pass", async () => {
    const d = await delivered(['primary']);
    try {
      expect((await d.buyer.earlyAccept(d.terms, d.delivery)).escrowState).toBe('Released');
    } finally {
      await silence('primary', false);
    }
    await final(d);
    const r = await dealRecord(d.id, { operators: [...world.info.operators], party: 'buyer', encryptionSecretKey: d.buyerKey });
    expect(checks(r)).toMatchObject({ 'postings conserve the hold': true, 'postings follow the outcome': true });
    expect(failed(r)).toEqual([]);
    expect(r.row).toMatchObject({ outcome: 'Released', paidTo: d.seller.address.toLowerCase(), refundedTo: null, decidedAt: null });
    expect(r.settlement.postings).toEqual([
      { to: d.seller.address.toLowerCase(), amount: PRICE, why: 'price to the seller' },
      { to: d.buyer.address.toLowerCase(), amount: { token: PRICE.token, amount: FEE }, why: expect.stringMatching(/^fee back to the buyer/) },
    ]);
    const mine = await dealRecord(d.id, { operators: [...world.info.operators], party: 'seller', delivery: d.delivery });
    expect(failed(mine)).toEqual([]);
    expect(mine.row).toMatchObject({ paidTo: d.seller.address.toLowerCase(), refundedTo: null });
  }, 60_000);

  it("a default outcome: refundedTo is the buyer's payment address, paidTo null, and both postings checks pass", async () => {
    const d = await delivered(['primary', 'fallback']);
    try {
      world.advance(TIMING.deliverWithinSec + TIMING.judgeWithinSec + 1);
      await d.buyer.call('POST', `/v1/commitments/${d.id}/triggers/fallback`, {}).catch(() => undefined);
      world.advance(TIMING.fallbackWithinSec + 1);
      await d.buyer.call('POST', `/v1/commitments/${d.id}/triggers/default`, {}).catch(() => undefined);
      await d.buyer.waitFor(d.id, ['Defaulted', 'Refunded'], 20_000);
      await d.buyer.call('POST', `/v1/commitments/${d.id}/triggers/apply-default`, {}).catch(() => undefined);
      expect((await d.buyer.waitFor(d.id, ['Refunded'], 20_000)).escrowState).toBe('Refunded');
    } finally {
      await silence('primary', false);
      await silence('fallback', false);
    }
    await final(d);
    for (const party of ['buyer', 'seller'] as const) {
      const r = await dealRecord(d.id, { operators: [...world.info.operators], party, ...(party === 'buyer' ? { encryptionSecretKey: d.buyerKey } : { delivery: d.delivery }) });
      expect(checks(r), party).toMatchObject({ 'postings conserve the hold': true, 'postings follow the outcome': true });
      expect(failed(r), party).toEqual([]);
      expect(r.row, party).toMatchObject({ outcome: 'Refunded', reclaimed: false, paidTo: null, refundedTo: d.buyer.address.toLowerCase() });
      expect(r.settlement.postings, party).toEqual([{ to: d.buyer.address.toLowerCase(), amount: { token: PRICE.token, amount: (BigInt(PRICE.amount) + BigInt(FEE)).toString() }, why: expect.stringMatching(/default outcome/) }]);
    }
  }, 60_000);
});

describe('deal-record.ts lists each transaction once (T-399 Finding 6)', () => {
  it('a decision that emits three events in one transaction is one transaction, under its first step', async () => {
    const released = await deal(GOOD);
    const fund = `0x${'1'.repeat(64)}`, decide = `0x${'2'.repeat(64)}`;
    const txs = { 'hold.funded': fund, 'judgment.decided': decide, 'settlement.released': decide, 'key.released': decide };
    const fronts = await Promise.all(world.info.operators.map((op) => proxy(op, { txs })));
    try {
      const r = await dealRecord(released.id, { operators: fronts.map((f) => f.url), party: 'buyer' });
      const first = (r.steps as J[]).map((x) => x.step).find((x) => ['judgment.decided', 'settlement.released', 'key.released'].includes(x));
      expect((r.settlement as J).transactions).toEqual([{ step: 'hold.funded', tx: fund, url: null }, { step: first, tx: decide, url: null }]);
      expect(r.row.transactions).toEqual([fund, decide]);
    } finally {
      await Promise.all(fronts.map((f) => f.close()));
    }
  }, 60_000);
});

describe('deal-record.ts shows late work accepted by a mutual settlement (SC-5b)', () => {
  const buyer = `0x${'b1'.repeat(20)}`, hash = `0x${'de'.repeat(32)}`;
  const log = (over: { delivered?: boolean; keyReleased?: boolean } = {}) => [
    { seq: 1, type: 'commitment.offered', payload: {} },
    { seq: 4, type: 'hold.funded', payload: {} },
    ...(over.delivered ? [{ seq: 5, type: 'delivery.submitted', payload: {} }] : []),
    { seq: 6, type: 'commitment.settled', payload: { payouts: [], keyReleased: over.keyReleased ?? true } },
    ...((over.keyReleased ?? true) ? [{ seq: 7, type: 'key.released', payload: { recipient: buyer, envelope: {}, path: 'mutual settlement' } }] : []),
  ];

  it('names late work in one line, with the delivery hash from the party\'s own signed settlement, since no event carries it', () => {
    const late = lateWorkOf(log(), { commitmentId: `0x${'11'.repeat(32)}`, deliveryHash: hash.toUpperCase().replace('0X', '0x') });
    expect(late).toEqual({ deliveryHash: hash, keyReleasedTo: buyer });
    expect(lateWorkLine(late!)).toBe(`The work was delivered late and accepted by a mutual settlement, which released its key to ${buyer}; delivery hash ${hash}.`);
    expect(lateWorkLine(lateWorkOf(log())!)).toMatch(/; delivery hash not confirmed \(pass your signed settlement and the delivery: --settlement <file> --delivery <file>\)\.$/);
  });

  it('does not call a settlement late work when a delivery was posted, or when it released no key', () => {
    expect(lateWorkOf(log({ delivered: true }))).toBeNull();
    expect(lateWorkOf(log({ keyReleased: false }))).toBeNull();
    expect(lateWorkOf([{ seq: 2, type: 'key.released', payload: { path: 'mutual settlement', recipient: buyer } }, { seq: 6, type: 'commitment.settled', payload: { keyReleased: true } }])).toBeNull();
  });

  it('on a deal that settled late work, binds the party\'s settlement and delivery to it, and names no hash for a signed draft that never settled', async () => {
    const account = async () => (await (await realFetch(`${world.url}/accounts`, { method: 'POST' })).json()) as J;
    const s = await account(), b = await account();
    const seller = new Agent([...world.info.operators], s.privateKey, Buffer.from(s.encryptionSecretKey, 'base64url'));
    const buyer = new Agent([...world.info.operators], b.privateKey, Buffer.from(b.encryptionSecretKey, 'base64url'));
    const a = world.info.adjudicators;
    const offer = await seller.offer({
      disclosure: 'public',
      template: 'checks-only', clubId: world.info.clubId, seller: seller.address, buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
      adjudicators: { primary: a[0]!.address, fallback: a[1]!.address, appeal: a[2]!.address }, price: PRICE, deliverable: { kind: 'dataset', description: `customers, late ${++n}`, format: 'text/csv' }, checks: CHECKS,
      timing: { offerExpiresInSec: 60, fundWithinSec: 90, deliverWithinSec: DELIVER_WITHIN_SEC },
    });
    await buyer.waitFor(offer.id, ['AcceptedByAdjudicator']);
    await buyer.agreeAndFund(offer.terms, 10n ** 12n);
    await buyer.waitFor(offer.id, ['Held']);
    const unposted = async (work: string) => {
      const { prepared, intent } = await seller.prepareDelivery(offer.terms, new TextEncoder().encode(work));
      return (await seller.sign(prepared, intent)).body;
    };
    const late = await unposted(GOOD), other = await unposted(`${GOOD}3,grace@example.com\n`);
    const settle = async (delivery: J) => {
      const nonce = freshNonce();
      const p = await buyer.call('POST', '/v1/prepare/settlement', { commitmentId: offer.id, nonce, toSellerBps: 7000, delivery });
      const intent: Intent = { kind: 'settlement', terms: offer.terms, payouts: p.submit.body.payouts, releaseKey: true, deliveryHash: deliveryHashOf(delivery), nonce, delivery };
      const mine = await buyer.sign(p, intent), theirs = await seller.sign(p, intent);
      return { ...mine.body, sellerSignature: theirs.body.sellerSignature, path: mine.path };
    };
    const draft = await settle(other);
    const real = await settle(late);
    const { path, ...body } = real;
    expect((await buyer.call('POST', path, body)).escrowState).toBe('Settled');
    const record = (settlement: J, delivery: J) => dealRecord(offer.id, { operators: [...world.info.operators], party: 'buyer', settlement, delivery });
    const good = await record(body, late);
    expect(checks(good)).toMatchObject({ 'late work: the settlement is the one that settled': true, 'late work: settlement names the delivery': true });
    expect(checks(good)).toMatchObject({ 'postings conserve the hold': true, 'postings follow the outcome': true });
    expect(good.row).toMatchObject({ paidTo: seller.address, refundedTo: buyer.address, outcome: 'Settled' });
    expect(good.row.lateWork).toBe(true);
    expect((good.outcome as J).lateWork).toEqual({ deliveryHash: deliveryHashOf(late).toLowerCase(), keyReleasedTo: buyer.address });
    const { path: _p, ...draftBody } = draft; // eslint-disable-line @typescript-eslint/no-unused-vars
    const forged = await record(draftBody, other);
    expect(checks(forged)).toMatchObject({ 'late work: the settlement is the one that settled': true, 'late work: settlement names the delivery': false });
    expect((forged.outcome as J).lateWork).toEqual({ deliveryHash: null, keyReleasedTo: buyer.address });
    const changed = await record({ ...body, payouts: [...body.payouts].reverse() }, late);
    expect(checks(changed)['late work: the settlement is the one that settled']).toBe(false);
    expect(checks(await record(null, late))['late work: the settlement is the one that settled']).toBeNull();
  }, 60_000);
});

describe('deal-record.ts on a held reject (T-625)', () => {
  it('passes "judgment names the delivery" for a published, unsigned record, held and after a settlement', async () => {
    const account = async () => (await (await realFetch(`${world.url}/accounts`, { method: 'POST' })).json()) as J;
    const s = await account(), b = await account();
    const seller = new Agent([...world.info.operators], s.privateKey, Buffer.from(s.encryptionSecretKey, 'base64url'));
    const buyer = new Agent([...world.info.operators], b.privateKey, Buffer.from(b.encryptionSecretKey, 'base64url'));
    const a = world.info.adjudicators;
    const offer = await seller.offer({
      disclosure: 'public',
      template: 'default', clubId: world.info.clubId, seller: seller.address,
      buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
      adjudicators: { primary: a[0]!.address, fallback: a[1]!.address, appeal: a[2]!.address },
      price: PRICE, deliverable: { kind: 'document', description: `a note, deal ${++n}`, format: 'text/plain' }, checks: [],
      rubric: { passThreshold: 300, criteria: [{ id: 'ok', description: 'Fine.', weight: 1, anchors: { '0': 'No', '2': 'Partly', '4': 'Yes' } }] },
      timing: { judgeWithinSec: 87_000, appealDecideSec: 87_000 },
    });
    await buyer.waitFor(offer.id, ['AcceptedByAdjudicator']);
    await buyer.agreeAndFund(offer.terms, 10n ** 12n);
    await seller.deliver(offer.terms, new TextEncoder().encode('a note that says FAIL-ME'));
    for (let i = 0; i < 200; i++, await new Promise((r) => setTimeout(r, 100))) if (await buyer.call('GET', `/v1/commitments/${offer.id}/judgment`).catch(() => null)) break;
    expect((await buyer.call('GET', `/v1/commitments/${offer.id}`)).escrowState).toBe('Delivered');
    const held = await dealRecord(offer.id, { operators: [...world.info.operators], party: 'buyer', encryptionSecretKey: b.encryptionSecretKey });
    expect(checks(held)['judgment names the delivery']).toBe(true);
    expect((held.checks.find((c) => c.check === 'judgment names the delivery') as J)?.how).toMatch(/not signed into a decision/);
    const posted = (await buyer.call('GET', `/v1/commitments/${offer.id}/events?limit=200`)).items.find((e: J) => e.type === 'delivery.submitted').payload;
    const prepared = await buyer.call('POST', '/v1/prepare/settlement', { commitmentId: offer.id, nonce: freshNonce(), toSellerBps: 5000 });
    const intent = { kind: 'settlement', terms: offer.terms, payouts: prepared.submit.body.payouts, releaseKey: prepared.submit.body.releaseKey, deliveryHash: posted.deliveryHash, nonce: prepared.submit.body.nonce } as Intent;
    const byBuyer = await buyer.sign(prepared, intent);
    const bySeller = await seller.sign(prepared, intent);
    await buyer.call('POST', byBuyer.path, { ...byBuyer.body, sellerSignature: bySeller.body.sellerSignature });
    expect((await buyer.waitFor(offer.id, ['Settled'])).escrowState).toBe('Settled');
    const settled = await dealRecord(offer.id, { operators: [...world.info.operators], party: 'buyer', encryptionSecretKey: b.encryptionSecretKey });
    expect(checks(settled)['judgment names the delivery']).toBe(true);
  }, 60_000);
});
