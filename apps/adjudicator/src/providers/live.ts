import { err, ok, type Result } from '@holdback/core';
import { callableModelId, type JudgeProvider, type JudgeRequest, type JudgeResponse } from '@holdback/judgment';
import type { RegistryProvider } from '@holdback/judgment';
import { routeByProvider, withTimeout } from './timeout.js';

export type LiveProviderName = RegistryProvider;

export const LIVE_KEY_ENV: Readonly<Record<LiveProviderName, string>> = {
  anthropic: 'HOLDBACK_ANTHROPIC_API_KEY',
  'openai-compatible': 'HOLDBACK_OPENAI_COMPATIBLE_API_KEY',
  google: 'HOLDBACK_GOOGLE_API_KEY',
};
export const OPENAI_COMPATIBLE_BASE_URL_ENV = 'HOLDBACK_OPENAI_COMPATIBLE_BASE_URL';
export const LIVE_ENV: readonly string[] = [LIVE_KEY_ENV.anthropic, LIVE_KEY_ENV['openai-compatible'], OPENAI_COMPATIBLE_BASE_URL_ENV];
export const LIVE_MAX_OUTPUT_TOKENS = 8192;
const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';

type Env = Readonly<Record<string, string | undefined>>;

export interface JudgeUsage {
  provider: LiveProviderName;
  model: string;
  inputTokens: number;
  outputTokens: number;
  served?: string;
  mismatch?: true;
  stop?: string;
}

export interface LiveOptions {
  maxOutputTokens?: number;
  onUsage?: (usage: JudgeUsage) => void;
  onError?: (error: JudgeCallError) => void;
  fetch?: typeof fetch;
}

export const providerModelId = callableModelId;

export const stopReason = (v: unknown): string | undefined => (typeof v === 'string' && /^[A-Za-z_]{1,32}$/.test(v) ? v : undefined);

export const servedModelId = (v: unknown): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const id = v.replace(/^models\//, '');
  return /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,63}$/.test(id) ? id : undefined;
};

const count = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0);

export type JudgeCallErrorCode = 'network' | 'redirect' | `http_${number}` | 'blocked' | 'stopped' | 'no_text';
export interface JudgeCallError {
  provider: LiveProviderName;
  model: string;
  code: JudgeCallErrorCode;
}

type Who = { provider: LiveProviderName; model: string };

async function post(
  o: LiveOptions,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  read: (json: unknown) => { text: string | undefined; usage: [number, number]; served?: unknown; stop?: unknown; refused?: 'blocked' | 'stopped'; detail?: string },
  who: Who,
): Promise<JudgeResponse> {
  const fail = (code: JudgeCallErrorCode, transport: boolean, detail: string): JudgeResponse => {
    o.onError?.({ ...who, code });
    return { kind: 'error', transport, detail };
  };
  let res: Response;
  try {
    res = await (o.fetch ?? fetch)(url, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  } catch {
    return fail('network', true, 'network error');
  }
  if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) return fail('redirect', false, `HTTP ${res.status}: redirect refused`);
  if (res.status === 429 || res.status >= 500) return fail(`http_${res.status}`, true, `HTTP ${res.status}`);
  if (!res.ok) return fail(`http_${res.status}`, false, `HTTP ${res.status}`);
  const r = read(await res.json().catch(() => undefined));
  const served = servedModelId(r.served);
  const named = served === undefined ? {} : { served, ...(served !== providerModelId(who.model) ? { mismatch: true as const } : {}) };
  const stop = stopReason(r.stop);
  o.onUsage?.({ ...who, inputTokens: r.usage[0], outputTokens: r.usage[1], ...named, ...(stop ? { stop } : {}) });
  if (r.refused) return fail(r.refused, false, r.detail ?? r.refused);
  return r.text === undefined || r.text === '' ? fail('no_text', false, 'no text in the response') : { kind: 'ok', text: r.text, ...(served === undefined ? {} : { served }) };
}

const cap = (o: LiveOptions) => o.maxOutputTokens ?? LIVE_MAX_OUTPUT_TOKENS;

const anthropic = (key: string, o: LiveOptions): JudgeProvider => ({
  complete: (r: JudgeRequest) =>
    post(
      o,
      ANTHROPIC_URL,
      { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      { model: providerModelId(r.model), system: r.system, messages: [{ role: 'user', content: r.user }], max_tokens: cap(o), output_config: { effort: 'low' } },
      (j) => {
        const b = j as { model?: unknown; stop_reason?: unknown; content?: Array<{ type?: string; text?: string }>; usage?: { input_tokens?: unknown; output_tokens?: unknown } } | undefined;
        return { text: b?.content?.filter((c) => c.type === 'text').map((c) => c.text ?? '').join(''), usage: [count(b?.usage?.input_tokens), count(b?.usage?.output_tokens)], served: b?.model, stop: b?.stop_reason };
      },
      { provider: 'anthropic', model: r.model },
    ),
});

const extraFor = (baseUrl: string): Record<string, unknown> => (new URL(baseUrl).host === 'api.deepseek.com' ? { thinking: { type: 'disabled' } } : {});

const openaiCompatible = (key: string, baseUrl: string, o: LiveOptions): JudgeProvider => ({
  complete: (r: JudgeRequest) =>
    post(
      o,
      `${baseUrl.replace(/\/$/, '')}/chat/completions`,
      { authorization: `Bearer ${key}` },
      { model: providerModelId(r.model), messages: [{ role: 'system', content: r.system }, { role: 'user', content: r.user }], temperature: r.temperature, max_tokens: cap(o), ...extraFor(baseUrl) },
      (j) => {
        const b = j as { model?: unknown; choices?: Array<{ finish_reason?: unknown; message?: { content?: string } }>; usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } } | undefined;
        return { text: b?.choices?.[0]?.message?.content, usage: [count(b?.usage?.prompt_tokens), count(b?.usage?.completion_tokens)], served: b?.model, stop: b?.choices?.[0]?.finish_reason };
      },
      { provider: 'openai-compatible', model: r.model },
    ),
});

