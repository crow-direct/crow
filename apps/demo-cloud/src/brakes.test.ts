import nacl from 'tweetnacl';
import { generatePrivateKey } from 'viem/accounts';
import { afterEach, describe, expect, it } from 'vitest';
import { wordsIn } from '../../../examples/answers.ts';
import { Agent } from '../../../examples/agent.ts';
import { serveTwoOrigins } from '../../../examples/two-origins.ts';
import { markerFake } from '@holdback/adjudicator';
import { MemoryStorage, PublicWorld, type PublicWorldOptions } from './index.js';
import { DailyCaps, JudgedDealsPerPair } from './limits.js';
import { judgedDealLimits } from './world.js';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const closers: Array<() => Promise<void>> = [];
afterEach(async () => void (await Promise.all(closers.splice(0).map((c) => c()))));

async function serve(options: Partial<PublicWorldOptions> = {}, storage = new MemoryStorage()) {
  const world = await PublicWorld.open({ storage, env: {}, minWindowSec: 2, ...options });
  const a = await serveTwoOrigins(world, { tickMs: 100, client: '198.51.100.7' });
  const b = await serveTwoOrigins(world, { client: '203.0.113.9' });
  closers.push(a.close, b.close);
  return { world, urls: a.urls, other: b.urls, storage };
}
const freshAgent = (urls: string[]) => new Agent(urls, generatePrivateKey(), nacl.randomBytes(32));
const TIMING = { judgeWithinSec: 2, fallbackWithinSec: 2, appealWindowSec: 0, appealDecideSec: 2 };
const post = (url: string, body: unknown, key: string) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key }, body: JSON.stringify(body) });

const granted = new Set<string>();
async function offered(urls: string[], judged: boolean, o: { buyer?: Agent; seller?: Agent; direct?: PublicWorld; accepted?: boolean } = {}) {
  const index = ((await (await fetch(`${urls[0]}/`)).json()) as J).demo;
  const buyer = o.buyer ?? freshAgent(urls);
  const seller = o.seller ?? freshAgent(urls);
  for (const a of [buyer, seller]) {
    if (granted.has(a.address)) continue;
    await a.call('POST', '/v1/faucet', { address: a.address });
    granted.add(a.address);
  }
  const [primary, fallback, appeal] = index.adjudicators.map((x: J) => x.address);
  const common = {
    clubId: index.clubId,
    seller: seller.address,
    buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
    adjudicators: { primary, fallback, appeal },
    price: { token: 'tUSD', amount: '25000000' },
    timing: TIMING,
  };
  const given = judged
    ? {
        ...common,
        template: 'default',
        deliverable: { kind: 'other', description: 'A diff', format: 'text/plain' },
        checks: [{ id: 'hidden', type: 'hidden_characters_max', required: true, max: { tag: 0, bidi: 0, total: 0 } }],
        rubric: { passThreshold: 300, criteria: [{ id: 'fixes', description: 'Fixes it.', weight: 100, anchors: { '0': 'No', '2': 'Partly', '4': 'Yes' } }] },
      }
    : {
        ...common,
        template: 'checks-only',
        deliverable: { kind: 'dataset', description: 'customers.csv', format: 'text/csv' },
        checks: [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] }],
      };
  let offer: { id: string; terms: J; state: J };
  if (o.direct) {
    const world = o.direct;
    const call = seller.call.bind(seller);
    seller.call = (async (method: string, path: string, body?: J) => {
      if (method !== 'POST' || path !== '/v1/commitments') return call(method, path, body);
      const r = await world.chain.submit({ kind: 'offer', commitment: body });
      if (!r.ok) throw new Error(`direct offer refused: ${JSON.stringify(r)}`);
      return { notices: [] };
    }) as typeof seller.call;
    try {
      offer = await seller.offerDirect(given);
    } finally {
      seller.call = call;
    }
  } else offer = await seller.offer(given);
  if (o.accepted !== false) await buyer.waitFor(offer.id, ['AcceptedByAdjudicator']);
  return { buyer, seller, offer };
}
const fund = (d: Awaited<ReturnType<typeof offered>>) => d.buyer.agreeAndFund(d.offer.terms, 40_000_000n);
const standIn = () => ({ judgeProvider: markerFake() as never });

