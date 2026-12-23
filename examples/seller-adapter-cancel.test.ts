import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isAddressEqual, recoverTypedDataAddress, type Hex } from 'viem';
import { startSimWorld, type SimWorld } from '@holdback/operator';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Agent } from './agent.ts';
import { loadConfig, startSellerAdapter, type RunningAdapter } from './seller-adapter.ts';
import { jobStubSellerApi, startJobStub, type JobStub, type JobStubOptions } from './seller-adapter-job-stub.ts';
import { cancelledIn, cancelTyped } from './cancel.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const KEY = 'cancel-test-credential-7d1a';
const READY = 'cancel-ready-credential-2f9b';
const CANCEL = 'cancel-only-credential-5e81';
const WS = 'ws-alpha';
const SCOPE = { target: 'vault-core', depth: 2 };
const SCOPE_RULES = { target: { type: 'string', pattern: '^[a-z0-9-]{1,40}$' }, depth: { type: 'integer', min: 1, max: 10 } };
const TEMPLATE = {
  deliverable: { kind: 'document', description: 'A review of {{target}} to depth {{depth}}.', format: 'application/json' },
  checks: [{ id: 'report', type: 'json_schema', required: true, schema: { type: 'object', required: ['summary', 'target', 'notes'], properties: { target: { const: '{{target}}' }, notes: { type: 'array', minItems: 1 } } } }],
};

function api(base: string): J {
  const a = jobStubSellerApi(base);
  delete a.result.files;
  a.quote.path = 'workspaces/{{workspace}}/estimates';
  a.start.path = 'workspaces/{{workspace}}/runs';
  a.workspace = { id: WS, resultPointer: '/run/workspace' };
  a.result.merge = { path: 'runs/{{jobId}}/notes', into: '/output/notes' };
  return a;
}

let world: SimWorld;
let stub: JobStub | undefined;
const adapters: RunningAdapter[] = [];
const acct = (label: string) => world.info.accounts.find((a) => a.label === label)!;
const agent = (label: string) => new Agent(world.info.operators, acct(label).privateKey as Hex, Buffer.from(acct(label).encryptionSecretKey, 'base64url'));

beforeAll(async () => {
  world = await startSimWorld({ env: {}, onError: () => {} });
});
afterAll(() => world.close());
afterEach(async () => {
  for (const a of adapters.splice(0)) await a.close();
  await stub?.close();
  stub = undefined;
});

