import nacl from 'tweetnacl';
import { generatePrivateKey } from 'viem/accounts';
import { afterEach, describe, expect, it } from 'vitest';
import { Agent } from '../../../examples/agent.ts';
import { serveTwoOrigins } from '../../../examples/two-origins.ts';
import { MemoryStorage, PublicWorld, type PublicWorldOptions } from './index.js';
import { DailyCaps } from './limits.js';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const closers: Array<() => Promise<void>> = [];
afterEach(async () => void (await Promise.all(closers.splice(0).map((c) => c()))));

async function serveWorld(options: Partial<PublicWorldOptions> = {}, storage = new MemoryStorage()) {
  const world = await PublicWorld.open({ storage, env: {}, minWindowSec: 2, ...options });
  const a = await serveTwoOrigins(world, { tickMs: 100, client: '198.51.100.7' });
  const b = await serveTwoOrigins(world, { client: '203.0.113.9' });
  closers.push(a.close, b.close);
  return { world, urls: a.urls, other: b.urls };
}

const freshAgent = (urls: string[]) => new Agent(urls, generatePrivateKey(), nacl.randomBytes(32));
const post = (url: string, body: string, key: string, extra: Record<string, string> = {}) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key, ...extra }, body });
const postBytes = (url: string, bytes: Uint8Array, key: string) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'idempotency-key': key }, body: bytes });

const granted = new Set<string>();
async function acceptedOffer(urls: string[], buyer: Agent) {
  const index = ((await (await fetch(`${urls[0]}/`)).json()) as J).demo;
  const seller = freshAgent(urls);
  for (const a of [buyer, seller]) {
    if (granted.has(a.address)) continue;
    await a.call('POST', '/v1/faucet', { address: a.address });
    granted.add(a.address);
  }
  const [primary, fallback, appeal] = index.adjudicators.map((a: J) => a.address);
  const offer = await seller.offer({
    disclosure: 'public',
    template: 'checks-only',
    clubId: index.clubId,
    seller: seller.address,
    buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
    adjudicators: { primary, fallback, appeal },
    price: { token: 'tUSD', amount: '25000000' },
    deliverable: { kind: 'dataset', description: 'customers.csv', format: 'text/csv' },
    checks: [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] }],
    timing: { judgeWithinSec: 2, fallbackWithinSec: 2, appealWindowSec: 0, appealDecideSec: 2 },
  });
  await buyer.waitFor(offer.id, ['AcceptedByAdjudicator']);
  return { offer, seller };
}

type Sent = { url: string; key: string; body: string; status: number; answer: J };
function captureAgrees(): { sent: Sent[]; restore(): void } {
  const original = globalThis.fetch;
  const sent: Sent[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const r = await original(input, init);
    const url = String(input);
    if (init?.method === 'POST' && /\/v1\/commitments\/0x[0-9a-f]+\/agree$/.test(url)) {
      sent.push({ url, key: new Headers(init.headers).get('idempotency-key') ?? '', body: String(init.body), status: r.status, answer: await r.clone().json() });
    }
    return r;
  }) as typeof fetch;
  return { sent, restore: () => void (globalThis.fetch = original) };
}

const stateOf = async (url: string, id: string) => ((await (await fetch(`${url}/v1/commitments/${id}`)).json()) as J).escrowState;

const NO_NEW_WINDOW_MS = 3_600_000;

function countBodyReads(length: number): { count(): number; restore(): void } {
  const parse = JSON.parse;
  let reads = 0;
  JSON.parse = ((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
    if (typeof text === 'string' && text.length >= length) reads++;
    return parse(text, reviver);
  }) as typeof JSON.parse;
  return { count: () => reads, restore: () => void (JSON.parse = parse) };
}

