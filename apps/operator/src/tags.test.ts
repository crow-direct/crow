import { requestOf } from '@holdback/sdk';
import { Deal, SIM_ACCEPTANCE, simActor } from '@holdback/settlement/sim';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fetchHandler } from './fetch.js';
import { DealTags, Operator, parseTag, simRegistry, TAG_HEADER, type LogEntry, type OperatorOptions } from './index.js';
import { adjudicatorsOf, asOperation, hex32, world, type World } from './_world.js';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const BASE = 'https://op1.example.test';
const GAME = 'gameplay:m-7k2q9x4d1c';
let w: World;
let tags: DealTags;
let saved: Array<[string, string | undefined]>;
let node: (req: Request) => Promise<Response>;
let plain: (req: Request) => Promise<Response>;

const logs: LogEntry[] = [];
const operator = (id: string, over: Partial<OperatorOptions> = {}) =>
  fetchHandler(new Operator({ settlement: w.chain, registry: simRegistry(w.chain, adjudicatorsOf(w.cast)), signerKey: simActor(id, 'operator').key, operatorId: id, env: {}, baseUrl: BASE, log: (e) => void logs.push(e), ...over }));

beforeEach(async () => {
  w = await world();
  saved = [];
  tags = new DealTags({ labels: ['gameplay'], save: async (id, tag) => void saved.push([id, tag]) });
  node = operator('op-tags', { tags });
  plain = operator('op-plain');
});
afterEach(async () => w.close());

