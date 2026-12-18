import type { Hex } from 'viem';
import { canonicalKeccak } from '@holdback/core';
import { LiveChain, type DeploymentFile, type EvmSettlement } from '@holdback/settlement/live';
import { EvmWorld } from '@holdback/settlement/evm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Agent } from '../../../examples/agent.ts';
import type { Journal } from '../../../examples/seller-adapter-core.ts';
import { jobStubSellerApi, startJobStub, type JobStub } from '../../../examples/seller-adapter-job-stub.ts';
import { adapterRun, checkLedger, ledgerOf, sellerFiles, until, writeLedger, type AdapterRun, type Disk } from '../../../examples/seller-faults-kit.ts';
import { operatorFeeOf } from '../../../examples/verify.ts';
import { deploymentOf, host, type J, party, ready, RELAYER, root, sleep, untilBoth } from '../test/anvil.ts';
import { MemoryStorage, PublicWorld } from './index.js';
import { carriedRows, carryBack } from './recovery.js';

const ENV = { OPERATOR_FEE_BPS: '1', OPERATOR_FEE_MIN: '10000', OPERATOR_FEE_GAS: '4700000' };
const KEY = 'exactly-once-anvil-credential-9d1e';
const SCOPE = { target: 'vault-core', depth: 1 };
const PRICE = '25000000';
const TEMPLATE = {
  deliverable: { kind: 'document', description: 'A review of {{target}} to depth {{depth}}.', format: 'application/json' },
  checks: [{ id: 'report', type: 'json_schema', required: true, schema: { type: 'object', required: ['summary', 'target'], properties: { target: { const: '{{target}}' } } } }],
};

class History extends MemoryStorage {
  async at(): Promise<History> {
    const copy = new History();
    const rows = [...(await this.list({ prefix: '' }))];
    for (let i = 0; i < rows.length; i += 100) await copy.put(Object.fromEntries(rows.slice(i, i + 100)));
    return copy;
  }
}

