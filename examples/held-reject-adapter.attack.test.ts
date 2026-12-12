import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startSimWorld, type SimWorld } from '@holdback/operator';
import type { Hex } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Agent } from './agent.ts';
import { deliveryFrom, heldView } from './held-reject.ts';
import { config as shipped, startSellerAdapter, type RunningAdapter, type SellerAdapterConfig } from './seller-adapter.ts';
import { startStubSellerApi, type StubSellerApi } from './seller-adapter-stub.ts';
import { openOwnEnvelope } from './verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const SAMPLE = JSON.parse(readFileSync(fileURLToPath(new URL('../fixtures/data/audit-report/report.json', import.meta.url)), 'utf8'));
const SMALL = { commit: SAMPLE.commit as string, files: SAMPLE.filesReviewed as string[], lines: 3000 };

async function proxy(target: string) {
  const o = { lie: undefined as undefined | { id: string; state: J; record: J }, reads: [] as string[], failPostOnce: undefined as undefined | RegExp, failed: [] as string[] };
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const path = req.url ?? '/';
    if (req.method === 'GET') o.reads.push(path);
    if (o.failPostOnce && req.method === 'POST' && o.failPostOnce.test(path)) {
      o.failPostOnce = undefined;
      o.failed.push(path);
      return void res.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ type: 'unavailable', detail: 'red team: this POST never reached the operator' }));
    }
    if (o.lie && req.method === 'GET' && path === `/v1/commitments/${o.lie.id}`) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(o.lie.state));
    if (o.lie && req.method === 'GET' && path === `/v1/commitments/${o.lie.id}/judgment`) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(o.lie.record));
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string' && k !== 'host' && k !== 'content-length') headers[k] = v;
    const r = await fetch(`${target}${path}`, { method: req.method ?? "GET", headers, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) });
    const body = Buffer.from(await r.arrayBuffer());
    res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/json' }).end(body);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return { ...o, o, url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => server.close(() => r())) };
}

let world: SimWorld;
let stub: StubSellerApi | undefined;
const adapters: RunningAdapter[] = [];
const closers: Array<() => Promise<void>> = [];
const dirs: string[] = [];
const acct = (label: string) => world.info.accounts.find((a) => a.label === label)!;
const agent = (label: string) => new Agent(world.info.operators, acct(label).privateKey as Hex, Buffer.from(acct(label).encryptionSecretKey, 'base64url'));
const fresh = async () => {
  const a = (await (await fetch(`${world.url}/accounts`, { method: 'POST' })).json()) as J;
  return new Agent(world.info.operators, a.privateKey as Hex, Buffer.from(a.encryptionSecretKey, 'base64url'));
};
beforeAll(async () => {
  world = await startSimWorld({ env: {}, onError: () => {} });
});
afterAll(async () => {
  await world.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
afterEach(async () => {
  for (const a of adapters.splice(0)) await a.close();
  for (const c of closers.splice(0)) await c();
  await stub?.close();
  stub = undefined;
});

async function heldDeal(buyerLabel: string, over: Partial<SellerAdapterConfig> = {}) {
  const p = await proxy(world.info.operators[0]!);
  closers.push(p.close);
  stub = await startStubSellerApi({ port: 0, pollsUntilComplete: 0, report: 'fail-me' });
  const [primary, fallback, appeal] = world.info.adjudicators.map((a) => a.address);
  const dir = mkdtempSync(join(tmpdir(), 't625-attack-'));
  dirs.push(dir);
  const running = await startSellerAdapter(
    { ...shipped, port: 0, sellerApi: stub.api, clubId: world.info.clubId, adjudicators: { primary: primary!, fallback: fallback!, appeal: appeal! }, journal: join(dir, 'journal.json'), pollMs: 50, log: () => {}, rubricTiming: { judgeWithinSec: 87_000, appealDecideSec: 87_000 }, ...over },
    { HOLDBACK_KEY: acct('seller-1').privateKey, HOLDBACK_OPERATORS: [p.url, world.info.operators[1]!].join(',') },
  );
  adapters.push(running);
  const buyer = world.info.accounts.some((a) => a.label === buyerLabel) ? agent(buyerLabel) : await fresh();
  const res = await fetch(`${running.url}/quote`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ buyer: buyer.address, buyerEncryptionPublicKey: buyer.encryptionPublicKey, scope: SMALL, options: { panel: true } }) });
  const quote = (await res.json()) as J;
  expect(res.status, JSON.stringify(quote)).toBe(200);
  const id = quote.commitmentId as Hex;
  await buyer.waitFor(id, ['AcceptedByAdjudicator']);
  const terms = await buyer.call('GET', `/v1/commitments/${id}/terms`);
  delete terms.id;
  delete terms.signatures;
  await buyer.agreeAndFund(terms, 6_000_000_000n);
  let view = await heldView(buyer, id);
  for (const end = Date.now() + 30_000; !view.held && Date.now() < end; view = await heldView(buyer, id)) await new Promise((r) => setTimeout(r, 100));
  return { running, buyer, id, view, terms, p };
}

