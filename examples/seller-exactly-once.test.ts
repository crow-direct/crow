import type { Hex } from 'viem';
import { startSimWorld, type SimWorld } from '@holdback/operator';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Agent } from './agent.ts';
import { RECORD_LIMIT_BYTES, type Journal } from './seller-adapter-core.ts';
import { jobStubSellerApi, startJobStub, type JobStub, type JobStubOptions } from './seller-adapter-job-stub.ts';
import { adapterRun, checkLedger, ledgerOf, sellerFiles, startFaultProxy, until, writeLedger, type AdapterRun, type Disk } from './seller-faults-kit.ts';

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
  world = await startSimWorld({ env: {}, spareAccounts: 80, onError: () => {} });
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
async function start(disk: Disk, crashWhen?: (j: Journal) => boolean, maxRecordBytes?: number): Promise<AdapterRun> {
  const r = await adapterRun(disk, { operators: world.info.operators, jobApi: stub!.url, env: { HOLDBACK_KEY: SELLER().privateKey, JOBS_API_KEY: KEY }, ...(crashWhen ? { crashWhen } : {}), ...(maxRecordBytes === undefined ? {} : { maxRecordBytes }) });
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
  const terms = await termsOf(buyer, id);
  const l = ledgerOf(await events(buyer, id), { ...terms, sellerPayoutAddress: terms.sellerPayoutAddress }, 'Released');
  expect(checkLedger(l, terms), 'the ledger in base units').toEqual([]);
  expect(BigInt(l.sellerCredit), "the seller's balance moved by the seller credit").toBe((await balanceOf(SELLER().address.toLowerCase())) - paidBefore);
  writeLedger(expect.getState().currentTestName ?? '', l);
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
    const posts = r.operators.flatMap((o) => o.seen).filter((x) => x.method === 'POST' && /\/deliveries$/.test(x.path) && x.body !== undefined);
    expect(posts).toHaveLength(2);
    expect(JSON.parse(posts[1]!.body!), 'the second post is the same signed delivery, byte for byte').toEqual(JSON.parse(posts[0]!.body!));
    const kept = disk.read()!.deals[id]!.signedDelivery!;
    expect(kept.ciphertext === undefined || r.lines.every((l) => !l.includes(kept.ciphertext!.slice(0, 40))), 'the ciphertext is never logged').toBe(true);
    await until('the outcome', () => r.deal(id)?.outcome === 'Released');
    expect(r.deal(id)?.signedDelivery?.ciphertext, 'the encrypted delivery is kept after the end, to answer a restore').toBeDefined();
    expect(Date.parse(r.deal(id)!.keepUntil!) - Date.now(), "24 hours on the adapter's own clock").toBeGreaterThan(86_000_000);
    const realNow = Date.now.bind(Date);
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 86_460_000);
    await until('the copy to be dropped 24 hours after the end', () => r.deal(id)?.signedDelivery?.ciphertext === undefined).finally(() => (clock.mockRestore(), world.advance(86_460)));
    expect(r.lines.join('\n')).toContain(`${id} dropped its copy of the encrypted delivery: 24 hours have passed since the deal ended.`);
    expect(r.deal(id)?.receipts?.delivery, "the operators' signed receipts for the delivery, verified").toHaveLength(2);
    expect(r.deal(id)?.receipts?.end, "the operators' signed receipts for the release, verified").toHaveLength(2);
  });
});


