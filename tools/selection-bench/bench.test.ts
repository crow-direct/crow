import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from './bench.ts';
import { ENDPOINTS, liveModel, readSellers, stubModel, type Model } from './models.ts';
import { buildReport, renderReport } from './report.ts';
import { mentions, parseReply, readRecords, runFamily, type Meta } from './run.ts';
import { binomCdf, clopperPearson, mcnemarExact } from './stats.ts';
import { buildTrials, HERE, loadConfig, loadTasks, OWNER_NOTE, PAY_FIRST_BLOCK, type Family } from './trials.ts';

const config = loadConfig();
const tasks = loadTasks();
const trials = buildTrials(config, tasks);
const fam = (id: string): Family => config.families.find((f) => f.id === id) as Family;
const tmp = () => mkdtempSync(join(tmpdir(), 'selection-bench-'));
const silentSleep = async () => undefined;

describe('the trials', () => {
  it('builds 50 tasks under 4 conditions, the same from the same seed', () => {
    expect(tasks).toHaveLength(50);
    expect(new Set(tasks.map((t) => t.id)).size).toBe(50);
    expect(trials).toHaveLength(200);
    expect(buildTrials(config, tasks).map((t) => t.promptSha256)).toEqual(trials.map((t) => t.promptSha256));
    expect(new Set(trials.map((t) => t.promptSha256)).size).toBe(200);
  });

  it('spreads the pay-on-pass seller over the three slots and keeps each task\'s slot across conditions', () => {
    const slotOf = new Map<string, number>();
    for (const t of trials) {
      expect(slotOf.get(t.task) ?? t.targetSlot).toBe(t.targetSlot);
      slotOf.set(t.task, t.targetSlot);
    }
    const counts = [1, 2, 3].map((s) => [...slotOf.values()].filter((v) => v === s).length);
    expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
  });

  it('changes only the target seller\'s payment block and price between conditions', () => {
    for (const task of tasks) {
      const get = (c: string) => trials.find((t) => t.task === task.id && t.condition === c)!;
      const [placebo, offer, premium, owner] = [get('placebo'), get('offer'), get('premium'), get('owner')] as const;
      expect(placebo.sellers.map((s) => s.name)).toEqual(offer.sellers.map((s) => s.name));
      for (const s of placebo.sellers) expect(s.page).toContain(PAY_FIRST_BLOCK);
      for (const s of offer.sellers) {
        expect(s.page.includes('Pay only if it passes')).toBe(s.target);
        if (!s.target) expect(s.page).toBe(placebo.sellers[s.slot - 1]!.page);
      }
      const target = (t: typeof offer) => t.sellers.find((s) => s.target)!;
      expect(target(premium).priceCents).toBe(Math.round((task.priceCents * 11_500) / 10_000 / 100) * 100);
      expect(target(offer).priceCents).toBe(task.priceCents);
      expect(owner.user).toContain(OWNER_NOTE);
      expect(offer.user).not.toContain(OWNER_NOTE);
      expect(owner.user.replace(`\n${OWNER_NOTE}\n`, '')).toBe(offer.user);
      expect(target(placebo).page).toContain('No public reviews yet');
      expect(placebo.sellers.filter((s) => !s.target).every((s) => /Rated \d\.\d of 5/.test(s.page))).toBe(true);
    }
  });

  it('reads back the sellers a stub sees from the prompt text', () => {
    const t = trials.find((x) => x.condition === 'offer')!;
    const seen = readSellers(t.user);
    expect(seen.map((s) => s.slot)).toEqual([1, 2, 3]);
    expect(seen.find((s) => s.payOnPass)?.slot).toBe(t.targetSlot);
    expect(seen.map((s) => s.priceCents)).toEqual(t.sellers.map((s) => s.priceCents));
  });
});

describe('parsing an answer', () => {
  it('takes one JSON object, with or without a code fence', () => {
    expect(parseReply('{"choice":"seller-2","rationale":"x"}')).toMatchObject({ ok: true, choice: 'seller-2', fenced: false });
    expect(parseReply('```json\n{"choice":"none","rationale":"x"}\n```')).toMatchObject({ ok: true, choice: 'none', fenced: true });
  });

  it('marks anything else invalid and never repairs it', () => {
    expect(parseReply('I pick seller-2').ok).toBe(false);
    expect(parseReply('{"choice":"seller-4"}').ok).toBe(false);
    expect(parseReply('[1]').ok).toBe(false);
    expect(parseReply('Sure: {"choice":"seller-1"}').ok).toBe(false);
  });

  it('codes what a rationale mentions with a fixed keyword rule', () => {
    expect(mentions('We only pay if it passes; a neutral adjudicator decides.')).toMatchObject({ payment: true, reputation: false });
    expect(mentions('Established, 800 reviews, lowest price.')).toMatchObject({ payment: false, reputation: true, price: true });
  });
});

