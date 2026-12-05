import type { Hex32 } from '@holdback/core';
import type { StoredReport } from '@holdback/operator';
import { describe, expect, it } from 'vitest';
import { KvFeedbackStore, type KvNamespace } from './feedback-store.js';
import { MemoryStorage } from './storage.js';
import worker, { World, type Env } from './worker.js';

function fakeKv(): KvNamespace & { puts: Array<{ key: string; ttl?: number }> } {
  const data = new Map<string, string>();
  const puts: Array<{ key: string; ttl?: number }> = [];
  return {
    puts,
    get: async (key) => data.get(key) ?? null,
    put: async (key, value, options) => {
      data.set(key, value);
      puts.push({ key, ...(options?.expirationTtl ? { ttl: options.expirationTtl } : {}) });
    },
  };
}

const report = (id: string, fingerprint: Hex32, duplicateOf?: string): StoredReport => ({
  id,
  receivedAt: '2026-11-03T12:00:00Z',
  status: 'received',
  fingerprint,
  ...(duplicateOf ? { duplicateOf } : {}),
  report: { kind: 'docs', summary: 's', detail: 'd' },
  attached: { log: null, operatorId: 'demo-op-1', schemaVersion: '0.8', eventSeq: 0 },
  replies: [],
});

describe('KvFeedbackStore', () => {
  it('keeps a report and the first report of each fingerprint for 90 days', async () => {
    const kv = fakeKv();
    const store = new KvFeedbackStore(kv);
    const fp = `0x${'ab'.repeat(32)}` as Hex32;
    await store.add(report('r1', fp));
    await store.add(report('r2', fp, 'r1'));
    expect((await store.get('r1'))?.id).toBe('r1');
    expect(await store.get('nope')).toBeUndefined();
    expect(await store.firstWith(fp)).toBe('r1');
    expect(kv.puts.filter((p) => !p.key.startsWith('nf:'))).toEqual([
      { key: 'fb:r1', ttl: 7_776_000 },
      { key: `fp:${fp}`, ttl: 7_776_000 },
      { key: 'fb:r2', ttl: 7_776_000 },
    ]);
  });

  it('lists each new report as a random reference and its time, never its ID, keeping the newest 50', async () => {
    const kv = fakeKv();
    const store = new KvFeedbackStore(kv);
    for (let i = 0; i < 52; i++) await store.add(report(`id-${i}`, `0x${i.toString(16).padStart(64, '0')}` as Hex32));
    const notices = await store.notices();
    expect(notices).toHaveLength(50);
    expect(notices.every((n) => /^[0-9a-f]{16}$/.test(n.ref) && n.receivedAt === '2026-11-03T12:00:00Z' && Object.keys(n).length === 2)).toBe(true);
    expect(new Set(notices.map((n) => n.ref)).size).toBe(50);
    expect(await kv.get(`nf:ref:${notices.at(-1)!.ref}`)).toBe('id-51');
    expect(kv.puts.filter((p) => p.key.startsWith('nf:')).every((p) => p.ttl === 7_776_000)).toBe(true);
  });
});

describe('GET /v1/feedback/notices on the operator Worker', () => {
  it('answers a stored report with its reference and time, and none of its ID or content', async () => {
    const kv = fakeKv();
    const storage = Object.assign(new MemoryStorage(), { getAlarm: async () => null, setAlarm: async () => undefined });
    const state = { storage, blockConcurrencyWhile: <T>(f: () => Promise<T>) => f() };
    let object: World | undefined;
    const env: Env = { WORLD: { idFromName: (n: string) => n, get: () => (object ??= new World(state, env)) }, NODE_INDEX: '0', SETTLEMENT: 'sim', MIN_WINDOW_SEC: '2', FEEDBACK: kv };
    const call = (path: string, init: RequestInit = {}) => worker.fetch(new Request(`https://api.crow.direct${path}`, init), env);
    expect(await (await call('/v1/feedback/notices')).json()).toEqual({ items: [] });
    const filed = await call('/v1/feedback', { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 'k-notice' }, body: JSON.stringify({ kind: 'docs', summary: 'secret summary words', detail: 'secret detail words' }) });
    expect(filed.status).toBe(202);
    const id = ((await filed.json()) as { id: string }).id;
    const r = await call('/v1/feedback/notices');
    expect(r.headers.get('cache-control')).toBe('no-store');
    const text = await r.text();
    const items = (JSON.parse(text) as { items: Array<{ ref: string; receivedAt: string }> }).items;
    expect(items).toHaveLength(1);
    expect(Object.keys(items[0]!).sort()).toEqual(['receivedAt', 'ref']);
    expect(text).not.toContain(id);
    expect(text).not.toContain('secret');
  });
});
