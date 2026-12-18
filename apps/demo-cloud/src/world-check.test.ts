import { describe, expect, it } from 'vitest';
import { inRanges, nextDeadline, printed, type CheckedDeal } from '../scripts/world-check.ts';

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

  it('takes the deadline a stop meets first: the primary\'s judgeBy for a delivered deal, then fallbackBy', () => {
    const at = (n: string) => ({ deliverBy: 100, judgeBy: 200, fallbackBy: 300 })[n]!;
    expect([nextDeadline('Held', at as never, 50), nextDeadline('Delivered', at as never, 150), nextDeadline('Delivered', at as never, 250), nextDeadline('FallbackJudging', at as never, 150), nextDeadline('Delivered', at as never, 400)]).toEqual(['deliverBy', 'judgeBy', 'fallbackBy', 'fallbackBy', 'fallbackBy']);
  });
});
