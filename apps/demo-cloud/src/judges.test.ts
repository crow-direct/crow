import { FAKE_JUDGE_MARK, LIVE_REGISTRY_2_URI, LIVE_REGISTRY_URI, liveRegistry, liveRegistry2, placeholderRegistry } from '@holdback/adjudicator';
import { describe, expect, it } from 'vitest';
import { ABSTAIN_DETAIL, JudgeBudget, LIVE_DEFAULT_REGISTRY, panelConfig, type JudgeProvider } from './judges.js';
import { MemoryStorage } from './storage.js';

type Request = Parameters<JudgeProvider['complete']>[0];
const request = (judgeId: string): Request => ({ judgeId, provider: 'anthropic', model: `${judgeId}@2026-11-01`, system: 'system', user: 'user', temperature: 0, maxOutputTokens: 100 });
const verdict = JSON.stringify({ criteria: [], overall: 'pass', injectionSuspected: false, rationale: 'a live stand-in' });

function world(perDay: number) {
  const live: string[] = [];
  const cfg = panelConfig({
    env: {},
    storage: new MemoryStorage(),
    now: () => Date.parse('2026-11-19T12:00:00Z'),
    liveCallsPerDay: perDay,
    judgeProvider: { complete: async (r) => (live.push(r.judgeId), { kind: 'ok', text: verdict }) },
  });
  cfg.allowLive = true;
  const how = async (r: Request) => {
    const a = await cfg.provider.complete(r);
    if (a.kind === 'ok') return a.text.includes(FAKE_JUDGE_MARK) ? 'scripted' : a.text === verdict ? 'live' : 'other';
    return a.kind === 'error' && a.detail === ABSTAIN_DETAIL && !a.transport ? 'abstain' : a.kind;
  };
  return { cfg, live, how };
}
const seats = ['claude-a', 'claude-b', 'deepseek-a'];

describe('the demo panel chooses live or scripted once (T-574)', () => {
  it("a live panel's retry stays live and is counted; a panel is live only when the budget holds twice its size", async () => {
    const { cfg, live, how } = world(6);
    const first = await cfg.panel(3, async () => [...(await Promise.all(seats.map((s) => how(request(s))))), await how(request('deepseek-a'))]);
    expect(first).toEqual(['live', 'live', 'live', 'live']);
    expect((await cfg.budget.used()).calls).toBe(4);
    const second = await cfg.panel(3, () => Promise.all(seats.map((s) => how(request(s)))));
    expect(second).toEqual(['abstain', 'abstain', 'abstain']);
    expect(live).toHaveLength(4);
  });

  it('a second panel in the same pass, with budget for fewer seats than it has, abstains as a whole', async () => {
    const { cfg, live, how } = world(8);
    expect(await cfg.panel(3, () => Promise.all(seats.map((s) => how(request(s)))))).toEqual(['live', 'live', 'live']);
    expect(await cfg.panel(3, () => Promise.all(seats.map((s) => how(request(s)))))).toEqual(['abstain', 'abstain', 'abstain']);
    expect([live.length, await cfg.budget.remaining()]).toEqual([3, 5]);
  });

  it('a call outside any panel, or in a pass not allowed live, abstains and costs nothing', async () => {
    const { cfg, live, how } = world(30);
    expect(await how(request('claude-a'))).toBe('abstain');
    cfg.allowLive = false;
    expect(await cfg.panel(3, () => how(request('claude-a')))).toBe('abstain');
    expect([live.length, (await cfg.budget.used()).calls]).toEqual([0, 0]);
  });

  it('the choice ends with the panel, also when the panel throws', async () => {
    const { cfg, how } = world(30);
    await expect(cfg.panel(3, async () => { throw new Error('a store read failed'); })).rejects.toThrow('a store read failed');
    expect(await how(request('claude-a'))).toBe('abstain');
  });
});

