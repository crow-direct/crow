import { existsSync, readFileSync } from 'node:fs';
import nacl from 'tweetnacl';
import { generatePrivateKey } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent } from '../../../examples/agent.ts';
import { MemoryStorage } from './storage.js';
import { SECURITY_TXT_URL } from './headers.js';
import { PublicWorld } from './world.js';
import * as entry from './worker.js';
import worker, { World, type Env } from './worker.js';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const URLS = ['http://127.0.0.1:8787', 'http://localhost:8788'];
const MINUTE = 60_000;
const LIVE = { HOLDBACK_ANTHROPIC_API_KEY: 'test', HOLDBACK_OPENAI_COMPATIBLE_API_KEY: 'test', HOLDBACK_OPENAI_COMPATIBLE_BASE_URL: 'https://judges.invalid/v1', HOLDBACK_GOOGLE_API_KEY: 'test' };

function deploy() {
  const alarm = { at: null as number | null, sets: 0, fired: 0 };
  const storage = Object.assign(new MemoryStorage(), {
    getAlarm: async () => alarm.at,
    setAlarm: async (at: number) => void ((alarm.at = at), alarm.sets++),
  });
  const state = { storage, blockConcurrencyWhile: <T>(f: () => Promise<T>) => f() };
  let object: World;
  const WORLD = { idFromName: (name: string) => name, get: () => object };
  const envs: Env[] = ['0', '1'].map((NODE_INDEX) => ({ WORLD, NODE_INDEX, SETTLEMENT: 'sim', MIN_WINDOW_SEC: '2' }));
  const restart = (env: Record<string, string> = {}) => void (object = new World(state, { ...envs[0]!, ...env }));
  restart();
  vi.stubGlobal('fetch', (input: string, init?: RequestInit) => worker.fetch(new Request(input, init), envs[input.startsWith(URLS[1]!) ? 1 : 0]!));
  return {
    alarm,
    storage,
    restart,
    async fire(until: number, info?: { isRetry?: boolean }) {
      while (alarm.at !== null && alarm.at <= until) {
        vi.setSystemTime(Math.max(alarm.at, Date.now()));
        alarm.at = null;
        alarm.fired++;
        await object.alarm(info);
      }
    },
  };
}

const agent = () => new Agent(URLS, generatePrivateKey(), nacl.randomBytes(32));

async function offered(timing: Record<string, number> = { judgeWithinSec: 60, fallbackWithinSec: 60, appealWindowSec: 0, appealDecideSec: 60 }) {
  const d = ((await (await fetch(`${URLS[0]}/`)).json()) as J).demo;
  const [seller, buyer] = [agent(), agent()];
  for (const a of [seller, buyer]) await a.call('POST', '/v1/faucet', { address: a.address });
  const [primary, fallback, appeal] = d.adjudicators.map((a: J) => a.address);
  const offer = await seller.offer({
    disclosure: 'public',
    template: 'checks-only',
    clubId: d.clubId,
    seller: seller.address,
    buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
    adjudicators: { primary, fallback, appeal },
    price: { token: 'tUSD', amount: '25000000' },
    deliverable: { kind: 'dataset', description: 'customers.csv', format: 'text/csv' },
    checks: [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] }],
    timing,
  });
  const state = async () => (await buyer.call('GET', `/v1/commitments/${offer.id}`)).escrowState as string;
  return { seller, buyer, offer, state };
}
const CSV = new TextEncoder().encode('customer_id,email\n1,ada@example.com\n');

beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'] }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the adjudicator alarm (T-057)', () => {
  it('reads and faucet grants arm no alarm; a deal arms one per adjudicator step, and none after it', async () => {
    const dep = deploy();
    const { seller, buyer, offer, state } = await offered();
    expect(dep.alarm.sets).toBe(1);
    expect(dep.alarm.at).toBe(Date.now() + 1000);
    await dep.fire(Date.now() + 15 * MINUTE);
    expect([await state(), dep.alarm.fired, dep.alarm.at]).toEqual(['AcceptedByAdjudicator', 1, null]);

    await buyer.agreeAndFund(offer.terms, 30_000_000n);
    expect(dep.alarm.sets).toBe(1);
    await seller.deliver(offer.terms, CSV);
    await dep.fire(Date.now() + 15 * MINUTE);
    expect([await state(), dep.alarm.fired, dep.alarm.sets, dep.alarm.at]).toEqual(['Released', 2, 2, null]);
  });

  it('a stuck case slows down; a write brings the alarm forward, and the fallback takes over at judgeBy', async () => {
    const dep = deploy();
    dep.restart(LIVE);
    const timing = { offerExpiresInSec: 30, fundWithinSec: 45, deliverWithinSec: 60, judgeWithinSec: 60, fallbackWithinSec: 60, appealWindowSec: 0, appealDecideSec: 60 };
    const { seller, buyer, offer, state } = await offered(timing);
    await dep.fire(Date.now() + 2000);
    await buyer.agreeAndFund(offer.terms, 30_000_000n);
    await seller.deliver(offer.terms, CSV);
    dep.restart();
    const start = Date.now();
    await dep.fire(start + 40_000);
    expect(await state()).toBe('Delivered');
    expect(dep.alarm.at! - Date.now()).toBe(32_000);

    const fresh = await offered();
    expect(dep.alarm.at).toBe(Date.now() + 1000);
    await dep.fire(Date.now() + 1000);
    expect(await fresh.state()).toBe('AcceptedByAdjudicator');

    const { deadlines } = await buyer.call('GET', `/v1/commitments/${offer.id}`);
    const judgeBy = Date.parse(deadlines.judgeBy);
    const said = async () => (((await buyer.call('GET', `/v1/commitments/${offer.id}`)).notices ?? []) as string[]).some((n) => /primary adjudicator .* cannot judge this deal: this build does not carry registry .*fallback adjudicator .* cannot judge it either/.test(n));
    await dep.fire(judgeBy - 1);
    expect(await said()).toBe(true);
    expect(dep.alarm.at).toBe(judgeBy);
    await dep.fire(judgeBy + 1000);
    expect(await said()).toBe(true);
    const events = (await buyer.call('GET', `/v1/commitments/${offer.id}/events?limit=200`)).items as J[];
    expect(events.some((e) => e.type === 'fallback.triggered')).toBe(false);
  });

  it('an overdue alarm (its handler threw) is retried within a second, not moved to a later takeover', async () => {
    const dep = deploy();
    dep.restart(LIVE);
    const { seller, buyer, offer } = await offered();
    await dep.fire(Date.now() + 2000);
    await buyer.agreeAndFund(offer.terms, 30_000_000n);
    await seller.deliver(offer.terms, CSV);
    dep.restart();
    await dep.fire(Date.now() + 20 * MINUTE);
    const { deadlines } = await buyer.call('GET', `/v1/commitments/${offer.id}`);
    expect(dep.alarm.at).toBe(Date.parse(deadlines.judgeBy));
    dep.alarm.at = Date.now() - 10_000;
    await buyer.call('GET', `/v1/commitments/${offer.id}`);
    expect(dep.alarm.at).toBe(Date.now() + 1000);
  });

  it('a restart mid-deal resumes on the next request, and a restart with nothing due arms nothing', async () => {
    const dep = deploy();
    const { state } = await offered();
    dep.alarm.at = null;
    dep.restart();
    expect(await state()).toBe('Offered');
    expect(dep.alarm.at).toBe(Date.now() + 1000);
    await dep.fire(Date.now() + MINUTE);
    expect(await state()).toBe('AcceptedByAdjudicator');

    dep.restart();
    const sets = dep.alarm.sets;
    expect(await state()).toBe('AcceptedByAdjudicator');
    expect([dep.alarm.sets, dep.alarm.at]).toEqual([sets, null]);
  });
});

