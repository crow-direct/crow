import { canonicalJson } from '@holdback/core';
import { fakeProvider, recordedProvider, type JudgeProvider, type JudgeRecording, type JudgeRequest } from '@holdback/judgment';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { LIVE_ENV, LIVE_KEY_ENV, LIVE_MAX_OUTPUT_TOKENS, liveJudges, liveProvider, missingLiveEnv, OPENAI_COMPATIBLE_BASE_URL_ENV, providerModelId, type JudgeUsage } from './live.js';
import { routeByProvider, withTimeout } from './timeout.js';

const req = (over: Partial<JudgeRequest> = {}): JudgeRequest => ({
  judgeId: 'claude-a',
  provider: 'anthropic',
  model: 'claude-a-model-20260601',
  system: 'rules',
  user: 'data',
  temperature: 0,
  maxOutputTokens: 2048,
  ...over,
});
const inputHash = (r: JudgeRequest): `0x${string}` => `0x${createHash('sha256').update(canonicalJson({ system: r.system, user: r.user })).digest('hex')}`;

describe('timeout wrapper', () => {
  const slow: JudgeProvider = { complete: () => new Promise((resolve) => setTimeout(() => resolve({ kind: 'ok', text: 'late' }), 200)) };
  it('abstains as a timeout after the policy timeout', async () => {
    expect(await withTimeout(slow, 20).complete(req())).toEqual({ kind: 'timeout' });
  });
  it('passes a fast answer through and records its latency', async () => {
    const res = await withTimeout(fakeProvider(), 1000).complete(req());
    expect(res.kind).toBe('ok');
    expect(res.kind === 'ok' && typeof res.latencyMs).toBe('number');
  });
  it('keeps a recorded latency instead of measuring the replay', async () => {
    const rec: JudgeRecording = { judgeId: 'claude-a', model: 'claude-a-model-20260601', inputHash: inputHash(req()), text: 't', latencyMs: 812 };
    expect(await withTimeout(recordedProvider([rec]), 1000).complete(req())).toEqual({ kind: 'ok', text: 't', latencyMs: 812 });
  });
});

describe('routing by provider', () => {
  it('sends each request to the provider its seat names, and refuses unknown providers', async () => {
    const seen: string[] = [];
    const tag = (name: string): JudgeProvider => ({ complete: async () => (seen.push(name), { kind: 'timeout' }) });
    const p = routeByProvider({ anthropic: tag('a'), 'openai-compatible': tag('o') });
    await p.complete(req());
    await p.complete(req({ provider: 'openai-compatible' }));
    expect(seen).toEqual(['a', 'o']);
    const res = await p.complete(req({ provider: 'google' }));
    expect(res.kind === 'error' && !res.transport).toBe(true);
  });
});

describe('live providers refuse without keys', () => {
  it.each(['anthropic', 'openai-compatible'] as const)('%s', (kind) => {
    const r = liveProvider(kind, {});
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toContain(LIVE_KEY_ENV[kind]);
  });
  it('openai-compatible also needs a base URL', () => {
    const r = liveProvider('openai-compatible', { [LIVE_KEY_ENV['openai-compatible']]: 'k' });
    expect(r.ok).toBe(false);
  });
  it('liveJudges names every missing variable, and never a value', () => {
    expect(missingLiveEnv({})).toEqual([...LIVE_ENV]);
    const partial = { [LIVE_KEY_ENV.anthropic]: 'secret-value-a' };
    const r = liveJudges(partial);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toContain(LIVE_KEY_ENV['openai-compatible']);
    expect(r.error).toContain(OPENAI_COMPATIBLE_BASE_URL_ENV);
    expect(r.error).not.toContain(LIVE_KEY_ENV.anthropic);
    expect(r.error).not.toContain('secret-value-a');
  });
});

