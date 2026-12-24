import { holdbackDomain, requestId, signMessage, type InboxRequest } from '@holdback/core';
import { sealProposal } from '@holdback/core/crypto';
import type { Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { MemoryStorage } from '@holdback/demo-cloud';
import { startSimWorld, type SimWorld } from '@holdback/operator';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Agent } from '../../../examples/agent.ts';
import { jobStubSellerApi, startJobStub, type JobStub } from '../../../examples/seller-adapter-job-stub.ts';
import { verifyMessage } from 'viem';
import { spoilingFetch } from '../../../examples/marker-preload.ts';
import { MARK, problemsIn } from '../../../examples/marker-kit.ts';
import { baseOf, exportMessage, OwnSellerObject, proofMessage, proofRequestMessage, setupOf, workerFor, type Env, type OwnBundle } from './worker.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const SECRETS = { JOBS_API_KEY: 'own-api-key-5e1c', QUOTE_CREDENTIALS: 'own-quote-cred-8d02' };
const BASE = 'https://reviews.party-example.workers.dev';
const SCOPE = { target: 'vault-core', depth: 2 };
const SCOPE_RULES = { target: { type: 'string', pattern: '^[a-z0-9-]{1,40}$' }, depth: { type: 'integer', min: 1, max: 10 } };
const TEMPLATE = {
  deliverable: { kind: 'document', description: 'A review of {{target}} to depth {{depth}}.', format: 'application/json' },
  checks: [{ id: 'report', type: 'json_schema', required: true, schema: { type: 'object', required: ['summary', 'target'], properties: { target: { const: '{{target}}' } } } }],
};
const OWNER_KEY = generatePrivateKey();
const OWNER = privateKeyToAccount(OWNER_KEY);

class FakeStorage extends MemoryStorage {
  alarm: number | null = null;
  async getAlarm() {
    return this.alarm;
  }
  async setAlarm(at: number) {
    this.alarm = at;
  }
}

let world: SimWorld;
let stub: JobStub | undefined;
const acct = (label: string) => world.info.accounts.find((a) => a.label === label)!;
const agent = (label: string) => new Agent(world.info.operators, acct(label).privateKey as Hex, Buffer.from(acct(label).encryptionSecretKey, 'base64url'));
let logs: string[] = [];

const nodeFetch = globalThis.fetch;
const workersFetch = function (this: unknown, ...a: Parameters<typeof fetch>) {
  if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation: function called with incorrect `this` reference.');
  return nodeFetch(...a);
} as typeof fetch;

beforeAll(async () => {
  globalThis.fetch = workersFetch;
  world = await startSimWorld({ env: {}, onError: () => {} });
});
afterAll(async () => {
  globalThis.fetch = nodeFetch;
  await world.close();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await stub?.close();
  stub = undefined;
});

function bundleFor(apiBase: string, over: { config?: J } = {}): OwnBundle {
  const api = jobStubSellerApi(apiBase);
  delete api.result.files;
  return {
    owner: OWNER.address,
    seller: {
      slug: 'reviews',
      card: { name: 'Party reviews', item: 'review' },
      config: { template: 'template.json', scope: SCOPE_RULES, pollMs: 50, sellerApi: api, signingKey: 'per-deal', quoteAuth: { kind: 'bearer', env: 'QUOTE_CREDENTIALS' }, quoteRateLimit: { overall: { requests: 50, windowSec: 86_400 } }, redelivery: { refetchEverySec: 0 }, ...over.config },
      files: { 'template.json': JSON.stringify(TEMPLATE) },
    },
  };
}
function envFor(extra: Record<string, unknown> = {}): Env {
  return { SELLER: undefined as never, OPERATOR_URLS: world.info.operators.join(','), SELLER_URL: `${BASE}/`, HOLDBACK_KEY: generatePrivateKey(), ...SECRETS, ...extra };
}
async function seller(o: { storage?: FakeStorage; bundle?: OwnBundle; env?: Env } = {}) {
  stub ??= await startJobStub({ key: SECRETS.JOBS_API_KEY, readsUntilComplete: 1 });
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void logs.push(a.join(' ')));
  const storage = o.storage ?? new FakeStorage();
  const env = o.env ?? envFor();
  const object = new OwnSellerObject({ storage }, env, setupOf(o.bundle ?? bundleFor(stub.base)));
  return { object, storage, env };
}
const get = (o: OwnSellerObject, path: string, headers: Record<string, string> = {}) => o.fetch(new Request(`${BASE}${path}`, { headers }));
async function quote(o: OwnSellerObject, buyer: Agent, credential = SECRETS.QUOTE_CREDENTIALS): Promise<{ status: number; body: J }> {
  const res = await o.fetch(new Request(`${BASE}/quote`, { method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: JSON.stringify({ buyer: buyer.address, buyerEncryptionPublicKey: buyer.encryptionPublicKey, scope: SCOPE }) }));
  return { status: res.status, body: await res.json() };
}
async function fund(buyer: Agent, id: Hex) {
  await buyer.waitFor(id, ['AcceptedByAdjudicator']);
  const terms = await buyer.call('GET', `/v1/commitments/${id}/terms`);
  delete terms.id;
  delete terms.signatures;
  await buyer.agreeAndFund(terms, 2_100_000_000n);
}
async function alarmsUntil(o: OwnSellerObject, storage: FakeStorage, what: string, ok: () => Promise<boolean>, timeoutMs = 20_000) {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) {
    if (storage.alarm !== null) await o.alarm();
    if (await ok()) return;
  }
  throw new Error(`timed out waiting for ${what}`);
}
const stageOf = async (storage: FakeStorage, id: Hex) => ((await storage.get<J>(`deal:${id}`))?.stage as string | undefined);
async function ownerHeaders(key: Hex, time = Math.floor(Date.now() / 1000), host = new URL(BASE).host) {
  return { 'x-crow-owner-time': String(time), 'x-crow-owner-signature': await privateKeyToAccount(key).signMessage({ message: exportMessage(host, time) }) };
}