describe('a pass that throws (T-604)', () => {
  async function failedPass(dep: ReturnType<typeof deploy>, o: { message?: string; isRetry?: boolean; during?: () => void } = {}) {
    const tick = vi.spyOn(PublicWorld.prototype as unknown as { tick(): void }, 'tick').mockImplementationOnce(() => {
      o.during?.();
      throw new Error(o.message ?? 'the RPC did not answer (test)');
    });
    try {
      await dep.fire(dep.alarm.at!, { isRetry: o.isRetry ?? false });
    } finally {
      tick.mockRestore();
    }
  }
  const warnings = () => vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  afterEach(() => void vi.restoreAllMocks());

  it('once: the alarm does not throw, logs one line, and the pass 1 s later takes the step', async () => {
    const warn = warnings();
    const dep = deploy();
    const { state } = await offered();
    await failedPass(dep);
    expect(warn.mock.calls).toEqual([['demo world: an adjudicator pass failed, and the alarm runs the next one in 1 s: the RPC did not answer (test)']]);
    expect(dep.alarm.at).toBe(Date.now() + 1000);
    await dep.fire(Date.now() + 1000);
    expect(await state()).toBe('AcceptedByAdjudicator');
  });

  it('cuts every URL in the line to its host, also one the RPC client rewrote from the configured string', async () => {
    const warn = warnings();
    const dep = deploy();
    dep.restart({ SEPOLIA_RPC_URLS: 'HTTPS://user:pass-secret@RPC.invalid:443/v3/path-secret' });
    await offered();
    await failedPass(dep, { message: 'HTTP request failed. URL: https://rpc.invalid/v3/path-secret Body: {} then wss://u:ws-secret@ws.invalid/k/ws-path-secret' });
    expect(warn.mock.calls[0]![0]).toMatch(/URL: https:\/\/rpc\.invalid\/… Body: \{\} then wss:\/\/ws\.invalid\/…$/);
    expect(warn.mock.calls[0]![0]).not.toMatch(/secret/);
  });

  it('again and again: waits 1, 2, 4 and 8 s, a read brings none forward, then it throws to the runtime; a good pass resets it', async () => {
    const warn = warnings();
    const dep = deploy();
    const { state } = await offered();
    const waits: number[] = [];
    for (let i = 0; i < 4; i++) {
      await failedPass(dep);
      const at = dep.alarm.at!;
      waits.push(at - Date.now());
      expect(await state()).toBe('Offered');
      expect(dep.alarm.at, `a read after failure ${i + 1}`).toBe(at);
    }
    expect(waits).toEqual([1000, 2000, 4000, 8000]);
    await expect(failedPass(dep)).rejects.toThrow('the RPC did not answer (test)');
    expect(dep.alarm.at, 'the World arms nothing for it').toBeNull();
    expect(warn.mock.calls.at(-1)![0]).toBe("demo world: an adjudicator pass failed, and the runtime's retries take it from here: the RPC did not answer (test)");
    await state();
    await dep.fire(dep.alarm.at!);
    expect(await state()).toBe('AcceptedByAdjudicator');
    await offered();
    await failedPass(dep);
    expect(dep.alarm.at).toBe(Date.now() + 1000);
  });

  it("a runtime retry that fails is rethrown, also in a new instance that has no count, so no loop starts over", async () => {
    warnings();
    const dep = deploy();
    await offered();
    dep.restart();
    await expect(failedPass(dep, { isRetry: true })).rejects.toThrow('the RPC did not answer (test)');
    expect(dep.alarm.at).toBeNull();
  });

  it('keeps an alarm a request set for sooner while the pass ran', async () => {
    warnings();
    const dep = deploy();
    await offered();
    for (let i = 0; i < 3; i++) await failedPass(dep);
    await failedPass(dep, { during: () => void (dep.alarm.at = Date.now() + 500) });
    expect(dep.alarm.at).toBe(Date.now() + 500);
  });
});

