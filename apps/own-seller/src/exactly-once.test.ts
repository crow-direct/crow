import type { Hex } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { MemoryStorage } from '@holdback/demo-cloud';
import { startSimWorld, type SimWorld } from '@holdback/operator';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Agent } from '../../../examples/agent.ts';
import { jobStubSellerApi, startJobStub, type JobStub } from '../../../examples/seller-adapter-job-stub.ts';
import { startFaultProxy, type FaultProxy } from '../../../examples/seller-faults-kit.ts';
import { OwnSellerObject, setupOf, type Env, type OwnBundle } from './worker.ts';
import { bundleFrom } from '../../../examples/setup-cloudflare.ts';
import { RECORD_LIMIT_BYTES, type Journal } from '../../../examples/seller-adapter-core.ts';
import { journalStore } from '../../hosted-sellers/src/worker.ts';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const SECRETS = { JOBS_API_KEY: 'own-api-key-exactly-once', QUOTE_CREDENTIALS: 'own-quote-cred-exactly-once' };
const BASE = 'https://reviews.party-example.workers.dev';
const SCOPE = { target: 'vault-core', depth: 2 };
const TEMPLATE = {
  deliverable: { kind: 'document', description: 'A review of {{target}} to depth {{depth}}.', format: 'application/json' },
  checks: [{ id: 'report', type: 'json_schema', required: true, schema: { type: 'object', required: ['summary', 'target'], properties: { target: { const: '{{target}}' } } } }],
};

class FakeStorage extends MemoryStorage {
  alarm: number | null = null;
  async getAlarm() {
    return this.alarm;
  }
  async setAlarm(at: number) {
    this.alarm = at;
  }
  async copy(): Promise<FakeStorage> {
    const out = new FakeStorage();
    const rows = [...(await this.list({ prefix: '' }))];
    for (let i = 0; i < rows.length; i += 100) await out.put(Object.fromEntries(rows.slice(i, i + 100)));
    out.alarm = this.alarm;
    return out;
  }
}

let world: SimWorld;
let stub: JobStub | undefined;
const proxies: FaultProxy[] = [];
const acct = (label: string) => world.info.accounts.find((a) => a.label === label)!;
const agent = (label: string) => new Agent(world.info.operators, acct(label).privateKey as Hex, Buffer.from(acct(label).encryptionSecretKey, 'base64url'));

beforeAll(async () => {
  world = await startSimWorld({ env: {}, onError: () => {} });
});
afterAll(() => world.close());
afterEach(async () => {
  vi.restoreAllMocks();
  for (const p of proxies.splice(0)) await p.close();
  await stub?.close();
  stub = undefined;
});

function bundle(apiBase: string, extra: J = {}, files: Record<string, string> = {}): OwnBundle {
  const api = jobStubSellerApi(apiBase);
  delete api.result.files;
  return {
    owner: `0x${'1'.repeat(40)}`,
    seller: {
      slug: 'reviews',
      card: { name: 'Party reviews', item: 'review' },
      config: { template: 'template.json', scope: { target: { type: 'string', pattern: '^[a-z0-9-]{1,40}$' }, depth: { type: 'integer', min: 1, max: 10 } }, pollMs: 50, sellerApi: api, signingKey: 'per-deal', quoteAuth: { kind: 'bearer', env: 'QUOTE_CREDENTIALS' }, quoteRateLimit: { overall: { requests: 50, windowSec: 86_400 } }, redelivery: { refetchEverySec: 0 }, ...extra },
      files: { 'template.json': JSON.stringify(TEMPLATE), ...files },
    },
  };
}

