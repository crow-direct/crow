export interface WorldStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(entries: Record<string, unknown>): Promise<void>;
  delete(keys: string[]): Promise<number>;
  list<T = unknown>(options: { prefix: string; end?: string }): Promise<Map<string, T>>;
  batch(put: Record<string, unknown>, remove?: string[]): Promise<void>;
}

export type StoredRows = Omit<WorldStorage, 'batch'>;

export interface DurableStorage extends StoredRows {
  transaction<T>(closure: (txn: Pick<WorldStorage, 'put' | 'delete'>) => Promise<T>): Promise<T>;
}

const KEYS_PER_CALL = 128;
const chunks = <T>(all: readonly T[]): T[][] => Array.from({ length: Math.ceil(all.length / KEYS_PER_CALL) }, (_, i) => all.slice(i * KEYS_PER_CALL, (i + 1) * KEYS_PER_CALL));

async function inChunks(to: Pick<WorldStorage, 'put' | 'delete'>, put: Record<string, unknown>, remove: readonly string[]): Promise<void> {
  for (const keys of chunks(Object.keys(put))) await to.put(Object.fromEntries(keys.map((k) => [k, put[k]])));
  for (const keys of chunks(remove)) await to.delete(keys);
}

export function inOneCommit(storage: DurableStorage): WorldStorage {
  return {
    get: (key) => storage.get(key),
    put: (entries) => storage.put(entries),
    delete: (keys) => storage.delete(keys),
    list: (options) => storage.list(options),
    batch: (put, remove = []) => storage.transaction((txn) => inChunks(txn, put, remove)),
  };
}

export class MemoryStorage implements WorldStorage {
  private readonly data = new Map<string, unknown>();

  async get<T = unknown>(key: string): Promise<T | undefined> {
    return this.data.has(key) ? (structuredClone(this.data.get(key)) as T) : undefined;
  }

  async put(entries: Record<string, unknown>): Promise<void> {
    if (Object.keys(entries).length > 128) throw new RangeError('put takes at most 128 keys');
    for (const [k, v] of Object.entries(entries)) this.data.set(k, structuredClone(v));
  }

  async delete(keys: string[]): Promise<number> {
    if (keys.length > 128) throw new RangeError('delete takes at most 128 keys');
    return keys.filter((k) => this.data.delete(k)).length;
  }

  async batch(put: Record<string, unknown>, remove: string[] = []): Promise<void> {
    const keys = [...Object.keys(put), ...remove];
    const before = new Map(keys.filter((k) => this.data.has(k)).map((k) => [k, this.data.get(k)]));
    try {
      await inChunks(this, put, remove);
    } catch (e) {
      for (const k of keys) {
        if (before.has(k)) this.data.set(k, before.get(k));
        else this.data.delete(k);
      }
      throw e;
    }
  }

  async list<T = unknown>({ prefix, end }: { prefix: string; end?: string }): Promise<Map<string, T>> {
    const keys = [...this.data.keys()].filter((k) => k.startsWith(prefix) && (end === undefined || k < end)).sort();
    return new Map(keys.map((k) => [k, structuredClone(this.data.get(k)) as T]));
  }
}
