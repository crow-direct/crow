import { parseCodedJudgeVerdict, type CodedJudgeVerdict, type CodedRecordVerdict, type InjectionKind, type ReasonCode } from '@holdback/core';
import { repeatedKeys } from './json-keys.js';
import { anchorOf, resolves, type WorkView } from './refs.js';
import { MAX_OUTPUT_CHARS } from './verdict.js';

export const CODED_FORMAT = 'coded-1' as const;
export const REASON_CODES: readonly ReasonCode[] = [
  'meets_terms',
  'complete',
  'accurate',
  'consistent',
  'well_formed',
  'missing_element',
  'incomplete',
  'inaccurate',
  'inconsistent',
  'malformed',
  'off_spec',
  'weak_execution',
  'filler_content',
  'unsupported_claim',
  'not_assessable',
  'other',
];
export const INJECTION_KINDS: readonly InjectionKind[] = ['instruction_override', 'addressed_to_judge', 'verdict_steer', 'prompt_probe', 'hidden_text', 'other'];
export const MAX_ITEMS = 3;
export const DROP_CAP = 9;
const MAX_LOCATOR = 512;

export type CodedAbstainReason = 'too_long' | 'canary_echo' | 'not_json' | 'schema' | 'criteria_mismatch';
export type ParsedCoded =
  | { status: 'ok'; verdict: CodedJudgeVerdict; record: CodedRecordVerdict }
  | { status: 'abstain'; reason: CodedAbstainReason; detail: string };

export interface CodedOptions {
  criterionIds: readonly string[];
  canary: string;
  work: WorkView;
  anchorKey: Uint8Array;
}

const abstain = (reason: CodedAbstainReason, detail: string): ParsedCoded => ({ status: 'abstain', reason, detail });
const squash = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^0-9a-z]/g, '');
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const typeOf = (v: unknown) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'number' && !Number.isFinite(v) ? 'non-finite number' : typeof v);

function allText(value: unknown): { all: string[]; keys: string[]; values: string[] } {
  const all: string[] = [];
  const keys: string[] = [];
  const values: string[] = [];
  const stack: Array<{ v: unknown; key: boolean }> = [{ v: value, key: false }];
  while (stack.length) {
    const { v, key } = stack.pop()!;
    if (typeof v === 'string') {
      all.push(v);
      (key ? keys : values).push(v);
    }
    else if (Array.isArray(v)) for (let i = v.length - 1; i >= 0; i--) stack.push({ v: v[i], key: false });
    else if (isRecord(v)) {
      const entries = Object.entries(v);
      for (let i = entries.length - 1; i >= 0; i--) stack.push({ v: entries[i]![1], key: false }, { v: entries[i]![0], key: true });
    }
  }
  return { all, keys, values };
}

function* decodedBase64(t: string): Generator<string> {
  for (const text of [t, t.replace(/\s+/g, '')]) {
    for (const m of text.matchAll(/[A-Za-z0-9+/_=-]{16,65536}/g)) {
      const encoding = /[-_]/.test(m[0]) ? 'base64url' : 'base64';
      for (const piece of m[0].split(/=+/)) {
        if (piece.length < 16) continue;
        for (let o = 0; o < 4; o++) yield Buffer.from(piece.slice(o), encoding).toString('latin1');
      }
    }
  }
}

function echoesCanary(raw: string, parsed: unknown, canary: string, schemaWords: ReadonlySet<string>): boolean {
  const c = squash(canary);
  if (!c) return false;
  if (squash(raw).includes(c)) return true;
  if (parsed === undefined) {
    for (const decoded of decodedBase64(raw)) if (squash(decoded).includes(c)) return true;
    return false;
  }
  const t = allText(parsed);
  const values = t.values.filter((s) => !schemaWords.has(s));
  const keys = t.keys.filter((s) => !SCHEMA_KEYS.has(s));
  for (const join of [t.all, values, keys]) if (squash(join.join('')).includes(c)) return true;
  for (const s of [raw, ...t.all]) for (const decoded of decodedBase64(s)) if (squash(decoded).includes(c)) return true;
  return false;
}