const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/models';

const google = (key: string, o: LiveOptions): JudgeProvider => ({
  complete: (r: JudgeRequest) =>
    post(
      o,
      `${GEMINI_URL}/${encodeURIComponent(providerModelId(r.model))}:generateContent`,
      { 'x-goog-api-key': key },
      {
        systemInstruction: { parts: [{ text: r.system }] },
        contents: [{ role: 'user', parts: [{ text: r.user }] }],
        generationConfig: { maxOutputTokens: cap(o), responseMimeType: 'application/json', thinkingConfig: { thinkingLevel: 'low' } },
      },
      (j) => {
        const b = j as { modelVersion?: unknown; promptFeedback?: { blockReason?: unknown }; candidates?: Array<{ finishReason?: unknown; content?: { parts?: Array<{ text?: unknown; thought?: unknown }> } }>; usageMetadata?: { promptTokenCount?: unknown; candidatesTokenCount?: unknown; thoughtsTokenCount?: unknown } } | undefined;
        const u = b?.usageMetadata;
        const usage: [number, number] = [count(u?.promptTokenCount), count(u?.candidatesTokenCount) + count(u?.thoughtsTokenCount)];
        const served = b?.modelVersion;
        const c = b?.candidates?.[0];
        const stop = c?.finishReason;
        if (b?.promptFeedback?.blockReason !== undefined) return { text: undefined, usage, served, stop, refused: 'blocked', detail: 'the provider blocked the prompt' };
        if (c?.finishReason !== undefined && c.finishReason !== 'STOP') return { text: undefined, usage, served, stop, refused: 'stopped', detail: `the provider stopped the answer (${String(c.finishReason).replace(/[^A-Z_]/g, '').slice(0, 32)})` };
        const parts = c?.content?.parts?.filter((p) => p.thought !== true && typeof p.text === 'string');
        return { text: parts?.map((p) => p.text as string).join(''), usage, served, stop };
      },
      { provider: 'google', model: r.model },
    ),
});

export function liveProvider(kind: LiveProviderName, env: Env, o: LiveOptions = {}): Result<JudgeProvider, string> {
  const key = env[LIVE_KEY_ENV[kind]];
  if (!key) return err(`live ${kind} judges need ${LIVE_KEY_ENV[kind]} in the environment; use recorded or fake judges instead`);
  if (kind === 'anthropic') return ok(anthropic(key, o));
  if (kind === 'google') return ok(google(key, o));
  const base = env[OPENAI_COMPATIBLE_BASE_URL_ENV];
  if (!base || !base.startsWith('https://')) return err(`live openai-compatible judges need an https ${OPENAI_COMPATIBLE_BASE_URL_ENV}`);
  return ok(openaiCompatible(key, base, o));
}

export const DEFAULT_LIVE_PROVIDERS: readonly LiveProviderName[] = ['anthropic', 'openai-compatible'];

export const liveEnvFor = (need: readonly LiveProviderName[] = DEFAULT_LIVE_PROVIDERS): string[] => [
  ...(need.includes('anthropic') ? [LIVE_KEY_ENV.anthropic] : []),
  ...(need.includes('openai-compatible') ? [LIVE_KEY_ENV['openai-compatible'], OPENAI_COMPATIBLE_BASE_URL_ENV] : []),
  ...(need.includes('google') ? [LIVE_KEY_ENV.google] : []),
];

export const missingLiveEnv = (env: Env, need: readonly LiveProviderName[] = DEFAULT_LIVE_PROVIDERS): string[] => liveEnvFor(need).filter((name) => !env[name]);

export function liveJudges(env: Env, o: LiveOptions & { timeoutMs?: number; need?: readonly LiveProviderName[] } = {}): Result<JudgeProvider, string> {
  const missing = missingLiveEnv(env, o.need);
  if (missing.length) return err(`live judges need ${missing.join(', ')} in the environment`);
  const a = liveProvider('anthropic', env, o);
  if (!a.ok) return a;
  const c = liveProvider('openai-compatible', env, o);
  if (!c.ok) return c;
  const g = liveProvider('google', env, o);
  const unset: JudgeProvider = { complete: async () => ({ kind: 'error', transport: false, detail: `no ${LIVE_KEY_ENV.google} in the environment, so no Gemini judge can run` }) };
  return ok(withTimeout(routeByProvider({ anthropic: a.value, 'openai-compatible': c.value, google: g.ok ? g.value : unset }), o.timeoutMs ?? 60_000));
}
