import type { Hex } from 'viem';
import { startSimWorld, type SimWorld } from '@holdback/operator';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Agent } from './agent.ts';
import type { Journal } from './seller-adapter-core.ts';
import { jobStubSellerApi, startJobStub, type JobStub, type JobStubOptions } from './seller-adapter-job-stub.ts';
import { adapterRun, sellerFiles, startFaultProxy, until, type AdapterRun, type Disk } from './seller-faults-kit.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const KEY = 'exactly-once-api-credential-41c2';
const SCOPE = { target: 'vault-core', depth: 2 };
const SCOPE_RULES = { target: { type: 'string', pattern: '^[a-z0-9-]{1,40}$' }, depth: { type: 'integer', min: 1, max: 10 } };
const TEMPLATE = {
  deliverable: { kind: 'document', description: 'A review of {{target}} to depth {{depth}}.', format: 'application/json' },
  checks: [{ id: 'report', type: 'json_schema', required: true, schema: { type: 'object', required: ['summary', 'target'], properties: { target: { const: '{{target}}' } } } }],
};

let world: SimWorld;
let stub: JobStub | undefined;
const runs: AdapterRun[] = [];
const acct = (label: string) => world.info.accounts.find((a) => a.label === label)!;
const buyerAgent = (label = 'buyer-1') => new Agent(world.info.operators, acct(label).privateKey as Hex, Buffer.from(acct(label).encryptionSecretKey, 'base64url'));
let seller: J;
const SELLER = () => seller;
const fresh = async (): Promise<J> => (await fetch(`${world.url}/accounts`, { method: 'POST' })).json();

beforeAll(async () => {
  world = await startSimWorld({ env: {}, onError: () => {} });
});
afterAll(() => world.close());
const disks: Disk[] = [];
afterEach(async () => {
  for (const r of runs.splice(0)) await r.stop();
  for (const d of disks.splice(0)) await d.api?.close();
  await stub?.close();
  stub = undefined;
});

