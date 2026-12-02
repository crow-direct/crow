import type { Address, Hex32 } from '@holdback/core';
import type { InboxStore, NewRequest, StoredRequest } from '@holdback/operator';
import type { WorldStorage } from './storage.js';

const PREFIX = 'rq:';
const lc = (a: string) => a.toLowerCase();
const passed = (r: StoredRequest, now: number) => Date.parse(r.retentionUntil) <= now;

/**
 * ADR-0057: the World's request inbox, in Durable Object storage, which reads its own writes, so a seller that lists
 * right after a notice sees the request. Both operator nodes share it, as they share the ciphertext store. Rows hold
 * the signed request and its times only, never a client address. A row past its retentionUntil is deleted at the next
 * post or at its seller's next list.
 */
export class StorageInbox implements InboxStore {
  private constructor(
    private readonly storage: WorldStorage,
    private readonly rows: Map<string, StoredRequest>,
    private next: number,
  ) {}

  static async load(storage: WorldStorage): Promise<StorageInbox> {
    const rows = new Map([...(await storage.list<StoredRequest>({ prefix: PREFIX }))].map(([k, r]) => [k.slice(PREFIX.length), r] as const));
    const next = [...rows.values()].reduce((n, r) => Math.max(n, r.seq + 1), 0);
    return new StorageInbox(storage, rows, next);
  }

  count(): number {
    return this.rows.size;
  }

  async get(id: Hex32): Promise<StoredRequest | undefined> {
    const r = this.rows.get(id);
    return r && structuredClone(r);
  }

  async put(row: NewRequest): Promise<{ row: StoredRequest; stored: boolean }> {
    const now = Date.parse(row.receivedAt);
    const was = this.rows.get(row.id);
    if (was && !passed(was, now)) return { row: structuredClone(was), stored: false };
    const gone = [...this.rows.values()].filter((r) => passed(r, now) && r.id !== row.id);
    if (gone.length) {
      await this.storage.delete(gone.map((r) => `${PREFIX}${r.id}`));
      for (const r of gone) this.rows.delete(r.id);
    }
    const kept: StoredRequest = { ...structuredClone(row), seq: this.next };
    await this.storage.put({ [`${PREFIX}${kept.id}`]: kept });
    this.next++;
    this.rows.set(kept.id, kept);
    return { row: structuredClone(kept), stored: true };
  }

  async list(to: Address, now: number): Promise<StoredRequest[]> {
    const mine = [...this.rows.values()].filter((r) => lc(r.request.to) === lc(to)).sort((a, b) => a.seq - b.seq);
    const gone = mine.filter((r) => passed(r, now));
    if (gone.length) {
      await this.storage.delete(gone.map((r) => `${PREFIX}${r.id}`));
      for (const r of gone) this.rows.delete(r.id);
    }
    return mine.filter((r) => !passed(r, now)).map((r) => structuredClone(r));
  }
}