describe.skipIf(!ready)(`a seller repeating one order while the adapter and the operators restart (anvil)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  let anvil: EvmWorld;
  let deployment: DeploymentFile;
  let storage = new History();
  let world: PublicWorld;
  let demo: Awaited<ReturnType<typeof host>>;
  let stub: JobStub;
  const runs: AdapterRun[] = [];
  const disks: Disk[] = [];
  const errors: string[] = [];
  const pinned = process.env['HOLDBACK_DEPLOYMENT'];

  const open = async (s: History) => {
    const chain = new LiveChain({ deployment, rpcUrls: [anvil.rpcUrl], relayerKey: RELAYER, pollMs: 200, rebroadcastMs: 10_000, mintBatchMs: 200 });
    storage = s;
    return (world = await PublicWorld.open({ storage: s, env: ENV, live: { chain, beacon: 'sim' }, requireLiveJudges: false, minWindowSec: 5, faucetPerClient: 1000, onError: (e) => errors.push(e.message) }));
  };
  const up = async () => {
    for (const end = Date.now() + 90_000; !world.ready() && Date.now() < end; ) await sleep(250);
    expect(world.ready(), errors.slice(-5).join('\n')).toBe(true);
  };
  const reopen = async (s: History) => {
    errors.length = 0;
    await demo.deploy(() => open(s));
    await up();
  };

  beforeAll(async () => {
    anvil = await EvmWorld.start(root, { blockTimeSec: 1, token: 'test-usdc' });
    deployment = deploymentOf(anvil);
    process.env['HOLDBACK_DEPLOYMENT'] = JSON.stringify(deployment);
    await open(storage);
    const { start } = (await storage.get<{ start: string }>('meta'))!;
    await anvil.fresh(canonicalKeccak({ sim: 'holdback/demo-cloud/v1', start }));
    demo = await host(world);
    await up();
    stub = await startJobStub({ key: KEY, readsUntilComplete: 1, estimateOverride: { cost: { units: PRICE } } });
  }, 200_000);
  afterEach(async () => {
    for (const r of runs.splice(0)) await r.stop();
    for (const d of disks.splice(0)) await d.api?.close();
  });
  afterAll(async () => {
    if (pinned === undefined) delete process.env['HOLDBACK_DEPLOYMENT'];
    else process.env['HOLDBACK_DEPLOYMENT'] = pinned;
    await stub?.close();
    await demo?.close();
    await anvil?.stop();
  });

  const evm = () => world.chain as EvmSettlement;
  const sends = async () => {
    const counts = await Promise.all((evm().world as LiveChain).lanes.slice(1).map((a) => anvil.publicClient.getTransactionCount({ address: a.address })));
    return counts.reduce((a, b) => a + b, 0);
  };
  const balance = (a: string) => evm().tokenBalance(a as Hex, true);
  const payerBefore = new Map<string, bigint>();

  interface Seller {
    disk: Disk;
    key: Hex;
    address: string;
  }
  async function seller(): Promise<Seller> {
    const s = party(demo.urls, deployment);
    await s.agent.call('POST', '/v1/faucet', { address: s.agent.address });
    const api = jobStubSellerApi(stub.base);
    delete api.result.files;
    const disk = sellerFiles({ template: TEMPLATE, scope: { target: { type: 'string', pattern: '^[a-z0-9-]{1,40}$' }, depth: { type: 'integer', min: 1, max: 10 } }, sellerApi: api, extra: { pollMs: 200 } });
    disks.push(disk);
    return { disk, key: s.key, address: s.agent.address };
  }
  async function start(s: Seller, crashWhen?: (j: Journal) => boolean): Promise<AdapterRun> {
    const r = await adapterRun(s.disk, { operators: demo.urls, jobApi: stub.url, env: { HOLDBACK_KEY: s.key, JOBS_API_KEY: KEY }, ...(crashWhen ? { crashWhen } : {}) });
    runs.push(r);
    return r;
  }
  async function buyer(): Promise<Agent> {
    const b = party(demo.urls, deployment).agent;
    await b.call('POST', '/v1/faucet', { address: b.address });
    return b;
  }
  async function funded(r: AdapterRun, b: Agent): Promise<Hex> {
    const q = await r.quote({ buyer: b.address, buyerEncryptionPublicKey: b.encryptionPublicKey, scope: SCOPE }, crypto.randomUUID());
    expect(q.status, `${JSON.stringify(q.body)} ${r.lines.filter((l) => /Offer failed|Quote refused/.test(l)).join(' | ')}`).toBe(200);
    const id = q.body.commitmentId as Hex;
    await untilBoth(b, id, ['AcceptedByAdjudicator'], 30_000);
    const terms = await b.call('GET', `/v1/commitments/${id}/terms`);
    delete terms.id;
    delete terms.signatures;
    payerBefore.set(id, await balance(b.address));
    await b.agreeAndFund(terms, 100_000_000n);
    await untilBoth(b, id, ['Held'], 30_000);
    return id;
  }
  const deliveryEvents = async (b: Agent, id: Hex) => (await b.call('GET', `/v1/commitments/${id}/events?limit=200`)).items.filter((e: J) => e.type === 'delivery.submitted').length;
  async function exactlyOnce(b: Agent, s: Seller, id: Hex, o: { paid: bigint; sent: number; events?: boolean }): Promise<void> {
    await untilBoth(b, id, ['Released', 'Refunded'], 120_000).then((x) => expect(x.escrowState, JSON.stringify(x.notices)).toBe('Released'));
    expect(stub.runs().filter((x) => x.key === id), 'one job').toHaveLength(1);
    if (o.events !== false) expect(await deliveryEvents(b, id), 'one delivery').toBe(1);
    expect((await balance(s.address)) - o.paid, 'the price paid once').toBe(BigInt(PRICE));
    expect((await sends()) - o.sent, 'one delivery transaction and one settlement').toBeLessThanOrEqual(2);
    const terms = await b.call('GET', `/v1/commitments/${id}/terms`);
    const items: J[] = (await b.call('GET', `/v1/commitments/${id}/events?limit=200`)).items;
    const txs = [...new Set(items.map((e) => e.payload?.tx).filter((t): t is Hex => typeof t === 'string'))];
    const receipts = await Promise.all(txs.map((hash) => anvil.publicClient.getTransactionReceipt({ hash })));
    const parties = [b.address, s.address].map((a) => a.toLowerCase());
    const payers = [...new Set(receipts.map((r) => r.from.toLowerCase()))];
    expect(payers.filter((a) => parties.includes(a)), 'neither party pays gas: the operators relay').toEqual([]);
    const gas = { wei: receipts.reduce((a, r) => a + r.gasUsed * r.effectiveGasPrice, 0n), paidBy: `the operators' relay lanes (${payers.length} addresses), in wei of the local chain's ETH` };
    const before = payerBefore.get(id);
    const l = ledgerOf(items, terms, 'Released', gas, before === undefined ? undefined : before - (await balance(b.address)));
    if (o.events !== false) {
      expect(checkLedger(l, terms), 'the ledger in base units').toEqual([]);
      const schedule = (await b.call('GET', '/.well-known/holdback.json')).fees?.operator;
      expect(BigInt(l.operatorFee), "the operator fee the published schedule gives, no more").toBe(schedule ? operatorFeeOf(terms.price, schedule) : 0n);
    }
    writeLedger(expect.getState().currentTestName ?? '', l);
  }

  it('case 3: the adapter stops after the operators take its delivery, before the chain has it: on restart it posts nothing new, and the deal is paid once', async () => {
    const s = await seller();
    const one = await start(s);
    const b = await buyer();
    const id = await funded(one, b);
    const [paid, sent] = [await balance(s.address), await sends()];
    await demo.pause();
    one.operators[0]!.onReply((m, p) => {
      if (m === 'POST' && /\/deliveries$/.test(p)) void one.crash();
    });
    one.operators[0]!.rule((m, p) => (m === 'POST' && /\/deliveries$/.test(p) ? 'lose-reply' : 'pass'));
    await until('the crash', () => one.dead, 60_000);
    await one.stop();
    const two = await start(s);
    await sleep(2000);
    await demo.deploy(async () => world);
    await exactlyOnce(b, s, id, { paid, sent });
    await until('the restarted adapter to record the delivery', () => two.deal(id)?.stage === 'delivered', 30_000);
  }, 300_000);

  it('case 4: the operators restart while the delivery waits for the chain: it is not lost, not sent twice, and the deal ends once', async () => {
    const s = await seller();
    const r = await start(s);
    const b = await buyer();
    const id = await funded(r, b);
    const [paid, sent] = [await balance(s.address), await sends()];
    await demo.pause();
    await until('the adapter to deliver', () => r.deal(id)?.stage === 'delivered', 60_000);
    await reopen(storage);
    await exactlyOnce(b, s, id, { paid, sent });
  }, 300_000);

  it('case 4: the operators are restored to before a delivery the chain holds: the adapter posts the same delivery and ciphertext again, and the deal is paid once', async () => {
    const s = await seller();
    const r = await start(s);
    const b = await buyer();
    const id = await funded(r, b);
    const point = await storage.at();
    const [paid, sent] = [await balance(s.address), await sends()];
    await demo.pause();
    await until('the adapter to deliver', () => r.deal(id)?.stage === 'delivered', 60_000);
    await reopen(point);
    await exactlyOnce(b, s, id, { paid, sent });
  }, 300_000);

  it('case 4, crow#1373: the operators are restored to before a delivery after the deal was paid: the adapter posts the same delivery again, and nothing is paid again (that the operators take it and the buyer opens the work is crow#1367)', async () => {
    const s = await seller();
    const r = await start(s);
    const b = await buyer();
    const id = await funded(r, b);
    const point = await storage.at();
    const paid = await balance(s.address);
    await untilBoth(b, id, ['Released'], 120_000);
    const sent = await sends();
    const posts = () => r.operators.flatMap((o) => o.seen).filter((x) => x.method === 'POST' && /\/deliveries$/.test(x.path) && x.body !== undefined);
    await until('the adapter to record the end', () => r.deal(id)?.outcome === 'Released', 60_000);
    const before = posts().length;
    await demo.pause();
    await reopen(point);
    await untilBoth(b, id, ['Released'], 60_000);
    await until('the adapter to post its delivery again', () => posts().length > before, 60_000);
    expect(JSON.parse(posts().at(-1)!.body!), 'the same signed delivery, byte for byte').toEqual(JSON.parse(posts()[0]!.body!));
    expect((await balance(s.address)) - paid).toBe(BigInt(PRICE));
    expect(await sends()).toBe(sent);
    expect(stub.runs().filter((x) => x.key === id)).toHaveLength(1);
  }, 300_000);

  it('case 4: the operators are restored to before the offer: the adapter posts its signed offer again, delivers, and the deal is paid once', async () => {
    const s = await seller();
    const r = await start(s);
    const b = await buyer();
    await demo.pause();
    await sleep(500);
    await demo.deploy(async () => world);
    const point = await storage.at();
    r.operators.forEach((o) => o.rule((m, p) => (m === 'POST' && /\/deliveries$/.test(p) ? { status: 503 } : 'pass')));
    const id = await funded(r, b);
    const [paid, sent] = [await balance(s.address), await sends()];
    await reopen(point);
    r.operators.forEach((o) => o.rule(() => 'pass'));
    await exactlyOnce(b, s, id, { paid, sent });
  }, 300_000);

  it("restored to before the offer after the delivery: the judge's key for the deal is lost, so the adapter posts its offer again but not the delivery, alerts, and no signed reject follows (judging such a deal needs the judges' restore change, crow#1336)", async () => {
    const s = await seller();
    const quick = await startJobStub({ key: KEY, readsUntilComplete: 0, estimateOverride: { cost: { units: PRICE }, turnaroundSeconds: 120 } });
    try {
      const api = jobStubSellerApi(quick.base);
      delete api.result.files;
      const disk = sellerFiles({ template: TEMPLATE, scope: { target: { type: 'string', pattern: '^[a-z0-9-]{1,40}$' }, depth: { type: 'integer', min: 1, max: 10 } }, sellerApi: api, extra: { pollMs: 200, timing: { offerExpiresInSec: 60, fundWithinSec: 70, deliverWithinSec: 120, judgeWithinSec: 60, fallbackWithinSec: 60, appealWindowSec: 0, appealDecideSec: 60 } } });
      disks.push(disk);
      const r = await adapterRun(disk, { operators: demo.urls, jobApi: quick.url, env: { HOLDBACK_KEY: s.key, JOBS_API_KEY: KEY } });
      runs.push(r);
      const b = await buyer();
      const point = await storage.at();
      const id = await funded(r, b);
      await demo.pause();
      await until('the adapter to deliver', () => r.deal(id)?.stage === 'delivered', 60_000);
      await reopen(point);
      await until('the delivery.keys_changed alert', () => r.lines.some((l) => l.includes(`ALERT ${id} delivery.keys_changed`)), 90_000);
      await sleep(5000);
      const judged = await b.call('GET', `/v1/commitments/${id}/judgment`).catch(() => null);
      expect(JSON.stringify(judged?.aggregate?.reasons ?? []), 'no signed reject of work the judge could not open').not.toContain('key_unwrap_failed');
      expect(r.operators.flatMap((o) => o.seen).filter((x) => x.method === 'POST' && /\/deliveries$/.test(x.path)), 'the delivery was posted once, before the restore').toHaveLength(1);
    } finally {
      await quick.close();
    }
  }, 300_000);

  it('crow#1372: restored to just after the offer once the adapter has seen the deal funded: the adapter does not close it, and the deal is paid once', async () => {
    const s = await seller();
    const r = await start(s);
    const b = await buyer();
    const q = await r.quote({ buyer: b.address, buyerEncryptionPublicKey: b.encryptionPublicKey, scope: SCOPE }, crypto.randomUUID());
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    const id = q.body.commitmentId as Hex;
    await untilBoth(b, id, ['AcceptedByAdjudicator'], 30_000);
    const point = await storage.at();
    const terms = await b.call('GET', `/v1/commitments/${id}/terms`);
    delete terms.id;
    delete terms.signatures;
    payerBefore.set(id, await balance(b.address));
    const paid = await balance(s.address);
    r.api.rule((m, p) => (m === 'GET' && /\/runs\/[^/]+$/.test(p) ? { status: 503 } : 'pass'));
    await b.agreeAndFund(terms, 100_000_000n);
    await until('the adapter to see the hold and start the job', () => r.deal(id)?.stage === 'started', 60_000);
    const sent = await sends();
    await reopen(point);
    await sleep(3000);
    expect(r.deal(id)?.stage, r.deal(id)?.note).not.toBe('closed');
    r.api.rule(() => 'pass');
    await exactlyOnce(b, s, id, { paid, sent });
  }, 300_000);

  it('crow#1373 through the recovery path (crow#1367): World restored to just after the funding once the deal is paid, before it deleted anything; the adapter posts the same delivery, the operators take it, and the buyer opens the work', async () => {
    const s = await seller();
    const r = await start(s);
    const b = await buyer();
    const id = await funded(r, b);
    const point = await storage.at();
    const paid = await balance(s.address);
    await demo.pause();
    await until('the adapter to deliver', () => r.deal(id)?.stage === 'delivered', 60_000);
    const terms = await b.call('GET', `/v1/commitments/${id}/terms`);
    delete terms.id;
    delete terms.signatures;
    await b.earlyAccept(terms, r.deal(id)!.signedDelivery!.body);
    await untilBoth(b, id, ['Released'], 60_000);
    const sent = await sends();
    const rows = await carriedRows(storage);
    const next = await point.at();
    await carryBack(next, rows);
    await reopen(next);
    let opened: J = null;
    for (const end = Date.now() + 90_000; Date.now() < end && !opened; await sleep(1000)) opened = await b.openDelivery(id).then((x) => JSON.parse(x), () => null);
    expect(opened, `the buyer opens the work; seller: ${r.lines.slice(-4).join(' | ')}`).toMatchObject({ target: SCOPE.target });
    expect(r.lines.join('\n')).toMatch(new RegExp(`${id} (the deal is Released|ended Released), and the operators hold no readable record of its delivery`));
    expect((await balance(s.address)) - paid).toBe(BigInt(PRICE));
    expect(await sends()).toBe(sent);
    expect(stub.runs().filter((x) => x.key === id)).toHaveLength(1);
  }, 300_000);
});
