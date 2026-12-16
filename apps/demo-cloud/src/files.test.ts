import { readFileSync } from 'node:fs';
import nacl from 'tweetnacl';
import { packFiles, type PackedList } from '@holdback/core/crypto';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent } from '../../../examples/agent.ts';
import { fileSellers, HOST_OPEN_FILE_DEALS } from './files.js';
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
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    if (!input.startsWith(STORE)) return worker.fetch(new Request(input, init), envs[input.startsWith(URLS[1]!) ? 1 : 0]!);
    asked.push(input);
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
  const facts = ((await (await fetch(`${URLS[0]}/`)).json()) as J).demo;
  const agent = async (key = generatePrivateKey()) => {
    const a = new Agent(URLS, key, nacl.randomBytes(32));
    await a.call('POST', '/v1/faucet', { address: a.address });
    return a;
  };
  const offer = async (seller: Agent, over: { deliverWithinSec?: number; primary?: number } = {}) => {
    const buyer = await agent();
    const judges = facts.adjudicators.map((a: J) => a.address) as string[];
    const [primary, fallback, appeal] = [...judges.slice(over.primary ?? 0), ...judges.slice(0, over.primary ?? 0)];
    const o = await seller.offer({
      disclosure: 'public', template: 'checks-only', clubId: facts.clubId, seller: seller.address,
      buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey }, adjudicators: { primary, fallback, appeal },
      price: { token: 'tUSD', amount: '5000000' }, deliverable: { kind: 'dataset', description: 'One flight', format: 'application/json' },
      checks: [{ id: 'files', type: 'files_present', required: true, list: '/files', stores: [STORE], maxBytes: 10_000, maxFiles: 5 }],
      timing: { offerExpiresInSec: 600, fundWithinSec: 900, deliverWithinSec: over.deliverWithinSec ?? 3600, judgeWithinSec: 300, fallbackWithinSec: 300, appealWindowSec: 0, appealDecideSec: 60 },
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
  return { alarm, store, asked, fire, restart, agent, offer, sold };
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

  it("the live setting names Crow's test seller, and a local run clears it", () => {
    const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
    expect(fileSellers((JSON.parse(read('../wrangler.op1.jsonc')) as J).vars.FILES_SELLERS)).toEqual(['0x143688fa3886debfb55294a0d8ab12daf55ef4dc']);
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

  it.each([
    ['pays when it arrived before deliverBy', true, 'Released'],
    ['refunds when it never arrived', false, 'Refunded'],
  ])('a file missing for hours: the judge looks again at deliverBy, and %s', async (_name, arrives, end) => {
    const h = await host();
    const seller = await h.agent(sellerKey);
    const d = await h.sold(seller, { deliverWithinSec: 4 * 3600 });
    const { pieces, text } = await packed();
    const [first, ...rest] = [...pieces];
    for (const [k, p] of rest) h.store.set(k, p);
    await seller.deliver(d.terms, text);
    await h.fire(Date.now() + MINUTE);
    expect(await d.says()).toContain('returned the delivery for cure');
    const deliverBy = Date.parse(d.terms.timing.deliverBy);
    await h.fire(deliverBy - 30 * MINUTE);
    if (arrives) h.store.set(...first!);
    await h.fire(Date.parse(d.terms.timing.judgeBy) - 1_000);
    expect(await d.state()).toBe(end);
  });
});