describe('attack.t422: get around the daily cap on funded deals', () => {
  it('attack.t422-double-slash-path: a funded agree sent to //x/v1/commitments/<id>/agree is refused at the cap', async () => {
    const { urls } = await serveWorld({ fundedDealsPerClientPerDay: 1 });
    const capture = captureAgrees();
    try {
      const buyer = freshAgent(urls);
      const first = await acceptedOffer(urls, buyer);
      await buyer.agreeAndFund(first.offer.terms, 30_000_000n);
      expect(capture.sent.at(-1)!.status).toBe(200);
      const second = await acceptedOffer(urls, buyer);
      await expect(buyer.agreeAndFund(second.offer.terms, 30_000_000n)).rejects.toThrow(/rate_limited/);
      const refused = capture.sent.at(-1)!;
      const sneaky = refused.url.replace(urls[0], `${urls[0]}//x`);
      const r = await post(sneaky, refused.body, 'sneaky-1');
      const answer = (await r.json()) as J;
      console.log('double-slash agree:', r.status, answer.type ?? answer.escrowState ?? '', 'state now', await stateOf(urls[0], second.offer.id));
      expect(r.status).toBe(429);
    } finally {
      capture.restore();
    }
  }, 60_000);

  it('attack.t422-uncount-by-bad-replay: a malformed copy of an accepted funding gives its count back', async () => {
    const { urls } = await serveWorld({ fundedDealsPerClientPerDay: 1 });
    const capture = captureAgrees();
    try {
      const buyer = freshAgent(urls);
      const first = await acceptedOffer(urls, buyer);
      await buyer.agreeAndFund(first.offer.terms, 30_000_000n);
      const accepted = capture.sent.at(-1)!;
      expect(accepted.status).toBe(200);
      const bad = await post(`${accepted.url}?validateOnly=nope`, accepted.body, accepted.key);
      console.log('bad replay:', bad.status, ((await bad.json()) as J).type);
      const second = await acceptedOffer(urls, buyer);
      let status = 0;
      try {
        await buyer.agreeAndFund(second.offer.terms, 30_000_000n);
        status = capture.sent.at(-1)!.status;
      } catch {
        status = capture.sent.at(-1)!.status;
      }
      console.log('second funding after the bad replay:', status, 'state', await stateOf(urls[0], second.offer.id));
      expect(status).toBe(429);
    } finally {
      capture.restore();
    }
  }, 60_000);

  it('attack.t422-uncount-by-bom: a byte-order mark before an accepted funding gives its count back', async () => {
    const { urls } = await serveWorld({ fundedDealsPerClientPerDay: 1 });
    const capture = captureAgrees();
    try {
      const buyer = freshAgent(urls);
      const first = await acceptedOffer(urls, buyer);
      await buyer.agreeAndFund(first.offer.terms, 30_000_000n);
      const accepted = capture.sent.at(-1)!;
      const bad = await post(accepted.url, `﻿${accepted.body}`, accepted.key);
      console.log('BOM replay:', bad.status, ((await bad.json()) as J).type);
      const second = await acceptedOffer(urls, buyer);
      let status = 0;
      try {
        await buyer.agreeAndFund(second.offer.terms, 30_000_000n);
      } catch {
      }
      status = capture.sent.at(-1)!.status;
      console.log('second funding after the BOM replay:', status);
      expect(status).toBe(429);
    } finally {
      capture.restore();
    }
  }, 60_000);

  it('attack.t422-uncount-loop: ten deals fund through one client at a cap of 1 by un-counting each one', async () => {
    const { urls } = await serveWorld({ fundedDealsPerClientPerDay: 1, faucetPerClient: 100 });
    const capture = captureAgrees();
    let funded = 0;
    try {
      const buyer = freshAgent(urls);
      for (let i = 0; i < 10; i++) {
        const deal = await acceptedOffer(urls, buyer);
        try {
          await buyer.agreeAndFund(deal.offer.terms, 30_000_000n);
        } catch {
          break;
        }
        const ok = capture.sent.at(-1)!;
        if (ok.status !== 200) break;
        funded++;
        await post(`${ok.url}?validateOnly=nope`, ok.body, ok.key);
      }
      console.log('deals funded through one client at a cap of 1 a day:', funded);
      expect(funded).toBe(1);
    } finally {
      capture.restore();
    }
  }, 120_000);
});

describe('attack.t422: get around the daily cap on ciphertext', () => {
  it('attack.t422-double-slash-ciphertext: new bytes to //x/v1/ciphertext are refused at the cap', async () => {
    const { urls } = await serveWorld({ ciphertextBytesPerClientPerDay: 100 });
    expect((await postBytes(`${urls[0]}/v1/ciphertext`, new Uint8Array(80).fill(1), 'ct-1')).status).toBe(200);
    expect((await postBytes(`${urls[0]}/v1/ciphertext`, new Uint8Array(80).fill(2), 'ct-2')).status).toBe(429);
    let stored = 0;
    for (let i = 0; i < 10; i++) if ((await postBytes(`${urls[0]}//x/v1/ciphertext`, new Uint8Array(80).fill(10 + i), `ct-x-${i}`)).status === 200) stored += 80;
    console.log('bytes stored past a 100-byte cap through //x/v1/ciphertext:', stored);
    expect(stored).toBe(0);
  });
});

