import { readFileSync } from 'node:fs';
import nacl from 'tweetnacl';
import { packFiles, type PackedList } from '@holdback/core/crypto';
import { keccak256, stringToHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent } from '../../../examples/agent.ts';
import { adjudicatorTyped, recordFor, registrationMessageOf } from '../../../examples/e2e-adjudicator.ts';
import { jcsHash } from '../../../examples/verify.ts';
import { fileSellers, HOST_OPEN_FILE_DEALS, UNFINISHED_FETCHES } from './files.js';
import { MemoryStorage } from './storage.js';
import worker, { World, type Env } from './worker.js';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const URLS = ['http://127.0.0.1:8787', 'http://localhost:8788'];
const STORE = 'https://files.example.com/deal/';
const MINUTE = 60_000;
const sellerKey = generatePrivateKey();
const SELLER = privateKeyToAccount(sellerKey).address;

beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'] }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function host(sellers: string | null = SELLER) {
  const alarm = { at: null as number | null };
  const storage = Object.assign(new MemoryStorage(), { getAlarm: async () => alarm.at, setAlarm: async (at: number) => void (alarm.at = at) });
  const fetches: Promise<unknown>[] = [];
  const state = { storage, blockConcurrencyWhile: <T>(f: () => Promise<T>) => f(), waitUntil: (w: Promise<unknown>) => void fetches.push(w) };
  let object: World;
  const envs = ['0', '1'].map((NODE_INDEX) => ({ WORLD: { idFromName: (n: string) => n, get: () => object }, NODE_INDEX, SETTLEMENT: 'sim', MIN_WINDOW_SEC: '60', ...(sellers === null ? {} : { FILES_SELLERS: sellers }) }) as Env);
  const restart = () => void (object = new World(state, envs[0]!));
  restart();
  const store = new Map<string, Uint8Array>();
  const asked: string[] = [];
  const silent = { on: false };
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    if (!input.startsWith(STORE)) return worker.fetch(new Request(input, init), envs[input.startsWith(URLS[1]!) ? 1 : 0]!);
    asked.push(input);
    if (silent.on) return new Promise<Response>(() => undefined);
    const piece = store.get(input.slice(STORE.length));
    return piece ? new Response(Uint8Array.from(piece)) : new Response(null, { status: 404 });
  });
  const fire = async (until: number) => {
    while (alarm.at !== null && alarm.at <= until) {
      vi.setSystemTime(Math.max(alarm.at, Date.now()));
      alarm.at = null;
      await object.alarm();
      await Promise.all(fetches.splice(0));
    }
    vi.setSystemTime(Math.max(until, Date.now()));
  };
  const dieWhileFetching = async () => {
    const before = asked.length;
    vi.setSystemTime(Math.max(alarm.at!, Date.now()));
    alarm.at = null;
    await object.alarm();
    await vi.waitFor(() => expect(asked.length).toBe(before + 1));
    fetches.length = 0;
    restart();
  };
  const facts = ((await (await fetch(`${URLS[0]}/`)).json()) as J).demo;
  const agent = async (key = generatePrivateKey()) => {
    const a = new Agent(URLS, key, nacl.randomBytes(32));
    await a.call('POST', '/v1/faucet', { address: a.address });
    return a;
  };
  const offer = async (seller: Agent, over: { deliverWithinSec?: number; fundWithinSec?: number; primary?: number; judge?: string } = {}) => {
    const buyer = await agent();
    const judges = facts.adjudicators.map((a: J) => a.address) as string[];
    const [primary, fallback, appeal] = [...judges.slice(over.primary ?? 0), ...judges.slice(0, over.primary ?? 0)];
    const o = await seller.offer({
      disclosure: 'public', template: 'checks-only', clubId: facts.clubId, seller: seller.address,
      buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey }, adjudicators: { primary: over.judge ?? primary, fallback, appeal },
      price: { token: 'tUSD', amount: '5000000' }, deliverable: { kind: 'dataset', description: 'One flight', format: 'application/json' },
      checks: [{ id: 'files', type: 'files_present', required: true, list: '/files', stores: [STORE], maxBytes: 10_000, maxFiles: 5 }],
      timing: { offerExpiresInSec: 600, fundWithinSec: over.fundWithinSec ?? 900, deliverWithinSec: over.deliverWithinSec ?? 3600, judgeWithinSec: 300, fallbackWithinSec: 300, appealWindowSec: 0, appealDecideSec: 60 },
    });
    const view = () => buyer.call('GET', `/v1/commitments/${o.id}`);
    return { ...o, buyer, state: async () => (await view()).escrowState as string, says: async () => ((await view()).notices ?? []).join(' ') as string };
  };
  const sold = async (seller: Agent, over: Parameters<typeof offer>[1] = {}) => {
    const d = await offer(seller, over);
    await fire(Date.now() + 5_000);
    expect(await d.state()).toBe('AcceptedByAdjudicator');
    await d.buyer.agreeAndFund(d.terms, 10_000_000n);
    return d;
  };
  return { facts, storage, alarm, store, asked, silent, fire, restart, dieWhileFetching, agent, offer, sold };
}

