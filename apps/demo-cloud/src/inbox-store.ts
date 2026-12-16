import type { Address, Hex32, Timestamp } from '@holdback/core';
import { newestFirst, type InboxSlice, type InboxStore, type InboxWindow, type NewRequest, type StoredRequest } from '@holdback/operator';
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

  private async live(to: Address, now: number): Promise<readonly Entry[]> {
    const gone = (this.byTo.get(lc(to)) ?? []).filter((e) => passed(e, now));
    if (gone.length) await this.drop(gone);
    return this.byTo.get(lc(to)) ?? [];
  }

  private async rows(entries: readonly Entry[]): Promise<StoredRequest[]> {
    const rows: StoredRequest[] = [];
    for (const e of entries) {
      const r = await this.storage.get<StoredRequest>(`${ROW}${e.id}`);
      if (r) rows.push(r);
    }
    return rows;
  }

  async list(to: Address, now: number): Promise<StoredRequest[]> {
    return this.rows(await this.live(to, now));
  }

  async page(to: Address, now: number, window: InboxWindow): Promise<InboxSlice> {
    const { rows, next } = newestFirst(await this.live(to, now), window);
    return { rows: await this.rows(rows), next };
  }

  async latest(to: Address): Promise<number> {
    return this.byTo.get(lc(to))?.at(-1)?.seq ?? -1;
  }
}
