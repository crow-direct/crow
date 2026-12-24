import nacl from 'tweetnacl';
import type { Hex } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { afterEach, describe, expect, it } from 'vitest';
import { Agent } from '../../../examples/agent.ts';
import { serveTwoOrigins } from '../../../examples/two-origins.ts';
import { TAG_HEADER } from '@holdback/operator';
import { MemoryStorage, PublicWorld } from './index.js';
import { needsPanel } from './world.js';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const GAME = 'gameplay:m-7k2q9x4d1c';
const w3 = `0x${'ab'.repeat(32)}`;
const closing: Array<() => Promise<void>> = [];
afterEach(async () => void (await Promise.all(closing.splice(0).map((c) => c()))));

const ON = { DEAL_TAGS: 'on' };

async function serve(storage: MemoryStorage, vars: Record<string, string> = {}, tickMs?: number, env: Record<string, string> = { ...ON, ...vars }): Promise<{ urls: [string, string]; close(): Promise<void> }> {
  const world = await PublicWorld.open({ storage, env, minWindowSec: 2 });
  const { urls, close } = await serveTwoOrigins(world, { tickMs, keepContentLength: true });
  closing.push(close);
  return { urls, close };
}

const json = async (url: string): Promise<J> => (await fetch(url)).json();

async function signedOffer(urls: string[], extra: J = {}): Promise<{ id: Hex; body: J; terms: J; buyer: Agent }> {
  const d = await json(`${urls[0]}/.well-known/holdback.json`);
  const [seller, buyer] = [new Agent(urls, generatePrivateKey(), nacl.randomBytes(32)), new Agent(urls, generatePrivateKey(), nacl.randomBytes(32))];
  for (const a of [seller, buyer]) await a.call('POST', '/v1/faucet', { address: a.address });
  const [primary, fallback, appeal] = d.demo.adjudicators.map((a: J) => a.address);
  const request = {
    nonce: `0x${Buffer.from(nacl.randomBytes(32)).toString('hex')}`,
    disclosure: 'public',
    template: 'checks-only',
    clubId: d.demo.clubId,
    seller: seller.address,
    buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
    adjudicators: { primary, fallback, appeal },
    price: { token: 'tUSD', amount: '25000000' },
    deliverable: { kind: 'dataset', description: 'customers.csv', format: 'text/csv' },
    checks: [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] }],
    ...extra,
  };
  const prepared = (await seller.call('POST', '/v1/prepare/offer', request)) as J;
  const signed = await seller.sign(prepared, { kind: 'offer', request, registration: await seller.registration(primary), rulebookHash: await seller.rulebookHash(request.clubId) });
  const { id, signatures: _signed, ...terms } = signed.body; // eslint-disable-line @typescript-eslint/no-unused-vars
  return { id, body: signed.body, terms, buyer };
}

const postOffer = (url: string, body: J, key: string, tag?: string) =>
  fetch(`${url}/v1/commitments`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key, ...(tag ? { [TAG_HEADER]: tag } : {}) }, body: JSON.stringify(body) });

describe('deal tags in the demo world', () => {
  it('both nodes show one tag for a deal and find it by that tag, a reopened world keeps it, and an untagged deal has no row', async () => {
    const storage = new MemoryStorage();
    const first = await serve(storage);
    expect((await json(`${first.urls[1]}/.well-known/holdback.json`)).tags).toMatchObject({ header: TAG_HEADER, labels: ['gameplay'] });
    const [game, real] = [await signedOffer(first.urls), await signedOffer(first.urls)];
    const made = await postOffer(first.urls[0], game.body, 'k-game', GAME);
    expect([made.status, ((await made.json()) as J).tag]).toEqual([200, GAME]);
    expect((await postOffer(first.urls[1], real.body, 'k-real')).status).toBe(200);
    for (const url of first.urls) {
      expect((await json(`${url}/v1/commitments/${game.id}`)).tag).toBe(GAME);
      expect('tag' in (await json(`${url}/v1/commitments/${real.id}`))).toBe(false);
    }
    expect([...(await storage.list({ prefix: 'tg:' })).entries()]).toEqual([[`tg:${game.id}`, { tag: GAME, at: expect.any(Number) }]]);
    await first.close();

    const second = await serve(storage);
    for (const url of second.urls) {
      expect((await json(`${url}/v1/commitments/${game.id}`)).tag).toBe(GAME);
      expect((await fetch(`${url}/v1/commitments/${game.id}/terms`)).headers.get(TAG_HEADER)).toBe(GAME);
      expect('tag' in (await json(`${url}/v1/commitments/${real.id}`))).toBe(false);
    }
    for (const url of second.urls) {
      expect((await json(`${url}/v1/commitments`)).items.map((x: J) => x.commitmentId)).toEqual([real.id]);
      expect((await json(`${url}/v1/commitments?tag=${GAME}`)).items.map((x: J) => [x.commitmentId, x.tag])).toEqual([[game.id, GAME]]);
      expect((await json(`${url}/v1/commitments?tag=*`)).items.map((x: J) => x.commitmentId)).toEqual([game.id]);
    }
    const again = await signedOffer(second.urls);
    const taken = await postOffer(second.urls[1], again.body, 'k-again', GAME);
    expect([taken.status, ((await taken.json()) as J).field]).toEqual([400, TAG_HEADER]);
  });

  it('a world whose stored data has no tag rows, as every world before this build, serves its deals unchanged', async () => {
    const storage = new MemoryStorage();
    const first = await serve(storage);
    const deal = await signedOffer(first.urls);
    expect((await postOffer(first.urls[0], deal.body, 'k-1', GAME)).status).toBe(200);
    const tagged = await json(`${first.urls[0]}/v1/commitments/${deal.id}`);
    await first.close();
    await storage.delete([`tg:${deal.id}`]);

    const second = await serve(storage);
    const { tag, ...untagged } = tagged;
    expect(tag).toBe(GAME);
    expect(await json(`${second.urls[0]}/v1/commitments/${deal.id}`)).toEqual(untagged);
    expect((await fetch(`${second.urls[0]}/v1/commitments/${deal.id}/terms`)).headers.get(TAG_HEADER)).toBeNull();
  });
});

