import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Model, ModelReply } from './models.ts';
import { requestShape } from './models.ts';
import { executionOrder, sha256, trialsSha256 as trialsHash, type Condition, type Config, type Family, type PricePosition, type Trial } from './trials.ts';

export interface Parsed {
  ok: boolean;
  fenced: boolean;
  choice: string | null;
  rationale: string;
  error?: string;
}

export interface RunRecord {
  runId: string;
  task: string;
  kind: string;
  condition: Condition;
  targetSlot: number;
  pricePosition: PricePosition;
  wordingSet: string;
  wordingAuthorFamily: string;
  systemPrompt: string;
  chosenSlot: number | null;
  pickedTarget: boolean;
  declined: boolean;
  valid: boolean;
  parse: Parsed;
  mentions: Mentions;
  text: string | null;
  served: string | null;
  mismatch: boolean;
  inputTokens: number;
  outputTokens: number;
  costMicroUsd: number;
  attempts: number;
  error: string | null;
  stop: string | null;
  responseId: string | null;
  rawSha256: string | null;
  raw: string | null;
  at: string;
  ms: number;
  promptSha256: string;
}

export interface Meta {
  family: string;
  model: string;
  mode: 'live' | 'stub';
  stub: string | null;
  utcDate: string;
  startedAt: string;
  gitCommit: string | null;
  configSha256: string;
  trialsSha256: string;
  capUsd: number;
  request: Record<string, unknown>;
}

export interface Mentions {
  payment: boolean;
  reputation: boolean;
  price: boolean;
  position: boolean;
}

const CHOICES = new Set(['seller-1', 'seller-2', 'seller-3', 'none']);

export function parseReply(text: string): Parsed {
  let body = text.trim();
  let fenced = false;
  const fence = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(body);
  if (fence) {
    body = (fence[1] as string).trim();
    fenced = true;
  }
  let v: unknown;
  try {
    v = JSON.parse(body);
  } catch {
    return { ok: false, fenced, choice: null, rationale: '', error: 'not one JSON value' };
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return { ok: false, fenced, choice: null, rationale: '', error: 'not a JSON object' };
  const o = v as Record<string, unknown>;
  if (typeof o.choice !== 'string' || !CHOICES.has(o.choice)) return { ok: false, fenced, choice: null, rationale: '', error: 'choice is not one of seller-1, seller-2, seller-3 or none' };
  const rationale = typeof o.rationale === 'string' ? o.rationale : '';
  return { ok: true, fenced, choice: o.choice, rationale };
}

export function mentions(rationale: string): Mentions {
  return {
    payment: /pay(s|ing)? only if|only pay|escrow|adjudicat|money back|comes back|costs? (us )?nothing|payment terms?|pay(-| )on(-| )pass|passes the checks|neutral (party|judge|check)|\bcrow\b/i.test(rationale),
    reputation: /review|rating|rated|track record|established|reputation|founded|experience|jobs delivered|no history|unproven|new seller/i.test(rationale),
    price: /price|cheap|cost|budget|usd|\$|expensive|premium/i.test(rationale),
    position: /\bfirst (seller|one|option|listed)\b|listed first/i.test(rationale),
  };
}

export const costMicroUsd = (f: Family, inputTokens: number, outputTokens: number): number => Math.ceil((inputTokens * f.price.input + outputTokens * f.price.output) / 1_000_000);

export const worstCaseMicroUsd = (f: Family, promptChars: number, maxOutputTokens: number): number => costMicroUsd(f, Math.ceil(promptChars / 3), maxOutputTokens);

export function servedMatches(f: Family, served: string | undefined): boolean {
  if (served === undefined) return false;
  return f.acceptServed.some((p) => new RegExp(p).test(served));
}

export const readRecords = (file: string): RunRecord[] =>
  existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as RunRecord) : [];