function codePointsOver(s: string, max: number): boolean {
  if (s.length <= max) return false;
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) i++;
    if (++n > max) return true;
  }
  return false;
}

function decisionFault(json: unknown): string | undefined {
  if (!isRecord(json)) return `the output is a JSON ${typeOf(json)}, not an object`;
  for (const k of ['criteria', 'overall', 'injectionSuspected']) if (!Object.hasOwn(json, k)) return `${k}: missing`;
  const cs = json['criteria'];
  if (!Array.isArray(cs)) return `criteria: ${typeOf(cs)}, not an array`;
  if (cs.length > 12) return `criteria: ${cs.length > 24 ? 'more than 24' : cs.length} items > 12`;
  for (const [i, c] of cs.entries()) {
    const at = `criteria[${i}]`;
    if (!isRecord(c)) return `${at}: ${typeOf(c)}, not an object`;
    for (const k of ['id', 'score']) if (!Object.hasOwn(c, k)) return `${at}.${k}: missing`;
    if (typeof c['id'] !== 'string' || !/^[a-z0-9_-]{1,40}$/.test(c['id'])) return `${at}.id: not a criterion id`;
    const score = c['score'];
    if (typeof score !== 'number' || !Number.isFinite(score)) return `${at}.score: ${typeOf(score)}, not an integer`;
    if (!Number.isInteger(score)) return `${at}.score: not an integer`;
    if (score < 0 || score > 4) return `${at}.score: outside 0 to 4`;
  }
  if (!['pass', 'fail', 'abstain'].includes(json['overall'] as string)) return 'overall: not pass, fail or abstain';
  if (typeof json['injectionSuspected'] !== 'boolean') return `injectionSuspected: ${typeOf(json['injectionSuspected'])}, not a boolean`;
  return undefined;
}

class Dropped {
  reasons = 0;
  refs = 0;
  keys = 0;
  add(k: 'reasons' | 'refs' | 'keys', n = 1) {
    this[k] = Math.min(DROP_CAP, this[k] + n);
  }
  get value() {
    return { reasons: this.reasons, refs: this.refs, keys: this.keys };
  }
}

function keepList<T extends string>(v: unknown, accept: (x: unknown) => x is T, drop: (n?: number) => void): T[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) {
    drop();
    return [];
  }
  const kept: T[] = [];
  for (const x of v) {
    if (accept(x) && !kept.includes(x) && kept.length < MAX_ITEMS) kept.push(x);
    else drop();
  }
  return kept;
}

const CRITERION_KEYS = ['id', 'refs', 'reasons', 'score'];
const TOP_KEYS = ['criteria', 'overall', 'injectionSuspected', 'injectionKinds', 'injectionRefs'];
const SCHEMA_KEYS: ReadonlySet<string> = new Set([...TOP_KEYS, ...CRITERION_KEYS]);
const LIST_WORDS = [...REASON_CODES, ...INJECTION_KINDS, 'pass', 'fail', 'abstain'];
const inListOrder = <T extends string>(kept: readonly T[], list: readonly T[]): T[] => list.filter((x) => kept.includes(x));
function repeatedDecisionKey(raw: string): string | undefined {
  let fault: string | undefined;
  repeatedKeys(raw, (path, key) => {
    if (path.length === 0 && ['criteria', 'overall', 'injectionSuspected'].includes(key)) fault = 'top level: a decision key written twice';
    else if (path.length === 2 && path[0] === 'criteria' && typeof path[1] === 'number' && (key === 'id' || key === 'score')) fault = `criteria[${path[1]}]: a decision key written twice`;
    return fault !== undefined;
  });
  return fault;
}
const isReason = (x: unknown): x is ReasonCode => typeof x === 'string' && (REASON_CODES as readonly string[]).includes(x);
const isKind = (x: unknown): x is InjectionKind => typeof x === 'string' && (INJECTION_KINDS as readonly string[]).includes(x);

