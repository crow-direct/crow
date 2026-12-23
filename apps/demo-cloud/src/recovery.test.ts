import nacl from 'tweetnacl';
import { generatePrivateKey } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent } from '../../../examples/agent.ts';
import { MemoryStorage } from './storage.js';
import { carryBack } from './recovery.js';
import worker, { World, type Env } from './worker.js';
import { repostWaitOpen } from './world.js';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const URLS = ['http://127.0.0.1:8787', 'http://localhost:8788'] as const;
const KEY = 'ab'.repeat(32);

class HistoryStorage extends MemoryStorage {
  alarm: number | null = null;
  writes = 0;
  next: string | undefined;
  readonly history = new Map<string, { at: number; rows: Map<string, unknown> }>();

  override async put(entries: Record<string, unknown>): Promise<void> {
    this.writes++;
    await super.put(entries);
  }
  transaction = <T>(closure: (txn: HistoryStorage) => Promise<T>): Promise<T> => closure(this);
  getAlarm = async () => this.alarm;
  setAlarm = async (at: number) => void (this.alarm = at);
  async mark(): Promise<string> {
    const bookmark = `${String(this.history.size).padStart(8, '0')}-00000000-00005144-${'ab'.repeat(16)}`;
    this.history.set(bookmark, { at: Date.now(), rows: await this.list({ prefix: '' }) });
    return bookmark;
  }
  getCurrentBookmark = () => this.mark();
  getBookmarkForTime = async (at: number) => [...this.history].filter(([, h]) => h.at <= at).at(-1)![0];
  onNextSessionRestoreBookmark = async (bookmark: string) => {
    if (!this.history.has(bookmark)) throw new Error('no such bookmark');
    this.next = bookmark;
    return this.mark();
  };
  async session(): Promise<void> {
    if (!this.next) return;
    const { rows } = this.history.get(this.next)!;
    this.next = undefined;
    for (const k of (await this.list({ prefix: '' })).keys()) await this.delete([k]);
    for (const [k, v] of rows) await super.put({ [k]: v });
  }
}

function service() {
  const storage = new HistoryStorage();
  let restarted: Promise<void> | undefined;
  let object: World;
  let env: Record<string, string> = {};
  const carry = new MemoryStorage();
  let carryObject: World | undefined;
  const WORLD = { idFromName: (name: string) => name, get: (id: string) => (id.startsWith('carry:') ? (carryObject ??= new World({ storage: carry as never, blockConcurrencyWhile: <T>(f: () => Promise<T>) => f() }, { ...envs[0]!, ...env })) : object) };
  const envs: Env[] = ['0', '1'].map((NODE_INDEX) => ({ WORLD: WORLD as never, NODE_INDEX, SETTLEMENT: 'sim', MIN_WINDOW_SEC: '2' }));
  const state = { storage, id: { toString: () => 'world-id' }, blockConcurrencyWhile: <T>(f: () => Promise<T>) => f(), abort: () => void (restarted = storage.session().then(boot)) };
  const boot = () => void ((object = new World(state, { ...envs[0]!, ...env })), (carryObject = undefined));
  boot();
  vi.stubGlobal('fetch', (input: string, init?: RequestInit) => worker.fetch(new Request(input, init), envs[input.startsWith(URLS[1]) ? 1 : 0]!));
  return {
    storage,
    carry,
    deploy: (next: Record<string, string>) => ((env = next), boot()),
    alarm: () => object.alarm(),
    restarted: async () => {
      for (let i = 0; i < 50 && !restarted; i++) await new Promise((r) => setTimeout(r, 20));
      await restarted;
    },
  };
}

const ask = async (body: unknown, key = KEY, url: string = URLS[0]) => {
  const res = await fetch(`${url}/recovery`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as J };
};
const agent = () => new Agent([...URLS], generatePrivateKey(), nacl.randomBytes(32));
const start = async () => ((await (await fetch(`${URLS[0]}/`)).json()) as J).demo.adjudicators.map((a: J) => a.address) as string[];

beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'] }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('stopping the service and restoring its stored data', () => {
  it('without RECOVERY_KEY the path is an unknown route, whatever the request carries', async () => {
    service();
    expect((await ask({ action: 'look' })).status).toBe(404);
    expect((await ask({ action: 'restore', bookmark: `00000000-00000000-00005144-${'ab'.repeat(16)}` })).status).toBe(404);
  });

  it.each([['a full key', KEY], ['a malformed one', 'short']])('with %s set, both nodes answer 503, nothing is written, and the alarm only sets the next one', async (_name, value) => {
    const s = service();
    await start();
    s.deploy({ RECOVERY_KEY: value });
    const writes = s.storage.writes;
    for (const url of URLS) {
      const res = await fetch(`${url}/v1/status`);
      expect([res.status, res.headers.get('retry-after'), ((await res.json()) as J).title]).toEqual([503, '300', 'Stopped for recovery']);
      expect((await fetch(`${url}/v1/faucet`, { method: 'POST', body: '{}' })).status).toBe(503);
    }
    await s.alarm();
    expect(s.storage.alarm).toBe(Date.now() + 60_000);
    expect(s.storage.writes).toBe(writes);
  });

  it.each([['no key', ''], ['another key', 'cd'.repeat(32)], ['a malformed key that matches', 'short']])('%s opens nothing', async (_name, given) => {
    const s = service();
    await start();
    s.deploy({ RECOVERY_KEY: given === 'short' ? 'short' : KEY });
    const r = await ask({ action: 'restore', bookmark: await s.storage.mark() }, given);
    expect([r.status, r.body.title, s.storage.next]).toEqual([503, 'Stopped for recovery', undefined]);
  });

  it('look, restore, look, start: the data is back at the moment asked for with the same judges; the undo bookmark brings the later data back', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const s = service();
    const judges = await start();
    const [early, late] = [agent(), agent()];
    await early.call('POST', '/v1/faucet', { address: early.address });
    await s.storage.mark();
    vi.setSystemTime(Date.now() + 60_000);
    const good = new Date().toISOString();
    vi.setSystemTime(Date.now() + 60_000);
    await late.call('POST', '/v1/faucet', { address: late.address });

    s.deploy({ RECOVERY_KEY: KEY });
    const look = await ask({ action: 'look', at: good });
    expect(look.status).toBe(200);
    expect(look.body.before.at).toBe(good);
    expect(look.body.stored.meta).toEqual({ start: expect.any(String), settlement: 'sim', rules: null });
    expect(JSON.stringify(look.body)).not.toContain((await s.storage.get<{ secret: string }>('meta'))!.secret);

    const restore = await ask({ action: 'restore', bookmark: look.body.before.bookmark });
    expect(restore.status).toBe(202);
    expect(warned.mock.calls.flat().join(' ')).toContain(`to undo it, restore ${restore.body.undo}`);
    await s.restarted();
    expect((await ask({ action: 'look' })).body.stored.meta).toEqual(look.body.stored.meta);
    s.deploy({});
    expect(await start()).toEqual(judges);
    const known = async (a: Agent) => (await fetch(`${URLS[0]}/v1/agents/${a.address}`)).status;
    expect([await known(early), await known(late)]).toEqual([200, 404]);

    s.deploy({ RECOVERY_KEY: KEY });
    await ask({ action: 'restore', bookmark: restore.body.undo });
    await new Promise((r) => setTimeout(r, 400));
    await s.restarted();
    s.deploy({});
    expect([await known(early), await known(late)]).toEqual([200, 200]);
  });

  it('a restore carries the judges\' keys and verdicts and the signed deletions over to the next session, and carry puts back only what is missing', async () => {
    const s = service();
    await start();
    await s.storage.put({ 'jr:0x0a': { decidedAt: '2026-12-17T10:00:00Z', v: 'old' }, 'jd:0x0b': 'kept before' });
    const mark = await s.storage.mark();
    const bytes = Uint8Array.from([1, 2, 3]);
    await s.storage.put({ 'dk:judge|0x0c': { secretKey: '0x01', publicKey: 'p' }, 'dkp:0x0c': { judge: { issuedAt: 'x' } }, 'jd:judge|0x0c|primary|1': { outcome: 'reject', bytes }, 'jrr:0x0c:primary:1': { r: 1 }, 'hr:0x0c': { until: 'y' }, 'tg:0x0c': { tag: 'gameplay:m-7k2q9x4d1c', at: 1 }, 'dl:0x0d': { signature: '0xsig' }, 'dlo:op2|0x0d': { signature: '0xsig2' }, 'jr:0x0a': { decidedAt: '2026-12-17T11:00:00Z', v: 'new' }, 'jd:0x0b': 'kept after', 'b:0x0e': { other: 'not carried' } });
    s.deploy({ RECOVERY_KEY: KEY });
    const restore = await ask({ action: 'restore', bookmark: mark });
    expect([restore.status, restore.body.carried]).toEqual([202, 13]);
    await s.restarted();
    expect(await s.storage.get('dk:judge|0x0c')).toBeUndefined();
    s.deploy({ RECOVERY_KEY: KEY });
    const back = await ask({ action: 'carry' });
    expect(back.body.carriedBack).toBe(11);
    expect(await s.storage.get('tgu:000000')).toEqual(['0x0e']);
    expect(await s.storage.get('dk:judge|0x0c')).toEqual({ secretKey: '0x01', publicKey: 'p' });
    expect(await s.storage.get('tg:0x0c')).toEqual({ tag: 'gameplay:m-7k2q9x4d1c', at: 1 });
    expect(await s.storage.get('jd:judge|0x0c|primary|1')).toEqual({ outcome: 'reject', bytes });
    expect(await s.storage.get('dl:0x0d')).toEqual({ signature: '0xsig' });
    expect(await s.storage.get('jr:0x0a')).toEqual({ decidedAt: '2026-12-17T11:00:00Z', v: 'new' });
    expect(await s.storage.get('jd:0x0b')).toBe('kept before');
    expect(await s.storage.get('b:0x0e')).toBeUndefined();
    expect((await s.carry.list({ prefix: '' })).size).toBe(0);
    expect((await ask({ action: 'carry' })).body.carriedBack).toBe(0);
  });

  it('a restore keeps each lost deal\'s tag state: a tagged deal posted again is tagged whatever the post sends, and an untagged one cannot gain a tag', async () => {
    const s = service();
    const [primary, fallback, appeal] = await start();
    const [seller, buyer] = [agent(), agent()];
    for (const a of [seller, buyer]) await a.call('POST', '/v1/faucet', { address: a.address });
    const signed = async () => {
      const request = {
        nonce: `0x${Buffer.from(nacl.randomBytes(32)).toString('hex')}`,
        disclosure: 'public',
        template: 'checks-only',
        clubId: 'demo-club',
        seller: seller.address,
        buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
        adjudicators: { primary, fallback, appeal },
        price: { token: 'tUSD', amount: '25000000' },
        deliverable: { kind: 'dataset', description: 'customers.csv', format: 'text/csv' },
        checks: [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] }],
      };
      const prepared = (await seller.call('POST', '/v1/prepare/offer', request)) as J;
      const { body } = await seller.sign(prepared, { kind: 'offer', request, registration: await seller.registration(primary!), rulebookHash: await seller.rulebookHash('demo-club') });
      return { id: prepared.commitmentId as string, body };
    };
    const post = async (body: J, key: string, tag?: string, url: string = URLS[0]) => {
      const r = await fetch(`${url}/v1/commitments`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key, ...(tag ? { 'holdback-tag': tag } : {}) }, body: JSON.stringify(body) });
      const b = (await r.json()) as J;
      return [r.status, b.tag ?? b.field ?? null];
    };
    const before = await signed();
    expect(await post(before.body, 'k-before')).toEqual([200, null]);
    const mark = await s.storage.mark();
    const [game, real] = [await signed(), await signed()];
    expect(await post(game.body, 'k-game', 'gameplay:m-7k2q9x4d1c')).toEqual([200, 'gameplay:m-7k2q9x4d1c']);
    expect(await post(real.body, 'k-real')).toEqual([200, null]);
    expect(await s.storage.get(`tg:${game.id}`)).toMatchObject({ tag: 'gameplay:m-7k2q9x4d1c' });

    s.deploy({ RECOVERY_KEY: KEY });
    expect((await ask({ action: 'restore', bookmark: mark })).status).toBe(202);
    await s.restarted();
    s.deploy({ RECOVERY_KEY: KEY });
    expect((await ask({ action: 'carry' })).status).toBe(200);
    s.deploy({});
    await start();
    const state = async (id: string) => (await fetch(`${URLS[0]}/v1/commitments/${id}`)).status;
    expect([await state(before.id), await state(game.id), await state(real.id)]).toEqual([200, 404, 404]);
    expect(await s.storage.get(`tg:${game.id}`)).toMatchObject({ tag: 'gameplay:m-7k2q9x4d1c' });
    expect(((await s.storage.list<string[]>({ prefix: 'tgu:' })).values().next().value as string[]).sort()).toEqual([before.id, real.id].sort());

    expect(await post(real.body, 'k-real-tagged', 'gameplay:hide-this-deal')).toEqual([400, 'Holdback-Tag']);
    expect(await post(real.body, 'k-real-again', undefined, URLS[1])).toEqual([200, null]);
    expect(await post(game.body, 'k-game-other', 'gameplay:another-ref')).toEqual([400, 'Holdback-Tag']);
    expect(await post(game.body, 'k-game-again', undefined, URLS[1])).toEqual([200, 'gameplay:m-7k2q9x4d1c']);
    expect(await post(before.body, 'k-before-tagged', 'gameplay:hide-older-deal')).toEqual([400, 'Holdback-Tag']);
    for (const url of URLS) {
      expect(((await (await fetch(`${url}/v1/commitments/${game.id}`)).json()) as J).tag).toBe('gameplay:m-7k2q9x4d1c');
      expect('tag' in ((await (await fetch(`${url}/v1/commitments/${real.id}`)).json()) as J)).toBe(false);
    }
    const fresh = await signed();
    expect(await post(fresh.body, 'k-fresh', 'gameplay:after-restore')).toEqual([200, 'gameplay:after-restore']);
  });

  it('a carry never brings back a deleted deal\'s keys or verdicts, and a carry left over 30 days gives nothing back', async () => {
    const s = service();
    await start();
    const mark = await s.storage.mark();
    await s.storage.put({ 'dk:judge|0x0f': { secretKey: '0x02' }, 'jd:judge|0x0f|primary|1': { outcome: 'accept' }, 'dl:0x0f': { signature: '0xsig' }, 'dk:judge|0x10': { secretKey: '0x03' } });
    s.deploy({ RECOVERY_KEY: KEY });
    await ask({ action: 'restore', bookmark: mark });
    await new Promise((r) => setTimeout(r, 400));
    await s.restarted();
    expect(await s.storage.get('dl:0x0f')).toBeUndefined();
    s.deploy({ RECOVERY_KEY: KEY });
    await ask({ action: 'carry' });
    expect([await s.storage.get('dl:0x0f'), await s.storage.get('dk:judge|0x0f'), await s.storage.get('jd:judge|0x0f|primary|1')]).toEqual([{ signature: '0xsig' }, undefined, undefined]);
    expect(await s.storage.get('dk:judge|0x10')).toEqual({ secretKey: '0x03' });

    await s.storage.delete(['dk:judge|0x10']);
    const later = await s.storage.mark();
    await s.storage.put({ 'dk:judge|0x10': { secretKey: '0x03' } });
    s.deploy({ RECOVERY_KEY: KEY });
    await ask({ action: 'restore', bookmark: later });
    await new Promise((r) => setTimeout(r, 400));
    await s.restarted();
    vi.setSystemTime(Date.now() + 31 * 86_400_000);
    s.deploy({ RECOVERY_KEY: KEY });
    await ask({ action: 'carry' });
    expect(await s.storage.get('dk:judge|0x10')).toBeUndefined();
    expect((await s.carry.list({ prefix: '' })).size).toBe(0);
  });

  it('a carried verdict keeps the most decided work, and a verdict secret erased on either side stays erased', async () => {
    const storage = new MemoryStorage();
    await storage.put({ 'vd:0x01': { decided: [], secret: { secretKey: '0x05' } }, 'vo:0x01': '2026-12-18T10:00:00Z', 'vd:0x02': { decided: ['old'], secret: { secretKey: '0x06' } }, 'vo:0x02': '2026-12-18T10:00:00Z' });
    await carryBack(storage, [
      ['vd:0x01', { decided: ['judged'] }],
      ['vd:0x02', { decided: [], secret: { secretKey: '0x06' } }],
      ['vd:0x03', { decided: [], secret: { secretKey: '0x07' } }],
      ['vo:0x03', '2026-12-18T11:00:00Z'],
    ]);
    expect([await storage.get('vd:0x01'), await storage.get('vo:0x01')]).toEqual([{ decided: ['judged'] }, undefined]);
    expect(await storage.get('vd:0x02')).toEqual({ decided: ['old'], secret: { secretKey: '0x06' } });
    expect(await storage.get('vd:0x03')).toEqual({ decided: [], secret: { secretKey: '0x07' } });
    expect(await storage.get('vo:0x03')).toBe('2026-12-18T11:00:00Z');
  });

  it('a start with no restore records no restore time; a restore records its own time, not the start\'s (review of crow#1394)', async () => {
    const s = service();
    await start();
    s.deploy({ RECOVERY_KEY: KEY });
    expect((await ask({ action: 'carry' })).status).toBe(200);
    expect(await s.storage.get('rs')).toBeUndefined();

    const mark = await s.storage.mark();
    const restoredAt = Date.now();
    await ask({ action: 'restore', bookmark: mark });
    await new Promise((r) => setTimeout(r, 400));
    await s.restarted();
    vi.setSystemTime(restoredAt + 600_000);
    s.deploy({ RECOVERY_KEY: KEY });
    await ask({ action: 'carry' });
    expect(await s.storage.get('rs')).toEqual({ at: restoredAt });
    await ask({ action: 'restored', at: new Date(restoredAt - 5_000).toISOString() });
    expect(await s.storage.get('rs')).toEqual({ at: restoredAt });

    const opened = Date.now();
    s.deploy({});
    expect(await start()).toBeDefined();
    expect(await s.storage.get('rs')).toEqual({ at: restoredAt, openedAt: opened });
    vi.setSystemTime(opened + 60_000);
    s.deploy({ RECOVERY_KEY: KEY });
    await ask({ action: 'look' });
    s.deploy({});
    await start();
    expect(await s.storage.get('rs')).toEqual({ at: restoredAt, openedAt: opened });
  });

  it.each([
    ['20 s after the first open, the restore 31 minutes before it', 'Released', 20_000, true],
    ['29 minutes after the first open', 'Released', 29 * 60_000, true],
    ['30 minutes after the first open', 'Released', 30 * 60_000, false],
    ['a refunded deal', 'Refunded', 20_000, false],
  ])('the wait for a re-posted delivery counts from World\'s first open after a restore, not the restore (review of crow#1413): %s', (_name, final, sinceOpen, open) => {
    const firstOpen = Date.parse('2026-12-18T07:00:00Z');
    expect(repostWaitOpen(final, firstOpen, firstOpen + sinceOpen)).toBe(open);
    expect(repostWaitOpen(final, null, firstOpen + sinceOpen)).toBe(false);
  });

  it('the carry object answers only with the key, like every recovery action', async () => {
    const s = service();
    await start();
    s.deploy({ RECOVERY_KEY: KEY });
    for (const action of ['carry-keep', 'carry-take', 'carry-drop', 'carry', 'restored']) expect((await ask({ action, rows: '[]' }, 'cd'.repeat(32))).status).toBe(503);
    expect(await s.storage.get('rs')).toBeUndefined();
    const marked = await ask({ action: 'restored' });
    expect([marked.status, await s.storage.get('rs')]).toEqual([200, { at: Date.now() }]);
  });

  it('look says when the stored data is gone, and makes no new keys', async () => {
    const s = service();
    s.deploy({ RECOVERY_KEY: KEY });
    const { body } = await ask({ action: 'look' });
    expect(body.stored).toEqual({ meta: null, deals: { total: 0, open: [], unreadable: [] }, deletionRecords: 0, openRelayerRows: 0, cursorBlock: null, guard: { registrations: [], deals: [] } });
    expect((await s.storage.list({ prefix: '' })).size).toBe(0);
  });

  it('look gives the bookmarks and names the damaged rows when deals cannot be read', async () => {
    const s = service();
    await start();
    await s.storage.put({ 'b:0x01': null, 'b:0x02': {}, 'b:0x03': { state: { kind: 'Held' } } });
    const at = new Date().toISOString();
    await s.storage.mark();
    vi.setSystemTime(Date.now() + 1000);
    s.deploy({ RECOVERY_KEY: KEY });
    const { status, body } = await ask({ action: 'look', at });
    expect([status, typeof body.now, typeof body.before.bookmark]).toEqual([200, 'string', 'string']);
    expect(body.stored.deals).toEqual({ total: 3, open: [{ id: '0x03', state: 'Held' }], unreadable: ['0x01', '0x02'] });
    expect(body.stored.guard.deals).toEqual([{ id: '0x03', state: 'Held', policyHash: undefined, registryHash: undefined, primary: undefined }]);
  });

  it('look lists what the deal guard needs: our judges\' policies and each open deal\'s policy, registry and primary', async () => {
    const s = service();
    const judges = await start();
    const terms = (n: number) => ({ adjudication: { adjudicator: judges[0]!.toUpperCase().replace('0X', '0x'), policyHash: `0xp${n}`, registryHash: `0xr${n}` } });
    await s.storage.put({ 'b:0x0a': { state: { kind: 'Delivered', terms: terms(1) } }, 'b:0x0b': { state: { kind: 'Released', terms: terms(2) } }, 'b:0x0c': { state: { kind: 'Released', terms: terms(3) }, behind: { stage: 'Escalated' } } });
    s.deploy({ RECOVERY_KEY: KEY });
    const { guard } = (await ask({ action: 'look' })).body.stored;
    expect(guard.registrations.map((r: J) => r.address).sort()).toEqual([...judges].map((a) => a.toLowerCase()).sort());
    expect(guard.registrations.every((r: J) => typeof r.policy?.screenVersion === 'string' && /^0x[0-9a-f]{64}$/.test(r.registryHash))).toBe(true);
    expect(guard.deals).toEqual([
      { id: '0x0a', state: 'Delivered', policyHash: '0xp1', registryHash: '0xr1', primary: judges[0]!.toLowerCase() },
      { id: '0x0c', state: 'Escalated', policyHash: '0xp3', registryHash: '0xr3', primary: judges[0]!.toLowerCase() },
    ]);
  });

  it('look gives the bookmarks when the stored data cannot be listed at all', async () => {
    const s = service();
    await start();
    s.deploy({ RECOVERY_KEY: KEY });
    const mark = await s.storage.mark();
    s.storage.getCurrentBookmark = async () => mark;
    vi.spyOn(s.storage, 'list').mockRejectedValue(new Error('disk image is malformed'));
    const { status, body } = await ask({ action: 'look' });
    expect([status, body.now, body.stored]).toEqual([200, mark, null]);
    expect(body.storedError).toBe('the stored data could not be summed up: disk image is malformed');
  });

  it('answers 502 with the reason when the storage refuses a bookmark, and does not restart', async () => {
    const s = service();
    await start();
    s.deploy({ RECOVERY_KEY: KEY });
    const r = await ask({ action: 'restore', bookmark: `99999999-00000000-00005144-${'cd'.repeat(16)}` });
    expect([r.status, r.body.error]).toEqual([502, 'the storage refused: no such bookmark']);
  });

  it.each([[{}], [{ action: 'wipe' }], [{ action: 'restore' }], [{ action: 'restore', bookmark: 'x y' }], [{ action: 'restore', bookmark: '0000000d-00000000-00005144-b2ca9819e58025' }], [{ action: 'restore', bookmark: '0000000D-00000000-00005144-B2CA9819E58025DB7AC01D59BAA7ACC4' }], [{ action: 'look', at: 'yesterday' }], [{ action: 'look', at: '2020-01-01T00:00:00Z' }], [{ action: 'look', at: '2999-01-01T00:00:00Z' }]])('refuses %j with 400 and changes nothing', async (body) => {
    const s = service();
    await start();
    s.deploy({ RECOVERY_KEY: KEY });
    expect((await ask(body)).status).toBe(400);
    expect(s.storage.next).toBeUndefined();
  });
});
