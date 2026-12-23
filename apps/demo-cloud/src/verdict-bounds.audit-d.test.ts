import { describe, expect, it } from 'vitest';
import { DailyCaps, DEFAULT_DAILY_CAPS, dailyCapQuota } from './limits.js';
import { carryBack } from './recovery.js';
import { MemoryStorage } from './storage.js';

const NOW = Date.parse('2026-12-22T12:00:00Z');
const row = (attempt: number, work: string, secret = true) => ({ decided: [{ work: { workSha256: work }, verdict: { attempt, outcome: 'reject' } }], ...(secret ? { secret: { secretKey: '0x05' } } : {}) });

describe('audit D: what a lost judging costs the client (bound of crow#1365)', () => {
  it('holds (known #1365, a bound the issue does not state): a judging lost to a restart is never given back, so four of them use up a client\'s pieces of work for the day', async () => {
    const storage = new MemoryStorage();
    const caps = () => new DailyCaps(storage, () => NOW, 'secret', { ...DEFAULT_DAILY_CAPS });
    const quota = (c: DailyCaps) => dailyCapQuota(c, 0, async () => null, async () => false);
    const outcomes: string[] = [];
    for (let i = 0; i < DEFAULT_DAILY_CAPS.verdictWork + 1; i++) {
      const take = await quota(caps())({ client: '203.0.113.7', kind: 'verdict', what: 'work' } as never);
      outcomes.push(take && 'refuse' in take ? 'refused' : 'taken');
    }
    expect(outcomes).toEqual(['taken', 'taken', 'taken', 'taken', 'refused']);
  });

  it('holds: a judging that stops and is settled as not counted leaves the client\'s count where it was', async () => {
    const storage = new MemoryStorage();
    const caps = new DailyCaps(storage, () => NOW, 'secret', { ...DEFAULT_DAILY_CAPS });
    const quota = dailyCapQuota(caps, 0, async () => null, async () => false);
    for (let i = 0; i < 20; i++) {
      const take = await quota({ client: '203.0.113.7', kind: 'verdict', what: 'work' } as never);
      if (!take || 'refuse' in take) throw new Error(`refused at ${i}`);
      await take.settle(false);
    }
    const last = await quota({ client: '203.0.113.7', kind: 'verdict', what: 'work' } as never);
    expect(last && 'refuse' in last).toBe(false);
  });
});

describe('audit D: the carry after a restore (bound of crow#1374)', () => {
  it('holds (bound): a carried verdict wins over a row with fewer verdicts, and a row with more wins over the carry', async () => {
    const storage = new MemoryStorage();
    await storage.put({ 'vd:0x01': { decided: [], secret: { secretKey: '0x05' } }, 'vd:0x02': { decided: [...row(1, 'B').decided, ...row(2, 'C').decided], secret: { secretKey: '0x05' } } });
    await carryBack(storage, [['vd:0x01', row(1, 'A')], ['vd:0x02', row(1, 'A')]]);
    const kept = async (id: string) => ((await storage.get<ReturnType<typeof row>>(`vd:${id}`))?.decided ?? []).map((d) => d.work.workSha256);
    expect([await kept('0x01'), await kept('0x02')]).toEqual([['A'], ['B', 'C']]);
  });

  it('holds (bound, not counted as new): when the service judged attempt 1 again between the restore and the carry, the carry drops the verdict signed first and keeps the later one, and says nothing', async () => {
    const storage = new MemoryStorage();
    await storage.put({ 'vd:0x01': row(1, 'B') });
    const put = await carryBack(storage, [['vd:0x01', row(1, 'A')]]);
    const here = await storage.get<ReturnType<typeof row>>('vd:0x01');
    expect([put, here?.decided.map((d) => [d.verdict.attempt, d.work.workSha256])]).toEqual([0, [[1, 'B']]]);
  });
});
