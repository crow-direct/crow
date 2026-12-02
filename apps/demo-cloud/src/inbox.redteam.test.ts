// N268 red team of the request inbox (ADR-0057, T-654): the World's store. Moved from apps/operator, which must not
// import demo-cloud. The wedge (H1) and the amplification (H2) are fixed: the tests now pin the fixed behaviour.
import { holdbackDomain, signMessage, type Address, type InboxRequest } from '@holdback/core';
import { generateEncryptionKeyPair, sealProposal } from '@holdback/core/crypto';
import type { NewRequest } from '@holdback/operator';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { MemoryStorage, PublicWorld } from './index.js';
import { StorageInbox } from './inbox-store.js';

const ZERO32 = `0x${'00'.repeat(32)}` as const;
const sellerKeys = generateEncryptionKeyPair();

const fakeRow = (i: number, to: Address, bytes: number, now: number, retentionSec = 604_800): NewRequest => ({
  id: `0x${i.toString(16).padStart(64, '0')}` as `0x${string}`,
  request: { type: 'Request', from: to, to, sealed: { ciphertext: 'A'.repeat(bytes), envelope: { scheme: 'x25519-xsalsa20poly1305', ciphertext: 'B'.repeat(100) } }, nonce: ZERO32, expiresAt: '9999-12-31T23:59:59Z', signature: `0x${'00'.repeat(65)}` } as InboxRequest,
  receivedAt: new Date(now).toISOString().replace('.000Z', 'Z') as never,
  retentionUntil: new Date(now + retentionSec * 1000).toISOString().replace('.000Z', 'Z') as never,
});

describe('attack.inbox-wedge (fixed, H1): more than 128 rows expiring together', () => {
  it('StorageInbox.put and .list delete 129 passed rows in chunks and keep working, after a reopen too', async () => {
    const storage = new MemoryStorage();
    const inbox = await StorageInbox.load(storage);
    const t0 = Date.parse('2026-12-02T00:00:00Z');
    const to = '0x00000000000000000000000000000000000000aa' as Address;
    for (let i = 0; i < 129; i++) await inbox.put(fakeRow(i, to, 10, t0, 60));
    const later = t0 + 120_000;
    expect((await inbox.put(fakeRow(999, '0x00000000000000000000000000000000000000bb' as Address, 10, later))).stored).toBe(true);
    expect(await inbox.list(to, later)).toEqual([]);
    expect(inbox.count()).toBe(1);
    expect((await storage.list({ prefix: 'rq' })).size).toBe(2);
    const reopened = await StorageInbox.load(storage);
    expect((await reopened.put(fakeRow(1000, '0x00000000000000000000000000000000000000cc' as Address, 10, later + 86_400_000))).stored).toBe(true);
  });

  it('end to end on the public World: 129 short-lived requests, then later posts still answer 200', async () => {
    let now = Date.parse('2026-12-02T09:00:00Z');
    const world = await PublicWorld.open({ storage: new MemoryStorage(), env: {}, now: () => now, rateLimit: { writes: 100_000, reads: 100_000, windowMs: 60_000 } });
    const call = async (path: string, init: RequestInit, client: string) => world.fetch(new Request(`http://127.0.0.1${path}`, init), { node: 0, origin: 'http://127.0.0.1', client });
    const d = (await (await call('/.well-known/holdback.json', {}, 'x')).json()) as { domain: { chainId: number; verifyingContract: Address }; settlementTime: string };
    const domain = holdbackDomain(d.domain.chainId, d.domain.verifyingContract);
    const soon = new Date(Date.parse(d.settlementTime) + 60_000).toISOString().replace('.000Z', 'Z');
    const victimSeller = privateKeyToAccount(generatePrivateKey()).address;
    const sealed = await sealProposal(new TextEncoder().encode('{}'), sellerKeys.publicKey);
    const postOne = async (i: number, expiresAt: string, client: string) => {
      const k = generatePrivateKey();
      const m = { type: 'Request' as const, from: privateKeyToAccount(k).address, to: victimSeller, sealed, nonce: `0x${i.toString(16).padStart(64, '0')}`, expiresAt };
      const body = JSON.stringify({ ...m, signature: await signMessage(k, domain, m as never) });
      return (await call('/v1/requests', { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': `w-${i}` }, body }, client)).status;
    };
    const statuses: number[] = [];
    for (let i = 0; i < 129; i++) statuses.push(await postOne(i, soon, `10.0.0.${i % 3}`));
    expect(statuses.every((s) => s === 200)).toBe(true);
    now += 120_000;
    const after = await postOne(500, '2026-12-31T00:00:00Z', '10.0.1.1');
    now += 86_400_000;
    const nextDay = await postOne(501, '2026-12-31T00:00:00Z', '10.0.1.2');
    expect([after, nextDay]).toEqual([200, 200]);
    const status = await call('/v1/status', {}, '10.0.1.3');
    console.log(`[n268] after the wedge: GET /v1/status ${status.status}`);
  }, 60_000);
});

describe('attack.inbox-amplification (fixed, H2): memory holds an index, and a stream asks latest() before it lists', () => {
  it('measures one list() over 2,000 rows of 24 KB to one address, and the heap they hold', async () => {
    const storage = new MemoryStorage();
    const inbox = await StorageInbox.load(storage);
    const t0 = Date.parse('2026-12-02T00:00:00Z');
    const to = '0x00000000000000000000000000000000000000aa' as Address;
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < 2000; i++) await inbox.put(fakeRow(i, to, 24_000, t0));
    const held = process.memoryUsage().heapUsed - before;
    const runs = 10;
    const start = performance.now();
    for (let i = 0; i < runs; i++) await inbox.list(to, t0 + 1000);
    const ms = (performance.now() - start) / runs;
    const other = '0x00000000000000000000000000000000000000bb' as Address;
    const s2 = performance.now();
    for (let i = 0; i < runs; i++) await inbox.list(other, t0 + 1000);
    const emptyMs = (performance.now() - s2) / runs;
    console.log(`[n268] list() over 2000 x 24 KB rows: ${ms.toFixed(1)} ms per call to the flooded viewer, ${emptyMs.toFixed(2)} ms to an empty viewer; heap held by rows ${(held / 1e6).toFixed(0)} MB; a stream polls every 50 ms`);
    const s3 = performance.now();
    for (let i = 0; i < 1000; i++) await inbox.latest(to);
    const latestMs = (performance.now() - s3) / 1000;
    console.log(`[n268] latest() per call: ${latestMs.toFixed(4)} ms`);
    expect(latestMs).toBeLessThan(0.5);
    const index = JSON.stringify([...(inbox as unknown as { entries: Map<string, unknown> }).entries.values()]);
    console.log(`[n268] the store's own index for 2000 rows: ${index.length} bytes (bodies stay in storage)`);
    expect(index.length).toBeLessThan(2000 * 300);
  }, 120_000);
});