describe('a stored tag row the world cannot read', () => {
  it('does not stop the world: it reports the row, serves that deal without a tag, keeps the row and still reads the others', async () => {
    const storage = new MemoryStorage();
    const first = await serve(storage);
    const [kept, damaged, other] = [await signedOffer(first.urls), await signedOffer(first.urls), await signedOffer(first.urls)];
    expect((await postOffer(first.urls[0], kept.body, 'k-kept', GAME)).status).toBe(200);
    expect((await postOffer(first.urls[0], damaged.body, 'k-damaged', 'gameplay:second-deal')).status).toBe(200);
    expect((await postOffer(first.urls[0], other.body, 'k-other', 'gameplay:third-deal')).status).toBe(200);
    await first.close();
    await storage.put({ [`tg:${damaged.id}`]: null, [`tg:${other.id}`]: { tag: 'not a tag', at: 1 } });

    const errors: string[] = [];
    const world = await PublicWorld.open({ storage, env: ON, minWindowSec: 2, onError: (e) => void errors.push(e.message) });
    const { urls, close } = await serveTwoOrigins(world, { tickMs: undefined, keepContentLength: true });
    closing.push(close);
    expect(errors.filter((e) => e.includes('tg:'))).toEqual([expect.stringContaining('could not read 2 of 3 stored deal tag rows')]);
    expect((await json(`${urls[0]}/v1/commitments/${kept.id}`)).tag).toBe(GAME);
    for (const d of [damaged, other]) expect('tag' in (await json(`${urls[0]}/v1/commitments/${d.id}`))).toBe(false);
    expect(await storage.get(`tg:${damaged.id}`)).toBeNull();
    expect(await storage.get(`tg:${other.id}`)).toEqual({ tag: 'not a tag', at: 1 });
  });
});

