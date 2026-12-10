import { holdbackDomain, isPruned, pruneTerms, type Address, type AnyCommitmentTerms, type CommitmentTerms, type Hex32, type PrunedCommitmentTerms } from '@holdback/core';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { MapStorage, Retirement, type FileUses, type RetireDeps } from './retire.js';

const KEY = `0x${'42'.repeat(32)}` as const;
const OPERATOR = privateKeyToAccount(KEY).address.toLowerCase() as Address;
const DOMAIN = holdbackDomain(31337);
const ID = `0x${'77'.repeat(32)}` as Hex32;
const FINAL = { state: 'Released' as const, finalAt: '2026-12-03T10:00:00Z' };
const TERMS = { id: ID, deliverable: { kind: 'dataset', description: 'BODY-CANARY' }, acceptance: { deterministicChecks: [], rubric: { criteria: [], passThreshold: 0 } } } as unknown as CommitmentTerms;

class Book {
  terms: AnyCommitmentTerms | PrunedCommitmentTerms = structuredClone(TERMS);
  failPrune = 0;
  refuse = false;
  events: number[] = [];
  onPrune: () => void = () => undefined;
  async pruneSettled(): Promise<{ removed: Array<{ kind: 'terms_body'; body: unknown }>; events: number[] }> {
    if (this.failPrune > 0) {
      this.failPrune--;
      throw new Error('prune failed');
    }
    this.onPrune();
    if (this.refuse || isPruned(this.terms)) return { removed: [], events: [] };
    const { pruned, removed } = pruneTerms(this.terms as CommitmentTerms);
    this.terms = pruned as unknown as PrunedCommitmentTerms;
    const events = this.events;
    this.events = [];
    return { removed: [{ kind: 'terms_body', body: removed }], events };
  }
}

class FailingStorage extends MapStorage {
  fail: string | null = null;
  override async put(entries: Record<string, unknown>): Promise<void> {
    if (this.fail && Object.keys(entries).some((k) => k.startsWith(this.fail!))) {
      this.fail = null;
      throw new Error('storage unavailable');
    }
    return super.put(entries);
  }
}

type Extra = Partial<Pick<RetireDeps, 'caches' | 'references'>> & { rewrite?: (seqs: readonly number[]) => Promise<void> };
function deps(storage: MapStorage, book: Book, o: { terms?: boolean; settlement?: boolean } & Extra = {}): RetireDeps {
  return {
    storage, now: () => Date.parse('2026-12-03T10:00:05Z'), domain: DOMAIN, operator: { address: OPERATOR, key: KEY },
    records: { of: () => [], replace: async () => undefined },
    adjudicators: [],
    finalEvent: () => null,
    ...(o.settlement === false ? {} : { settlement: { pruneSettled: () => book.pruneSettled(), rewriteEvents: o.rewrite ?? (async () => undefined) } }),
    ...(o.terms === false ? {} : { terms: () => book.terms }),
    ...(o.caches ? { caches: o.caches } : {}),
    ...(o.references ? { references: o.references } : {}),
    counted: () => undefined,
  };
}
const kinds = (r: { items: Array<{ kind: string }> }) => r.items.map((i) => i.kind).sort();

describe('attack.deletion-record-at-each-await (crow#1077)', () => {
  it('holds: the prune throws once, and the record written on the next pass lists terms_body once', async () => {
    const storage = new MapStorage();
    const book = new Book();
    book.failPrune = 1;
    const r = await Retirement.load(deps(storage, book));
    await expect(r.retire(ID, FINAL)).rejects.toThrow('prune failed');
    expect(isPruned(book.terms)).toBe(false);
    expect(kinds(await r.retire(ID, FINAL))).toEqual(['terms_body']);
  });

  it('holds: the dl: write fails after the prune; a reopen lists terms_body from the pending record', async () => {
    const storage = new FailingStorage();
    const book = new Book();
    storage.fail = 'dl:';
    const first = await Retirement.load(deps(storage, book));
    await expect(first.retire(ID, FINAL)).rejects.toThrow('storage unavailable');
    expect(isPruned(book.terms)).toBe(true);
    const again = await Retirement.load(deps(storage, book));
    expect(kinds(await again.retire(ID, FINAL))).toEqual(['terms_body']);
  });

  it('holds: a settlement that refuses the prune leaves terms_body out of the record', async () => {
    const book = new Book();
    book.refuse = true;
    const r = await Retirement.load(deps(new MapStorage(), book));
    expect(kinds(await r.retire(ID, FINAL))).toEqual([]);
  });

  it('holds: no terms dep, the prune result alone lists terms_body; no settlement dep, nothing is listed', async () => {
    expect(kinds(await (await Retirement.load(deps(new MapStorage(), new Book(), { terms: false }))).retire(ID, FINAL))).toEqual(['terms_body']);
    expect(kinds(await (await Retirement.load(deps(new MapStorage(), new Book(), { settlement: false }))).retire(ID, FINAL))).toEqual([]);
  });

  it('holds: the event rewrite fails once; the retry in the same process rewrites the pruned events', async () => {
    const book = new Book();
    book.events = [5];
    const written: number[][] = [];
    let fail = 1;
    const rewrite = async (seqs: readonly number[]) => {
      if (fail-- > 0) throw new Error('rewrite failed');
      written.push([...seqs]);
    };
    const r = await Retirement.load(deps(new MapStorage(), book, { rewrite }));
    await expect(r.retire(ID, FINAL)).rejects.toThrow('rewrite failed');
    expect(kinds(await r.retire(ID, FINAL))).toEqual(['terms_body']);
    expect(written).toEqual([[5]]);
  });

  it('holds: a cache reports what it dropped once, the dl: write fails, and the retry still lists it', async () => {
    const storage = new FailingStorage();
    const dropped = { kind: 'terms_body' as const, sha256: `sha256:${'ab'.repeat(32)}` as const };
    let reported = false;
    const cache = { forget: () => (reported ? [] : ((reported = true), [dropped])) };
    storage.fail = 'dl:';
    const r = await Retirement.load(deps(storage, new Book(), { caches: [cache] }));
    await expect(r.retire(ID, FINAL)).rejects.toThrow('storage unavailable');
    const record = await r.retire(ID, FINAL);
    expect(record.items.filter((i) => i.sha256 === dropped.sha256)).toHaveLength(1);
  });

  it('holds: a file another deal takes up during the prune is not listed after a reopen, once that deal deletes it', async () => {
    const F = `sha256:${'cd'.repeat(32)}` as const;
    const book = new Book();
    book.terms = { ...structuredClone(TERMS), acceptance: { deterministicChecks: [{ id: 'r', type: 'reference_row_match_min', reference: { sha256: F }, minRows: 1 }], rubric: { criteria: [], passThreshold: 0 } } } as unknown as CommitmentTerms;
    let other = false;
    let present = true;
    book.onPrune = () => (other = true);
    const references = { uses: () => ({ has: () => other }) as unknown as FileUses, read: async () => (present ? new TextEncoder().encode('row') : null), remove: async () => { present = false; } };
    const storage = new FailingStorage();
    storage.fail = 'dl:';
    await expect((await Retirement.load(deps(storage, book, { references }))).retire(ID, FINAL)).rejects.toThrow('storage unavailable');
    expect(present).toBe(true);
    other = false;
    present = false;
    const record = await (await Retirement.load(deps(storage, book, { references }))).retire(ID, FINAL);
    expect(record.items.map((i) => i.sha256)).not.toContain(F);
  });
});
