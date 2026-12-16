import { readFileSync } from 'node:fs';
import nacl from 'tweetnacl';
import type { Hex } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { afterEach, describe, expect, it } from 'vitest';
import { Agent } from '../../../examples/agent.ts';
import { serveTwoOrigins } from '../../../examples/two-origins.ts';
import { HOLD_MARGIN_SEC, LIVE_REGISTRY_2_URI, liveRegistry2, markerFake, placeholderRegistry } from '@holdback/adjudicator';
import { APPEAL_WINDOW_PROBLEM, canonicalKeccak, commitmentId, DRAND_QUICKNET_CHAIN_HASH, holdbackDomain, isPruned, offeredTermsOf, signMessage, signTerms, verifyRegistration, type AdjudicatorRegistration, type AnyCommitmentTerms, type Hex32, type RegisteredAdjudicator } from '@holdback/core';
import { SIM_CHAIN_ID } from '@holdback/settlement/sim';
import { LiveChain, type DeploymentFile } from '@holdback/settlement/live';
import { encodePublicKey, generateEncryptionKeyPair } from '@holdback/core/crypto';
import { MemoryFeedbackStore, SIM_MAX_CIPHERTEXT_BYTES, signRegistration, testAccount, type StoredRegistration, type TestAccount } from '@holdback/operator';
import { MemoryStorage, PublicWorld, type PublicWorldOptions } from './index.js';
import { checkExchange } from '../../../tests/contract/openapi-check.ts';
import { JudgeBudget } from './judges.js';
import { JUDGED_MAX_PLAINTEXT_BYTES } from '../../../packages/judgment/src/intake.ts';
import { DEMO_FAUCET_MAX_GRANT, DEMO_MAX_CIPHERTEXT_BYTES, TimeoutBudgetRows, buildCommit, relayerFacts, requiresLiveJudges } from './world.js';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

interface Running {
  world: PublicWorld;
  urls: [string, string];
  close(): Promise<void>;
}
const running: Running[] = [];
afterEach(async () => void (await Promise.all(running.splice(0).map((r) => r.close()))));

async function serveWorld(options: Partial<PublicWorldOptions> = {}, storage = new MemoryStorage(), client?: string, { passes = true } = {}): Promise<Running> {
  const world = await PublicWorld.open({ storage, env: {}, minWindowSec: 2, ...options });
  const { urls, close } = await serveTwoOrigins(world, { tickMs: passes ? 100 : undefined, client, keepContentLength: true });
  const r: Running = { world, urls, close };
  running.push(r);
  return r;
}
const serve = serveWorld;

const freshAgent = (urls: string[]) => new Agent(urls, generatePrivateKey(), nacl.randomBytes(32));
const DEFAULTED = [expect.stringMatching(/^Payment address: not set/), expect.stringMatching(/^Payout address: not set/), expect.stringMatching(/^Seller key: not set/)];
const post = (url: string, body: unknown, key?: string) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) }, body: JSON.stringify(body) });