describe('a failed storage write (T-313)', () => {
  it('fails the request or the alarm that hit it; the next one runs on a fresh world with no restart, and the journal has no gap', async () => {
    const dep = deploy();
    const { state } = await offered();
    const put = dep.storage.put.bind(dep.storage);
    let failures = 0;
    dep.storage.put = async (entries) => {
      if (failures > 0 && Object.keys(entries).some((k) => k.startsWith('j:'))) {
        failures--;
        throw new Error('storage put failed (test)');
      }
      return put(entries);
    };

    const [unlucky, third] = [agent(), agent()];
    const grant = (a: Agent) => fetch(`${URLS[0]}/v1/faucet`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': `grant-${a.address}` }, body: JSON.stringify({ address: a.address }) });
    failures = 1;
    await expect(grant(unlucky)).rejects.toThrow('storage put failed (test)');
    expect((await grant(third)).status).toBe(200);
    expect(await state()).toBe('Offered');
    const granted = (await third.call('GET', `/v1/balances/${third.address}`)).amount as string;
    expect(BigInt(granted)).toBeGreaterThan(0n);
    expect((await third.call('GET', `/v1/balances/${unlucky.address}`)).amount).toBe('0');

    expect(dep.alarm.at).not.toBeNull();
    failures = 1;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await dep.fire(dep.alarm.at!);
    expect([failures, warn.mock.calls.length, dep.alarm.at! - Date.now()]).toEqual([0, 1, 1000]);
    warn.mockRestore();
    await dep.fire(dep.alarm.at!);
    expect(await state()).toBe('AcceptedByAdjudicator');

    const keys = [...(await dep.storage.list({ prefix: 'j:' })).keys()];
    expect(keys.length).toBeGreaterThan(0);
    expect(keys).toEqual(keys.map((_, i) => `j:${String(i).padStart(12, '0')}`));
    dep.restart();
    expect(await state()).toBe('AcceptedByAdjudicator');
    expect((await third.call('GET', `/v1/balances/${third.address}`)).amount).toBe(granted);
  });
});

describe('the SETTLEMENT variable (T-313)', () => {
  function binding() {
    const names: string[] = [];
    const forwarded: Request[] = [];
    const WORLD = {
      idFromName: (name: string) => (names.push(name), name),
      get: () => ({ fetch: async (r: Request) => (forwarded.push(r), new Response('from the world')) }),
    };
    return { names, forwarded, env: (SETTLEMENT?: string): Env => ({ WORLD, NODE_INDEX: '0', ...(SETTLEMENT === undefined ? {} : { SETTLEMENT }) }) };
  }
  const refused = async (r: Response) => {
    expect(r.status).toBe(500);
    expect(r.headers.get('content-type')).toBe('application/problem+json');
    const body = (await r.json()) as J;
    expect(body).toMatchObject({ type: 'internal', status: 500 });
    expect(body.detail).toMatch(/SETTLEMENT/);
    expect(body.detail).toMatch(/`sim`/);
    expect(body.detail).toMatch(/`sepolia`/);
    expect(body.detail).toMatch(/`base-sepolia`/);
    return body;
  };

  it('`sim` and `sepolia` each forward to their own world, and name the settlement to it', async () => {
    const record = JSON.parse(readFileSync(new URL('../../../contracts/deployments/sepolia.json', import.meta.url), 'utf8')) as { rules: string };
    for (const [value, name] of [['sim', 'holdback-public-demo-sim-2026-11-12'], ['sepolia', `holdback-public-demo-sepolia-${record.rules.toLowerCase()}`]] as const) {
      const b = binding();
      const r = await worker.fetch(new Request('https://api.crow.direct/v1/status', { headers: { 'x-holdback-settlement': 'spoofed' } }), b.env(value));
      expect(await r.text()).toBe('from the world');
      expect(b.names).toEqual([name]);
      expect(b.forwarded.map((f) => f.headers.get('x-holdback-settlement'))).toEqual([value]);
    }
  });

  it('`base-sepolia` is a world of its own, named by its own record; a build without that record serves nothing (crow#1147)', async () => {
    const record = new URL('../../../contracts/deployments/base-sepolia.json', import.meta.url);
    const b = binding();
    const r = await worker.fetch(new Request('https://api.crow.direct/v1/status'), b.env('base-sepolia'));
    if (existsSync(record)) {
      expect(b.names).toEqual([`holdback-public-demo-base-sepolia-${(JSON.parse(readFileSync(record, 'utf8')) as { rules: string }).rules.toLowerCase()}`]);
      return;
    }
    expect(r.status).toBe(500);
    expect(((await r.json()) as J).detail).toMatch(/settles on base-sepolia, and its build holds no usable deployment record/);
    expect([b.names, b.forwarded]).toEqual([[], []]);
  });

  it('a missing or unknown value answers 500, names the variable and its values, and forwards nothing', async () => {
    for (const value of [undefined, '', 'Sepolia', 'sepolia ', 'sepola', 'simchain', 'testnet', 'mainnet']) {
      const b = binding();
      const body = await refused(await worker.fetch(new Request('https://api.crow.direct/v1/status'), b.env(value)));
      expect(body.detail).toMatch(value === undefined ? /is not set/ : /is none of/);
      expect([b.names, b.forwarded]).toEqual([[], []]);
    }
    const b = binding();
    await refused(await worker.fetch(new Request('https://api.crow.direct/v1/status', { headers: { 'x-holdback-settlement': 'sim' } }), b.env()));
    expect([b.names, b.forwarded]).toEqual([[], []]);
  });

  it('the Durable Object refuses a request without a known settlement, and opens no world for it', async () => {
    let reads = 0;
    const storage = Object.assign(new MemoryStorage(), { getAlarm: async () => null, setAlarm: async () => undefined });
    const get = storage.get.bind(storage);
    storage.get = ((key: string) => (reads++, get(key))) as typeof storage.get;
    const state = { storage, blockConcurrencyWhile: <T>(f: () => Promise<T>) => (reads++, f()) };
    const object = new World(state, { WORLD: undefined as never, NODE_INDEX: '0', SETTLEMENT: 'sim' });
    for (const headers of [{}, { 'x-holdback-settlement': '' }, { 'x-holdback-settlement': 'Sepolia' }, { 'x-holdback-settlement': 'simchain' }]) {
      await refused(await object.fetch(new Request('http://127.0.0.1:8787/v1/status', { headers })));
    }
    expect(reads).toBe(0);
    const r = await object.fetch(new Request('http://127.0.0.1:8787/v1/status', { headers: { 'x-holdback-settlement': 'sim' } }));
    expect(r.status).toBe(200);
    expect(reads).toBeGreaterThan(0);
  });
});

describe('a server on a real network never opens an empty world by itself (crow#1337)', () => {
  const RULES = (JSON.parse(readFileSync(new URL('../../../contracts/deployments/sepolia.json', import.meta.url), 'utf8')) as { rules: string }).rules;
  const NOW = Date.parse('2026-12-17T12:00:00Z');
  const FOR_A_DAY = `${RULES} until 2026-12-18T12:00:00Z`;
  const said: string[] = [];
  function live(o: { NEW_WORLD?: string; rows?: Record<string, unknown>; SETTLEMENT?: string } = {}) {
    vi.setSystemTime(NOW);
    vi.stubGlobal('fetch', async () => Promise.reject(new Error('no network in this test')));
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void said.push(a.join(' ')));
    said.length = 0;
    const alarms: number[] = [];
    const storage = Object.assign(new MemoryStorage(), { getAlarm: async () => null, setAlarm: async (at: number) => void alarms.push(at) });
    const state = { storage, blockConcurrencyWhile: <T>(f: () => Promise<T>) => f() };
    const env = { WORLD: undefined as never, NODE_INDEX: '0', SETTLEMENT: o.SETTLEMENT ?? 'sepolia', SEPOLIA_RELAYER_KEY: `0x${'11'.repeat(32)}`, ...(o.NEW_WORLD === undefined ? {} : { NEW_WORLD: o.NEW_WORLD }) };
    const object = new World(state, env);
    return {
      storage,
      alarms,
      object,
      rows: async () => [...(await storage.list({ prefix: '' })).keys()],
      ready: storage.put(o.rows ?? {}),
      get: (settlement = 'sepolia') => object.fetch(new Request('https://api.crow.direct/v1/status', { headers: { 'x-holdback-settlement': settlement } })),
    };
  }
  afterEach(() => void vi.restoreAllMocks());

  it('answers 500 with the reason, logs it, stores nothing and sets no alarm, at every request', async () => {
    const w = live();
    for (let i = 0; i < 2; i++) {
      const r = await w.get();
      const body = (await r.json()) as J;
      expect([r.status, body.type]).toEqual([500, 'internal']);
      expect(body.detail).toContain(`no stored data for the rules contract ${RULES.toLowerCase()}`);
      expect(body.detail).toContain('docs/world-recovery.md');
    }
    expect(said.filter((l) => l.includes('no stored data'))).toHaveLength(2);
    expect([await w.rows(), w.alarms]).toEqual([[], []]);
  });

  it('an alarm on empty storage makes no simulation, throws nothing and sets no other alarm', async () => {
    const w = live();
    await w.object.alarm();
    expect(said.join(' ')).toContain('An alarm found no stored data');
    expect([await w.rows(), w.alarms, (await w.get()).status]).toEqual([[], [], 500]);
  });

  it('refuses stored data of another settlement, so a lost world that came back as a simulation is not served', async () => {
    const w = live({ rows: { meta: { secret: 'ab'.repeat(32), start: '2026-12-17T11:00:00Z', minWindowSec: 60, settlement: 'sim', profile: 'phase_one' } } });
    await w.ready;
    const r = await w.get();
    expect([r.status, ((await r.json()) as J).detail]).toEqual([500, expect.stringContaining('settles on sepolia, and its stored data is a world on sim')]);
  });

  it('opens a first world when a person has allowed it for these contracts, and keeps it once the permission is gone', async () => {
    const w = live({ NEW_WORLD: FOR_A_DAY });
    expect((await w.get()).status).toBe(200);
    expect(await w.storage.get<J>('meta')).toMatchObject({ settlement: 'sepolia', rules: RULES.toLowerCase() });
    const later = live();
    await later.storage.put(Object.fromEntries(await w.storage.list({ prefix: '' })));
    expect((await later.get()).status).toBe(200);
  });

  it.each([
    ['an expired time', `${RULES} until 2026-12-17T11:59:59Z`],
    ['a time more than 48 hours ahead', `${RULES} until 2026-12-19T12:00:01Z`],
    ['other contracts', `0x${'22'.repeat(20)} until 2026-12-18T12:00:00Z`],
    ['no time', RULES],
    ['a bare yes', 'true'],
  ])('a permission with %s allows nothing', async (_name, NEW_WORLD) => {
    const w = live({ NEW_WORLD });
    expect((await w.get()).status).toBe(500);
    expect(await w.rows()).toEqual([]);
  });

  it.each([['deals', { 'b:0x01': { state: { kind: 'Held' } } }], ['a stale cursor', { cursor: { block: '99999999', hash: '0x00' } }], ['a relayer row', { 'lane:1:0xabc:000000000004': {} }]])('a permission does not start a world over stored %s', async (_name, rows) => {
    const w = live({ NEW_WORLD: FOR_A_DAY, rows });
    await w.ready;
    const r = await w.get();
    expect([r.status, ((await r.json()) as J).detail]).toEqual([500, expect.stringContaining('holds rows and no record of its world')]);
    expect(await w.rows()).toEqual(Object.keys(rows));
  });

  it('a server on the simulation starts empty as before', async () => {
    expect((await live({ SETTLEMENT: 'sim' }).get('sim')).status).toBe(200);
  });
});

