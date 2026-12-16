import type { VerdictRow, VerdictStore } from '@holdback/adjudicator';
import type { Hex32, Timestamp } from '@holdback/core';
import type { WorldStorage } from './storage.js';

export function storageVerdicts(storage: WorldStorage): VerdictStore {
  return {
    get: (id) => storage.get<VerdictRow>(`vd:${id}`),
    put: async (id, row) => {
      await storage.put({ [`vd:${id}`]: row, ...(row.secret ? { [`vo:${id}`]: row.terms.workBy } : {}) });
      if (!row.secret) await storage.delete([`vo:${id}`]);
    },
    open: async () => [...(await storage.list<Timestamp>({ prefix: 'vo:' }))].map(([k, workBy]) => ({ termsId: k.slice(3) as Hex32, workBy })),
  };
}
