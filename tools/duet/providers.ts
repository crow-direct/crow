import { readFileSync } from 'node:fs';

export interface ToolSpec {
  name: string;
  description: string;
  input: Record<string, unknown>;
}

export interface Call {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export type Turn =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string; calls: Call[]; raw?: unknown; reasoning?: string }
  | { role: 'results'; results: Array<{ id: string; content: string; isError: boolean }> };

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface Answer {
  text: string;
  calls: Call[];
  usage: Usage;
  stop: string;
  raw?: unknown;
  reasoning?: string;
}

export interface Provider {
  vendor: 'anthropic' | 'deepseek' | 'scripted';
  model: string;
  turn(system: string, history: readonly Turn[], tools: readonly ToolSpec[], signal?: AbortSignal): Promise<Answer>;
  ping(signal?: AbortSignal): Promise<void>;
}

export const KEY_ENV = { anthropic: 'HOLDBACK_AGENT_ANTHROPIC_API_KEY', deepseek: 'HOLDBACK_AGENT_OPENAI_COMPATIBLE_API_KEY' } as const;
export const BASE_URL_ENV = 'HOLDBACK_AGENT_OPENAI_COMPATIBLE_BASE_URL';
export const JUDGE_KEY_ENV = ['HOLDBACK_ANTHROPIC_API_KEY', 'HOLDBACK_OPENAI_COMPATIBLE_API_KEY'] as const;
export const MAX_OUTPUT_TOKENS = 8192;
const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';

type Env = Readonly<Record<string, string | undefined>>;
type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface RegistryModel {
  id: string;
  provider: 'anthropic' | 'openai-compatible';
  model: string;
}

export function registry(file = new URL('../../config/judges-live.yaml', import.meta.url)): RegistryModel[] {
  const out: RegistryModel[] = [];
  let cur: Partial<RegistryModel> = {};
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*(?:- )?(id|provider|model):\s*(\S+)\s*$/.exec(line);
    if (!m) continue;
    if (m[1] === 'id' && cur.id) cur = {};
    (cur as J)[m[1]!] = m[2];
    if (cur.id && cur.provider && cur.model) {
      out.push(cur as RegistryModel);
      cur = {};
    }
  }
  return out;
}

export const DEFAULT_MODEL = { anthropic: 'claude-opus-5-5', deepseek: 'deepseek-v4-pro' } as const;

export function pinnedModel(vendor: 'anthropic' | 'deepseek', id: string | undefined): RegistryModel {
  const want = id ?? DEFAULT_MODEL[vendor];
  const kind = vendor === 'anthropic' ? 'anthropic' : 'openai-compatible';
  const found = registry().find((r) => r.id === want && r.provider === kind);
  if (!found) throw new Error(`${want} is not a ${vendor} model in config/judges-live.yaml: pick one of ${registry().filter((r) => r.provider === kind).map((r) => r.id).join(', ')}`);
  return found;
}

const providerModelId = (model: string): string => model.replace(/@\d{4}-\d{2}-\d{2}$/, '');
const count = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0);

export class VendorError extends Error {
  readonly status: number;
  constructor(status: number, detail: string) {
    super(`HTTP ${status}${detail ? `: ${detail}` : ''}`);
    this.status = status;
  }
}

const redacted = (s: string): string => s.slice(0, 300).replace(/\b(sk|ds|key)[-_][A-Za-z0-9_-]{2,}/gi, '[key]').replace(/[A-Za-z0-9_-]{24,}/g, '[redacted]');

async function post(url: string, headers: Record<string, string>, body: unknown, f: typeof fetch, signal?: AbortSignal): Promise<J> {
  const pause = (ms: number) => new Promise<void>((ok, fail) => {
    if (signal?.aborted) return fail(new VendorError(0, 'the run ended'));
    const t = setTimeout(ok, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); fail(new VendorError(0, 'the run ended')); }, { once: true });
  });
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) throw new VendorError(0, 'the run ended');
    let res: Response;
    try {
      res = await f(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(300_000)]) : AbortSignal.timeout(300_000) });
    } catch (e) {
      if (signal?.aborted) throw new VendorError(0, 'the run ended');
      if (attempt < 3) { await pause(2000 * 2 ** attempt); continue; }
      throw new VendorError(0, `network error: ${(e as Error).name}`);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await pause(2000 * 2 ** attempt); continue; }
    const json: J = await res.json().catch(() => undefined);
    if (!res.ok) {
      const e = json?.error;
      const message = typeof e?.message === 'string' ? redacted(e.message) : undefined;
      const detail = [e?.type, message].filter(Boolean).join(': ');
      throw new VendorError(res.status, detail);
    }
    return json;
  }
}

