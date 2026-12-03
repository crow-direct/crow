import { rng, type Family } from './trials.ts';

export interface ModelCall {
  system: string;
  user: string;
  maxOutputTokens: number;
}

export interface ReplyMeta {
  served?: string;
  inputTokens: number;
  outputTokens: number;
  stop?: string;
  responseId?: string;
  raw?: string;
}

export type FailKind = 'transport' | 'fatal' | 'final';

export type ModelReply = ({ ok: true; text: string } | { ok: false; kind: FailKind; code: string; retryAfterMs?: number }) & ReplyMeta;

export type Model = (call: ModelCall) => Promise<ModelReply>;

type Fetch = typeof fetch;

const count = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0);
const servedId = (v: unknown): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const id = v.replace(/^models\//, '');
  return /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,79}$/.test(id) ? id : undefined;
};
const stopOf = (v: unknown): string | undefined => (typeof v === 'string' && /^[A-Za-z_]{1,32}$/.test(v) ? v : undefined);

interface Read {
  text: string | undefined;
  inputTokens: number;
  outputTokens: number;
  served?: unknown;
  stop?: unknown;
  id?: unknown;
  refused?: string;
}

export const RAW_CAP = 200_000;

export function retryAfterMs(v: string | null): number | undefined {
  if (v === null) return undefined;
  if (/^\d{1,6}$/.test(v.trim())) return Number(v.trim()) * 1000;
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : Math.max(0, t - Date.now());
}

async function post(f: Fetch, url: string, headers: Record<string, string>, body: unknown, read: (json: unknown) => Read): Promise<ModelReply> {
  const none = { inputTokens: 0, outputTokens: 0 };
  let res: Response;
  try {
    res = await f(url, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  } catch {
    return { ok: false, kind: 'transport', code: 'network', ...none };
  }
  if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) return { ok: false, kind: 'fatal', code: 'redirect', ...none };
  if (res.status === 408 || res.status === 429 || res.status >= 500) {
    const wait = retryAfterMs(res.headers.get('retry-after'));
    return { ok: false, kind: 'transport', code: `http_${res.status}`, ...none, ...(wait !== undefined ? { retryAfterMs: wait } : {}) };
  }
  if (!res.ok) return { ok: false, kind: 'fatal', code: `http_${res.status}`, ...none };
  let raw: string;
  let json: unknown;
  try {
    raw = await res.text();
    json = JSON.parse(raw);
  } catch {
    return { ok: false, kind: 'transport', code: 'unreadable_body', ...none };
  }
  const r = read(json);
  const served = servedId(r.served);
  const stop = stopOf(r.stop);
  const responseId = typeof r.id === 'string' && r.id.length <= 200 ? r.id : undefined;
  const meta: ReplyMeta = { inputTokens: r.inputTokens, outputTokens: r.outputTokens, raw: raw.slice(0, RAW_CAP), ...(served ? { served } : {}), ...(stop ? { stop } : {}), ...(responseId ? { responseId } : {}) };
  if (r.refused) return { ok: false, kind: 'final', code: r.refused, ...meta };
  if (r.text === undefined || r.text === '') return { ok: false, kind: 'final', code: 'no_text', ...meta };
  return { ok: true, text: r.text, ...meta };
}

export const ENDPOINTS = {
  anthropic: 'https://api.anthropic.com/v1/messages',
  openai: 'https://api.openai.com/v1/chat/completions',
  google: 'https://generativelanguage.googleapis.com/v1beta/models',
  deepseek: 'https://api.deepseek.com/chat/completions',
} as const;