async function setup(stubOptions: Partial<JobStubOptions> = {}, extra: J = {}): Promise<Disk> {
  seller = await fresh();
  stub = await startJobStub({ key: KEY, readsUntilComplete: 1, ...stubOptions });
  const api = jobStubSellerApi(stub.base);
  delete api.result.files;
  const disk = sellerFiles({ template: TEMPLATE, scope: SCOPE_RULES, sellerApi: api, extra });
  disks.push(disk);
  return disk;
}
async function start(disk: Disk, crashWhen?: (j: Journal) => boolean): Promise<AdapterRun> {
  const r = await adapterRun(disk, { operators: world.info.operators, jobApi: stub!.url, env: { HOLDBACK_KEY: SELLER().privateKey, JOBS_API_KEY: KEY }, ...(crashWhen ? { crashWhen } : {}) });
  runs.push(r);
  return r;
}
const order = (buyer: Agent) => ({ buyer: buyer.address, buyerEncryptionPublicKey: buyer.encryptionPublicKey, scope: SCOPE });
async function termsOf(buyer: Agent, id: Hex): Promise<J> {
  const terms = await buyer.call('GET', `/v1/commitments/${id}/terms`);
  delete terms.id;
  delete terms.signatures;
  return terms;
}
async function signedFunding(buyer: Agent, id: Hex): Promise<{ path: string; body: J }> {
  await buyer.waitFor(id, ['AcceptedByAdjudicator']);
  const { prepared, intent } = await buyer.prepareAgreeAndFund(await termsOf(buyer, id), 2_100_000_000n);
  return buyer.sign(prepared, intent);
}
async function post(api: string, path: string, body: J, key: string = crypto.randomUUID()): Promise<{ status: number; body: J }> {
  const res = await fetch(`${api}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}
const events = async (buyer: Agent, id: Hex): Promise<J[]> => (await buyer.call('GET', `/v1/commitments/${id}/events?limit=200`)).items;
const count = async (buyer: Agent, id: Hex, type: string) => (await events(buyer, id)).filter((e) => e.type === type).length;
const balanceOf = async (address: string): Promise<bigint> => BigInt((await world.chain.balances([address as Hex]))[address as Hex]!.amount);

async function exactlyOnce(buyer: Agent, id: Hex, paidBefore: bigint): Promise<void> {
  expect((await buyer.waitFor(id, ['Released', 'Refunded', 'Escalated'], 30_000)).escrowState).toBe('Released');
  const mine = stub!.runs().filter((r) => r.key === id);
  expect(mine, 'one job for the deal').toHaveLength(1);
  expect(await count(buyer, id, 'delivery.submitted'), 'one delivery').toBe(1);
  const price = BigInt((await termsOf(buyer, id)).price.amount);
  await until('the payout', async () => (await balanceOf(SELLER().address.toLowerCase())) - paidBefore >= price);
  expect((await balanceOf(SELLER().address.toLowerCase())) - paidBefore, 'the price paid once').toBe(price);
}
const delivered = (r: AdapterRun, id: string) => until(`${id} to be delivered`, () => r.deal(id)?.stage === 'delivered');

describe('case 1: the buyer sends its quote, agreement and funding twice, or loses their replies', () => {
  it('a quote sent twice under one key, the first reply lost, is one offer', async () => {
    const disk = await setup();
    const r = await start(disk);
    const buyer = buyerAgent();
    const key = crypto.randomUUID();
    const [a, b] = await Promise.all([r.quote(order(buyer), key), r.quote(order(buyer), key)]);
    const c = await r.quote(order(buyer), key);
    expect([a.status, b.status, c.status]).toEqual([200, 200, 200]);
    expect(new Set([a.body.commitmentId, b.body.commitmentId, c.body.commitmentId]).size).toBe(1);
    expect(Object.keys(disk.read()!.deals)).toHaveLength(1);
  });

  it('a quote whose reply is lost because the adapter stops right after the offer, sent again under the same key, is one offer', async () => {
    const disk = await setup();
    const one = await start(disk, (j) => Object.keys(j.deals).length > 0);
    const buyer = buyerAgent();
    const key = crypto.randomUUID();
    await one.quote(order(buyer), key).catch(() => undefined);
    expect(Object.keys(disk.read()!.deals)).toHaveLength(1);
    await one.stop();
    const two = await start(disk);
    const again = await two.quote(order(buyer), key);
    expect(again.status).toBe(200);
    expect(Object.keys(disk.read()!.deals), 'the retried quote names the same offer').toHaveLength(1);
    expect(again.body.commitmentId).toBe(Object.keys(disk.read()!.deals)[0]);
  });

  it('the signed funding sent twice under two keys, and again with its reply lost, funds one hold, starts one job and is paid once', async () => {
    const disk = await setup();
    const r = await start(disk);
    const buyer = buyerAgent();
    const paid = await balanceOf(SELLER().address.toLowerCase());
    const { body: q } = await r.quote(order(buyer), crypto.randomUUID());
    const id = q.commitmentId as Hex;
    const funding = await signedFunding(buyer, id);
    const lossy = await startFaultProxy(world.info.operators[0]!);
    lossy.rule((m, p) => (m === 'POST' && p === funding.path ? 'lose-reply' : 'pass'));
    const lost = await fetch(`${lossy.url}${funding.path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify(funding.body) }).catch((e: Error) => e);
    expect(lost).toBeInstanceOf(Error);
    await lossy.close();
    const again = await Promise.all([post(world.info.operators[0]!, funding.path, funding.body), post(world.info.operators[1]!, funding.path, funding.body)]);
    for (const x of again) expect([200, 409], JSON.stringify(x.body)).toContain(x.status);
    await exactlyOnce(buyer, id, paid);
    expect(await count(buyer, id, 'hold.funded')).toBeLessThanOrEqual(1);
  });

  it('two orders in a row from one buyer are two deals, each with its own job and its own payment', async () => {
    const disk = await setup();
    const r = await start(disk);
    const buyer = buyerAgent();
    for (let i = 0; i < 2; i++) {
      const paid = await balanceOf(SELLER().address.toLowerCase());
      const { body: q } = await r.quote(order(buyer), crypto.randomUUID());
      const id = q.commitmentId as Hex;
      const funding = await signedFunding(buyer, id);
      expect((await post(world.info.operators[0]!, funding.path, funding.body)).status).toBe(200);
      await exactlyOnce(buyer, id, paid);
      await delivered(r, id);
    }
    expect(stub!.runs()).toHaveLength(2);
  });
});