async function packed() {
  const pieces = new Map<string, Uint8Array>();
  const content = Uint8Array.from({ length: 1500 }, (_, i) => i & 0xff);
  const list: PackedList = await packFiles([{ path: 'flight/photo.jpg', bytes: content.length, open: () => [content] }], { pieceBytes: 512, put: async (id, p) => void pieces.set(id.slice(7), p) });
  return { pieces, text: new TextEncoder().encode(JSON.stringify({ files: list })) };
}

describe("the files check on Crow's hosted judges (crow#1309)", () => {
  it('is off on every judge unless the setting names a seller', async () => {
    for (const [setting, lists] of [[null, false], ['', false], [SELLER, true]] as const) {
      await host(setting);
      const { items } = (await (await fetch(`${URLS[0]}/v1/adjudicators`)).json()) as J;
      expect(items.map((a: J) => a.checkKinds.includes('files_present'))).toEqual([lists, lists, lists]);
      vi.unstubAllGlobals();
    }
  });

  it('reads the setting as addresses, and a wrong entry turns the check off for everyone', async () => {
    expect(fileSellers(` ${SELLER} , ${SELLER.toLowerCase()},`)).toEqual([SELLER.toLowerCase()]);
    expect(() => fileSellers(`${SELLER}, 0x12`)).toThrow(/an entry that is not an address/);
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await host(`${SELLER}, 0x12`);
    const { items } = (await (await fetch(`${URLS[0]}/v1/adjudicators`)).json()) as J;
    expect(items.some((a: J) => a.checkKinds.includes('files_present'))).toBe(false);
    expect(said).toHaveBeenCalledWith(expect.stringContaining('FILES_SELLERS'));
  });

  it('the live setting holds at most one address, and a local run clears it', () => {
    const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
    expect(fileSellers((JSON.parse(read('../wrangler.op1.jsonc')) as J).vars.FILES_SELLERS).length).toBeLessThanOrEqual(1);
    expect(read('../scripts/dev.mjs')).toContain("'--var', 'FILES_SELLERS:'");
  });

  it('declines a seller that is not named before anything is paid', async () => {
    const h = await host();
    const d = await h.offer(await h.agent());
    await h.fire(Date.now() + 5_000);
    expect(await d.state()).toBe('Offered');
    expect(await d.says()).toContain('only from sellers it names');
    await expect(d.buyer.agreeAndFund(d.terms, 10_000_000n)).rejects.toThrow(/acceptance_missing/);
    expect(h.asked).toEqual([]);
  }, 90_000);

  it('counts open file deals over all three judges, also after a restart, and frees a place when one ends', async () => {
    const h = await host();
    const seller = await h.agent(sellerKey);
    const open = [];
    for (let i = 0; i < HOST_OPEN_FILE_DEALS; i++) open.push(await h.sold(seller, { primary: i }));
    h.restart();
    const next = await h.offer(seller, { primary: HOST_OPEN_FILE_DEALS });
    await h.fire(Date.now() + 5_000);
    expect(await next.state()).toBe('Offered');
    expect(await next.says()).toContain('file_deals_open');
    const { pieces, text } = await packed();
    for (const [k, p] of pieces) h.store.set(k, p);
    await seller.deliver(open[0]!.terms, text);
    await h.fire(Date.now() + MINUTE);
    expect([await open[0]!.state(), await next.state()]).toEqual(['Released', 'AcceptedByAdjudicator']);
  });

  it("leaves the place free when a stranger's own judge accepts a file deal that names Crow's judges next", async () => {
    const h = await host();
    const [stranger, judge] = [await h.agent(), await h.agent()];
    const ours = await judge.call('GET', `/v1/adjudicators/${h.facts.adjudicators[0].address}`);
    const body = recordFor({ policy: ours.policy, registry: ours.registry, fee: ours.fee, pool: { terms: ours.pool.terms } }, { address: judge.address, encryptionPublicKey: judge.encryptionPublicKey, role: 'primary' });
    const iso = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
    const envelope = { keyId: 'k', bodyHash: jcsHash(body), issuedAt: iso(Date.now()), nonce: keccak256(stringToHex('n')), expiresAt: iso(Date.now() + 86_400_000) };
    const signed = (m: J) => judge.account.signTypedData(adjudicatorTyped(m, judge.domain));
    await judge.call('POST', '/v1/adjudicators', { ...body, registration: { ...envelope, signature: await signed(registrationMessageOf({ ...body, registration: envelope })) } });
    const year = 365 * 86_400;
    const squat = await h.offer(stranger, { judge: judge.address, fundWithinSec: 10 * year, deliverWithinSec: 11 * year });
    const { adjudication: a, timing, price } = squat.terms;
    const accept = { type: 'AdjudicatorAcceptance', commitmentId: squat.id, adjudicator: judge.address, seedCommitment: keccak256(stringToHex('s')), policyHash: a.policyHash, registryHash: a.registryHash, fee: a.fee, bondReserved: { token: price.token, amount: '0' }, nonce: keccak256(stringToHex('a')), expiresAt: timing.offerExpiresAt };
    await judge.call('POST', `/v1/commitments/${squat.id}/acceptance`, { ...accept, signature: await signed(accept) });
    expect(await squat.state()).toBe('AcceptedByAdjudicator');
    await h.sold(await h.agent(sellerKey));
  });

  it('stops fetching a deal after the server died three times in the middle of it, and refunds it by the timeouts', async () => {
    const h = await host();
    const seller = await h.agent(sellerKey);
    const d = await h.sold(seller);
    const { pieces, text } = await packed();
    for (const [k, p] of pieces) h.store.set(k, p);
    h.silent.on = true;
    await seller.deliver(d.terms, text);
    for (let i = 0; i < UNFINISHED_FETCHES; i++) {
      await h.dieWhileFetching();
      await d.state();
    }
    h.silent.on = false;
    await h.fire(Date.now() + MINUTE);
    expect(await d.says()).toContain('so it does not fetch them again');
    await h.fire(Date.parse(d.terms.timing.fallbackBy) - 1_000);
    expect([h.asked.length, await d.state()]).toEqual([UNFINISHED_FETCHES, 'FallbackJudging']);
  });

  it('pays a whole delivery when the storage refuses to clear the count', async () => {
    const h = await host();
    const seller = await h.agent(sellerKey);
    const d = await h.sold(seller);
    const { pieces, text } = await packed();
    for (const [k, p] of pieces) h.store.set(k, p);
    const remove = h.storage.delete.bind(h.storage);
    vi.spyOn(h.storage, 'delete').mockImplementation(async (keys) => {
      if (keys.some((k) => k.startsWith('fs:'))) throw new Error('storage is busy');
      return remove(keys);
    });
    await seller.deliver(d.terms, text);
    await h.fire(Date.now() + MINUTE);
    expect([h.asked.length, await d.state()]).toEqual([pieces.size, 'Released']);
  });

  it('a fetch the server died in once starts again, and the deal is paid', async () => {
    const h = await host();
    const seller = await h.agent(sellerKey);
    const d = await h.sold(seller);
    const { pieces, text } = await packed();
    for (const [k, p] of pieces) h.store.set(k, p);
    h.silent.on = true;
    await seller.deliver(d.terms, text);
    await h.dieWhileFetching();
    h.silent.on = false;
    await d.state();
    await h.fire(Date.now() + MINUTE);
    expect(await d.state()).toBe('Released');
    expect((await h.storage.list({ prefix: 'fs:' })).size).toBe(0);
  });

  it('a last piece that lands a few seconds after the delivery is found, and the seller is paid with no return (crow#1504)', async () => {
    const h = await host();
    const seller = await h.agent(sellerKey);
    const d = await h.sold(seller);
    const { pieces, text } = await packed();
    const [last, ...rest] = [...pieces];
    for (const [k, p] of rest) h.store.set(k, p);
    await seller.deliver(d.terms, text);
    await h.fire(Date.now() + 4_000);
    expect(h.asked.some((u) => u.endsWith(last![0]))).toBe(true);
    h.store.set(...last!);
    await h.fire(Date.now() + 30_000);
    expect(await d.state()).toBe('Released');
  });

  it.each([
    ['the seller is paid once the file is there and it delivers again', true, 'Released'],
    ['the buyer reclaims the price when nothing new arrives by deliverBy', false, 'Refunded'],
  ])('a file missing for hours: the judge returns the delivery on the settlement, and %s', async (_name, arrives, end) => {
    const h = await host();
    const seller = await h.agent(sellerKey);
    const d = await h.sold(seller, { deliverWithinSec: 4 * 3600 });
    const { pieces, text } = await packed();
    const [first, ...rest] = [...pieces];
    for (const [k, p] of rest) h.store.set(k, p);
    await seller.deliver(d.terms, text);
    await h.fire(Date.now() + 50_000);
    expect(await d.state()).toBe('Delivered');
    expect(await d.says()).toContain('holds piece 1 of');
    await h.fire(Date.now() + 30_000);
    expect(await d.state()).toBe('Held');
    expect(await d.says()).toContain('returned the delivery for cure');
    const deliverBy = Date.parse(d.terms.timing.deliverBy);
    await h.fire(deliverBy - 30 * MINUTE);
    expect(await d.state()).toBe('Held');
    if (arrives) {
      h.store.set(...first!);
      await seller.deliver(d.terms, text);
    }
    await h.fire(Date.parse(d.terms.timing.judgeBy) - 1_000);
    if (!arrives) await d.buyer.call('POST', `/v1/commitments/${d.id}/triggers/reclaim`, {});
    expect(await d.state()).toBe(end);
  });
});