describe('deal tags are off unless the Worker variable DEAL_TAGS is "on"', () => {
  const problem = async (r: Response) => {
    const b = (await r.json()) as J;
    return [r.status, b.type, b.field];
  };

  it('answers as a node without tags: no tags in discovery, the header and the list filter refused, an untagged post and the list as before, and no tag row read or written', async () => {
    const storage = new MemoryStorage();
    const on = await serve(storage);
    const game = await signedOffer(on.urls);
    expect((await postOffer(on.urls[0], game.body, 'k-game', GAME)).status).toBe(200);
    await on.close();
    await storage.put({ 'tg:0x00': null });
    const rows = [...(await storage.list({ prefix: 'tg:' })).entries()];
    expect(rows.map(([k]) => k)).toEqual(['tg:0x00', `tg:${game.id}`]);

    const errors: string[] = [];
    const world = await PublicWorld.open({ storage, env: {}, minWindowSec: 2, onError: (e) => void errors.push(e.message) });
    const { urls, close } = await serveTwoOrigins(world, { tickMs: undefined, keepContentLength: true });
    closing.push(close);
    for (const url of urls) expect('tags' in (await json(`${url}/.well-known/holdback.json`))).toBe(false);
    expect(errors.filter((e) => e.includes('tg:'))).toEqual([]);

    const [tagged, plain] = [await signedOffer(urls), await signedOffer(urls)];
    expect(await problem(await postOffer(urls[0], tagged.body, 'k-tagged', 'gameplay:second-deal'))).toEqual([400, 'invalid_terms', TAG_HEADER]);
    expect((await fetch(`${urls[0]}/v1/commitments/${tagged.id}`)).status).toBe(404);
    const made = await postOffer(urls[1], plain.body, 'k-plain');
    expect([made.status, made.headers.get(TAG_HEADER), 'tag' in ((await made.json()) as J)]).toEqual([200, null, false]);

    const read = await fetch(`${urls[0]}/v1/commitments/${game.id}`);
    expect([read.status, read.headers.get(TAG_HEADER), 'tag' in ((await read.json()) as J)]).toEqual([200, null, false]);
    const listed = (await json(`${urls[0]}/v1/commitments`)).items as J[];
    expect(listed.map((c) => c.commitmentId).sort()).toEqual([game.id, plain.id].sort());
    expect(listed.some((c) => 'tag' in c)).toBe(false);
    expect(await problem(await fetch(`${urls[0]}/v1/commitments?tag=gameplay`))).toEqual([400, 'invalid_terms', 'tag']);
    expect([...(await storage.list({ prefix: 'tg:' })).entries()]).toEqual(rows);
  });

  it.each(['', 'ON', 'true', '1', 'on ', 'off'])('reads DEAL_TAGS=%j as off', async (value) => {
    const { urls } = await serve(new MemoryStorage(), {}, undefined, { DEAL_TAGS: value });
    expect('tags' in (await json(`${urls[0]}/.well-known/holdback.json`))).toBe(false);
  });
});