describe('crow#1373: the operators hold a delivery record with no ciphertext address after the deal ended', () => {
  const unreadable = (r: AdapterRun, id: string, state: string, until: () => boolean) =>
    r.operators.forEach((o) => o.rule((m, p) => {
      if (until() || r.deal(id)?.stage !== 'delivered') return 'pass';
      if (m === 'GET' && p === `/v1/commitments/${id}`) return { rewrite: (x: J) => ({ ...x, escrowState: state }) };
      if (m === 'GET' && p === `/v1/commitments/${id}/events`) return { rewrite: (x: J) => ({ ...x, items: (x.items ?? []).map((e: J) => (e.type === 'delivery.submitted' ? { ...e, payload: { ...e.payload, ciphertext: { ...e.payload.ciphertext, uri: null } } } : e)) }) };
      return 'pass';
    }));
  const deliveryPosts = (r: AdapterRun) => r.operators.flatMap((o) => o.seen).filter((x) => x.method === 'POST' && /\/deliveries$/.test(x.path));

  it('Released with no readable record: the adapter posts the same delivery and ciphertext again before it records the end', async () => {
    const disk = await setup();
    const r = await start(disk);
    const buyer = buyerAgent();
    const reposted = () => deliveryPosts(r).length > 1;
    const { body: q } = await r.quote(order(buyer), crypto.randomUUID());
    const id = q.commitmentId as Hex;
    unreadable(r, id, 'Released', reposted);
    const funding = await signedFunding(buyer, id);
    expect((await post(world.info.operators[0]!, funding.path, funding.body)).status).toBe(200);
    await until('the delivery to be posted again', reposted);
    const posts = deliveryPosts(r);
    expect(JSON.parse(posts[1]!.body!), 'the same signed delivery, byte for byte').toEqual(JSON.parse(posts[0]!.body!));
    const uploads = r.operators.flatMap((o) => o.seen).filter((x) => x.method === 'POST' && x.path === '/v1/ciphertext');
    expect(uploads.length, 'the ciphertext uploaded again').toBeGreaterThanOrEqual(2);
    await until('the end', () => r.deal(id)?.outcome === 'Released');
    expect(JSON.parse(await buyer.openDelivery(id))).toMatchObject({ target: SCOPE.target });
  });

  it('a restore after the end is recorded: within its 24 hours the slow watch posts the same delivery and ciphertext again', async () => {
    const disk = await setup();
    const r = await start(disk);
    const buyer = buyerAgent();
    const { body: q } = await r.quote(order(buyer), crypto.randomUUID());
    const id = q.commitmentId as Hex;
    const funding = await signedFunding(buyer, id);
    expect((await post(world.info.operators[0]!, funding.path, funding.body)).status).toBe(200);
    await until('the end', () => r.deal(id)?.outcome === 'Released');
    expect(r.deal(id)?.keepUntil).toBeDefined();
    const before = deliveryPosts(r).length;
    const uploads = () => r.operators.flatMap((o) => o.seen).filter((x) => x.method === 'POST' && x.path === '/v1/ciphertext').length;
    const uploaded = uploads();
    unreadable(r, id, 'Released', () => deliveryPosts(r).length > before);
    await until('the delivery to be posted again', () => deliveryPosts(r).length > before);
    const posts = deliveryPosts(r);
    expect(JSON.parse(posts.at(-1)!.body!), 'the same signed delivery, byte for byte').toEqual(JSON.parse(posts[0]!.body!));
    expect(uploads(), 'the same ciphertext uploaded again').toBeGreaterThan(uploaded);
  });

  const ended = async (r: AdapterRun, buyer: Agent) => {
    const { body: q } = await r.quote(order(buyer), crypto.randomUUID());
    const id = q.commitmentId as Hex;
    const funding = await signedFunding(buyer, id);
    expect((await post(world.info.operators[0]!, funding.path, funding.body)).status).toBe(200);
    await until('the end', () => r.deal(id)?.outcome === 'Released');
    return id;
  };

  it("review 1401: the operators cannot give the time when 24 hours have passed on the adapter's own clock: the copy is dropped all the same", async () => {
    const disk = await setup();
    const r = await start(disk);
    const id = await ended(r, buyerAgent());
    r.operators.forEach((o) => o.rule((m, p) => (m === 'GET' && p === '/.well-known/holdback.json' ? { status: 503 } : 'pass')));
    const realNow = Date.now.bind(Date);
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 86_460_000);
    await until('the copy to be dropped', () => r.deal(id)?.signedDelivery?.ciphertext === undefined, 10_000).finally(() => (clock.mockRestore(), world.advance(86_460)));
    expect(r.deal(id)?.keepUntil).toBeUndefined();
  });

  it('operators that keep the ciphertext address hidden after the end: three posts at the normal pace, one alert, then the waits double', async () => {
    const disk = await setup();
    const r = await start(disk);
    const buyer = buyerAgent();
    const id = await ended(r, buyer);
    const before = deliveryPosts(r).length;
    unreadable(r, id, 'Released', () => false);
    await new Promise((x) => setTimeout(x, 12_000));
    const reposts = deliveryPosts(r).length - before;
    expect(reposts, 'without the back-off, about 20 posts in 12 s at a 600 ms pace').toBeGreaterThanOrEqual(3);
    expect(reposts).toBeLessThanOrEqual(7);
    const alerts = r.lines.filter((l) => l.includes(`ALERT ${id} delivery.unreadable`));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain(`until it drops its copy at ${r.deal(id)!.keepUntil}`);
    expect(await count(buyer, id, 'delivery.submitted'), 'one delivery on the chain').toBe(1);
  }, 30_000);

  it('Released with no readable record and no ciphertext kept: nothing is signed or posted, the adapter alerts delivery.lost and records the end', async () => {
    const disk = await setup();
    const one = await start(disk);
    const buyer = buyerAgent();
    const { body: q } = await one.quote(order(buyer), crypto.randomUUID());
    const id = q.commitmentId as Hex;
    const funding = await signedFunding(buyer, id);
    expect((await post(world.info.operators[0]!, funding.path, funding.body)).status).toBe(200);
    await until('the delivery', () => one.deal(id)?.stage === 'delivered');
    await one.stop();
    const { readFileSync, writeFileSync } = await import('node:fs');
    const j = disk.read()!;
    delete j.deals[id]!.signedDelivery!.ciphertext;
    delete j.deals[id]!.outcome;
    writeFileSync(JSON.parse(readFileSync(disk.file, 'utf8')).journal, JSON.stringify(j));
    const two = await start(disk);
    unreadable(two, id, 'Released', () => false);
    await until('the end', () => two.deal(id)?.outcome === 'Released');
    expect(two.lines.find((l) => l.includes(`ALERT ${id} delivery.lost`))).toContain('it never signs a second delivery');
    expect(deliveryPosts(two)).toEqual([]);
  });
});