async function stateAfterPasses(d: Awaited<ReturnType<typeof offered>>): Promise<string> {
  await new Promise((r) => setTimeout(r, 1500));
  return (await d.buyer.call('GET', `/v1/commitments/${d.offer.id}`)).escrowState;
}
const relayerFunded = async (storage: MemoryStorage) => [...(await storage.list<{ funded: number }>({ prefix: 'lc:' })).entries()].filter(([k]) => k.endsWith(':all')).reduce((n, [, v]) => n + v.funded, 0);

describe('judged deals per seller and buyer pair per day, at Crow\'s acceptance (T-581 item 1; Rafa, 2026-11-24)', () => {
  it('accepts three judged deals per pair a day and declines the fourth, which costs the relayer nothing', async () => {
    const { urls, storage } = await serve({ ...standIn(), liveCallsPerDay: 100 });
    const [buyer, seller] = [freshAgent(urls), freshAgent(urls)];
    for (let i = 0; i < 3; i++) await offered(urls, true, { buyer, seller });
    const fourth = await offered(urls, true, { buyer, seller, accepted: false });
    expect(fourth.offer.state.notices.join(' ')).toMatch(/judged_deals_per_pair:/);
    expect(await stateAfterPasses(fourth)).toBe('Offered');
    const before = await relayerFunded(storage);
    await expect(fund(fourth)).rejects.toThrow();
    expect(await relayerFunded(storage)).toBe(before);
    await offered(urls, false, { buyer, seller });
  }, 90_000);

  it('a stranger offering judged deals to a buyer spends only its own count, not an honest seller\'s', async () => {
    const { urls } = await serve({ ...standIn(), liveCallsPerDay: 100 });
    const [victim, griefer, honest] = [freshAgent(urls), freshAgent(urls), freshAgent(urls)];
    for (let i = 0; i < 3; i++) await offered(urls, true, { buyer: victim, seller: griefer });
    expect(await stateAfterPasses(await offered(urls, true, { buyer: victim, seller: griefer, accepted: false }))).toBe('Offered');
    await offered(urls, true, { buyer: victim, seller: honest });
  }, 90_000);

  it('counts and declines an offer submitted straight to the settlement layer, past every operator', async () => {
    const { world, urls } = await serve({ ...standIn(), liveCallsPerDay: 100 });
    const [buyer, seller] = [freshAgent(urls), freshAgent(urls)];
    await offered(urls, true, { buyer, seller });
    await offered(urls, true, { buyer, seller, direct: world });
    await offered(urls, true, { buyer, seller, direct: world });
    const fourth = await offered(urls, true, { buyer, seller, direct: world, accepted: false });
    expect(await stateAfterPasses(fourth)).toBe('Offered');
  }, 90_000);

  it('is a configured value: 0 declines every judged deal, a malformed value refuses to start, a scripted panel counts nothing', async () => {
    const none = await serve({ ...standIn(), liveCallsPerDay: 100, env: { JUDGED_DEALS_PER_PAIR_PER_DAY: '0' } });
    expect(await stateAfterPasses(await offered(none.urls, true, { accepted: false }))).toBe('Offered');
    await offered(none.urls, false);
    await expect(PublicWorld.open({ storage: new MemoryStorage(), env: { JUDGED_DEALS_PER_PAIR_PER_DAY: '1.5' } })).rejects.toThrow(/JUDGED_DEALS_PER_PAIR_PER_DAY/);
    await expect(PublicWorld.open({ storage: new MemoryStorage(), env: { FUNDED_DEALS_PER_DAY: 'many' } })).rejects.toThrow(/FUNDED_DEALS_PER_DAY/);
    const scripted = await serve({ judgedDealsPerPairPerDay: 1 });
    const [buyer, seller] = [freshAgent(scripted.urls), freshAgent(scripted.urls)];
    await offered(scripted.urls, true, { buyer, seller });
    await offered(scripted.urls, true, { buyer, seller });
  }, 90_000);
});

