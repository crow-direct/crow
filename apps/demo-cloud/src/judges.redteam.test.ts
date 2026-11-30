import { FAKE_JUDGE_MARK } from '@holdback/adjudicator';
import { describe, expect, it } from 'vitest';
import { JudgeBudget, panelConfig, type JudgeProvider } from './judges.js';
import { MemoryStorage } from './storage.js';

type Request = Parameters<JudgeProvider['complete']>[0];
const request = (judgeId: string): Request => ({ judgeId, provider: 'anthropic', model: `${judgeId}@2026-11-01`, system: 'system', user: 'user', temperature: 0, maxOutputTokens: 100 });
const verdict = JSON.stringify({ criteria: [], overall: 'pass', injectionSuspected: false, rationale: 'a live stand-in' });

describe('red team: the demo panel choice (T-574)', () => {
  it('attack.panel-overlap: a panel that opens and closes inside a live panel leaves the live panel live', async () => {
    const live: string[] = [];
    const cfg = panelConfig({
      env: {},
      storage: new MemoryStorage(),
      now: () => Date.parse('2026-11-19T12:00:00Z'),
      liveCallsPerDay: 30,
      judgeProvider: { complete: async (r) => (live.push(r.judgeId), { kind: 'ok', text: verdict }) },
    });
    cfg.allowLive = true;
    const how = async (r: Request) => {
      const a = await cfg.provider.complete(r);
      return a.kind === 'ok' && a.text.includes(FAKE_JUDGE_MARK) ? 'scripted' : a.kind === 'ok' ? 'live' : a.kind;
    };
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const first = cfg.panel(3, async () => {
      const a = await how(request('claude-a'));
      await gate;
      const retry = await how(request('deepseek-a'));
      return [a, retry];
    });
    const order: string[] = [];
    const second = cfg.panel(3, async () => (order.push('second'), how(request('claude-b'))));
    await new Promise((r) => setImmediate(r));
    expect(order).toEqual([]);
    release();
    expect(await first).toEqual(['live', 'live']);
    expect(await second).toBe('live');
    expect(live).toEqual(['claude-a', 'deepseek-a', 'claude-b']);
  });

  it("attack.budget-midnight: a panel that crosses UTC midnight keeps the old day's calls in storage", async () => {
    const storage = new MemoryStorage();
    let t = Date.parse('2026-11-19T23:59:59Z');
    const budget = new JudgeBudget(storage, 30, () => t);
    await budget.charge();
    t = Date.parse('2026-11-20T00:00:01Z');
    await budget.charge();
    await budget.flush();
    expect([(await budget.on('2026-11-19')).calls, (await budget.on('2026-11-20')).calls]).toEqual([1, 1]);
  });
});
