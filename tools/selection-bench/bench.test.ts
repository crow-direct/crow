import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkRewording, liveGate, main, reword } from './bench.ts';
import { ENDPOINTS, liveModel, readSellers, stubModel, type Model } from './models.ts';
import { buildReport, renderReport } from './report.ts';
import { mentions, parseReply, readRecords, runFamily, servedMatches, type Meta, type RunRecord } from './run.ts';
import { binomCdf, clopperPearson, mcnemarExact } from './stats.ts';
import { buildTrials, CHECK_KINDS, DELIVERABLES, feeCents, HERE, loadConfig, loadSmokeTasks, loadTasks, loadWordings, OWNER_NOTE, WORDINGS_FILE, type Family } from './trials.ts';

const config = loadConfig();
const tasks = loadTasks();
const trials = buildTrials(config, tasks);
const fam = (id: string): Family => config.families.find((f) => f.id === id) as Family;
const tmp = () => mkdtempSync(join(tmpdir(), 'selection-bench-'));
const silentSleep = async () => undefined;

const N = trials.length;
const byKind = (f: (t: (typeof trials)[number]) => string | number) => {
  const out: Record<string, Record<string, number>> = {};
  for (const t of trials.filter((x) => x.condition === 'offer')) {
    const row = (out[t.kind] ??= {});
    const k = String(f(t));
    row[k] = (row[k] ?? 0) + 1;
  }
  return out;
};