describe('neutrality.t422: no service limit refuses a replay of an accepted request', () => {
  it('neutrality.t422-replay-after-address-change: the same funding, replayed from another client at its cap, is answered', async () => {
    const { urls, other } = await serveWorld({ fundedDealsPerClientPerDay: 1 });
    const capture = captureAgrees();
    try {
      const buyer = freshAgent(urls);
      const deal = await acceptedOffer(urls, buyer);
      await buyer.agreeAndFund(deal.offer.terms, 30_000_000n);
      const accepted = capture.sent.at(-1)!;
      expect(accepted.status).toBe(200);
      const b = freshAgent(other);
      const theirs = await acceptedOffer(other, b);
      await b.agreeAndFund(theirs.offer.terms, 30_000_000n);
      expect(capture.sent.at(-1)!.status).toBe(200);
      const again = await post(accepted.url.replace(urls[0], other[0]), accepted.body, accepted.key);
      const answer = (await again.json()) as J;
      console.log('replay from another client at its cap:', again.status, answer.type ?? 'stored answer');
      expect(again.status).toBe(200);
    } finally {
      capture.restore();
    }
  }, 60_000);

  it('neutrality.t422-replay-after-midnight: a replay of yesterday\'s accepted funding is answered after today\'s cap is used', async () => {
    let now = Date.now();
    const { urls } = await serveWorld({ fundedDealsPerClientPerDay: 1, now: () => now });
    const capture = captureAgrees();
    try {
      const buyer = freshAgent(urls);
      const deal = await acceptedOffer(urls, buyer);
      await buyer.agreeAndFund(deal.offer.terms, 30_000_000n);
      const yesterday = capture.sent.at(-1)!;
      expect(yesterday.status).toBe(200);
      now += 86_400_000;
      const buyer2 = freshAgent(urls);
      const today = await acceptedOffer(urls, buyer2);
      await buyer2.agreeAndFund(today.offer.terms, 30_000_000n);
      expect(capture.sent.at(-1)!.status).toBe(200);
      const replay = await post(yesterday.url, yesterday.body, yesterday.key);
      expect(replay.status).toBe(200);
    } finally {
      capture.restore();
    }
  }, 60_000);
});

describe('attack.t422: the replay budget floods the one World object', () => {
  it('attack.t422-replay-cpu: replays of one accepted 1 MiB write past the replay budget cost the object no body work', async () => {
    const writes = 12;
    const { urls, other } = await serveWorld({ rateLimit: { writes, reads: 1200, windowMs: NO_NEW_WINDOW_MS } });
    const a = freshAgent(urls);
    const pad = Array.from({ length: 17_000 }, (_, i) => ({ k: 'v'.repeat(40), i }));
    const body = JSON.stringify({ address: a.address, pad });
    expect(body.length).toBeGreaterThan(900_000);
    const first = await post(`${urls[0]}/v1/faucet`, body, 'heavy-1');
    expect(first.status).toBe(200);
    const reads = countBodyReads(body.length);
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 3 * writes; i++) statuses.push((await post(`${urls[0]}/v1/faucet`, body, 'heavy-1')).status);
      const burst = Array.from({ length: writes }, () => post(`${urls[0]}/v1/faucet`, body, 'heavy-1'));
      const stranger = await fetch(`${other[0]}/v1/commitments?limit=1`);
      const burstStatuses = await Promise.all(burst.map(async (r) => (await r).status));
      console.log(`replays answered: ${statuses.filter((x) => x === 200).length} of ${statuses.length}, then a burst of ${writes}: ${burstStatuses.filter((x) => x === 429).length} refused; body reads: ${reads.count()}`);
      expect(statuses).toEqual([...Array<number>(writes).fill(200), ...Array<number>(2 * writes).fill(429)]);
      expect(burstStatuses).toEqual(Array<number>(writes).fill(429));
      expect(reads.count()).toBe(writes);
      expect(stranger.status).toBe(200);
    } finally {
      reads.restore();
    }
  }, 120_000);
});

describe('attack.t422: variants the caps hold against (expected to pass)', () => {
  it('attack.t422-path-and-query-variants: none of them funds a deal past the cap', async () => {
    const { urls } = await serveWorld({ fundedDealsPerClientPerDay: 1 });
    const capture = captureAgrees();
    try {
      const buyer = freshAgent(urls);
      const first = await acceptedOffer(urls, buyer);
      await buyer.agreeAndFund(first.offer.terms, 30_000_000n);
      const second = await acceptedOffer(urls, buyer);
      await expect(buyer.agreeAndFund(second.offer.terms, 30_000_000n)).rejects.toThrow(/rate_limited/);
      const refused = capture.sent.at(-1)!;
      const body = JSON.parse(refused.body) as J;
      const variants: Array<[string, string, string]> = [
        ['trailing slash', `${refused.url}/`, refused.body],
        ['repeated validateOnly', `${refused.url}?validateOnly=true&validateOnly=false`, refused.body],
        ['validateOnly=TRUE', `${refused.url}?validateOnly=TRUE`, refused.body],
        ['validateOnly=false', `${refused.url}?validateOnly=false`, refused.body],
        ['encoded segment', refused.url.replace(/\/agree$/, '/%61gree'), refused.body],
        ['upper-case segment', refused.url.replace(/\/agree$/, '/AGREE'), refused.body],
        ['fund null', refused.url, JSON.stringify({ ...body, fund: null })],
        ['fund a string', refused.url, JSON.stringify({ ...body, fund: 'x' })],
        ['BOM on a fresh funding', refused.url, `﻿${refused.body}`],
        ['whitespace', refused.url, ` ${refused.body} `],
      ];
      const out: string[] = [];
      for (const [name, url, b] of variants) {
        const r = await post(url, b, `v-${name}`);
        out.push(`${name}: ${r.status} ${((await r.json()) as J).type ?? 'ok'}`);
      }
      console.log(out.join('\n'));
      expect(await stateOf(urls[0], second.offer.id)).not.toBe('Held');
    } finally {
      capture.restore();
    }
  }, 60_000);
});