describe("case 2: the seller's job API is slow, answers 5xx, times out or answers twice", () => {
  const funded = async (r: AdapterRun, buyer: Agent) => {
    const { body: q } = await r.quote(order(buyer), crypto.randomUUID());
    const id = q.commitmentId as Hex;
    const funding = await signedFunding(buyer, id);
    expect((await post(world.info.operators[0]!, funding.path, funding.body)).status).toBe(200);
    return id;
  };
  const cases: Array<[string, Partial<JobStubOptions>, (r: AdapterRun) => void]> = [
    ['a start slower than ten polls', {}, (r) => r.api.rule((m, p) => (m === 'POST' && p.endsWith('/runs') ? { delayMs: 600 } : 'pass'))],
    ['a start answered 503 three times before the job is made', {}, (r) => {
      let n = 0;
      r.api.rule((m, p) => (m === 'POST' && p.endsWith('/runs') && n++ < 3 ? { status: 503 } : 'pass'));
    }],
    ['a start whose job is made but whose answer times out', {}, (r) => {
      let n = 0;
      r.api.rule((m, p) => (m === 'POST' && p.endsWith('/runs') && n++ < 1 ? 'lose-reply' : 'pass'));
    }],
    ['a start made twice, once with its answer lost and once answered', { failFirstStart: true }, () => undefined],
    ['a result read answered 500, then lost, then slow', {}, (r) => {
      let n = 0;
      r.api.rule((m, p) => (m === 'GET' && /\/runs\/[^/]+$/.test(p) ? ([{ status: 500 }, 'lose-reply', { delayMs: 400 }][n++] ?? 'pass') as never : 'pass'));
    }],
  ];
  for (const [name, options, faults] of cases) {
    it(`${name}: one job, one delivery, paid once`, async () => {
      const disk = await setup(options);
      const r = await start(disk);
      faults(r);
      const buyer = buyerAgent();
      const paid = await balanceOf(SELLER().address.toLowerCase());
      const id = await funded(r, buyer);
      await exactlyOnce(buyer, id, paid);
      const keys = stub!.requests.filter((x) => x.path.endsWith('/runs') && x.method === 'POST').map((x) => x.requestKey);
      expect(new Set(keys)).toEqual(new Set([id]));
    });
  }

  it("a start that answers with a job another deal holds delivers no other job's result", async () => {
    const disk = await setup({ runId: 41 });
    const r = await start(disk);
    const buyer = buyerAgent();
    const first = await funded(r, buyer);
    await delivered(r, first);
    const second = await funded(r, buyer);
    await until('the second deal to settle at the adapter', () => ['delivered', 'start-unknown', 'closed'].includes(r.deal(second)?.stage ?? ''));
    expect(r.deal(second)?.jobId === '41' && r.deal(second)?.stage === 'delivered', "the second deal delivered the first deal's job 41").toBe(false);
    expect(await count(buyer, second, 'delivery.submitted')).toBe(0);
    expect(r.deal(second)?.stage).toBe('start-unknown');
    expect(r.lines.join('\n')).toContain(`ALERT ${second} job.taken`);
  });
});