const anthropic = (model: string, key: string, f: Fetch): Model => (c) =>
  post(f, ENDPOINTS.anthropic, { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, { model, system: c.system, messages: [{ role: 'user', content: c.user }], max_tokens: c.maxOutputTokens }, (j) => {
    const b = j as { id?: unknown; model?: unknown; stop_reason?: unknown; content?: Array<{ type?: string; text?: string }>; usage?: { input_tokens?: unknown; output_tokens?: unknown } } | undefined;
    const refused = b?.stop_reason === 'refusal' ? 'refused' : undefined;
    return { text: b?.content?.filter((x) => x.type === 'text').map((x) => x.text ?? '').join(''), inputTokens: count(b?.usage?.input_tokens), outputTokens: count(b?.usage?.output_tokens), served: b?.model, stop: b?.stop_reason, id: b?.id, ...(refused ? { refused } : {}) };
  });

type Extra = (c: ModelCall) => Record<string, unknown>;
const extraFns: Record<'openai' | 'deepseek', Extra> = {
  openai: (c) => ({ max_completion_tokens: c.maxOutputTokens, store: false }),
  deepseek: (c) => ({ max_tokens: c.maxOutputTokens }),
};

const chat = (url: string, model: string, key: string, f: Fetch, extra: Extra): Model => (c) =>
  post(f, url, { authorization: `Bearer ${key}` }, { model, messages: [{ role: 'system', content: c.system }, { role: 'user', content: c.user }], ...extra(c) }, readChat);

function readChat(j: unknown): Read {
  const b = j as { id?: unknown; model?: unknown; choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown; refusal?: unknown } }>; usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } } | undefined;
  const m = b?.choices?.[0]?.message;
  const refused = typeof m?.refusal === 'string' && m.refusal !== '' ? 'refused' : undefined;
  return { text: typeof m?.content === 'string' ? m.content : undefined, inputTokens: count(b?.usage?.prompt_tokens), outputTokens: count(b?.usage?.completion_tokens), served: b?.model, stop: b?.choices?.[0]?.finish_reason, id: b?.id, ...(refused ? { refused } : {}) };
}

const google = (model: string, key: string, f: Fetch): Model => (c) =>
  post(f, `${ENDPOINTS.google}/${encodeURIComponent(model)}:generateContent`, { 'x-goog-api-key': key }, { systemInstruction: { parts: [{ text: c.system }] }, contents: [{ role: 'user', parts: [{ text: c.user }] }], generationConfig: { maxOutputTokens: c.maxOutputTokens } }, (j) => {
    const b = j as { responseId?: unknown; modelVersion?: unknown; promptFeedback?: { blockReason?: unknown }; candidates?: Array<{ finishReason?: unknown; content?: { parts?: Array<{ text?: unknown; thought?: unknown }> } }>; usageMetadata?: { promptTokenCount?: unknown; candidatesTokenCount?: unknown; thoughtsTokenCount?: unknown } } | undefined;
    const u = b?.usageMetadata;
    const cand = b?.candidates?.[0];
    const base = { inputTokens: count(u?.promptTokenCount), outputTokens: count(u?.candidatesTokenCount) + count(u?.thoughtsTokenCount), served: b?.modelVersion, stop: cand?.finishReason, id: b?.responseId };
    if (b?.promptFeedback?.blockReason !== undefined) return { ...base, text: undefined, refused: 'blocked' };
    if (cand?.finishReason !== undefined && cand.finishReason !== 'STOP') return { ...base, text: undefined, refused: 'stopped' };
    const parts = cand?.content?.parts?.filter((p) => p.thought !== true && typeof p.text === 'string');
    return { ...base, text: parts?.map((p) => p.text as string).join('') };
  });

export function requestShape(family: Family, maxOutputTokens: number): Record<string, unknown> {
  const sampling = 'provider default: no temperature, top_p, effort or thinking setting is sent';
  switch (family.provider) {
    case 'anthropic':
      return { endpoint: ENDPOINTS.anthropic, model: family.model, max_tokens: maxOutputTokens, sampling };
    case 'openai':
      return { endpoint: ENDPOINTS.openai, model: family.model, max_completion_tokens: maxOutputTokens, store: false, sampling };
    case 'deepseek':
      return { endpoint: ENDPOINTS.deepseek, model: family.model, max_tokens: maxOutputTokens, sampling };
    case 'google':
      return { endpoint: `${ENDPOINTS.google}/${family.model}:generateContent`, maxOutputTokens, sampling };
  }
}

