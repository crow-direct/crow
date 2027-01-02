import type { Hex } from 'viem';
import { canonicalKeccak, type SettlementEvent } from '@holdback/core';
import { LiveChain, type DeploymentFile, type EvmSettlement } from '@holdback/settlement/live';
import { EvmWorld } from '@holdback/settlement/evm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Agent } from '../../../examples/agent.ts';
import { deploymentOf, ENV, estimateShim, host, type J, lc, party, PRICE, ready, RELAYER, root, sleep, untilBoth } from '../test/anvil.ts';
import { MemoryStorage, PublicWorld } from './index.js';

type Rows = Map<string, unknown>;
interface Cut {
  write: string;
  rows: Rows;
}

const family = (key: string): string => (key.includes(':') ? key.slice(0, key.indexOf(':') + 1) : key);
const families = (keys: string[]): string => [...new Set(keys.map(family))].join(' ');
const eventsIn = (rows: Rows): SettlementEvent[] => [...rows].filter(([k]) => k.startsWith('e:')).sort(([a], [b]) => (a < b ? -1 : 1)).flatMap(([, page]) => page as SettlementEvent[]);

class Interruptible extends MemoryStorage {
  private readonly rows: Rows = new Map();
  rejects: ((keys: string[]) => boolean) | undefined;
  cuts: Cut[] | undefined;

  static async from(rows: Rows): Promise<Interruptible> {
    const s = new Interruptible();
    await s.batch(Object.fromEntries(rows));
    return s;
  }

  private commit<T>(write: string, put: Record<string, unknown>, remove: string[], apply: () => Promise<T>): Promise<T> {
    const keys = [...Object.keys(put), ...remove];
    if (this.rejects?.(keys)) {
      this.rejects = undefined;
      throw new Error('storage put failed (test)');
    }
    const done = apply();
    for (const k of Object.keys(put)) this.rows.set(k, structuredClone(put[k]));
    for (const k of remove) this.rows.delete(k);
    this.cuts?.push({ write: `${write} ${families(keys)}`, rows: this.snapshot() });
    return done;
  }

  override async put(entries: Record<string, unknown>): Promise<void> {
    return this.commit('put', entries, [], () => super.put(entries));
  }

  override async delete(keys: string[]): Promise<number> {
    return this.commit('delete', {}, keys, () => super.delete(keys));
  }

  override async batch(put: Record<string, unknown>, remove: string[] = []): Promise<void> {
    return this.commit('commit', put, remove, async () => {
      const all = Object.entries(put);
      for (let i = 0; i < all.length; i += 100) void super.put(Object.fromEntries(all.slice(i, i + 100)));
      for (let i = 0; i < remove.length; i += 100) void super.delete(remove.slice(i, i + 100));
    });
  }

  snapshot(): Rows {
    return new Map(this.rows);
  }
}