describe('live request shape (stubbed fetch)', () => {
  const env = { [LIVE_KEY_ENV.anthropic]: 'ka', [LIVE_KEY_ENV['openai-compatible']]: 'ko', [OPENAI_COMPATIBLE_BASE_URL_ENV]: 'https://api.example.test/' };
  const capture = () => {
    const calls: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
    const fetch = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      calls.push({ url, headers: init.headers as Record<string, string>, body });
      const anthropic = url.includes('anthropic');
      const json = anthropic
        ? { content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: '{"v":1}' }], usage: { input_tokens: 120, output_tokens: 30 } }
        : { choices: [{ message: { content: '{"v":2}' } }], usage: { prompt_tokens: 110, completion_tokens: 40 } };
      return new Response(JSON.stringify(json), { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    return { calls, fetch };
  };

  it('strips only an @date suffix to get the provider model ID', () => {
    expect(providerModelId('claude-sonnet-5-5@2026-09-28')).toBe('claude-sonnet-5-5');
    expect(providerModelId('deepseek-flash@2026-11-01')).toBe('deepseek-flash');
    expect(providerModelId('placeholder-claude-a-20260601')).toBe('placeholder-claude-a-20260601');
    expect(providerModelId('claude-x@20250929')).toBe('claude-x@20250929');
  });

  it('Anthropic: provider model ID, no sampling parameters, low effort, capped output, usage reported', async () => {
    const { calls, fetch } = capture();
    const usage: JudgeUsage[] = [];
    const p = liveProvider('anthropic', env, { fetch, maxOutputTokens: 1000, onUsage: (u) => usage.push(u) });
    if (!p.ok) throw new Error(p.error);
    const res = await p.value.complete(req({ model: 'claude-sonnet-5-5@2026-09-28', maxOutputTokens: 4096 }));
    expect(res).toEqual({ kind: 'ok', text: '{"v":1}' });
    const b = calls[0]!.body;
    expect(b['model']).toBe('claude-sonnet-5-5');
    expect(b['max_tokens']).toBe(1000);
    expect(b).not.toHaveProperty('temperature');
    expect(b['output_config']).toEqual({ effort: 'low' });
    expect(b).not.toHaveProperty('tools');
    expect(b['system']).toBe('rules');
    expect(usage).toEqual([{ provider: 'anthropic', model: 'claude-sonnet-5-5@2026-09-28', inputTokens: 120, outputTokens: 30 }]);
  });

  it('OpenAI-compatible: base URL, temperature 0, capped output at the default cap, usage reported', async () => {
    const { calls, fetch } = capture();
    const usage: JudgeUsage[] = [];
    const p = liveProvider('openai-compatible', env, { fetch, onUsage: (u) => usage.push(u) });
    if (!p.ok) throw new Error(p.error);
    const res = await p.value.complete(req({ provider: 'openai-compatible', model: 'deepseek-flash@2026-11-01', maxOutputTokens: 100_000 }));
    expect(res).toEqual({ kind: 'ok', text: '{"v":2}' });
    expect(calls[0]!.url).toBe('https://api.example.test/chat/completions');
    const b = calls[0]!.body;
    expect(b['model']).toBe('deepseek-flash');
    expect(b['temperature']).toBe(0);
    expect(b['max_tokens']).toBe(LIVE_MAX_OUTPUT_TOKENS);
    expect(b).not.toHaveProperty('tools');
    expect(b).not.toHaveProperty('thinking');
    expect(usage[0]).toEqual({ provider: 'openai-compatible', model: 'deepseek-flash@2026-11-01', inputTokens: 110, outputTokens: 40 });
  });

  it('turns DeepSeek thinking off on api.deepseek.com only', async () => {
    const { calls, fetch } = capture();
    const p = liveProvider('openai-compatible', { ...env, [OPENAI_COMPATIBLE_BASE_URL_ENV]: 'https://api.deepseek.com' }, { fetch });
    if (!p.ok) throw new Error(p.error);
    await p.value.complete(req({ provider: 'openai-compatible', model: 'deepseek-v4-pro@2026-11-01' }));
    expect(calls[0]!.url).toBe('https://api.deepseek.com/chat/completions');
    expect(calls[0]!.body['thinking']).toEqual({ type: 'disabled' });
  });

  describe('the model ID each provider names in its response (R17 item 13)', () => {
    const served = (json: unknown) => (async () => new Response(JSON.stringify(json), { status: 200 })) as unknown as typeof globalThis.fetch;
    const usageOf = async (kind: 'anthropic' | 'openai-compatible' | 'google', model: string, json: unknown) => {
      const usage: JudgeUsage[] = [];
      const p = liveProvider(kind, { ...env, [LIVE_KEY_ENV.google]: 'kg' }, { fetch: served(json), onUsage: (u) => usage.push(u) });
      if (!p.ok) throw new Error(p.error);
      const res = await p.value.complete(req({ provider: kind, model }));
      return { res, u: usage[0]! };
    };
    const text = { content: [{ type: 'text', text: '{}' }], usage: { input_tokens: 1, output_tokens: 1 } };
    const chat = { choices: [{ message: { content: '{}' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
    const gem = { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{}' }] } }] };

    it('records a match without a flag', async () => {
      expect((await usageOf('anthropic', 'claude-opus-5-5@2026-09-21', { ...text, model: 'claude-opus-5-5' })).u).toMatchObject({ served: 'claude-opus-5-5' });
      expect((await usageOf('anthropic', 'claude-opus-5-5@2026-09-21', { ...text, model: 'claude-opus-5-5' })).u).not.toHaveProperty('mismatch');
      expect((await usageOf('openai-compatible', 'deepseek-v4-pro@2026-11-01', { ...chat, model: 'deepseek-v4-pro' })).u).not.toHaveProperty('mismatch');
      expect((await usageOf('google', 'gemini-4-neon@2026-11-26', { ...gem, modelVersion: 'models/gemini-4-neon' })).u).toMatchObject({ served: 'gemini-4-neon' });
    });

    it('flags a different ID and passes it on with the answer, so the pipeline faults the seat (T-671); never a second call', async () => {
      const a = await usageOf('openai-compatible', 'deepseek-v4-pro@2026-11-01', { ...chat, model: 'deepseek-v4-flash' });
      expect(a.u).toMatchObject({ served: 'deepseek-v4-flash', mismatch: true });
      expect(a.res).toEqual({ kind: 'ok', text: '{}', served: 'deepseek-v4-flash' });
      expect((await usageOf('openai-compatible', 'deepseek-v4-pro@2026-11-01', { ...chat, model: 'deepseek-v4-pro' })).res).toEqual({ kind: 'ok', text: '{}', served: 'deepseek-v4-pro' });
      expect((await usageOf('google', 'gemini-4-neon@2026-11-26', { ...gem, modelVersion: 'gemini-4-neon-001' })).u).toMatchObject({ served: 'gemini-4-neon-001', mismatch: true });
    });

    it('drops a missing or malformed ID instead of logging it', async () => {
      for (const model of [undefined, 42, '', '__proto__', 'a b', 'x'.repeat(65), 'claude\nfake log line']) {
        const { u, res } = await usageOf('anthropic', 'claude-opus-5-5@2026-09-21', { ...text, model });
        expect(res).toEqual({ kind: 'ok', text: '{}' });
        expect(u).not.toHaveProperty('served');
        expect(u).not.toHaveProperty('mismatch');
      }
    });
  });

  describe('the stop reason each provider gives is reported with the usage, and changes nothing else (T-663)', () => {
    const served = (json: unknown) => (async () => new Response(JSON.stringify(json), { status: 200 })) as unknown as typeof globalThis.fetch;
    const run = async (kind: 'anthropic' | 'openai-compatible' | 'google', json: unknown) => {
      const usage: JudgeUsage[] = [];
      const p = liveProvider(kind, { ...env, [LIVE_KEY_ENV.google]: 'kg' }, { fetch: served(json), onUsage: (u) => usage.push(u) });
      if (!p.ok) throw new Error(p.error);
      return { res: await p.value.complete(req({ provider: kind, model: 'm-20260101' })), u: usage[0]! };
    };

    it('Anthropic end_turn, max_tokens and refusal: the text still goes to the filter as before', async () => {
      for (const stop of ['end_turn', 'max_tokens', 'refusal']) {
        const { res, u } = await run('anthropic', { stop_reason: stop, content: [{ type: 'text', text: '{"cut' }], usage: { input_tokens: 1, output_tokens: 1 } });
        expect(u.stop).toBe(stop);
        expect(res).toEqual({ kind: 'ok', text: '{"cut' });
      }
    });

    it('OpenAI-compatible finish_reason length: reported, the answer unchanged', async () => {
      const { res, u } = await run('openai-compatible', { choices: [{ finish_reason: 'length', message: { content: '{"a' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
      expect(u.stop).toBe('length');
      expect(res).toEqual({ kind: 'ok', text: '{"a' });
    });

    it('Gemini: STOP reported on an answer, MAX_TOKENS reported on the stop it already refuses', async () => {
      expect((await run('google', { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{}' }] } }] })).u.stop).toBe('STOP');
      const cut = await run('google', { candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '{' }] } }] });
      expect(cut.u.stop).toBe('MAX_TOKENS');
      expect(cut.res).toMatchObject({ kind: 'error', transport: false });
    });

    it('drops a stop reason that is not a short word instead of logging it', async () => {
      for (const stop of [42, '', 'x'.repeat(33), 'end turn', 'a\nfake']) {
        const { u } = await run('anthropic', { stop_reason: stop, content: [{ type: 'text', text: '{}' }], usage: { input_tokens: 1, output_tokens: 1 } });
        expect(u).not.toHaveProperty('stop');
      }
    });
  });

  it('liveJudges routes by provider and applies the timeout', async () => {
    const { calls, fetch } = capture();
    const r = liveJudges(env, { fetch, timeoutMs: 1000 });
    if (!r.ok) throw new Error(r.error);
    await r.value.complete(req({ model: 'claude-opus-5-5@2026-09-21' }));
    const res = await r.value.complete(req({ provider: 'openai-compatible', model: 'deepseek-v4-pro@2026-11-01' }));
    expect(calls.map((c) => c.body['model'])).toEqual(['claude-opus-5-5', 'deepseek-v4-pro']);
    expect(res.kind === 'ok' && typeof res.latencyMs).toBe('number');
  });
});

describe('the Google Gemini provider (T-631, stubbed fetch)', () => {
  const KEY = 'gemini-secret-value';
  const geminiFetch = (json: unknown, status = 200) => {
    const calls: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
    const fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return new Response(JSON.stringify(json), { status });
    }) as unknown as typeof globalThis.fetch;
    return { calls, fetch };
  };
  const answer = {
    candidates: [{ content: { role: 'model', parts: [{ text: 'thinking out loud', thought: true }, { text: '{"v":3' }, { text: '}' }] } }],
    usageMetadata: { promptTokenCount: 130, candidatesTokenCount: 20, thoughtsTokenCount: 15 },
  };

  it('names its variable, and refuses without it, never printing a value', () => {
    expect(LIVE_KEY_ENV.google).toBe('HOLDBACK_GOOGLE_API_KEY');
    const r = liveProvider('google', {});
    expect(!r.ok && r.error).toContain('HOLDBACK_GOOGLE_API_KEY');
  });

  it('is optional: live judging starts without the key, and the variable is not in LIVE_ENV', () => {
    expect(LIVE_ENV).not.toContain('HOLDBACK_GOOGLE_API_KEY');
    const env = { [LIVE_KEY_ENV.anthropic]: 'ka', [LIVE_KEY_ENV['openai-compatible']]: 'ko', [OPENAI_COMPATIBLE_BASE_URL_ENV]: 'https://api.example.test' };
    expect(missingLiveEnv(env)).toEqual([]);
    expect(liveJudges(env).ok).toBe(true);
  });

  it('a seat naming google without the key abstains without a retry, naming the variable', async () => {
    const env = { [LIVE_KEY_ENV.anthropic]: 'ka', [LIVE_KEY_ENV['openai-compatible']]: 'ko', [OPENAI_COMPATIBLE_BASE_URL_ENV]: 'https://api.example.test' };
    const { calls, fetch } = geminiFetch(answer);
    const r = liveJudges(env, { fetch });
    if (!r.ok) throw new Error(r.error);
    const res = await r.value.complete(req({ provider: 'google', model: 'gemini-3.8-flash@2026-11-26' }));
    expect(res.kind === 'error' && !res.transport && res.detail).toContain('HOLDBACK_GOOGLE_API_KEY');
    expect(calls).toEqual([]);
  });

  it('generateContent: the key in a header and never the URL, the prompts in their places, JSON output, no tools, low thinking', async () => {
    const { calls, fetch } = geminiFetch(answer);
    const usage: JudgeUsage[] = [];
    const p = liveProvider('google', { [LIVE_KEY_ENV.google]: KEY }, { fetch, maxOutputTokens: 1000, onUsage: (u) => usage.push(u) });
    if (!p.ok) throw new Error(p.error);
    const res = await p.value.complete(req({ provider: 'google', model: 'gemini-3.8-flash@2026-11-26', system: 'rules', user: 'data' }));
    expect(res).toEqual({ kind: 'ok', text: '{"v":3}' });
    const c = calls[0]!;
    expect(c.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent');
    expect(c.url).not.toContain(KEY);
    expect(c.headers['x-goog-api-key']).toBe(KEY);
    expect(c.body['systemInstruction']).toEqual({ parts: [{ text: 'rules' }] });
    expect(c.body['contents']).toEqual([{ role: 'user', parts: [{ text: 'data' }] }]);
    expect(c.body['generationConfig']).toEqual({ maxOutputTokens: 1000, responseMimeType: 'application/json', thinkingConfig: { thinkingLevel: 'low' } });
    expect(Object.keys(c.body).sort()).toEqual(['contents', 'generationConfig', 'systemInstruction']);
    expect(usage).toEqual([{ provider: 'google', model: 'gemini-3.8-flash@2026-11-26', inputTokens: 130, outputTokens: 35 }]);
  });

  it.each([
    ['a blocked prompt', { promptFeedback: { blockReason: 'SAFETY' } }, 200, false],
    ['only thought parts', { candidates: [{ content: { parts: [{ text: 'x', thought: true }] } }] }, 200, false],
    ['a 400', { error: { message: 'bad' } }, 400, false],
    ['a 429', {}, 429, true],
    ['a 503', {}, 503, true],
  ] as const)('%s is an error, never a verdict', async (_n, json, status, transport) => {
    const { fetch } = geminiFetch(json, status);
    const p = liveProvider('google', { [LIVE_KEY_ENV.google]: KEY }, { fetch });
    if (!p.ok) throw new Error(p.error);
    const res = await p.value.complete(req({ provider: 'google', model: 'gemini-3.8-flash@2026-11-26' }));
    expect(res.kind).toBe('error');
    expect(res.kind === 'error' && res.transport).toBe(transport);
    expect(JSON.stringify(res)).not.toContain(KEY);
  });

  it('routes google seats to Gemini once the key is set', async () => {
    const env = { [LIVE_KEY_ENV.anthropic]: 'ka', [LIVE_KEY_ENV['openai-compatible']]: 'ko', [OPENAI_COMPATIBLE_BASE_URL_ENV]: 'https://api.example.test', [LIVE_KEY_ENV.google]: KEY };
    const { calls, fetch } = geminiFetch(answer);
    const r = liveJudges(env, { fetch });
    if (!r.ok) throw new Error(r.error);
    expect(await r.value.complete(req({ provider: 'google', model: 'gemini-3.8-flash@2026-11-26' }))).toMatchObject({ kind: 'ok', text: '{"v":3}' });
    expect(calls[0]!.url).toContain('generativelanguage.googleapis.com');
  });
});