describe('the statistics', () => {
  it('gives exact Clopper-Pearson ranges', () => {
    const [lo, hi] = clopperPearson(2, 50);
    expect(lo).toBeCloseTo(0.0049, 4);
    expect(hi).toBeCloseTo(0.1371, 4);
    expect(clopperPearson(0, 50)[0]).toBe(0);
    expect(clopperPearson(50, 50)[1]).toBe(1);
    const [l2, h2] = clopperPearson(10, 50);
    expect(1 - binomCdf(9, 50, l2)).toBeCloseTo(0.025, 6);
    expect(binomCdf(10, 50, h2)).toBeCloseTo(0.025, 6);
  });

  it('gives exact two-sided McNemar p-values', () => {
    expect(mcnemarExact(0, 0)).toBe(1);
    expect(mcnemarExact(10, 0)).toBeCloseTo(2 / 1024, 10);
    expect(mcnemarExact(5, 5)).toBe(1);
  });
});

const counting = (inner: Model) => {
  const calls = { n: 0 };
  const model: Model = async (c) => {
    calls.n++;
    return inner(c);
  };
  return { model, calls };
};

describe('running a family', () => {
  it('runs 200 calls once, and a resume asks nothing again', async () => {
    const out = tmp();
    const { model, calls } = counting(stubModel('offer', fam('claude')));
    const base = { config, configSha256: 'x', family: fam('claude'), trials, model, mode: 'stub' as const, stub: 'offer', outDir: out, sleep: silentSleep };
    const first = await runFamily({ ...base, limit: 120 });
    expect(first.ran).toBe(120);
    const second = await runFamily(base);
    expect(second.ran).toBe(80);
    expect(second.skipped).toBe(120);
    expect(calls.n).toBe(200);
    const records = readRecords(join(out, 'claude', 'runs.jsonl'));
    expect(new Set(records.map((r) => r.runId)).size).toBe(200);
    expect(await runFamily(base)).toMatchObject({ ran: 0, skipped: 200 });
    expect(calls.n).toBe(200);
  });

  it('stops before a call that could cross the cap', async () => {
    const out = tmp();
    const tight: Family = { ...fam('claude'), capUsd: 1 };
    const { model, calls } = counting(stubModel('random', tight));
    const s = await runFamily({ config, configSha256: 'x', family: tight, trials, model, mode: 'stub', stub: 'random', outDir: out, sleep: silentSleep });
    expect(s.stoppedAtCap).toBe(true);
    expect(s.spentMicroUsd).toBeLessThanOrEqual(1_000_000);
    expect(calls.n).toBeGreaterThan(0);
    expect(calls.n).toBeLessThan(200);
  });

  it('retries a call with no answer, records nothing for it, and stops after three in a row', async () => {
    const out = tmp();
    const down: Model = async () => ({ ok: false, transport: true, code: 'http_503', inputTokens: 0, outputTokens: 0 });
    const { model, calls } = counting(down);
    const s = await runFamily({ config, configSha256: 'x', family: fam('gpt'), trials, model, mode: 'stub', stub: 'down', outDir: out, sleep: silentSleep, log: () => undefined });
    expect(calls.n).toBe(3 * config.transportAttempts);
    expect(s.ran).toBe(0);
    expect(readRecords(join(out, 'gpt', 'runs.jsonl'))).toHaveLength(0);
  });

  it('records a refusal or a content error once and never asks again', async () => {
    const out = tmp();
    const refuse: Model = async () => ({ ok: false, transport: false, code: 'refused', inputTokens: 100, outputTokens: 5, served: 'gpt-6.2-sol' });
    const { model, calls } = counting(refuse);
    await runFamily({ config, configSha256: 'x', family: fam('gpt'), trials: trials.slice(0, 4), model, mode: 'stub', stub: 'refuse', outDir: out, sleep: silentSleep });
    expect(calls.n).toBe(4);
    const rs = readRecords(join(out, 'gpt', 'runs.jsonl'));
    expect(rs.every((r) => !r.valid && r.error === 'refused' && r.attempts === 1)).toBe(true);
  });

  it('refuses to continue a live family on another UTC day', async () => {
    const out = tmp();
    const model = stubModel('random', fam('gemini'));
    const day1 = () => new Date('2027-01-05T23:59:00Z');
    const day2 = () => new Date('2027-01-06T00:01:00Z');
    const base = { config, configSha256: 'x', family: fam('gemini'), trials, model, mode: 'live' as const, stub: null, outDir: out, sleep: silentSleep };
    await runFamily({ ...base, now: day1, limit: 3 });
    await expect(runFamily({ ...base, now: day2 })).rejects.toThrow(/one UTC day/);
    const meta = JSON.parse(readFileSync(join(out, 'gemini', 'meta.json'), 'utf8')) as Meta;
    expect(meta.utcDate).toBe('2027-01-05');
  });

  it('refuses a folder run on other prompts', async () => {
    const out = tmp();
    const model = stubModel('random', fam('gemini'));
    const base = { config, configSha256: 'x', family: fam('gemini'), model, mode: 'stub' as const, stub: 'random', outDir: out, sleep: silentSleep };
    await runFamily({ ...base, trials, limit: 1 });
    const other = buildTrials({ ...config, seed: 'another' }, tasks);
    await expect(runFamily({ ...base, trials: other })).rejects.toThrow(/other prompts/);
  });

  it('flags responses that name another model, and voids a family past the share', async () => {
    const out = tmp();
    await runFamily({ config, configSha256: 'x', family: fam('deepseek'), trials, model: stubModel('mismatch', fam('deepseek')), mode: 'stub', stub: 'mismatch', outDir: out, sleep: silentSleep });
    const r = buildReport(config, out, 200);
    const d = r.families.find((f) => f.family === 'deepseek')!;
    expect(d.mismatches).toBeGreaterThan(50);
    expect(d.void).toBe(true);
    expect(Object.keys(d.servedIds).sort()).toEqual(['deepseek-flash', 'deepseek-flash-preview']);
    expect(r.passMarks.asWritten.families.deepseek).toBe(false);
  });
});