describe("a seller's own Worker (T-478): its card at the party's own address", () => {
  it('serves the crow-agent card with quote and defaults addresses on its own host, and says the party runs it', async () => {
    const { object } = await seller();
    const card = (await (await get(object, '/agent.json')).json()) as J;
    expect(card).toMatchObject({ type: 'crow-agent', name: 'Party reviews', testTokensOnly: true, health: `${BASE}/health` });
    expect(card.seller).toBeUndefined();
    expect(card.offers).toEqual([{ id: 'review', pricing: { kind: 'quoted', quote: `${BASE}/quote`, defaults: `${BASE}/defaults` } }]);
    expect(card.operatedBy).toContain('its own Cloudflare account');
    expect(JSON.stringify(card)).not.toMatch(/crow\.direct/);
    const html = await (await get(object, '/')).text();
    expect(JSON.parse(/<script type="application\/json" id="crow-agent">([\s\S]*?)<\/script>/.exec(html)![1]!)).toEqual(card);
    expect((await get(object, '/defaults')).status).toBe(200);
    expect(await (await get(object, '/health')).json()).toMatchObject({ status: 'operational', open: 0 });
  }, 30_000);

  it('with an inbox in manual mode, the card names the seller and the intake key, the approval routes need their credential, and the alarm keeps polling (T-658)', async () => {
    const key = generatePrivateKey();
    const b = bundleFor((await startJobStub({ key: SECRETS.JOBS_API_KEY, readsUntilComplete: 1 }).then((s) => ((stub = s), s))).base, { config: { signingKey: 'standing', inbox: { approve: 'manual', approveAuth: { kind: 'bearer', env: 'INBOX_APPROVERS' } } } });
    const { object, storage } = await seller({ bundle: b, env: envFor({ HOLDBACK_KEY: key, INBOX_APPROVERS: 'approve-credential-worker-01' }) });
    const card = (await (await get(object, '/agent.json')).json()) as J;
    expect(card.seller).toBe(privateKeyToAccount(key).address.toLowerCase());
    expect(card.intake).toEqual({ encryptionPublicKey: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), scheme: 'x25519-xsalsa20poly1305' });
    expect((await get(object, '/requests')).status).toBe(401);
    expect((await get(object, '/requests', { authorization: 'Bearer approve-credential-worker-01' })).status).toBe(200);
    expect((await get(object, '/inbox')).headers.get('content-type')).toContain('text/html');
    expect(storage.alarm).not.toBeNull();
  }, 30_000);

  it('reads its inbox with fetch called as Workers allow, and a restart remembers each request it has answered (partner B Q15)', async () => {
    stub = await startJobStub({ key: SECRETS.JOBS_API_KEY, readsUntilComplete: 1 });
    const APPROVE = { authorization: 'Bearer approve-credential-worker-01' };
    const bundle = bundleFor(stub.base, { config: { signingKey: 'standing', inbox: { approve: 'manual', approveAuth: { kind: 'bearer', env: 'INBOX_APPROVERS' } } } });
    const env = envFor({ INBOX_APPROVERS: 'approve-credential-worker-01' });
    const { object, storage } = await seller({ bundle, env });
    const card = (await (await get(object, '/agent.json')).json()) as J;
    const buyer = agent('buyer-1'), d = (await (await fetch(`${world.info.operators[0]}/.well-known/holdback.json`)).json()) as J, domain = holdbackDomain(d.domain.chainId, d.domain.verifyingContract);
    const ask = async (): Promise<Hex> => {
      const proposal = { type: 'crow-proposal', buyer: buyer.address, buyerEncryptionPublicKey: buyer.encryptionPublicKey, offer: 'review', scope: SCOPE, terms: { price: { token: 'tUSD', amount: '2000000000' } } };
      const sealed = await sealProposal(new TextEncoder().encode(JSON.stringify(proposal)), card.intake.encryptionPublicKey);
      const m = { type: 'Request' as const, from: buyer.address, to: card.seller, sealed, nonce: generatePrivateKey(), expiresAt: new Date(Math.floor((await buyer.settlementNow()) / 1000) * 1000 + 3_600_000).toISOString().replace('.000Z', 'Z') } as Omit<InboxRequest, 'signature'>;
      const r = { ...m, signature: await signMessage(acct('buyer-1').privateKey as Hex, domain, m) } as InboxRequest;
      for (const api of world.info.operators) expect((await fetch(`${api}/v1/requests`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify(r) })).status).toBe(200);
      return requestId(domain, r) as Hex;
    };
    const statusIn = async (o: OwnSellerObject, id: Hex) => ((await (await get(o, '/requests', APPROVE)).json()) as J).items.find((x: J) => x.requestId === id)?.status as string | undefined;
    const declined = await ask(), waiting = await ask();
    await alarmsUntil(object, storage, 'both requests in the inbox', async () => (await statusIn(object, declined)) === 'pending' && (await statusIn(object, waiting)) === 'pending').catch((e: Error) => expect.fail(`${e.message}; the Worker said: ${logs.filter((l) => l.includes('inbox')).join(' | ').slice(0, 400)}`));
    expect((await object.fetch(new Request(`${BASE}/requests/${declined}/decline`, { method: 'POST', headers: APPROVE }))).status).toBe(200);
    await new Promise((r) => setTimeout(r, 20));

    const asked = stub.requests.length;
    const restarted = await seller({ storage, bundle, env });
    expect(await statusIn(restarted.object, declined)).toBe('declined');
    expect(await statusIn(restarted.object, waiting)).toBe('pending');
    for (let i = 0; i < 4; i++) await restarted.object.alarm();
    expect(await statusIn(restarted.object, declined)).toBe('declined');
    expect(stub.requests.length).toBe(asked);
  }, 60_000);

  it('the quote route takes the quote credential only, and nothing reaches the API without it', async () => {
    const { object } = await seller();
    expect((await quote(object, agent('buyer-1'), 'not-it')).status).toBe(401);
    expect(stub!.requests).toEqual([]);
  }, 30_000);
});

