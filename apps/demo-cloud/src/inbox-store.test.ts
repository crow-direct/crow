import type { Address, InboxRequest } from '@holdback/core';
import { MemoryInboxStore, type InboxStore, type NewRequest } from '@holdback/operator';
import { describe, expect, it } from 'vitest';
import { MemoryStorage } from './index.js';
import { StorageInbox } from './inbox-store.js';

const T0 = Date.parse('2026-12-02T00:00:00Z');
const TO = '0x00000000000000000000000000000000000000aa' as Address;
const OTHER = '0x00000000000000000000000000000000000000bb' as Address;
const at = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z') as never;
const row = (i: number, to: Address, keepSec = 600): NewRequest => ({ id: `0x${i.toString(16).padStart(64, '0')}`, request: { type: 'Request', to } as InboxRequest, receivedAt: at(T0), retentionUntil: at(T0 + keepSec * 1000) });

class Counting extends MemoryStorage {
  bodies = 0;
  override async get<T = unknown>(key: string): Promise<T | undefined> {
    if (key.startsWith('rq:')) this.bodies++;
    return super.get<T>(key);
  }
}

async function walk(store: InboxStore, limit: number, now = T0 + 1000) {
  const pages: string[][] = [];
  let below = Infinity;
  for (;;) {
    const { rows, next } = await store.page(TO, now, { limit, below });
    pages.push(rows.map((r) => r.id));
    if (next === null) return pages;
    below = next;
  }
}

describe('a page of the request inbox (crow#1256)', () => {
  it('reads the bodies of the page it returns and no others', async () => {
    const storage = new Counting();
    const inbox = await StorageInbox.load(storage);
    for (let i = 0; i < 201; i++) await inbox.put(row(i, TO));
    const reads = async (f: () => Promise<unknown>) => {
      storage.bodies = 0;
      await f();
      return storage.bodies;
    };
    expect(await reads(() => inbox.page(TO, T0, { limit: 1, below: Infinity }))).toBe(1);
    expect(await reads(() => walk(inbox, 200))).toBe(201);
  });

  it.each([1, 3, 4, 7, 200])('gives the same pages of %i from memory, from storage and after a restart, with expired rows and another address left out', async (limit) => {
    const storage = new Counting();
    const stores: InboxStore[] = [new MemoryInboxStore(), await StorageInbox.load(storage)];
    for (const s of stores) for (let i = 0; i < 14; i++) await s.put(row(i, i % 5 === 4 ? OTHER : TO, i % 4 === 0 ? 1 : 600));
    const now = T0 + 2000;
    const want = [13, 11, 10, 7, 6, 5, 3, 2, 1].map((i) => row(i, TO).id);
    const restarted = await StorageInbox.load(storage);
    const [memory, stored, again] = [await walk(stores[0]!, limit, now), await walk(stores[1]!, limit, now), await walk(restarted, limit, now)];
    expect(memory.flat()).toEqual(want);
    expect(memory).toHaveLength(Math.ceil(want.length / limit));
    expect([stored, again]).toEqual([memory, memory]);
  });

  it('keeps paging past a body that is missing', async () => {
    const storage = new Counting();
    const inbox = await StorageInbox.load(storage);
    for (let i = 0; i < 5; i++) await inbox.put(row(i, TO));
    await storage.delete([`rq:${row(3, TO).id}`]);
    expect((await walk(inbox, 2)).flat()).toEqual([4, 2, 1, 0].map((i) => row(i, TO).id));
  });
});