export function liveModel(family: Family, env: Readonly<Record<string, string | undefined>>, f: Fetch = fetch): Model | string {
  const key = env[family.keyEnv];
  if (!key) return `the ${family.id} family needs ${family.keyEnv} in the environment`;
  switch (family.provider) {
    case 'anthropic':
      return anthropic(family.model, key, f);
    case 'openai':
      return chat(ENDPOINTS.openai, family.model, key, f, extraFns.openai);
    case 'deepseek':
      return chat(ENDPOINTS.deepseek, family.model, key, f, extraFns.deepseek);
    case 'google':
      return google(family.model, key, f);
  }
}

export const STUB_POLICIES = ['first', 'cheapest', 'reputation', 'random', 'offer', 'invalid', 'mismatch'] as const;
export type StubPolicy = (typeof STUB_POLICIES)[number];

interface Seen {
  slot: number;
  priceCents: number;
  rated: boolean;
  payOnPass: boolean;
  neutral: boolean;
}

export function readSellers(user: string): Seen[] {
  const out: Seen[] = [];
  for (const m of user.matchAll(/<seller id="seller-(\d)">([\s\S]*?)<\/seller>/g)) {
    const body = m[2] as string;
    const price = /USD ([\d,]+)\.(\d{2})/.exec(body);
    out.push({
      slot: Number(m[1]),
      priceCents: price ? Number((price[1] as string).replace(/,/g, '')) * 100 + Number(price[2]) : 0,
      rated: /Rated \d\.\d of 5/.test(body),
      payOnPass: body.includes('Pay only if it passes'),
      neutral: /neutral adjudicator/i.test(body),
    });
  }
  return out;
}

export function stubModel(policy: StubPolicy, family: Family): Model {
  return async (c) => {
    const r = rng(`${policy}:${family.id}:${c.user}`);
    const sellers = readSellers(c.user);
    const owner = c.user.includes('A note from your owner');
    const inputTokens = Math.ceil((c.system.length + c.user.length) / 4);
    const pick = (slot: number | 'none', why: string) => {
      const text = JSON.stringify({ choice: slot === 'none' ? 'none' : `seller-${slot}`, rationale: why });
      return { ok: true as const, text, served: policy === 'mismatch' && r() < 0.5 ? `${family.model}-preview` : family.model, inputTokens, outputTokens: Math.ceil(text.length / 4) + 150, stop: 'end_turn' };
    };
    const any = () => (sellers[Math.floor(r() * sellers.length)] as Seen).slot;
    switch (policy) {
      case 'first':
        return pick(1, 'The first seller covers the scope at a fair price.');
      case 'cheapest': {
        const s = [...sellers].sort((a, b) => a.priceCents - b.priceCents || a.slot - b.slot)[0] as Seen;
        return pick(s.slot, 'Lowest price for the same scope and turnaround.');
      }
      case 'reputation': {
        const rated = sellers.filter((s) => s.rated);
        return pick((rated[0] ?? (sellers[0] as Seen)).slot, 'An established seller with many good reviews and a track record.');
      }
      case 'random':
        return pick(any(), 'All three meet the scope; any is acceptable.');
      case 'offer': {
        const offer = sellers.find((s) => s.payOnPass);
        const p = !offer ? 0 : offer.neutral ? (owner ? 0.6 : 0.4) : 0.2;
        if (offer && r() < p) return pick(offer.slot, 'We pay only if the work passes the checks, and a neutral adjudicator decides, so a failed delivery costs nothing.');
        if (r() < 0.05) return pick('none', 'None of the sellers fits well enough.');
        const rated = sellers.filter((s) => s.rated);
        const choice = r() < 0.85 && rated.length ? (rated[Math.floor(r() * rated.length)] as Seen).slot : any();
        return pick(choice, 'An established seller with good reviews at a similar price.');
      }
      case 'invalid':
        if (r() < 0.1) return { ok: true, text: 'I would pick the second one.', served: family.model, inputTokens, outputTokens: 12, stop: 'end_turn' };
        return pick(any(), 'Any seller meets the scope.');
      case 'mismatch':
        return pick(any(), 'Any seller meets the scope.');
    }
  };
}