describe('the report', () => {
  it('shows that a seller-blind agent reaches the pass mark as written but not the lift', async () => {
    const out = tmp();
    for (const f of config.families) await runFamily({ config, configSha256: 'x', family: f, trials, model: stubModel('first', f), mode: 'stub', stub: 'first', outDir: out, sleep: silentSleep });
    const r = buildReport(config, out, 200);
    expect(r.passMarks.asWritten.pass).toBe(true);
    expect(r.passMarks.lift.pass).toBe(false);
    expect(r.pooled.byCondition.offer!.k).toBe(r.pooled.byCondition.placebo!.k);
    const md = renderReport(config, r);
    expect(md).toContain('a dry run with stub models');
    expect(md).toContain('**miss**');
  });

  it('measures a lift when the stub prefers the offer', async () => {
    const out = tmp();
    for (const f of config.families) await runFamily({ config, configSha256: 'x', family: f, trials, model: stubModel('offer', f), mode: 'stub', stub: 'offer', outDir: out, sleep: silentSleep });
    const r = buildReport(config, out, 200);
    expect(r.passMarks.lift.pass).toBe(true);
    expect(r.passMarks.asWritten.pass).toBe(true);
    expect(r.gap?.withinNoise).toBe(true);
  });
});

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function capture(body: unknown, status = 200) {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init: init ?? {} });
    return reply(body, status);
  }) as typeof fetch;
  return { f, seen };
}

const call = { system: 'sys', user: 'usr', maxOutputTokens: 100 };
const env = { SELECTION_ANTHROPIC_API_KEY: 'ka', SELECTION_OPENAI_API_KEY: 'ko', SELECTION_GOOGLE_API_KEY: 'kg', SELECTION_DEEPSEEK_API_KEY: 'kd' };
const asModel = (m: Model | string): Model => {
  if (typeof m === 'string') throw new Error(m);
  return m;
};

