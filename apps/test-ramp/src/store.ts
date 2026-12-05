import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { MintRecord, Store } from './ramp.ts';

export function memoryStore(): Store {
  const map = new Map<string, MintRecord>();
  return { get: (id) => map.get(id), set: (id, r) => void map.set(id, r), entries: () => [...map.entries()] };
}

export function fileStore(path: string): Store {
  const map = new Map<string, MintRecord>(existsSync(path) ? Object.entries(JSON.parse(readFileSync(path, 'utf8')) as Record<string, MintRecord>) : []);
  return {
    get: (id) => map.get(id),
    entries: () => [...map.entries()],
    set(id, record) {
      map.set(id, record);
      writeFileSync(`${path}.tmp`, JSON.stringify(Object.fromEntries(map), null, 2), { mode: 0o600 });
      renameSync(`${path}.tmp`, path);
    },
  };
}