describe('the turn limit for an outside primary (T-581; Opus red team of 2026-11-25, M2)', () => {
  const CROW = '0x00000000000000000000000000000000000000c1';
  const OUTSIDE = '0x00000000000000000000000000000000000000e1';
  const judged = (id: string, primary: string) => ({ id, buyer: '0xB', seller: '0xS', adjudication: { adjudicator: primary }, acceptance: { rubric: { criteria: [{}] } } });
  const limits = (live = true) => judgedDealLimits({ perPair: new JudgedDealsPerPair(new MemoryStorage(), () => Date.parse('2026-11-25T12:00:00Z'), 's', 2), live: () => live, ours: () => new Set([CROW]), now: () => Date.parse('2026-11-25T12:00:00Z') });

  it('counts a fallback or appeal turn of an outside primary once per deal, and refuses the panel past the limit', async () => {
    const { turnLimit } = limits();
    expect(await turnLimit({ role: 'fallback', commitment: judged('d1', OUTSIDE) })).toBeNull();
    expect(await turnLimit({ role: 'appeal', commitment: judged('d1', OUTSIDE) })).toBeNull();
    expect(await turnLimit({ role: 'fallback', commitment: judged('d2', OUTSIDE) })).toBeNull();
    const refused = await turnLimit({ role: 'fallback', commitment: judged('d3', OUTSIDE) });
    expect(refused?.detail).toMatch(/judged_deals_per_pair: .* this panel is not convened .* ends by its terms/);
  });

  it('shares one count with acceptance, takes nothing for a deal Crow accepted, and counts nothing while scripted', async () => {
    const { acceptLimit, turnLimit } = limits();
    expect(await acceptLimit.take(judged('a1', CROW))).toBeNull();
    expect(await turnLimit({ role: 'fallback', commitment: judged('a1', CROW) })).toBeNull();
    expect(await turnLimit({ role: 'fallback', commitment: judged('o1', OUTSIDE) })).toBeNull();
    expect(await acceptLimit.take(judged('a2', CROW))).not.toBeNull();
    const scripted = limits(false);
    for (const id of ['s1', 's2', 's3']) expect(await scripted.turnLimit({ role: 'appeal', commitment: judged(id, OUTSIDE) })).toBeNull();
  });
});

describe('JudgedDealsPerPair, the count behind it (T-581)', () => {
  const day = Date.parse('2026-11-24T12:00:00Z');
  const pair = (buyer: string, seller = '0xS') => ({ buyer, seller });
  it('lets exactly the limit through from concurrent acceptances, and counts one deal once', async () => {
    const j = new JudgedDealsPerPair(new MemoryStorage(), () => day, 's', 3);
    const takes = await Promise.all(Array.from({ length: 20 }, (_, i) => j.take(pair(i % 2 ? '0xAbC' : '0xabc', i % 3 ? '0xS' : '0xs'), `d${i}`)));
    expect(takes.filter(Boolean)).toHaveLength(3);
    const k = new JudgedDealsPerPair(new MemoryStorage(), () => day, 's', 3);
    expect((await Promise.all(Array.from({ length: 10 }, () => k.take(pair('0xb'), 'same')))).every(Boolean)).toBe(true);
    expect(await Promise.all(['x', 'y', 'z'].map((d) => k.take(pair('0xb'), d)))).toEqual([true, true, false]);
    expect(await k.take(pair('0xb', '0xT'), 'w')).toBe(true);
  });

  it('checks without counting, gives a count back, and opens again at 00:00 UTC with the old rows deleted', async () => {
    let now = day;
    const storage = new MemoryStorage();
    const j = new JudgedDealsPerPair(storage, () => now, 's', 1);
    expect(await j.check(pair('0xb'), 'a')).toBe(true);
    expect(await j.take(pair('0xb'), 'a')).toBe(true);
    expect(await j.check(pair('0xb'), 'b')).toBe(false);
    expect(await j.check(pair('0xb'), 'a')).toBe(true);
    await j.giveBack(pair('0xb'), 'a');
    expect(await j.take(pair('0xb'), 'b')).toBe(true);
    expect(await j.take(pair('0xb'), 'c')).toBe(false);
    now = Date.parse('2026-11-25T00:00:01Z');
    expect(await j.take(pair('0xb'), 'c')).toBe(true);
    const rows = [...(await storage.list({ prefix: 'ja:' })).keys()];
    expect(rows.every((k) => k.startsWith('ja:2026-11-25:'))).toBe(true);
    expect(rows.join()).not.toContain('0xb');
  });
});