describe.skipIf(!ready)(`a save interrupted between two of its writes (anvil)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  let anvil: EvmWorld;
  let shim: Awaited<ReturnType<typeof estimateShim>>;
  let deployment: DeploymentFile;
  const storage = new Interruptible();
  let world: PublicWorld;
  let demo: Awaited<ReturnType<typeof host>>;
  let d: J;
  const errors: string[] = [];

  const opened = (s: Interruptible, said: string[] = errors) => {
    const chain = new LiveChain({ deployment, rpcUrls: [shim.url], relayerKey: RELAYER, pollMs: 200, rebroadcastMs: 10_000, mintBatchMs: 200 });
    return PublicWorld.open({ storage: s, env: ENV, live: { chain, beacon: 'sim' }, requireLiveJudges: false, minWindowSec: 5, faucetPerClient: 100, onError: (e) => said.push(e.message) });
  };
  const up = async () => {
    for (const end = Date.now() + 90_000; !world.ready() && Date.now() < end; ) await sleep(250);
    expect(world.ready(), errors.slice(-5).join('\n')).toBe(true);
  };
  const reopen = async () => {
    await demo.deploy(async () => (world = await opened(storage)));
    await up();
  };
  const resume = () => demo.deploy(async () => world);

  beforeAll(async () => {
    anvil = await EvmWorld.start(root, { blockTimeSec: 1, token: 'test-usdc' });
    shim = await estimateShim(anvil.rpcUrl);
    deployment = deploymentOf(anvil);
    world = await opened(storage);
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

  type History = Array<[type: string, tx: string | null]>;
  interface Signed { path: string; body: J }
  interface Deal { id: Hex; terms: J; signed: Signed; buyer: Agent; seller: Agent }
  interface Saved { step: string; signed: Signed; key: string; before: Rows; cuts: Cut[]; after: Rows; states: string[]; history: History }
  interface Restarted { w: PublicWorld; storage: Interruptible; said: string[]; settle(): Promise<string> }

  const direct = async (w: PublicWorld, method: 'GET' | 'POST', path: string, body?: J, key?: string): Promise<{ status: number; body: J }> => {
    const headers = { 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) };
    const res = await w.fetch(new Request(`${demo.urls[0]}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), { node: 0, origin: demo.urls[0], client: 'test' });
    return { status: res.status, body: await res.json() };
  };
  const historyOf = async (w: PublicWorld, id: string): Promise<History> => {
    const r = await direct(w, 'GET', `/v1/commitments/${id}/events?limit=100`);
    return r.status === 200 ? (r.body.items as J[]).map((e): History[number] => [e.type, e.payload?.tx ?? null]).reverse() : [];
  };
  const types = (h: History) => h.map(([type]) => type).join(',') || 'none';

  const signedOffer = async (): Promise<Deal> => {
    const [b, s] = [party(demo.urls, deployment), party(demo.urls, deployment)];
    for (const a of [b.agent, s.agent]) await a.call('POST', '/v1/faucet', { address: a.address });
    const [primary, fallback, appeal] = d.demo.adjudicators.map((a: J) => a.address as string);
    const request = {
      nonce: `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')}`, disclosure: 'public', template: 'checks-only', clubId: d.demo.clubId, seller: s.agent.address,
      buyer: { address: b.agent.address, encryptionPublicKey: b.agent.encryptionPublicKey }, adjudicators: { primary, fallback, appeal },
      price: { token: lc(deployment.token.address), amount: PRICE }, deliverable: { kind: 'dataset', description: 'customers.csv, one row per customer', format: 'text/csv' },
      checks: [{ id: 'rows', type: 'row_count_range', required: true, min: 3, max: 3 }],
      timing: { judgeWithinSec: 60, fallbackWithinSec: 60, appealWindowSec: 0, appealDecideSec: 60 },
    };
    const signed = await s.agent.sign(await s.agent.call('POST', '/v1/prepare/offer', request), { kind: 'offer', request, registration: await s.agent.registration(primary!), rulebookHash: await s.agent.rulebookHash(d.demo.clubId) } as J);
    const { id, signatures: _s, ...terms } = signed.body; // eslint-disable-line @typescript-eslint/no-unused-vars
    return { id, terms, signed, buyer: b.agent, seller: s.agent };
  };
  const signedFunding = async (x: Deal): Promise<Signed> => {
    const { prepared, intent } = await x.buyer.prepareAgreeAndFund(x.terms, 40_000_000n);
    return x.buyer.sign(prepared, intent);
  };

  const save = async (x: Deal, step: string, signed: Signed, states: string[]): Promise<Saved> => {
    const key = crypto.randomUUID();
    await demo.pause();
    const before = storage.snapshot();
    storage.cuts = [];
    const answer = await direct(world, 'POST', signed.path, signed.body, key);
    const cuts = storage.cuts;
    storage.cuts = undefined;
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    return { step, signed, key, before, cuts, after: storage.snapshot(), states, history: await historyOf(world, x.id) };
  };

  const restart = async (rows: Rows): Promise<Restarted> => {
    const copy = await Interruptible.from(rows);
    const said: string[] = [];
    const w = await opened(copy, said);
    const lanes = (w.chain as EvmSettlement).world as LiveChain;
    const settle = async () => {
      let recovery = '';
      for (let pass = 0, calm = 0; pass < 60 && calm < 2; pass++) {
        await w.work();
        const r = w.lastRecovery();
        if (r && !recovery) recovery = `, recovery applied ${r.applied} and had seen ${r.seen}`;
        calm = w.ready() && lanes.inFlight().length === 0 ? calm + 1 : 0;
        if (calm < 2) await sleep(100);
      }
      return recovery;
    };
    return { w, storage: copy, said, settle };
  };

  const compared = async (x: Deal, s: Saved, rows: Rows): Promise<{ ok: boolean; line: string; said: string[] }> => {
    const r = await restart(rows);
    const recovery = await r.settle();
    const retry = await direct(r.w, 'POST', s.signed.path, s.signed.body, s.key);
    const read = await direct(r.w, 'GET', `/v1/commitments/${x.id}`);
    const history = await historyOf(r.w, x.id);
    const ok = retry.status === 200 && read.status === 200 && s.states.includes(read.body.escrowState) && s.history.every(([type, tx], i) => history[i]?.[0] === type && history[i]?.[1] === tx);
    return { ok, line: `the same key answers ${retry.status}, the read ${read.status}${read.status === 200 ? ` ${read.body.escrowState}` : ''}, history ${types(history)}${recovery}`, said: r.said };
  };
  const writes = (s: Saved) => s.cuts.map((c) => c.write).filter((w) => /(?:^| )(?:b|e|mp|lane|lc):/.test(w));
  const walked = async (x: Deal, s: Saved, from = 0): Promise<string[]> => {
    const table: string[] = [];
    for (const [i, cut] of s.cuts.entries()) {
      if (i < from) continue;
      const r = await compared(x, s, cut.rows);
      table.push(`${r.ok ? 'ok  ' : 'FAIL'} ${s.step}, stopped after write ${i + 1} of ${s.cuts.length} (${cut.write}): ${r.line}${r.ok ? '' : `; the run nothing interrupted has ${types(s.history)}`}`);
    }
    return table;
  };

  const once = <T>(f: () => Promise<T>): (() => Promise<T>) => {
    let made: Promise<T> | undefined;
    return () => (made ??= f());
  };
  const offered = once(async () => {
    const other = await signedOffer();
    const x = await signedOffer();
    const offer = await save(x, 'offer', x.signed, ['Offered', 'AcceptedByAdjudicator']);
    const row = `b:${x.id}`;
    const torn: Rows = new Map(offer.before).set(row, offer.after.get(row));
    return { x, other, offer, row, torn, number: eventsIn(offer.before).length };
  });
  const funded = once(async () => {
    const { x, row } = await offered();
    await resume();
    await untilBoth(x.buyer, x.id, ['AcceptedByAdjudicator'], 30_000);
    const funding = await save(x, 'funding', await signedFunding(x), ['Held']);
    const sent = funding.cuts.findIndex((c) => c.write === 'put lane:');
    const torn: Rows = new Map(funding.cuts[sent]?.rows).set(row, funding.after.get(row));
    return { x, funding, sent, torn };
  });

  it.each([
    ['the deal row', 'b:'],
    ['the first event page', 'e:'],
  ])('serves a signed offer after a restart when the write of %s was rejected, and the deal goes on', async (_name, prefix) => {
    const x = await signedOffer();
    const key = crypto.randomUUID();
    await demo.pause();
    storage.rejects = (keys) => keys.some((k) => k.startsWith(prefix));
    await expect(direct(world, 'POST', x.signed.path, x.signed.body, key)).rejects.toThrow('storage put failed (test)');
    expect(world.broken).toBe(true);
    const left = `${storage.snapshot().has(`b:${x.id}`) ? 'the' : 'no'} deal row and ${eventsIn(storage.snapshot()).filter((e) => e.commitmentId === x.id).length} of its events`;

    await reopen();
    const retry = await direct(world, 'POST', x.signed.path, x.signed.body, key);
    expect(retry.status, JSON.stringify(retry.body)).toBe(200);
    const read = await direct(world, 'GET', `/v1/commitments/${x.id}`);
    expect(read.status, `the interrupted save left ${left} in storage; after the restart the same key answered ${retry.status} and the read ${JSON.stringify(read.body)}`).toBe(200);
    expect((await historyOf(world, x.id))[0]?.[0]).toBe('commitment.offered');

    await untilBoth(x.buyer, x.id, ['AcceptedByAdjudicator'], 30_000);
    const funding = await signedFunding(x);
    const held = await direct(world, 'POST', funding.path, funding.body, crypto.randomUUID());
    expect(held.status, JSON.stringify(held.body)).toBe(200);
    expect(held.body.escrowState).toBe('Held');
  }, 180_000);

  it('saves an offer in one commit, and a restart after it serves the deal, its history and the same answer as the run nothing interrupted', async () => {
    const { x, offer } = await offered();
    expect(writes(offer)).toEqual(['commit b: e:']);
    const table = await walked(x, offer);
    expect(table.filter((l) => l.startsWith('FAIL')), `\n${table.join('\n')}\n`).toEqual([]);
  }, 120_000);

  it('puts back the event of an offer whose row an interrupted save already stored without it, and says so', async () => {
    const { x, offer, row, torn, number } = await offered();
    const r = await compared(x, offer, torn);
    expect(r.ok, r.line).toBe(true);
    expect(r.said.filter((m) => /stored log/.test(m))).toEqual([expect.stringMatching(new RegExp(`^World put 1 event back into the stored log, from number ${number}: an interrupted save had stored the deal row ${row} and not these events\\.`))]);
  }, 120_000);

  it('records event numbers as replaced only from the end of the log it repaired', async () => {
    const { torn, number } = await offered();
    const replaced = async (issued: number) => {
      const r = await restart(new Map(torn).set('eh', { next: issued, at: Date.parse('2026-12-23T00:00:00Z') }));
      return { ranges: [...(await r.storage.list<{ from: number; to: number }>({ prefix: 'ehr:' })).values()].map((x) => [x.from, x.to]), next: (await r.storage.get<{ next: number }>('eh'))!.next, events: eventsIn(r.storage.snapshot()).length };
    };
    expect(await replaced(number + 1)).toEqual({ ranges: [], next: number + 1, events: number + 1 });
    expect(await replaced(number + 3)).toEqual({ ranges: [[number + 1, number + 3]], next: number + 1, events: number + 1 });
  }, 120_000);

  it('leaves alone and reports a row whose event number the log has given to another deal, sets nothing aside and serves the other deals', async () => {
    const { x, other, offer, row, number } = await offered();
    const earlier = await restart(offer.before);
    await earlier.settle();
    expect((await direct(earlier.w, 'POST', other.signed.path, other.signed.body, crypto.randomUUID())).status).toBe(200);
    const moved: Rows = earlier.storage.snapshot().set(row, offer.after.get(row));
    expect(eventsIn(moved)[number]).toMatchObject({ seq: number, type: 'commitment.offered', commitmentId: other.id });

    const r = await restart(moved);
    const kept = (rows: Rows) => JSON.stringify([rows.get(row), eventsIn(rows)]);
    expect(kept(r.storage.snapshot())).toBe(kept(moved));
    expect(r.said.filter((m) => /stored log/.test(m))).toEqual([
      expect.stringMatching(new RegExp(`^World found a stored deal row ahead of the stored log, as after an interrupted save: ${row} \\(the log lacks its commitment\\.offered event; event ${number} \\(commitment\\.offered\\) of a stored answer, a number the log gave to another event\\)\\. It changed nothing in storage and set no deal aside`)),
    ]);
    await r.settle();
    expect(r.w.broken).toBe(false);
    expect((await direct(r.w, 'GET', `/v1/commitments/${other.id}`)).status).toBe(200);
    expect((await historyOf(r.w, other.id))[0]?.[0]).toBe('commitment.offered');
    expect((await direct(r.w, 'GET', `/v1/commitments/${x.id}`)).status).toBe(404);
    expect((await direct(r.w, 'GET', '/.well-known/holdback.json')).body.demo.judges.setAside).toBeUndefined();
  }, 120_000);

  it('saves a funding in one commit after its relay row, and a restart at each write from the relay row on serves the deal, its history and the same answer', async () => {
    const { x, funding, sent } = await funded();
    expect(writes(funding)).toEqual(['put lc:', 'put lane:', 'commit b: e:', 'delete lane:']);
    const table = await walked(x, funding, sent);
    expect(table.filter((l) => l.startsWith('FAIL')), `\n${table.join('\n')}\n`).toEqual([]);
  }, 180_000);

  it('puts back the three events of a mined funding whose row an interrupted save already stored without them', async () => {
    const { x, funding, torn } = await funded();
    const r = await compared(x, funding, torn);
    expect(r.ok, `${r.line}; the run nothing interrupted has ${types(funding.history)}`).toBe(true);
    expect(r.said.filter((m) => /stored log/.test(m))).toEqual([expect.stringMatching(/^World put 3 events back into the stored log, from number \d+: an interrupted save had stored the deal row b:0x[0-9a-f]{64} and not these events\./)]);
  }, 120_000);
});