describe('a chain world with an incomplete live configuration fails closed (N222)', () => {
  const closed = (env: Record<string, string>, failClosed = true) =>
    panelConfig({ env, storage: new MemoryStorage(), now: () => Date.parse('2026-11-25T12:00:00Z'), failClosed });

  it('abstains on every call, in a panel or out of it, and never scripts a verdict', async () => {
    const cfg = closed({ HOLDBACK_ANTHROPIC_API_KEY: 'k' });
    cfg.allowLive = true;
    expect(cfg).toMatchObject({ live: false, closed: true });
    expect(cfg.missing).toEqual(['HOLDBACK_OPENAI_COMPATIBLE_API_KEY', 'HOLDBACK_OPENAI_COMPATIBLE_BASE_URL', 'HOLDBACK_GOOGLE_API_KEY']);
    for (const call of [() => cfg.provider.complete(request('claude-a')), () => cfg.panel(3, () => cfg.provider.complete(request('deepseek-a')))]) {
      const a = await call();
      expect(a).toMatchObject({ kind: 'error', transport: false });
      expect(JSON.stringify(a)).not.toContain(FAKE_JUDGE_MARK);
    }
    expect(await cfg.canRunLive(3)).toBe(false);
  });

  it('without the flag (SimChain, the local demo) the scripted judges stay, marked', async () => {
    const cfg = closed({}, false);
    expect(cfg).toMatchObject({ live: false, closed: false });
    const a = await cfg.provider.complete(request('claude-a'));
    expect(a.kind === 'ok' && a.text.includes(FAKE_JUDGE_MARK)).toBe(true);
  });

  it('logs one line at start that names the missing variables and no value', () => {
    const lines: string[] = [];
    const orig = console.warn;
    console.warn = (...a: unknown[]) => void lines.push(a.join(' '));
    try {
      closed({ HOLDBACK_ANTHROPIC_API_KEY: 'secret-value' });
    } finally {
      console.warn = orig;
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/HOLDBACK_OPENAI_COMPATIBLE_API_KEY/);
    expect(lines[0]).not.toContain('secret-value');
  });

  it('names the base URL when all three are set but it is not an https URL, and logs neither value', () => {
    const lines: string[] = [];
    const orig = console.warn;
    console.warn = (...a: unknown[]) => void lines.push(a.join(' '));
    let cfg: ReturnType<typeof closed>;
    try {
      cfg = closed({ HOLDBACK_ANTHROPIC_API_KEY: 'secret-a', HOLDBACK_OPENAI_COMPATIBLE_API_KEY: 'secret-b', HOLDBACK_OPENAI_COMPATIBLE_BASE_URL: 'http://judges.example', HOLDBACK_GOOGLE_API_KEY: 'secret-c' });
    } finally {
      console.warn = orig;
    }
    expect(cfg).toMatchObject({ live: false, closed: true, missing: ['HOLDBACK_OPENAI_COMPATIBLE_BASE_URL'] });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/HOLDBACK_OPENAI_COMPATIBLE_BASE_URL/);
    for (const v of ['secret-a', 'secret-b', 'secret-c', 'judges.example']) expect(lines[0]).not.toContain(v);
  });
});

describe('the live world carries both live registries (T-631)', () => {
  it('binds new deals to the second live registry (the flip) and carries the first with the same panel provider', async () => {
    const { cfg, live } = world(100);
    expect(LIVE_DEFAULT_REGISTRY).toBe('config/judges-live-2.yaml');
    expect(cfg.registry.hash).toBe(liveRegistry2().hash);
    expect(cfg.registryUri).toBe(LIVE_REGISTRY_2_URI);
    expect(cfg.kept.map((k) => [k.uri, k.registry.hash])).toEqual([[LIVE_REGISTRY_URI, liveRegistry().hash]]);
    const kept = cfg.kept[0]!;
    const a = await cfg.panel(3, () => kept.provider.complete(request('claude-opus-5-5')));
    expect(a.kind).toBe('ok');
    expect(live).toEqual(['claude-opus-5-5']);
    expect((await cfg.budget.used()).calls).toBe(1);
    const b = await kept.provider.complete(request('claude-opus-5-5'));
    expect(b.kind === 'error' && b.detail).toBe(ABSTAIN_DETAIL);
  });

  it('never carries the placeholder registry, live or scripted', () => {
    const { cfg } = world(100);
    expect(cfg.kept.map((k) => k.registry.hash)).not.toContain(placeholderRegistry().hash);
    const scripted = panelConfig({ env: {}, storage: new MemoryStorage(), now: () => 0 });
    expect(scripted.kept).toEqual([]);
  });
});

