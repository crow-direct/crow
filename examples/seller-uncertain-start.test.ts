import { writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Hex } from 'viem';
import { startSimWorld, type SimWorld } from '@holdback/operator';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Agent } from './agent.ts';
import { sellerApiClient, startNotMade } from './seller-adapter-api.ts';
import { jobStubSellerApi, startJobStub, type JobStub, type JobStubOptions } from './seller-adapter-job-stub.ts';
import { adapterRun, sellerFiles, until, type AdapterRun, type Disk } from './seller-faults-kit.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const KEY = 'uncertain-start-api-credential-7d1e';
const READY = 'uncertain-start-ready-credential-52b9';
const SCOPE = { target: 'vault-core', depth: 2 };
const SCOPE_RULES = { target: { type: 'string', pattern: '^[a-z0-9-]{1,40}$' }, depth: { type: 'integer', min: 1, max: 10 } };
const TEMPLATE = {
  deliverable: { kind: 'document', description: 'A review of {{target}} to depth {{depth}}.', format: 'application/json' },
  checks: [{ id: 'report', type: 'json_schema', required: true, schema: { type: 'object', required: ['summary', 'target'], properties: { target: { const: '{{target}}' } } } }],
};
const GOOD = '{"summary": "Reviewed {{target}}.", "target": "{{target}}"}';
const BAD = '{"summary": "nothing was reviewed"}';
const ONE_SHOT = { repeatable: false, find: { path: 'references/{{commitmentId}}/runs', read: { jobs: '/runs', jobId: '/id' } } };
const ADAPTER_TIMEOUT_MS = 30_000;
const SHORT_TIMEOUT_MS = 1_000;

interface Gate {
  url: string;
  holdNextStart(): void;
  redirectStarts(): void;
  holding(): boolean;
  answered(): boolean;
  release(): void;
  close(): Promise<void>;
}

