import { holdbackDomain, type Address, type Hex32, type Sha256 } from '@holdback/core';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { MapStorage, Retirement, type FileUses, type RetireDeps } from './retire.js';

const KEY = `0x${'42'.repeat(32)}` as const;
const OPERATOR = privateKeyToAccount(KEY).address.toLowerCase() as Address;
const A = `0x${'11'.repeat(31)}aa` as Hex32;
const H = `sha256:${'ab'.repeat(32)}` as Sha256;
const FINAL = { state: 'Expired' as const, finalAt: '2026-12-03T10:00:00Z' };
const TERMS = { deliverable: { kind: 'dataset', description: 'x', format: 'text/csv' }, acceptance: { deterministicChecks: [{ id: 'ref', type: 'reference_row_match_min', required: true, reference: { uri: `https://op/v1/ciphertext/${H}`, sha256: H }, keyColumn: 'id', minBps: 9500 }] } };
const CSV = new TextEncoder().encode('id,v\n1,a\n');

function rig(o: { failFirstRemove?: boolean; onPrune?: () => void } = {}) {
  const store = new Set<Sha256>([H]);
  const named = new Set<Sha256>();
  let removes = 0;
  const deps: RetireDeps = {
    storage: new MapStorage(),
    now: () => Date.parse('2026-12-03T10:00:05Z'),
    domain: holdbackDomain(31337),
    operator: { address: OPERATOR, key: KEY },
    records: { of: () => [], replace: async () => undefined },
    adjudicators: [],
    finalEvent: () => ({ seq: 3, hash: `0x${'66'.repeat(32)}` as Hex32 }),
    settlement: {
      pruneSettled: async () => {
        o.onPrune?.();
        return { removed: [], events: [] };
      },
      rewriteEvents: async () => undefined,
    },
    references: {
      uses: () => ({ has: (h: Sha256) => named.has(h) }) as unknown as FileUses,
      read: async (h) => (store.has(h) ? CSV : null),
      remove: async (h) => {
        removes++;
        if (o.failFirstRemove && removes === 1) throw new Error('storage unavailable');
        store.delete(h);
      },
    },
    terms: () => TERMS as never,
    counted: () => undefined,
  };
  return { deps, store, named };
}

describe('attack.pending-reference-resumed-after-reuse: a deletion cut short keeps a reference_file item, and the file is named again before it resumes (T-669)', () => {
  it('the resumed deletion leaves a file that an open deal named in the meantime', async () => {
    const { deps, store, named } = rig({ failFirstRemove: true });
    const first = await Retirement.load(deps);
    await expect(first.retire(A, FINAL)).rejects.toThrow('storage unavailable');
    expect(store.has(H)).toBe(true);

    named.add(H);
    const reopened = await Retirement.load(deps);
    const record = await reopened.retire(A, FINAL);
    expect(store.has(H)).toBe(true);
    expect(record.items.map((i) => i.kind)).not.toContain('reference_file');
  });
});

describe('attack.reference-named-during-retire: a deal names the file between the in-use check and the delete (T-669)', () => {
  it('a file a new open deal names while the retirement awaits the settlement prune stays in the store', async () => {
    const box: { named?: Set<Sha256> } = {};
    const { deps, store, named } = rig({ onPrune: () => box.named?.add(H) });
    box.named = named;
    const retirement = await Retirement.load(deps);
    const record = await retirement.retire(A, FINAL);
    expect(store.has(H)).toBe(true);
    expect(record.items.map((i) => i.kind)).not.toContain('reference_file');
  });
});

describe('attack.many-shared-files-block-deletion at unit level: 130 waiting references never make one storage write exceed 128 keys (T-669)', () => {
  it('a retirement that keeps 130 shared references writes its rows in chunks and signs its record', async () => {
    const hashes = Array.from({ length: 130 }, (_, i) => `sha256:${i.toString(16).padStart(64, '0')}` as Sha256);
    const { deps } = rig();
    const storage = new (class extends MapStorage {
      override async put(entries: Record<string, unknown>): Promise<void> {
        if (Object.keys(entries).length > 128) throw new RangeError('too many keys in one put');
        return super.put(entries);
      }
    })();
    const terms = { ...TERMS, acceptance: { deterministicChecks: hashes.map((h, i) => ({ id: `r${i}`, type: 'reference_row_match_min', required: true, reference: { uri: `https://op/v1/ciphertext/${h}`, sha256: h }, keyColumn: 'id', minBps: 9500 })) } };
    const retirement = await Retirement.load({ ...deps, storage, terms: () => terms as never, references: { ...deps.references!, uses: () => ({ has: () => true }) as unknown as FileUses } });
    const record = await retirement.retire(A, FINAL);
    expect(record.finalState).toBe('Expired');
    expect(retirement.waitingFiles()).toBe(130);
    expect((await storage.list({ prefix: 'rfp:' })).size).toBe(130);
  });
});