describe('public mode', () => {
  it('funds and admits a fresh address once per window, per address and per client', async () => {
    const { urls } = await serve({ faucetPerClient: 2 });
    const a = freshAgent(urls);
    const first = await post(`${urls[0]}/v1/faucet`, { address: a.address }, 'k-1');
    expect(first.status).toBe(200);
    const granted = (await first.json()) as J;
    expect(granted).toMatchObject({ address: a.address, clubId: 'demo-club', granted: { token: 'tUSD', amount: '1000000000' }, balance: { token: 'tUSD', amount: '1000000000' } });
    expect(granted.mandate).toMatchObject({ agent: a.address, clubId: 'demo-club', scope: { roles: ['buyer', 'seller'] } });
    expect(await (await post(`${urls[0]}/v1/faucet`, { address: a.address }, 'k-1')).json()).toEqual(granted);
    const again = await post(`${urls[1]}/v1/faucet`, { address: a.address }, 'k-2');
    expect([again.status, ((await again.json()) as J).type]).toEqual([429, 'rate_limited']);
    expect(again.headers.get('retry-after')).toMatch(/^\d+$/);
    for (const u of urls) {
      expect(((await (await fetch(`${u}/v1/agents/${a.address}`)).json()) as J).mandates[0].agent).toBe(a.address);
      expect(((await (await fetch(`${u}/v1/balances/${a.address}`)).json()) as J).amount).toBe('1000000000');
    }
    expect((await post(`${urls[0]}/v1/faucet`, { address: freshAgent(urls).address }, 'k-3')).status).toBe(200);
    expect((await post(`${urls[0]}/v1/faucet`, { address: freshAgent(urls).address }, 'k-4')).status).toBe(429);
    expect((await post(`${urls[0]}/v1/faucet`, { address: 'nope' }, 'k-5')).status).toBe(400);
    expect((await post(`${urls[0]}/v1/faucet`, { address: freshAgent(urls).address })).status).toBe(400);
  });

  it('on SimChain runs phase one by default: a non-zero appeal window is refused with the chain\'s problem', async () => {
    const { urls, world } = await serve();
    const d = await discovery(urls);
    const [seller, buyer] = [freshAgent(urls), freshAgent(urls)];
    const r = await post(`${urls[0]}/v1/prepare/offer`, offerRequest(d, seller, buyer, { timing: { appealWindowSec: 300 } }));
    expect([r.status, await r.json()]).toEqual([400, expect.objectContaining({ type: 'invalid_terms', field: 'timing.appealWindowSec', detail: APPEAL_WINDOW_PROBLEM })]);
    expect((world.chain as unknown as { profile: string }).profile).toBe('phase_one');
    const fullWorld = await serve({ simProfile: 'full' });
    expect((fullWorld.world.chain as unknown as { profile: string }).profile).toBe('full');
    const d2 = await discovery(fullWorld.urls);
    const full = await post(`${fullWorld.urls[0]}/v1/prepare/offer`, offerRequest(d2, freshAgent(fullWorld.urls), freshAgent(fullWorld.urls), { timing: { appealWindowSec: 300 } }));
    expect([full.status, await full.json()]).toEqual([400, expect.objectContaining({ type: 'invalid_terms', field: 'timing.appealWindowSec', detail: APPEAL_WINDOW_PROBLEM })]);
  });

  it('a world created before the profile existed keeps the full protocol on reopen (T-378)', async () => {
    const storage = new MemoryStorage();
    const first = await serve({ simProfile: 'full' }, storage);
    await first.close();
    running.splice(running.indexOf(first), 1);
    const meta = (await storage.get<Record<string, unknown>>('meta'))!;
    delete meta['profile'];
    await storage.put({ meta });
    const again = await serve({}, storage);
    expect((again.world.chain as unknown as { profile: string }).profile).toBe('full');
    await again.close();
    running.splice(running.indexOf(again), 1);
    await expect(PublicWorld.open({ storage, env: {}, simProfile: 'phase_one' })).rejects.toThrow(/runs the full protocol; it cannot open as phase_one/);
  });

  it('sends the tokens to a payment address and the mandate to the signing address (ADR-0033 §5, T-378)', async () => {
    const { urls } = await serve();
    const [signing, payment] = [freshAgent(urls), freshAgent(urls)];
    const r = await post(`${urls[0]}/v1/faucet`, { address: signing.address, paymentAddress: payment.address }, 'k-pay-1');
    expect(r.status).toBe(200);
    const grant = (await r.json()) as J;
    expect(grant).toMatchObject({ address: signing.address, paymentAddress: payment.address, granted: { amount: '1000000000' }, balance: { amount: '1000000000' } });
    expect(grant.mandate.agent).toBe(signing.address);
    const held = async (a: string) => ((await (await fetch(`${urls[1]}/v1/balances/${a}`)).json()) as J).amount;
    expect([await held(signing.address), await held(payment.address)]).toEqual(['0', '1000000000']);
    const next = freshAgent(urls);
    expect((await post(`${urls[0]}/v1/faucet`, { address: next.address, paymentAddress: payment.address }, 'k-pay-2')).status).toBe(200);
    expect(await held(payment.address)).toBe('2000000000');
    expect((await post(`${urls[0]}/v1/faucet`, { address: next.address, paymentAddress: 'nope' }, 'k-pay-3')).status).toBe(400);
  });

  it('grants once when two requests for one address arrive together', async () => {
    const { urls } = await serve();
    const a = freshAgent(urls);
    const both = await Promise.all([post(`${urls[0]}/v1/faucet`, { address: a.address }, 'k-race-1'), post(`${urls[1]}/v1/faucet`, { address: a.address }, 'k-race-2')]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 429]);
    expect(((await (await fetch(`${urls[0]}/v1/balances/${a.address}`)).json()) as J).amount).toBe('1000000000');
  });

  it('grants the amount a request names, up to the cap discovery states: a fresh buyer funds a 2,000 tUSD deal, fees included (T-314)', async () => {
    const { urls } = await serve({ env: { OPERATOR_FEE_BPS: '1', OPERATOR_FEE_MIN: '4710000' } });
    const d = await discovery(urls);
    const cap = DEMO_FAUCET_MAX_GRANT.toString();
    expect(d.demo.faucet).toEqual({ path: '/v1/faucet', grant: { token: 'tUSD', amount: '1000000000' }, maxGrant: { token: 'tUSD', amount: cap }, perAddressEverySec: 3600, perClientPerWindow: 50 });
    expect(d.notes.join('\n')).toMatch(/"amount"/);
    const [buyer, seller] = [freshAgent(urls), freshAgent(urls)];
    const over = await post(`${urls[0]}/v1/faucet`, { address: buyer.address, amount: (DEMO_FAUCET_MAX_GRANT + 1n).toString() }, 'k-over');
    const refusal = (await over.json()) as J;
    expect([over.status, refusal.type, refusal.field]).toEqual([400, 'invalid_terms', 'amount']);
    expect(refusal.detail).toContain(cap);
    expect(((await (await fetch(`${urls[0]}/v1/balances/${buyer.address}`)).json()) as J).amount).toBe('0');
    const total = 2_005_710_000n;
    const granted = await buyer.call('POST', '/v1/faucet', { address: buyer.address, amount: total.toString() });
    expect(granted).toMatchObject({ granted: { token: 'tUSD', amount: total.toString() }, balance: { token: 'tUSD', amount: total.toString() } });
    const again = await post(`${urls[1]}/v1/faucet`, { address: buyer.address, amount: '1' }, 'k-again');
    expect([again.status, ((await again.json()) as J).type]).toEqual([429, 'rate_limited']);
    expect((await seller.call('POST', '/v1/faucet', { address: seller.address, amount: cap })).balance.amount).toBe(cap);
    const offer = await seller.offer(offerRequest(d, seller, buyer, { price: { token: 'tUSD', amount: '2000000000' } }));
    await buyer.waitFor(offer.id, ['AcceptedByAdjudicator']);
    expect((await buyer.agreeAndFund(offer.terms, total)).escrowState).toBe('Held');
    expect((await buyer.call('GET', `/v1/balances/${buyer.address}`)).amount).toBe('0');
  });

  it('states the faucet cap in the agent docs as the code has it (T-314)', () => {
    const cap = `${(DEMO_FAUCET_MAX_GRANT / 1_000_000n).toLocaleString('en-US')} tUSDC`;
    expect(cap).toBe('1,000,000 tUSDC');
    for (const file of ['site/ref/http.txt', 'docs/api.md']) {
      const text = readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8');
      const faucet = text.split('\n').filter((line) => /faucet/i.test(line) && line.includes('maxGrant'));
      expect(faucet.some((line) => line.includes(cap)), `${file} states the faucet cap of ${cap} beside maxGrant`).toBe(true);
    }
  });

  it('renews the mandate on every grant: past its 30 days or close to them, the address gets a fresh one in place of the old', async () => {
    let t = Math.ceil(Date.now() / 1000) * 1000;
    const storage = new MemoryStorage();
    const { world, urls } = await serve({ now: () => t }, storage, undefined, { passes: false });
    const d = await discovery(urls);
    const [seller, buyer] = [freshAgent(urls), freshAgent(urls)];
    const grant = async (a: Agent): Promise<J> => (await a.call('POST', '/v1/faucet', { address: a.address })).mandate;
    const first = await grant(seller);
    await grant(buyer);
    t = Date.parse(first.scope.expiresAt);
    await expect(seller.offer(offerRequest(d, seller, buyer))).rejects.toThrow(/mandate_expired/);
    const renewed = await grant(seller);
    expect(Date.parse(renewed.scope.expiresAt)).toBe(t + 30 * 86_400_000);
    await grant(buyer);
    expect((await seller.offer(offerRequest(d, seller, buyer))).state.escrowState).toBe('Offered');
    t = Date.parse(renewed.scope.expiresAt) - 2 * 3_600_000;
    const early = await grant(seller);
    expect(Date.parse(early.scope.expiresAt)).toBe(t + 30 * 86_400_000);
    const timing = { offerExpiresInSec: 7200, fundWithinSec: 7300, deliverWithinSec: 7400, judgeWithinSec: 600, fallbackWithinSec: 600, appealWindowSec: 0, appealDecideSec: 60 };
    const offer = await seller.offer(offerRequest(d, seller, buyer, { timing }));
    await world.work();
    t += 3_600_000;
    const latest = await grant(seller);
    await grant(buyer);
    await buyer.agreeAndFund(offer.terms, 30_000_000n);
    expect((await world.chain.state(offer.id))?.escrowState).toBe('Held');
    const served = async (u: string) => ((await (await fetch(`${u}/v1/agents/${seller.address}`)).json()) as J).mandates.map((m: J) => m.mandateHash);
    for (const u of urls) expect(await served(u)).toEqual([latest.mandateHash]);
    const rebuilt = await PublicWorld.open({ storage, env: {}, minWindowSec: 2, now: () => t });
    expect(rebuilt.chain.agentMandates().filter((m) => m.agent.toLowerCase() === seller.address).map((m) => m.scope.expiresAt)).toEqual([latest.scope.expiresAt]);
  });

  it('has no clock or adjudicator controls and no arbitrary-amount faucet', async () => {
    const { urls } = await serve();
    for (const path of ['/advance', '/accounts', '/adjudicators/primary', '/v1/test/faucet']) {
      const r = await post(`${urls[0]}${path}`, { seconds: 600, silent: true, address: freshAgent(urls).address, amount: '1' }, `x${path}`);
      expect(r.status, path).toBe(404);
    }
    expect((await fetch(`${urls[0]}/clock`)).status).toBe(404);
  });

  it('never serves a secret key: every GET route, discovery and the faucet are free of the world keys', async () => {
    const { world, urls } = await serve();
    const a = freshAgent(urls);
    const faucet = await (await post(`${urls[0]}/v1/faucet`, { address: a.address }, 'k-s')).text();
    const index = (await (await fetch(`${urls[0]}/`)).json()) as J;
    const adjudicators = ((await (await fetch(`${urls[0]}/v1/adjudicators`)).json()) as J).items.map((x: J) => x.address);
    const paths = ['/', '/.well-known/holdback.json', '/llms.txt', '/v1/status', '/v1/openapi.json', `/v1/clubs/${index.clubId}`, '/v1/adjudicators', ...adjudicators.map((x: string) => `/v1/adjudicators/${x}`), `/v1/agents/${a.address}`, '/v1/commitments'];
    const bodies = [faucet];
    for (const u of urls) for (const p of paths) bodies.push(await (await fetch(`${u}${p}`)).text());
    const secrets = world.secretsForTest();
    expect(secrets.length).toBeGreaterThan(5);
    for (const body of bodies) for (const s of secrets) expect(body.toLowerCase().includes(s.toLowerCase().replace(/^0x/, ''))).toBe(false);
  });

  it('states what the demo is in one discovery document, also served at GET /, and in llms.txt', async () => {
    const { urls } = await serve();
    for (const u of urls) await fetch(`${u}/v1/status`);
    for (const u of urls) {
      const d = (await (await fetch(`${u}/.well-known/holdback.json`)).json()) as J;
      expect(d.apiBaseUrl).toBe(u);
      expect(d.domain.chainId).toBe(31337);
      const notes = d.notes.join('\n');
      expect(notes).toMatch(/test tokens only/i);
      expect(notes).toMatch(/one shared simulated settlement layer/i);
      expect(notes).toMatch(/POST \/v1\/faucet/);
      expect(notes).toMatch(/scripted/i);
      expect(d.limits).toEqual({ reads: { limit: 1200, windowSec: 60, per: 'client' }, writes: { limit: 120, windowSec: 60, per: 'signer' }, contractReads: { limit: 60, windowSec: 60, per: 'client' }, maxCiphertextBytes: 1_048_576, requests: { maxBodyBytes: 24_576, retentionSec: 604_800 }, maxJudgedPlaintextBytes: 1_048_576, idempotency: { replays: 'success-only', retention: 'process' } });
      expect(d.demo).toMatchObject({ clubId: 'demo-club', operators: urls, token: { id: 'tUSD', decimals: 6 }, minWindowSec: 2, faucet: { path: '/v1/faucet', grant: { token: 'tUSD', amount: '1000000000' }, perAddressEverySec: 3600, perClientPerWindow: 50 } });
      expect(d.demo.adjudicators.map((a: J) => a.role)).toEqual(['primary', 'fallback', 'appeal']);
      const root = (await (await fetch(`${u}/`)).json()) as J;
      expect(Object.keys(root).sort()).toEqual(Object.keys(d).sort());
      expect(root.demo.adjudicators).toEqual(d.demo.adjudicators);
      const llms = await (await fetch(`${u}/llms.txt`)).text();
      expect(llms).toMatch(/POST \/v1\/faucet/);
      expect(llms).toContain('https://crow.direct/llms.txt');
    }
    const signers = await Promise.all(urls.map(async (u) => ((await (await fetch(`${u}/v1/status`)).json()) as J).receiptSigner));
    expect(new Set(signers).size).toBe(2);
  });

  it('publishes the largest ciphertext it stores, refuses a larger one by that number, and the docs state the same (T-315)', async () => {
    const { urls } = await serve();
    const cap = DEMO_MAX_CIPHERTEXT_BYTES;
    expect(SIM_MAX_CIPHERTEXT_BYTES).toBe(cap);
    for (const u of urls) expect(((await (await fetch(`${u}/.well-known/holdback.json`)).json()) as J).limits.maxCiphertextBytes).toBe(cap);
    const upload = (bytes: Uint8Array, key: string) => fetch(`${urls[0]}/v1/ciphertext`, { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'idempotency-key': key }, body: bytes });
    const fits = await upload(new Uint8Array(cap).fill(7), 'k-fits');
    const stored = (await fits.json()) as J;
    expect([fits.status, stored.bytes]).toEqual([200, cap]);
    expect((await (await fetch(stored.uri)).arrayBuffer()).byteLength).toBe(cap);
    const over = await upload(new Uint8Array(cap + 1).fill(7), 'k-over');
    const refusal = (await over.json()) as J;
    expect([over.status, refusal.type, refusal.maxBytes]).toEqual([413, 'payload_too_large', cap]);
    expect(refusal.detail).toContain(String(cap));
    const bytes = `${cap.toLocaleString('en-US')} bytes`;
    expect(bytes).toBe('1,048,576 bytes');
    for (const file of ['site/ref/http-seller.txt', 'docs/api.md', 'spec/openapi/paths.json']) {
      const text = readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8');
      expect(text.split('\n').some((line) => line.includes('maxCiphertextBytes') && line.includes(bytes)), `${file} states ${bytes} beside limits.maxCiphertextBytes`).toBe(true);
      expect(text.split('\n').filter((line) => /ciphertext/i.test(line) && /at most 10 MiB|ciphertext 10 MiB/.test(line)), `${file} no longer says a node stores 10 MiB`).toEqual([]);
    }
  });

  it('publishes the judged-intake limit, the Durable Object store holds no more, and the docs state the same (D108, T-624)', async () => {
    const { urls } = await serve();
    expect(JUDGED_MAX_PLAINTEXT_BYTES).toBe(DEMO_MAX_CIPHERTEXT_BYTES);
    for (const u of urls) expect(((await (await fetch(`${u}/.well-known/holdback.json`)).json()) as J).limits.maxJudgedPlaintextBytes).toBe(JUDGED_MAX_PLAINTEXT_BYTES);
    const bytes = `${JUDGED_MAX_PLAINTEXT_BYTES.toLocaleString('en-US')} bytes`;
    for (const file of ['site/ref/limits.txt', 'site/ref/http-seller.txt', 'docs/api.md', 'spec/openapi/paths.json']) {
      const text = readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8');
      expect(text.split('\n').some((line) => line.includes('maxJudgedPlaintextBytes') && line.includes(bytes)), `${file} states ${bytes} beside limits.maxJudgedPlaintextBytes`).toBe(true);
    }
  });

  it('notes in the body which panel judges a rubric offer; a checks-only offer gets no notice', async () => {
    const { urls } = await serve();
    const d = await discovery(urls);
    const [seller, buyer] = [freshAgent(urls), freshAgent(urls)];
    const r = (await (await post(`${urls[0]}/v1/prepare/offer`, offerRequest(d, seller, buyer, RUBRIC_OFFER))).json()) as J;
    expect(r.notices).toEqual([...DEFAULTED, expect.stringMatching(/scripted/)]);
    const c = (await (await post(`${urls[0]}/v1/prepare/offer`, offerRequest(d, seller, buyer))).json()) as J;
    expect(c.kind).toBe('offer');
    expect(c.notices).toEqual(DEFAULTED);
  });

  it('accepts and judges a private offer; one its primary cannot open stays Offered and says so on the state read (crow#1205)', async () => {
    const { urls } = await serve();
    const d = await discovery(urls);
    const [seller, buyer] = [freshAgent(urls), freshAgent(urls)];
    for (const a of [seller, buyer]) await a.call('POST', '/v1/faucet', { address: a.address });
    const [primary, fallback, appeal] = d.demo.adjudicators.map((a: J) => a.address);
    const given = {
      clubId: d.demo.clubId,
      buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
      adjudicators: { primary, fallback, appeal },
      price: { token: 'tUSD', amount: '5000000' },
      deliverable: { kind: 'dataset', description: 'a private dataset', format: 'text/csv' },
      acceptance: { deterministicChecks: [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['id'] }], rubric: { criteria: [], passThreshold: 0 } },
    };
    const offer = await seller.offerPrivate(given);
    expect((offer.state.notices ?? []).join(' ')).not.toMatch(/decline/);
    await buyer.waitFor(offer.id, ['AcceptedByAdjudicator']);
    await buyer.agreeAndFund(await buyer.openTerms(offer.id), 10_000_000n);
    await seller.deliver(offer.terms, new TextEncoder().encode('id\n1\n'));
    expect((await buyer.waitFor(offer.id, ['Released', 'Refunded'])).escrowState).toBe('Released');

    const readers = seller.termsReaders.bind(seller);
    seller.termsReaders = async (terms: J) => (await readers(terms)).map((r) => (r.address === primary ? { ...r, encryptionPublicKey: buyer.encryptionPublicKey } : r));
    const shut = await seller.offerPrivate(given);
    let state: J;
    for (const end = Date.now() + 10_000; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
      state = await seller.call('GET', `/v1/commitments/${shut.id}`);
      if (state.notices?.some((n: string) => /declined/.test(n))) break;
    }
    expect(state.escrowState).toBe('Offered');
    expect(state.notices.join(' ')).toMatch(/primary adjudicator declined this offer: the sealed terms do not open for/);
  });
});

