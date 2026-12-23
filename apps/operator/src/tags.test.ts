import { requestOf } from '@holdback/sdk';
import { Deal, simActor } from '@holdback/settlement/sim';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fetchHandler } from './fetch.js';
import { DealTags, Operator, parseTag, simRegistry, TAG_HEADER, type OperatorOptions } from './index.js';
import { adjudicatorsOf, asOperation, hex32, world, type World } from './_world.js';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const BASE = 'https://op1.example.test';
const GAME = 'gameplay:m-7k2q9x4d1c';
let w: World;
let tags: DealTags;
let saved: Array<[string, string | undefined]>;
let node: (req: Request) => Promise<Response>;
let plain: (req: Request) => Promise<Response>;

const operator = (id: string, over: Partial<OperatorOptions> = {}) =>
  fetchHandler(new Operator({ settlement: w.chain, registry: simRegistry(w.chain, adjudicatorsOf(w.cast)), signerKey: simActor(id, 'operator').key, operatorId: id, env: {}, baseUrl: BASE, ...over }));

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
  it('is in the answer, the state read, the list row and the Holdback-Tag header of every read under the deal', async () => {
    const { path, body } = await offerOf(w.deal);
    const made = await post(node, path, body, 'k-1', GAME);
    expect(made.status).toBe(200);
    expect(made.headers.get(TAG_HEADER)).toBe(GAME);
    expect(((await made.json()) as J).tag).toBe(GAME);
    expect(saved).toEqual([[w.deal.id, GAME]]);

    const state = await get(node, `/v1/commitments/${w.deal.id}`);
    expect(((await state.json()) as J).tag).toBe(GAME);
    for (const read of ['', '/terms', '/events', '/receipts']) expect((await get(node, `/v1/commitments/${w.deal.id}${read}`)).headers.get(TAG_HEADER)).toBe(GAME);
    const rows = ((await (await get(node, '/v1/commitments')).json()) as J).items;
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

describe('parseTag', () => {
  it('reads a label alone and a label with a reference', () => {
    expect(parseTag('gameplay', ['gameplay'])).toEqual({ label: 'gameplay' });
    expect(parseTag(GAME, ['gameplay'])).toEqual({ label: 'gameplay', ref: 'm-7k2q9x4d1c' });
    expect(typeof parseTag(hex32('ab'), ['gameplay'])).toBe('string');
    expect(() => new DealTags({ labels: ['sha256'] })).toThrow(/not a tag label/);
  });
});