describe("a seller's own Worker (T-478): a deal", () => {
  it('a quote becomes an offer signed by a fresh deal key, and the alarm starts one job and delivers once', async () => {
    const { object, storage, env } = await seller();
    const buyer = agent('buyer-1');
    const q = await quote(object, buyer);
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    const id = q.body.commitmentId as Hex;
    const terms = await buyer.call('GET', `/v1/commitments/${id}/terms`);
    expect(terms.seller.toLowerCase()).not.toBe(privateKeyToAccount(env.HOLDBACK_KEY as Hex).address.toLowerCase());
    await fund(buyer, id);
    await alarmsUntil(object, storage, 'the delivery', async () => (await stageOf(storage, id)) === 'delivered');
    expect((await buyer.waitFor(id, ['Released', 'Refunded', 'Escalated'])).escrowState).toBe('Released');
    expect(stub!.runs()).toHaveLength(1);
    const stored = JSON.stringify([...(await storage.list({ prefix: '' })).entries()]);
    const shown = (await (await get(object, '/')).text()) + JSON.stringify(await (await get(object, '/health')).json());
    for (const secret of [...Object.values(SECRETS), env.HOLDBACK_KEY as string, (env.HOLDBACK_KEY as string).slice(2)]) {
      expect(stored).not.toContain(secret);
      expect(logs.join('\n')).not.toContain(secret);
      expect(shown).not.toContain(secret);
    }
    const exported = await get(object, '/export', await ownerHeaders(OWNER_KEY));
    expect(exported.status).toBe(200);
    const body = (await exported.json()) as J;
    expect(body.journal.deals[id].stage).toBe('delivered');
    for (const secret of [...Object.values(SECRETS), (env.HOLDBACK_KEY as string).slice(2)]) expect(JSON.stringify(body)).not.toContain(secret);
  }, 45_000);
});

