import type { Hex } from 'viem';
import { canonicalKeccak, type DeletionRecord, type Hex32, type Judgment, type SettlementEvent } from '@holdback/core';
import { LiveChain, type DeploymentFile, type EvmSettlement } from '@holdback/settlement/live';
import { EvmWorld } from '@holdback/settlement/evm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Agent } from '../../../examples/agent.ts';
import { CSV, deploymentOf, estimateShim, host, type J, lc, party, PRICE, ready, RELAYER, root, sleep, untilBoth } from '../test/anvil.ts';
import { MemoryStorage, PublicWorld } from './index.js';
import { carriedRows, carryBack } from './recovery.js';
import { printed, worldCheck } from '../scripts/world-check.ts';

const ENV = { OPERATOR_FEE_BPS: '0', OPERATOR_FEE_MIN: '0', OPERATOR_FEE_GAS: '0' };
const WORK = new TextEncoder().encode(CSV);
const BAD = new TextEncoder().encode('customer_id,email\n1,ada@example.com\n');

class History extends MemoryStorage {
  onLane: (() => Promise<void>) | undefined;

  override async put(entries: Record<string, unknown>): Promise<void> {
    await super.put(entries);
    if (this.onLane && Object.keys(entries).some((k) => k.startsWith('lane:'))) {
      const f = this.onLane;
      this.onLane = undefined;
      await f();
    }
  }

  async at(keep: (key: string) => boolean = () => true): Promise<History> {
    const copy = new History();
    const rows = [...(await this.list({ prefix: '' }))].filter(([k]) => keep(k));
    for (let i = 0; i < rows.length; i += 100) await copy.put(Object.fromEntries(rows.slice(i, i + 100)));
    return copy;
  }
}