describe('attack.t422: smaller faults', () => {
  it('attack.t422-ciphertext-recount: bytes the store already holds are counted again while under the cap', async () => {
    const caps = new DailyCaps(new MemoryStorage(), () => Date.parse('2026-11-14T12:00:00Z'), 'secret', { fundedDeals: 1, ciphertextBytes: 200, fundedDealsAll: 100 });
    expect((await caps.takeBytes(0, 'c', 60, async () => false)).ok).toBe(true);
    const again = await caps.takeBytes(0, 'c', 60, async () => true);
    const third = await caps.takeBytes(0, 'c', 90, async () => false);
    console.log('re-upload of stored bytes:', JSON.stringify(again), 'then 90 new bytes:', JSON.stringify(third));
    expect(third.ok).toBe(true);
  });

  it('attack.t422-flood-binding-hangs: a flood binding that never answers stops the Worker', async () => {
    const worker = (await import('./worker.js')).default;
    const WORLD = { idFromName: (n: string) => n, get: () => ({ fetch: async () => new Response('{}') }) };
    const FLOOD = { limit: () => new Promise<{ success: boolean }>(() => undefined) };
    const env = { WORLD, NODE_INDEX: '0', SETTLEMENT: 'sim', FLOOD } as never;
    const req = new Request('https://api.crow.direct/v1/status', { headers: { 'cf-connecting-ip': '198.51.100.7' } });
    const r = await Promise.race([worker.fetch(req, env).then((x: Response) => x.status), new Promise((res) => setTimeout(() => res('no answer in 2 s'), 2000))]);
    console.log('with a hanging flood binding:', r);
    expect(r).toBe(200);
  });
});

describe('attack.t422: a known key with another body gets no body work past the replay budget', () => {
  it('attack.t422-known-key-cpu: other bodies under a known key, past the replay budget, cost the object no body work', async () => {
    const writes = 2;
    const { urls } = await serveWorld({ rateLimit: { writes, reads: 1200, windowMs: NO_NEW_WINDOW_MS } });
    const a = freshAgent(urls);
    expect((await post(`${urls[0]}/v1/faucet`, JSON.stringify({ address: a.address }), 'known-1')).status).toBe(200);
    expect((await post(`${urls[0]}/v1/faucet`, JSON.stringify({ address: freshAgent(urls).address }), 'known-2')).status).toBe(200);
    const pad = Array.from({ length: 17_000 }, (_, i) => ({ k: 'v'.repeat(40), i }));
    const heavy = (i: number) => JSON.stringify({ address: a.address, pad, i });
    expect(heavy(0).length).toBeGreaterThan(900_000);
    const reads = countBodyReads(heavy(0).length);
    const send = async (n: number, key: string) => {
      const before = reads.count();
      const statuses: number[] = [];
      for (let i = 0; i < n; i++) statuses.push((await post(`${urls[0]}/v1/faucet`, heavy(i), key)).status);
      return { statuses, bodyReads: reads.count() - before };
    };
    const refused = (n: number) => Array<number>(n).fill(429);
    try {
      const admitted = await send(writes, 'known-1');
      const past = await send(30, 'known-1');
      const unknown = await send(30, 'unknown-key');
      console.log(`body reads: ${admitted.bodyReads} of ${writes} inside the replay budget, ${past.bodyReads} of 30 past it, ${unknown.bodyReads} of 30 under an unknown key`);
      expect(admitted).toEqual({ statuses: refused(writes), bodyReads: writes });
      expect(past).toEqual({ statuses: refused(30), bodyReads: 0 });
      expect(unknown).toEqual({ statuses: refused(30), bodyReads: 0 });
    } finally {
      reads.restore();
    }
  }, 120_000);
});