async function startGate(target: string): Promise<Gate> {
  let armed = false;
  let seeOther = false;
  let go: (() => void) | undefined;
  let answered = false;
  const to = new URL(target);
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const start = req.method === 'POST' && new URL(req.url ?? '/', target).pathname.endsWith('/runs');
      const held = armed && start;
      if (held) {
        armed = false;
        await new Promise<void>((resolve) => (go = resolve));
      }
      const headers = Object.fromEntries(['content-type', 'x-api-key', 'x-request-key'].flatMap((h) => (typeof req.headers[h] === 'string' ? [[h, req.headers[h] as string]] : [])));
      const out = await new Promise<{ status: number; type: string; body: Buffer }>((resolve, reject) => {
        const sent = httpRequest({ host: to.hostname, port: to.port, method: req.method ?? 'GET', path: req.url, headers }, (r) => {
          const parts: Buffer[] = [];
          r.on('data', (c: Buffer) => parts.push(c));
          r.on('end', () => resolve({ status: r.statusCode ?? 502, type: r.headers['content-type'] ?? 'application/json', body: Buffer.concat(parts) }));
          r.on('error', reject);
        });
        sent.on('error', reject);
        sent.end(Buffer.concat(chunks));
      });
      if (held) answered = true;
      if (seeOther && start) return void res.writeHead(303, { location: '/api/v2/runs/made' }).end();
      res.writeHead(out.status, { 'content-type': out.type }).end(out.body);
    })().catch(() => res.socket?.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    holdNextStart: () => void (armed = true),
    redirectStarts: () => void (seeOther = true),
    holding: () => go !== undefined,
    answered: () => answered,
    release: () => go?.(),
    close: () =>
      new Promise<void>((resolve) => {
        go?.();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

let world: SimWorld;
let stub: JobStub | undefined;
let gate: Gate | undefined;
let seller: J;
let shortTimeout = false;
const runs: AdapterRun[] = [];
const disks: Disk[] = [];
const acct = (label: string) => world.info.accounts.find((a) => a.label === label)!;
const buyerAgent = () => new Agent(world.info.operators, acct('buyer-1').privateKey as Hex, Buffer.from(acct('buyer-1').encryptionSecretKey, 'base64url'));

beforeAll(async () => {
  world = await startSimWorld({ env: {}, spareAccounts: 8, onError: () => {} });
});
afterAll(() => world.close());
afterEach(async () => {
  shortTimeout = false;
  vi.restoreAllMocks();
  for (const r of runs.splice(0)) await r.stop();
  for (const d of disks.splice(0)) await d.api?.close();
  await gate?.close();
  await stub?.close();
  gate = undefined;
  stub = undefined;
});

async function adapter(stubOptions: Partial<JobStubOptions>): Promise<AdapterRun> {
  seller = await (await fetch(`${world.url}/accounts`, { method: 'POST' })).json();
  stub = await startJobStub({ key: KEY, readsUntilComplete: 1, ...stubOptions });
  gate = await startGate(stub.url);
  const api = jobStubSellerApi(`${gate.url}/api/v2/`);
  delete api.result.files;
  api.start = { ...api.start, ...ONE_SHOT };
  const disk = sellerFiles({ template: TEMPLATE, scope: SCOPE_RULES, sellerApi: api, extra: { mode: 'unattended', samples: { good: 'good.json', bad: 'bad.json' }, probe: { scope: SCOPE }, redelivery: { refetchEverySec: 0, readyAuth: { kind: 'bearer', env: 'READY_CREDENTIALS' } } } });
  disks.push(disk);
  writeFileSync(join(disk.dir, 'good.json'), GOOD);
  writeFileSync(join(disk.dir, 'bad.json'), BAD);
  const real = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => real(shortTimeout && ms === ADAPTER_TIMEOUT_MS ? SHORT_TIMEOUT_MS : ms));
  const r = await adapterRun(disk, { operators: world.info.operators, jobApi: gate.url, env: { HOLDBACK_KEY: seller.privateKey, JOBS_API_KEY: KEY, READY_CREDENTIALS: READY } });
  runs.push(r);
  return r;
}
async function termsOf(buyer: Agent, id: Hex): Promise<J> {
  const terms = await buyer.call('GET', `/v1/commitments/${id}/terms`);
  delete terms.id;
  delete terms.signatures;
  return terms;
}
async function offered(r: AdapterRun, buyer: Agent): Promise<{ id: Hex; fund: () => Promise<void> }> {
  const { status, body: q } = await r.quote({ buyer: buyer.address, buyerEncryptionPublicKey: buyer.encryptionPublicKey, scope: SCOPE }, crypto.randomUUID());
  expect(status, JSON.stringify(q)).toBe(200);
  const id = q.commitmentId as Hex;
  await buyer.waitFor(id, ['AcceptedByAdjudicator']);
  const { prepared, intent } = await buyer.prepareAgreeAndFund(await termsOf(buyer, id), 2_100_000_000n);
  const funding = await buyer.sign(prepared, intent);
  const fund = async () => {
    const res = await fetch(`${world.info.operators[0]!}${funding.path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify(funding.body) });
    expect(res.status).toBe(200);
  };
  return { id, fund };
}
const balanceOf = async (address: string): Promise<bigint> => BigInt((await world.chain.balances([address as Hex]))[address as Hex]!.amount);
const jobsOf = (id: Hex) => stub!.runs().filter((x) => x.reference === id).map((x) => x.id);
const startsOf = (r: AdapterRun, id: Hex) => r.api.seen.filter((x) => x.method === 'POST' && x.path.endsWith('/runs') && (x.body ?? '').includes(id));
const lookupsOf = (r: AdapterRun, id: Hex) => r.api.seen.filter((x) => x.method === 'GET' && x.path.endsWith(`/references/${id}/runs`) && x.status === 200);
const alertsOf = (r: AdapterRun, id: Hex, type: string) => r.lines.filter((l) => l.includes(`ALERT ${id} ${type}`));
const parked = (r: AdapterRun, id: Hex) => until('the deal to wait at start-unknown, still looking', () => r.deal(id)?.stage === 'start-unknown' && r.deal(id)?.lookingForJob === true);
async function paidOnce(buyer: Agent, id: Hex, paidBefore: bigint): Promise<void> {
  expect((await buyer.waitFor(id, ['Released', 'Refunded', 'Escalated'], 30_000)).escrowState).toBe('Released');
  const delivered = (await buyer.call('GET', `/v1/commitments/${id}/events?limit=200`)).items.filter((e: J) => e.type === 'delivery.submitted');
  expect(delivered, 'one delivery').toHaveLength(1);
  const price = BigInt((await termsOf(buyer, id)).price.amount);
  await until('the payout', async () => (await balanceOf(seller.address.toLowerCase())) - paidBefore >= price);
  expect((await balanceOf(seller.address.toLowerCase())) - paidBefore, 'the price paid once').toBe(price);
}

describe('a start that cannot repeat but can be found, whose answer the adapter did not get', () => {
  async function slowStart(stubOptions: Partial<JobStubOptions>): Promise<{ r: AdapterRun; buyer: Agent; id: Hex; paid: bigint }> {
    const r = await adapter(stubOptions);
    const buyer = buyerAgent();
    const paid = await balanceOf(seller.address.toLowerCase());
    const { id, fund } = await offered(r, buyer);
    gate!.holdNextStart();
    shortTimeout = true;
    await fund();
    await until('the first start to reach the seller API', () => gate!.holding());
    shortTimeout = false;
    await until("the job lookup after the adapter's timeout", () => lookupsOf(r, id).length > 0);
    gate!.release();
    await until('the seller API to answer the slow start', () => gate!.answered());
    return { r, buyer, id, paid };
  }

  it("the first start is slower than the adapter's timeout and makes its job after the lookup lists none: no second start is sent, a later lookup finds the one job, and it is delivered once and paid once", async () => {
    const { r, buyer, id, paid } = await slowStart({ keyIgnored: true });
    await paidOnce(buyer, id, paid);
    await until('every start the adapter sent to be answered', () => startsOf(r, id).every((x) => x.status !== undefined));
    expect(jobsOf(id), 'the jobs the seller API made for the one paid deal').toHaveLength(1);
    expect(startsOf(r, id), 'the starts the adapter sent for the deal').toHaveLength(1);
    expect(alertsOf(r, id, 'job.start_unknown'), 'one alert while the adapter looked').toHaveLength(1);
    expect(alertsOf(r, id, 'job.start_unknown')[0]).toMatch(/will not send the start again, and it keeps looking .* POST \/deals\/0x[0-9a-f]{64}\/job before /);
    expect(r.lines.join('\n')).toContain(`job ${String(jobsOf(id)[0])}, found by the deal's ID after the start's answer was lost; no start was sent again`);
    expect(r.deal(id)?.lookingForJob).toBeUndefined();
  });

  it('the same slow start at an API that keeps one job per key: one job, delivered once and paid once', async () => {
    const { r, buyer, id, paid } = await slowStart({});
    await paidOnce(buyer, id, paid);
    await until('every start the adapter sent to be answered', () => startsOf(r, id).every((x) => x.status !== undefined));
    expect(jobsOf(id)).toHaveLength(1);
  });

  it('a first start the seller API refuses with 429 before it makes a job is sent again: one job, delivered once and paid once', async () => {
    const r = await adapter({ keyIgnored: true });
    let refused = 0;
    r.api.rule((m, p) => (m === 'POST' && p.endsWith('/runs') && refused++ === 0 ? { status: 429 } : 'pass'));
    const buyer = buyerAgent();
    const paid = await balanceOf(seller.address.toLowerCase());
    const { id, fund } = await offered(r, buyer);
    await fund();
    await paidOnce(buyer, id, paid);
    expect(startsOf(r, id).map((x) => x.fault)).toEqual(['status 429', 'pass']);
    expect(jobsOf(id)).toHaveLength(1);
    expect(alertsOf(r, id, 'job.start_unknown')).toEqual([]);
  });

  it('a start the seller API answers 303 after it made the job is not sent again: the lookup finds the one job, which is delivered once and paid once', async () => {
    const r = await adapter({ keyIgnored: true });
    gate!.redirectStarts();
    const buyer = buyerAgent();
    const paid = await balanceOf(seller.address.toLowerCase());
    const { id, fund } = await offered(r, buyer);
    await fund();
    await until('the adapter to take a job or send a second start', () => startsOf(r, id).length > 1 || r.deal(id)?.jobId !== undefined);
    expect(startsOf(r, id).map((x) => x.status), 'the answers to the starts the adapter sent').toEqual([303]);
    await paidOnce(buyer, id, paid);
    expect(startsOf(r, id)).toHaveLength(1);
    expect(jobsOf(id)).toHaveLength(1);
    expect(r.lines.join('\n')).toContain(`job ${String(jobsOf(id)[0])}, found by the deal's ID after the start's answer was lost; no start was sent again`);
  });

  it('a person names the job while the adapter still looks: that job is delivered once and paid once, with no second start', async () => {
    const r = await adapter({ keyIgnored: true });
    let lost = 0;
    r.api.rule((m, p) => (m === 'POST' && p.endsWith('/runs') && lost++ === 0 ? 'lose-reply' : m === 'GET' && p.includes('/references/') ? { rewrite: () => ({ runs: [] }) } : 'pass'));
    const buyer = buyerAgent();
    const paid = await balanceOf(seller.address.toLowerCase());
    const { id, fund } = await offered(r, buyer);
    await fund();
    await parked(r, id);
    await until('the adapter to look again', () => lookupsOf(r, id).length >= 3);
    expect(jobsOf(id)).toHaveLength(1);
    const named = await r.core.handle(new Request(`http://seller.test/deals/${id}/job`, { method: 'POST', headers: { authorization: `Bearer ${READY}`, 'content-type': 'application/json' }, body: JSON.stringify({ jobId: jobsOf(id)[0] }) }));
    expect(named.status).toBe(202);
    expect(r.deal(id)?.lookingForJob).toBeUndefined();
    await paidOnce(buyer, id, paid);
    expect(r.deal(id)?.jobId).toBe(String(jobsOf(id)[0]));
    expect(startsOf(r, id)).toHaveLength(1);
    expect(jobsOf(id)).toHaveLength(1);
    expect(alertsOf(r, id, 'job.start_unknown')).toHaveLength(1);
  });

  it('a first start answered 503 with no job made, and a lookup that stays empty: the deal waits with one alert and no second start, and at deliverBy it closes and the buyer reclaims', async () => {
    const r = await adapter({ keyIgnored: true });
    let failed = 0;
    r.api.rule((m, p) => (m === 'POST' && p.endsWith('/runs') && failed++ === 0 ? { status: 503 } : 'pass'));
    const buyer = buyerAgent();
    const { id, fund } = await offered(r, buyer);
    await fund();
    await parked(r, id);
    await until('the adapter to look again', () => lookupsOf(r, id).length >= 3);
    expect(startsOf(r, id).map((x) => x.fault)).toEqual(['status 503']);
    world.advance(2 * 86_400 + 60);
    await until('the adapter to close the deal', () => r.deal(id)?.stage === 'closed');
    expect(r.deal(id)?.note).toContain('the delivery deadline passed with no job named');
    expect(alertsOf(r, id, 'delivery.deadline_passed')).toHaveLength(1);
    expect(alertsOf(r, id, 'job.start_unknown')).toHaveLength(1);
    expect(startsOf(r, id)).toHaveLength(1);
    expect(jobsOf(id)).toEqual([]);
    await buyer.call('POST', `/v1/commitments/${id}/triggers/reclaim`, {});
    expect((await buyer.waitFor(id, ['Refunded'])).escrowState).toBe('Refunded');
    expect((await buyer.call('GET', `/v1/commitments/${id}/events?limit=200`)).items.filter((e: J) => e.type === 'delivery.submitted')).toEqual([]);
  });
});

describe('which failed starts certainly made no job', () => {
  const FIELDS = { scope: ['target', 'depth'], options: [] };
  const values = { commitmentId: `0x${'ab'.repeat(32)}`, quoteId: 'est-1', buyer: `0x${'11'.repeat(20)}`, scope: SCOPE };
  const client = (fetcher: typeof fetch | undefined, base = 'http://127.0.0.1:9/api/v2/', start: J = {}) => {
    const api = jobStubSellerApi(base);
    api.start = { ...api.start, ...ONE_SHOT, ...start };
    return sellerApiClient(api, { JOBS_API_KEY: KEY }, FIELDS, fetcher);
  };
  const failing = async (c: ReturnType<typeof client>, v: J = values): Promise<Error> => c.start(v).then(() => new Error('the start did not fail'), (e: Error) => e);
  const unreached = (code?: string) => async () => {
    throw Object.assign(new TypeError('fetch failed'), code === undefined ? {} : { cause: Object.assign(new Error('connect'), { code }) });
  };
  const answered = (status: number, body: string | null = '{"detail": "an answer the test injects"}') => async () => new Response(status === 204 || (status >= 300 && status <= 399) ? null : body, { status, headers: status >= 300 && status <= 399 ? { location: 'http://127.0.0.1:9/elsewhere' } : { 'content-type': 'application/json' } });
  const cutBody = async () => new Response(new ReadableStream({ pull: (c) => c.error(new TypeError('terminated')) }), { status: 201 });
  const timedOut = async () => {
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  };

  const rows: Array<[string, typeof fetch, boolean]> = [
    ['a refused connection', unreached('ECONNREFUSED'), true],
    ['a name that does not resolve', unreached('ENOTFOUND'), true],
    ['a name lookup that fails for now', unreached('EAI_AGAIN'), true],
    ['a connection that timed out before it was made', unreached('UND_ERR_CONNECT_TIMEOUT'), true],
    ['400', answered(400), true],
    ['401', answered(401), true],
    ['404', answered(404), true],
    ['422', answered(422), true],
    ['429', answered(429), true],
    ['a 302 the adapter does not follow', answered(302), false],
    ['a 303 the adapter does not follow', answered(303), false],
    ['a connection reset', unreached('ECONNRESET'), false],
    ['a socket closed by the other side', unreached('UND_ERR_SOCKET'), false],
    ['a failed fetch with no cause code', unreached(), false],
    ["the adapter's timeout", timedOut, false],
    ['408', answered(408), false],
    ['409', answered(409), false],
    ['500', answered(500), false],
    ['502', answered(502), false],
    ['503', answered(503), false],
    ['a 201 that is not JSON', answered(201, 'made'), false],
    ['a 201 with no job ID', answered(201, '{"run": {}}'), false],
    ['a 201 whose body cannot be read', cutBody, false],
  ];
  for (const [name, fetcher, certain] of rows) {
    it(`${name}: ${certain ? 'no job was made, so the start may be sent again' : 'a job may exist, so the start is not sent again'}`, async () => {
      expect(startNotMade(await failing(client(fetcher)))).toBe(certain);
    });
  }

  const following = (fetcher: typeof fetch | undefined, at = 'http://127.0.0.1:9') => sellerApiClient({ quote: `${at}/quote`, start: `${at}/jobs`, result: `${at}/jobs/{jobId}/result` }, {}, FIELDS, fetcher);
  const around = (status: number, body = '{"detail": "an answer the test injects"}') => async () => Object.defineProperty(new Response(body, { status, headers: { 'content-type': 'application/json' } }), 'redirected', { value: true });
  const followed: Array<[string, typeof fetch, boolean]> = [
    ['404 with no redirect before it', answered(404), true],
    ['404 at the address a redirect named', around(404), false],
    ['400 at the address a redirect named', around(400), false],
    ['200 with no job ID at the address a redirect named', around(200, '{}'), false],
    ['a refused connection, which may be the address a redirect named', unreached('ECONNREFUSED'), false],
  ];
  for (const [name, fetcher, certain] of followed) {
    it(`with no base URL, where redirects are followed, ${name}: ${certain ? 'no job was made' : 'a job may exist'}`, async () => {
      expect(startNotMade(await failing(following(fetcher)))).toBe(certain);
    });
  }

  it('a start the adapter refuses to send made no job, and nothing was sent', async () => {
    let sent = 0;
    const c = client(async () => {
      sent += 1;
      return new Response('{"run": {"id": 41}}', { status: 201 });
    }, undefined, { path: 'runs/{{quoteId}}' });
    const e = await failing(c, { ...values, quoteId: '..' });
    expect(e.message).toContain('a path segment is empty, "." or ".."');
    expect(startNotMade(e)).toBe(true);
    expect(sent).toBe(0);
  });

  it('the words of each failure stay as they were', async () => {
    expect((await failing(client(unreached('ECONNREFUSED')))).message).toBe('the seller API did not answer the start: fetch failed');
    expect((await failing(client(answered(429)))).message).toBe('the seller API answered 429 to the start');
    expect((await failing(client(answered(302)))).message).toBe('the seller API answered 302 to the start, a redirect, which the adapter never follows: it could carry the credential elsewhere');
  });

  it('over the network: a closed port made no job; a connection cut after the request was read may have', async () => {
    const server = createServer((req, res) => void req.resume().on('end', () => res.socket?.destroy()));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const cut = await failing(client(undefined, `http://127.0.0.1:${port}/api/v2/`));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const closed = await failing(client(undefined, `http://127.0.0.1:${port}/api/v2/`));
    expect(cut.message).toBe('the seller API did not answer the start: fetch failed');
    expect(startNotMade(cut)).toBe(false);
    expect(closed.message).toBe('the seller API did not answer the start: fetch failed');
    expect(startNotMade(closed)).toBe(true);
  });

  it('over the network, with no base URL: a 303 followed to a 404, or to a closed port, may have made a job', async () => {
    const shut = createServer();
    await new Promise<void>((resolve) => shut.listen(0, '127.0.0.1', resolve));
    const nowhere = (shut.address() as AddressInfo).port;
    await new Promise<void>((resolve) => shut.close(() => resolve()));
    let made = 0;
    const server = createServer((req, res) => {
      if (req.method !== 'POST') return void res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
      made += 1;
      req.resume().on('end', () => res.writeHead(303, { location: req.url === '/lost/jobs' ? `http://127.0.0.1:${nowhere}/after` : '/after' }).end());
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const missing = await failing(following(undefined, at));
    const lost = await failing(following(undefined, `${at}/lost`));
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(made).toBe(2);
    expect(missing.message).toBe('the seller API answered 404 to the start');
    expect(startNotMade(missing)).toBe(false);
    expect(lost.message).toBe('the seller API did not answer the start: fetch failed');
    expect(startNotMade(lost)).toBe(false);
  });
});