describe('funded deals per day across every client (T-581 item 2)', () => {
  it('stops the second client at the global cap, and never counts a funding of a deal already funded', async () => {
    const { urls, other } = await serve({ fundedDealsPerDay: 1 });
    const first = await offered(urls, false);
    const second = await offered(other, false);
    await fund(first);
    await expect(fund(second)).rejects.toSatisfy((e) => /rate_limited/.test((e as Error).message) && /across all clients/.test(wordsIn(e) ?? ''));
    await expect(fund(first)).rejects.toThrow(/invalid_state/);
  }, 90_000);
});

describe('DailyCaps, the new count for every client (T-581)', () => {
  const limits = { fundedDeals: 1, ciphertextBytes: 10, fundedDealsAll: 2 };
  const day = () => Date.parse('2026-11-24T12:00:00Z');

  it('tells a refusal apart: the client, or every client together', async () => {
    const caps = new DailyCaps(new MemoryStorage(), day, 's', limits);
    expect(await caps.takeFunding(0, 'a', 'f1')).toEqual({ ok: true, counted: true });
    expect(await caps.takeFunding(0, 'a', 'f2')).toMatchObject({ ok: false, reason: 'client' });
    expect((await caps.takeFunding(0, 'b', 'f3')).ok).toBe(true);
    expect(await caps.takeFunding(1, 'c', 'f4')).toMatchObject({ ok: false, reason: 'global' });
  });

  it('gives both counts back when the relay refuses, and keeps the replay rule', async () => {
    const caps = new DailyCaps(new MemoryStorage(), day, 's', limits);
    await caps.takeFunding(0, 'a', 'f1');
    expect(await caps.takeFunding(0, 'a', 'f1')).toEqual({ ok: true, counted: false });
    await caps.settleFunding(0, 'a', 'f1', false);
    expect(await caps.takeFunding(0, 'a', 'f2')).toEqual({ ok: true, counted: true });
    expect(await caps.takeFunding(0, 'c', 'f3')).toEqual({ ok: true, counted: true });
    expect(await caps.takeFunding(0, 'd', 'f4')).toMatchObject({ ok: false, reason: 'global' });
  });

  it('opens again at 00:00 UTC', async () => {
    let now = day();
    const caps = new DailyCaps(new MemoryStorage(), () => now, 's', limits);
    await caps.takeFunding(0, 'a', 'f1');
    await caps.takeFunding(0, 'b', 'f2');
    expect((await caps.takeFunding(0, 'c', 'f3')).ok).toBe(false);
    now = Date.parse('2026-11-25T00:00:01Z');
    expect((await caps.takeFunding(0, 'c', 'f3')).ok).toBe(true);
  });
});

describe('faucet grants per client, kept in storage (T-581 item 3)', () => {
  it('remembers the count across a restart, and stores no address', async () => {
    const storage = new MemoryStorage();
    const first = await serve({ faucetPerClient: 2 }, storage);
    for (const k of [1, 2]) expect((await post(`${first.urls[0]}/v1/faucet`, { address: freshAgent(first.urls).address }, `k-${k}`)).status).toBe(200);
    expect((await post(`${first.urls[0]}/v1/faucet`, { address: freshAgent(first.urls).address }, 'k-3')).status).toBe(429);
    const second = await serve({ faucetPerClient: 2 }, storage);
    const again = await post(`${second.urls[0]}/v1/faucet`, { address: freshAgent(second.urls).address }, 'k-4');
    expect(again.status).toBe(429);
    expect(await again.json()).toMatchObject({ type: expect.stringContaining('rate_limited') });
    expect((await post(`${second.other[0]}/v1/faucet`, { address: freshAgent(second.other).address }, 'k-5')).status).toBe(200);
    const rows = [...(await storage.list({ prefix: 'fc:' })).keys()];
    expect(rows).toHaveLength(2);
    expect(rows.join()).not.toMatch(/198\.51\.100\.7|203\.0\.113\.9/);
  }, 60_000);

  it('opens a client again once its window has passed, and deletes the closed rows', async () => {
    let t = Date.parse('2026-11-24T12:00:00Z');
    const storage = new MemoryStorage();
    const { urls, other } = await serve({ faucetPerClient: 1, faucetWindowSec: 3600, now: () => t }, storage);
    expect((await post(`${urls[0]}/v1/faucet`, { address: freshAgent(urls).address }, 'w-1')).status).toBe(200);
    expect((await post(`${urls[0]}/v1/faucet`, { address: freshAgent(urls).address }, 'w-2')).status).toBe(429);
    t += 3_601_000;
    expect((await post(`${other[0]}/v1/faucet`, { address: freshAgent(other).address }, 'w-3')).status).toBe(200);
    expect((await storage.list({ prefix: 'fc:' })).size).toBe(1);
    expect((await post(`${urls[0]}/v1/faucet`, { address: freshAgent(urls).address }, 'w-4')).status).toBe(200);
  }, 60_000);
});

