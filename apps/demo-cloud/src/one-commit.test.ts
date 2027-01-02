import type { Hex32, SettlementEvent } from '@holdback/core';
import type { Book } from '@holdback/settlement/live';
import { describe, expect, it } from 'vitest';
import { inOneCommit, MemoryStorage, type DurableStorage } from './storage.js';
import { aheadOfLog } from './world.js';

const rows = (n: number, prefix = 'k:'): Record<string, unknown> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${prefix}${String(i).padStart(4, '0')}`, i]));
const keysOf = async (s: MemoryStorage) => [...(await s.list({ prefix: '' })).keys()];

class Refusing extends MemoryStorage {
  readonly calls: Array<[call: 'put' | 'delete', keys: number]> = [];
  refuse: ((keys: string[]) => boolean) | undefined;

  override async put(entries: Record<string, unknown>): Promise<void> {
    this.calls.push(['put', Object.keys(entries).length]);
    if (this.refuse?.(Object.keys(entries))) throw new Error('storage put failed (test)');
    return super.put(entries);
  }

  override async delete(keys: string[]): Promise<number> {
    this.calls.push(['delete', keys.length]);
    if (this.refuse?.(keys)) throw new Error('storage delete failed (test)');
    return super.delete(keys);
  }
}

describe('a batch is one commit', () => {
  it('the in-memory storage takes any number of keys, and a storage that overrides put and delete sees every one of them', async () => {
    const s = new Refusing();
    await s.put({ 'old:a': 1, 'old:b': 2 });
    s.calls.length = 0;
    await s.batch(rows(300), ['old:a']);
    expect(s.calls).toEqual([['put', 128], ['put', 128], ['put', 44], ['delete', 1]]);
    expect(await keysOf(s)).toEqual([...Object.keys(rows(300)), 'old:b']);
  });

  it.each([
    ['a later put', (keys: string[]) => keys.includes('k:0200')],
    ['the delete', (keys: string[]) => keys.includes('old:a')],
  ])('the in-memory storage keeps nothing of a batch when %s is refused', async (_name, refuse) => {
    const s = new Refusing();
    await s.put({ 'old:a': 1, 'k:0000': 'before' });
    s.refuse = refuse;
    await expect(s.batch(rows(300), ['old:a'])).rejects.toThrow(/failed \(test\)/);
    expect(await keysOf(s)).toEqual(['k:0000', 'old:a']);
    expect(await s.get('k:0000')).toBe('before');
  });

  it("the Durable Object's storage writes a batch inside one transaction, at most 128 keys a call, and keeps nothing of one that fails", async () => {
    const live = new MemoryStorage();
    const calls: Array<[call: 'put' | 'delete', keys: number]> = [];
    let failAt: string | undefined;
    const durable: DurableStorage = {
      get: (key) => live.get(key),
      put: (entries) => live.put(entries),
      delete: (keys) => live.delete(keys),
      list: (options) => live.list(options),
      transaction: async (closure) => {
        const put: Record<string, unknown> = {};
        const gone: string[] = [];
        const out = await closure({
          put: async (entries) => {
            calls.push(['put', Object.keys(entries).length]);
            if (failAt !== undefined && failAt in entries) throw new Error('storage put failed (test)');
            Object.assign(put, entries);
          },
          delete: async (keys) => {
            calls.push(['delete', keys.length]);
            gone.push(...keys);
            return keys.length;
          },
        });
        await live.batch(put, gone);
        return out;
      },
    };
    const storage = inOneCommit(durable);
    await storage.put({ 'old:a': 1 });
    calls.length = 0;

    failAt = 'k:0200';
    await expect(storage.batch(rows(300), ['old:a'])).rejects.toThrow('storage put failed (test)');
    expect(await keysOf(live)).toEqual(['old:a']);

    failAt = undefined;
    calls.length = 0;
    await storage.batch(rows(300), Array.from({ length: 130 }, (_, i) => (i ? `none:${i}` : 'old:a')));
    expect(calls).toEqual([['put', 128], ['put', 128], ['put', 44], ['delete', 128], ['delete', 2]]);
    expect(await keysOf(live)).toEqual(Object.keys(rows(300)));
    expect(await storage.get('k:0299')).toBe(299);
    expect(await storage.delete(['k:0299'])).toBe(1);
    expect((await storage.list({ prefix: 'k:029' })).size).toBe(9);
  });
});

describe('a deal row ahead of the stored log, as an interrupted save left it', () => {
  const A = `0x${'a1'.repeat(32)}` as Hex32;
  const B = `0x${'b2'.repeat(32)}` as Hex32;
  const ZERO = `0x${'00'.repeat(32)}` as Hex32;
  const hash = (seq: number, fork = '') => `0x${fork || 'e'}${String(seq).padStart(63, '0')}` as Hex32;
  const event = (seq: number, id: Hex32, type: string, o: { fork?: string; prev?: Hex32; payload?: Record<string, unknown> } = {}): SettlementEvent =>
    ({ seq, type, commitmentId: id, at: '2026-12-23T00:00:00Z', payload: o.payload ?? {}, prevHash: o.prev ?? (seq ? hash(seq - 1) : ZERO), hash: hash(seq, o.fork) }) as SettlementEvent;
  const book = (lastEventSeq: number, ...answers: SettlementEvent[][]): Book => ({ lastEventSeq, replays: Object.fromEntries(answers.map((events, i) => [`key-${i}`, { body: ZERO, result: { events } }])) }) as unknown as Book;
  const offeredA = event(0, A, 'commitment.offered');
  const acceptedA = event(1, A, 'adjudicator.accepted');
  const funded = [event(2, A, 'commitment.agreed'), event(3, A, 'fee.operator'), event(4, A, 'hold.funded')];
  const offeredB = event(2, B, 'commitment.offered');
  const whole = book(4, [offeredA], [acceptedA], funded);

  it.each<[string, Array<readonly [Hex32, Book]>, SettlementEvent[], number[], Record<string, RegExp>]>([
    ['a row whose events are all in the log', [[A, whole]], [offeredA, acceptedA, ...funded], [], {}],
    ['a deleted deal whose logged terms were pruned', [[A, book(0, [offeredA])]], [{ ...offeredA, payload: { termsPruned: true } }], [], {}],
    ['an old row that keeps no number of its last event', [[A, { ...book(0, [offeredA]), lastEventSeq: undefined } as unknown as Book]], [offeredA], [], {}],
    ['an offer stored before its event, on an empty log', [[A, book(0, [offeredA])]], [], [0], {}],
    ['a funding stored before its three events', [[A, whole]], [offeredA, acceptedA], [2, 3, 4], {}],
    ['two rows of one interrupted save', [[A, book(1, [offeredA], [acceptedA])], [B, book(2, [offeredB])]], [offeredA], [1, 2], {}],
    ['an offer whose number the log gave to another deal', [[A, book(0, [event(0, A, 'commitment.offered', { fork: 'f' })])], [B, book(0, [event(0, B, 'commitment.offered')])]], [event(0, B, 'commitment.offered')], [], { [A]: /^its commitment\.offered event; event 0 \(commitment\.offered\) of a stored answer, a number the log gave to another event$/ }],
    ['a row with no log entry and no stored answer to take it from', [[B, book(5)]], [offeredA], [], { [B]: /^its commitment\.offered event; its last event, number 5$/ }],
    ['events that do not chain onto the log', [[A, book(1, [offeredA], [event(1, A, 'adjudicator.accepted', { prev: hash(0, 'f') })])]], [offeredA], [], { [A]: /^event 1 \(adjudicator\.accepted\) of a stored answer, a number past the log's end; its last event, number 1$/ }],
    ['events that leave a gap after the log', [[A, book(4, [offeredA], funded)]], [offeredA], [], { [A]: /event 2 .* past the log's end; event 3 .*; event 4 .*; its last event, number 4$/ }],
    ['one exact tail beside a number the log reused', [[A, book(1, [offeredA], [event(0, A, 'commitment.offered', { fork: 'f' })], [acceptedA])]], [offeredA], [], { [A]: /^event 0 .* the log gave to another event; event 1 .* past the log's end; its last event, number 1$/ }],
  ])('%s', (_name, books, log, putBack, ahead) => {
    const found = aheadOfLog(books, log);
    expect(found.putBack.map((e) => e.seq)).toEqual(putBack);
    expect([...found.ahead.keys()]).toEqual(Object.keys(ahead));
    for (const [id, why] of Object.entries(ahead)) expect(found.ahead.get(id as Hex32)).toMatch(why);
    expect(found.from.length > 0).toBe(putBack.length > 0);
  });

  it('names the rows the events came from', () => {
    expect(aheadOfLog([[A, book(1, [offeredA], [acceptedA])], [B, book(2, [offeredB])]], [offeredA]).from).toEqual([A, B]);
  });
});