describe("the coordinator's rules for re-posting", () => {
  const fundedDeal = async (r: AdapterRun, buyer: Agent) => {
    const { body: q } = await r.quote(order(buyer), crypto.randomUUID());
    const id = q.commitmentId as Hex;
    const funding = await signedFunding(buyer, id);
    expect((await post(world.info.operators[0]!, funding.path, funding.body)).status).toBe(200);
    return id;
  };
  const lostOffer = (r: AdapterRun, id: string, until: () => boolean) => r.operators.forEach((o) => o.rule((m, p) => (m === 'GET' && p === `/v1/commitments/${id}` && !until() ? { status: 404, body: { type: 'not_found', detail: `no commitment ${id}` } } : 'pass')));
  const offerPosts = (r: AdapterRun) => r.operators.flatMap((o) => o.seen).filter((x) => x.method === 'POST' && x.path === '/v1/commitments').length;
  const alertLine = (r: AdapterRun, type: string) => r.lines.find((l) => l.includes(`ALERT`) && l.includes(` ${type}`));

  it('an offer the operators lost is posted again with the same signed bytes, before it expires, and the deal is paid once', async () => {
    const disk = await setup();
    const r = await start(disk);
    const buyer = buyerAgent();
    const { body: q } = await r.quote(order(buyer), crypto.randomUUID());
    const id = q.commitmentId as Hex;
    const before = offerPosts(r);
    const reposted = () => offerPosts(r) > before;
    lostOffer(r, id, reposted);
    await until('the offer to be posted again', reposted);
    const body = JSON.parse(r.operators.flatMap((o) => o.seen).filter((x) => x.method === 'POST' && x.path === '/v1/commitments').at(-1)!.body!);
    expect(body).toEqual(disk.read()!.deals[id]!.offerPosted!.body);
    expect(body.signatures.seller).toBe((await buyer.call('GET', `/v1/commitments/${id}/terms`)).signatures.seller);
    const paid = await balanceOf(SELLER().address.toLowerCase());
    const funding = await signedFunding(buyer, id);
    expect((await post(world.info.operators[0]!, funding.path, funding.body)).status).toBe(200);
    await exactlyOnce(buyer, id, paid);
  });

  it('an unfunded offer lost after its offerExpiresAt is not posted again: the adapter alerts, naming deliverBy', async () => {
    const disk = await setup();
    const r = await start(disk);
    const buyer = buyerAgent();
    const { body: q } = await r.quote(order(buyer), crypto.randomUUID());
    const id = q.commitmentId as Hex;
    world.advance(1900);
    const before = offerPosts(r);
    lostOffer(r, id, () => false);
    await until('the offer.lost alert', () => alertLine(r, 'offer.lost') !== undefined);
    expect(alertLine(r, 'offer.lost')).toContain(`its offer expired at`);
    expect(alertLine(r, 'offer.lost')).toContain(`deliverBy ${disk.read()!.deals[id]!.terms.timing.deliverBy}`);
    expect(offerPosts(r), 'no offer posted since the loss').toBe(before);
  });

  it('a funded offer lost after its offerExpiresAt is posted again with the same bytes, and the deal is paid once', async () => {
    const disk = await setup({ readsUntilComplete: 8 });
    const r = await start(disk);
    const buyer = buyerAgent();
    const paid = await balanceOf(SELLER().address.toLowerCase());
    const id = await fundedDeal(r, buyer);
    await until('the job to start', () => r.deal(id)?.stage === 'started');
    world.advance(1900);
    const before = offerPosts(r);
    const reposted = () => offerPosts(r) > before;
    lostOffer(r, id, reposted);
    await until('the offer to be posted again', reposted);
    expect(JSON.parse(r.operators.flatMap((o) => o.seen).filter((x) => x.method === 'POST' && x.path === '/v1/commitments').at(-1)!.body!)).toEqual(disk.read()!.deals[id]!.offerPosted!.body);
    expect(alertLine(r, 'offer.lost')).toBeUndefined();
    await exactlyOnce(buyer, id, paid);
  });

  it('review 1369: a restore loses two funded orders of one buyer: both offers are posted again, and both deals are paid once', async () => {
    const disk = await setup({ readsUntilComplete: 12 });
    const r = await start(disk);
    const buyer = buyerAgent();
    const paid = await balanceOf(SELLER().address.toLowerCase());
    const a = await fundedDeal(r, buyer);
    const b = await fundedDeal(r, buyer);
    await until('both jobs started', () => r.deal(a)?.stage === 'started' && r.deal(b)?.stage === 'started');
    const back = new Set<string>();
    r.operators.forEach((o) => o.onReply((m, p) => {
      if (m !== 'POST' || p !== '/v1/commitments') return;
      const body = o.seen.at(-1)?.body ?? '';
      for (const id of [a, b]) if (body.includes(id.slice(2))) back.add(id);
    }));
    r.operators.forEach((o) => o.rule((m, p) => (m === 'GET' && [a, b].some((id) => p === `/v1/commitments/${id}` && !back.has(id)) ? { status: 404, body: { type: 'not_found', detail: 'no such commitment' } } : 'pass')));
    await until('both offers posted again', () => back.has(a) && back.has(b));
    expect(alertLine(r, 'offer.lost')).toBeUndefined();
    let prices = 0n;
    for (const id of [a, b]) {
      expect((await buyer.waitFor(id, ['Released', 'Refunded', 'Escalated'], 30_000)).escrowState).toBe('Released');
      expect(stub!.runs().filter((x) => x.key === id), 'one job for the deal').toHaveLength(1);
      expect(await count(buyer, id, 'delivery.submitted'), 'one delivery').toBe(1);
      const terms = await termsOf(buyer, id);
      const l = ledgerOf(await events(buyer, id), terms, 'Released');
      expect(checkLedger(l, terms), "the deal's own ledger: one payment of its price to the seller").toEqual([]);
      writeLedger(expect.getState().currentTestName ?? '', l);
      prices += BigInt(terms.price.amount);
    }
    await until('both payouts', async () => (await balanceOf(SELLER().address.toLowerCase())) - paid >= prices);
    expect((await balanceOf(SELLER().address.toLowerCase())) - paid, 'the two prices, each paid once').toBe(prices);
  });

  it('an offer lost after the buyer funded a later offer for the same order is not posted again', async () => {
    const disk = await setup();
    const r = await start(disk);
    const buyer = buyerAgent();
    const { body: first } = await r.quote(order(buyer), crypto.randomUUID());
    const second = await fundedDeal(r, buyer);
    await delivered(r, second);
    const before = offerPosts(r);
    lostOffer(r, first.commitmentId, () => false);
    await until('the offer.lost alert', () => alertLine(r, 'offer.lost') !== undefined);
    expect(alertLine(r, 'offer.lost')).toContain(`the buyer has funded deal ${second} for the same order since`);
    expect(offerPosts(r), 'no offer posted since the loss').toBe(before);
  });

  it('a delivery lost when the journal keeps no ciphertext is never signed again: the adapter alerts, then alerts again at deliverBy', async () => {
    const disk = await setup();
    const one = await start(disk);
    const buyer = buyerAgent();
    const id = await fundedDeal(one, buyer);
    await delivered(one, id);
    await one.stop();
    const j = disk.read()!;
    delete j.deals[id]!.signedDelivery!.ciphertext;
    j.deals[id]!.outcome = undefined as never;
    delete j.deals[id]!.outcome;
    const { writeFileSync } = await import('node:fs');
    writeFileSync(JSON.parse((await import('node:fs')).readFileSync(disk.file, 'utf8')).journal, JSON.stringify(j));
    const two = await start(disk);
    const hide = (x: J) => ({ ...x, items: (x.items ?? []).filter((e: J) => e.type !== 'delivery.submitted') });
    two.operators.forEach((o) => o.rule((m, p) => (m === 'GET' && p === `/v1/commitments/${id}` ? { rewrite: (x: J) => ({ ...x, escrowState: 'Held' }) } : m === 'GET' && p === `/v1/commitments/${id}/events` ? { rewrite: hide } : 'pass')));
    await until('the delivery.lost alert', () => alertLine(two, 'delivery.lost') !== undefined);
    expect(alertLine(two, 'delivery.lost')).toContain('it never signs a second delivery');
    world.advance(2 * 86_400 + 60);
    await until('the deadline alert', () => alertLine(two, 'delivery.deadline_passed') !== undefined);
    expect(alertLine(two, 'delivery.deadline_passed')).toContain(j.deals[id]!.terms.timing.deliverBy);
    expect(two.operators.flatMap((o) => o.seen).filter((x) => x.method === 'POST' && (/\/deliveries$/.test(x.path) || x.path === '/v1/ciphertext'))).toEqual([]);
  });

  it('operators that stay behind the chain past the stated polls: the adapter alerts, naming judgeBy, and the deal still ends once', async () => {
    const disk = await setup();
    const r = await start(disk);
    const buyer = buyerAgent();
    let behind = true;
    const paid = await balanceOf(SELLER().address.toLowerCase());
    let id = '' as Hex;
    const hide = (x: J) => ({ ...x, items: (x.items ?? []).filter((e: J) => e.type !== 'delivery.submitted') });
    r.operators.forEach((o) => o.rule((m, p) => (!behind || r.deal(id)?.stage !== 'delivered' ? 'pass' : m === 'GET' && p === `/v1/commitments/${id}` ? { rewrite: (x: J) => ({ ...x, escrowState: 'Delivered' }) } : m === 'GET' && p === `/v1/commitments/${id}/events` ? { rewrite: hide } : m === 'POST' && /\/deliveries$/.test(p) ? { status: 503 } : 'pass')));
    id = await fundedDeal(r, buyer);
    await until('the operators.behind alert', () => alertLine(r, 'operators.behind') !== undefined, 30_000);
    expect(alertLine(r, 'operators.behind')).toContain(`judgeBy ${disk.read()!.deals[id]!.terms.timing.judgeBy}`);
    behind = false;
    await exactlyOnce(buyer, id, paid);
    await until('the outcome', () => r.deal(id)?.outcome === 'Released');
  }, 60_000);

  it("a delivery that would not fit the store's record limit is refused cleanly: nothing is signed or sent, and the adapter alerts", async () => {
    const disk = await setup();
    const r = await start(disk, undefined, 9_000);
    const buyer = buyerAgent();
    const id = await fundedDeal(r, buyer);
    await until('the delivery.too_large alert', () => alertLine(r, 'delivery.too_large') !== undefined);
    expect(alertLine(r, 'delivery.too_large')).toContain(`before ${disk.read()!.deals[id]!.terms.timing.deliverBy}`);
    expect(disk.read()!.deals[id]!.signedDelivery).toBeUndefined();
    expect(await count(buyer, id, 'delivery.submitted')).toBe(0);
  });

  it("the largest ciphertext the operators take, 1 MiB, fits one record under the Worker's 2,000,000-byte limit", async () => {
    const disk = await setup();
    const r = await start(disk);
    const buyer = buyerAgent();
    const id = await fundedDeal(r, buyer);
    await delivered(r, id);
    const deal = disk.read()!.deals[id]!;
    const biggest = { ...deal, signedDelivery: { ...deal.signedDelivery!, ciphertext: Buffer.alloc(1_048_576).toString('base64') } };
    expect(JSON.stringify(biggest).length).toBeLessThan(RECORD_LIMIT_BYTES);
  });
});