describe('the live panel under the Workers runtime (T-632)', () => {
  const ENV = { HOLDBACK_ANTHROPIC_API_KEY: 'ka', HOLDBACK_OPENAI_COMPATIBLE_API_KEY: 'ko', HOLDBACK_OPENAI_COMPATIBLE_BASE_URL: 'https://api.deepseek.com', HOLDBACK_GOOGLE_API_KEY: 'kg' };
  const VERDICT = JSON.stringify({ criteria: [], overall: 'pass', injectionSuspected: false, rationale: 'ok' });
  const workersFetch = (status = 200) =>
    (async (url: string, init: RequestInit = {}) => {
      if (init.redirect !== undefined && init.redirect !== 'follow' && init.redirect !== 'manual') throw new TypeError('Invalid redirect value, must be one of "follow" or "manual"');
      const json = url.includes('anthropic')
        ? { content: [{ type: 'text', text: VERDICT }], usage: { input_tokens: 10, output_tokens: 5 } }
        : url.includes('googleapis')
          ? { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: VERDICT }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } }
          : { choices: [{ message: { content: VERDICT } }], usage: { prompt_tokens: 10, completion_tokens: 5 } };
      return new Response(JSON.stringify(json), { status });
    }) as unknown as typeof globalThis.fetch;

  it('every seat of the default and the carried registry answers live, repeats included, and is counted by model', async () => {
    const cfg = panelConfig({ env: ENV, storage: new MemoryStorage(), now: () => Date.parse('2026-11-26T19:00:00Z'), fetch: workersFetch(), failClosed: true });
    expect(cfg).toMatchObject({ live: true, closed: false, missing: [] });
    cfg.allowLive = true;
    for (const reg of [cfg.registry, ...cfg.kept.map((k) => k.registry)]) {
      const provider = reg === cfg.registry ? cfg.provider : cfg.kept.find((k) => k.registry === reg)!.provider;
      const seats = reg.active.flatMap((e) => [e, { ...e, id: `${e.id}:2` }]);
      const answers = await cfg.panel(seats.length, () => Promise.all(seats.map((e) => provider.complete({ judgeId: e.id, provider: e.provider, model: e.model, system: 's', user: 'u', temperature: 0, maxOutputTokens: 100 }))));
      for (const [i, a] of answers.entries()) expect(a.kind, seats[i]!.id).toBe('ok');
    }
    const day = await cfg.budget.used();
    for (const e of cfg.registry.active) {
      const n = 2 * [cfg.registry, ...cfg.kept.map((k) => k.registry)].filter((r) => r.active.some((x) => x.model === e.model)).length;
      expect(day.byModel?.[e.model]).toMatchObject({ calls: n, input: 10 * n, output: 5 * n });
    }
  });

  it('counts the model ID each response names, and raises a mismatch with the pin as one alert line without content (R17 item 13, T-671)', async () => {
    const lines: string[] = [];
    const orig = console.warn;
    console.warn = (...a: unknown[]) => void lines.push(a.join(' '));
    try {
      const budget = new JudgeBudget(new MemoryStorage(), 30, () => Date.parse('2026-12-02T10:00:00Z'));
      await budget.take();
      const pin = { provider: 'google' as const, model: 'gemini-4-neon@2026-11-26', inputTokens: 1, outputTokens: 1 };
      budget.usage({ ...pin, served: 'gemini-4-neon' });
      budget.usage({ ...pin, served: 'gemini-4-neon-001', mismatch: true });
      for (const n of [2, 3, 4, 5]) budget.usage({ ...pin, served: `gemini-4-neon-00${n}`, mismatch: true });
      const m = (await budget.used()).byModel?.[pin.model];
      expect(m?.served).toEqual({ 'gemini-4-neon': 1, 'gemini-4-neon-001': 1, 'gemini-4-neon-002': 1, 'gemini-4-neon-003': 1, other: 2 });
      expect(m?.mismatches).toBe(5);
    } finally {
      console.warn = orig;
    }
    const alert = JSON.parse(lines[0]!);
    expect(alert).toMatchObject({ alert: 'judge-model-mismatch', provider: 'google', pinned: 'gemini-4-neon@2026-11-26', served: 'gemini-4-neon-001', effect: 'the seat counts as an error and its answer is not read' });
    expect(Object.keys(alert).sort()).toEqual(['alert', 'effect', 'pinned', 'provider', 'runbook', 'served']);
    expect(lines).toHaveLength(5);
  });

  it('a failed call is counted by model and code and logged as one line, with no key', async () => {
    const lines: string[] = [];
    const orig = console.warn;
    console.warn = (...a: unknown[]) => void lines.push(a.join(' '));
    try {
      const cfg = panelConfig({ env: ENV, storage: new MemoryStorage(), now: () => Date.parse('2026-11-26T19:00:00Z'), fetch: workersFetch(401), failClosed: true });
      cfg.allowLive = true;
      const e = cfg.registry.active.find((x) => x.provider === 'google')!;
      const a = await cfg.panel(3, () => cfg.provider.complete({ judgeId: e.id, provider: e.provider, model: e.model, system: 's', user: 'u', temperature: 0, maxOutputTokens: 100 }));
      expect(a.kind).toBe('error');
      expect((await cfg.budget.used()).byModel?.[e.model]?.errors).toEqual({ http_401: 1 });
    } finally {
      console.warn = orig;
    }
    expect(lines).toEqual(['judge call failed: google gemini-4-neon@2026-11-26 http_401']);
  });
});