describe('the allowance for tagged deals in the demo world', () => {
  const refusal = async (r: Response) => {
    const b = (await r.json()) as J;
    return [r.status, b.type, String(b.detail)];
  };
  const faucet = (url: string, address: string, key: string, tag?: string) =>
    fetch(`${url}/v1/faucet`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key, ...(tag ? { [TAG_HEADER]: tag } : {}) }, body: JSON.stringify({ address }) });

  it('states the allowance in discovery, from the Worker variables or the defaults', async () => {
    const plain = await serve(new MemoryStorage());
    expect((await json(`${plain.urls[0]}/.well-known/holdback.json`)).tags.limits).toEqual({ reads: { limit: 600, windowSec: 60 }, writes: { limit: 60, windowSec: 60 }, dealsPerDay: 120, fundedDealsPerDay: 40, faucetGrantsPerDay: 20, day: 'UTC', checksOnly: true });
    const set = await serve(new MemoryStorage(), { TAGGED_READS_PER_MIN: '30', TAGGED_WRITES_PER_MIN: '6', TAGGED_DEALS_PER_DAY: '5', TAGGED_FUNDED_DEALS_PER_DAY: '4', TAGGED_FAUCET_GRANTS_PER_DAY: '3' });
    expect((await json(`${set.urls[1]}/.well-known/holdback.json`)).tags.limits).toEqual({ reads: { limit: 30, windowSec: 60 }, writes: { limit: 6, windowSec: 60 }, dealsPerDay: 5, fundedDealsPerDay: 4, faucetGrantsPerDay: 3, day: 'UTC', checksOnly: true });
    await expect(PublicWorld.open({ storage: new MemoryStorage(), env: { TAGGED_DEALS_PER_DAY: 'many' }, minWindowSec: 2 })).rejects.toThrow(/must be a whole number/);
  });

  it('caps new tagged deals a day across both nodes, gives a refused post back, and never counts an untagged deal', async () => {
    const { urls } = await serve(new MemoryStorage(), { TAGGED_DEALS_PER_DAY: '2' });
    const deals = await Promise.all([1, 2, 3, 4, 5].map(() => signedOffer(urls)));
    expect((await postOffer(urls[0], deals[0]!.body, 'k-0', GAME)).status).toBe(200);
    expect((await postOffer(urls[1], deals[1]!.body, 'k-1', GAME)).status).toBe(400);
    expect((await postOffer(urls[1], deals[1]!.body, 'k-1b', 'gameplay:second-deal')).status).toBe(200);
    const over = await refusal(await postOffer(urls[0], deals[2]!.body, 'k-2', 'gameplay:third-deal'));
    expect(over.slice(0, 2)).toEqual([429, 'rate_limited']);
    expect(over[2]).toContain('at most 2 new tagged deals a day');
    expect((await fetch(`${urls[0]}/v1/commitments/${deals[2]!.id}`)).status).toBe(404);
    expect((await postOffer(urls[0], deals[2]!.body, 'k-2b')).status).toBe(200);
    expect((await postOffer(urls[1], deals[3]!.body, 'k-3')).status).toBe(200);
    expect((await postOffer(urls[0], deals[0]!.body, 'k-0', GAME)).status).toBe(200);
  });

  it('funds tagged deals from their own daily count: a spent tagged count leaves untagged fundings open, and the reverse', async () => {
    const { urls } = await serve(new MemoryStorage(), { TAGGED_FUNDED_DEALS_PER_DAY: '1', FUNDED_DEALS_PER_DAY: '1' }, 100);
    const [gameA, gameB, realA, realB] = await Promise.all([1, 2, 3, 4].map(() => signedOffer(urls)));
    expect((await postOffer(urls[0], gameA!.body, 'k-a', GAME)).status).toBe(200);
    expect((await postOffer(urls[0], gameB!.body, 'k-b', 'gameplay:second-deal')).status).toBe(200);
    for (const d of [realA!, realB!]) expect((await postOffer(urls[0], d.body, `k-${d.id}`)).status).toBe(200);
    for (const d of [gameA!, gameB!, realA!, realB!]) await d.buyer.waitFor(d.id, ['AcceptedByAdjudicator']);
    const original = globalThis.fetch;
    const refused: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const r = await original(input, init);
      if (r.status === 429) refused.push(((await r.clone().json()) as J).detail);
      return r;
    }) as typeof fetch;
    try {
      expect((await gameA!.buyer.agreeAndFund(gameA!.terms, 40_000_000n)).escrowState).toBe('Held');
      await expect(gameB!.buyer.agreeAndFund(gameB!.terms, 40_000_000n)).rejects.toThrow(/rate_limited/);
      expect((await realA!.buyer.agreeAndFund(realA!.terms, 40_000_000n)).escrowState).toBe('Held');
      await expect(realB!.buyer.agreeAndFund(realB!.terms, 40_000_000n)).rejects.toThrow(/rate_limited/);
    } finally {
      globalThis.fetch = original;
    }
    expect(refused).toHaveLength(2);
    expect(refused[0]).toContain('funds at most 1 tagged deal a day (UTC) across all clients');
    expect(refused[1]).toContain('funds at most 1 deal a day (UTC) across all clients');
    expect((await json(`${urls[0]}/v1/commitments/${gameB!.id}`)).escrowState).toBe('AcceptedByAdjudicator');
  });

  it('grants tagged faucet requests from their own daily count', async () => {
    const { urls } = await serve(new MemoryStorage(), { TAGGED_FAUCET_GRANTS_PER_DAY: '1' });
    const fresh = () => new Agent(urls, generatePrivateKey(), nacl.randomBytes(32)).address;
    const [a, b] = [fresh(), fresh()];
    expect((await faucet(urls[0], a, 'f-1', 'gameplay')).status).toBe(200);
    const over = await refusal(await faucet(urls[1], b, 'f-2', GAME));
    expect(over.slice(0, 2)).toEqual([429, 'rate_limited']);
    expect(over[2]).toContain("the faucet's 1 grants for tagged requests today");
    expect((await faucet(urls[1], b, 'f-3')).status).toBe(200);
    expect((await faucet(urls[0], fresh(), 'f-4', w3)).status).toBe(400);
  });

  it('relays a tagged deal only when no judge panel can sit on it', async () => {
    const { urls } = await serve(new MemoryStorage());
    const judged = await signedOffer(urls, { template: 'default', rubric: { passThreshold: 300, criteria: [{ id: 'ok', description: 'Fine.', weight: 1, anchors: { '0': 'No', '2': 'Partly', '4': 'Yes' } }] } });
    const rubric = await refusal(await postOffer(urls[0], judged.body, 'k-judged', GAME));
    expect(rubric.slice(0, 2)).toEqual([403, 'relay_refused']);
    expect(rubric[2]).toContain('carry a rubric');
    expect((await postOffer(urls[0], judged.body, 'k-judged-plain')).status).toBe(200);

    const optional = await signedOffer(urls, { checks: [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] }, { id: 'rows', type: 'row_count_range', required: false, min: 1, max: 10 }] });
    expect(needsPanel(optional.terms)).toBe(true);
    const refused = await refusal(await postOffer(urls[0], optional.body, 'k-optional', 'gameplay:optional-check'));
    expect(refused.slice(0, 2)).toEqual([403, 'relay_refused']);
    expect(refused[2]).toContain('a check that is not required');
    expect((await fetch(`${urls[0]}/v1/commitments/${optional.id}`)).status).toBe(404);
    expect((await postOffer(urls[0], optional.body, 'k-optional-plain')).status).toBe(200);

    const required = await signedOffer(urls);
    expect(needsPanel(required.terms)).toBe(false);
    expect((await postOffer(urls[0], required.body, 'k-required', 'gameplay:required-checks')).status).toBe(200);
  });
});