describe('the red team and review of T-581', () => {
  it('admits exactly the cap from concurrent takes of one client', async () => {
    const caps = new DailyCaps(new MemoryStorage(), () => Date.parse('2026-11-24T12:00:00Z'), 's', { fundedDeals: 3, ciphertextBytes: 10, fundedDealsAll: 100 });
    const plain = await Promise.all(Array.from({ length: 20 }, (_, i) => caps.takeFunding(0, 'b', `p${i}`)));
    expect(plain.filter((t) => t.ok)).toHaveLength(3);
    const admitted = plain.flatMap((t, i) => (t.ok ? [`p${i}`] : []));
    await Promise.all(admitted.map((f) => caps.settleFunding(0, 'b', f, false)));
    expect((await Promise.all(Array.from({ length: 5 }, (_, i) => caps.takeFunding(0, 'b', `q${i}`)))).filter((t) => t.ok)).toHaveLength(3);
  });

  it('counts a take that straddles 00:00 UTC on one day only', async () => {
    let calls = 0;
    const times = [Date.parse('2026-11-24T23:59:59.999Z'), Date.parse('2026-11-25T00:00:00.001Z')];
    const caps = new DailyCaps(new MemoryStorage(), () => times[Math.min(calls++, 1)]!, 's', { fundedDeals: 1, ciphertextBytes: 10, fundedDealsAll: 1 });
    expect((await caps.takeFunding(0, 'a', 'f1')).ok).toBe(true);
    expect(await caps.takeFunding(0, 'b', 'f2')).toMatchObject({ ok: false, reason: 'global' });
  });

  it('leaves no address stuck when the faucet cannot store its count', async () => {
    const storage = new MemoryStorage();
    const { urls } = await serve({}, storage);
    const address = freshAgent(urls).address;
    const put = storage.put.bind(storage);
    let fail = true;
    storage.put = async (entries) => {
      if (fail && Object.keys(entries).some((k) => k.startsWith('fc:'))) throw new Error('storage down');
      return put(entries);
    };
    expect((await post(`${urls[0]}/v1/faucet`, { address }, 'f-1')).status).toBe(500);
    fail = false;
    expect((await post(`${urls[0]}/v1/faucet`, { address }, 'f-2')).status).toBe(200);
  }, 60_000);

  it('keeps no failed storage read: one error refuses one funding, not the rest of the day', async () => {
    const storage = new MemoryStorage();
    const get = storage.get.bind(storage);
    let fail = 1;
    storage.get = (async (key: string) => {
      if (key.endsWith(':all') && fail-- > 0) throw new Error('storage blip');
      return get(key);
    }) as typeof storage.get;
    const caps = new DailyCaps(storage, () => Date.parse('2026-11-25T12:00:00Z'), 's', { fundedDeals: 10, ciphertextBytes: 10, fundedDealsAll: 10 });
    await expect(caps.takeFunding(0, 'a', 'f1')).rejects.toThrow(/storage blip/);
    for (const [c, f] of [['b', 'f2'], ['c', 'f3'], ['d', 'f4']]) expect((await caps.takeFunding(0, c!, f!)).ok).toBe(true);
  });

  it('refuses to start on a malformed LIVE_JUDGE_CALLS_PER_DAY', async () => {
    await expect(PublicWorld.open({ storage: new MemoryStorage(), env: { LIVE_JUDGE_CALLS_PER_DAY: '0 ' } })).rejects.toThrow(/LIVE_JUDGE_CALLS_PER_DAY/);
    const off = await PublicWorld.open({ storage: new MemoryStorage(), env: { LIVE_JUDGE_CALLS_PER_DAY: '0' }, ...standIn() });
    expect(off).toBeDefined();
  });
});