describe('attack.share-delivery: who gets the seller\'s signed delivery (T-625)', () => {
  it('attack.share-delivery-one-stale-operator: a refunded deal is not shared on one operator\'s stale answer', async () => {
    const { running, buyer, id, view, terms, p } = await heldDeal('buyer-1');
    expect(view).toMatchObject({ escrowState: 'Delivered', held: true });
    const staleState = await buyer.call('GET', `/v1/commitments/${id}`);
    const staleRecord = await buyer.call('GET', `/v1/commitments/${id}/judgment`);
    expect(staleRecord).toMatchObject({ role: 'primary', aggregate: { decision: 'reject' } });
    world.advance(87_000);
    expect((await buyer.waitFor(id, ['Refunded'], 60_000)).escrowState).toBe('Refunded');
    await expect(deliveryFrom(buyer, running.url, id)).rejects.toThrow(/404/);
    p.o.lie = { id, state: staleState, record: staleRecord };
    let shared: J = null;
    try {
      shared = await deliveryFrom(buyer, running.url, id);
    } catch {
      shared = null;
    }
    if (shared) {
      const opened = await openOwnEnvelope(await buyer.envelopeMaterial(terms, shared));
      expect(opened.deliveryHash).toBeTruthy();
    }
    expect(shared, 'the adapter handed a refunded deal\'s delivery to the buyer on one stale operator\'s answer').toBeNull();
  }, 120_000);

  it('attack.share-delivery-replayed-url: a third party replaying the buyer\'s signed URL gets 404', async () => {
    const { running, buyer, id } = await heldDeal('buyer-2');
    const at = Math.floor(Date.now() / 1000);
    const nonce = 'aa'.repeat(16);
    const signature = await buyer.account.signMessage({ message: `crow.delivery:${id}:${at}:${nonce}` });
    const url = `${running.url}/deals/${id}/delivery?at=${at}&nonce=${nonce}&signature=${signature}`;
    expect((await fetch(url)).status).toBe(200);
    const replay = await fetch(url, { headers: { 'x-forwarded-for': '203.0.113.9' } });
    expect(replay.status, 'a replayed URL is answered with the signed delivery').toBe(404);
  }, 90_000);

  it('attack.share-delivery-read-amplification: a burst of 50 signed requests costs at most 10 decisions, the rest 429', async () => {
    const { running, buyer, id, p } = await heldDeal('buyer-3');
    const at = Math.floor(Date.now() / 1000);
    const urls = await Promise.all(Array.from({ length: 50 }, async (_, i) => {
      const nonce = i.toString(16).padStart(16, '0');
      const signature = await buyer.account.signMessage({ message: `crow.delivery:${id}:${at}:${nonce}` });
      return `${running.url}/deals/${id}/delivery?at=${at}&nonce=${nonce}&signature=${signature}`;
    }));
    const before = p.o.reads.filter((r) => r.startsWith(`/v1/commitments/${id}`)).length;
    const statuses = await Promise.all(urls.map((u) => fetch(u).then((r) => r.status)));
    const after = p.o.reads.filter((r) => r.startsWith(`/v1/commitments/${id}`)).length;
    expect(statuses.every((s) => s === 200 || s === 429), statuses.join(',')).toBe(true);
    expect(statuses).toContain(200);
    expect(after - before, `${after - before} operator reads for 50 delivery requests`).toBeLessThanOrEqual(20);
  }, 90_000);

  it('attack.share-delivery-stranger: another key, an upper-case ID or a future time gets 404', async () => {
    const { running, buyer, id } = await heldDeal('buyer-4');
    const stranger = new Agent(world.info.operators, generatePrivateKey(), new Uint8Array(32));
    const at = Math.floor(Date.now() / 1000);
    const n = (i: number) => i.toString(16).padStart(16, '0');
    const url = (deal: string, t: number, nonce: string, sig: string) => `${running.url}/deals/${deal}/delivery?at=${t}&nonce=${nonce}&signature=${sig}`;
    const theirs = await stranger.account.signMessage({ message: `crow.delivery:${id}:${at}:${n(1)}` });
    expect((await fetch(url(id, at, n(1), theirs))).status).toBe(404);
    const upper = `0x${id.slice(2).toUpperCase()}`;
    const mine = await buyer.account.signMessage({ message: `crow.delivery:${id}:${at}:${n(2)}` });
    expect((await fetch(url(upper, at, n(2), mine))).status).toBe(200);
    const signedUpper = await buyer.account.signMessage({ message: `crow.delivery:${upper}:${at}:${n(3)}` });
    expect((await fetch(url(upper, at, n(3), signedUpper))).status).toBe(404);
    const future = at + 3_600;
    const late = await buyer.account.signMessage({ message: `crow.delivery:${id}:${future}:${n(4)}` });
    expect((await fetch(url(id, future, n(4), late))).status).toBe(404);
    const bare = await buyer.account.signMessage({ message: `crow.delivery:${id}:${at}` });
    expect((await fetch(`${running.url}/deals/${id}/delivery?at=${at}&signature=${bare}`)).status).toBe(404);
  }, 90_000);

  it('attack.share-delivery-no-oracle: a stranger gets the same 404 for a held deal and an unknown deal', async () => {
    const { running, id } = await heldDeal('buyer-5');
    const stranger = new Agent(world.info.operators, generatePrivateKey(), new Uint8Array(32));
    const unknown = `0x${'ab'.repeat(32)}`;
    const answer = async (deal: string, i: number) => {
      const at = Math.floor(Date.now() / 1000);
      const nonce = i.toString(16).padStart(16, '0');
      const signature = await stranger.account.signMessage({ message: `crow.delivery:${deal}:${at}:${nonce}` });
      const r = await fetch(`${running.url}/deals/${deal}/delivery?at=${at}&nonce=${nonce}&signature=${signature}`);
      return [r.status, await r.text()];
    };
    expect(await answer(id, 1)).toEqual(await answer(unknown, 2));
  }, 90_000);

  it('attack.share-delivery-resend-records-other-bytes: after a failed send, the journal names the delivered bytes', async () => {
    const p = await proxy(world.info.operators[0]!);
    closers.push(p.close);
    stub = await startStubSellerApi({ port: 0, pollsUntilComplete: 0, report: 'fail-me' });
    const [primary, fallback, appeal] = world.info.adjudicators.map((a) => a.address);
    const dir = mkdtempSync(join(tmpdir(), 't625-attack-'));
    dirs.push(dir);
    const lines: string[] = [];
    p.o.failPostOnce = /^\/v1\/commitments\/0x[0-9a-f]{64}\/deliver/;
    const s = stub;
    const running = await startSellerAdapter(
      { ...shipped, port: 0, sellerApi: stub.api, clubId: world.info.clubId, adjudicators: { primary: primary!, fallback: fallback!, appeal: appeal! }, journal: join(dir, 'journal.json'), pollMs: 50, rubricTiming: { judgeWithinSec: 87_000, appealDecideSec: 87_000 }, log: (l: string) => { lines.push(l); if (/deliver/.test(l) && p.o.failed.length) s.setReport('ok'); } },
      { HOLDBACK_KEY: acct('seller-1').privateKey, HOLDBACK_OPERATORS: [p.url, world.info.operators[1]!].join(',') },
    );
    adapters.push(running);
    const buyer = await fresh();
    const res = await fetch(`${running.url}/quote`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ buyer: buyer.address, buyerEncryptionPublicKey: buyer.encryptionPublicKey, scope: SMALL, options: { panel: true } }) });
    const quote = (await res.json()) as J;
    expect(res.status, JSON.stringify(quote)).toBe(200);
    const id = quote.commitmentId as Hex;
    await buyer.waitFor(id, ['AcceptedByAdjudicator']);
    const terms = await buyer.call('GET', `/v1/commitments/${id}/terms`);
    delete terms.id;
    delete terms.signatures;
    await buyer.agreeAndFund(terms, 6_000_000_000n);
    await buyer.waitFor(id, ['Delivered', 'Released', 'Refunded'], 30_000);
    for (const end = Date.now() + 10_000; Date.now() < end && running.deals().find((d) => d.id === id)?.stage !== 'delivered'; ) await new Promise((r) => setTimeout(r, 50));
    expect(p.o.failed.length, 'the first delivery POST was failed').toBe(1);
    const posted = (await buyer.call('GET', `/v1/commitments/${id}/events?limit=200`)).items.find((e: J) => e.type === 'delivery.submitted').payload;
    const deal = running.deals().find((d) => d.id === id) as J;
    const note = String(deal.note);
    const said = lines.filter((l) => l.includes(id) && /preflight|deliver/.test(l)).join(' | ');
    expect(note, `delivered ${posted.plaintextSha256}; the journal says "${note}"; the log says ${said.slice(0, 400)}`).toContain(String(posted.plaintextSha256).replace(/^sha256:/, ''));
  }, 90_000);
});