describe("a seller's own Worker (crow#1328): the operators' answers, spoiled field by field", () => {
  const real = globalThis.fetch;
  let mark = { route: '', all: true, on: false };
  const seen = new Set<string>(), spoiled = new Set<string>();
  const note = (line: string) => void (line.startsWith('seen ') ? seen.add(line.slice(5)) : spoiled.add(line.slice(8).replace(/ \d+$/, '')));
  const routed = (input: string | URL | Request, init?: RequestInit) => (mark.on ? spoilingFetch(real, { route: mark.route, all: mark.all, note })(input, init) : real(input, init));
  const inWorker = async <T>(f: () => Promise<T>): Promise<T> => {
    mark.on = true;
    try {
      return await f();
    } finally {
      mark.on = false;
    }
  };
  async function deal(): Promise<{ shown: string; logs: string[] }> {
    const { object, storage } = await seller();
    const buyer = agent('buyer-1');
    const q = await inWorker(() => quote(object, buyer));
    let shown = JSON.stringify(q.body);
    if (q.status === 200) {
      const id = q.body.commitmentId as Hex;
      await fund(buyer, id).catch(() => undefined);
      await inWorker(() => alarmsUntil(object, storage, 'the delivery', async () => (await stageOf(storage, id)) === 'delivered', 4_000)).catch(() => undefined);
    }
    shown += await inWorker(async () => JSON.stringify(await (await get(object, '/health')).json()) + (await (await get(object, '/agent.json')).text()));
    return { shown, logs: [...logs] };
  }

  it('every route the Worker reads, spoiled in its values and its names, and no operator writes a line of its log or an answer to a buyer', async () => {
    vi.stubGlobal('fetch', routed);
    try {
      mark = { route: '', all: true, on: false };
      const honest = await deal();
      expect(problemsIn({ code: 0, out: honest.shown, err: honest.logs.join('\n') }, false)).toEqual([]);
      const routes = [...seen].sort();
      expect(routes.length).toBeGreaterThan(3);
      const found: string[] = [];
      const runOf = async (route: string, all: boolean) => {
        spoiled.clear();
        mark = { route, all, on: false };
        const r = await deal();
        const label = `${all ? 'all' : 'free'} ${route}`;
        for (const p of problemsIn({ code: 0, out: r.shown, err: r.logs.join('\n') }, false)) found.push(`${label}: ${p}`);
        if (r.shown.includes(MARK)) found.push(`${label}: an answer to the buyer carries the operator's words`);
        return new Set(spoiled);
      };
      const freely = await runOf('*', false);
      for (const route of routes) {
        if (!freely.has(route) && !(await runOf(route, false)).has(route)) found.push(`free ${route}: the spoiled route was not reached`);
        if (!(await runOf(route, true)).has(route)) found.push(`all ${route}: the spoiled route was not reached`);
      }
      expect(found.join("\n"), `${routes.length} routes: ${routes.join(", ")}`).toBe("");
    } finally {
      vi.unstubAllGlobals();
    }
  }, 600_000);
});

describe("a seller's own Worker (T-478): the day's cap", () => {
  it('counts offers in storage, so a restart of the object starts no new count', async () => {
    const b = bundleFor((await startJobStub({ key: SECRETS.JOBS_API_KEY, readsUntilComplete: 1 }).then((s) => ((stub = s), s))).base, { config: { quoteRateLimit: { overall: { requests: 2, windowSec: 86_400 } } } });
    const first = await seller({ bundle: b });
    expect((await quote(first.object, agent('buyer-1'))).status).toBe(200);
    expect((await quote(first.object, agent('buyer-2'), 'wrong')).status).toBe(401);
    const second = await seller({ bundle: b, storage: first.storage });
    expect((await quote(second.object, agent('buyer-2'))).status).toBe(200);
    const third = await seller({ bundle: b, storage: first.storage });
    const over = await quote(third.object, agent('buyer-1'));
    expect(over.status).toBe(429);
    expect(over.body.detail).toMatch(/at most 2 offers a UTC day/);
  }, 45_000);
});