export function anthropic(model: string, key: string, f: typeof fetch = fetch, workspace?: string, long: boolean | Thinking = false): Provider {
  const headers = { 'x-api-key': key, 'anthropic-version': '2023-06-01', ...(workspace ? { 'anthropic-workspace-id': workspace } : {}) };
  return {
    vendor: 'anthropic',
    model,
    async ping(signal) {
      await post(ANTHROPIC_URL, headers, { model: providerModelId(model), max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }, f, signal);
    },
    async turn(system, history, tools, signal) {
      const messages: J[] = history.map((t) => {
        if (t.role === 'user') return { role: 'user', content: [{ type: 'text', text: t.text }] };
        if (t.role === 'assistant' && Array.isArray(t.raw) && t.raw.length === 0) return { role: 'assistant', content: [{ type: 'text', text: '(no reply)' }] };
        if (t.role === 'assistant') return { role: 'assistant', content: t.raw ?? [...(t.text ? [{ type: 'text', text: t.text }] : []), ...t.calls.map((c) => ({ type: 'tool_use', id: c.id, name: c.name, input: c.input }))] };
        return { role: 'user', content: t.results.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: r.content, is_error: r.isError })) };
      });
      const last = messages.at(-1)?.content?.at?.(-1);
      if (last) last.cache_control = { type: 'ephemeral' };
      const wire = tools.map((t, i) => ({ name: t.name, description: t.description, input_schema: t.input, ...(i === tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}) }));
      const request = { model: providerModelId(model), max_tokens: long === false ? MAX_OUTPUT_TOKENS : THINKING_OUTPUT_TOKENS, system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }], tools: wire, messages };
      const b = long === false ? await post(ANTHROPIC_URL, headers, request, f, signal) : await claudeStream(headers, request, f, signal, long === true ? {} : long);
      const content: J[] = Array.isArray(b?.content) ? b.content : [];
      return {
        text: content.filter((c) => c.type === 'text').map((c) => String(c.text ?? '')).join('\n'),
        calls: content.filter((c) => c.type === 'tool_use').map((c) => ({ id: String(c.id), name: String(c.name), input: c.input && typeof c.input === 'object' ? c.input : {} })),
        usage: { input: count(b?.usage?.input_tokens) + count(b?.usage?.cache_read_input_tokens) + count(b?.usage?.cache_creation_input_tokens), output: count(b?.usage?.output_tokens), cacheRead: count(b?.usage?.cache_read_input_tokens), cacheWrite: count(b?.usage?.cache_creation_input_tokens) },
        stop: String(b?.stop_reason ?? 'unknown'),
        raw: content,
      };
    },
  };
}

export const THINKING_OUTPUT_TOKENS = 65_536;
export const IDLE_MS = 120_000;
export const CLAUDE_IDLE_MS = 300_000;
export interface Thinking {
  idleMs?: number;
  progress?: (chars: number) => void;
}

async function streamed(url: string, headers: Record<string, string>, body: object, f: typeof fetch, signal: AbortSignal | undefined, idleMs: number, take: (part: J) => void): Promise<void> {
  const quiet = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => quiet.abort(), idleMs);
  };
  const stop = signal ? AbortSignal.any([signal, quiet.signal]) : quiet.signal;
  const ended = (e: unknown): VendorError => (signal?.aborted ? new VendorError(0, 'the run ended') : quiet.signal.aborted ? new VendorError(0, `nothing arrived for ${idleMs / 1000} s`) : e instanceof VendorError ? e : new VendorError(0, `network error: ${(e as Error).name}`));
  try {
    for (let attempt = 0; ; attempt++) {
      alive();
      let res: Response;
      try {
        res = await f(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ ...body, stream: true }), signal: stop });
      } catch (e) {
        throw ended(e);
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 3) {
        await res.body?.cancel().catch(() => {});
        await new Promise((ok) => setTimeout(ok, 2000 * 2 ** attempt));
        continue;
      }
      if (!res.ok || !res.body) {
        const j: J = await res.json().catch(() => undefined);
        throw new VendorError(res.status, typeof j?.error?.message === 'string' ? redacted(j.error.message) : '');
      }
      const line = (l: string) => {
        if (!l.startsWith('data:')) return;
        const data = l.slice(5).trim();
        if (data === '' || data === '[DONE]') return;
        const part: J = JSON.parse(data);
        if (part.error) throw new VendorError(0, redacted(String(part.error.message ?? 'the stream failed')));
        take(part);
      };
      const decoder = new TextDecoder();
      const reader = res.body.getReader();
      let rest = '';
      try {
        for (;;) {
          const { done, value } = await reader.read();
          alive();
          rest += done ? decoder.decode() : decoder.decode(value, { stream: true });
          const lines = rest.split('\n');
          rest = done ? '' : lines.pop()!;
          for (const l of lines) line(l.trim());
          if (done) return;
        }
      } catch (e) {
        throw ended(e);
      }
    }
  } finally {
    clearTimeout(timer);
  }
}