describe('security.txt on the API hostnames (T-574)', () => {
  const untouched: Env = { WORLD: { idFromName: () => { throw new Error('no world for security.txt'); }, get: () => { throw new Error('no world for security.txt'); } }, NODE_INDEX: '0' };

  it('a GET or a HEAD is redirected to the site\'s security.txt, with no world opened and no settlement needed', async () => {
    for (const host of ['api.crow.direct', 'api2.crow.direct']) {
      for (const method of ['GET', 'HEAD']) {
        const r = await worker.fetch(new Request(`https://${host}/.well-known/security.txt`, { method }), untouched);
        expect([r.status, r.headers.get('location')], `${method} ${host}`).toEqual([301, SECURITY_TXT_URL]);
      }
    }
  });

  it('names the file SECURITY.md points to, and redirects nothing else', async () => {
    expect(readFileSync(new URL('../../../SECURITY.md', import.meta.url), 'utf8')).toContain(SECURITY_TXT_URL);
    for (const r of [new Request('https://api.crow.direct/.well-known/security.txt', { method: 'POST', body: '{}' }), new Request('https://api.crow.direct/.well-known/security.txt.bak'), new Request('https://api.crow.direct/well-known/security.txt')]) {
      expect((await worker.fetch(r, untouched)).status, `${r.method} ${r.url}`).toBe(500);
    }
  });
});

describe('the Worker entry module (T-574)', () => {
  it('exports only the default handler and the Durable Object classes its wrangler configs name', () => {
    const classes = new Set<string>();
    for (const file of ['wrangler.op1.jsonc', 'wrangler.op2.jsonc']) {
      const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
      for (const m of text.matchAll(/"class_name":\s*"([A-Za-z_$][\w$]*)"/g)) classes.add(m[1]!);
    }
    expect([...classes]).toEqual(['World']);
    const named = Object.keys(entry).filter((k) => k !== 'default').sort();
    expect(named).toEqual([...classes].sort());
    for (const k of named) expect(typeof (entry as Record<string, unknown>)[k], k).toBe('function');
    expect(typeof (entry.default as { fetch?: unknown }).fetch).toBe('function');
  });
});