interface Instance {
  object: OwnSellerObject;
  storage: FakeStorage;
  operators: FaultProxy[];
  evict(): Promise<FakeStorage>;
}
async function instance(key: Hex, storage = new FakeStorage(), b?: (apiBase: string) => OwnBundle): Promise<Instance> {
  stub ??= await startJobStub({ key: SECRETS.JOBS_API_KEY, readsUntilComplete: 1 });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const operators = await Promise.all(world.info.operators.map(startFaultProxy));
  proxies.push(...operators);
  const env: Env = { SELLER: undefined as never, OPERATOR_URLS: operators.map((p) => p.url).join(','), SELLER_URL: `${BASE}/`, HOLDBACK_KEY: key, ...SECRETS };
  const object = new OwnSellerObject({ storage }, env, setupOf((b ?? bundle)(stub.base)));
  return {
    object,
    storage,
    operators,
    evict: async () => {
      const left = await storage.copy();
      for (const p of operators) p.rule(() => 'down');
      return left;
    },
  };
}
const quote = async (o: OwnSellerObject, buyer: Agent, key?: string) => {
  const res = await o.fetch(new Request(`${BASE}/quote`, { method: 'POST', headers: { authorization: `Bearer ${SECRETS.QUOTE_CREDENTIALS}`, 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) }, body: JSON.stringify({ buyer: buyer.address, buyerEncryptionPublicKey: buyer.encryptionPublicKey, scope: SCOPE }) }));
  return { status: res.status, body: (await res.json()) as J };
};
async function fund(buyer: Agent, id: Hex, times = 1) {
  await buyer.waitFor(id, ['AcceptedByAdjudicator']);
  const terms = await buyer.call('GET', `/v1/commitments/${id}/terms`);
  delete terms.id;
  delete terms.signatures;
  const { prepared, intent } = await buyer.prepareAgreeAndFund(terms, 2_100_000_000n);
  const signed = await buyer.sign(prepared, intent);
  for (let i = 0; i < times; i++) await fetch(`${world.info.operators[i % 2]}${signed.path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify(signed.body) });
}
const stageOf = async (s: FakeStorage, id: Hex) => (await s.get<J>(`deal:${id}`))?.stage as string | undefined;
async function alarmsUntil(i: Instance, what: string, ok: () => Promise<boolean>, timeoutMs = 20_000) {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) {
    if (i.storage.alarm !== null) await i.object.alarm();
    if (await ok()) return;
  }
  throw new Error(`timed out waiting for ${what}`);
}
const deliveries = async (buyer: Agent, id: Hex) => (await buyer.call('GET', `/v1/commitments/${id}/events?limit=200`)).items.filter((e: J) => e.type === 'delivery.submitted').length;

describe("case 6: a seller's own Worker under the same retries", () => {
  it('a quote sent twice under one key, once to an evicted object, is one offer and counts once against the day\'s cap', async () => {
    const key = generatePrivateKey();
    const one = await instance(key);
    const buyer = agent('buyer-1');
    const k = crypto.randomUUID();
    const a = await quote(one.object, buyer, k);
    const b = await quote(one.object, buyer, k);
    expect(a.body.commitmentId).toBe(b.body.commitmentId);
    const two = await instance(key, await one.evict());
    const c = await quote(two.object, buyer, k);
    expect(c.body.commitmentId).toBe(a.body.commitmentId);
    const day = `offers:${new Date().toISOString().slice(0, 10)}`;
    expect(await two.storage.get<number>(day), 'one offer counted').toBe(1);
  }, 45_000);

  it('the funding sent twice, and two wakes at once: one job, one delivery, Released', async () => {
    const one = await instance(generatePrivateKey());
    const buyer = agent('buyer-1');
    const { body } = await quote(one.object, buyer);
    const id = body.commitmentId as Hex;
    await fund(buyer, id, 2);
    await Promise.all([one.object.alarm(), one.object.alarm(), one.object.fetch(new Request(`${BASE}/health`))]);
    await alarmsUntil(one, 'the delivery', async () => (await stageOf(one.storage, id)) === 'delivered');
    expect((await buyer.waitFor(id, ['Released', 'Refunded', 'Escalated'])).escrowState).toBe('Released');
    expect(stub!.runs().filter((r) => r.key === id)).toHaveLength(1);
    expect(await deliveries(buyer, id)).toBe(1);
  }, 45_000);

  for (const [name, at] of [
    ['funded, before the start', (d: J) => d?.stage === 'starting'],
    ['while the job runs', (d: J) => d?.stage === 'started'],
    ['after it signs the delivery, before it posts it', (d: J) => d?.signedDelivery !== undefined && d?.stage === 'delivering'],
  ] as const) {
    it(`the object is evicted ${name}: the next object delivers once and is paid once`, async () => {
      const key = generatePrivateKey();
      const one = await instance(key);
      const buyer = agent('buyer-1');
      const { body } = await quote(one.object, buyer);
      const id = body.commitmentId as Hex;
      let left: FakeStorage | undefined;
      const put = one.storage.put.bind(one.storage);
      one.storage.put = async (entries: Record<string, unknown>) => {
        if (left) return;
        await put(entries);
        if (at(entries[`deal:${id}`])) left = await one.evict();
      };
      await fund(buyer, id);
      await alarmsUntil(one, 'the eviction', async () => left !== undefined);
      const two = await instance(key, left!);
      await alarmsUntil(two, 'the delivery', async () => (await stageOf(two.storage, id)) === 'delivered');
      expect((await buyer.waitFor(id, ['Released', 'Refunded', 'Escalated'])).escrowState).toBe('Released');
      expect(stub!.runs().filter((r) => r.key === id)).toHaveLength(1);
      expect(await deliveries(buyer, id)).toBe(1);
    }, 45_000);
  }

  it('after the delivery the alarm keeps running until the deal ends, and the journal says how it ended', async () => {
    const one = await instance(generatePrivateKey());
    const buyer = agent('buyer-1');
    const { body } = await quote(one.object, buyer);
    const id = body.commitmentId as Hex;
    await fund(buyer, id);
    await alarmsUntil(one, 'the delivery', async () => (await stageOf(one.storage, id)) === 'delivered');
    await buyer.waitFor(id, ['Released']);
    await alarmsUntil(one, 'the outcome', async () => /Released/.test(JSON.stringify(await one.storage.get(`deal:${id}`))), 5_000);
  }, 45_000);

  it('in unattended mode it runs the setup check once, keeps it in its storage, and sells once', async () => {
    const GOOD = '{"summary": "Reviewed {{target}}.", "target": "{{target}}"}';
    const BAD = '{"summary": "nothing"}';
    const unattended = (apiBase: string) => bundle(apiBase, { mode: 'unattended', samples: { good: 'good.json', bad: 'bad.json' }, probe: { scope: SCOPE } }, { 'good.json': GOOD, 'bad.json': BAD });
    const key = generatePrivateKey();
    const one = await instance(key, new FakeStorage(), unattended);
    const buyer = agent('buyer-1');
    const { status, body } = await quote(one.object, buyer);
    expect(status, JSON.stringify(body)).toBe(200);
    const check = await one.storage.get<J>('api-check');
    expect(check).toMatchObject({ jobId: '41' });
    const two = await instance(key, await one.evict(), unattended);
    const id = body.commitmentId as Hex;
    await fund(buyer, id);
    await alarmsUntil(two, 'the delivery', async () => (await stageOf(two.storage, id)) === 'delivered');
    expect((await buyer.waitFor(id, ['Released', 'Refunded', 'Escalated'])).escrowState).toBe('Released');
    expect(stub!.requests.filter((x) => x.method === 'POST' && x.path.endsWith('/runs') && x.requestKey === check.probeId), 'the probe ran once, sent twice').toHaveLength(2);
    expect(stub!.runs().filter((r) => r.key === id)).toHaveLength(1);
  }, 45_000);

  it('the Worker bundle carries the sample reports beside the template', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'own-bundle-'));
    writeFileSync(join(dir, 'template.json'), JSON.stringify(TEMPLATE));
    writeFileSync(join(dir, 'good.json'), '{"summary": "Reviewed {{target}}.", "target": "{{target}}"}');
    writeFileSync(join(dir, 'bad.json'), 'not even JSON');
    const api = jobStubSellerApi('https://api.party-example.com/v2/');
    delete api.result.files;
    writeFileSync(join(dir, 'seller.json'), JSON.stringify({ template: 'template.json', scope: { target: { type: 'string' } }, sellerApi: api, mode: 'unattended', samples: { good: 'good.json', bad: 'bad.json' }, probe: { scope: { target: 'vault-core' } } }));
    const made = bundleFrom(join(dir, 'seller.json'), { name: 'reviews', offerId: 'review', owner: `0x${'1'.repeat(40)}`, payout: `0x${'2'.repeat(40)}`, access: 'credential', quotesPerDay: 5 });
    expect(Object.keys(made.bundle.seller.files).sort()).toEqual(['bad.json', 'good.json', 'template.json']);
  });

  it('three deals in their 24 hours after the end: each keeps its encrypted delivery in a record under the limit, and the alarm keeps running', async () => {
    const one = await instance(generatePrivateKey());
    const buyer = agent('buyer-1');
    const ids: Hex[] = [];
    for (let i = 0; i < 3; i++) {
      const { body } = await quote(one.object, buyer);
      const id = body.commitmentId as Hex;
      await fund(buyer, id);
      await alarmsUntil(one, 'the end', async () => (await one.storage.get<J>(`deal:${id}`))?.outcome === 'Released');
      ids.push(id);
    }
    for (const id of ids) {
      const d = await one.storage.get<J>(`deal:${id}`);
      expect(d.signedDelivery.ciphertext, 'kept after the end').toBeDefined();
      expect(typeof d.keepUntil).toBe('string');
      expect(JSON.stringify(d).length).toBeLessThan(RECORD_LIMIT_BYTES);
    }
    one.storage.alarm = null;
    await one.object.alarm();
    expect(one.storage.alarm, 'the alarm is set again while deals keep their copies').not.toBeNull();
  }, 60_000);

  it('eight deals that each keep a 1 MiB ciphertext: every stored value stays under the limit and each put holds at most 128 entries', async () => {
    const puts: Array<Record<string, unknown>> = [];
    const storage = new FakeStorage();
    const put = storage.put.bind(storage);
    storage.put = async (entries: Record<string, unknown>) => {
      puts.push(entries);
      return put(entries);
    };
    const store = journalStore(storage as never, () => undefined);
    const big = Buffer.alloc(1_048_576 + 28).toString('base64');
    const journal: Journal = { deals: {}, quotes: {} };
    for (let i = 0; i < 8; i++) {
      const id = `0x${String(i).repeat(64)}`;
      journal.deals[id] = { id: id as Hex, stage: 'delivered', outcome: 'Released', keepUntil: '2026-12-19T00:00:00.000Z', terms: { price: { token: 'tUSD', amount: '1' }, timing: {} }, scope: {}, signedDelivery: { path: `/v1/commitments/${id}/deliveries`, body: { ciphertext: { sha256: 'sha256:x' } }, ciphertext: big } } as never;
    }
    store.save(journal);
    await new Promise((r) => setTimeout(r, 50));
    expect(puts.every((p) => Object.keys(p).length <= 128)).toBe(true);
    const values = [...(await storage.list<J>({ prefix: 'deal:' })).values()];
    expect(values).toHaveLength(8);
    for (const v of values) expect(JSON.stringify(v).length).toBeLessThan(RECORD_LIMIT_BYTES);
  });
});