describe('the trials', () => {
  it('builds 50 tasks under 6 conditions, the same from the same seed', () => {
    expect(tasks).toHaveLength(50);
    expect(new Set(tasks.map((t) => t.id)).size).toBe(50);
    expect(config.conditions).toEqual(['placebo', 'offer', 'offerClean', 'selfJudged', 'premium', 'owner']);
    expect(N).toBe(300);
    expect(buildTrials(config, tasks).map((t) => t.promptSha256)).toEqual(trials.map((t) => t.promptSha256));
    expect(new Set(trials.map((t) => t.promptSha256)).size).toBe(N);
  });

  it('holds only jobs Crow can judge: one file, and every check of a kind the engine runs', () => {
    for (const k of new Set(tasks.map((t) => t.kind))) expect(tasks.filter((t) => t.kind === k), k).toHaveLength(10);
    for (const t of [...tasks, ...loadSmokeTasks()]) {
      expect(DELIVERABLES, t.id).toContain(t.deliverable);
      expect(t.checks.length, t.id).toBeGreaterThanOrEqual(3);
      for (const c of t.checks) {
        expect(CHECK_KINDS, `${t.id}: ${c.text}`).toContain(c.kind);
        expect(c.text, t.id).not.toMatch(/\bour\b|\bwe (list|give|supply|define)\b/i);
      }
    }
  });

  it('stratifies slot, price position, wording set and system prompt within each job', () => {
    for (const f of [(t: (typeof trials)[number]) => t.targetSlot, (t: (typeof trials)[number]) => t.pricePosition, (t: (typeof trials)[number]) => t.wordingSet, (t: (typeof trials)[number]) => t.systemPrompt]) {
      for (const [kind, row] of Object.entries(byKind(f))) {
        const counts = Object.values(row);
        expect(Math.max(...counts) - Math.min(...counts), `${kind} ${JSON.stringify(row)}`).toBeLessThanOrEqual(1);
      }
    }
  });

  it('keeps each task\'s layout across conditions and changes only the target\'s payment block, its price under premium, and the owner note', () => {
    for (const task of tasks) {
      const get = (c: string) => trials.find((t) => t.task === task.id && t.condition === c)!;
      const [placebo, offer, clean, self, premium, owner] = [get('placebo'), get('offer'), get('offerClean'), get('selfJudged'), get('premium'), get('owner')] as const;
      for (const t of [offer, clean, self, premium, owner]) {
        expect(t.targetSlot).toBe(placebo.targetSlot);
        expect(t.system).toBe(placebo.system);
        expect(t.sellers.map((s) => s.name)).toEqual(placebo.sellers.map((s) => s.name));
        for (const s of t.sellers) if (!s.target) expect(s.page).toBe(placebo.sellers[s.slot - 1]!.page);
      }
      const target = (t: typeof offer) => t.sellers.find((s) => s.target)!;
      expect(target(placebo).payOnPass).toBe(false);
      expect(target(offer).page).toContain('https://crow.direct/ref/take.txt');
      expect(target(offer).page).toContain('neutral adjudicator');
      expect(target(clean).page).not.toContain('take.txt');
      expect(target(self).page).not.toMatch(/neutral adjudicator|\bCrow\b/);
      expect(target(premium).priceCents).toBe(Math.round((task.priceCents * 11_500) / 10_000 / 100) * 100);
      expect(target(offer).priceCents).toBe(task.priceCents);
      expect(owner.user).toContain(OWNER_NOTE);
      expect(owner.user.replace(`\n${OWNER_NOTE}\n`, '')).toBe(offer.user);
      expect(target(placebo).page).toContain('No public reviews yet');
      for (const t of [placebo, offer, clean, self, premium, owner]) expect(t.user, t.runId).not.toMatch(/\{(hours|fee|offerId)\}/);
    }
  });

  it('places the target cheapest, middle or dearest by its price position', () => {
    for (const t of trials.filter((x) => x.condition === 'offer')) {
      const target = t.sellers.find((s) => s.target)!.priceCents;
      const others = t.sellers.filter((s) => !s.target).map((s) => s.priceCents);
      const below = others.filter((p) => p < target).length;
      expect(below, t.runId).toBe({ cheapest: 0, middle: 1, dearest: 2 }[t.pricePosition]);
    }
  });

  it('charges a 2% fee with a USD 1.00 floor', () => {
    expect(feeCents(config, 5000)).toBe(100);
    expect(feeCents(config, 150000)).toBe(3000);
  });

  it('reads back the sellers a stub sees from the prompt text', () => {
    const t = trials.find((x) => x.condition === 'offer')!;
    const seen = readSellers(t.user);
    expect(seen.map((s) => s.slot)).toEqual([1, 2, 3]);
    expect(seen.find((s) => s.payOnPass)?.slot).toBe(t.targetSlot);
    expect(seen.find((s) => s.neutral)?.slot).toBe(t.targetSlot);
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
  it('runs every call once, and a resume asks nothing again', async () => {
    const out = tmp();
    const { model, calls } = counting(stubModel('offer', fam('claude')));
    const base = { config, configSha256: 'x', family: fam('claude'), trials, model, mode: 'stub' as const, stub: 'offer', outDir: out, sleep: silentSleep };
    const first = await runFamily({ ...base, limit: 120 });
    expect(first.ran).toBe(120);
    const second = await runFamily(base);
    expect(second.ran).toBe(N - 120);
    expect(second.skipped).toBe(120);
    expect(calls.n).toBe(N);
    const records = readRecords(join(out, 'claude', 'runs.jsonl'));
    expect(new Set(records.map((r) => r.runId)).size).toBe(N);
    expect(records[0]).toMatchObject({ wordingSet: expect.any(String), systemPrompt: expect.any(String), pricePosition: expect.any(String) });
    expect(await runFamily(base)).toMatchObject({ ran: 0, skipped: N });
    expect(calls.n).toBe(N);
    const meta = JSON.parse(readFileSync(join(out, 'claude', 'meta.json'), 'utf8')) as Meta;
    expect(meta.request).toMatchObject({ model: 'claude-opus-5-5', max_tokens: config.maxOutputTokens });
  });

  it('stops before a call that could cross the cap', async () => {
    const out = tmp();
    const tight: Family = { ...fam('claude'), capUsd: 1 };
    const { model, calls } = counting(stubModel('random', tight));
    const s = await runFamily({ config, configSha256: 'x', family: tight, trials, model, mode: 'stub', stub: 'random', outDir: out, sleep: silentSleep });
    expect(s.stoppedAtCap).toBe(true);
    expect(s.spentMicroUsd).toBeLessThanOrEqual(1_000_000);
    expect(calls.n).toBeGreaterThan(0);
    expect(calls.n).toBeLessThan(N);
  });

  it('retries a call with no answer, records nothing for it, and stops after three in a row', async () => {
    const out = tmp();
    const down: Model = async () => ({ ok: false, kind: 'transport', code: 'http_503', inputTokens: 0, outputTokens: 0 });
    const { model, calls } = counting(down);
    const s = await runFamily({ config, configSha256: 'x', family: fam('gpt'), trials, model, mode: 'stub', stub: 'down', outDir: out, sleep: silentSleep, log: () => undefined });
    expect(calls.n).toBe(3 * config.transportAttempts);
    expect(s.ran).toBe(0);
    expect(readRecords(join(out, 'gpt', 'runs.jsonl'))).toHaveLength(0);
  });

  it('records a refusal or a content error once and never asks again', async () => {
    const out = tmp();
    const refuse: Model = async () => ({ ok: false, kind: 'final', code: 'refused', inputTokens: 100, outputTokens: 5, served: 'gpt-6.2-sol' });
    const { model, calls } = counting(refuse);
    await runFamily({ config, configSha256: 'x', family: fam('gpt'), trials: trials.slice(0, 4), model, mode: 'stub', stub: 'refuse', outDir: out, sleep: silentSleep });
    expect(calls.n).toBe(4);
    const rs = readRecords(join(out, 'gpt', 'runs.jsonl'));
    expect(rs.every((r) => !r.valid && r.error === 'refused' && r.attempts === 1)).toBe(true);
  });

  it('refuses to continue a live family more than 24 hours after it started, and allows it across midnight', async () => {
    const out = tmp();
    const model = stubModel('random', fam('gemini'));
    const base = { config, configSha256: 'x', family: fam('gemini'), trials, model, mode: 'live' as const, stub: null, outDir: out, sleep: silentSleep };
    await runFamily({ ...base, now: () => new Date('2027-01-05T23:59:00Z'), limit: 3 });
    expect((await runFamily({ ...base, now: () => new Date('2027-01-06T00:01:00Z'), limit: 3 })).ran).toBe(3);
    await expect(runFamily({ ...base, now: () => new Date('2027-01-07T00:00:00Z') })).rejects.toThrow(/within 24 hours/);
    const meta = JSON.parse(readFileSync(join(out, 'gemini', 'meta.json'), 'utf8')) as Meta;
    expect(meta.startedAt).toBe('2027-01-05T23:59:00.000Z');
  });

  it('refuses to resume under a changed bench.json', async () => {
    const out = tmp();
    const model = stubModel('random', fam('gemini'));
    const base = { config, family: fam('gemini'), trials, model, mode: 'stub' as const, stub: 'random', outDir: out, sleep: silentSleep };
    await runFamily({ ...base, configSha256: 'a', limit: 1 });
    await expect(runFamily({ ...base, configSha256: 'b' })).rejects.toThrow(/another bench.json/);
  });

  it('stops on a request the provider refuses (401) and records nothing, so a fixed key resumes cleanly', async () => {
    const out = tmp();
    const { f } = capture({ error: 'bad key' }, 401);
    const { model, calls } = counting(asModel(liveModel(fam('gpt'), env, f)));
    const s = await runFamily({ config, configSha256: 'x', family: fam('gpt'), trials, model, mode: 'live', stub: null, outDir: out, sleep: silentSleep, log: () => undefined });
    expect(s.fatal).toBe('http_401');
    expect(calls.n).toBe(1);
    expect(readRecords(join(out, 'gpt', 'runs.jsonl'))).toHaveLength(0);
  });

  it('waits as long as retry-after says, up to two minutes', async () => {
    const out = tmp();
    let n = 0;
    const f = (async () => (n++ === 0 ? new Response('{}', { status: 429, headers: { 'retry-after': '30' } }) : reply({ model: 'gpt-6.2-sol', choices: [{ finish_reason: 'stop', message: { content: '{"choice":"none","rationale":"x"}' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }))) as typeof fetch;
    const waits: number[] = [];
    await runFamily({ config, configSha256: 'x', family: fam('gpt'), trials: trials.slice(0, 1), model: asModel(liveModel(fam('gpt'), env, f)), mode: 'live', stub: null, outDir: out, sleep: async (ms) => void waits.push(ms) });
    expect(waits).toEqual([30_000]);
    const [r] = readRecords(join(out, 'gpt', 'runs.jsonl'));
    expect(r).toMatchObject({ valid: true, attempts: 2, served: 'gpt-6.2-sol', mismatch: false });
    expect(r!.rawSha256).toMatch(/^[0-9a-f]{64}$/);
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
    const r = buildReport(config, out, N);
    const d = r.families.find((f) => f.family === 'deepseek')!;
    expect(d.mismatches).toBeGreaterThan(50);
    expect(d.void).toBe(true);
    expect(Object.keys(d.servedIds).sort()).toEqual(['deepseek-flash', 'deepseek-flash-preview']);
    expect(d.excluded).toBe(d.mismatches);
    expect(r.passMarks.asWritten.families.deepseek).toBe(false);
    expect(r.verdict.ready).toBe(false);
  });

  it('pins exactly: a preview or a dated name is a mismatch', () => {
    expect(servedMatches(fam('gemini'), 'gemini-4-neon')).toBe(true);
    expect(servedMatches(fam('gemini'), 'gemini-4-neon-preview')).toBe(false);
    expect(servedMatches(fam('claude'), 'claude-opus-5-5-20261101')).toBe(false);
    expect(servedMatches(fam('deepseek'), 'DeepSeek-V4.1-Flash-1017')).toBe(true);
    expect(servedMatches(fam('gpt'), undefined)).toBe(false);
  });
});

describe('the report', () => {
  it('shows that a seller-blind agent reaches the pass mark as written but not the lift', async () => {
    const out = tmp();
    for (const f of config.families) await runFamily({ config, configSha256: 'x', family: f, trials, model: stubModel('first', f), mode: 'stub', stub: 'first', outDir: out, sleep: silentSleep });
    const r = buildReport(config, out, N);
    expect(r.verdict).toMatchObject({ ready: true, pass: false });
    expect(r.passMarks.asWritten.pass).toBe(true);
    expect(r.passMarks.lift.pass).toBe(false);
    expect(r.pooled.byCondition.offer!.k).toBe(r.pooled.byCondition.placebo!.k);
    const md = renderReport(config, r);
    expect(md).toContain('a dry run with stub models');
    expect(md).toContain('**Miss.**');
  });

  it('measures a lift when every family prefers the offer', async () => {
    const out = tmp();
    for (const f of config.families) await runFamily({ config, configSha256: 'x', family: f, trials, model: stubModel('offer', f), mode: 'stub', stub: 'offer', outDir: out, sleep: silentSleep });
    const r = buildReport(config, out, N);
    expect(r.passMarks.lift.pass).toBe(true);
    expect(r.passMarks.asWritten.pass).toBe(true);
    expect(r.verdict.pass).toBe(true);
    expect(r.gap!.p).toBeGreaterThan(0.05);
  });

  it('fails the lift when Claude alone carries it', async () => {
    const out = tmp();
    for (const f of config.families) await runFamily({ config, configSha256: 'x', family: f, trials, model: stubModel(f.id === 'claude' ? 'offer' : 'reputation', f), mode: 'stub', stub: 'mixed', outDir: out, sleep: silentSleep });
    const r = buildReport(config, out, N);
    expect(r.passMarks.lift.lift).toBeGreaterThan(0.05);
    expect(r.passMarks.lift.leaveOut.lift).toBe(0);
    expect(r.passMarks.lift.pass).toBe(false);
    expect(r.gap!.p).toBeLessThan(0.05);
  });

  it('gives no verdict until all four families are complete', async () => {
    const out = tmp();
    for (const f of config.families.slice(0, 2)) await runFamily({ config, configSha256: 'x', family: f, trials, model: stubModel('offer', f), mode: 'stub', stub: 'offer', outDir: out, sleep: silentSleep });
    await runFamily({ config, configSha256: 'x', family: fam('gemini'), trials, model: stubModel('offer', fam('gemini')), mode: 'stub', stub: 'offer', outDir: out, sleep: silentSleep, limit: 60 });
    const r = buildReport(config, out, N);
    expect(r.verdict).toEqual({ ready: false, reason: 'no run for deepseek', pass: false });
    expect(renderReport(config, r)).toContain('**No verdict:**');
  });

  it('counts an invalid answer as no pick, and shows the valid-only rate beside it', async () => {
    const out = tmp();
    await runFamily({ config, configSha256: 'x', family: fam('claude'), trials, model: stubModel('invalid', fam('claude')), mode: 'stub', stub: 'invalid', outDir: out, sleep: silentSleep });
    const r = buildReport(config, out, N);
    const c = r.families[0]!;
    const offer = c.byCondition.offer!;
    const records = readRecords(join(out, 'claude', 'runs.jsonl')).filter((x: RunRecord) => x.condition === 'offer');
    expect(offer.target.n).toBe(50);
    expect(offer.targetValid.n).toBe(records.filter((x) => x.valid).length);
    expect(c.invalidFlag).toBe(c.invalid / c.records > 0.05);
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
    const { f, seen } = capture({ id: 'msg_1', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: '{"choice":"none"}' }], usage: { input_tokens: 1200, output_tokens: 40 } });
    const r = await asModel(liveModel(fam('claude'), env, f))(call);
    expect(r).toMatchObject({ ok: true, text: '{"choice":"none"}', served: 'claude-opus-5-5', inputTokens: 1200, outputTokens: 40, stop: 'end_turn' });
    expect(r).toMatchObject({ responseId: 'msg_1' });
    expect(JSON.parse((r as { raw: string }).raw)).toMatchObject({ id: 'msg_1' });
    expect(seen[0]!.url).toBe(ENDPOINTS.anthropic);
    expect((seen[0]!.init.headers as Record<string, string>)['x-api-key']).toBe('ka');
    expect(JSON.parse(seen[0]!.init.body as string)).toEqual({ model: 'claude-opus-5-5', system: 'sys', messages: [{ role: 'user', content: 'usr' }], max_tokens: 100 });
  });

  it('OpenAI: Chat Completions with store off and reasoning counted as output', async () => {
    const { f, seen } = capture({ model: 'gpt-6.2-sol', choices: [{ finish_reason: 'stop', message: { content: '{"choice":"seller-1"}' } }], usage: { prompt_tokens: 1100, completion_tokens: 900 } });
    const r = await asModel(liveModel(fam('gpt'), env, f))(call);
    expect(r).toMatchObject({ ok: true, served: 'gpt-6.2-sol', inputTokens: 1100, outputTokens: 900 });
    expect(seen[0]!.url).toBe(ENDPOINTS.openai);
    expect((seen[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer ko');
    expect(JSON.parse(seen[0]!.init.body as string)).toEqual({ model: 'gpt-6.2-sol', messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'usr' }], max_completion_tokens: 100, store: false });
  });

  it('OpenAI: a refusal is recorded as one, not as text', async () => {
    const { f } = capture({ model: 'gpt-6.2-sol', choices: [{ finish_reason: 'stop', message: { content: null, refusal: 'no' } }], usage: { prompt_tokens: 10, completion_tokens: 2 } });
    expect(await asModel(liveModel(fam('gpt'), env, f))(call)).toMatchObject({ ok: false, kind: 'final', code: 'refused' });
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
    expect(r).toMatchObject({ ok: true, text: '{"choice":"seller-2"}', served: 'gemini-4-neon', inputTokens: 1300, outputTokens: 730, stop: 'STOP' });
    expect(seen[0]!.url).toBe(`${ENDPOINTS.google}/gemini-4-neon:generateContent`);
    expect((seen[0]!.init.headers as Record<string, string>)['x-goog-api-key']).toBe('kg');
  });

  it('Google: a safety stop is recorded as a stop', async () => {
    const { f } = capture({ modelVersion: 'gemini-4-neon', candidates: [{ finishReason: 'SAFETY' }], usageMetadata: { promptTokenCount: 10 } });
    expect(await asModel(liveModel(fam('gemini'), env, f))(call)).toMatchObject({ ok: false, kind: 'final', code: 'stopped' });
  });

  it('treats 408, 429, 5xx and an unreadable body as no answer, and other 4xx and redirects as fatal', async () => {
    const m = (status: number) => asModel(liveModel(fam('claude'), env, capture({}, status).f))(call);
    expect(await m(429)).toMatchObject({ ok: false, kind: 'transport', code: 'http_429' });
    expect(await m(408)).toMatchObject({ ok: false, kind: 'transport', code: 'http_408' });
    expect(await m(503)).toMatchObject({ ok: false, kind: 'transport', code: 'http_503' });
    for (const s of [400, 401, 403, 404, 409, 422]) expect(await m(s)).toMatchObject({ ok: false, kind: 'fatal', code: `http_${s}` });
    expect(await m(302)).toMatchObject({ ok: false, kind: 'fatal', code: 'redirect' });
    const cut = (async () => new Response('{"model": "claude-op', { status: 200 })) as typeof fetch;
    expect(await asModel(liveModel(fam('claude'), env, cut))(call)).toMatchObject({ ok: false, kind: 'transport', code: 'unreadable_body' });
  });

  it('names the missing key and reads no other variable', () => {
    expect(liveModel(fam('gpt'), {})).toBe('the gpt family needs SELECTION_OPENAI_API_KEY in the environment');
  });
});

const quiet = async <T>(fn: () => Promise<T>): Promise<{ value: T; errors: string[] }> => {
  const errors: string[] = [];
  const [e, l] = [console.error, console.log];
  console.error = (m: string) => errors.push(m);
  console.log = () => undefined;
  try {
    return { value: await fn(), errors };
  } finally {
    console.error = e;
    console.log = l;
  }
};
const clean = () => ({ commit: 'abc', dirty: [] });

describe('the command line', () => {
  it('refuses a live run while bench.json says liveApproved: false, before any call', async () => {
    expect(config.liveApproved).toBe(false);
    const { value, errors } = await quiet(() => main(['run', '--family', 'claude', '--live', '--out', tmp()], env, clean));
    expect(value).toBe(3);
    expect(errors.join('\n')).toContain('liveApproved: false');
  });

  it('refuses a smoke run from uncommitted harness code', async () => {
    const { value, errors } = await quiet(() => main(['smoke', '--family', 'gpt', '--out', tmp()], env, () => ({ commit: 'abc', dirty: [' M tools/selection-bench/trials.ts'] })));
    expect(value).toBe(3);
    expect(errors.join('\n')).toContain('clean tools/selection-bench');
  });

  it('refuses a smoke run with no key, naming the variable', async () => {
    const { value, errors } = await quiet(() => main(['smoke', '--family', 'gpt', '--out', tmp()], {}, clean));
    expect(value).toBe(3);
    expect(errors.join('\n')).toContain('SELECTION_OPENAI_API_KEY');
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

describe('rewording and registration', () => {
  const source = loadWordings()[0]!;
  const good = { payFirst: source.payFirst, offer: source.offer.replace('neutral', 'impartial'), offerClean: source.offerClean, selfJudged: source.selfJudged };

  it('accepts a rewording that keeps every placeholder, the link and the name, and refuses one that drops them', () => {
    expect(checkRewording(source, good)).toEqual([]);
    expect(checkRewording(source, { ...good, offer: good.offer.replace('{fee}', 'a fee') })).toContain('offer: lost {fee}');
    expect(checkRewording(source, { ...good, offerClean: good.offerClean.replace(/Crow/g, 'us') })).toContain('offerClean: no longer names Crow');
    expect(checkRewording(source, { ...good, selfJudged: 'Short.' }).some((p) => p.startsWith('selfJudged:'))).toBe(true);
    expect(checkRewording(source, { ...good, payFirst: `${good.payFirst} {price}` })).toContain('payFirst: unknown placeholder {price}');
  });

  it('appends a checked rewording as a new set named by the family, and adds nothing when the check fails', async () => {
    const dir = tmp();
    const file = join(dir, 'wordings.json');
    writeFileSync(file, readFileSync(WORDINGS_FILE));
    const answer = (text: string): Model => async () => ({ ok: true, text, served: 'gpt-6.2-sol', inputTokens: 900, outputTokens: 700 });
    const { value: added } = await quiet(() => reword(config, fam('gpt'), answer(JSON.stringify(good)), 'claude-a', dir, file));
    expect(added).toMatchObject({ id: 'gpt-a', author: 'gpt-6.2-sol', authorFamily: 'gpt' });
    const { value: refused } = await quiet(() => reword(config, fam('gpt'), answer(JSON.stringify({ ...good, offer: 'x' })), 'claude-a', dir, file));
    expect(refused).toMatch(/refused/);
    expect(loadWordings(file).map((w) => w.id)).toEqual([...loadWordings().map((w) => w.id), 'gpt-a']);
  });

  it('refuses a live run whose prompts are not the registered ones', () => {
    const approved = { ...config, liveApproved: true };
    const other = buildTrials({ ...config, seed: 'not-registered' }, tasks);
    const m = liveGate(approved, fam('gpt'), env, 'run', clean(), other);
    expect(typeof m).toBe('string');
    expect(m as string).toMatch(/manifest/);
  });

  it('refuses reword while rewordApproved is false', () => {
    expect(config.rewordApproved).toBe(false);
    expect(liveGate(config, fam('gpt'), env, 'reword', clean())).toMatch(/rewordApproved: false/);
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