const post = (to: typeof node, path: string, body: unknown, key: string, tag?: string) =>
  to(new Request(`${BASE}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key, ...(tag === undefined ? {} : { [TAG_HEADER]: tag }) }, body: JSON.stringify(body) }));
const get = (to: typeof node, path: string, tag?: string) => to(new Request(`${BASE}${path}`, tag === undefined ? {} : { headers: { [TAG_HEADER]: tag } }));
const offerOf = async (deal: Deal) => requestOf(asOperation(await deal.offer()));
const another = (name: string) => new Deal(w.chain, w.cast, { club: w.club, tag: name });
const problem = async (r: Response) => {
  const b = (await r.json()) as J;
  return [r.status, b.type, b.field];
};

describe('a tag set when a deal is first posted', () => {
  it('is in the answer, the state read, its list row and the Holdback-Tag header of every read under the deal', async () => {
    const { path, body } = await offerOf(w.deal);
    const made = await post(node, path, body, 'k-1', GAME);
    expect(made.status).toBe(200);
    expect(made.headers.get(TAG_HEADER)).toBe(GAME);
    expect(((await made.json()) as J).tag).toBe(GAME);
    expect(saved).toEqual([[w.deal.id, GAME]]);

    const state = await get(node, `/v1/commitments/${w.deal.id}`);
    expect(((await state.json()) as J).tag).toBe(GAME);
    for (const read of ['', '/terms', '/events', '/receipts']) expect((await get(node, `/v1/commitments/${w.deal.id}${read}`)).headers.get(TAG_HEADER)).toBe(GAME);
    const rows = ((await (await get(node, '/v1/commitments?tag=*')).json()) as J).items;
    expect(rows.map((r: J) => [r.commitmentId, r.tag])).toEqual([[w.deal.id, GAME]]);
  });

  it('changes nothing the parties sign: the stored terms and the commitment ID are those of the untagged post', async () => {
    const { path, body } = await offerOf(w.deal);
    expect((await post(node, path, body, 'k-1', GAME)).status).toBe(200);
    const terms = (await (await get(node, `/v1/commitments/${w.deal.id}/terms`)).json()) as J;
    expect(terms).toEqual(body);
    expect(JSON.stringify(terms)).not.toContain('gameplay');
    const offered = ((await (await get(node, `/v1/commitments/${w.deal.id}/events`)).json()) as J).items.at(-1);
    expect(JSON.stringify(offered)).not.toContain('gameplay');
  });

  it('leaves an untagged deal exactly as a node without tags serves it', async () => {
    const { path, body } = await offerOf(w.deal);
    const made = await post(node, path, body, 'k-1');
    const madeBody = (await made.json()) as J;
    expect(made.headers.get(TAG_HEADER)).toBeNull();
    expect('tag' in madeBody).toBe(false);
    expect(saved).toEqual([]);
    for (const read of [`/v1/commitments/${w.deal.id}`, `/v1/commitments/${w.deal.id}/terms`, `/v1/commitments/${w.deal.id}/events`, '/v1/commitments']) {
      const [here, there] = [await get(node, read), await get(plain, read)];
      expect(await here.text()).toBe(await there.text());
      expect(here.headers.get(TAG_HEADER)).toBeNull();
    }
  });

  it('cannot be added, changed or removed by a later post or a later step', async () => {
    const offer = await offerOf(w.deal);
    expect((await post(node, offer.path, offer.body, 'k-1', GAME)).status).toBe(200);
    expect(await problem(await post(node, offer.path, offer.body, 'k-2', 'gameplay:another-ref'))).toEqual([400, 'invalid_terms', TAG_HEADER]);
    expect(await problem(await post(node, offer.path, offer.body, 'k-3', 'gameplay'))).toEqual([400, 'invalid_terms', TAG_HEADER]);
    const accept = requestOf(asOperation(await w.deal.accept()));
    expect((await post(node, accept.path, accept.body, 'k-4a')).status).toBe(200);
    const fund = requestOf(asOperation(await w.deal.agreeAndFund()));
    const funded = await post(node, fund.path, fund.body, 'k-4b');
    expect([funded.status, ((await funded.json()) as J).tag, funded.headers.get(TAG_HEADER)]).toEqual([200, GAME, GAME]);
    expect(((await (await get(node, `/v1/commitments/${w.deal.id}`)).json()) as J).escrowState).toBe('Held');
    expect(tags.of(w.deal.id)).toBe(GAME);
    expect(saved).toEqual([[w.deal.id, GAME]]);

    const second = another('untagged');
    const plainOffer = await offerOf(second);
    expect((await post(node, plainOffer.path, plainOffer.body, 'k-5')).status).toBe(200);
    expect(await problem(await post(node, plainOffer.path, plainOffer.body, 'k-6', 'gameplay:late-tag-1'))).toEqual([400, 'invalid_terms', TAG_HEADER]);
    expect(tags.of(second.id)).toBeUndefined();
    expect(tags.dealOf('gameplay:late-tag-1')).toBeUndefined();
  });

  it('when someone else posts a signed offer first with a tag, the seller sees the tag on its own post and on every read, and settlement is unchanged', async () => {
    const { path, body } = await offerOf(w.deal);
    expect((await post(node, path, body, 'k-other', GAME)).status).toBe(200);
    const own = await post(node, path, body, 'k-seller');
    expect([own.status, own.headers.get(TAG_HEADER)]).toEqual([409, GAME]);
    const told = (await own.json()) as J;
    expect([told.type, told.state]).toEqual(['invalid_state', 'Offered']);
    expect(((await (await get(node, `/v1/commitments/${w.deal.id}`)).json()) as J).tag).toBe(GAME);
    const accept = requestOf(asOperation(await w.deal.accept()));
    expect((await post(node, accept.path, accept.body, 'k-accept')).status).toBe(200);
    const fund = requestOf(asOperation(await w.deal.agreeAndFund()));
    expect(((await (await post(node, fund.path, fund.body, 'k-fund')).json()) as J).escrowState).toBe('Held');
  });

  it('names one deal per reference, and a post that makes no deal leaves no tag behind', async () => {
    const first = await offerOf(w.deal);
    expect((await post(node, first.path, first.body, 'k-1', GAME)).status).toBe(200);
    const second = another('second');
    const next = await offerOf(second);
    const taken = await post(node, next.path, next.body, 'k-2', GAME);
    expect(await problem(taken)).toEqual([400, 'invalid_terms', TAG_HEADER]);
    expect(await w.chain.state(second.id)).toBeNull();

    const bad = { ...(next.body as J), signatures: { seller: (first.body as J).signatures.seller } };
    const refused = await post(node, next.path, bad, 'k-3', 'gameplay:refused-post');
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(tags.of(second.id)).toBeUndefined();
    expect(tags.dealOf('gameplay:refused-post')).toBeUndefined();
    const made = await post(node, next.path, next.body, 'k-4', 'gameplay:refused-post');
    expect([made.status, ((await made.json()) as J).tag]).toEqual([200, 'gameplay:refused-post']);
  });

  it('a retry never changes a tag, and a second node sharing the record answers as the first does', async () => {
    const second = operator('op-second', { tags });
    const { path, body } = await offerOf(w.deal);
    const made = await post(node, path, body, 'k-1', GAME);
    const first = await made.text();
    expect(made.status).toBe(200);
    expect(await (await post(node, path, body, 'k-1', GAME)).text()).toBe(first);
    for (const to of [node, second]) {
      const same = await post(to, path, body, 'k-1', GAME);
      expect([same.status, ((await same.json()) as J).tag, same.headers.get(TAG_HEADER)]).toEqual([200, GAME, GAME]);
      const untagged = await post(to, path, body, 'k-1');
      expect([untagged.status, ((await untagged.json()) as J).tag, untagged.headers.get(TAG_HEADER)]).toEqual([200, GAME, GAME]);
      expect(await problem(await post(to, path, body, 'k-1', 'gameplay:other-ref'))).toEqual([400, 'invalid_terms', TAG_HEADER]);
      expect(await problem(await post(to, path, body, 'k-1', 'gameplay'))).toEqual([400, 'invalid_terms', TAG_HEADER]);
    }
    expect(tags.of(w.deal.id)).toBe(GAME);
    expect(tags.dealOf('gameplay:other-ref')).toBeUndefined();
  });

  it('two different offers posted at once with one reference: one is made with it, the other is refused and makes no deal', async () => {
    const [a, b] = [w.deal, another('same-ref')];
    const [offerA, offerB] = [await offerOf(a), await offerOf(b)];
    const answers = await Promise.all([post(node, offerA.path, offerA.body, 'k-a', GAME), post(node, offerB.path, offerB.body, 'k-b', GAME)]);
    expect(answers.map((r) => r.status).sort()).toEqual([200, 400]);
    const refused = (await answers.find((r) => r.status === 400)!.json()) as J;
    expect([refused.type, refused.field]).toEqual(['invalid_terms', TAG_HEADER]);
    const winner = tags.dealOf(GAME)!;
    const loser = winner === a.id ? b.id : a.id;
    expect([tags.of(winner), tags.of(loser), await w.chain.state(loser)]).toEqual([GAME, undefined, null]);
    expect(((await (await get(node, `/v1/commitments/${winner}`)).json()) as J).tag).toBe(GAME);

    const second = operator('op-second', { tags });
    const [c, d] = [another('two-nodes-c'), another('two-nodes-d')];
    const [offerC, offerD] = [await offerOf(c), await offerOf(d)];
    const across = await Promise.all([post(node, offerC.path, offerC.body, 'k-c', 'gameplay:two-nodes'), post(second, offerD.path, offerD.body, 'k-d', 'gameplay:two-nodes')]);
    expect(across.map((r) => r.status).sort()).toEqual([200, 400]);
    expect([c.id, d.id].filter((id) => tags.of(id) === 'gameplay:two-nodes')).toHaveLength(1);
  });

  it('while a tagged post of a deal is at the settlement layer, an untagged post of the same deal waits, so the first post decides', async () => {
    let reached!: () => void;
    let release!: () => void;
    const atSubmit = new Promise<void>((r) => (reached = r));
    const held = new Promise<void>((r) => (release = r));
    let first = true;
    const slow = new Proxy(w.chain, {
      get(target, key) {
        if (key === 'submit') {
          return async (...args: Parameters<typeof target.submit>) => {
            if (first) {
              first = false;
              reached();
              await held;
            }
            return target.submit(...args);
          };
        }
        const v = Reflect.get(target, key, target) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const gated = operator('op-gated', { tags, settlement: slow });
    const { path, body } = await offerOf(w.deal);
    const tagged = post(gated, path, body, 'k-tagged', GAME);
    await atSubmit;
    const untagged = post(gated, path, body, 'k-untagged');
    await new Promise((r) => setTimeout(r, 50));
    expect(await w.chain.state(w.deal.id)).toBeNull();
    release();
    const [one, two] = [await tagged, await untagged];
    expect([one.status, ((await one.json()) as J).tag]).toEqual([200, GAME]);
    expect([two.status, two.headers.get(TAG_HEADER)]).toEqual([409, GAME]);
    expect(tags.of(w.deal.id)).toBe(GAME);
    expect(saved).toEqual([[w.deal.id, GAME]]);
  });

  it('a dry run records no tag and refuses what the live post would', async () => {
    const { path, body } = await offerOf(w.deal);
    const preview = await post(node, `${path}?validateOnly=true`, body, 'k-0', GAME);
    expect(preview.status).toBe(200);
    expect(tags.size).toBe(0);
    expect((await post(node, path, body, 'k-1', GAME)).status).toBe(200);
    const next = await offerOf(another('second'));
    expect(await problem(await post(node, `${next.path}?validateOnly=true`, next.body, 'k-2', GAME))).toEqual([400, 'invalid_terms', TAG_HEADER]);
  });
});

describe('a deal this node has on record but no longer holds, as after a restore', () => {
  it('a kept tag row decides: an untagged post brings the deal back tagged, and another tag is refused', async () => {
    const kept = new DealTags({ labels: ['gameplay'], rows: [[w.deal.id, GAME]], save: (id, tag) => void saved.push([id, tag]) });
    const to = operator('op-restored', { tags: kept });
    const { path, body } = await offerOf(w.deal);
    expect(await problem(await post(to, path, body, 'k-1', 'gameplay:another-ref'))).toEqual([400, 'invalid_terms', TAG_HEADER]);
    expect(await problem(await post(to, `${path}?validateOnly=true`, body, 'k-dry', 'gameplay:another-ref'))).toEqual([400, 'invalid_terms', TAG_HEADER]);
    expect(await w.chain.state(w.deal.id)).toBeNull();
    const back = await post(to, path, body, 'k-2');
    expect([back.status, ((await back.json()) as J).tag, back.headers.get(TAG_HEADER)]).toEqual([200, GAME, GAME]);
    expect([kept.of(w.deal.id), saved]).toEqual([GAME, []]);
  });

  it('a deal that was untagged before cannot gain a tag by being posted again', async () => {
    const kept = new DealTags({ labels: ['gameplay'], untagged: [w.deal.id], save: (id, tag) => void saved.push([id, tag]) });
    const to = operator('op-restored', { tags: kept });
    const { path, body } = await offerOf(w.deal);
    expect(kept.wasUntagged(w.deal.id)).toBe(true);
    expect(await problem(await post(to, path, body, 'k-1', GAME))).toEqual([400, 'invalid_terms', TAG_HEADER]);
    expect([await w.chain.state(w.deal.id), kept.dealOf(GAME)]).toEqual([null, undefined]);
    const back = await post(to, path, body, 'k-2');
    expect([back.status, 'tag' in ((await back.json()) as J), back.headers.get(TAG_HEADER)]).toEqual([200, false, null]);
    expect(await problem(await post(to, path, body, 'k-3', GAME))).toEqual([400, 'invalid_terms', TAG_HEADER]);
    expect(saved).toEqual([]);
    const fresh = await offerOf(another('fresh'));
    expect((await post(to, fresh.path, fresh.body, 'k-4', GAME)).status).toBe(200);
  });
});

describe('the Holdback-Tag header', () => {
  it('is listed in discovery only by a node that keeps tags', async () => {
    expect(((await (await get(node, '/.well-known/holdback.json')).json()) as J).tags).toEqual({ header: TAG_HEADER, labels: ['gameplay'] });
    expect('tags' in ((await (await get(plain, '/.well-known/holdback.json')).json()) as J)).toBe(false);
  });

  it('refuses a deal ID, an address, an unlisted label and a malformed reference, on writes and on reads', async () => {
    const { path, body } = await offerOf(w.deal);
    for (const bad of [w.deal.id, w.cast.buyer.address, 'sha256:' + 'ab'.repeat(32), 'practice', 'practice:m-7k2q9x4d1c', 'Gameplay', 'gameplay:', 'gameplay:short', 'gameplay:0xabcdef', 'gameplay:UPPER-case', 'gameplay:a:b-c-d-e', `gameplay:${'x'.repeat(49)}`]) {
      const refused = await post(node, path, body, `k-${bad}`, bad);
      expect([bad, ...(await problem(refused))]).toEqual([bad, 400, 'invalid_terms', TAG_HEADER]);
      expect([bad, ...(await problem(await get(node, '/v1/commitments', bad)))]).toEqual([bad, 400, 'invalid_terms', TAG_HEADER]);
    }
    expect(await w.chain.state(w.deal.id)).toBeNull();
    expect(((await (await post(node, path, body, 'k-id', w.deal.id)).json()) as J).detail).toContain('is a commitment ID, not a tag');
    expect((await get(node, '/v1/commitments', 'gameplay')).status).toBe(200);
  });

  it('is refused by a node that keeps no tags, so a tagged post never makes an untagged deal there', async () => {
    const { path, body } = await offerOf(w.deal);
    expect(await problem(await post(plain, path, body, 'k-1', GAME))).toEqual([400, 'invalid_terms', TAG_HEADER]);
    expect(await w.chain.state(w.deal.id)).toBeNull();
  });
});

describe('telling a tagged deal from an untagged one', () => {
  const ids = (r: Response) => r.json().then((b: J) => b.items.map((x: J) => x.commitmentId));
  async function three(): Promise<{ real: Deal; game: Deal; bare: Deal }> {
    const [real, game, bare] = [w.deal, another('game'), another('bare')];
    for (const [deal, tag] of [[real, undefined], [game, GAME], [bare, 'gameplay']] as const) {
      const { path, body } = await offerOf(deal);
      expect((await post(node, path, body, `k-${deal.id}`, tag)).status).toBe(200);
    }
    return { real, game, bare };
  }

  it('leaves tagged deals out of the list nobody filtered, and lists them by label, by reference or all', async () => {
    const { real, game, bare } = await three();
    expect(await ids(await get(node, '/v1/commitments'))).toEqual([real.id]);
    expect(await ids(await get(node, '/v1/commitments?escrowState=Offered&limit=200'))).toEqual([real.id]);
    expect(await ids(await get(node, '/v1/commitments?tag=gameplay'))).toEqual([bare.id, game.id]);
    expect(await ids(await get(node, '/v1/commitments?tag=*'))).toEqual([bare.id, game.id]);
    expect(await ids(await get(node, `/v1/commitments?tag=gameplay&party=${w.cast.buyer.address}&role=buyer&escrowState=Offered`))).toEqual([bare.id, game.id]);
    expect(await ids(await get(node, '/v1/commitments?tag=gameplay&escrowState=Held'))).toEqual([]);
    const first = (await (await get(node, '/v1/commitments?tag=gameplay&limit=1')).json()) as J;
    expect(first.items.map((x: J) => [x.commitmentId, x.tag])).toEqual([[bare.id, 'gameplay']]);
    expect(await ids(await get(node, `/v1/commitments?tag=gameplay&limit=1&cursor=${first.nextCursor}`))).toEqual([game.id]);
  });

  it('a party that lists its own deals sees every one of them, the tagged ones carrying their tag', async () => {
    const { real, game, bare } = await three();
    const mine = [[bare.id, 'gameplay'], [game.id, GAME], [real.id, undefined]];
    for (const q of [`party=${w.cast.seller.address}&role=seller`, `party=${w.cast.buyer.address}&role=buyer`, `party=${w.cast.primary.address}&role=adjudicator`, `party=${w.cast.seller.address}`, `party=${w.cast.seller.address}&role=seller&escrowState=Offered`]) {
      const rows = ((await (await get(node, `/v1/commitments?${q}`)).json()) as J).items;
      expect([q, rows.map((x: J) => [x.commitmentId, x.tag])]).toEqual([q, mine]);
    }
    expect(await ids(await get(node, `/v1/commitments?party=${w.cast.seller.address}&role=seller&tag=gameplay`))).toEqual([bare.id, game.id]);
    expect(await ids(await get(node, `/v1/commitments?party=${w.cast.seller.address}&role=buyer`))).toEqual([]);
    expect(await (await get(node, `/v1/commitments?party=${w.cast.seller.address}&role=seller`)).text()).not.toBe(await (await get(plain, `/v1/commitments?party=${w.cast.seller.address}&role=seller`)).text());
    const first = (await (await get(node, `/v1/commitments?party=${w.cast.seller.address}&limit=2`)).json()) as J;
    expect(first.items.map((x: J) => x.commitmentId)).toEqual([bare.id, game.id]);
    expect(await ids(await get(node, `/v1/commitments?party=${w.cast.seller.address}&limit=2&cursor=${first.nextCursor}`))).toEqual([real.id]);
  });

  it('finds the one deal a reference names, and none for a reference nobody used', async () => {
    const { game } = await three();
    const found = (await (await get(node, `/v1/commitments?tag=${GAME}`)).json()) as J;
    expect(found.items.map((x: J) => [x.commitmentId, x.tag])).toEqual([[game.id, GAME]]);
    expect(found.nextCursor).toBeNull();
    expect(await (await get(node, '/v1/commitments?tag=gameplay:nobody-used-this')).json()).toEqual({ items: [], nextCursor: null });
  });

  it('refuses a deal ID where a tag belongs, and says what it is', async () => {
    const { real } = await three();
    for (const bad of [real.id, w.cast.buyer.address, 'practice', 'gameplay:short', '', 'gameplay:m-7k2q9x4d1c&tag=gameplay']) {
      expect([bad, ...(await problem(await get(node, `/v1/commitments?tag=${bad}`)))]).toEqual([bad, 400, 'invalid_terms', 'tag']);
    }
    expect(((await (await get(node, `/v1/commitments?tag=${real.id}`)).json()) as J).detail).toContain('is a commitment ID, not a tag');
    expect(await problem(await get(plain, '/v1/commitments?tag=gameplay'))).toEqual([400, 'invalid_terms', 'tag']);
  });

  it('refuses a tag where a deal ID belongs, on reads and on writes, and names the lookup', async () => {
    const { game } = await three();
    for (const path of [`/v1/commitments/${GAME}`, `/v1/commitments/${GAME}/terms`, `/v1/commitments/${GAME}/events`, `/v1/commitments/${encodeURIComponent(GAME)}`, '/v1/commitments/gameplay']) {
      const r = await get(node, path);
      const b = (await r.json()) as J;
      expect([path, r.status, b.type, b.field]).toEqual([path, 400, 'invalid_terms', 'commitmentId']);
      expect(b.detail).toContain('GET /v1/commitments?tag=');
    }
    const agree = requestOf(asOperation(await game.agreeAndFund()));
    const wrote = await post(node, `/v1/commitments/${GAME}/agree`, agree.body, 'k-agree');
    expect(await problem(wrote)).toEqual([400, 'invalid_terms', 'commitmentId']);
    expect(((await (await get(node, `/v1/commitments/${game.id}`)).json()) as J).escrowState).toBe('Offered');
    expect(await problem(await get(node, '/v1/commitments/not-an-id'))).toEqual([404, 'not_found', undefined]);
    expect(await problem(await get(plain, `/v1/commitments/${GAME}`))).toEqual([404, 'not_found', undefined]);
  });

  it('refuses a call that names a tag the deal does not carry, and changes nothing', async () => {
    const { real, game, bare } = await three();
    for (const [deal, sent, status] of [[game, GAME, 200], [game, 'gameplay', 200], [bare, 'gameplay', 200], [game, 'gameplay:another-ref', 400], [bare, GAME, 400], [real, 'gameplay', 400], [real, GAME, 400]] as const) {
      for (const read of ['', '/terms', '/events']) expect([deal.id, sent, read, (await get(node, `/v1/commitments/${deal.id}${read}`, sent)).status]).toEqual([deal.id, sent, read, status]);
    }
    expect(await problem(await get(node, `/v1/commitments/${real.id}`, 'gameplay'))).toEqual([400, 'invalid_terms', TAG_HEADER]);
    const accept = requestOf(asOperation(await real.accept()));
    expect(await problem(await post(node, accept.path, accept.body, 'k-accept', 'gameplay'))).toEqual([400, 'invalid_terms', TAG_HEADER]);
    expect(((await (await get(node, `/v1/commitments/${real.id}`)).json()) as J).escrowState).toBe('Offered');
    expect((await post(node, accept.path, accept.body, 'k-accept')).status).toBe(200);
    const gameAccept = requestOf(asOperation(await game.accept()));
    expect((await post(node, gameAccept.path, gameAccept.body, 'k-game-accept', 'gameplay')).status).toBe(200);
  });

  it('marks the log line of a request that names a tag or reads a tagged deal, and no other', async () => {
    const { real, game } = await three();
    logs.length = 0;
    await get(node, `/v1/commitments/${game.id}`);
    await get(node, `/v1/commitments/${real.id}`);
    await get(node, '/v1/commitments?tag=gameplay', 'gameplay');
    await get(node, '/v1/status', GAME);
    await get(node, '/v1/status', real.id);
    await get(node, '/v1/status');
    await get(plain, `/v1/commitments/${game.id}`);
    expect(logs.map((l) => [l.route, l.tag])).toEqual([
      ['/v1/commitments/{commitmentId}', 'gameplay'],
      ['/v1/commitments/{commitmentId}', undefined],
      ['/v1/commitments', 'gameplay'],
      ['/v1/status', 'gameplay'],
      ['/v1/status', undefined],
      ['/v1/status', undefined],
      ['/v1/commitments/{commitmentId}', undefined],
    ]);
  });

  it('a node without tags lists every deal as before', async () => {
    const { real, game, bare } = await three();
    expect(await ids(await get(plain, '/v1/commitments'))).toEqual([bare.id, game.id, real.id]);
  });
});

describe('the allowance tagged requests share', () => {
  const RATE = { rateLimit: { reads: 100, writes: 100, windowMs: 60_000 }, tagRate: { reads: 2, writes: 1 } };
  const from = (to: typeof node, client: string, path: string, tag?: string) => (to as (r: Request, c?: string) => Promise<Response>)(new Request(`${BASE}${path}`, tag === undefined ? {} : { headers: { [TAG_HEADER]: tag } }), client);

  it('refuses tagged reads past the shared budget, whoever sends them, and leaves untagged reads alone', async () => {
    const limited = operator('op-limited', { tags, ...RATE });
    expect((await from(limited, '198.51.100.1', '/v1/commitments?tag=gameplay', 'gameplay')).status).toBe(200);
    expect((await from(limited, '198.51.100.2', '/v1/status', GAME)).status).toBe(200);
    const third = await from(limited, '198.51.100.3', '/v1/status', 'gameplay');
    const body = (await third.json()) as J;
    expect([third.status, body.type, third.headers.get('retry-after')]).toEqual([429, 'rate_limited', String(body.retryAfterSec)]);
    expect(body.detail).toContain('share 2 reads per 60 s');
    for (const client of ['198.51.100.1', '198.51.100.3']) expect((await from(limited, client, '/v1/status')).status).toBe(200);
    expect(((await (await from(limited, '198.51.100.1', '/.well-known/holdback.json', 'gameplay')).json()) as J).tags.limits).toEqual({ reads: { limit: 2, windowSec: 60 }, writes: { limit: 1, windowSec: 60 } });
  });

  it('counts a read of a tagged deal that names no tag, and not a read of an untagged deal', async () => {
    const limited = operator('op-limited', { tags, ...RATE });
    const [real, game] = [w.deal, another('game')];
    const made = await offerOf(game);
    expect((await post(limited, made.path, made.body, 'k-game', GAME)).status).toBe(200);
    const plainOffer = await offerOf(real);
    expect((await post(limited, plainOffer.path, plainOffer.body, 'k-real')).status).toBe(200);
    for (let i = 0; i < 3; i++) expect((await from(limited, '198.51.100.9', `/v1/commitments/${real.id}`)).status).toBe(200);
    expect((await from(limited, '198.51.100.9', `/v1/commitments/${game.id}`)).status).toBe(200);
    expect((await from(limited, '198.51.100.9', `/v1/commitments/${game.id}/terms`)).status).toBe(200);
    expect((await from(limited, '198.51.100.8', `/v1/commitments/${game.id}`)).status).toBe(429);
    expect((await from(limited, '198.51.100.8', `/v1/commitments/${real.id}`)).status).toBe(200);
  });

  it('refuses tagged writes past the shared budget with nothing posted, answers a replay, and leaves untagged writes alone', async () => {
    const limited = operator('op-limited', { tags, ...RATE });
    const first = await offerOf(w.deal);
    const made = await post(limited, first.path, first.body, 'k-1', GAME);
    expect(made.status).toBe(200);
    const second = another('second');
    const next = await offerOf(second);
    const refused = await post(limited, next.path, next.body, 'k-2', 'gameplay:second-deal');
    expect(await problem(refused)).toEqual([429, 'rate_limited', undefined]);
    expect(await w.chain.state(second.id)).toBeNull();
    expect(tags.dealOf('gameplay:second-deal')).toBeUndefined();
    expect(await (await post(limited, first.path, first.body, 'k-1', GAME)).text()).toBe(await made.text());
    expect((await post(limited, next.path, next.body, 'k-3')).status).toBe(200);
  });
});

describe('a node that relays a tagged deal only when no judge panel can sit on it', () => {
  it('refuses a tagged offer with a rubric, live and as a dry run, and takes the same terms untagged and checks-only terms tagged', async () => {
    const strict = new DealTags({ labels: ['gameplay'], seatsPanel: (c) => ((c as J).acceptance?.rubric?.criteria?.length ?? 1) > 0 });
    const to = operator('op-strict', { tags: strict });
    const judged = await offerOf(w.deal);
    for (const path of [judged.path, `${judged.path}?validateOnly=true`]) {
      const refused = await post(to, path, judged.body, `k-${path}`, GAME);
      const body = (await refused.json()) as J;
      expect([refused.status, body.type]).toEqual([403, 'relay_refused']);
      expect(body.detail).toContain('carry a rubric');
    }
    expect(await w.chain.state(w.deal.id)).toBeNull();
    expect(strict.size).toBe(0);
    expect((await post(to, judged.path, judged.body, 'k-untagged')).status).toBe(200);
    const checked = await offerOf(new Deal(w.chain, w.cast, { club: w.club, tag: 'checks-only', over: { acceptance: { ...SIM_ACCEPTANCE, rubric: { criteria: [], passThreshold: 0 } } } }));
    const made = await post(to, checked.path, checked.body, 'k-checked', GAME);
    expect([made.status, ((await made.json()) as J).tag]).toEqual([200, GAME]);
    expect(((await (await get(to, '/.well-known/holdback.json')).json()) as J).tags.limits).toEqual({ checksOnly: true });
  });
});

describe('parseTag', () => {
  it('reads a label alone and a label with a reference', () => {
    expect(parseTag('gameplay', ['gameplay'])).toEqual({ label: 'gameplay' });
    expect(parseTag(GAME, ['gameplay'])).toEqual({ label: 'gameplay', ref: 'm-7k2q9x4d1c' });
    expect(typeof parseTag(hex32('ab'), ['gameplay'])).toBe('string');
    expect(() => new DealTags({ labels: ['sha256'] })).toThrow(/not a tag label/);
  });
});