describe('case 3: the adapter restarts at each step', () => {
  const steps: Array<[string, (id: () => string) => (j: Journal) => boolean]> = [
    ['after the funding, before it starts the job', (id) => (j) => j.deals[id()]?.stage === 'starting'],
    ['while the job runs', (id) => (j) => j.deals[id()]?.stage === 'started'],
    ['after it signs the delivery, before it posts it', (id) => (j) => j.deals[id()]?.signedDelivery !== undefined],
  ];
  for (const [name, when] of steps) {
    it(`${name}: on restart it finds its place, delivers once and is paid once`, async () => {
      const disk = await setup({ readsUntilComplete: 2 });
      let id = '';
      const one = await start(disk, when(() => id));
      const buyer = buyerAgent();
      const paid = await balanceOf(SELLER().address.toLowerCase());
      const { body: q } = await one.quote(order(buyer), crypto.randomUUID());
      id = q.commitmentId;
      const funding = await signedFunding(buyer, id as Hex);
      expect((await post(world.info.operators[0]!, funding.path, funding.body)).status).toBe(200);
      await until('the crash', () => one.dead);
      await one.stop();
      const two = await start(disk);
      await exactlyOnce(buyer, id as Hex, paid);
      await delivered(two, id);
    }, 60_000);
  }

  it('after it posts the delivery, before it records the answer: on restart it finds the delivery, posts nothing new and is paid once', async () => {
    const disk = await setup();
    const one = await start(disk);
    one.operators[0]!.rule((m, p) => (m === 'POST' && /\/deliveries$/.test(p) ? 'lose-reply' : 'pass'));
    one.operators[0]!.onReply((m, p) => {
      if (m === 'POST' && /\/deliveries$/.test(p)) void one.crash();
    });
    const buyer = buyerAgent();
    const paid = await balanceOf(SELLER().address.toLowerCase());
    const { body: q } = await one.quote(order(buyer), crypto.randomUUID());
    const id = q.commitmentId as Hex;
    const funding = await signedFunding(buyer, id);
    expect((await post(world.info.operators[0]!, funding.path, funding.body)).status).toBe(200);
    await until('the crash', () => one.dead);
    await one.stop();
    expect(disk.read()!.deals[id]!.stage).toBe('delivering');
    const two = await start(disk);
    await exactlyOnce(buyer, id, paid);
    await delivered(two, id);
    expect(two.operators.flatMap((o) => o.seen).filter((s) => s.method === 'POST' && /\/deliveries$/.test(s.path)), 'no second post').toHaveLength(0);
  });

  it('while its start is in flight: on restart it sends the same start key, and the one job is delivered once', async () => {
    const disk = await setup();
    const one = await start(disk);
    one.api.rule((m, p) => (m === 'POST' && p.endsWith('/runs') ? 'lose-reply' : 'pass'));
    one.api.onReply((m, p) => {
      if (m === 'POST' && p.endsWith('/runs')) void one.crash();
    });
    const buyer = buyerAgent();
    const paid = await balanceOf(SELLER().address.toLowerCase());
    const { body: q } = await one.quote(order(buyer), crypto.randomUUID());
    const id = q.commitmentId as Hex;
    const funding = await signedFunding(buyer, id);
    expect((await post(world.info.operators[0]!, funding.path, funding.body)).status).toBe(200);
    await until('the crash', () => one.dead);
    await one.stop();
    await start(disk);
    await exactlyOnce(buyer, id, paid);
  });
});

describe('case 4 on SimChain: the operators answer yes to a delivery and lose it', () => {
  it('the adapter sees the deal still Held with no delivery, posts the same signed delivery and ciphertext again, and is paid once', async () => {
    const disk = await setup();
    const r = await start(disk);
    let lost = 0;
    r.operators[0]!.rule((m, p) => (m === 'POST' && /\/deliveries$/.test(p) && lost++ === 0 ? { status: 200, body: { escrowState: 'Delivered' } } : 'pass'));
    const buyer = buyerAgent();
    const paid = await balanceOf(SELLER().address.toLowerCase());
    const { body: q } = await r.quote(order(buyer), crypto.randomUUID());
    const id = q.commitmentId as Hex;
    const funding = await signedFunding(buyer, id);
    expect((await post(world.info.operators[0]!, funding.path, funding.body)).status).toBe(200);
    await exactlyOnce(buyer, id, paid);
    expect(lost).toBe(2);
    expect(r.lines.join('\n')).toContain('posted the same signed delivery and its ciphertext again');
    await until('the outcome', () => r.deal(id)?.outcome === 'Released');
    expect(r.deal(id)?.signedDelivery?.ciphertext, 'the ciphertext is dropped once the deal ends').toBeUndefined();
  });
});