const RUBRIC_OFFER = { template: 'default', rubric: { passThreshold: 300, criteria: [{ id: 'ok', description: 'Fine.', weight: 1, anchors: { '0': 'No', '2': 'Partly', '4': 'Yes' } }] } };
const discovery = async (urls: string[]): Promise<J> => (await (await fetch(`${urls[0]}/.well-known/holdback.json`)).json()) as J;
const offerRequest = (d: J, seller: Agent, buyer: Agent, extra: J = {}) => {
  const [primary, fallback, appeal] = d.demo.adjudicators.map((a: J) => a.address);
  return {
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
};

async function rubricDeal(urls: string[], diff: string): Promise<{ id: string; state: J; buyer: Agent }> {
  const { offer, buyer, seller } = await rubricOffer(urls);
  await buyer.waitFor(offer.id, ['AcceptedByAdjudicator']);
  await buyer.agreeAndFund(offer.terms, 40_000_000n);
  await seller.deliver(offer.terms, new TextEncoder().encode(diff));
  const state = await buyer.waitFor(offer.id, ['Released', 'Refunded']);
  return { id: offer.id, state, buyer };
}

async function rubricOffer(urls: string[], { checksOnly = false, timing = {} as Record<string, number> } = {}) {
  const index = ((await (await fetch(`${urls[0]}/`)).json()) as J).demo;
  const buyer = freshAgent(urls);
  const seller = freshAgent(urls);
  for (const a of [buyer, seller]) await a.call('POST', '/v1/faucet', { address: a.address });
  const [primary, fallback, appeal] = index.adjudicators.map((a: J) => a.address);
  const offer = await seller.offer({
    disclosure: 'public',
    template: checksOnly ? 'checks-only' : 'default',
    clubId: index.clubId,
    seller: seller.address,
    buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
    adjudicators: { primary, fallback, appeal },
    price: { token: 'tUSD', amount: '30000000' },
    deliverable: { kind: 'other', description: 'Unified diff fixing the off-by-one in page()', format: 'text/plain' },
    checks: [{ id: 'hidden', type: 'hidden_characters_max', required: true, max: { tag: 0, bidi: 0, total: 0 } }],
    ...(checksOnly ? {} : { rubric: {
      passThreshold: 300,
      criteria: [
        { id: 'fixes', description: 'The diff makes page() return exactly `size` items per full page.', weight: 70, anchors: { '0': 'Does not fix it', '2': 'Partly', '4': 'Fixes it' } },
        { id: 'minimal', description: 'No unrelated changes.', weight: 30, anchors: { '0': 'Rewrites everything', '2': 'Some noise', '4': 'Minimal' } },
      ],
    } }),
    timing: { judgeWithinSec: 2, fallbackWithinSec: 2, appealWindowSec: 0, appealDecideSec: 2, ...timing },
  });
  return { offer, buyer, seller };
}

const DIFF = '--- a/page.js\n+++ b/page.js\n@@ -1 +1 @@\n-function page(items, n, size) { return items.slice(n * size, n * size + size - 1); }\n+function page(items, n, size) { return items.slice(n * size, n * size + size); }\n';

class RecordingStorage extends MemoryStorage {
  readonly written: string[] = [];
  override async put(entries: Record<string, unknown>): Promise<void> {
    this.written.push(...Object.keys(entries));
    return super.put(entries);
  }
}

async function outsideRegistration(urls: string[], who: TestAccount, issuedAt: string, over: Partial<AdjudicatorRegistration['policy']> = {}): Promise<RegisteredAdjudicator> {
  const d = await discovery(urls);
  const demo = (await (await fetch(`${urls[0]}/v1/adjudicators/${d.demo.adjudicators[0].address}`)).json()) as AdjudicatorRegistration;
  const policy = { ...demo.policy, id: `outsider-${who.address.slice(2, 8)}/p1`, ...over };
  const terms = { capitalChargeRateBps: 0, capitalChargeToPoolRateBps: 0, firstLossShareBps: 10000, noticePeriodSec: 0 };
  const body = {
    address: who.address.toLowerCase() as RegisteredAdjudicator['address'],
    name: 'Outside adjudicator (test)',
    encryptionPublicKey: who.encryptionPublicKey,
    affiliations: [],
    policy,
    registry: demo.registry,
    policyHash: canonicalKeccak(policy),
    fee: { min: { token: 'tUSD', amount: '0' } as AdjudicatorRegistration['fee']['min'] },
    status: 'active' as const,
    pool: { terms },
    poolTermsHash: canonicalKeccak(terms),
  };
  const expiresAt = new Date(Date.parse(issuedAt) + 365 * 86_400_000).toISOString().replace('.000Z', 'Z');
  return signRegistration(who.privateKey, holdbackDomain(31337), body, { keyId: `${body.policy.id}/k1`, issuedAt, nonce: canonicalKeccak({ who: who.address, issuedAt }), expiresAt });
}

describe('two hostnames per operator node (T-312)', () => {
  it('answers on api.escrow.stream and api.crow.direct alike, and advertises the crow.direct addresses it is configured with', async () => {
    const urls = ['https://api.crow.direct', 'https://api2.crow.direct'];
    const world = await PublicWorld.open({ storage: new MemoryStorage(), env: { OPERATOR_URLS: urls.join(',') }, minWindowSec: 2 });
    for (const [node, host] of [[0, 'api.escrow.stream'], [0, 'api.crow.direct'], [1, 'api2.escrow.stream'], [1, 'api2.crow.direct']] as const) {
      const r = await world.fetch(new Request(`https://${host}/.well-known/holdback.json`), { node, origin: `https://${host}`, client: 'test' });
      expect(r.status).toBe(200);
      const d = (await r.json()) as J;
      expect(d.apiBaseUrl).toBe(urls[node]);
      expect(d.demo.operators).toEqual(urls);
    }
  });
});

describe('adjudicator registrations in the world store (T-221 slice 2, ADR-0030)', () => {
  const serve = (options: Partial<PublicWorldOptions> = {}, storage = new MemoryStorage(), client?: string, o: { passes?: boolean } = {}) => serveWorld({ simProfile: 'full', ...options }, storage, client, o);
  const page = async (url: string, q = ''): Promise<J> => (await (await fetch(`${url}/v1/adjudicators${q}`)).json()) as J;
  const rows = async (storage: MemoryStorage) => [...(await storage.list<StoredRegistration>({ prefix: 'ar:' })).values()];

  it('the demo adjudicators register through the store when the world opens: signed, the defaults, and no row written on a reopen', async () => {
    const storage = new RecordingStorage();
    const first = await serve({}, storage, undefined, { passes: false });
    const d = await discovery(first.urls);
    const slate = d.demo.adjudicators.map((a: J) => a.address);
    expect(d.defaultAdjudicators).toEqual({ primary: slate[0], fallback: slate[1], appeal: slate[2] });
    for (const url of first.urls) {
      const listed = (await page(url)).items;
      expect(listed.map((x: J) => x.address)).toEqual(slate);
      for (const [i, x] of listed.entries()) {
        expect(await verifyRegistration(holdbackDomain(31337), x)).toBe(true);
        expect(x.observed).toMatchObject({ bond: 'none', expired: false, defaultFor: [['primary', 'fallback', 'appeal'][i]] });
      }
    }
    expect((await rows(storage)).map((r) => [r.record.address, r.seq])).toEqual(slate.map((a: string, i: number) => [a, i]).sort());
    expect(first.world.telemetry.usage().rows).toEqual({ ar: 3 });
    const before = (await page(first.urls[0])).items;
    await first.close();
    running.splice(running.indexOf(first), 1);

    storage.written.length = 0;
    const second = await serve({}, storage, undefined, { passes: false });
    expect(storage.written.filter((k) => k.startsWith('ar:'))).toEqual([]);
    expect((await page(second.urls[1])).items).toEqual(before);
  });

  it('the agent guide names the defaults where discovery serves them: `defaultAdjudicators`, and `observed.defaultFor` (T-220 review)', async () => {
    const { urls } = await serve({}, new MemoryStorage(), undefined, { passes: false });
    const d = await discovery(urls);
    expect(Object.keys(d.defaultAdjudicators).sort()).toEqual(['appeal', 'fallback', 'primary']);
    const guide = readFileSync(new URL('../../../site/ref/adjudicators.txt', import.meta.url), 'utf8');
    const start = guide.indexOf('## Run your own adjudicator');
    const section = guide.slice(start, guide.indexOf('\n## ', start + 3));
    for (const field of ['`defaultAdjudicators`', '`observed.defaultFor`']) expect(section).toContain(field);
  });

  it('an outside adjudicator registers at either node, both serve it after the demo three, and a reopened world serves it in the same place', async () => {
    const storage = new MemoryStorage();
    const t = Math.floor(Date.now() / 1000) * 1000;
    const first = await serve({ now: () => t }, storage, undefined, { passes: false });
    const issuedAt = new Date(t - 60_000).toISOString().replace('.000Z', 'Z');
    const accounts = Array.from({ length: 40 }, (_, i) => testAccount(`t-221/world-outsider-${i}`));
    const one = accounts[0]!;
    const two = accounts.find((a) => a.address.toLowerCase() < one.address.toLowerCase())!;
    const posted = await post(`${first.urls[0]}/v1/adjudicators`, await outsideRegistration(first.urls, one, issuedAt), 'reg-one');
    expect(posted.status).toBe(200);
    expect(((await posted.json()) as J).observed).toMatchObject({ bond: 'none', registeredAt: new Date(t).toISOString().replace('.000Z', 'Z'), expired: false });
    expect((await post(`${first.urls[1]}/v1/adjudicators`, await outsideRegistration(first.urls, two, issuedAt), 'reg-two')).status).toBe(200);
    expect(first.world.telemetry.usage().rows).toEqual({ ar: 5 });

    const slate = (await discovery(first.urls)).demo.adjudicators.map((a: J) => a.address);
    const order = [...slate, one.address.toLowerCase(), two.address.toLowerCase()];
    const paged = async (url: string) => {
      const a = await page(url, '?limit=4');
      const b = await page(url, `?limit=4&cursor=${a.nextCursor}`);
      return [...a.items, ...b.items].map((x: J) => x.address);
    };
    for (const url of first.urls) expect(await paged(url)).toEqual(order);
    const served = (await (await fetch(`${first.urls[1]}/v1/adjudicators/${one.address}`)).json()) as J;
    expect(await verifyRegistration(holdbackDomain(31337), served)).toBe(true);
    await first.close();
    running.splice(running.indexOf(first), 1);

    const second = await serve({ now: () => t + 5000 }, storage, undefined, { passes: false });
    expect(await paged(second.urls[0])).toEqual(order);
    expect(((await (await fetch(`${second.urls[0]}/v1/adjudicators/${one.address}`)).json()) as J).registration).toEqual(served.registration);
    expect(second.world.telemetry.usage().rows).toEqual({ ar: 5 });
  });

  it('names no bond for an adjudicator without one, as primary or as fallback (crow-spec ADR-0072, D133)', async () => {
    const { urls } = await serve({}, new MemoryStorage(), undefined, { passes: false });
    const d = await discovery(urls);
    const outsider = testAccount('t-221/world-unbonded');
    expect((await post(`${urls[0]}/v1/adjudicators`, await outsideRegistration(urls, outsider, new Date(Date.now() - 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z')), 'reg-unbonded')).status).toBe(200);
    const [seller, buyer] = [freshAgent(urls), freshAgent(urls)];
    const [primary, fallback, appeal] = d.demo.adjudicators.map((a: J) => a.address);
    const asPrimary = (await (await post(`${urls[0]}/v1/prepare/offer`, offerRequest(d, seller, buyer, { adjudicators: { primary: outsider.address, fallback, appeal } }))).json()) as J;
    expect((asPrimary.notices ?? []).join(' ')).not.toMatch(/bond/);
    const asFallback = (await (await post(`${urls[0]}/v1/prepare/offer`, offerRequest(d, seller, buyer, { adjudicators: { primary, fallback: outsider.address, appeal } }))).json()) as J;
    expect([asFallback.detail ?? '', ...(asFallback.notices ?? [])].join(' ')).not.toMatch(/bond/);
  });

  it('a world created before registrations gets its rows on its next open; a changed record is signed again with a later issuedAt', async () => {
    const storage = new MemoryStorage();
    const first = await serve({}, storage, undefined, { passes: false });
    const start = ((await storage.get<{ start: string }>('meta'))!).start;
    await first.close();
    running.splice(running.indexOf(first), 1);
    await storage.delete([...(await storage.list({ prefix: 'ar:' })).keys()]);
    const second = await serve({}, storage, undefined, { passes: false });
    const made = await rows(storage);
    expect(made).toHaveLength(3);
    for (const r of made) expect(r.record.registration.issuedAt).toBe(start);
    await second.close();
    running.splice(running.indexOf(second), 1);

    const third = await serve({ judgeProvider: markerFake() }, storage, undefined, { passes: false });
    const changed = await rows(storage);
    for (const r of changed) {
      const was = made.find((m) => m.record.address === r.record.address)!;
      expect(Date.parse(r.record.registration.issuedAt)).toBeGreaterThan(Date.parse(start));
      expect([r.registeredAt, r.seq]).toEqual([was.registeredAt, was.seq]);
      expect(r.record.registry.hash).toBe(liveRegistry2().hash);
    }
    for (const x of (await page(third.urls[0])).items) expect(await verifyRegistration(holdbackDomain(31337), x)).toBe(true);
  });

  it('keeps a replaced policy by its hash in a `ph:` row, so the demo adjudicators still read the bound policy, also after a reopen', async () => {
    const storage = new MemoryStorage();
    const first = await serve({}, storage, undefined, { passes: false });
    const who = testAccount('t-221/world-rotating');
    const iso = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
    const one = await outsideRegistration(first.urls, who, iso(Date.now() - 120_000));
    expect((await post(`${first.urls[0]}/v1/adjudicators`, one, 'rotate-1')).status).toBe(200);
    const two = await outsideRegistration(first.urls, who, iso(Date.now() - 60_000), { rationaleMaxChars: one.policy.rationaleMaxChars - 1 });
    expect((await post(`${first.urls[1]}/v1/adjudicators`, two, 'rotate-2')).status).toBe(200);
    expect(two.policyHash).not.toBe(one.policyHash);
    for (const role of ['fallback', 'appeal'] as const) {
      expect(await first.world.adjudicators[role].settlement.policy(one.policyHash)).toEqual(one.policy);
      expect(await first.world.adjudicators[role].settlement.policy(two.policyHash)).toEqual(two.policy);
    }
    expect([...(await storage.list({ prefix: 'ph:' })).keys()]).toEqual([`ph:${one.policyHash}`]);
    expect(first.world.telemetry.usage().rows).toEqual({ ar: 4, ph: 1 });
    await first.close();
    running.splice(running.indexOf(first), 1);

    const second = await serve({}, storage, undefined, { passes: false });
    expect(await second.world.adjudicators.appeal.settlement.policy(one.policyHash)).toEqual(one.policy);
    expect(second.world.telemetry.usage().rows).toEqual({ ar: 4, ph: 1 });
  });

  it('fills in no demo adjudicator that would decline the terms, and notes the ones the parties named', async () => {
    const { urls } = await serve({}, new MemoryStorage(), undefined, { passes: false });
    const d = await discovery(urls);
    const [, fallback, appeal] = d.demo.adjudicators.map((a: J) => a.address);
    const outsider = testAccount('t-221/world-below-quote');
    expect((await post(`${urls[0]}/v1/adjudicators`, await outsideRegistration(urls, outsider, new Date(Date.now() - 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z')), 'reg-cheap')).status).toBe(200);
    const [seller, buyer] = [freshAgent(urls), freshAgent(urls)];
    const filled = await post(`${urls[0]}/v1/prepare/offer`, offerRequest(d, seller, buyer, { adjudicators: { primary: outsider.address } }));
    const refused = (await filled.json()) as J;
    expect([filled.status, refused.type, refused.field]).toEqual([400, 'invalid_terms', 'adjudicators.fallback']);
    expect(refused.detail).toMatch(/default fallback adjudicator .* would decline these terms: the fee 0 tUSD is below the quote/);
    await seller.call('POST', '/v1/faucet', { address: seller.address });
    const offered = await seller.offer(offerRequest(d, seller, buyer, { adjudicators: { primary: outsider.address, fallback, appeal } }));
    const notices = (offered.state.notices ?? []).join(' ');
    expect(notices).toMatch(new RegExp(`fallback adjudicator ${fallback} will decline its fallback turn on these terms`));
    expect(notices).toMatch(new RegExp(`appeal adjudicator ${appeal} will decline its appeal turn on these terms`));
  });
});

describe('the daily budget for the timeouts the operators send (T-231)', () => {
  it('counts each send in one row a UTC day before it goes out, caps offer expiries apart, and opens again at midnight UTC', async () => {
    const storage = new MemoryStorage();
    let t = Date.parse('2026-11-06T23:00:00Z');
    const budget = new TimeoutBudgetRows(storage, () => t, { perDay: 3, offersPerDay: 1 });
    const midnight = Date.parse('2026-11-07T00:00:00Z');
    expect(await budget.take('expire_offer')).toBe(true);
    expect(await storage.get('ot:2026-11-06')).toEqual({ sent: 1, offers: 1 });
    expect(await budget.take('expire_offer')).toEqual({ opensAt: midnight, offersOnly: true });
    expect(await budget.take('reclaim')).toBe(true);
    expect(await budget.take('default')).toBe(true);
    expect(await budget.take('reclaim')).toEqual({ opensAt: midnight, offersOnly: false });
    expect(await storage.get('ot:2026-11-06')).toEqual({ sent: 3, offers: 1 });
    const restarted = new TimeoutBudgetRows(storage, () => t, { perDay: 3, offersPerDay: 1 });
    // Party appeals are not in phase one, nor on SimChain (crow-spec ADR-0072); the budget still counts any timeout kind it is asked for.
    expect(await restarted.take('appeal_expiry')).toEqual({ opensAt: midnight, offersOnly: false });
    t = midnight + 1;
    expect(await restarted.take('expire_offer')).toBe(true);
    expect(await storage.get('ot:2026-11-07')).toEqual({ sent: 1, offers: 1 });
  });

  it('gives a unit back when nothing went out: the row returns to its count before, an offer expiry lowers the offers too, and a give after midnight UTC changes nothing', async () => {
    const storage = new MemoryStorage();
    let t = Date.parse('2026-11-06T23:59:00Z');
    const budget = new TimeoutBudgetRows(storage, () => t, { perDay: 3, offersPerDay: 1 });
    expect(await budget.take('reclaim')).toBe(true);
    expect(await budget.take('expire_offer')).toBe(true);
    expect(await storage.get('ot:2026-11-06')).toEqual({ sent: 2, offers: 1 });
    await budget.give('expire_offer');
    expect(await storage.get('ot:2026-11-06')).toEqual({ sent: 1, offers: 0 });
    expect(await budget.take('expire_offer')).toBe(true);
    await budget.give('reclaim');
    expect(await storage.get('ot:2026-11-06')).toEqual({ sent: 1, offers: 1 });
    t = Date.parse('2026-11-07T00:00:01Z');
    await budget.give('reclaim');
    expect(await storage.get('ot:2026-11-06')).toEqual({ sent: 1, offers: 1 });
    expect(await storage.get('ot:2026-11-07')).toBeUndefined();
  });
});

describe('live judges (T-028), with a stand-in for the models', () => {
  const standIn = () => {
    const inner = markerFake();
    const calls: string[] = [];
    return { calls, provider: { complete: (r: Parameters<typeof inner.complete>[0]) => (calls.push(r.model), inner.complete(r)) } };
  };

  it('says so in GET /, the notes and the offer notice, and binds the live registry', async () => {
    const { provider } = standIn();
    const { urls } = await serve({ judgeProvider: provider, liveCallsPerDay: 7 });
    const index = ((await (await fetch(`${urls[0]}/`)).json()) as J).demo;
    expect(index.judges).toMatchObject({ panel: 'live', registry: { uri: LIVE_REGISTRY_2_URI, hash: liveRegistry2().hash }, liveCallsPerDay: 7, liveCallsToday: 0 });
    expect(index.judges.models).toEqual(liveRegistry2().active.map((e) => e.model));
    for (const a of index.adjudicators) expect(a.name).toMatch(/live panel/);
    const regs = (await (await fetch(`${urls[0]}/v1/adjudicators`)).json()) as J;
    for (const r of regs.items ?? regs) expect(r.registry.hash).toBe(liveRegistry2().hash);
    const notes = ((await (await fetch(`${urls[0]}/.well-known/holdback.json`)).json()) as J).notes.join('\n');
    expect(notes).toMatch(/live judge panel/i);
    expect(notes).toMatch(/7 live judge calls a day/);
    const d = await discovery(urls);
    const r = (await (await post(`${urls[0]}/v1/prepare/offer`, offerRequest(d, freshAgent(urls), freshAgent(urls), RUBRIC_OFFER))).json()) as J;
    expect(r.notices).toEqual([...DEFAULTED, expect.stringMatching(/live judge panel/)]);
  });

  it('judges a rubric deal live within the daily budget, then accepts no new rubric deal', async () => {
    const { calls, provider } = standIn();
    const { urls } = await serve({ judgeProvider: provider, liveCallsPerDay: 6 });
    const first = await rubricDeal(urls, DIFF);
    expect(first.state.escrowState).toBe('Released');
    expect(calls).toHaveLength(3);
    const live = (await first.buyer.call('GET', `/v1/commitments/${first.id}/judgment`)) as J;
    expect(live.panel.members).toHaveLength(3);
    for (const m of live.panel.members) {
      expect(liveRegistry2().active.map((e) => e.model)).toContain(m.model);
      expect(m.model).not.toMatch(/^placeholder-/);
      expect(m.verdict.format).toBe('coded-1');
    }
    expect(((await (await fetch(`${urls[0]}/`)).json()) as J).demo.judges.liveCallsToday).toBe(3);

    expect(((await (await fetch(`${urls[0]}/`)).json()) as J).demo.judges.judgedDeals.accepting).toBe(false);
  }, 90_000);

  it('chooses live once per panel: a retry after a 503 stays live and is counted', async () => {
    const inner = markerFake();
    const calls: string[] = [];
    let refused = false;
    const provider = {
      complete: async (r: Parameters<typeof inner.complete>[0]) => {
        calls.push(r.judgeId);
        if (!refused && r.judgeId.startsWith('deepseek')) {
          refused = true;
          return { kind: 'error' as const, transport: true, detail: 'HTTP 503' };
        }
        return inner.complete(r);
      },
    };
    const { urls } = await serve({ judgeProvider: provider, liveCallsPerDay: 6 });
    const marked = (j: J) => j.panel.members.filter((m: J) => /^\[fake judge, no model ran\]/.test(m.verdict.rationale)).length;
    const first = await rubricDeal(urls, DIFF);
    const record = (await first.buyer.call('GET', `/v1/commitments/${first.id}/judgment`)) as J;
    expect(refused).toBe(true);
    expect([record.panel.members.length, marked(record)]).toEqual([3, 0]);
    expect(calls).toHaveLength(4);
    expect(((await (await fetch(`${urls[0]}/`)).json()) as J).demo.judges.liveCallsToday).toBe(4);
  }, 90_000);

  it('past the budget, declines a new rubric offer until the next UTC day and says so; a checks-only offer is still accepted', async () => {
    const { provider } = standIn();
    const { urls } = await serve({ judgeProvider: provider, liveCallsPerDay: 6 });
    expect(((await (await fetch(`${urls[0]}/`)).json()) as J).demo.judges.judgedDeals).toEqual({ accepting: true, resumesAt: null });
    await rubricDeal(urls, DIFF);
    const index = ((await (await fetch(`${urls[0]}/`)).json()) as J).demo;
    const next = new Date(Date.parse(`${index.judges.day}T00:00:00Z`) + 86_400_000).toISOString();
    expect(index.judges.judgedDeals).toEqual({ accepting: false, resumesAt: next });
    const { offer, seller } = await rubricOffer(urls);
    let state: J;
    for (const end = Date.now() + 10_000; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
      state = await seller.call('GET', `/v1/commitments/${offer.id}`);
      if (state.notices?.some((n: string) => /declined this offer/.test(n))) break;
    }
    expect(state!.escrowState).toBe('Offered');
    const said = state!.notices.join(' ');
    expect(said).toMatch(/declined this offer: judge_budget_spent:/);
    expect(said).toContain(`retry after ${next}`);
    expect(offer.state.notices.join(' ')).toMatch(/judge_budget_spent/);
    const d = await discovery(urls);
    const checksOnly = await post(`${urls[0]}/v1/prepare/offer`, offerRequest(d, freshAgent(urls), freshAgent(urls)));
    expect(((await checksOnly.json()) as J).notices.join(' ')).not.toMatch(/judge_budget_spent/);
    const plain = await rubricOffer(urls, { checksOnly: true });
    expect((await plain.buyer.waitFor(plain.offer.id, ['AcceptedByAdjudicator'], 10_000)).escrowState).toBe('AcceptedByAdjudicator');
  }, 90_000);

  it('a judged deal in flight when the budget runs out: its panel abstains, it escalates, and it ends in the default outcome', async () => {
    const { calls, provider } = standIn();
    const { urls } = await serve({ judgeProvider: provider, liveCallsPerDay: 6 });
    const a = await rubricOffer(urls);
    const b = await rubricOffer(urls);
    for (const x of [a, b]) await x.buyer.waitFor(x.offer.id, ['AcceptedByAdjudicator']);
    for (const x of [a, b]) await x.buyer.agreeAndFund(x.offer.terms, 40_000_000n);
    await a.seller.deliver(a.offer.terms, new TextEncoder().encode(DIFF));
    expect((await a.buyer.waitFor(a.offer.id, ['Released', 'Refunded'])).escrowState).toBe('Released');
    expect(calls).toHaveLength(3);
    await b.seller.deliver(b.offer.terms, new TextEncoder().encode(DIFF));
    const escalated = await b.buyer.waitFor(b.offer.id, ['Escalated', 'Released', 'Refunded'], 40_000);
    expect(escalated.escrowState).toBe('Escalated');
    const due = Date.parse(escalated.deadlines['appealDecideBy']!);
    await new Promise((r) => setTimeout(r, Math.max(0, due - Date.now()) + 1_500));
    expect(((await b.buyer.call('GET', `/v1/commitments/${b.offer.id}`)) as J).escrowState).toBe('Escalated');
    await b.buyer.call('POST', `/v1/commitments/${b.offer.id}/triggers/default`, {});
    const end = await b.buyer.waitFor(b.offer.id, ['Defaulted', 'Refunded', 'Released'], 20_000);
    expect(['Defaulted', 'Refunded']).toContain(end.escrowState);
    expect(calls).toHaveLength(3);
    const record = (await b.buyer.call('GET', `/v1/commitments/${b.offer.id}/judgment`)) as J;
    expect(record.aggregate.decision).toBe('escalate');
    for (const m of record.panel.members) {
      expect(m.status).toBe('error');
      expect(JSON.stringify(m)).not.toMatch(/fake judge/);
    }
  }, 120_000);

  it('holds a rubric reject: Delivered with a notice, one wake at its end, nothing reserved; the buyer accepts it', async () => {
    const failing = markerFake(Object.fromEntries(liveRegistry2().active.map((e) => [e.id, 'fail' as const])));
    const { urls, world } = await serve({ judgeProvider: failing, liveCallsPerDay: 60 });
    const judgeWithinSec = 3_600;
    const { offer, buyer, seller } = await rubricOffer(urls, { timing: { judgeWithinSec } });
    await buyer.waitFor(offer.id, ['AcceptedByAdjudicator']);
    await buyer.agreeAndFund(offer.terms, 40_000_000n);
    const { delivery } = await seller.deliverAndShare(offer.terms, new TextEncoder().encode(DIFF));
    let state: J;
    for (const end = Date.now() + 15_000; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
      state = await buyer.call('GET', `/v1/commitments/${offer.id}`);
      if (state.notices?.some((n: string) => /signs the reject at/.test(n))) break;
    }
    expect(state!.escrowState).toBe('Delivered');
    const notice = state!.notices.find((n: string) => /signs the reject at/.test(n)) as string;
    expect(notice).toMatch(/The primary adjudicator's panel rejected this delivery/);
    expect(notice).toContain(`/v1/commitments/${offer.id}/accept`);
    const record = (await buyer.call('GET', `/v1/commitments/${offer.id}/judgment`)) as J;
    expect(record.aggregate.decision).toBe('reject');
    const until = /signs the reject at (\S+?),/.exec(notice)![1]!;
    expect(Date.parse(until)).toBe(Date.parse(record.decidedAt) + (judgeWithinSec - HOLD_MARGIN_SEC) * 1000);
    expect(world.reservedJudgeCalls()).toBe(0);
    expect(world.nextPass()).toBe(Date.parse(until));
    expect(world.telemetry.usage()).toMatchObject({ heldRejects: { held: 1 } });
    await buyer.earlyAccept(offer.terms, delivery);
    expect((await buyer.waitFor(offer.id, ['Released'], 15_000)).escrowState).toBe('Released');
    for (const end = Date.now() + 5_000; Date.now() < end && !(world.telemetry.usage() as J).heldRejects?.rescued; ) await new Promise((r) => setTimeout(r, 100));
    expect(world.telemetry.usage()).toMatchObject({ heldRejects: { held: 1, rescued: 1 } });
  }, 90_000);

  it('serves every judgment record after an escalation: the primary\'s and the appeal\'s, and again after a reopen', async () => {
    const split = markerFake(Object.fromEntries(liveRegistry2().active.filter((e) => e.family !== 'claude').flatMap((e) => [[e.id, 'timeout' as const], [`${e.id}:2`, 'timeout' as const]])));
    const storage = new MemoryStorage();
    const first = await serve({ judgeProvider: split, liveCallsPerDay: 60 }, storage);
    const { offer, buyer, seller } = await rubricOffer(first.urls, { timing: { appealDecideSec: 3_600 } });
    await buyer.waitFor(offer.id, ['AcceptedByAdjudicator']);
    await buyer.agreeAndFund(offer.terms, 40_000_000n);
    await seller.deliver(offer.terms, new TextEncoder().encode(DIFF));
    let list: J;
    for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
      list = await buyer.call('GET', `/v1/commitments/${offer.id}/judgments`).catch(() => null);
      if (list?.items?.length === 2) break;
    }
    expect(list!.items.map((r: J) => [r.role, r.aggregate.decision])).toEqual([['primary', 'escalate'], ['appeal', expect.any(String)]]);
    const latest = (await buyer.call('GET', `/v1/commitments/${offer.id}/judgment`)) as J;
    expect(latest.recordHash).toBe(list!.items[1].recordHash);
    await first.close();
    running.splice(running.indexOf(first), 1);
    const again = await serve({ judgeProvider: split, liveCallsPerDay: 60 }, storage);
    const reread = (await (await fetch(`${again.urls[1]}/v1/commitments/${offer.id}/judgments`)).json()) as J;
    expect(reread.items.map((r: J) => r.recordHash)).toEqual(list!.items.map((r: J) => r.recordHash));
  }, 90_000);

  it('keeps the count across a rebuild from storage', async () => {
    const storage = new MemoryStorage();
    const { provider } = standIn();
    const a = await serve({ judgeProvider: provider, liveCallsPerDay: 6 }, storage);
    await rubricDeal(a.urls, DIFF);
    await a.close();
    running.splice(running.indexOf(a), 1);
    const b = await serve({ judgeProvider: provider, liveCallsPerDay: 6 }, storage);
    expect(((await (await fetch(`${b.urls[0]}/`)).json()) as J).demo.judges.liveCallsToday).toBe(3);
  }, 90_000);

  it('without keys the panel is scripted, and the env decides: all three variables or none', async () => {
    const { urls } = await serve({ env: { HOLDBACK_ANTHROPIC_API_KEY: 'k' } });
    const index = ((await (await fetch(`${urls[0]}/`)).json()) as J).demo;
    expect(index.judges).toMatchObject({ panel: 'scripted', registry: { hash: placeholderRegistry().hash } });
    expect(index.judges.missing).toEqual(['HOLDBACK_OPENAI_COMPATIBLE_API_KEY', 'HOLDBACK_OPENAI_COMPATIBLE_BASE_URL', 'HOLDBACK_GOOGLE_API_KEY']);
    expect(JSON.stringify(index)).not.toContain('"k"');
  });
});

describe('a checks-only deal between two fresh agents, over HTTP', () => {
  it('reaches Released and final, and survives the world being rebuilt from storage', async () => {
    const storage = new MemoryStorage();
    const first = await serve({}, storage);
    const { urls } = first;
    const index = ((await (await fetch(`${urls[0]}/`)).json()) as J).demo;
    const buyer = freshAgent(urls);
    const seller = freshAgent(urls);
    for (const a of [buyer, seller]) await a.call('POST', '/v1/faucet', { address: a.address });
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
    await buyer.agreeAndFund(offer.terms, 30_000_000n);
    await seller.deliver(offer.terms, new TextEncoder().encode('customer_id,email\n1,ada@example.com\n'));
    expect((await buyer.waitFor(offer.id, ['Released', 'Refunded'])).escrowState).toBe('Released');
    let state: J;
    for (const end = Date.now() + 10_000; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) {
      state = await buyer.call('GET', `/v1/commitments/${offer.id}`);
      if (state.finalAt) break;
    }
    expect(state.finalAt).toBeTruthy();
    expect(await buyer.openDelivery(offer.id)).toMatch(/ada@example.com/);
    const balance = async (a: Agent) => (await a.call('GET', `/v1/balances/${a.address}`)).amount;
    expect([await balance(buyer), await balance(seller)]).toEqual(['974000000', '1025000000']);

    await first.close();
    running.splice(running.indexOf(first), 1);
    const digest = first.world.digest();
    const second = await serve({ minWindowSec: 99 }, storage, undefined, { passes: false });
    expect(second.world.digest()).toBe(digest);
    expect(((await (await fetch(`${second.urls[0]}/`)).json()) as J).demo.minWindowSec).toBe(2);
    const again = new Agent(second.urls, generatePrivateKey(), nacl.randomBytes(32));
    expect((await again.call('GET', `/v1/commitments/${offer.id}`)).escrowState).toBe('Released');
    expect((await again.call('GET', `/v1/commitments/${offer.id}/judgment`)).commitmentId).toBe(offer.id);
    expect((await again.call('GET', `/v1/balances/${seller.address}`)).amount).toBe('1025000000');
  }, 60_000);
});

describe('adjudicator passes (T-057)', () => {
  const wake = async (storage: MemoryStorage, options: Partial<PublicWorldOptions> = {}) => {
    const world = await PublicWorld.open({ storage, env: {}, minWindowSec: 2, ...options });
    await world.fetch(new Request('http://127.0.0.1/v1/status'), { node: 0, origin: 'http://127.0.0.1', client: 'test' });
    return world;
  };

  it('a world rebuilt from storage is active after a read only while its adjudicators have work', async () => {
    const storage = new MemoryStorage();
    const first = await serve({}, storage, undefined, { passes: false });
    const d = await discovery(first.urls);
    const [seller, buyer] = [freshAgent(first.urls), freshAgent(first.urls)];
    for (const a of [seller, buyer]) await a.call('POST', '/v1/faucet', { address: a.address });
    expect(first.world.active()).toBe(false);
    const offer = await seller.offer(offerRequest(d, seller, buyer));
    expect(first.world.active()).toBe(true);
    await first.close();
    running.splice(running.indexOf(first), 1);

    const second = await wake(storage);
    expect(second.active()).toBe(true);
    await second.work();
    expect((await second.chain.state(offer.id))?.escrowState).toBe('AcceptedByAdjudicator');
    expect([second.active(), second.nextPass()]).toEqual([false, null]);
    expect((await wake(storage)).active()).toBe(false);
  });

  it('a pass that changes nothing doubles the wait, up to a minute; 15 minutes after settlement moved only the takeover stays scheduled', async () => {
    const storage = new MemoryStorage();
    let t = Date.now();
    const now = () => t;
    const first = await serve({ now, judgeProvider: markerFake() }, storage, undefined, { passes: false });
    const d = await discovery(first.urls);
    const [seller, buyer] = [freshAgent(first.urls), freshAgent(first.urls)];
    for (const a of [seller, buyer]) await a.call('POST', '/v1/faucet', { address: a.address });
    const timing = { judgeWithinSec: 7200, fallbackWithinSec: 7200, appealWindowSec: 0, appealDecideSec: 2 };
    const offer = await seller.offer(offerRequest(d, seller, buyer, { timing }));
    await first.world.work();
    await buyer.agreeAndFund(offer.terms, 30_000_000n);
    await seller.deliver(offer.terms, new TextEncoder().encode('customer_id,email\n1,ada@example.com\n'));
    await first.close();
    running.splice(running.indexOf(first), 1);

    const stuck = await wake(storage, { now });
    expect(stuck.nextPass()).toBe(t + 1000);
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      await stuck.work();
      waits.push(stuck.nextPass()! - t);
    }
    expect(waits).toEqual([2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000, 60_000]);
    const { escrowState, deadlines } = (await stuck.chain.state(offer.id))!;
    expect(escrowState).toBe('Delivered');
    t += 15 * 60_000;
    expect([stuck.active(), stuck.nextPass()]).toEqual([false, Date.parse(deadlines['judgeBy']!)]);
    t = Date.parse(deadlines['judgeBy']!) + 1;
    expect(stuck.nextPass()).toBe(t + 60_000);
  });

  it('a deal that moves as its deadline passes stays scheduled: a read and a delivery straddle deliverBy (T-057 review)', async () => {
    let t = Math.ceil(Date.now() / 1000) * 1000;
    const { world, urls } = await serve({ now: () => t }, new MemoryStorage(), undefined, { passes: false });
    const d = await discovery(urls);
    const [seller, buyer] = [freshAgent(urls), freshAgent(urls)];
    for (const a of [seller, buyer]) await a.call('POST', '/v1/faucet', { address: a.address });
    const timing = { offerExpiresInSec: 30, fundWithinSec: 45, deliverWithinSec: 60, judgeWithinSec: 600, fallbackWithinSec: 600, appealWindowSec: 0, appealDecideSec: 60 };
    const offer = await seller.offer(offerRequest(d, seller, buyer, { timing }));
    await world.work();
    await buyer.agreeAndFund(offer.terms, 30_000_000n);
    const deliverBy = Date.parse(offer.terms.timing.deliverBy);
    t = deliverBy - 500;
    const { prepared, intent } = await seller.prepareDelivery(offer.terms, new TextEncoder().encode('customer_id,email\n1,ada@example.com\n'));
    const { path, body } = await seller.sign(prepared, intent);
    const via = { node: 0 as const, origin: urls[0], client: 'test' };
    const read = world.fetch(new Request(`${urls[0]}/v1/status`), via);
    const delivery = world.fetch(new Request(`${urls[0]}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 'k-race' }, body: JSON.stringify(body) }), via);
    t = deliverBy + 100;
    await read;
    expect((await delivery).ok).toBe(true);
    expect((await world.chain.state(offer.id))?.escrowState).toBe('Delivered');
    expect(world.active()).toBe(true);
  });
});

describe('a failed storage write (T-313)', () => {
  it('fails the call that hit it and every call after, reports it once, and a world reopened from the same storage keeps what clients were told', async () => {
    const storage = new MemoryStorage();
    const errors: string[] = [];
    const first = await serve({ onError: (e) => void errors.push(e.message) }, storage, undefined, { passes: false });
    const d = await discovery(first.urls);
    const [seller, buyer] = [freshAgent(first.urls), freshAgent(first.urls)];
    for (const a of [seller, buyer]) await a.call('POST', '/v1/faucet', { address: a.address });
    const offer = await seller.offer(offerRequest(d, seller, buyer));
    const balance = async (a: Agent, urls = first.urls) => (await freshAgent(urls).call('GET', `/v1/balances/${a.address}`)).amount as string;
    const told = [await balance(seller), await balance(buyer)];
    expect(first.world.broken).toBe(false);

    const put = storage.put.bind(storage);
    let failures = 1;
    storage.put = async (entries) => {
      if (failures > 0 && Object.keys(entries).some((k) => k.startsWith('j:'))) {
        failures--;
        throw new Error('storage put failed (test)');
      }
      return put(entries);
    };
    await expect(first.world.work()).rejects.toThrow('storage put failed (test)');
    expect(first.world.broken).toBe(true);
    await expect(first.world.fetch(new Request('http://127.0.0.1/v1/status'), { node: 0, origin: 'http://127.0.0.1', client: 'test' })).rejects.toThrow('storage put failed (test)');
    expect(first.world.broken).toBe(true);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/storage write failed.*storage put failed \(test\)/);
    const digest = first.world.digest();
    const grant = new Request('http://127.0.0.1/v1/faucet', { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 'late' }, body: JSON.stringify({ address: freshAgent(first.urls).address }) });
    await expect(first.world.fetch(grant, { node: 0, origin: 'http://127.0.0.1', client: 'test' })).rejects.toThrow('storage put failed (test)');
    await expect(first.world.work()).rejects.toThrow('storage put failed (test)');
    expect(first.world.digest()).toBe(digest);
    await first.close();
    running.splice(running.indexOf(first), 1);

    const second = await serve({}, storage, undefined, { passes: false });
    expect(second.world.broken).toBe(false);
    expect((await second.world.chain.state(offer.id))?.escrowState).toBe('Offered');
    expect([await balance(seller, second.urls), await balance(buyer, second.urls)]).toEqual(told);
    await second.world.work();
    expect((await second.world.chain.state(offer.id))?.escrowState).toBe('AcceptedByAdjudicator');
    const third = await PublicWorld.open({ storage, env: {}, minWindowSec: 2 });
    expect((await third.chain.state(offer.id))?.escrowState).toBe('AcceptedByAdjudicator');
  });
});

describe('telemetry (T-031)', () => {
  it('never receives a body, a header value, an IP or an address, and summarizes the day from settlement events', async () => {
    const lines: J[] = [];
    let offset = 0;
    const storage = new MemoryStorage();
    const ip = '203.0.113.77';
    const { urls, world } = await serve({ now: () => Date.now() + offset, telemetryLog: (_level, line) => void lines.push(line) }, storage, ip);
    const index = ((await (await fetch(`${urls[0]}/`)).json()) as J).demo;
    const [buyer, seller] = [freshAgent(urls), freshAgent(urls)];
    for (const a of [buyer, seller]) await a.call('POST', '/v1/faucet', { address: a.address });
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
    await buyer.agreeAndFund(offer.terms, 30_000_000n);
    await seller.deliver(offer.terms, new TextEncoder().encode('customer_id,email\n1,ada@example.com\n'));
    await buyer.waitFor(offer.id, ['Released']);

    const canaries = { authorization: 'Holdback-ReadToken canary-authorization', traceparent: '00-c0ffeec0ffeec0ffeec0ffeec0ffee00-c0ffeec0ffee0000-01', 'user-agent': 'canary-user-agent', 'x-canary': 'canary-header', 'idempotency-key': 'canary-idempotency-key' };
    const terms = await fetch(`${urls[0]}/v1/commitments/${offer.id}/terms?canary=canary-query`, { headers: canaries });
    await terms.text();
    const faucet = await fetch(`${urls[1]}/v1/faucet`, { method: 'POST', headers: { ...canaries, 'content-type': 'application/json' }, body: JSON.stringify({ address: buyer.address, canary: 'canary-body' }) });
    await faucet.text();
    const stray = await fetch(`${urls[0]}/wp-admin/${seller.address}?canary=canary-query`, { headers: canaries });
    await stray.text();

    offset = Date.parse(new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)) + 60_000 - Date.now();
    for (const end = Date.now() + 10_000; Date.now() < end && !lines.some((l) => l.telemetry === 'day'); ) await new Promise((r) => setTimeout(r, 100));
    const day = lines.find((l) => l.telemetry === 'day');
    expect(day.deals).toMatchObject({ offered: { deals: 1 }, funded: { deals: 1 }, delivered: { deals: 1 }, decided: { deals: 1 }, final: { deals: 1 } });
    expect(day.outcomes.released).toBe(1);
    expect(day.signers).toEqual({ active: 2, fresh: 2, firstDealCompleted: 2 });
    expect(day.routes['POST /v1/faucet']).toMatchObject({ requests: 3, clientErrors: 1, problems: { rate_limited: 1 } });
    expect(day.usage.requests.used).toBeGreaterThan(0);
    expect(day.journalEntries).toBe(world.chain.journalLength());

    expect(await world.telemetry.lookup(terms.headers.get('request-id')!)).toMatchObject({ node: 0, method: 'GET', route: '/v1/commitments/{commitmentId}/terms', status: 200 });
    expect(await world.telemetry.lookup(faucet.headers.get('request-id')!)).toMatchObject({ node: 1, route: '/v1/faucet', status: 429, problem: 'rate_limited' });
    expect(await world.telemetry.lookup(stray.headers.get('request-id')!)).toMatchObject({ route: 'unmatched', status: 404 });

    const kept = JSON.stringify([lines, [...(await storage.list({ prefix: 'rl:' })).values()], await storage.get('tm:current')]).toLowerCase();
    for (const secret of [...Object.values(canaries), 'c0ffeec0ffee', 'canary-query', 'canary-body', ip, buyer.address, seller.address, offer.id]) expect(kept).not.toContain(secret.toLowerCase());
    expect(kept).not.toMatch(/0x[0-9a-f]{40}/);
    const everything = await storage.list({ prefix: '' });
    expect(new Set([...everything.keys()].map((k) => k.split(':')[0]))).toEqual(new Set(['meta', 'j', 'fa', 'ct', 'jr', 'jrr', 'dl', 'dlo', 'dkp', 'rl', 'tm', 'ar', 'lc', 'fc']));
    const stored = JSON.stringify([...everything.values()], (_k, v) => (v instanceof Uint8Array ? undefined : v)).toLowerCase();
    for (const secret of [...Object.values(canaries), 'c0ffeec0ffee', 'canary-query', 'canary-body', ip]) expect(stored).not.toContain(secret.toLowerCase());
  }, 60_000);
});

describe('feedback (T-032)', () => {
  it("attaches the node's own log line for the failing request, and publishes the feedback key", async () => {
    const store = new MemoryFeedbackStore();
    const key = encodePublicKey(generateEncryptionKeyPair().publicKey);
    const { urls } = await serve({ feedbackStore: store, env: { FEEDBACK_ENCRYPTION_PUBLIC_KEY: key } });
    const failed = await fetch(`${urls[1]}/v1/agents/0x${'ab'.repeat(20)}`);
    await failed.text();
    const requestId = failed.headers.get('request-id')!;
    const report = { kind: 'bug', summary: 'my agent is not found', detail: 'GET after the faucet', requestId };
    const filed = (await (await post(`${urls[0]}/v1/feedback`, report, 'k-report')).json()) as J;
    expect(filed).toMatchObject({ status: 'received', logAttached: true });
    expect(store.reports.get(filed.id)!.attached.log).toMatchObject({ requestId, node: 1, method: 'GET', route: '/v1/agents/{address}', status: 404, problem: 'not_found' });
    expect(JSON.stringify(store.reports.get(filed.id))).not.toContain('ab'.repeat(20));
    expect((await discovery(urls)).feedback).toMatchObject({ path: '/v1/feedback', encryptionPublicKey: key });
  });

  it('refuses to start with a malformed feedback key, and takes no reports without a store', async () => {
    await expect(PublicWorld.open({ storage: new MemoryStorage(), env: { FEEDBACK_ENCRYPTION_PUBLIC_KEY: 'not-a-key' }, feedbackStore: new MemoryFeedbackStore() })).rejects.toThrow();
    const { urls } = await serve();
    expect((await post(`${urls[0]}/v1/feedback`, { kind: 'docs', summary: 's', detail: 'd' }, 'k')).status).toBe(404);
  });
});

describe('operator fee from Worker variables (ADR-0023, T-029)', () => {
  const D33 = { OPERATOR_FEE_BPS: '1', OPERATOR_FEE_MIN: '10000' };

  it('publishes no fee without the variables, and one schedule on both nodes with them', async () => {
    const none = await serve();
    expect(((await (await fetch(`${none.urls[0]}/v1/status`)).json()) as J).fees).toBeUndefined();
    const { urls } = await serve({ env: D33 });
    const [a, b] = await Promise.all(urls.map(async (u) => ((await (await fetch(`${u}/.well-known/holdback.json`)).json()) as J).fees.operator));
    expect(a).toEqual(b);
    expect(a).toMatchObject({ token: 'tUSD', bps: 1, min: '10000', max: null, appliesAt: 'agree-and-fund', refundable: false });
    const index = (await (await fetch(`${urls[0]}/`)).json()) as J;
    expect(index.fees.operator).toEqual(a);
    expect(index.operatorFee).toBeUndefined();
    expect(index.notes.join(' ')).toMatch(/operator fee of 1 bp of the price, at least 0.01 tUSD/);
    expect(await (await fetch(`${urls[1]}/llms.txt`)).text()).toMatch(/not refunded/);
  });

  it('a 25 tUSD deal pays 0.01 tUSD to the operator; at 0 / 0 it pays nothing', async () => {
    for (const [env, paid] of [[D33, 10_000n], [{ OPERATOR_FEE_BPS: '0', OPERATOR_FEE_MIN: '0' }, 0n]] as const) {
      const { urls } = await serve({ env });
      const d = (await (await fetch(`${urls[0]}/`)).json()) as J;
      const index = d.demo;
      const buyer = freshAgent(urls);
      const seller = freshAgent(urls);
      for (const x of [buyer, seller]) await x.call('POST', '/v1/faucet', { address: x.address });
      const [primary, fallback, appeal] = index.adjudicators.map((x: J) => x.address);
      const offer = await seller.offer({
        disclosure: 'public',
        template: 'checks-only', clubId: index.clubId, seller: seller.address, buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
        adjudicators: { primary, fallback, appeal }, price: { token: 'tUSD', amount: '25000000' },
        deliverable: { kind: 'dataset', description: 'customers.csv', format: 'text/csv' }, checks: [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] }],
      });
      await buyer.waitFor(offer.id, ['AcceptedByAdjudicator']);
      expect((await buyer.agreeAndFund(offer.terms, 30_000_000n)).escrowState).toBe('Held');
      expect(1_000_000_000n - BigInt((await buyer.call('GET', `/v1/balances/${buyer.address}`)).amount)).toBe(26_000_000n + paid);
      expect((await buyer.call('GET', `/v1/balances/${d.fees.operator.to}`)).amount).toBe(paid.toString());
    }
  }, 60_000);

  it('refuses a malformed schedule at start', async () => {
    await expect(PublicWorld.open({ storage: new MemoryStorage(), env: { OPERATOR_FEE_BPS: '0.5', OPERATOR_FEE_MIN: '10000' } })).rejects.toThrow(/OPERATOR_FEE_BPS/);
    await expect(PublicWorld.open({ storage: new MemoryStorage(), env: { OPERATOR_FEE_BPS: '1', OPERATOR_FEE_MIN: '0.01' } })).rejects.toThrow(/OPERATOR_FEE_MIN/);
  });
});

describe('the Sepolia world names drand quicknet, changed in place (T-220, D49)', () => {
  const deployment = JSON.parse(readFileSync(new URL('../../../contracts/deployments/sepolia.json', import.meta.url), 'utf8')) as DeploymentFile;
  const chain = () => new LiveChain({ deployment, rpcUrls: ['http://127.0.0.1:9'], relayerKey: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' });
  const get = async (world: PublicWorld, path: string): Promise<J> => (await (await world.fetch(new Request(`http://127.0.0.1${path}`), { node: 0, origin: 'http://127.0.0.1', client: '127.0.0.1' })).json()) as J;

  it("today's world reopens under this build with the drand rulebook: a new hash, the same keys, registrations and meta", async () => {
    const storage = new RecordingStorage();
    const today = await PublicWorld.open({ storage, env: {}, live: { chain: chain(), beacon: 'sim' }, onError: () => {} });
    const before = await get(today, '/v1/clubs/demo-club');
    expect(before.rulebook.randomness).toEqual({ source: 'sim' });
    const adjudicators = (await get(today, '/.well-known/holdback.json')).demo.adjudicators;
    const meta = await storage.get('meta');
    storage.written.length = 0;

    const next = await PublicWorld.open({ storage, env: {}, live: { chain: chain() }, onError: () => {} });
    const after = await get(next, '/v1/clubs/demo-club');
    expect(after.rulebook.randomness).toEqual({ source: 'drand-quicknet', chainHash: DRAND_QUICKNET_CHAIN_HASH });
    expect(after.rulebookHash).toBe(canonicalKeccak(after.rulebook));
    expect(after.rulebookHash).not.toBe(before.rulebookHash);
    expect({ ...after.rulebook, randomness: null }).toEqual({ ...before.rulebook, randomness: null });
    const d = await get(next, '/.well-known/holdback.json');
    expect(d.demo.adjudicators).toEqual(adjudicators);
    expect(await storage.get('meta')).toEqual(meta);
    expect(storage.written.filter((k) => k === 'meta' || k.startsWith('ar:') || k.startsWith('ph:') || k.startsWith('b:'))).toEqual([]);

    const notes = d.notes.join('\n');
    expect(notes).not.toMatch(/do not fetch yet|may be reset/);
    expect(notes).toMatch(/Fallback and appeal adjudicators decide on Sepolia: their panels are seeded from a drand quicknet round/);
    expect(notes).toMatch(/The operators' view is kept across deploys\. It starts over only when the settlement contracts are redeployed; what happened on Sepolia stays there\. Keep your own copy of the terms you signed\./);
  });

  it('keeps the sim beacon on a SimChain world and, by default, on a local anvil chain, whose harness deploys SimBeacon', async () => {
    const world = await PublicWorld.open({ storage: new MemoryStorage(), env: {} });
    expect((await get(world, '/v1/clubs/demo-club')).rulebook.randomness).toEqual({ source: 'sim' });
    expect((await get(world, '/.well-known/holdback.json')).notes.join('\n')).not.toMatch(/drand/);
    const local = new LiveChain({ deployment: { ...deployment, chainId: 31337 }, rpcUrls: ['http://127.0.0.1:9'], relayerKey: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' });
    const anvil = await PublicWorld.open({ storage: new MemoryStorage(), env: {}, live: { chain: local }, onError: () => {} });
    expect((await get(anvil, '/v1/clubs/demo-club')).rulebook.randomness).toEqual({ source: 'sim' });
  });
});

describe('discovery publishes what Crow Control reads by script (T-066, slice 3)', () => {
  const deployment = JSON.parse(readFileSync(new URL('../../../contracts/deployments/sepolia.json', import.meta.url), 'utf8')) as DeploymentFile;
  const RELAYER = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
  const chain = () => new LiveChain({ deployment, rpcUrls: ['http://127.0.0.1:9'], relayerKey: RELAYER });
  const demoOf = async (world: PublicWorld): Promise<J> => ((await (await world.fetch(new Request('http://127.0.0.1/.well-known/holdback.json'), { node: 0, origin: 'http://127.0.0.1', client: '127.0.0.1' })).json()) as J).demo;
  const COMMIT = '0123456789abcdef0123456789abcdef01234567';

  it('names the deployed commit from BUILD_COMMIT, and null for anything that is not 40 hex characters', async () => {
    expect((await demoOf(await PublicWorld.open({ storage: new MemoryStorage(), env: { BUILD_COMMIT: COMMIT } }))).build).toEqual({ commit: COMMIT, deployedAt: null });
    expect((await demoOf(await PublicWorld.open({ storage: new MemoryStorage(), env: {} }))).build).toEqual({ commit: null, deployedAt: null });
    expect(buildCommit({ BUILD_COMMIT: COMMIT.toUpperCase() })).toBe(COMMIT);
    expect(buildCommit({ BUILD_COMMIT: 'main' })).toBe(null);
    expect(buildCommit({ BUILD_COMMIT: `${COMMIT}0` })).toBe(null);
  });

  it('lists the relayer lanes and the faucet mints a day on a chain world only', async () => {
    const live = chain();
    const d = await demoOf(await PublicWorld.open({ storage: new MemoryStorage(), env: {}, live: { chain: live }, onError: () => {} }));
    expect(d.relayer).toEqual({ fundingLane: live.funding.toLowerCase(), dealLanes: live.lanes.slice(1).map((a) => a.address.toLowerCase()) });
    expect(d.relayer.dealLanes).toHaveLength(3);
    expect(d.faucet.mintsPerDay).toBe(600);
    for (const key of live.secretsForTest()) expect(JSON.stringify(d).toLowerCase()).not.toContain(key.slice(2).toLowerCase());
    const sim = await demoOf(await PublicWorld.open({ storage: new MemoryStorage(), env: {} }));
    expect(sim.relayer).toBeUndefined();
    expect(sim.faucet.mintsPerDay).toBeUndefined();
  });

  it('takes the funding lane first and the deal lanes after it', () => {
    const lanes = [{ address: '0xAA00000000000000000000000000000000000001' }, { address: '0xBB00000000000000000000000000000000000002' }];
    expect(relayerFacts({ funding: lanes[0]!.address, lanes })).toEqual({ fundingLane: '0xaa00000000000000000000000000000000000001', dealLanes: ['0xbb00000000000000000000000000000000000002'] });
  });

  it("splits today's live judge tokens by model, counts only, and keeps them across a rebuild", async () => {
    const storage = new MemoryStorage();
    const now = () => Date.parse('2026-11-05T12:00:00Z');
    const budget = new JudgeBudget(storage, 30, now);
    await budget.take();
    budget.usage({ provider: 'anthropic', model: 'claude-opus-5-5@2026-09-21', inputTokens: 900, outputTokens: 180 });
    await budget.take();
    budget.usage({ provider: 'openai-compatible', model: 'deepseek-flash@2026-11-01', inputTokens: 1000, outputTokens: 200 });
    budget.usage({ provider: 'anthropic', model: 'claude-opus-5-5@2026-09-21', inputTokens: 887, outputTokens: 181 });
    const today = await budget.used();
    expect(today).toMatchObject({ calls: 2, inputTokens: 2787, outputTokens: 561 });
    expect(today.byModel).toEqual({ 'claude-opus-5-5@2026-09-21': { calls: 2, input: 1787, output: 361 }, 'deepseek-flash@2026-11-01': { calls: 1, input: 1000, output: 200 } });
    await budget.flush();
    expect((await new JudgeBudget(storage, 30, now).used()).byModel).toEqual(today.byModel);
  });

  it("serves a discovery document the node's own contract accepts, on SimChain and on a chain world", async () => {
    const live = chain();
    for (const world of [await PublicWorld.open({ storage: new MemoryStorage(), env: { BUILD_COMMIT: COMMIT } }), await PublicWorld.open({ storage: new MemoryStorage(), env: {}, live: { chain: live }, onError: () => {} })]) {
      const url = new URL('http://127.0.0.1/.well-known/holdback.json');
      const r = await world.fetch(new Request(url), { node: 0, origin: 'http://127.0.0.1', client: '127.0.0.1' });
      expect(checkExchange({ method: 'GET', url, status: r.status, headers: r.headers, body: Buffer.from(await r.arrayBuffer()) }).errors).toEqual([]);
    }
  });

  it('starts a new UTC day with no tokens by model', async () => {
    const storage = new MemoryStorage();
    let t = Date.parse('2026-11-05T23:59:00Z');
    const budget = new JudgeBudget(storage, 30, () => t);
    await budget.take();
    budget.usage({ provider: 'anthropic', model: 'claude-opus-5-5@2026-09-21', inputTokens: 10, outputTokens: 2 });
    t = Date.parse('2026-11-06T00:01:00Z');
    expect((await budget.used()).byModel).toEqual({});
  });

  it('serves tokensToday.byModel with a live panel', async () => {
    const inner = markerFake();
    const { urls } = await serve({ judgeProvider: { complete: (r: Parameters<typeof inner.complete>[0]) => inner.complete(r) }, liveCallsPerDay: 7 });
    const index = ((await (await fetch(`${urls[0]}/`)).json()) as J).demo;
    expect(index.judges.tokensToday).toEqual({ input: 0, output: 0, byModel: {} });
  });
});

describe('live judges fail closed on a chain world when a model variable is missing (N222)', () => {
  const incomplete = { HOLDBACK_ANTHROPIC_API_KEY: 'k' };
  const standIn = () => {
    const inner = markerFake();
    const calls: string[] = [];
    return { calls, provider: { complete: (r: Parameters<typeof inner.complete>[0]) => (calls.push(r.model), inner.complete(r)) } };
  };

  it('fails closed by default on any world with a chain, and only where the options say otherwise', () => {
    const live = {} as NonNullable<PublicWorldOptions['live']>;
    expect(requiresLiveJudges({ live })).toBe(true);
    expect(requiresLiveJudges({ live, requireLiveJudges: false })).toBe(false);
    expect(requiresLiveJudges({})).toBe(false);
    expect(requiresLiveJudges({ requireLiveJudges: true })).toBe(true);
  });

  it('declines a judged offer with a clear reason, says so in discovery, and still accepts a checks-only offer', async () => {
    const { urls } = await serve({ env: incomplete, requireLiveJudges: true });
    const index = ((await (await fetch(`${urls[0]}/`)).json()) as J).demo;
    expect(index.judges).toMatchObject({ panel: 'unavailable', registry: { uri: LIVE_REGISTRY_2_URI }, missing: ['HOLDBACK_OPENAI_COMPATIBLE_API_KEY', 'HOLDBACK_OPENAI_COMPATIBLE_BASE_URL', 'HOLDBACK_GOOGLE_API_KEY'], judgedDeals: { accepting: false, resumesAt: null } });
    expect(JSON.stringify(index)).not.toContain('"k"');
    const notes = ((await discovery(urls)) as J).notes.join('\n');
    expect(notes).toMatch(/judges_unconfigured/);
    const { offer, seller } = await rubricOffer(urls);
    expect(offer.state.notices.join(' ')).toMatch(/judges_unconfigured: .*HOLDBACK_OPENAI_COMPATIBLE_API_KEY/);
    let state: J;
    for (const end = Date.now() + 10_000; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
      state = await seller.call('GET', `/v1/commitments/${offer.id}`);
      if (state.notices?.some((n: string) => /declined this offer/.test(n))) break;
    }
    expect(state!.escrowState).toBe('Offered');
    expect(state!.notices.join(' ')).toMatch(/declined this offer: judges_unconfigured:/);
    const plain = await rubricOffer(urls, { checksOnly: true });
    expect((await plain.buyer.waitFor(plain.offer.id, ['AcceptedByAdjudicator'], 10_000)).escrowState).toBe('AcceptedByAdjudicator');
  }, 90_000);

  it('with every variable present (a stand-in for the models), accepts a judged offer', async () => {
    const { provider } = standIn();
    const { urls } = await serve({ judgeProvider: provider, requireLiveJudges: true });
    expect(((await (await fetch(`${urls[0]}/`)).json()) as J).demo.judges).toMatchObject({ panel: 'live', judgedDeals: { accepting: true } });
    const { offer, buyer } = await rubricOffer(urls);
    expect((await buyer.waitFor(offer.id, ['AcceptedByAdjudicator'], 10_000)).escrowState).toBe('AcceptedByAdjudicator');
  }, 90_000);

  it('SimChain with no keys keeps scripted judges, and every scripted verdict says so', async () => {
    const { urls } = await serve({});
    expect(((await (await fetch(`${urls[0]}/`)).json()) as J).demo.judges).toMatchObject({ panel: 'scripted' });
    const d = await rubricDeal(urls, DIFF);
    const record = (await d.buyer.call('GET', `/v1/commitments/${d.id}/judgment`)) as J;
    for (const m of record.panel.members) expect(m.model).toMatch(/^placeholder-/);
  }, 90_000);

  it('a judgment under way when the configuration turns incomplete abstains, and no scripted verdict stands in', async () => {
    const storage = new MemoryStorage();
    const { provider } = standIn();
    const a = await serve({ judgeProvider: provider }, storage);
    const { offer, buyer, seller } = await rubricOffer(a.urls);
    await buyer.waitFor(offer.id, ['AcceptedByAdjudicator']);
    await buyer.agreeAndFund(offer.terms, 40_000_000n);
    await a.close();
    running.splice(running.indexOf(a), 1);
    const b = await serve({ env: incomplete, requireLiveJudges: true }, storage);
    for (const x of [buyer, seller]) x.operators.splice(0, x.operators.length, ...b.urls);
    await seller.deliver(offer.terms, new TextEncoder().encode(DIFF));
    const escalated = await buyer.waitFor(offer.id, ['Escalated', 'Released', 'Refunded'], 40_000);
    expect(escalated.escrowState).toBe('Escalated');
    const record = (await buyer.call('GET', `/v1/commitments/${offer.id}/judgment`)) as J;
    expect(record.aggregate.decision).toBe('escalate');
    for (const m of record.panel.members) {
      expect(m.status).toBe('error');
      expect(JSON.stringify(m)).not.toMatch(/fake judge/);
    }
  }, 120_000);
});

describe('a stored sim world whose journal an older build wrote (crow-spec ADR-0072, D133)', () => {
  type Stored = { storage: MemoryStorage; digest: string; sellerKey: Hex; buyer: string; id: Hex32; offerWithBodies: [string, J] };
  const dump = async (s: MemoryStorage) => s.list({ prefix: '' });
  const offerEntryOf = async (s: MemoryStorage, id: Hex32): Promise<[string, J]> =>
    [...(await s.list<J>({ prefix: 'j:' }))].find(([, e]) => e.op === 'submit' && e.submission.kind === 'offer' && e.submission.commitment.id === id)!;
  async function prunedAtTheFinalState(s: MemoryStorage, id: Hex32): Promise<void> {
    for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
      if ([...(await s.list<J>({ prefix: 'j:' }))].some(([, e]) => e.op === 'prune' && e.commitmentId === id)) return;
    }
    throw new Error(`the world never pruned ${id}'s bodies from its journal`);
  }
  async function settledWorld(profile: 'full' | 'phase_one', keepProfile: boolean): Promise<Stored> {
    const storage = new MemoryStorage();
    const w = await serve({ simProfile: profile }, storage);
    const index = ((await (await fetch(`${w.urls[0]}/`)).json()) as J).demo;
    const sellerKey = generatePrivateKey();
    const seller = new Agent(w.urls, sellerKey, nacl.randomBytes(32));
    const buyer = freshAgent(w.urls);
    for (const a of [buyer, seller]) await a.call('POST', '/v1/faucet', { address: a.address });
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
    const offerWithBodies = structuredClone(await offerEntryOf(storage, offer.id as Hex32));
    await buyer.agreeAndFund(offer.terms, 30_000_000n);
    await seller.deliver(offer.terms, new TextEncoder().encode('customer_id,email\n1,ada@example.com\n'));
    expect((await buyer.waitFor(offer.id, ['Released', 'Refunded'])).escrowState).toBe('Released');
    await prunedAtTheFinalState(storage, offer.id as Hex32);
    await w.close();
    running.splice(running.indexOf(w), 1);
    if (!keepProfile) {
      const meta = (await storage.get<Record<string, unknown>>('meta'))!;
      delete meta['profile'];
      await storage.put({ meta });
    }
    return { storage, digest: w.world.digest(), sellerKey, buyer: buyer.address, id: offer.id as Hex32, offerWithBodies };
  }
  const journalOf = async (s: MemoryStorage) => [...(await s.list<J>({ prefix: 'j:' }))];
  const resignedWithAppealWindow = async (w: Stored, [key, stored]: [string, J]): Promise<Record<string, unknown>> => {
    const e = structuredClone(stored);
    const c = e.submission.commitment;
    c.timing.appealWindowSec = 300;
    const terms = offeredTermsOf(c);
    c.id = commitmentId(terms);
    c.signatures = { seller: await signTerms(w.sellerKey, holdbackDomain(SIM_CHAIN_ID), terms as AnyCommitmentTerms) };
    return { [key]: e };
  };
  const withReservedBond = async (w: Stored): Promise<Record<string, unknown>> => {
    const [key, e] = (await journalOf(w.storage)).find(([, e]) => e.op === 'submit' && e.submission.kind === 'adjudicator_accept')!;
    const { signature: _drop, ...unsigned } = e.submission.message;
    void _drop;
    const message = { ...unsigned, bondReserved: { token: 'tUSD', amount: '25000000' } };
    const secret = (await w.storage.get<{ secret: string }>('meta'))!.secret;
    e.submission.message = { ...message, signature: await signMessage(testAccount(`demo-adjudicator-a/${secret}`).privateKey, holdbackDomain(SIM_CHAIN_ID), message) };
    return { [key]: e };
  };
  const withAppealWindowPruned = async (w: Stored) => {
    const entry = await offerEntryOf(w.storage, w.id);
    expect(isPruned(entry[1].submission.commitment)).toBe(true);
    return resignedWithAppealWindow(w, entry);
  };
  const withAppealWindowAndBodies = async (w: Stored) => {
    expect(isPruned(w.offerWithBodies[1].submission.commitment)).toBe(false);
    return resignedWithAppealWindow(w, w.offerWithBodies);
  };
  // A party appeal as an older build journaled it: not in phase one, nor on SimChain (crow-spec ADR-0072).
  const withPartyAppeal = async (w: Stored): Promise<Record<string, unknown>> => {
    const n = (await journalOf(w.storage)).length;
    const appeal = { commitmentId: w.id, appellant: 'buyer', appellantAddress: w.buyer, grounds: 'the work fails the terms', nonce: 1, signature: '0x' };
    // The removed submission kind, not in phase one, nor on SimChain, written as raw data.
    return { [`j:${String(n).padStart(12, '0')}`]: { op: 'submit', submission: { kind: 'appeal', appeal }, options: {} } };
  };
  const OLD_JOURNALS: Array<{ name: string; edit: (w: Stored) => Promise<Record<string, unknown>>; kind: string; problem: RegExp }> = [
    { name: 'terms with a non-zero appeal window, their bodies pruned at the final state', edit: withAppealWindowPruned, kind: 'offer', problem: /invalid_terms: timing\.appealWindowSec must be 0/ },
    { name: 'terms with a non-zero appeal window, their bodies still stored', edit: withAppealWindowAndBodies, kind: 'offer', problem: /invalid_terms: timing\.appealWindowSec must be 0/ },
    // A party appeal is not in phase one, nor on SimChain: the replay refuses this old entry.
    { name: 'a party appeal after the first decision', edit: withPartyAppeal, kind: 'appeal', problem: /invalid_terms: SimChain takes no submission of kind appeal/ },
    { name: 'an acceptance that reserved the price as a bond', edit: withReservedBond, kind: 'adjudicator_accept', problem: /acceptance_mismatch: no adjudicator bond exists/ },
  ];

  it.each(OLD_JOURNALS)('a full-profile journal with $name fails to open with one clear error and leaves storage as it was', async ({ edit, kind, problem }) => {
    const w = await settledWorld('full', false);
    await w.storage.put(await edit(w));
    const before = await dump(w.storage);
    const opened = PublicWorld.open({ storage: w.storage, env: {}, minWindowSec: 2 });
    await expect(opened).rejects.toThrow(/^this sim world's journal was written under rules this build no longer runs \(party appeals and bonds left SimChain, crow-spec ADR-0072\): journal entry \d+ /);
    const message = await opened.catch((e: Error) => e.message);
    expect(message).toContain(`(${kind}) was refused`);
    expect(message).toMatch(problem);
    expect(message).toMatch(/Open the world with the build that wrote it, or start a new sim world name \(WORLD_NAMES\.sim\)\.$/);
    expect(await dump(w.storage)).toEqual(before);
  }, 60_000);

  it.each([
    { name: 'a world with no stored profile and none of those features', profile: 'full' as const, keepProfile: false },
    { name: 'a phase-one world', profile: 'phase_one' as const, keepProfile: true },
  ])('$name still opens and replays to the same digest', async ({ profile, keepProfile }) => {
    const w = await settledWorld(profile, keepProfile);
    const again = await serve({ minWindowSec: 99 }, w.storage, undefined, { passes: false });
    expect(again.world.digest()).toBe(w.digest);
    expect((again.world.chain as unknown as { profile: string }).profile).toBe(profile);
  }, 60_000);
});
