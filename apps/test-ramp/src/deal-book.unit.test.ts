import type { Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { DealBook, tick, type DealRecord, type SignedPayment } from './deal-book.ts';
import type { DealOnChain } from './deal-payment.ts';

const word = (b: string) => `0x${b.repeat(32)}` as Hex;
const at = (b: string) => `0x${b.repeat(20)}` as Hex;
const [NONE, DELIVERY, DEAL, VAULT] = [word('00'), word('0d'), word('d1'), at('a1')];
const NOW = Math.floor(Date.now() / 1000), ENDS = NOW + 3600;
const D = { vault: VAULT, deal: DEAL };
const VIEW = { kind: 'pay', stage: 'rejected', decideBy: ENDS, check: { deliveryHash: DELIVERY } };
const payment = (digest = '77', view: object = {}) => ({ ...D, agent: at('01'), grant: '7', digest: word(digest), relay: { path: '', body: {} }, view: { ...VIEW, ...view } }) as unknown as SignedPayment;
const chain = (o: Partial<DealOnChain> = {}): DealOnChain => ({ stage: 'Rejected', attempt: 1, t1: NOW, decider: 1, deliveryHash: DELIVERY, sentBack: false, approval: word('77'), ...o });
const GONE = chain({ approval: NONE });
const OTHER = chain({ approval: word('78') });

type Step = (b: DealBook) => void;
const pay = (digest = '77', view: object = {}, order = 1): Step => (b) => void b.approve(payment(digest, view), { op: word(digest), order, code: `code-${digest}` }, NOW * 1000);
const back = (order = 9): Step => (b) => void b.takeBack(D, { op: word('bb'), order }, NOW * 1000);
const phase = (op: string, to: 'sent' | 'landed' | 'failed'): Step => (b) => b.phase(D, word(op), to);
const see = (now: DealOnChain, after = 0): Step => (b) => b.see(D, now, NOW + after);
const book = (...steps: Step[]) => { const b = new DealBook(); for (const s of steps) s(b); return b; };

describe('what the owner reads about an approval', () => {
  it.each<[string, Step[], DealOnChain, boolean, number, string]>([
    ['just approved', [pay()], chain(), true, 5, 'sending'],
    ['nobody sends it', [pay()], chain(), true, 60, 'waiting'],
    ['the agent was paused', [pay()], chain(), false, 5, 'paused'],
    ['it has not reached the network', [pay(), phase('77', 'sent')], GONE, true, 60, 'unseen'],
    ['it never will', [pay(), phase('77', 'sent')], GONE, true, 900, 'ended'],
    ['the network refused it', [pay(), phase('77', 'failed')], GONE, true, 5, 'ended'],
    ['the network refused it, and it landed all the same', [pay(), phase('77', 'failed')], chain(), true, 5, 'sending'],
    ['taken back, with a receipt', [pay(), see(chain()), back(), phase('bb', 'landed')], GONE, true, 5, 'taken-back'],
    ['gone in one read only', [pay(), see(chain()), see(GONE, 5)], GONE, true, 5, 'unseen'],
    ['gone in a second read, 30 s later', [pay(), see(chain()), see(GONE, 5)], GONE, true, 35, 'taken-back'],
    ['being taken back', [pay(), see(chain()), back()], chain(), true, 5, 'taking-back'],
    ['being taken back, and gone in one read', [pay(), see(chain()), back(), see(GONE, 5)], GONE, true, 5, 'taking-back'],
    ['still there a minute after', [pay(), see(chain()), back()], chain(), true, 60, 'stands'],
    ['the take-back was refused', [pay(), see(chain()), back(), phase('bb', 'failed')], chain(), true, 5, 'stands'],
    ['the owner signed another since', [pay(), pay('78', {}, 2)], chain(), true, 5, 'stands'],
    ['the owner signed the same again from a second link', [pay(), (b) => void b.approve(payment(), { op: word('79'), order: 2, code: 'twin' })], chain(), true, 5, 'sending'],
    ['another approval took its place', [pay()], OTHER, true, 5, 'replaced'],
    ['paid', [pay()], chain({ stage: 'Released' }), true, 5, 'paid'],
    ['paid, and then a take-back landed', [pay(), see(chain()), back(), phase('bb', 'landed')], chain({ stage: 'Released', approval: NONE }), true, 5, 'paid'],
    ['the money went back', [pay()], chain({ stage: 'Refunded' }), true, 5, 'returned'],
    ['a split landed', [pay('77', { kind: 'split' })], chain({ stage: 'Settled' }), true, 5, 'settled'],
    ['its time is over', [pay()], chain(), true, 3600, 'ended'],
    ['a split, and then a reject', [pay('77', { kind: 'split', stage: 'judging' })], chain(), true, 5, 'ended'],
    ['a split, and then the judges accepted', [pay('77', { kind: 'split', stage: 'judging' })], chain({ stage: 'Released' }), true, 5, 'finished'],
    ['another delivery arrived', [pay()], chain({ deliveryHash: word('0e') }), true, 5, 'ended'],
  ])('%s', (_what, steps, now, live, after, want) => expect(book(...steps).state(D, 'code-77', now, live, NOW + after)).toBe(want));
});

describe('what Crow sends', () => {
  const sends = (...steps: Step[]) => book(...steps).open().map((a) => a.payment.digest);
  it('sends the newest thing the owner signed, in whatever order it arrives', () => {
    expect(sends(pay())).toEqual([word('77')]);
    expect(sends(pay(), pay('78', {}, 2))).toEqual([word('78')]);
    expect(sends(pay('78', {}, 2), pay())).toEqual([word('78')]);
    expect(sends(pay(), back())).toEqual([]);
    expect(sends(back(), pay())).toEqual([]);
    expect(sends(pay(), back(), pay('78', {}, 10))).toEqual([word('78')]);
  });

  it('never goes back to an earlier approval when a newer signature fails', () => {
    expect(sends(pay(), back(), phase('bb', 'failed'))).toEqual([]);
    expect(sends(pay(), pay('78', {}, 2), phase('78', 'failed'))).not.toContain(word('77'));
  });

  it('stops when the chain shows the deal has ended', () => expect(sends(pay(), see(chain({ stage: 'Refunded' })))).toEqual([]));

  it('keeps its answer across a restart', () => {
    const kept = new Map<string, DealRecord | null>();
    const b = new DealBook({ initial: [], save: (k, r) => void kept.set(k, JSON.parse(JSON.stringify(r))) });
    pay()(b);
    back()(b);
    const again = new DealBook({ initial: [...kept] as Array<[string, DealRecord]>, save: () => undefined });
    expect([again.open(), again.state(D, 'code-77', chain(), true, NOW + 5)]).toEqual([[], 'taking-back']);
  });

  it('recording the same signature twice changes nothing', () => {
    const b = book(pay());
    expect(b.approve(payment(), { op: word('77'), order: 5, code: 'x' })).toBe(true);
    expect(b.get(D)!.signed).toHaveLength(1);
  });

  it('gives every event its own place in order', () => {
    const t = Array.from({ length: 100 }, () => tick());
    expect(new Set(t).size).toBe(100);
    expect([...t].sort((a, b) => a - b)).toEqual(t);
  });
});