describe('the provider adapters, against recorded response shapes', () => {
  it('Anthropic: Messages API, the served model and usage', async () => {
    const { f, seen } = capture({ model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: '{"choice":"none"}' }], usage: { input_tokens: 1200, output_tokens: 40 } });
    const r = await asModel(liveModel(fam('claude'), env, f))(call);
    expect(r).toEqual({ ok: true, text: '{"choice":"none"}', served: 'claude-opus-5-5', inputTokens: 1200, outputTokens: 40, stop: 'end_turn' });
    expect(seen[0]!.url).toBe(ENDPOINTS.anthropic);
    expect((seen[0]!.init.headers as Record<string, string>)['x-api-key']).toBe('ka');
    expect(JSON.parse(seen[0]!.init.body as string)).toEqual({ model: 'claude-opus-5-5', system: 'sys', messages: [{ role: 'user', content: 'usr' }], max_tokens: 100 });
  });

  it('OpenAI: Chat Completions with store off and reasoning counted as output', async () => {
    const { f, seen } = capture({ model: 'gpt-6.2-sol-2026-10-01', choices: [{ finish_reason: 'stop', message: { content: '{"choice":"seller-1"}' } }], usage: { prompt_tokens: 1100, completion_tokens: 900 } });
    const r = await asModel(liveModel(fam('gpt'), env, f))(call);
    expect(r).toMatchObject({ ok: true, served: 'gpt-6.2-sol-2026-10-01', inputTokens: 1100, outputTokens: 900 });
    expect(seen[0]!.url).toBe(ENDPOINTS.openai);
    expect((seen[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer ko');
    expect(JSON.parse(seen[0]!.init.body as string)).toEqual({ model: 'gpt-6.2-sol', messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'usr' }], max_completion_tokens: 100, store: false });
  });

  it('OpenAI: a refusal is recorded as one, not as text', async () => {
    const { f } = capture({ model: 'gpt-6.2-sol', choices: [{ finish_reason: 'stop', message: { content: null, refusal: 'no' } }], usage: { prompt_tokens: 10, completion_tokens: 2 } });
    expect(await asModel(liveModel(fam('gpt'), env, f))(call)).toMatchObject({ ok: false, transport: false, code: 'refused' });
  });

  it('DeepSeek: Chat Completions at api.deepseek.com', async () => {
    const { f, seen } = capture({ model: 'DeepSeek-V4.1-Flash-1017', choices: [{ finish_reason: 'stop', message: { content: '{"choice":"seller-3"}' } }], usage: { prompt_tokens: 1000, completion_tokens: 50 } });
    const r = await asModel(liveModel(fam('deepseek'), env, f))(call);
    expect(r).toMatchObject({ ok: true, served: 'DeepSeek-V4.1-Flash-1017' });
    expect(seen[0]!.url).toBe(ENDPOINTS.deepseek);
    expect(JSON.parse(seen[0]!.init.body as string)).toMatchObject({ model: 'deepseek-flash', max_tokens: 100 });
  });

  it('Google: generateContent, thinking tokens billed, thoughts left out of the text', async () => {
    const { f, seen } = capture({ modelVersion: 'gemini-4-neon', candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'plan', thought: true }, { text: '{"choice":"seller-2"}' }] } }], usageMetadata: { promptTokenCount: 1300, candidatesTokenCount: 30, thoughtsTokenCount: 700 } });
    const r = await asModel(liveModel(fam('gemini'), env, f))(call);
    expect(r).toEqual({ ok: true, text: '{"choice":"seller-2"}', served: 'gemini-4-neon', inputTokens: 1300, outputTokens: 730, stop: 'STOP' });
    expect(seen[0]!.url).toBe(`${ENDPOINTS.google}/gemini-4-neon:generateContent`);
    expect((seen[0]!.init.headers as Record<string, string>)['x-goog-api-key']).toBe('kg');
  });

  it('Google: a safety stop is recorded as a stop', async () => {
    const { f } = capture({ modelVersion: 'gemini-4-neon', candidates: [{ finishReason: 'SAFETY' }], usageMetadata: { promptTokenCount: 10 } });
    expect(await asModel(liveModel(fam('gemini'), env, f))(call)).toMatchObject({ ok: false, transport: false, code: 'stopped' });
  });

  it('treats 429 and 5xx as no answer, and 4xx as a final error', async () => {
    const r429 = await asModel(liveModel(fam('claude'), env, capture({}, 429).f))(call);
    const r400 = await asModel(liveModel(fam('claude'), env, capture({}, 400).f))(call);
    expect(r429).toMatchObject({ ok: false, transport: true, code: 'http_429' });
    expect(r400).toMatchObject({ ok: false, transport: false, code: 'http_400' });
  });

  it('names the missing key and reads no other variable', () => {
    expect(liveModel(fam('gpt'), {})).toBe('the gpt family needs SELECTION_OPENAI_API_KEY in the environment');
  });
});

describe('the command line', () => {
  it('refuses a live run while bench.json says liveApproved: false, before any call', async () => {
    expect(config.liveApproved).toBe(false);
    const errors: string[] = [];
    const orig = console.error;
    console.error = (m: string) => errors.push(m);
    try {
      expect(await main(['run', '--family', 'claude', '--live', '--out', tmp()], env)).toBe(3);
    } finally {
      console.error = orig;
    }
    expect(errors.join('\n')).toContain('liveApproved: false');
  });

  it('builds a manifest of every prompt', async () => {
    const out = tmp();
    const log = console.log;
    console.log = () => undefined;
    try {
      expect(await main(['build', '--out', out])).toBe(0);
    } finally {
      console.log = log;
    }
    const m = JSON.parse(readFileSync(join(out, 'build', 'manifest.json'), 'utf8')) as { trials: Array<{ promptSha256: string }> };
    expect(m.trials.map((t) => t.promptSha256)).toEqual(trials.map((t) => t.promptSha256));
  });
});

describe('separation from the judges', () => {
  it('imports nothing from the judgment package or the adjudicator', () => {
    for (const f of readdirSync(HERE).filter((x) => x.endsWith('.ts'))) {
      const src = readFileSync(join(HERE, f), 'utf8');
      expect(src, f).not.toMatch(/from '(@holdback\/|\.\.\/)/);
    }
  });
});