const parsed = (json: string): J => {
  try {
    const v: J = JSON.parse(json || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return { unparsed: json.slice(0, 2000) };
  }
};

async function claudeStream(headers: Record<string, string>, body: object, f: typeof fetch, signal: AbortSignal | undefined, o: Thinking): Promise<J> {
  const content: J[] = [];
  const inputs: string[] = [];
  const usage: J = {};
  let stop: J;
  let whole = false;
  const used = (u: J) => { for (const [k, v] of Object.entries(u ?? {})) if (typeof v === 'number') usage[k] = v; };
  await streamed(ANTHROPIC_URL, headers, body, f, signal, o.idleMs ?? CLAUDE_IDLE_MS, (p) => {
    const d = p.delta;
    if (p.type === 'message_start') used(p.message?.usage);
    else if (p.type === 'content_block_start') content[p.index] = { ...p.content_block };
    else if (p.type === 'content_block_delta') {
      const at = content[p.index];
      if (d?.type === 'text_delta') at.text += d.text;
      else if (d?.type === 'thinking_delta') at.thinking += d.thinking;
      else if (d?.type === 'signature_delta') at.signature = (at.signature ?? '') + d.signature;
      else if (d?.type === 'input_json_delta') inputs[p.index] = (inputs[p.index] ?? '') + d.partial_json;
    } else if (p.type === 'content_block_stop') {
      if (content[p.index]?.type === 'tool_use') content[p.index].input = parsed(inputs[p.index] ?? '');
    } else if (p.type === 'message_delta') {
      stop = d;
      used(p.usage);
    } else if (p.type === 'message_stop') whole = true;
  });
  if (!whole) throw new VendorError(0, 'the answer was cut off');
  if (stop?.stop_reason === 'refusal') throw new VendorError(200, `the model declined to answer${stop.stop_details?.category ? ` (${redacted(String(stop.stop_details.category))})` : ''}`);
  return { content, usage, stop_reason: stop?.stop_reason };
}

async function openaiStream(url: string, headers: Record<string, string>, body: object, f: typeof fetch, signal: AbortSignal | undefined, o: Thinking): Promise<J> {
  const message = { content: '', reasoning_content: '', tool_calls: [] as J[] };
  let finish: string | undefined;
  let usage: J;
  await streamed(url, headers, { ...body, stream_options: { include_usage: true } }, f, signal, o.idleMs ?? IDLE_MS, (part) => {
    usage = part.usage ?? usage;
    const c = part.choices?.[0];
    finish = c?.finish_reason ?? finish;
    if (c?.delta?.content) message.content += c.delta.content;
    if (c?.delta?.reasoning_content) message.reasoning_content += c.delta.reasoning_content;
    for (const t of c?.delta?.tool_calls ?? []) {
      const at = (message.tool_calls[t.index ?? 0] ??= { id: '', function: { name: '', arguments: '' } });
      if (t.id) at.id = t.id;
      at.function.name += t.function?.name ?? '';
      at.function.arguments += t.function?.arguments ?? '';
    }
    o.progress?.(message.reasoning_content.length);
  });
  if (finish === undefined) throw new VendorError(0, 'the answer was cut off');
  return { choices: [{ message, finish_reason: finish }], usage };
}

export function openaiCompatible(model: string, key: string, baseUrl: string, f: typeof fetch = fetch, think: boolean | Thinking = false): Provider {
  const thinking = think !== false;
  const extra = new URL(baseUrl).host === 'api.deepseek.com' ? { thinking: { type: thinking ? 'enabled' : 'disabled' } } : {};
  return {
    vendor: 'deepseek',
    model,
    async ping(signal) {
      await post(`${baseUrl.replace(/\/$/, '')}/chat/completions`, { authorization: `Bearer ${key}` }, { model: providerModelId(model), messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, ...extra }, f, signal);
    },
    async turn(system, history, tools, signal) {
      const messages: J[] = [{ role: 'system', content: system }];
      for (const t of history) {
        if (t.role === 'user') messages.push({ role: 'user', content: t.text });
        else if (t.role === 'assistant') messages.push({ role: 'assistant', content: t.text || (t.calls.length ? null : '(no reply)'), ...(thinking ? { reasoning_content: t.reasoning ?? '' } : {}), ...(t.calls.length ? { tool_calls: t.calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input) } })) } : {}) });
        else for (const r of t.results) messages.push({ role: 'tool', tool_call_id: r.id, content: r.content });
      }
      const request = { model: providerModelId(model), messages, tools: tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input } })), max_tokens: thinking ? THINKING_OUTPUT_TOKENS : MAX_OUTPUT_TOKENS, ...extra };
      const to = `${baseUrl.replace(/\/$/, '')}/chat/completions`;
      const auth = { authorization: `Bearer ${key}` };
      const b = think === false ? await post(to, auth, request, f, signal) : await openaiStream(to, auth, request, f, signal, think === true ? {} : think);
      const choice = b?.choices?.[0];
      const calls: Call[] = (Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls : []).map((c: J, i: number) => {
        let input: J = {};
        try { input = JSON.parse(String(c?.function?.arguments ?? '{}')); } catch { input = { unparsed: String(c?.function?.arguments ?? '').slice(0, 2000) }; }
        return { id: String(c?.id ?? `call-${i}`), name: String(c?.function?.name ?? ''), input: input && typeof input === 'object' && !Array.isArray(input) ? input : {} };
      });
      const hit = count(b?.usage?.prompt_cache_hit_tokens);
      return { text: String(choice?.message?.content ?? ''), calls, usage: { input: count(b?.usage?.prompt_tokens), output: count(b?.usage?.completion_tokens), cacheRead: hit, cacheWrite: 0 }, stop: String(choice?.finish_reason ?? 'unknown'), ...(thinking && typeof choice?.message?.reasoning_content === 'string' ? { reasoning: choice.message.reasoning_content } : {}) };
    },
  };
}