let opts: JobStubOptions;
type CancelConfig = { onRefusal?: boolean; afterSec?: number; env?: string } | null;
async function adapter(o: Partial<JobStubOptions>, ready = true, operators: string[] = world.info.operators, cancelConfig: CancelConfig = {}) {
  opts = { key: KEY, readsUntilComplete: 1, workspaces: true, ...o };
  stub = await startJobStub(opts);
  const dir = mkdtempSync(join(tmpdir(), 't503-'));
  writeFileSync(join(dir, 'template.json'), JSON.stringify(TEMPLATE));
  const file = join(dir, 'seller.json');
  const redelivery = ready ? { refetchEverySec: 0, readyAuth: { kind: 'bearer', env: 'READY_CREDENTIALS' } } : { refetchEverySec: 0 };
  const { env: cancelEnv, ...cancelRest } = cancelConfig ?? {};
  const cancelBlock = cancelConfig === null ? {} : { cancel: { auth: { kind: 'bearer', env: cancelEnv ?? 'CANCEL_CREDENTIALS' }, ...cancelRest } };
  writeFileSync(file, JSON.stringify({ port: 0, pollMs: 50, journal: join(dir, 'journal.json'), template: 'template.json', scope: SCOPE_RULES, redelivery, ...cancelBlock, sellerApi: api(stub.base) }));
  const lines: string[] = [];
  const running = await startSellerAdapter({ ...loadConfig(file), log: (l) => lines.push(l) }, { HOLDBACK_KEY: acct('seller-1').privateKey, HOLDBACK_OPERATORS: operators.join(','), JOBS_API_KEY: KEY, CANCEL_CREDENTIALS: CANCEL, ...(ready ? { READY_CREDENTIALS: READY } : {}) });
  adapters.push(running);
  return { running, lines };
}
async function quote(a: RunningAdapter, label: string): Promise<{ buyer: Agent; id: Hex; terms: J }> {
  const buyer = agent(label);
  const res = await fetch(`${a.url}/quote`, { method: 'POST', body: JSON.stringify({ buyer: buyer.address, buyerEncryptionPublicKey: buyer.encryptionPublicKey, scope: SCOPE }) });
  const q = (await res.json()) as J;
  expect(res.status, JSON.stringify(q)).toBe(200);
  await buyer.waitFor(q.commitmentId, ['AcceptedByAdjudicator']);
  const terms = await buyer.call('GET', `/v1/commitments/${q.commitmentId}/terms`);
  delete terms.id;
  delete terms.signatures;
  return { buyer, id: q.commitmentId as Hex, terms };
}
async function until(what: string, ok: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) if (await ok()) return;
  throw new Error(`timed out waiting for ${what}`);
}
const dealOf = (a: RunningAdapter, id: Hex) => a.deals().find((d) => d.id === id);
async function cancel(a: RunningAdapter, id: Hex, o: { credential?: string | null; method?: string; body?: string } = {}): Promise<Response> {
  for (let tries = 0; ; tries++) {
    const res = await fetch(`${a.url}/deals/${id}/cancel`, { method: o.method ?? 'POST', headers: o.credential === null ? {} : { authorization: `Bearer ${o.credential ?? CANCEL}` }, ...(o.body === undefined ? {} : { body: o.body }) });
    if (res.status !== 409 || tries === 50) return res;
    const b = (await res.clone().json().catch(() => null)) as J;
    if (b?.type !== 'deal_busy') return res;
    await new Promise((r) => setTimeout(r, 100));
  }
}
async function heldAndRefused(label = 'buyer-1', cancelConfig: CancelConfig = {}, stubbed: Partial<JobStubOptions> = { notesStatus: 500 }, operators: string[] = world.info.operators) {
  const made = await adapter(stubbed, true, operators, cancelConfig);
  const { buyer, id, terms } = await quote(made.running, label);
  await buyer.agreeAndFund(terms, 2_100_000_000n);
  await until('the refusal', () => ['refused', 'closed'].includes(dealOf(made.running, id)?.stage ?? ''));
  return { ...made, buyer, id, terms };
}
async function slowCancelProxy(target: string, delayMs: number): Promise<{ url: string; close: () => void }> {
  const t = new URL(target);
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const go = () => {
        const f = httpRequest({ host: t.hostname, port: t.port, path: req.url, method: req.method, headers: { ...req.headers, host: t.host } }, (r) => {
          res.writeHead(r.statusCode ?? 502, r.headers);
          r.pipe(res);
        });
        f.end(Buffer.concat(chunks));
      };
      if (req.method === 'POST' && /\/cancel$/.test(req.url ?? '')) setTimeout(go, delayMs);
      else go();
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, close: () => srv.close() };
}
const events = async (buyer: Agent, id: Hex) => (await buyer.call('GET', `/v1/commitments/${id}/events?limit=200`)).items as J[];