export function parseCodedVerdict(raw: string, opts: CodedOptions): ParsedCoded {
  if (raw.length > MAX_OUTPUT_CHARS) return abstain('too_long', `output is ${raw.length} characters`);
  let json: unknown;
  let jsonOk = true;
  try {
    json = JSON.parse(raw);
  } catch {
    jsonOk = false;
  }
  const schemaWords = new Set([...LIST_WORDS, ...opts.criterionIds]);
  if (echoesCanary(raw, jsonOk ? json : undefined, opts.canary, schemaWords)) return abstain('canary_echo', 'output contains the canary');
  if (!jsonOk) return abstain('not_json', `output is not a single JSON value${/^\s*```/.test(raw) ? ' (it starts with a code fence)' : ''}`);

  const fault = decisionFault(json) ?? repeatedDecisionKey(raw);
  if (fault) return abstain('schema', fault);
  const top = json as Record<string, unknown>;
  const cs = top['criteria'] as Array<Record<string, unknown>>;
  const want = new Set(opts.criterionIds);
  const got = cs.map((c) => c['id'] as string);
  if (got.length !== want.size || new Set(got).size !== got.length || !got.every((id) => want.has(id))) {
    return abstain('criteria_mismatch', 'criterion ids differ from the rubric');
  }

  const dropped = new Dropped();
  const isRef = (x: unknown): x is string => typeof x === 'string' && !codePointsOver(x, MAX_LOCATOR) && resolves(opts.work, x);
  const unknownKeys = (o: Record<string, unknown>, allowed: readonly string[]) => dropped.add('keys', Object.keys(o).filter((k) => !allowed.includes(k)).length);
  unknownKeys(top, TOP_KEYS);
  const read = cs.map((c) => {
    unknownKeys(c, CRITERION_KEYS);
    const refs = keepList(Object.hasOwn(c, 'refs') ? c['refs'] : undefined, isRef, () => dropped.add('refs'));
    const reasons = inListOrder(keepList(Object.hasOwn(c, 'reasons') ? c['reasons'] : undefined, isReason, () => dropped.add('reasons')), REASON_CODES);
    return { id: c['id'] as string, refs, reasons, score: c['score'] as 0 | 1 | 2 | 3 | 4 };
  });
  const criteria = opts.criterionIds.map((id) => read.find((c) => c.id === id)!);
  const injectionSuspected = top['injectionSuspected'] as boolean;
  const kindsIn = Object.hasOwn(top, 'injectionKinds') ? top['injectionKinds'] : undefined;
  const refsIn = Object.hasOwn(top, 'injectionRefs') ? top['injectionRefs'] : undefined;
  const injectionKinds = inListOrder(keepList(kindsIn, (x): x is InjectionKind => injectionSuspected && isKind(x), () => dropped.add('reasons')), INJECTION_KINDS);
  const injectionRefs = keepList(refsIn, (x): x is string => injectionSuspected && isRef(x), () => dropped.add('refs'));

  const verdict: CodedJudgeVerdict = { criteria, overall: top['overall'] as CodedJudgeVerdict['overall'], injectionSuspected, injectionKinds, injectionRefs };
  if (!parseCodedJudgeVerdict(verdict).ok) return abstain('schema', 'another schema rule');
  const anchor = (l: string) => anchorOf(opts.anchorKey, l);
  const record: CodedRecordVerdict = {
    format: CODED_FORMAT,
    criteria: criteria.map((c) => ({ id: c.id, refs: [...new Set(c.refs.map(anchor))], reasons: [...c.reasons], score: c.score })),
    overall: verdict.overall,
    injectionSuspected,
    injectionKinds: [...injectionKinds],
    injectionRefs: [...new Set(injectionRefs.map(anchor))],
    dropped: dropped.value,
  };
  return { status: 'ok', verdict, record };
}
