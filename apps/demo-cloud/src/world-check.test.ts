import { describe, expect, it } from 'vitest';
import { inRanges, lostFundings, nextDeadline, printed, type CheckedDeal } from '../scripts/world-check.ts';

describe('world-check.ts', () => {
  it('reads every block once when a node limits the range, and gives up when it refuses any range', async () => {
    const seen: bigint[] = [];
    await inRanges(5n, 30_004n, async (a, b) => {
      if (b - a + 1n > 1_400n) throw new Error('invalid params');
      for (let n = a; n <= b; n++) seen.push(n);
      return [];
    });
    expect([seen.length, seen[0], seen.at(-1), new Set(seen).size]).toEqual([30_000, 5n, 30_004n, 30_000]);
    await expect(inRanges(0n, 50_000n, async () => Promise.reject(new Error('pruned history unavailable')))).rejects.toThrow('pruned history unavailable');
  });

  it('lists the open deals by deadline and marks the ones a stop can turn into a refund', () => {
    const now = Date.parse('2026-12-17T12:00:00Z');
    const deal = (n: number, stage: string, minutes: number | null): CheckedDeal => ({
      id: `0x0${n}`, buyer: '0xb', seller: '0x5', judge: '0x1', funded: '2026-12-17T11:00:00.000Z', stage, service: stage, finding: 'ok',
      deadline: minutes === null ? null : { name: 'fallbackBy', at: new Date(now + minutes * 60_000).toISOString() },
    });
    const text = printed({ from: '1', lostJudges: [], complete: true, deals: [deal(1, 'Delivered', 300), deal(2, 'Released', null), deal(3, 'Delivered', 20), deal(4, 'Escalated', null)] }, now);
    expect(text.split('\n').slice(-3).map((l) => l.slice(0, 8))).toEqual(['  ! 0x04', '  ! 0x03', '    0x01']);
    const partial = printed({ from: '1', lostJudges: null, complete: false, deals: [deal(2, 'Released', null)] }, now);
    expect(partial).toContain('No deal is open: a stop hurts nobody.');
    expect(partial).toContain('Before a stop, run it with --since all');
    expect(text).not.toContain('--since all');
  });

  it('names a deal the service shows funded while the contract has none, on two asks a wait apart: its funding was taken back by the chain (crow#1386)', async () => {
    const asked: string[] = [];
    const stageOf = async (id: `0x${string}`) => (asked.push(id), id === '0x0a' ? 'None' : 'Held');
    const service = [
      { commitmentId: '0x0A', escrowState: 'Held' },
      { commitmentId: '0x0b', escrowState: 'Delivered' },
      { commitmentId: '0x0c', escrowState: 'Held' },
      { commitmentId: '0x0d', escrowState: 'Released' },
    ];
    let waited = 0;
    const wait = async () => void waited++;
    expect(await lostFundings(new Set(['0x0c']), service, async (id) => stageOf(id.toLowerCase() as `0x${string}`), wait)).toEqual(['0x0A']);
    expect([asked, waited]).toEqual([['0x0a', '0x0b', '0x0a'], 1]);
    const late = new Map([['0x0e', ['None', 'Held']]]);
    expect(await lostFundings(new Set(), [{ commitmentId: '0x0e', escrowState: 'Held' }], async (id) => late.get(id)!.shift()!, wait)).toEqual([]);
    expect(await lostFundings(new Set(), [{ commitmentId: '0x0f', escrowState: 'Released' }], async () => 'None', wait)).toEqual([]);
    expect(waited).toBe(2);
    const deal: CheckedDeal = { id: '0x0a', buyer: '0xb', seller: '0x5', judge: '0x1', funded: 'not on chain', stage: 'None', service: 'Held', finding: 'unfunded', deadline: null };
    const text = printed({ from: '1', lostJudges: [], complete: true, deals: [deal] });
    expect(text).toContain('1 unfunded: the service shows the deal funded, but the contract has no deal');
    expect(text).toContain('  0x0a  contract None, service Held, buyer 0xb, seller 0x5, funded not on chain');
    expect(text).toContain('No deal is open: a stop hurts nobody.');
  });

  it('takes the deadline a stop meets first: the primary\'s judgeBy for a delivered deal, then fallbackBy', () => {
    const at = (n: string) => ({ deliverBy: 100, judgeBy: 200, fallbackBy: 300 })[n]!;
    expect([nextDeadline('Held', at as never, 50), nextDeadline('Delivered', at as never, 150), nextDeadline('Delivered', at as never, 250), nextDeadline('FallbackJudging', at as never, 150), nextDeadline('Delivered', at as never, 400)]).toEqual(['deliverBy', 'judgeBy', 'fallbackBy', 'fallbackBy', 'fallbackBy']);
  });
});
