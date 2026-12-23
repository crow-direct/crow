import nacl from 'tweetnacl';
import { generatePrivateKey } from 'viem/accounts';
import { afterEach, describe, expect, it } from 'vitest';
import { Agent } from '../../../examples/agent.ts';
import { serveTwoOrigins } from '../../../examples/two-origins.ts';
import { TAG_HEADER } from '@holdback/operator';
import { MemoryStorage, PublicWorld } from './index.js';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const GAME = 'gameplay:m-7k2q9x4d1c';
const closing: Array<() => Promise<void>> = [];
afterEach(async () => void (await Promise.all(closing.splice(0).map((c) => c()))));

async function serve(storage: MemoryStorage): Promise<{ urls: [string, string]; close(): Promise<void> }> {
  const world = await PublicWorld.open({ storage, env: {}, minWindowSec: 2 });
  const { urls, close } = await serveTwoOrigins(world, { tickMs: undefined, keepContentLength: true });
  closing.push(close);
  return { urls, close };
}

const json = async (url: string): Promise<J> => (await fetch(url)).json();

async function signedOffer(urls: string[]): Promise<{ id: string; body: J }> {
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
  };
  const prepared = (await seller.call('POST', '/v1/prepare/offer', request)) as J;
  const signed = await seller.sign(prepared, { kind: 'offer', request, registration: await seller.registration(primary), rulebookHash: await seller.rulebookHash(request.clubId) });
  return { id: prepared.commitmentId, body: signed.body };
}

const postOffer = (url: string, body: J, key: string, tag?: string) =>
  fetch(`${url}/v1/commitments`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key, ...(tag ? { [TAG_HEADER]: tag } : {}) }, body: JSON.stringify(body) });

describe('deal tags in the demo world', () => {
  it('both nodes show one tag for a deal and find it by that tag, a reopened world keeps it, and an untagged deal has no row', async () => {
    const storage = new MemoryStorage();
    const first = await serve(storage);
    expect((await json(`${first.urls[1]}/.well-known/holdback.json`)).tags).toEqual({ header: TAG_HEADER, labels: ['gameplay'] });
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