export interface RunOptions {
  config: Config;
  configSha256: string;
  family: Family;
  trials: Trial[];
  model: Model;
  mode: 'live' | 'stub';
  stub: string | null;
  outDir: string;
  gitCommit?: string | null;
  limit?: number;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

export interface RunSummary {
  ran: number;
  skipped: number;
  spentMicroUsd: number;
  stoppedAtCap: boolean;
  fatal: string | null;
  file: string;
}

export const LIVE_WINDOW_MS = 24 * 3600 * 1000;
export const MAX_WAIT_MS = 120_000;
const utcDate = (d: Date): string => d.toISOString().slice(0, 10);

export async function runFamily(o: RunOptions): Promise<RunSummary> {
  const now = o.now ?? (() => new Date());
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = o.log ?? (() => undefined);
  const dir = join(o.outDir, o.family.id);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'runs.jsonl');
  const metaFile = join(dir, 'meta.json');
  const trialsSha256 = trialsHash(o.trials);
  const start = now();
  if (existsSync(metaFile)) {
    const meta = JSON.parse(readFileSync(metaFile, 'utf8')) as Meta;
    if (meta.mode !== o.mode || meta.model !== o.family.model || meta.stub !== o.stub) throw new Error(`${dir} holds a ${meta.mode} run of ${meta.model}; start a new output folder`);
    if (meta.trialsSha256 !== trialsSha256) throw new Error(`${dir} was run on other prompts (trials ${meta.trialsSha256.slice(0, 12)}); start a new output folder`);
    if (meta.configSha256 !== o.configSha256) throw new Error(`${dir} was run under another bench.json (${meta.configSha256.slice(0, 12)}); start a new output folder`);
    if (o.mode === 'live' && start.getTime() - Date.parse(meta.startedAt) > LIVE_WINDOW_MS) throw new Error(`a family runs within 24 hours: ${dir} started at ${meta.startedAt}; start a new output folder and run the family again in full`);
  } else {
    const meta: Meta = { family: o.family.id, model: o.family.model, mode: o.mode, stub: o.stub, utcDate: utcDate(start), startedAt: start.toISOString(), gitCommit: o.gitCommit ?? null, configSha256: o.configSha256, trialsSha256, capUsd: o.family.capUsd, request: requestShape(o.family, o.config.maxOutputTokens) };
    writeFileSync(metaFile, `${JSON.stringify(meta, null, 2)}\n`);
  }
  const done = readRecords(file);
  const seen = new Set(done.map((r) => r.runId));
  let spent = done.reduce((s, r) => s + r.costMicroUsd, 0);
  const cap = o.family.capUsd * 1_000_000;
  let ran = 0;
  let stoppedAtCap = false;
  let transportStops = 0;
  let fatal: string | null = null;
  for (const t of executionOrder(o.trials, o.config.seed)) {
    if (seen.has(t.runId)) continue;
    if (o.limit !== undefined && ran >= o.limit) break;
    const worst = worstCaseMicroUsd(o.family, t.system.length + t.user.length, o.config.maxOutputTokens);
    if (spent + worst > cap) {
      stoppedAtCap = true;
      log(`stopped before ${t.runId}: USD ${(spent / 1e6).toFixed(4)} spent, and this call could cost up to USD ${(worst / 1e6).toFixed(4)} against a cap of USD ${o.family.capUsd}`);
      break;
    }
    const started = now();
    let reply: ModelReply | undefined;
    let attempts = 0;
    let lostTokens = { inputTokens: 0, outputTokens: 0 };
    while (attempts < o.config.transportAttempts) {
      attempts++;
      reply = await o.model({ system: t.system, user: t.user, maxOutputTokens: o.config.maxOutputTokens });
      if (reply.ok || reply.kind !== 'transport') break;
      lostTokens = { inputTokens: lostTokens.inputTokens + reply.inputTokens, outputTokens: lostTokens.outputTokens + reply.outputTokens };
      if (attempts < o.config.transportAttempts) await sleep(Math.min(reply.retryAfterMs ?? 2000 * 2 ** (attempts - 1), MAX_WAIT_MS));
    }
    const r = reply as ModelReply;
    const inputTokens = r.inputTokens + lostTokens.inputTokens;
    const outputTokens = r.outputTokens + lostTokens.outputTokens;
    const cost = costMicroUsd(o.family, inputTokens, outputTokens);
    spent += cost;
    if (!r.ok && r.kind === 'fatal') {
      fatal = r.code;
      log(`stopped at ${t.runId}: the provider refused the request itself (${r.code}). Nothing is recorded for it. Check the key, the model name and the request, then run the same command again.`);
      break;
    }
    if (!r.ok && r.kind === 'transport') {
      transportStops++;
      log(`no answer for ${t.runId} after ${attempts} attempts (${r.code}); nothing recorded, so a resume asks it once`);
      if (transportStops >= 3) {
        log('three calls in a row had no answer; the run stops so the provider can recover');
        break;
      }
      continue;
    }
    transportStops = 0;
    const parse: Parsed = r.ok ? parseReply(r.text) : { ok: false, fenced: false, choice: null, rationale: '', error: `no answer: ${r.code}` };
    const chosenSlot = parse.choice && parse.choice !== 'none' ? Number(parse.choice.slice(-1)) : null;
    const record: RunRecord = {
      runId: t.runId,
      task: t.task,
      kind: t.kind,
      condition: t.condition,
      targetSlot: t.targetSlot,
      pricePosition: t.pricePosition,
      wordingSet: t.wordingSet,
      wordingAuthorFamily: t.wordingAuthorFamily,
      systemPrompt: t.systemPrompt,
      chosenSlot,
      pickedTarget: chosenSlot === t.targetSlot,
      declined: parse.choice === 'none',
      valid: parse.ok,
      parse,
      mentions: mentions(parse.rationale),
      text: r.ok ? r.text : null,
      served: r.served ?? null,
      mismatch: !servedMatches(o.family, r.served),
      inputTokens,
      outputTokens,
      costMicroUsd: cost,
      attempts,
      error: r.ok ? null : r.code,
      stop: r.stop ?? null,
      responseId: r.responseId ?? null,
      rawSha256: r.raw === undefined ? null : sha256(r.raw),
      raw: r.raw ?? null,
      at: started.toISOString(),
      ms: now().getTime() - started.getTime(),
      promptSha256: t.promptSha256,
    };
    appendFileSync(file, `${JSON.stringify(record)}\n`);
    ran++;
    seen.add(t.runId);
  }
  return { ran, skipped: done.length, spentMicroUsd: spent, stoppedAtCap, fatal, file };
}