describe.skipIf(!ready)(`the world restored to an earlier moment while the chain is ahead (anvil)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  let anvil: EvmWorld;
  let shim: Awaited<ReturnType<typeof estimateShim>>;
  let deployment: DeploymentFile;
  let storage = new History();
  let world: PublicWorld;
  let demo: Awaited<ReturnType<typeof host>>;
  let d: J;
  const errors: string[] = [];

  const open = async (s: History) => {
    const chain = new LiveChain({ deployment, rpcUrls: [shim.url], relayerKey: RELAYER, pollMs: 200, rebroadcastMs: 10_000, mintBatchMs: 200 });
    storage = s;
    return (world = await PublicWorld.open({ storage: s, env: ENV, live: { chain, beacon: 'sim' }, requireLiveJudges: false, minWindowSec: 5, faucetPerClient: 100, onError: (e) => errors.push(e.message) }));
  };
  const up = async () => {
    for (const end = Date.now() + 90_000; !world.ready() && Date.now() < end; ) await sleep(250);
    expect(world.ready(), errors.slice(-5).join('\n')).toBe(true);
  };
  const restore = async (s: History) => {
    errors.length = 0;
    await demo.deploy(() => open(s));
    await up();
  };

  beforeAll(async () => {
    anvil = await EvmWorld.start(root, { blockTimeSec: 1, token: 'test-usdc' });
    shim = await estimateShim(anvil.rpcUrl);
    deployment = deploymentOf(anvil);
    await open(storage);
    const { start } = (await storage.get<{ start: string }>('meta'))!;
    await anvil.fresh(canonicalKeccak({ sim: 'holdback/demo-cloud/v1', start }));
    demo = await host(world);
    await up();
    d = (await (await fetch(`${demo.urls[0]}/.well-known/holdback.json`)).json()) as J;
  }, 200_000);
  afterAll(async () => {
    await demo?.close();
    await shim?.close();
    await anvil?.stop();
  });

  const evm = () => world.chain as EvmSettlement;
  const stage = async (id: Hex) => (await evm().stage(id as Hex32)).stage;
  const sends = async () => {
    const counts = await Promise.all((evm().world as LiveChain).lanes.slice(1).map((a) => anvil.publicClient.getTransactionCount({ address: a.address })));
    return counts.reduce((a, b) => a + b, 0);
  };
  const get = async (path: string): Promise<{ status: number; body: J }> => {
    const res = await fetch(`${demo.urls[0]}${path}`);
    return { status: res.status, body: await res.json() };
  };
  const post = async (path: string, body: J, key: string = crypto.randomUUID()): Promise<{ status: number; body: J }> => {
    const res = await fetch(`${demo.urls[0]}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const upload = async (bytes: Uint8Array) => (await fetch(`${demo.urls[0]}/v1/ciphertext`, { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'idempotency-key': crypto.randomUUID() }, body: bytes as BodyInit })).status;
  const balance = (a: string) => evm().tokenBalance(a as Hex, true);

  interface Deal { id: Hex; terms: J; signedOffer: J; buyer: Agent; seller: Agent }
  async function offered(timing: J = {}, rubric = false, acceptance: J = {}): Promise<Deal> {
    const [b, s] = [party(demo.urls, deployment), party(demo.urls, deployment)];
    for (const a of [b.agent, s.agent]) await a.call('POST', '/v1/faucet', { address: a.address });
    const [primary, fallback, appeal] = d.demo.adjudicators.map((a: J) => a.address as string);
    const request = {
      nonce: `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')}`, disclosure: 'public', template: rubric ? 'default' : 'checks-only', clubId: d.demo.clubId, seller: s.agent.address,
      buyer: { address: b.agent.address, encryptionPublicKey: b.agent.encryptionPublicKey }, adjudicators: { primary, fallback, appeal },
      price: { token: lc(deployment.token.address), amount: PRICE }, deliverable: { kind: 'dataset', description: 'customers.csv, one row per customer', format: 'text/csv' },
      checks: [{ id: 'rows', type: 'row_count_range', required: true, min: 3, max: 3 }],
      ...(rubric ? { rubric: { passThreshold: 300, criteria: [{ id: 'clear', description: 'The columns are named clearly.', weight: 100, anchors: { '0': 'Unclear', '2': 'Partly', '4': 'Clear' } }] } } : {}),
      ...acceptance,
      timing: { judgeWithinSec: 60, fallbackWithinSec: 60, appealWindowSec: 0, appealDecideSec: 60, ...timing },
    };
    const signed = await s.agent.sign(await s.agent.call('POST', '/v1/prepare/offer', request), { kind: 'offer', request, registration: await s.agent.registration(primary!), rulebookHash: await s.agent.rulebookHash(d.demo.clubId) } as J);
    const { id, signatures: _s, ...terms } = signed.body; // eslint-disable-line @typescript-eslint/no-unused-vars
    expect((await post(signed.path, signed.body)).status).toBe(200);
    await untilBoth(b.agent, id, ['AcceptedByAdjudicator'], 30_000);
    return { id, terms, signedOffer: signed, buyer: b.agent, seller: s.agent };
  }
  const heldReject = () => offered({ judgeWithinSec: 1800, rejectGraceSec: 0 }, true, { cureCap: 0 });
  const fund = async (x: Deal, key?: string) => {
    const { prepared, intent } = await x.buyer.prepareAgreeAndFund(x.terms, 40_000_000n);
    const signed = await x.buyer.sign(prepared, intent);
    const r = await post(signed.path, signed.body, key);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return signed;
  };
  const deliver = async (x: Deal, work = WORK, key?: string) => {
    const { prepared, intent } = await x.seller.prepareDelivery(x.terms, work);
    const signed = await x.seller.sign(prepared, intent);
    const ciphertext = new Uint8Array(await (await fetch((intent as J).ciphertext.uri)).arrayBuffer());
    const r = await post(signed.path, signed.body, key);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return { signed, ciphertext };
  };
  const notices = async (id: string) => ((await get(`/v1/commitments/${id}`)).body.notices ?? []).join(' | ') as string;
  const deletion = async (id: string): Promise<DeletionRecord> => {
    for (let i = 0; i < 300; i++, await sleep(200)) {
      const r = await get(`/v1/commitments/${id}/deletion`);
      if (r.status === 200) return r.body;
    }
    throw new Error(`no deletion record for ${id}: ${await notices(id)}`);
  };

  const judgment = async (id: string): Promise<Judgment> => {
    for (let i = 0; i < 100; i++, await sleep(200)) {
      const r = await get(`/v1/commitments/${id}/judgment`);
      if (r.status === 200) return r.body;
    }
    throw new Error(`no judgment for ${id}: ${await notices(id)}`);
  };
  const eventsOf = async (s: History) => [...(await s.list<SettlementEvent[]>({ prefix: 'e:' })).values()].flat();
  const readableTerms = async (s: History, id: string) => 'deliverable' in ((await s.get<{ state: { terms: object } }>(`b:${id}`))?.state.terms ?? {});
  const checked = async (id: string) => {
    const r = await worldCheck({ deployment, rpcUrls: [anvil.rpcUrl], api: demo.urls[0], since: new Date(0) });
    return { finding: r.deals.find((x) => x.id === id)?.finding, lost: r.lostJudges, text: printed(r) };
  };

  it('a deal paid after the restore point: the sync follows the contract, nothing is sent or paid again, and the next deal uses a fresh transaction number', async () => {
    const x = await offered();
    const point = await storage.at();
    const funding = await fund(x);
    await deliver(x);
    await untilBoth(x.buyer, x.id, ['Released'], 60_000);
    await deletion(x.id);
    const [sent, paid] = [await sends(), await balance(x.seller.address)];

    await restore(point);
    await untilBoth(x.buyer, x.id, ['Released'], 60_000);
    expect((await post(funding.path, funding.body)).status).toBe(200);
    await deletion(x.id);
    expect(await sends()).toBe(sent);
    expect(await balance(x.seller.address)).toBe(paid);
    expect((await get(`/v1/commitments/${x.id}/judgment`)).status).toBe(404);
    expect(errors).toEqual([]);

    const y = await offered();
    await fund(y);
    await deliver(y);
    await untilBoth(y.buyer, y.id, ['Released'], 60_000);
    expect(await sends()).toBe(sent + 3);
  }, 300_000);

  it('a deletion signed before the restore comes undone: the terms are readable again, then a second record with another time is signed', async () => {
    const x = await offered();
    const point = await storage.at();
    await fund(x);
    await deliver(x);
    const first = await deletion(x.id);
    expect(await readableTerms(storage, x.id)).toBe(false);
    await sleep(1100);

    expect(await readableTerms(point, x.id)).toBe(true);
    await restore(point);
    const second = await deletion(x.id);
    expect(await readableTerms(storage, x.id)).toBe(false);
    expect(second.operator).toBe(first.operator);
    expect(Date.parse(second.deletedAt)).toBeGreaterThan(Date.parse(first.deletedAt));
    expect(second.signature).not.toBe(first.signature);
  }, 300_000);

  it('a delivery made after the restore point: the deal waits until the seller posts the same delivery again; its file is gone, so the judge returns it, and a new delivery is paid', async () => {
    const x = await offered();
    await fund(x);
    const point = await storage.at();
    await demo.pause();
    const { signed } = await deliver(x);
    const sent = await sends();

    await restore(point);
    await untilBoth(x.buyer, x.id, ['Delivered'], 30_000);
    expect(await notices(x.id)).toMatch(/^Behind the chain: .*The seller posts the same signed delivery/);
    expect((await checked(x.id)).finding).toBe('behind');

    expect((await post(signed.path, signed.body)).status).toBe(200);
    await untilBoth(x.buyer, x.id, ['Held'], 60_000);
    expect(await notices(x.id)).toMatch(/returned the delivery for cure/);
    expect((await judgment(x.id)).aggregate).toMatchObject({ decision: 'cure', reasons: ['intake refused the delivery: ciphertext_not_found', expect.stringMatching(/^defect ciphertext_missing: returned for cure/)] });
    await deliver(x);
    await untilBoth(x.buyer, x.id, ['Released'], 60_000);
    expect(await sends()).toBe(sent + 3);
    expect(await x.buyer.openDelivery(x.id)).toBe(CSV);
    expect((await checked(x.id)).finding).toBe('ok');
  }, 300_000);

  it('a delivery made after the restore point: the seller uploads the same ciphertext first, then posts the same delivery; that costs exactly one more transaction, and it is paid', async () => {
    const x = await offered();
    await fund(x);
    const point = await storage.at();
    await demo.pause();
    const { signed, ciphertext } = await deliver(x);
    const sent = await sends();

    await restore(point);
    await untilBoth(x.buyer, x.id, ['Delivered'], 30_000);
    expect((await checked(x.id)).finding).toBe('behind');
    expect(await upload(ciphertext)).toBe(200);
    expect((await post(signed.path, signed.body)).status).toBe(200);
    await untilBoth(x.buyer, x.id, ['Released'], 60_000);
    expect(await sends()).toBe(sent + 1);
    expect((await records(x.id)).map((r) => r.aggregate.decision)).toEqual(['accept']);
    expect(await x.buyer.openDelivery(x.id)).toBe(CSV);
    expect((await checked(x.id)).finding).toBe('ok');
  }, 300_000);

  it('a deal offered after the restore point is unknown until the same signed offer is posted again; it then joins with no transaction, and delivers and pays', async () => {
    const point = await storage.at();
    const x = await offered();
    await fund(x);
    const sent = await sends();

    await restore(point);
    await sleep(3000);
    expect((await get(`/v1/commitments/${x.id}`)).status).toBe(404);
    const seen = await checked(x.id);
    expect(seen.finding).toBe('missing');
    expect(seen.text).toMatch(/1 missing: the service does not know this deal/);
    expect(seen.lost).toEqual([]);
    expect(seen.text).toMatch(new RegExp(`^  {3}${x.id}  Held, deliverBy ${x.terms.timing.deliverBy.replace('Z', '.000Z')} \\(\\d+ minutes\\)$`, 'm'));

    const r = await post(x.signedOffer.path, x.signedOffer.body);
    expect([r.status, r.body.escrowState]).toEqual([200, 'Held']);
    expect(await sends()).toBe(sent);
    await deliver(x);
    await untilBoth(x.buyer, x.id, ['Released'], 60_000);
    expect(await sends()).toBe(sent + 2);
  }, 300_000);

  it('a judge that lost its key for a deal: the buyer can still accept the posted delivery itself, which pays the seller', async () => {
    const point = await storage.at();
    const x = await offered();
    await fund(x);
    await demo.pause();
    const { signed, ciphertext } = await deliver(x);

    await restore(point);
    await post(x.signedOffer.path, x.signedOffer.body);
    await upload(ciphertext);
    expect((await post(signed.path, signed.body)).status).toBe(200);
    for (let i = 0; i < 50 && !(await notices(x.id)).includes('lost the key'); i++) await sleep(200);
    expect(await notices(x.id)).toMatch(/lost the key to this deal's delivery, so it signs nothing for it: no reject and no record/);
    expect(await stage(x.id)).toBe('Delivered');
    await x.buyer.earlyAccept(x.terms, signed.body);
    await untilBoth(x.buyer, x.id, ['Released'], 60_000);
    expect(await x.buyer.openDelivery(x.id)).toBe(CSV);
  }, 300_000);

  it('a transaction in flight at the restore point is recovered by its stored row, not sent again', async () => {
    const x = await offered();
    await fund(x);
    let point!: History;
    storage.onLane = async () => void (point = await storage.at());
    await demo.pause();
    await deliver(x);
    const sent = await sends();
    expect((await point.list({ prefix: 'lane:' })).size).toBe(1);

    await restore(point);
    await untilBoth(x.buyer, x.id, ['Released'], 60_000);
    expect(world.lastRecovery()).toMatchObject({ applied: 1, dropped: 0, failed: 0 });
    expect(await sends()).toBe(sent + 1);
    expect((await storage.list({ prefix: 'lane:' })).size).toBe(0);
  }, 300_000);

  it('a reject held at the restore point: the judge judges the same attempt again and signs a second record', async () => {
    const x = await heldReject();
    await fund(x);
    await demo.pause();
    await deliver(x, BAD);
    const point = await storage.at();
    await demo.deploy(async () => world);
    const first = await judgment(x.id);
    expect(first.aggregate.decision).toBe('reject');
    expect(await stage(x.id)).toBe('Delivered');
    await sleep(1100);

    await restore(point);
    const second = await judgment(x.id);
    expect([second.attempt, second.role]).toEqual([first.attempt, first.role]);
    expect(second.recordHash).not.toBe(first.recordHash);
    expect(await stage(x.id)).toBe('Delivered');
  }, 300_000);

  it('a return for cure after the restore point: the sync follows the contract, and the judge does not judge the attempt again', async () => {
    const x = await offered({ judgeWithinSec: 1800 }, true);
    await fund(x);
    await demo.pause();
    await deliver(x, BAD);
    const point = await storage.at();
    await demo.deploy(async () => world);
    expect((await judgment(x.id)).aggregate.decision).toBe('cure');
    await untilBoth(x.buyer, x.id, ['Held'], 60_000);
    const sent = await sends();

    await restore(point);
    await untilBoth(x.buyer, x.id, ['Held'], 60_000);
    await sleep(5000);
    expect(await records(x.id)).toEqual([]);
    expect([await stage(x.id), await sends()]).toEqual(['Held', sent]);
  }, 300_000);

  it('event numbers are used again: the same number names another event after the restore', async () => {
    const point = await storage.at();
    const next = (await eventsOf(point)).length;
    await offered();
    const was = (await eventsOf(storage))[next]!;
    await restore(point);
    await offered();
    const is = (await eventsOf(storage))[next]!;
    expect(is.seq).toBe(was.seq);
    expect(is.hash).not.toBe(was.hash);
  }, 300_000);

  it('with everything lost the service opens with new judges and looks healthy; with the meta row alone the old judges are back and the deal is paid', async () => {
    const x = await offered();
    await fund(x);
    const old = storage;
    const judges = async () => (await get('/.well-known/holdback.json')).body.demo.adjudicators.map((a: J) => a.address) as string[];
    const before = await judges();

    await restore(new History());
    expect((await get('/v1/status')).status).toBe(200);
    expect((await judges()).filter((a) => before.includes(a))).toEqual([]);
    const seen = await checked(x.id);
    expect([seen.finding, seen.lost]).toEqual(['missing', [before[0]!.toLowerCase()]]);
    expect(seen.text).toMatch(/The judges' keys changed/);
    const first = d;
    d = (await get('/.well-known/holdback.json')).body;
    await fund(await offered());
    d = first;
    expect((await checked(x.id)).lost).toEqual([before[0]!.toLowerCase()]);

    await restore(await old.at((k) => k === 'meta'));
    expect(await judges()).toEqual(before);
    expect((await post(x.signedOffer.path, x.signedOffer.body)).body.escrowState).toBe('Held');
    await deliver(x);
    await untilBoth(x.buyer, x.id, ['Released'], 60_000);
  }, 300_000);

  const throughRecovery = async (point: History, restoredAgoMs = 0) => {
    const rows = (await carriedRows(storage)).map(([k, v]): [string, unknown] => (k === 'rs' ? [k, { at: (v as { at: number }).at - restoredAgoMs }] : [k, v]));
    const next = await point.at();
    await carryBack(next, rows);
    await restore(next);
  };
  const lostKey = async (id: string): Promise<J | undefined> => {
    const k = ((await get('/.well-known/holdback.json')).body.demo.judges.lostKeys ?? []).find((y: J) => y.commitmentId === id);
    return k ? { role: k.role, deadline: k.deadline, at: k.at } : undefined;
  };
  const alerts = async (): Promise<string[]> => ((await get('/.well-known/holdback.json')).body.demo.judges.lostKeys ?? []).map((k: J) => `${k.role} ${k.commitmentId}`);
  const records = async (id: string): Promise<Judgment[]> => {
    const r = await get(`/v1/commitments/${id}/judgments`);
    if (r.status === 404) {
      expect(r.body).toMatchObject({ type: 'not_found', detail: `no judgment record for ${id} on this operator` });
      return [];
    }
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.items;
  };
  const expectUnknown = async (id: string) => {
    const r = await get(`/v1/commitments/${id}/judgments`);
    expect([r.status, r.body.type, r.body.detail]).toEqual([404, 'not_found', `no commitment ${id}`]);
  };

  it.each([
    ['restored just now', 0],
    ['restored 31 minutes before start', 31 * 60_000],
  ])('crow#1373, through the recovery path (%s): World goes back to "funded" after the deal is released; it keeps the deal until the seller posts the same delivery, 20 s after the service is back for a restore long before, and the buyer opens the exact work', async (_name, restoredAgoMs) => {
    const x = await offered();
    await fund(x);
    const point = await storage.at();
    if (restoredAgoMs) await point.delete(['rs']);
    await demo.pause();
    const { signed, ciphertext } = await deliver(x);
    await x.buyer.earlyAccept(x.terms, signed.body);
    await untilBoth(x.buyer, x.id, ['Released'], 60_000);

    await throughRecovery(point, restoredAgoMs);
    expect(Date.now() - (await storage.get<{ at: number }>('rs'))!.at).toBeGreaterThanOrEqual(restoredAgoMs);
    if (restoredAgoMs) await sleep(20_000);
    const posts: string[] = [];
    for (const end = Date.now() + 90_000; Date.now() < end; await sleep(1000)) {
      const view = await get(`/v1/commitments/${x.id}`);
      const said = (view.body.notices ?? []).join(' ');
      if (view.status === 404) {
        posts.push(`offer ${(await post(x.signedOffer.path, x.signedOffer.body)).status}`);
        continue;
      }
      if (/posts the same signed delivery/.test(said)) {
        await upload(ciphertext);
        posts.push(`delivery ${(await post(signed.path, signed.body)).status}`);
        continue;
      }
      const opened = await x.buyer.openDelivery(x.id).catch((e: Error) => `refused: ${e.message.slice(0, 200)}`);
      if (opened === CSV) break;
    }
    const events = ((await get(`/v1/commitments/${x.id}/events`)).body.items ?? []).map((e: J) => `${e.seq} ${e.type}`).join(', ');
    expect(await x.buyer.openDelivery(x.id).catch((e: Error) => `refused: ${e.message}`), `posts: ${posts.join(' | ') || 'none'}; events: ${events}; notices: ${(await notices(x.id)).slice(0, 900)}`).toBe(CSV);
    expect(posts.filter((p) => p.startsWith('delivery'))).toEqual(['delivery 200']);
  }, 300_000);

  it('crow#1387: one deal row damaged in the stored data; World opens, sets that deal aside and names it, refuses every request for it, every other deal goes on, and the row put back from an earlier copy brings the deal back', async () => {
    const x = await offered();
    await fund(x);
    const y = await offered();
    await fund(y);
    const point = await storage.at();
    const good = (await point.get<J>(`b:${x.id}`))!;
    await point.put({ [`b:${x.id}`]: { ...good, state: { ...good.state, terms: {} } } });

    await restore(point);
    expect((await get('/v1/status')).status).toBe(200);
    expect((await get('/.well-known/holdback.json')).body.demo.judges.setAside).toEqual([{ commitmentId: x.id.toLowerCase(), row: `b:${x.id.toLowerCase()}`, reason: 'its terms cannot be read (TypeError)' }]);
    expect(errors.join(' ')).toContain(`World set aside the stored row b:${x.id.toLowerCase()}`);
    const view = await get(`/v1/commitments/${x.id}`);
    expect([view.status, view.body.title]).toEqual([503, 'This deal is set aside']);
    expect(view.body.detail).toMatch(/acts on nothing for this deal .*either party can call the contract directly/);
    expect((await post(`/v1/commitments/${x.id}/deliveries`, {})).status).toBe(503);
    expect((await post(x.signedOffer.path, x.signedOffer.body)).status).toBe(503);

    await deliver(y);
    await untilBoth(y.buyer, y.id, ['Released'], 60_000);

    const repaired = await storage.at();
    await repaired.put({ [`b:${x.id}`]: good });
    await restore(repaired);
    expect((await get('/.well-known/holdback.json')).body.demo.judges.setAside).toBeUndefined();
    await deliver(x);
    await untilBoth(x.buyer, x.id, ['Released'], 60_000);
  }, 300_000);

  it('rule 1: a judge that lost its key for a deal signs nothing for it, and raises an alert that names the deal and its deadline before judgeBy; past judgeBy no record blames the seller', async () => {
    const point = await storage.at();
    const x = await offered({ offerExpiresInSec: 20, fundWithinSec: 25, deliverWithinSec: 30, judgeWithinSec: 20 });
    await fund(x);
    await demo.pause();
    const { signed, ciphertext } = await deliver(x);

    await restore(point);
    await post(x.signedOffer.path, x.signedOffer.body);
    expect(await upload(ciphertext)).toBe(200);
    expect((await post(signed.path, signed.body)).status).toBe(200);
    for (const end = Date.parse(x.terms.timing.deliverBy) + 10_000; Date.now() < end; ) await sleep(1000);
    expect(await records(x.id)).toEqual([]);
    expect(await stage(x.id)).toBe('Delivered');
    expect(await lostKey(x.id)).toEqual({ role: 'primary', deadline: 'judgeBy', at: x.terms.timing.judgeBy });
    expect(Date.now()).toBeLessThan(Date.parse(x.terms.timing.judgeBy));
    expect(await notices(x.id)).toMatch(new RegExp(`lost the key .*the seller is not blamed\\. Until judgeBy ${x.terms.timing.judgeBy}, the buyer can accept`));

    for (const end = Date.parse(x.terms.timing.judgeBy) + 5000; Date.now() < end; ) await sleep(1000);
    expect(await records(x.id)).toEqual([]);
    expect((await eventsOf(storage)).filter((e) => e.commitmentId === x.id).map((e) => e.type).filter((t) => /judg|reject/.test(t))).toEqual([]);
  }, 300_000);

  it('rule 1, through the recovery path: the judge keeps its key for a deal accepted after the restore point, and the seller is paid', async () => {
    const point = await storage.at();
    const x = await offered();
    await fund(x);
    await demo.pause();
    const { signed, ciphertext } = await deliver(x);

    await throughRecovery(point);
    await post(x.signedOffer.path, x.signedOffer.body);
    await upload(ciphertext);
    expect((await post(signed.path, signed.body)).status).toBe(200);
    await untilBoth(x.buyer, x.id, ['Released'], 60_000);
    expect((await records(x.id)).map((r) => r.aggregate.decision)).toEqual(['accept']);
    expect((await alerts()).join(' ')).not.toContain(x.id);
  }, 300_000);

  it('rule 2, through the recovery path: a reject judged before the restore is not judged again, and keeps its one record', async () => {
    const x = await heldReject();
    await fund(x);
    await demo.pause();
    await deliver(x, BAD);
    const point = await storage.at();
    await demo.deploy(async () => world);
    const first = await judgment(x.id);
    expect(first.aggregate.decision).toBe('reject');
    await sleep(1100);

    await throughRecovery(point);
    await sleep(5000);
    expect((await records(x.id)).map((r) => r.recordHash)).toEqual([first.recordHash]);
    expect(await stage(x.id)).toBe('Delivered');
  }, 300_000);

  it('rule 2, through the recovery path: a return for cure judged before the restore is not judged again, and keeps its one record', async () => {
    const x = await offered({ judgeWithinSec: 1800 }, true);
    await fund(x);
    await demo.pause();
    await deliver(x, BAD);
    const point = await storage.at();
    await demo.deploy(async () => world);
    const first = await judgment(x.id);
    expect(first.aggregate.decision).toBe('cure');
    await untilBoth(x.buyer, x.id, ['Held'], 60_000);
    const sent = await sends();

    await throughRecovery(point);
    await sleep(5000);
    expect((await records(x.id)).map((r) => r.recordHash)).toEqual([first.recordHash]);
    expect([await stage(x.id), await sends()]).toEqual(['Held', sent]);
  }, 300_000);

  it('rule 3, through the recovery path: a signed deletion stays; the terms are never readable again and the same record is served', async () => {
    const x = await offered();
    const point = await storage.at();
    await fund(x);
    await deliver(x);
    const first = await deletion(x.id);
    await sleep(1100);

    await throughRecovery(point);
    expect(await readableTerms(storage, x.id)).toBe(false);
    const terms = await get(`/v1/commitments/${x.id}/terms`);
    expect(JSON.stringify(terms.body)).not.toContain('customers.csv');
    expect((await get(`/v1/commitments/${x.id}/deletion`)).body.signature).toBe(first.signature);
    await untilBoth(x.buyer, x.id, ['Released'], 60_000);
    expect((await deletion(x.id)).signature).toBe(first.signature);
    const secrets = [...(await storage.list({ prefix: 'dk:' })).keys(), ...(await storage.list({ prefix: 'jd:' })).keys()];
    expect(secrets.filter((k) => k.includes(x.id.toLowerCase()) || k.includes(x.id))).toEqual([]);
  }, 300_000);

  it('rule 3, a deal the restored data never knew: the same signed offer posted again is refused, and its terms are never stored or served (review of crow#1367)', async () => {
    const point = await storage.at();
    const x = await offered();
    await fund(x);
    await deliver(x);
    await untilBoth(x.buyer, x.id, ['Released'], 60_000);
    const first = await deletion(x.id);
    await sleep(1100);

    await throughRecovery(point);
    expect((await get(`/v1/commitments/${x.id}`)).status).toBe(404);
    const again = await post(x.signedOffer.path, x.signedOffer.body);
    expect([again.status, again.body.type, again.body.state]).toEqual([409, 'invalid_state', 'Released']);
    expect(again.body.detail).toMatch(new RegExp(`GET /v1/commitments/${x.id}/deletion`));
    expect(await storage.get(`b:${x.id}`)).toBeUndefined();
    expect(JSON.stringify((await get(`/v1/commitments/${x.id}/terms`)).body)).not.toContain('customers.csv');
    expect((await get(`/v1/commitments/${x.id}/deletion`)).body.signature).toBe(first.signature);
  }, 300_000);

  it('event numbers, through the recovery path: a number given out before the restore and used again names the deal that now holds it, in its notices', async () => {
    const point = await storage.at();
    const next = (await eventsOf(point)).length;
    const before = await offered();
    const was = (await eventsOf(storage))[next]!;
    await throughRecovery(point);
    const after = await offered();
    const is = (await eventsOf(storage))[next]!;
    expect([is.seq, is.commitmentId, is.hash === was.hash]).toEqual([was.seq, after.id, false]);
    expect(await notices(after.id)).toMatch(new RegExp(`Event numbers ${next} to \\d+ named other events before the restore`));
    expect(await notices(after.id)).toMatch(/check each event's hash and prevHash/);
    expect(before.id).not.toBe(after.id);
  }, 300_000);

  const RUNS = Number(process.env['REHEARSAL_RUNS'] ?? 1);

  it(`rehearsal: World restored through the recovery path after each step of a deal, ${RUNS} time${RUNS === 1 ? '' : 's'} in a row, with no person's step`, async () => {
    const heal = async (x: Deal, signed: J, ciphertext: Uint8Array, at: string) => {
      const answered: string[] = [];
      for (const end = Date.now() + 120_000; Date.now() < end; await sleep(500)) {
        const view = await get(`/v1/commitments/${x.id}`);
        if (view.status === 404) {
          const r = await post(x.signedOffer.path, x.signedOffer.body);
          answered.push(`offer ${r.status}`);
          if (r.status === 409 && r.body.type === 'invalid_state' && /deleted its readable content/.test(r.body.detail)) return;
          await sleep(3000);
          continue;
        }
        const said = (view.body.notices ?? []).join(' ');
        if (/posts the same signed delivery/.test(said)) {
          await upload(ciphertext);
          const r = await post(signed.path, signed.body);
          answered.push(`delivery ${r.status} ${r.status === 200 ? '' : JSON.stringify(r.body).slice(0, 300)}`);
          await sleep(3000);
          continue;
        }
        const both = await Promise.all(demo.urls.map(async (u) => (await (await fetch(`${u}/v1/commitments/${x.id}`)).json()).escrowState));
        if (both.every((st) => st === 'Released') && !/posts the same signed delivery|Catching up/.test(said)) return;
      }
      throw new Error(`${at}: ${x.id} did not settle again. Posts: ${answered.join(' | ') || 'none'}. Notices: ${(await notices(x.id)).slice(0, 300)}`);
    };
    for (let run = 1; run <= RUNS; run++) {
      const points: Array<[string, History]> = [['before the offer', await storage.at()]];
      const x = await offered();
      points.push(['accepted', await storage.at()]);
      await fund(x);
      points.push(['funded', await storage.at()]);
      await demo.pause();
      const { signed, ciphertext } = await deliver(x);
      points.push(['delivered, not judged', await storage.at()]);
      await demo.deploy(async () => world);
      await untilBoth(x.buyer, x.id, ['Released'], 60_000);
      points.push(['released', await storage.at()]);
      const deleted = await deletion(x.id);
      points.push(['deleted', await storage.at()]);
      const [judged] = await records(x.id);
      const [sent, paid] = [await sends(), await balance(x.seller.address)];

      for (const [step, point] of points) {
        const at = `run ${run}, restored to "${step}"`;
        await throughRecovery(point);
        await heal(x, signed, ciphertext, at);
        expect(await sends(), at).toBe(sent);
        expect(await balance(x.seller.address), at).toBe(paid);
        if (step === 'before the offer') {
          await expectUnknown(x.id);
          expect((await storage.get<Judgment>(`jr:${x.id}`))?.recordHash, at).toBe(judged!.recordHash);
        } else expect((await records(x.id)).map((r) => r.recordHash), at).toEqual([judged!.recordHash]);
        expect((await deletion(x.id)).signature, at).toBe(deleted.signature);
        expect(await readableTerms(storage, x.id), at).toBe(false);
        expect(JSON.stringify((await get(`/v1/commitments/${x.id}/terms`)).body), at).not.toContain('customers.csv');
        expect((await alerts()).join(' '), at).not.toContain(x.id);
      }
    }
  }, RUNS * 900_000);
});