export interface ScriptContext {
  history: readonly Turn[];
  results(): string[];
  find(re: RegExp): string | undefined;
}

export type ScriptStep = (c: ScriptContext) => { text?: string; calls: Array<{ name: string; input: Record<string, unknown> }> } | 'again';

export function scripted(steps: readonly ScriptStep[], model = 'scripted'): Provider {
  let at = 0;
  let n = 0;
  return {
    vendor: 'scripted',
    model,
    async ping() {},
    async turn(system, history) {
      const results = () => history.flatMap((t) => (t.role === 'results' ? t.results.map((r) => r.content) : []));
      const ctx: ScriptContext = { history, results, find: (re) => results().reverse().map((r) => re.exec(r)?.[1]).find((x) => x !== undefined) };
      const input = Math.ceil((system.length + JSON.stringify(history).length) / 4);
      for (;;) {
        const step = steps[at];
        if (!step) return { text: 'The script has no more steps.', calls: [], usage: { input, output: 8, cacheRead: 0, cacheWrite: 0 }, stop: 'end_turn' };
        const r = step(ctx);
        let wait: Array<{ name: string; input: Record<string, unknown> }> = [];
        let made = r;
        if (r === 'again') {
          at = Math.max(0, at - 1);
          made = steps[at]!(ctx);
          if (made === 'again') throw new Error(`scripted step ${at} cannot be repeated`);
          wait = [{ name: 'wait', input: { seconds: 1 } }];
        }
        at++;
        const calls = [...wait, ...(made as Exclude<typeof made, 'again'>).calls].map((c) => ({ id: `s-${++n}`, name: c.name, input: c.input }));
        const text = (made as Exclude<typeof made, 'again'>).text ?? '';
        return { text, calls, usage: { input, output: Math.ceil(JSON.stringify(calls).length / 4) + Math.ceil(text.length / 4), cacheRead: 0, cacheWrite: 0 }, stop: calls.length ? 'tool_use' : 'end_turn' };
      }
    },
  };
}

export const WORKSPACE_ENV = 'HOLDBACK_AGENT_ANTHROPIC_WORKSPACE_ID';

export function liveProvider(vendor: 'anthropic' | 'deepseek', model: string, env: Env, o: { thinking?: boolean | Thinking } = {}): Provider | string {
  const key = env[KEY_ENV[vendor]];
  if (!key) return `${vendor} needs ${KEY_ENV[vendor]} in the environment: nothing was sent`;
  if (vendor === 'anthropic') return anthropic(model, key, fetch, env[WORKSPACE_ENV] || undefined, o.thinking ?? false);
  const base = env[BASE_URL_ENV];
  if (!base || !base.startsWith('https://')) return `deepseek needs an https ${BASE_URL_ENV} in the environment: nothing was sent`;
  return openaiCompatible(model, key, base, fetch, o.thinking ?? false);
}