describe("a seller's own Worker (T-478): the proof", () => {
  it("signs the owner's nonce with its own key, and answers 401 to a request the owner did not sign", async () => {
    const { object, env } = await seller();
    const nonce = 'c'.repeat(64);
    const time = Math.floor(Date.now() / 1000);
    const host = new URL(BASE).host;
    const signed = { 'x-crow-owner-time': String(time), 'x-crow-owner-signature': await OWNER.signMessage({ message: proofRequestMessage(host, time, nonce) }), 'x-crow-proof-nonce': nonce };
    const res = await get(object, '/proof', signed);
    expect(res.status).toBe(200);
    const body = (await res.json()) as J;
    const worker = privateKeyToAccount(env.HOLDBACK_KEY as Hex).address;
    expect(await verifyMessage({ address: worker, message: proofMessage(host, nonce), signature: body.signature })).toBe(true);
    expect((await get(object, '/proof', { ...signed, 'x-crow-proof-nonce': 'd'.repeat(64) })).status).toBe(401);
    expect((await get(object, '/proof', { 'x-crow-proof-nonce': nonce })).status).toBe(401);
  }, 30_000);
});

describe("a seller's own Worker (T-478): the export", () => {
  it('answers 401 with no signature, another key, an old time or a signature over another host', async () => {
    const { object } = await seller();
    expect((await get(object, '/export')).status).toBe(401);
    expect((await get(object, '/export', await ownerHeaders(generatePrivateKey()))).status).toBe(401);
    expect((await get(object, '/export', await ownerHeaders(OWNER_KEY, Math.floor(Date.now() / 1000) - 301))).status).toBe(401);
    expect((await get(object, '/export', await ownerHeaders(OWNER_KEY, Math.floor(Date.now() / 1000), 'other.workers.dev'))).status).toBe(401);
    expect((await get(object, '/export', await ownerHeaders(OWNER_KEY))).status).toBe(200);
  }, 30_000);
});

describe("a seller's own Worker (T-478): the address is the party's own", () => {
  it('takes https at the root of a host, or this machine over http, and refuses a path, plain http or a Crow zone', () => {
    expect(baseOf('https://reviews.example.com/').host).toBe('reviews.example.com');
    expect(baseOf('http://127.0.0.1:8787/').port).toBe('8787');
    for (const bad of ['http://reviews.example.com/', 'https://example.com/agents/x', 'https://crow.direct/', 'https://seller.crow.direct/', 'https://x.escrow.stream/', 'nope']) expect(() => baseOf(bad), bad).toThrow();
  });

  it('the Worker in front passes on only requests to its own host', async () => {
    const setup = setupOf(bundleFor('https://api.example.com/'));
    const reached: string[] = [];
    const env = { ...envFor(), SELLER: { idFromName: (n: string) => n, get: () => ({ fetch: async (r: Request) => (reached.push(r.url), new Response('ok')) }) } } as Env;
    const w = workerFor(setup);
    expect((await w.fetch(new Request(`${BASE}/agent.json`), env)).status).toBe(200);
    expect((await w.fetch(new Request('https://preview-1234.reviews.party-example.workers.dev/agent.json'), env)).status).toBe(404);
    expect((await w.fetch(new Request(`${BASE}/agent.json`), { ...env, SELLER_URL: 'https://crow.direct/' })).status).toBe(503);
    expect(reached).toEqual([`${BASE}/agent.json`]);
  });

  it('refuses a bundle with no owner, a field it does not take, or a seller the hosted check refuses', () => {
    const b = bundleFor('https://api.example.com/');
    expect(setupOf({ ...b, owner: 'me' }).bundleError).toMatch(/owner/);
    expect(setupOf({ ...b, extra: 1 }).bundleError).toMatch(/does not take/);
    expect(setupOf({ ...b, seller: { ...(b.seller as J), config: { ...(b.seller as J).config, port: 8791 } } }).bundleError).toMatch(/config\.port/);
    expect(setupOf(b).seller?.slug).toBe('reviews');
  });

  it('a refused seller still answers /export to the owner, so leave can take the journal and remove the Worker', async () => {
    const b = bundleFor('https://api.example.com/');
    const setup = setupOf({ ...b, seller: { ...(b.seller as J), slug: 'shop-' } });
    expect(setup.seller).toBeUndefined();
    expect(setup.owner).toBe(OWNER.address);
    const object = new OwnSellerObject({ storage: new FakeStorage() }, envFor(), setup);
    expect((await get(object, '/agent.json')).status).toBe(503);
    expect((await get(object, '/export', await ownerHeaders(OWNER_KEY))).status).toBe(200);
    expect((await get(object, '/export')).status).toBe(401);
    const env = { ...envFor(), SELLER: { idFromName: (n: string) => n, get: () => ({ fetch: async () => new Response('ok') }) } } as Env;
    expect((await workerFor(setup).fetch(new Request(`${BASE}/export`), env)).status).toBe(200);
    expect((await workerFor(setup).fetch(new Request(`${BASE}/quote`), env)).status).toBe(503);
  });
});
