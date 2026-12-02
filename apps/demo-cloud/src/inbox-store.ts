import type { Address, Hex32, Timestamp } from '@holdback/core';
import type { InboxStore, NewRequest, StoredRequest } from '@holdback/operator';
import type { WorldStorage } from './storage.js';

const ROW = 'rq:';
const INDEX = 'rqi:';
const DELETE_CHUNK = 128;
const lc = (a: string) => a.toLowerCase();

interface Entry {
  id: Hex32;
  to: string;
  seq: number;
  retentionUntil: Timestamp;
}

const passed = (e: Entry, now: number) => Date.parse(e.retentionUntil) <= now;

/**
 * ADR-0057: the World's request inbox, in Durable Object storage, which reads its own writes, so a seller that lists
 * right after a notice sees the request. Both operator nodes share it, as they share the ciphertext store. Rows hold
 * the signed request and its times only, never a client address. Memory holds a small index per row (`rqi:`); the
 * sealed bodies (`rq:`) stay in storage and are read only when their seller lists. Rows past retentionUntil are
 * deleted at the next post, or at their seller's next list, in chunks of at most 128 keys.
 */
export class StorageInbox implements InboxStore {
  private readonly byTo = new Map<string, Entry[]>();

  private constructor(
    private readonly storage: WorldStorage,
    private readonly entries: Map<string, Entry>,
    private next: number,
  ) {
    for (const e of [...entries.values()].sort((a, b) => a.seq - b.seq)) this.byTo.set(e.to, [...(this.byTo.get(e.to) ?? []), e]);
  }

  static async load(storage: WorldStorage): Promise<StorageInbox> {
    const entries = new Map([...(await storage.list<Entry>({ prefix: INDEX }))].map(([k, e]) => [k.slice(INDEX.length), e] as const));
    const next = [...entries.values()].reduce((n, e) => Math.max(n, e.seq + 1), 0);
    return new StorageInbox(storage, entries, next);
  }

  count(): number {
    return this.entries.size;
  }

  private async drop(gone: Entry[]): Promise<void> {
    const keys = gone.flatMap((e) => [`${ROW}${e.id}`, `${INDEX}${e.id}`]);
    for (let i = 0; i < keys.length; i += DELETE_CHUNK) await this.storage.delete(keys.slice(i, i + DELETE_CHUNK));
    const ids = new Set(gone.map((e) => e.id));
    for (const e of gone) this.entries.delete(e.id);
    for (const to of new Set(gone.map((e) => e.to))) {
      const left = (this.byTo.get(to) ?? []).filter((e) => !ids.has(e.id));
      if (left.length) this.byTo.set(to, left);
      else this.byTo.delete(to);
    }
  }

  async get(id: Hex32): Promise<StoredRequest | undefined> {
    return this.entries.has(id) ? this.storage.get<StoredRequest>(`${ROW}${id}`) : undefined;
  }

  async put(row: NewRequest): Promise<{ row: StoredRequest; stored: boolean }> {
    const now = Date.parse(row.receivedAt);
    const was = this.entries.get(row.id);
    if (was && !passed(was, now)) return { row: (await this.storage.get<StoredRequest>(`${ROW}${row.id}`))!, stored: false };
    const gone = [...this.entries.values()].filter((e) => passed(e, now));
    if (gone.length) await this.drop(gone);
    const kept: StoredRequest = { ...structuredClone(row), seq: this.next };
    const entry: Entry = { id: kept.id, to: lc(kept.request.to), seq: kept.seq, retentionUntil: kept.retentionUntil };
    await this.storage.put({ [`${ROW}${kept.id}`]: kept, [`${INDEX}${kept.id}`]: entry });
    this.next++;
    this.entries.set(kept.id, entry);
    this.byTo.set(entry.to, [...(this.byTo.get(entry.to) ?? []), entry]);
    return { row: structuredClone(kept), stored: true };
  }

  async list(to: Address, now: number): Promise<StoredRequest[]> {
    const mine = this.byTo.get(lc(to)) ?? [];
    const gone = mine.filter((e) => passed(e, now));
    if (gone.length) await this.drop(gone);
    const rows: StoredRequest[] = [];
    for (const e of this.byTo.get(lc(to)) ?? []) {
      const r = await this.storage.get<StoredRequest>(`${ROW}${e.id}`);
      if (r) rows.push(r);
    }
    return rows;
  }

  async latest(to: Address): Promise<number> {
    return this.byTo.get(lc(to))?.at(-1)?.seq ?? -1;
  }
}