describe('unattended mode: samples, a start that repeats or can be found, and the setup check', () => {
  const GOOD = '{"summary": "Reviewed {{target}}.", "target": "{{target}}"}';
  const BAD = '{"summary": "nothing was reviewed"}';
  const unattended = async (stubOptions: Partial<JobStubOptions> = {}, start: J = {}, samples: { good: string; bad: string } = { good: GOOD, bad: BAD }, extra: J = {}) => {
    const disk = await setup(stubOptions, { mode: 'unattended', samples: { good: 'good.json', bad: 'bad.json' }, probe: { scope: SCOPE }, ...extra });
    const { writeFileSync, readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    writeFileSync(join(disk.dir, 'good.json'), samples.good);
    writeFileSync(join(disk.dir, 'bad.json'), samples.bad);
    if (Object.keys(start).length) {
      const f = JSON.parse(readFileSync(disk.file, 'utf8'));
      f.sellerApi.start = { ...f.sellerApi.start, ...start };
      writeFileSync(disk.file, JSON.stringify(f));
    }
    return disk;
  };
  const FIND = { find: { path: 'references/{{commitmentId}}/runs', read: { jobs: '/runs', jobId: '/id' } } };
  const funded = async (r: AdapterRun, buyer: Agent) => {
    const { status, body: q } = await r.quote(order(buyer), crypto.randomUUID());
    expect(status, JSON.stringify(q)).toBe(200);
    const id = q.commitmentId as Hex;
    const funding = await signedFunding(buyer, id);
    expect((await post(world.info.operators[0]!, funding.path, funding.body)).status).toBe(200);
    return id;
  };

  it('refuses to start without samples and a probe, and names the guided pilot', async () => {
    const disk = await setup({}, { mode: 'unattended' });
    await expect(start(disk)).rejects.toThrow(/mode "unattended" needs samples: .*probe: .*use mode "guided-pilot".*the guided-pilot fallback/);
  });

  it('refuses a start it can neither repeat safely nor find by the deal\'s ID', async () => {
    const disk = await unattended({}, { repeatable: false });
    await expect(start(disk)).rejects.toThrow(/a start the adapter can repeat safely .* or find by the deal's ID .*the mapping says "repeatable": false.*guided-pilot fallback/);
  });

  it('the setup check orders one probe job under one key, sent twice, records it, and does not run again; then a deal is paid once', async () => {
    const disk = await unattended();
    const one = await start(disk);
    const check = disk.read()!.apiCheck!;
    expect(check).toMatchObject({ jobId: '41', recoverySec: 2700, deliverWithinSec: 2 * 86_400 });
    expect(check.receiptSigners).toHaveLength(2);
    expect(stub!.requests.filter((x) => x.method === 'POST' && x.path.endsWith('/runs')).map((x) => x.requestKey)).toEqual([check.probeId, check.probeId]);
    expect(stub!.runs().filter((x) => x.key === check.probeId)).toHaveLength(1);
    await one.stop();
    const two = await start(disk);
    expect(stub!.requests.filter((x) => x.method === 'POST' && x.path.endsWith('/runs'))).toHaveLength(2);
    expect(two.lines.join('\n')).toContain('The job API check passed at');
    const buyer = buyerAgent();
    const paid = await balanceOf(SELLER().address.toLowerCase());
    const id = await funded(two, buyer);
    await exactlyOnce(buyer, id, paid);
  });

  it('the setup check refuses an API that starts a second job under the same key', async () => {
    const disk = await unattended({ keyIgnored: true });
    await expect(start(disk)).rejects.toThrow(/the job API check failed: the same key started two jobs, 41 and 42: the start is not idempotent/);
  });

  it('the setup check refuses a delivery window shorter than the recovery budget', async () => {
    const disk = await unattended({ estimateOverride: { turnaroundSeconds: 300 } });
    await expect(start(disk)).rejects.toThrow(/the delivery window, 300 s, leaves no time for the 2700 s recovery budget/);
  });

  for (const [name, samples, why] of [
    ['a known-bad report that passes', { good: GOOD, bad: GOOD }, 'the known-bad report passes'],
    ['a known-good report the checks refuse', { good: BAD, bad: BAD }, 'the known-good report is refused'],
  ] as const) {
    it(`${name}: the quote is refused before any offer is signed, with an alert`, async () => {
      const disk = await unattended({}, {}, samples);
      const r = await start(disk);
      const { status } = await r.quote(order(buyerAgent()), crypto.randomUUID());
      expect(status).toBe(503);
      expect(Object.keys(disk.read()!.deals)).toEqual([]);
      expect(r.lines.find((l) => l.includes('ALERT none checks.samples_failed'))).toContain(why);
    });
  }

  it('a start that cannot repeat but can be found: its answer lost, the lookup finds the one job, which is delivered once and paid once', async () => {
    const disk = await unattended({ keyIgnored: true }, { repeatable: false, ...FIND });
    const r = await start(disk);
    let lost = 0;
    r.api.rule((m, p) => (m === 'POST' && p.endsWith('/runs') && lost++ === 0 ? 'lose-reply' : 'pass'));
    const buyer = buyerAgent();
    const paid = await balanceOf(SELLER().address.toLowerCase());
    const id = await funded(r, buyer);
    await exactlyOnce(buyer, id, paid);
    expect(r.deal(id)?.note ?? '').not.toContain('start-unknown');
    expect(r.lines.join('\n')).toContain("found by the deal's ID after the start's answer was lost");
  });

  it('an order whose quote gives a delivery window under the recovery budget is refused in unattended mode, though the probe passed', async () => {
    const disk = await unattended();
    const r = await start(disk);
    r.api.rule((m, p) => (m === 'POST' && p.endsWith('/estimates') ? { rewrite: (x: J) => ({ estimate: { ...x.estimate, turnaroundSeconds: 600 } }) } : 'pass'));
    const { status } = await r.quote(order(buyerAgent()), crypto.randomUUID());
    expect(status).toBe(503);
    expect(Object.keys(disk.read()!.deals)).toEqual([]);
    expect(r.lines.join('\n')).toContain("this order's delivery window, 600 s, leaves no room for the 2700 s recovery budget");
  });

  it("review 1369: a lookup that lists the same buyer's earlier job for a second order delivers nothing of it and alerts job.taken", async () => {
    const disk = await unattended({ keyIgnored: true }, { repeatable: false, ...FIND });
    const r = await start(disk);
    const buyer = buyerAgent();
    const first = await funded(r, buyer);
    await until('the first delivery', () => r.deal(first)?.stage === 'delivered');
    const firstJob = r.deal(first)!.jobId!;
    let lost = 0;
    r.api.rule((m, p) => (m === 'POST' && p.endsWith('/runs') && lost++ === 0 ? 'lose-reply' : m === 'GET' && p.includes('/references/') ? { rewrite: () => ({ runs: [{ id: Number(firstJob) }] }) } : 'pass'));
    const second = await funded(r, buyer);
    await until('the second deal to hold', () => r.deal(second)?.stage === 'start-unknown');
    expect(r.deal(second)?.jobId).toBeUndefined();
    expect(r.lines.find((l) => l.includes(`ALERT ${second} job.taken`))).toContain(`deal ${first} already holds it`);
    await new Promise((x) => setTimeout(x, 500));
    expect(await count(buyer, second, 'delivery.submitted')).toBe(0);
  });

  it('a lookup that lists two jobs for one deal starts none and alerts, naming the guided-pilot fallback', async () => {
    const disk = await unattended({ keyIgnored: true }, { repeatable: false, ...FIND });
    const r = await start(disk);
    let lost = 0;
    r.api.rule((m, p) => (m === 'POST' && p.endsWith('/runs') && lost++ === 0 ? 'lose-reply' : m === 'GET' && p.includes('/references/') ? { rewrite: (x: J) => ({ runs: [...x.runs, { id: 99 }] }) } : 'pass'));
    const buyer = buyerAgent();
    const id = await funded(r, buyer);
    await until('start-unknown', () => r.deal(id)?.stage === 'start-unknown');
    expect(r.lines.find((l) => l.includes(`ALERT ${id} job.ambiguous`))).toMatch(/The guided-pilot fallback: a person names the right one with POST \/deals\/.*\/job before/);
    expect(await count(buyer, id, 'delivery.submitted')).toBe(0);
  });
});


describe('crow#1372: operators behind the chain show a state earlier than the hold the adapter saw', () => {
  const stale = (r: AdapterRun, id: string, state: string, on: () => boolean) =>
    r.operators.forEach((o) => o.rule((m, p) => (on() && m === 'GET' && p === `/v1/commitments/${id}` ? { rewrite: (x: J) => ({ ...x, escrowState: state }) } : 'pass')));
  const steps: Array<[string, string, (r: AdapterRun, id: string) => boolean, Partial<JobStubOptions>]> = [
    ['before a start is sent again', 'Offered', (r, id) => r.deal(id)?.stage === 'starting' && (r.deal(id)?.startAttempts ?? 0) > 0, {}],
    ['while the job runs', 'AcceptedByAdjudicator', (r, id) => r.deal(id)?.stage === 'started', { readsUntilComplete: 6 }],
    ['after the delivery', 'Expired', (r, id) => r.deal(id)?.stage === 'delivered', {}],
  ];
  for (const [name, state, at, options] of steps) {
    it(`${name}, ${state}: the adapter closes nothing, reads again, and the deal is paid once`, async () => {
      const disk = await setup(options);
      const r = await start(disk);
      const buyer = buyerAgent();
      const paid = await balanceOf(SELLER().address.toLowerCase());
      const { body: q } = await r.quote(order(buyer), crypto.randomUUID());
      const id = q.commitmentId as Hex;
      let polls = 0;
      stale(r, id, state, () => at(r, id) && polls++ < 20);
      if (state === 'Offered') r.api.rule((m, p) => (m === 'POST' && p.endsWith('/runs') && polls < 20 ? { status: 503 } : 'pass'));
      const funding = await signedFunding(buyer, id);
      expect((await post(world.info.operators[0]!, funding.path, funding.body)).status).toBe(200);
      await until('the stale reads', () => polls >= 20, 20_000);
      expect(r.deal(id)?.stage, r.deal(id)?.note).not.toBe('closed');
      expect(r.deal(id)?.outcome).not.toBe('Expired');
      expect(r.lines.join('\n')).toContain(`the operators show the deal ${state}, earlier than the hold the adapter has already seen`);
      await exactlyOnce(buyer, id, paid);
      await until('the outcome', () => r.deal(id)?.outcome === 'Released');
    });
  }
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
    const terms = await termsOf(buyer, id);
    const l = ledgerOf(await events(buyer, id), terms, 'Refunded');
    expect(checkLedger(l, terms), 'the ledger in base units').toEqual([]);
    expect(l.refund, 'the whole hold back to the payer').toBe(l.hold);
    writeLedger(expect.getState().currentTestName ?? '', l);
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