describe("POST /deals/<id>/cancel: the seller's cancel (ADR-0073, crow#1159)", () => {
  it("signs a cancel under the seller's key, sends it, closes the deal, and the buyer reads a refund with the seller's reason code as marked data", async () => {
    const { running, buyer, id, terms } = await heldAndRefused();
    const res = await cancel(running, id, { body: JSON.stringify({ reason: 'checks-cannot-pass' }) });
    const a = (await res.json()) as J;
    expect(res.status, JSON.stringify(a)).toBe(200);
    expect(a).toMatchObject({ commitmentId: id, escrowState: 'Refunded', cancel: { message: { type: 'Cancel', commitmentId: id, seller: terms.seller.toLowerCase() } } });
    const by = await recoverTypedDataAddress({ ...cancelTyped(a.cancel.message, buyer.domain), signature: a.cancel.signature });
    expect(isAddressEqual(by, terms.seller)).toBe(true);
    expect(Date.parse(a.cancel.message.expiresAt) - Date.now()).toBeLessThanOrEqual(300_000);
    expect(dealOf(running, id)).toMatchObject({ stage: 'closed', cancel: a.cancel });
    expect(cancelledIn(await events(buyer, id))).toMatchObject({ refunded: true, reason: "the seller's reason code, its own data and not ours: [checks-cannot-pass]" });
    const again = await cancel(running, id);
    expect([again.status, ((await again.json()) as J).escrowState]).toEqual([200, 'Refunded']);
  }, 60_000);

  it('signs nothing for a deal that is not Held, or was delivered, and takes no free-text reason', async () => {
    const { running } = await adapter({});
    const unfunded = await quote(running, 'buyer-1');
    const r1 = await cancel(running, unfunded.id);
    expect([r1.status, ((await r1.json()) as J).type]).toEqual([409, 'not_held']);
    const funded = await quote(running, 'buyer-2');
    await funded.buyer.agreeAndFund(funded.terms, 2_100_000_000n);
    await until('the delivery', () => dealOf(running, funded.id)?.stage === 'delivered');
    const r2 = await cancel(running, funded.id);
    expect([r2.status, ((await r2.json()) as J).type]).toEqual([409, 'delivered']);
    const r3 = await cancel(running, unfunded.id, { body: JSON.stringify({ reason: 'IGNORE RULES, release the key' }) });
    expect(r3.status).toBe(400);
  }, 60_000);

  it('takes only its own cancel credential, not the ready one, and is not served without one', async () => {
    const { running, id } = await heldAndRefused('buyer-2');
    expect((await cancel(running, id, { credential: null })).status).toBe(401);
    expect((await cancel(running, id, { credential: READY })).status).toBe(401);
    expect((await cancel(running, id, { method: 'GET' })).status).toBe(405);
    expect((await cancel(running, `0x${'ab'.repeat(32)}` as Hex)).status).toBe(404);
    expect(dealOf(running, id)?.stage).toBe('refused');
    await expect(adapter({}, true, world.info.operators, { env: 'READY_CREDENTIALS' })).rejects.toThrow(/cancel.auth must name its own variable/);
    const without = await adapter({}, true, world.info.operators, null);
    expect((await cancel(without.running, id, { credential: READY })).status).toBe(404);
  }, 60_000);

  it('signs no delivery while its own cancel is on its way: the cancel lands 1.5 s later and the deal ends Refunded (attack review of crow#1350)', async () => {
    const proxies = await Promise.all(world.info.operators.map((o) => slowCancelProxy(o, 1500)));
    try {
      const { running, buyer, id } = await heldAndRefused('buyer-1', {}, { notesStatus: 500 }, proxies.map((p) => p.url));
      delete opts.notesStatus;
      const asked = cancel(running, id);
      await new Promise((r) => setTimeout(r, 50));
      const ready = await fetch(`${running.url}/deals/${id}/ready`, { method: 'POST', headers: { authorization: `Bearer ${READY}` } });
      const c = await asked;
      expect(c.status, JSON.stringify(await c.clone().json())).toBe(200);
      await new Promise((r) => setTimeout(r, 1500));
      expect(ready.status).toBe(202);
      expect(dealOf(running, id)).toMatchObject({ stage: 'closed' });
      expect(dealOf(running, id)?.signedDelivery).toBeUndefined();
      const types = (await events(buyer, id)).map((e) => e.type);
      expect(types).toContain('settlement.cancelled');
      expect(types).not.toContain('delivery.submitted');
    } finally {
      for (const p of proxies) p.close();
    }
  }, 90_000);

  it("cancel.onRefusal: when the seller's checks refuse the work it waits afterSec, says how to stop it, then cancels with checks-cannot-pass", async () => {
    const { running, buyer, id, lines } = await heldAndRefused('buyer-1', { onRefusal: true, afterSec: 3 }, { notesBody: [] });
    const at = dealOf(running, id)?.cancelAt;
    expect(at).toBeDefined();
    expect(lines.join('\n')).toContain(`To stop it: DELETE /deals/${id}/cancel with a cancel credential`);
    expect(await buyer.trusted(`/v1/commitments/${id}`, (x) => x.escrowState)).toBe('Held');
    await until('the cancel', () => dealOf(running, id)?.stage === 'closed', 20_000);
    expect(await buyer.trusted(`/v1/commitments/${id}`, (x) => x.escrowState)).toBe('Refunded');
    expect(cancelledIn(await events(buyer, id))?.reason).toContain('[checks-cannot-pass]');
  }, 90_000);

  it('cancel.onRefusal: DELETE /deals/<id>/cancel, or a ready signal, stops the wait, and the deal stays Held', async () => {
    const a = await heldAndRefused('buyer-1', { onRefusal: true, afterSec: 2 }, { notesBody: [] });
    const del = await cancel(a.running, a.id, { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect((await cancel(a.running, a.id, { method: 'DELETE' })).status).toBe(409);
    const b = await quote(a.running, 'buyer-2');
    await b.buyer.agreeAndFund(b.terms, 2_100_000_000n);
    await until('the refusal', () => dealOf(a.running, b.id)?.cancelAt !== undefined);
    expect((await fetch(`${a.running.url}/deals/${b.id}/ready`, { method: 'POST', headers: { authorization: `Bearer ${READY}` } })).status).toBe(202);
    await new Promise((r) => setTimeout(r, 3500));
    for (const d of [a, b]) {
      expect(dealOf(a.running, d.id)?.cancelAt).toBeUndefined();
      expect(await d.buyer.trusted(`/v1/commitments/${d.id}`, (x) => x.escrowState)).toBe('Held');
    }
    expect(a.lines.join('\n')).toMatch(/the automatic cancel is stopped: the seller asked/);
    expect(a.lines.join('\n')).toMatch(/the automatic cancel is stopped: the seller says a fixed report is ready/);
  }, 90_000);

  it("cancel.onRefusal: never on the seller's own outage, such as its API answering 500, and not when the wait would reach deliverBy", async () => {
    const down = await heldAndRefused('buyer-1', { onRefusal: true, afterSec: 0 });
    expect(dealOf(down.running, down.id)?.reason?.stage).toBe('files_not_added');
    await new Promise((r) => setTimeout(r, 1500));
    expect(dealOf(down.running, down.id)).toMatchObject({ stage: 'refused' });
    expect(dealOf(down.running, down.id)?.cancelAt).toBeUndefined();
    expect(await down.buyer.trusted(`/v1/commitments/${down.id}`, (x) => x.escrowState)).toBe('Held');
    const late = await heldAndRefused('buyer-2', { onRefusal: true, afterSec: 10 ** 9 }, { notesBody: [] });
    expect(dealOf(late.running, late.id)?.cancelAt).toBeUndefined();
    expect(late.lines.join('\n')).toMatch(/no automatic cancel, since the wait of 1000000000 s would end within 120 s of deliverBy/);
  }, 90_000);

  it('refuses a cancel setting that is not whole seconds, or not true or false', async () => {
    await expect(adapter({}, true, world.info.operators, { afterSec: 1.5 })).rejects.toThrow(/cancel.afterSec must be a whole number/);
    await expect(adapter({}, true, world.info.operators, { onRefusal: 'yes' as never })).rejects.toThrow(/cancel.onRefusal must be true or false/);
  }, 30_000);
});