describe('case 5: a deadline passes during an outage', () => {
  it('the adapter is down while deliverBy passes: the buyer is refunded, as the terms give, and the adapter says so plainly', async () => {
    const disk = await setup({ readsUntilComplete: 1000 });
    const one = await start(disk);
    const buyer = buyerAgent();
    const { body: q } = await one.quote(order(buyer), crypto.randomUUID());
    const id = q.commitmentId as Hex;
    const funding = await signedFunding(buyer, id);
    expect((await post(world.info.operators[0]!, funding.path, funding.body)).status).toBe(200);
    await until('the job to start', () => one.deal(id)?.stage === 'started');
    await one.stop();
    world.advance(2 * 86_400 + 60);
    const two = await start(disk);
    await until('the adapter to close the deal', () => two.deal(id)?.stage === 'closed');
    const said = two.lines.join('\n');
    expect(said, 'the adapter names the missed deadline').toMatch(/deadline .* passed/);
    expect(said, 'the adapter alerts the seller that the buyer may reclaim').toMatch(/ALERT .*delivery\.deadline_passed/);
    await buyer.call('POST', `/v1/commitments/${id}/triggers/reclaim`, {});
    expect((await buyer.waitFor(id, ['Refunded'])).escrowState).toBe('Refunded');
    expect(await count(buyer, id, 'delivery.submitted')).toBe(0);
  });

  it('the operators take no delivery while deliverBy passes with the work done: nothing is delivered late, and the adapter says so plainly', async () => {
    const disk = await setup({ readsUntilComplete: 0 });
    const one = await start(disk);
    for (const o of one.operators) o.rule((m, p) => (m === 'POST' && (p === '/v1/ciphertext' || p.startsWith('/v1/prepare/delivery') || /\/deliveries$/.test(p)) ? { status: 503 } : 'pass'));
    const buyer = buyerAgent();
    const { body: q } = await one.quote(order(buyer), crypto.randomUUID());
    const id = q.commitmentId as Hex;
    const funding = await signedFunding(buyer, id);
    expect((await post(world.info.operators[0]!, funding.path, funding.body)).status).toBe(200);
    await until('the adapter to try to deliver', () => one.deal(id)?.stage === 'delivering');
    world.advance(2 * 86_400 + 60);
    for (const o of one.operators) o.rule(() => 'pass');
    await until('the adapter to close the deal', () => one.deal(id)?.stage === 'closed');
    expect(one.lines.join('\n'), 'the adapter alerts that the done work was not delivered and the buyer may reclaim').toMatch(/ALERT .*delivery\.deadline_passed/);
    expect(await count(buyer, id, 'delivery.submitted')).toBe(0);
  });

  it('the operators are down while the judges decide after the delivery: the deal ends as the terms give, and the adapter reports how it ended', async () => {
    const disk = await setup();
    const one = await start(disk);
    const buyer = buyerAgent();
    const paid = await balanceOf(SELLER().address.toLowerCase());
    const { body: q } = await one.quote(order(buyer), crypto.randomUUID());
    const id = q.commitmentId as Hex;
    const funding = await signedFunding(buyer, id);
    expect((await post(world.info.operators[0]!, funding.path, funding.body)).status).toBe(200);
    await delivered(one, id);
    for (const o of one.operators) o.rule(() => 'down');
    await exactlyOnce(buyer, id, paid);
    for (const o of one.operators) o.rule(() => 'pass');
    await until('the adapter to record how the deal ended', () => /Released/.test(JSON.stringify(one.deal(id))), 5_000);
  });
});
