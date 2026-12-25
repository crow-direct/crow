import type { Hex32 } from '@holdback/core';
import type { FilesFetch, FilesResult, StoreRead } from '@holdback/judgment';

export const FILES_LOOK_AGAIN_MS = 10_000;
export const FILES_SECOND_LOOK_MS = 60_000;
export const FILES_POLL_MS = 5_000;

export interface FilesMiss {
  detail: string;
  at: number;
  since: number;
  seen: number;
  returnAt: number;
}

export type FilesState =
  | { kind: 'settled'; results: Map<string, FilesResult> }
  | { kind: 'missing'; miss: FilesMiss }
  | { kind: 'wrong-length'; miss: FilesMiss }
  | { kind: 'no-answer' }
  | { kind: 'given-up' }
  | { kind: 'fetching' };

export interface FetchStarts {
  begin(id: Hex32): Promise<boolean>;
  end(id: Hex32): Promise<void>;
}

interface Entry {
  id: Hex32;
  endsAt: number;
  notBefore: number;
  returns: boolean;
  firstMiss: number | null;
  fetch: FilesFetch | null;
  state: FilesState;
  stateTaken: number;
  lookedAt: number;
  running: Promise<void> | null;
  stop: AbortController;
}

export interface FileLaneOptions {
  read: StoreRead;
  readTimeoutMs: number;
  now: () => number;
  starts?: FetchStarts;
  background?: (work: Promise<void>) => void;
}

export class FileLane {
  readonly #o: FileLaneOptions;
  readonly #entries = new Map<string, Entry>();

  constructor(o: FileLaneOptions) {
    this.#o = o;
  }

  look(key: string, want: { id: Hex32; endsAt: number; notBefore: number; returns?: boolean; start: () => FilesFetch }): FilesState {
    let entry = this.#entries.get(key);
    if (!entry) {
      entry = { id: want.id, endsAt: want.endsAt, notBefore: want.notBefore, returns: false, firstMiss: null, fetch: want.start(), state: { kind: 'fetching' }, stateTaken: 0, lookedAt: -Infinity, running: null, stop: new AbortController() };
      this.#entries.set(key, entry);
    }
    entry.returns = want.returns ?? false;
    const now = this.#o.now();
    const due = now - entry.lookedAt >= FILES_LOOK_AGAIN_MS || [want.notBefore, returnLook(entry)].some((t) => entry.lookedAt < t && now >= t);
    if (entry.state.kind !== 'settled' && entry.state.kind !== 'given-up' && !entry.running && due) this.#run(entry, now, want.notBefore);
    return entry.running && entry.fetch && entry.fetch.taken !== entry.stateTaken ? { kind: 'fetching' } : entry.state;
  }

  #run(entry: Entry, at: number, notBefore: number): void {
    entry.lookedAt = at;
    const work = this.#counted(entry, at, notBefore).finally(() => (entry.running = null));
    entry.running = work;
    this.#o.background?.(work);
  }

  async #counted(entry: Entry, at: number, notBefore: number): Promise<void> {
    const { starts } = this.#o;
    try {
      if (starts && !(await starts.begin(entry.id))) {
        entry.state = { kind: 'given-up' };
        return;
      }
    } catch {
      entry.state = { kind: 'no-answer' };
      return;
    }
    try {
      if (entry.fetch) await this.#fetch(entry, at, notBefore);
    } finally {
      await starts?.end(entry.id).catch(() => undefined);
    }
  }

  async #fetch(entry: Entry, at: number, notBefore: number): Promise<void> {
    const before = entry.fetch!.taken;
    let got: Awaited<ReturnType<FilesFetch['advance']>>;
    try {
      got = await entry.fetch!.advance(this.#o.read, { readTimeoutMs: this.#o.readTimeoutMs, signal: entry.stop.signal });
    } catch {
      entry.state = { kind: 'no-answer' };
      return;
    }
    if (entry.stop.signal.aborted) return;
    if (got.kind === 'settled') {
      entry.fetch = null;
      entry.state = got;
      return;
    }
    if (got.kind === 'no-answer') {
      entry.state = got;
      return;
    }
    const last = 'miss' in entry.state && entry.state.kind === got.kind && entry.fetch!.taken === before && entry.state.miss.since >= notBefore ? entry.state.miss : null;
    const now = this.#o.now();
    const seen = 'miss' in entry.state && entry.fetch!.taken === before ? entry.state.miss.seen : now;
    entry.firstMiss ??= now;
    const returnAt = Math.min(seen + FILES_SECOND_LOOK_MS, entry.firstMiss + (notBefore - entry.firstMiss) / 2);
    entry.state = { kind: got.kind, miss: { detail: got.detail, at, since: last?.since ?? (at >= notBefore ? now : at), seen, returnAt } };
    entry.stateTaken = entry.fetch!.taken;
  }

  async idle(): Promise<void> {
    while ([...this.#entries.values()].some((e) => e.running)) await Promise.all([...this.#entries.values()].map((e) => e.running));
  }

  drop(id: Hex32): void {
    for (const [key, e] of this.#entries) if (e.id.toLowerCase() === id.toLowerCase()) this.#remove(key, e);
  }

  keep(ids: ReadonlySet<string>): void {
    for (const [key, e] of this.#entries) if (!ids.has(e.id.toLowerCase())) this.#remove(key, e);
  }

  prune(): void {
    const now = this.#o.now();
    for (const [key, e] of this.#entries) if (now >= e.endsAt) this.#remove(key, e);
  }

  dueIn(): number | null {
    const now = this.#o.now();
    const waits = [...this.#entries.values()].flatMap((e) => {
      if (e.running) return [FILES_POLL_MS];
      if (e.state.kind === 'settled') return [0];
      if (e.state.kind === 'given-up') return [];
      if (now < e.notBefore) {
        if (e.state.kind === 'no-answer') return [FILES_SECOND_LOOK_MS];
        if (!e.returns) return [];
        const next = [e.lookedAt + FILES_LOOK_AGAIN_MS, returnLook(e)].filter((t) => t > e.lookedAt);
        return [Math.max(0, Math.min(...next) - now)];
      }
      return [Math.max(0, e.lookedAt + FILES_LOOK_AGAIN_MS - now)];
    });
    return waits.length > 0 ? Math.min(...waits) : null;
  }

  get size(): number {
    return this.#entries.size;
  }

  #remove(key: string, entry: Entry): void {
    entry.stop.abort();
    entry.fetch = null;
    this.#entries.delete(key);
  }
}

function returnLook(e: Pick<Entry, 'returns' | 'state'>): number {
  return e.returns && 'miss' in e.state ? e.state.miss.returnAt : -Infinity;
}

export function missIsReturned(miss: FilesMiss): boolean {
  return miss.at >= miss.returnAt;
}

export function missIsFinal(miss: FilesMiss, deliverBy: number, deadline: number, lastTurn: boolean): boolean {
  if (miss.since < deliverBy) return false;
  return miss.at - miss.since >= FILES_SECOND_LOOK_MS || (lastTurn && deadline - miss.at <= FILES_SECOND_LOOK_MS / 2);
}
