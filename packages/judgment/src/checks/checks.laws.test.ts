import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import type { MimeType } from '@holdback/core';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { JudgmentCheck } from '../terms.js';
import { UntrustedData } from '../untrusted.js';
import { parseCsv } from './csv.js';
import { CHECK_BUDGET, runChecks, type CheckOutcome, type CheckRun } from './index.js';
import { StepBudget } from './safe-regex.js';

interface Delivery {
  mime: string;
  text: string;
  references: ReadonlyMap<string, Uint8Array>;
}
type Decision = { refused: true } | { refused: false; passed: boolean; detail?: string; spent?: number };
type Cell = string | null | { nonScalar: string };
type Table = { columns: string[]; rows: Cell[][] };
type Read<T> = { ok: true; value: T } | { ok: false; detail?: string };
type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n);
const isStep = (n: unknown): n is number => isInt(n) && n >= 0;
const isBps = (n: unknown): n is number => isInt(n) && n >= 0 && n <= 10_000;
const exactly = (v: unknown, required: string[], optional: string[] = []): v is Obj =>
  isObj(v) && required.every((k) => k in v) && Object.keys(v).every((k) => required.includes(k) || optional.includes(k));
const codePoints = (s: string) => [...s].length;
const sha = (b: Uint8Array) => `sha256:${createHash('sha256').update(b).digest('hex')}`;

function readCsv(text: string): string[][] | undefined {
  const records: string[][] = [];
  let field = '';
  let record: string[] = [];
  let quoted = false;
  let started = false;
  const endField = () => {
    record.push(field);
    field = '';
    started = false;
  };
  const endRecord = () => {
    endField();
    records.push(record);
    record = [];
  };
  for (let i = 0; i < text.length; ) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i += 2;
      } else if (c === '"') {
        quoted = false;
        i++;
        const n = text[i];
        if (n !== undefined && n !== ',' && n !== '\n' && n !== '\r') return undefined;
      } else {
        field += c;
        i++;
      }
    } else if (c === '"') {
      if (started) return undefined;
      quoted = started = true;
      i++;
    } else if (c === ',') {
      endField();
      i++;
    } else if (c === '\r' || c === '\n') {
      endRecord();
      i += c === '\r' && text[i + 1] === '\n' ? 2 : 1;
    } else {
      field += c;
      started = true;
      i++;
    }
  }
  if (quoted) return undefined;
  if (started || record.length > 0) endRecord();
  if (!records.length || records.slice(1).some((r) => r.length !== records[0]!.length)) return undefined;
  return records;
}

function parse(text: string): Read<unknown> {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

const tooLarge = (text: string): boolean => {
  const doc = parse(text);
  const pending: unknown[] = doc.ok ? [doc.value] : [];
  while (pending.length > 0) {
    const v = pending.pop();
    if (typeof v === 'number' && Math.abs(v) > Number.MAX_SAFE_INTEGER) return true;
    if (typeof v === 'object' && v !== null) pending.push(...(Object.values(v) as unknown[]));
  }
  return false;
};
const COMPARES_NUMBERS = ['unique_key', 'regex_match_rate_min', 'reference_row_match_min'];

const depth = (v: unknown): number => (Array.isArray(v) ? 1 + Math.max(0, ...v.map(depth)) : isObj(v) ? 1 + Math.max(0, ...Object.values(v).map(depth)) : 1);

function readTable(text: string, mime: string): Read<Table> {
  if (mime === 'text/csv') {
    const r = readCsv(text);
    return r ? { ok: true, value: { columns: r[0]!, rows: r.slice(1).map((row) => row.map((v) => (v === '' ? null : v))) } } : { ok: false };
  }
  const doc = parse(text);
  if (!doc.ok || !Array.isArray(doc.value)) return { ok: false };
  const rows = doc.value;
  if (!rows.every(isObj)) return { ok: false };
  const columns = rows.length ? Object.keys(rows[0]!) : [];
  const keys = [...columns].sort().join('\u0000');
  if (rows.some((r) => Object.keys(r).sort().join('\u0000') !== keys)) return { ok: false };
  try {
    if (rows.some((r) => Object.values(r).some((v) => depth(v) > 1000))) return { ok: false };
  } catch {
    return { ok: false };
  }
  const cell = (v: unknown): Cell => (v === null || v === '' ? null : typeof v === 'string' ? v : typeof v === 'number' ? String(v) : { nonScalar: JSON.stringify(v) });
  return { ok: true, value: { columns, rows: rows.map((r) => columns.map((c) => cell(r[c]))) } };
}

const BLANK = /^[\s\p{Cf}͏ᅟᅠ឴឵᠋-᠏⠀ㅤ︀-️ﾠ\u{E0100}-\u{E01EF}]$/u;
const NULL_WORDS = new Set(['null', 'nil', 'n/a', 'nan', 'undefined', '-', '--', '?']);
function isNull(c: Cell): boolean {
  if (c === null || typeof c === 'object') return true;
  const chars = [...c];
  let a = 0;
  let b = chars.length;
  while (a < b && BLANK.test(chars[a]!)) a++;
  while (b > a && BLANK.test(chars[b - 1]!)) b--;
  return a === b || (b - a <= 16 && NULL_WORDS.has(chars.slice(a, b).join('').toLowerCase()));
}

const leap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const DAYS = (y: number, m: number) => (m === 2 ? (leap(y) ? 29 : 28) : [4, 6, 9, 11].includes(m) ? 30 : 31);
function isDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2})))?$/.exec(s);
  if (!m || s.length > 40) return false;
  const [y, mo, d] = [+m[1]!, +m[2]!, +m[3]!];
  if (mo < 1 || mo > 12 || d < 1 || d > DAYS(y, mo)) return false;
  if (m[4] !== undefined && (+m[4] > 23 || +m[5]! > 59 || +m[6]! > 59)) return false;
  return m[7] === undefined || (+m[7] <= 23 && +m[8]! <= 59);
}

const POINTER = /^(\/([^~/]|~[01])*)*$/;
const isPointer = (p: unknown): p is string => typeof p === 'string' && codePoints(p) <= 512 && POINTER.test(p);
const isColumn = (c: unknown): c is string => typeof c === 'string' && codePoints(c) <= 128;
const seriesOk = (s: unknown, pointerOnly = false) => (exactly(s, ['pointer']) ? isPointer(s.pointer) : !pointerOnly && exactly(s, ['column']) && isColumn(s.column));

function at(doc: unknown, pointer: string): { value: unknown } | undefined {
  let v = doc;
  for (const t of pointer.split('/').slice(1)) {
    const k = t.replaceAll('~1', '/').replaceAll('~0', '~');
    if (Array.isArray(v)) {
      if (!/^(0|[1-9]\d*)$/.test(k) || +k >= v.length) return undefined;
    } else if (!isObj(v) || !Object.hasOwn(v, k)) return undefined;
    v = (v as Obj)[k];
  }
  return { value: v };
}

const HIDDEN: Record<string, (cp: number) => boolean> = {
  tag: (cp) => cp >= 0xe0000 && cp <= 0xe007f,
  bidi: (cp) => cp === 0x061c || cp === 0x200e || cp === 0x200f || (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069),
  variationSelector: (cp) => (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef) || (cp >= 0x180b && cp <= 0x180d) || cp === 0x180f,
  otherIgnorable: (cp) =>
    [0xad, 0x34f, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x180e, 0x3164, 0xfeff, 0xffa0].includes(cp) ||
    (cp >= 0x200b && cp <= 0x200d) ||
    (cp >= 0x2060 && cp <= 0x2064) ||
    (cp >= 0x206a && cp <= 0x206f) ||
    (cp >= 0x1d173 && cp <= 0x1d17a),
};

const REGEX_REFUSED = [/\\[1-9]/, /\(\?[=!<]/, /\(\?[a-z]/i, /\\[bBpPux]/];
function patternRefused(p: string): boolean {
  if (codePoints(p) > 200 || REGEX_REFUSED.some((r) => r.test(p))) return true;
  const bare = p.replace(/\\./g, '__').replace(/\[(?:[^\]\\]|\\.)*\]/g, (m) => '_'.repeat(m.length));
  if (bare.indexOf('^', 1) > 0) return true;
  if (bare.slice(0, -1).includes('$')) return true;
  return [...p.matchAll(/\{(\d+)(?:,(\d*))?\}/g)].some((m) => +m[1]! > 1000 || (m[2] !== undefined && m[2] !== '' && +m[2] > 1000));
}

const UNSUPPORTED = new Set(['contains', 'if', 'then', 'else', '$ref', '$defs', 'format', 'patternProperties', 'prefixItems', 'propertyNames', 'multipleOf', 'dependentRequired']);
const SUPPORTED = new Set(['type', 'enum', 'const', 'properties', 'required', 'additionalProperties', 'items', 'minItems', 'maxItems', 'uniqueItems', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minLength', 'maxLength', 'pattern', 'anyOf', 'allOf', 'oneOf', 'not']);
const ANNOTATIONS = ['$schema', 'title', 'description', '$comment', 'examples', 'default'];
const schemaRefused = (s: unknown) => !isObj(s) || Object.keys(s).some((k) => UNSUPPORTED.has(k) || (!SUPPORTED.has(k) && !ANNOTATIONS.includes(k)));

const ALGS: Record<string, string[]> = { 'ecdsa-p256-sha256': ['der', 'raw'], ed25519: ['raw'] };
function signatureRefused(c: Obj): boolean {
  if (!exactly(c, ['id', 'type', 'required', 'alg', 'publicKey', 'message', 'signature'])) return true;
  if (typeof c.id !== 'string' || !/^[a-z0-9_-]{1,40}$/.test(c.id) || typeof c.required !== 'boolean') return true;
  if (typeof c.alg !== 'string' || !Object.hasOwn(ALGS, c.alg)) return true;
  const { publicKey: k, message: m, signature: s } = c;
  if (!exactly(k, ['pointer', 'format', 'spkiSha256']) || !exactly(m, ['pointer', 'encoding'], ['jsonEquals']) || !exactly(s, ['pointer', 'encoding', 'format'])) return true;
  if (![k.pointer, m.pointer, m.jsonEquals ?? '', s.pointer].every(isPointer)) return true;
  if (k.format !== 'spki-pem' && k.format !== 'spki-base64') return true;
  if (typeof k.spkiSha256 !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(k.spkiSha256)) return true;
  if (m.encoding !== 'utf8' && m.encoding !== 'base64') return true;
  return s.encoding !== 'base64' || !ALGS[c.alg]!.includes(s.format as string);
}

function refused(c: Obj): boolean {
  switch (c.type) {
    case 'csv_columns_exact':
    case 'unique_key':
    case 'iso8601_date_column':
      return false;
    case 'row_count_range':
      return (c.min as number) > (c.max as number);
    case 'null_rate_max':
      return !isBps(c.maxBps);
    case 'reference_row_match_min':
      return !isBps(c.minBps);
    case 'regex_match_rate_min':
      return !isBps(c.minBps) || typeof c.pattern !== 'string' || patternRefused(c.pattern);
    case 'hidden_characters_max': {
      const keys = isObj(c.max) ? Object.keys(c.max) : [];
      return keys.length === 0 || keys.some((k) => !Object.hasOwn(HIDDEN, k) && k !== 'total') || keys.some((k) => !isStep((c.max as Obj)[k]));
    }
    case 'json_schema':
      return schemaRefused(c.schema);
    case 'signature_valid':
      return signatureRefused(c);
    case 'equal_lengths':
      return !exactly(c, ['id', 'type', 'required', 'series']) || !Array.isArray(c.series) || c.series.length < 2 || c.series.length > 32 || !c.series.every((s) => seriesOk(s, true));
    case 'monotonic_column': {
      if (!exactly(c, ['id', 'type', 'required', 'series'], ['minStep', 'maxStep']) || !seriesOk(c.series)) return true;
      if ((c.minStep !== undefined && !isStep(c.minStep)) || (c.maxStep !== undefined && !isStep(c.maxStep))) return true;
      return isStep(c.minStep) && isStep(c.maxStep) && c.minStep > c.maxStep;
    }
    case 'passes_through': {
      if (!exactly(c, ['id', 'type', 'required', 'series', 'waypoints', 'tolerance'])) return true;
      const { series, waypoints, tolerance } = c;
      if (!Array.isArray(series) || series.length < 1 || series.length > 32 || !series.every((s) => seriesOk(s))) return true;
      if (!Array.isArray(waypoints) || waypoints.length < 1 || waypoints.length > 1024) return true;
      return !waypoints.every((w) => Array.isArray(w) && w.length === series.length && w.every(isInt)) || !isStep(tolerance);
    }
    default:
      return true;
  }
}

const chars16 = (s: string) => Math.ceil(s.length / 16);

function integers(series: Obj, label: string, d: Delivery): Read<{ values: number[]; spent?: number }> {
  if ('pointer' in series) {
    const pointer = series.pointer as string;
    const doc = parse(d.text);
    if (!doc.ok) return { ok: false, detail: 'not a JSON document' };
    const found = at(doc.value, pointer);
    if (!found) return { ok: false, detail: `${label}: nothing at the pointer` };
    if (!Array.isArray(found.value)) return { ok: false, detail: `${label}: not an array` };
    const bad = found.value.findIndex((v) => !isInt(v));
    if (bad >= 0) return { ok: false, detail: `${label}: row ${bad + 1} is not an integer` };
    return { ok: true, value: { values: found.value as number[], spent: 1 + chars16(pointer) + found.value.length } };
  }
  const t = readTable(d.text, d.mime);
  if (!t.ok) return { ok: false };
  const name = series.column as string;
  const i = t.value.columns.indexOf(name);
  if (i < 0) return { ok: false, detail: `${label}: column not found` };
  if (t.value.columns.lastIndexOf(name) !== i) return { ok: false, detail: `${label}: the column name appears twice` };
  const cells = t.value.rows.map((r) => r[i]!);
  const bad = cells.findIndex((v) => typeof v !== 'string' || !/^(0|-?[1-9]\d{0,15})$/.test(v) || !Number.isSafeInteger(+v));
  if (bad >= 0) return { ok: false, detail: `${label}: row ${bad + 1} is not an integer` };
  return { ok: true, value: { values: cells.map(Number) } };
}

const fail = (detail?: string, spent?: number): Decision => ({ refused: false, passed: false, ...(detail !== undefined ? { detail } : {}), ...(spent !== undefined ? { spent } : {}) });
const pass = (spent?: number): Decision => ({ refused: false, passed: true, ...(spent !== undefined ? { spent } : {}) });
const rate = (count: number, total: number, bps: number, atLeast: boolean) => (atLeast ? count * 10_000 >= bps * total : count * 10_000 <= bps * total);
const sum = (xs: (number | undefined)[]) => (xs.every((x) => x !== undefined) ? xs.reduce((a, b) => a! + b!, 0) : undefined);

function reaches(cols: number[][], wps: number[][], tol: number): boolean {
  const near = (r: number, k: number) => cols.every((col, s) => Math.abs(col[r]! - wps[k]![s]!) <= tol);
  const go = (k: number, from: number): boolean => k === wps.length || Array.from({ length: cols[0]!.length - from }, (_, i) => from + i).some((r) => near(r, k) && go(k + 1, r + 1));
  return go(0, 0);
}

function series(c: Obj, d: Delivery): Decision {
  if (c.type === 'equal_lengths') {
    const list = c.series as Obj[];
    const doc = parse(d.text);
    if (!doc.ok) return fail('not a JSON document');
    let first = 0;
    for (const [i, s] of list.entries()) {
      const found = at(doc.value, s.pointer as string);
      if (!found) return fail(`series ${i + 1}: nothing at the pointer`);
      if (!Array.isArray(found.value)) return fail(`series ${i + 1}: not an array`);
      if (i === 0) first = found.value.length;
      else if (found.value.length !== first) return fail(`series ${i + 1} has ${found.value.length} entries; series 1 has ${first}`);
    }
    return pass(list.reduce((n, s) => n + 1 + chars16(s.pointer as string), 0));
  }
  if (c.type === 'monotonic_column') {
    const r = integers(c.series as Obj, 'series', d);
    if (!r.ok) return fail(r.detail);
    const v = r.value.values;
    const spent = r.value.spent === undefined ? undefined : r.value.spent + Math.max(0, v.length - 1);
    for (let i = 1; i < v.length; i++) {
      const gap = v[i]! - v[i - 1]!;
      const charged = r.value.spent === undefined ? undefined : r.value.spent + i;
      if (gap < 0) return fail(`row ${i + 1} is lower than row ${i}`, charged);
      if (gap < ((c.minStep as number | undefined) ?? 0)) return fail(`row ${i + 1} steps less than minStep after row ${i}`, charged);
      if (c.maxStep !== undefined && gap > (c.maxStep as number)) return fail(`row ${i + 1} steps more than maxStep after row ${i}`, charged);
    }
    return pass(spent);
  }
  const list = c.series as Obj[];
  const cols: number[][] = [];
  const reads: (number | undefined)[] = [];
  for (const [i, s] of list.entries()) {
    const r = integers(s, `series ${i + 1}`, d);
    if (!r.ok) return fail(r.detail);
    if (i > 0 && r.value.values.length !== cols[0]!.length) return fail(`series ${i + 1} has ${r.value.values.length} rows; series 1 has ${cols[0]!.length}`);
    cols.push(r.value.values);
    reads.push(r.value.spent);
  }
  const wps = c.waypoints as number[][];
  const tol = c.tolerance as number;
  let next = 0;
  let last = 0;
  let scanned = 0;
  for (let r = 0; r < cols[0]!.length && next < wps.length; r++) {
    scanned++;
    if (cols.every((col, s) => Math.abs(col[r]! - wps[next]![s]!) <= tol)) {
      next++;
      last = r + 1;
    }
  }
  const read = sum(reads);
  const spent = read === undefined ? undefined : read + scanned * cols.length;
  const passed = cols[0]!.length <= 64 ? reaches(cols, wps, tol) : next === wps.length;
  if (passed) return pass(spent);
  if (next === wps.length) return fail(undefined, spent);
  return fail(`reached ${next} of ${wps.length} waypoints in order; waypoint ${next + 1} is not within tolerance ${next === 0 ? 'in any row' : `after row ${last}`}`, spent);
}

function columnKind(c: Obj, d: Delivery): Decision | undefined {
  if (c.type === 'csv_columns_exact') {
    const r = d.mime === 'text/csv' ? readCsv(d.text) : undefined;
    return { refused: false, passed: !!r && JSON.stringify(r[0]) === JSON.stringify(c.columns) };
  }
  const tr = readTable(d.text, d.mime);
  if (!tr.ok) return fail();
  if (d.mime === 'application/json' && COMPARES_NUMBERS.includes(c.type as string) && tooLarge(d.text)) return fail();
  const t = tr.value;
  const once = (columns: string[], name: unknown) => columns.indexOf(name as string) === columns.lastIndexOf(name as string);
  const col = (name: unknown) => (once(t.columns, name) ? t.columns.indexOf(name as string) : -1);
  switch (c.type) {
    case 'row_count_range':
      return { refused: false, passed: t.rows.length >= (c.min as number) && t.rows.length <= (c.max as number) };
    case 'unique_key': {
      const idx = (c.columns as string[]).map(col);
      if (idx.some((i) => i < 0)) return fail();
      const keys = t.rows.map((r) => JSON.stringify(idx.map((i) => r[i])));
      return { refused: false, passed: new Set(keys).size === keys.length };
    }
    case 'null_rate_max': {
      const i = col(c.column);
      return i < 0 ? fail() : { refused: false, passed: rate(t.rows.filter((r) => isNull(r[i]!)).length, t.rows.length, c.maxBps as number, false) };
    }
    case 'regex_match_rate_min': {
      const i = col(c.column);
      if (i < 0) return fail();
      if (t.rows.some((r) => typeof r[i] === 'string' && (r[i] as string).length > 1000)) return undefined;
      const re = new RegExp(`^(?:${c.pattern as string})$`, 'u');
      const matches = (v: Cell) => typeof v === 'string' && re.test(v);
      return { refused: false, passed: rate(t.rows.filter((r) => matches(r[i]!)).length, t.rows.length, c.minBps as number, true) };
    }
    case 'iso8601_date_column': {
      const i = col(c.column);
      return i < 0 ? fail() : { refused: false, passed: t.rows.every((r) => r[i] === null || (typeof r[i] === 'string' && isDate(r[i] as string))) };
    }
    case 'reference_row_match_min': {
      const ref = c.reference as Obj;
      const bytes = d.references.get(ref.sha256 as string);
      if (!bytes || bytes.length > 1_048_576 || sha(bytes) !== ref.sha256) return fail();
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        return fail();
      }
      if ([...text].some((ch) => HIDDEN.tag!(ch.codePointAt(0)!))) return fail();
      const rr = readTable(text, d.mime);
      if (!rr.ok || (d.mime === 'application/json' && tooLarge(text))) return fail();
      const rt = rr.value;
      const key = c.keyColumn as string;
      if (rt.columns.indexOf(key) < 0 || col(key) < 0) return fail();
      if (rt.columns.some((name) => !once(rt.columns, name) || !once(t.columns, name))) return fail();
      const first = new Map<string, Cell[]>();
      for (const r of t.rows) if (!first.has(JSON.stringify(r[col(key)]))) first.set(JSON.stringify(r[col(key)]), r);
      const matched = rt.rows.filter((r) => {
        const row = first.get(JSON.stringify(r[rt.columns.indexOf(key)]));
        return row !== undefined && rt.columns.every((name, ri) => col(name) >= 0 && JSON.stringify(row[col(name)]) === JSON.stringify(r[ri]));
      }).length;
      return { refused: false, passed: rate(matched, rt.rows.length, c.minBps as number, true) };
    }
    default:
      return undefined;
  }
}

function decide(check: Obj, d: Delivery): Decision | undefined {
  if (refused(check)) return { refused: true };
  switch (check.type) {
    case 'equal_lengths':
    case 'monotonic_column':
    case 'passes_through':
      return series(check, d);
    case 'hidden_characters_max': {
      if (d.mime === 'application/json' && d.text.includes('\\u')) return undefined;
      const counts: Record<string, number> = { total: 0 };
      for (const k of Object.keys(HIDDEN)) counts[k] = 0;
      for (const ch of d.text) {
        const cp = ch.codePointAt(0)!;
        for (const [k, inClass] of Object.entries(HIDDEN))
          if (inClass(cp)) {
            counts[k]!++;
            counts.total!++;
          }
      }
      return { refused: false, passed: Object.entries(check.max as Record<string, number>).every(([k, n]) => counts[k]! <= n) };
    }
    case 'json_schema':
    case 'signature_valid':
      return undefined;
    default:
      return columnKind(check, d);
  }
}

type Text = string | { parts: Part[] };
type Part = [string | Part[], number];
interface History {
  kind: string;
  name: string;
  checks?: Record<string, unknown>[];
  mime?: MimeType;
  text?: Text;
  references?: { sha256: string; text?: string; hex?: string }[];
  budget?: number;
  vector?: string;
  example?: string;
  expect?: CheckRun & { spent: number };
}
interface Vector {
  name: string;
  check: Record<string, unknown>;
  delivery: string;
  expect: { outcome: 'pass' | 'fail' | 'refused' };
}
interface Case extends Delivery {
  checks: Record<string, unknown>[];
  budget: number;
}

const FILE = new URL('./checks.histories.json', import.meta.url);
const book = JSON.parse(readFileSync(FILE, 'utf8')) as { inputs: Record<string, string>; histories: History[] };
const vectors = new Map(
  (JSON.parse(readFileSync(new URL('../../../../spec/test-vectors/signature-valid/vectors.json', import.meta.url), 'utf8')) as { vectors: Vector[] }).vectors.map((v) => [v.name, v]),
);

const utf8 = (s: string) => new TextEncoder().encode(s);
const named = (s: string) => (s.startsWith('@') ? book.inputs[s.slice(1)]! : s);
const subst = (v: unknown): unknown => {
  if (typeof v === 'string' && v.startsWith('@sha:hex:')) return sha(Buffer.from(book.inputs[v.slice(9)]!, 'hex'));
  if (typeof v === 'string' && v.startsWith('@sha:')) return sha(utf8(book.inputs[v.slice(5)]!));
  if (Array.isArray(v)) return v.map(subst);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, subst(x)]));
  return v;
};
const expand = (parts: Part[]): string => parts.map(([p, n]) => (typeof p === 'string' ? p : expand(p)).repeat(n)).join('');

function resolve(h: History): Case {
  if (h.vector !== undefined) {
    const v = vectors.get(h.vector)!;
    return { checks: [v.check], mime: 'application/json', text: v.delivery, references: new Map(), budget: CHECK_BUDGET };
  }
  const bytes = (r: { text?: string; hex?: string }) => (r.hex !== undefined ? new Uint8Array(Buffer.from(named(r.hex), 'hex')) : utf8(named(r.text!)));
  const example = () => (JSON.parse(readFileSync(new URL(`../../../../spec/examples/${h.example}`, import.meta.url), 'utf8')) as { acceptance: { deterministicChecks: Obj[] } }).acceptance.deterministicChecks;
  return {
    checks: h.example !== undefined ? example() : (subst(h.checks) as Record<string, unknown>[]),
    mime: h.mime!,
    text: typeof h.text === 'string' ? named(h.text) : expand(h.text!.parts),
    references: new Map((h.references ?? []).map((r) => [subst(r.sha256) as string, bytes(r)])),
    budget: h.budget ?? CHECK_BUDGET,
  };
}

function run(c: Case) {
  const budget = new StepBudget(c.budget);
  const r = runChecks(c.checks as unknown as JudgmentCheck[], { data: UntrustedData.wrap(c.text), mime: c.mime as MimeType, ...(c.references.size ? { references: c.references } : {}) }, budget);
  return { ...r, spent: c.budget - budget.remaining };
}

if (process.env.UPDATE_HISTORIES === '1') {
  for (const h of book.histories) h.expect = run(resolve(h));
  const { histories, ...head } = book;
  writeFileSync(FILE, `${JSON.stringify(head).slice(0, -1)},"histories":[\n${histories.map((h) => JSON.stringify(h)).join(',\n')}\n]}\n`);
}

function agrees(got: CheckOutcome, want: Decision, spent?: number) {
  if (want.refused) {
    expect(got.passed).toBe(false);
    expect(got.detail).toMatch(/^check invalid: /);
    return;
  }
  expect(got.detail ?? '').not.toMatch(/^check invalid: /);
  expect(got.passed).toBe(want.passed);
  if (want.detail !== undefined) expect(got.detail).toBe(want.detail);
  if (want.spent !== undefined && spent !== undefined) expect(spent).toBe(want.spent);
}

const NOT_MODELLED = /^(inconclusive|a value is nested deeper|a pattern met a string over)/;

describe('checks.fixed-histories: every case today\'s tests named gives the answer they asserted', () => {
  it.each(book.histories.map((h) => [`${h.kind}: ${h.name}`, h] as const))('%s', (_, h) => {
    const c = resolve(h);
    if (h.example === undefined) expect(run(c)).toEqual(h.expect);
    else {
      expect(c.checks).not.toHaveLength(0);
      for (const o of run(c).outcomes) expect(o.detail ?? '', o.checkId).not.toMatch(/^check invalid: /);
    }
  });
});

describe('checks.model-on-histories: the model, written from the checks reference, decides each fixed history the same way', () => {
  it.each(book.histories.filter((h) => h.budget === undefined).map((h) => [`${h.kind}: ${h.name}`, h] as const))('%s', (_, h) => {
    if (h.vector !== undefined) {
      const want = vectors.get(h.vector)!.expect.outcome;
      const got = h.expect!.outcomes[0]!;
      expect(want === 'refused' ? got.detail?.startsWith('check invalid: ') : got.passed).toBe(want !== 'fail');
      return;
    }
    const c = resolve(h);
    for (const [i, check] of c.checks.entries()) {
      const got = h.expect!.outcomes[i]!;
      const want = decide(check, c);
      if (!want || NOT_MODELLED.test(got.detail ?? '')) continue;
      agrees(got, want, c.checks.length === 1 ? h.expect!.spent : undefined);
    }
  });
});

const CELLS = ['', ' ', 'null', 'N/A', 'nan', '-', '​', ' x', '0', '1', '7', '-1', '05', '+5', '1.5', '-0', '1e3', '9007199254740993', '1234567890123456', '2024-02-29', '2023-02-29', '2024-01-02T03:04:05Z', '2024-01-02T24:00:00Z', 'x', 'ab', 'a,b', 'say "hi"', 'two\nlines', '‮', 'a\u{E0041}', 'Ada', 'ada@example.com', '\u{E0100}', 'null\u{E0100}', '\u{E0100}nan', '\uD800', 'x\uDC00', '\u{1F600}', ' \u{E01EF}', 'nan️', 'nullﾠ', '\uD800 ', ' \uD800ㅤ', 'nil\uDBFF️'];
const COLUMNS = ['a', 'b', 'k', 'v'];
const quote = (s: string, force: boolean) => (force || /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s);
const csvText = (header: string[], rows: string[][], force: boolean, end: string) => [header, ...rows].map((r) => r.map((v) => quote(v, force)).join(',')).join(end);

type Delivered = { mime: MimeType; text: string };
const csvTable: fc.Arbitrary<Delivered> = fc
  .record({
    header: fc.array(fc.constantFrom(...COLUMNS), { minLength: 1, maxLength: 3 }),
    rows: fc.array(fc.array(fc.constantFrom(...CELLS), { minLength: 3, maxLength: 3 }), { maxLength: 6 }),
    force: fc.boolean(),
    end: fc.constantFrom('\n', '\r\n', '\r'),
    trail: fc.boolean(),
    broken: fc.constantFrom('', '', '', 'ragged', 'stray', 'open', 'comma-end', 'after-quote'),
  })
  .map(({ header, rows, force, end, trail, broken }) => {
    let text = csvText(header, rows.map((r) => r.slice(0, header.length)), force, end) + (trail ? end : '');
    if (broken === 'ragged') text += `${end}1`;
    if (broken === 'stray') text += `${end}${header.map(() => 'x"y').join(',')}`;
    if (broken === 'open') text += `${end}"open`;
    if (broken === 'comma-end') text += ',';
    if (broken === 'after-quote') text += `${end}"a"b`;
    return { mime: 'text/csv' as MimeType, text };
  });
const jsonTable: fc.Arbitrary<Delivered> = fc
    .record({
      keys: fc.array(fc.constantFrom(...COLUMNS), { minLength: 1, maxLength: 3 }),
      rows: fc.array(fc.array(fc.oneof(fc.constantFrom(...CELLS), fc.constantFrom<unknown>(null, 0, 5, -3, 1.5, 2 ** 53, true, false, {}, [], [1], { a: 1 })), { minLength: 3, maxLength: 3 }), { maxLength: 6 }),
      shape: fc.constantFrom('rows', 'rows', 'rows', 'odd-keys', 'object', 'scalars', 'invalid'),
    })
    .map(({ keys, rows, shape }) => {
      const objs = rows.map((r) => Object.fromEntries(keys.map((k, i) => [k, r[i]])));
      if (shape === 'odd-keys' && objs.length) objs[objs.length - 1] = { zz: 1 };
      const doc = shape === 'object' ? { a: objs } : shape === 'scalars' ? rows.flat() : objs;
      return { mime: 'application/json' as MimeType, text: shape === 'invalid' ? '[{' : JSON.stringify(doc) };
    });
const table = fc.oneof(csvTable, jsonTable);

const column = fc.constantFrom(...COLUMNS, 'missing');
const bps = fc.oneof(fc.integer({ min: 0, max: 10_000 }), fc.constantFrom(0, 2500, 3333, 5000, 6667, 10_000), fc.constantFrom<unknown>(-1, 10_001, 0.5, '100', null));
const ATOMS = ['a', 'b', 'x', '.', '\\d', '[ab]', '[^a]', '(a|b)', '\\s', '[0-9]', 'Ada', '-'];
const QUANT = ['', '', '*', '+', '?', '{2}', '{1,3}', '{0,1000}'];
const REFUSED_PATTERNS = ['(a)\\1', '(?=a)a', '(?!a)a', '(?<n>a)', '(?i)a', '\\ba', '\\p{L}', '\\u0041', '\\x41', 'a^b', 'a$b', 'a'.repeat(201), 'a{1001}'];
const pattern = fc.oneof(
  fc.tuple(fc.boolean(), fc.array(fc.tuple(fc.constantFrom(...ATOMS), fc.constantFrom(...QUANT)), { minLength: 1, maxLength: 3 }), fc.boolean()).map(([s, parts, e]) => `${s ? '^' : ''}${parts.map(([a, q]) => a + q).join('')}${e ? '$' : ''}`),
  fc.constantFrom(...REFUSED_PATTERNS),
);
const base = { id: 'c', required: true };

const columnCheck: fc.Arbitrary<Record<string, unknown>> = fc.oneof(
  fc.array(fc.constantFrom(...COLUMNS), { minLength: 1, maxLength: 3 }).map((columns) => ({ ...base, type: 'csv_columns_exact', columns })),
  fc.record({ min: fc.integer({ min: 0, max: 7 }), max: fc.integer({ min: 0, max: 7 }) }).map((r) => ({ ...base, type: 'row_count_range', ...r })),
  fc.array(column, { minLength: 1, maxLength: 3 }).map((columns) => ({ ...base, type: 'unique_key', columns })),
  fc.record({ column, maxBps: bps }).map((r) => ({ ...base, type: 'null_rate_max', ...r })),
  fc.record({ column, pattern, minBps: bps }).map((r) => ({ ...base, type: 'regex_match_rate_min', ...r })),
  column.map((c) => ({ ...base, type: 'iso8601_date_column', column: c })),
  fc.constantFrom<Record<string, unknown>>({ ...base, type: 'run_script', code: 'x' }, { ...base, type: 'CSV_COLUMNS_EXACT', columns: ['a'] }),
);

const HIDDEN_CHARS = ['a', ' ', '​', '‌', '­', '‮', '⁦', '؜', '️', '᠎', '᠋', '\u{E0041}', '\u{E0100}', '\u{1D173}', '﻿', 'ㅤ', '⁠'];
const hiddenCase = fc
  .record({
    text: fc.array(fc.constantFrom(...HIDDEN_CHARS), { maxLength: 12 }).map((xs) => `a\n${xs.join('')}\n`),
    max: fc.oneof(
      fc.dictionary(fc.constantFrom('tag', 'bidi', 'variationSelector', 'otherIgnorable', 'total'), fc.integer({ min: 0, max: 4 }), { minKeys: 1 }),
      fc.constantFrom<unknown>({}, { tags: 0 }, { tag: -1 }, { total: 0.5 }, { bidi: '0' }),
    ),
  })
  .map(({ text, max }) => ({ check: { id: 'hid', required: true, type: 'hidden_characters_max', max } as Record<string, unknown>, mime: 'text/csv' as MimeType, text }));

const ENTRIES = fc.oneof(fc.integer({ min: -5, max: 5 }), fc.integer({ min: -5, max: 5 }), fc.constantFrom<unknown>(1.5, '3', null, 2 ** 53, -(2 ** 53), Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER, true));
const ARRAY = fc.oneof(fc.array(fc.integer({ min: -5, max: 5 }), { maxLength: 6 }), fc.array(ENTRIES, { maxLength: 6 }), fc.constantFrom<unknown>(3, 'x', {}, null));
const POINTERS = ['/a', '/b', '/c', '/x', '/n/a', '', 'a', '/a~2', '/a~1b', `/${'p'.repeat(512)}`];
const SERIES = fc.oneof(
  fc.constantFrom(...POINTERS).map((pointer) => ({ pointer })),
  fc.constantFrom('a', 'b', 'c', 'x', 'p'.repeat(129)).map((name) => ({ column: name })),
  fc.constantFrom<unknown>({ pointer: '/a', column: 'a' }, {}, { pointer: 5 }, { column: 5 }, '/a'),
);
const seriesDelivery = fc.oneof(
  fc.record({ a: ARRAY, b: ARRAY, c: ARRAY, n: fc.record({ a: ARRAY }), 'a/b': ARRAY }).map((doc) => ({ mime: 'application/json' as MimeType, text: JSON.stringify(doc) })),
  fc
    .array(fc.tuple(fc.constantFrom('0', '1', '2', '-3', '05', '1.0', '', 'x', '+4', '9007199254740993'), fc.constantFrom('0', '4', '-1', '2')), { maxLength: 6 })
    .chain((rows) => fc.constantFrom('a,b', 'a,a', 'b,c').map((h) => ({ mime: 'text/csv' as MimeType, text: [h, ...rows.map((r) => r.join(','))].join('\n') }))),
  fc.array(fc.record({ a: ENTRIES, b: ENTRIES }), { maxLength: 6 }).map((rows) => ({ mime: 'application/json' as MimeType, text: JSON.stringify(rows) })),
  fc.constant({ mime: 'application/json' as MimeType, text: 'not json' }),
);
const step = fc.oneof(fc.integer({ min: 0, max: 4 }), fc.constantFrom<unknown>(undefined, undefined, -1, 0.5, '2', 2 ** 53, Number.MAX_SAFE_INTEGER));
const extra = fc.constantFrom<Record<string, unknown>>({}, {}, {}, {}, { strict: true });
const seriesCheck: fc.Arbitrary<Record<string, unknown>> = fc.oneof(
  fc.record({ series: fc.array(SERIES, { minLength: 0, maxLength: 4 }), extra }).map(({ series, extra: x }) => ({ id: 'lengths', type: 'equal_lengths', required: true, series, ...x })),
  fc.record({ series: SERIES, minStep: step, maxStep: step, extra }).map(({ series, minStep, maxStep, extra: x }) => ({ id: 'time', type: 'monotonic_column', required: true, series, ...(minStep === undefined ? {} : { minStep }), ...(maxStep === undefined ? {} : { maxStep }), ...x })),
  fc
    .record({
      series: fc.array(SERIES, { minLength: 0, maxLength: 3 }),
      waypoints: fc.oneof(fc.array(fc.array(fc.integer({ min: -5, max: 5 }), { minLength: 0, maxLength: 3 }), { minLength: 0, maxLength: 4 }), fc.constantFrom<unknown>([[1.5]], [['1']], {}, [[Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER]])),
      tolerance: fc.oneof(fc.integer({ min: 0, max: 3 }), fc.constantFrom<unknown>(-1, 0.5, '1', 2 ** 53, Number.MAX_SAFE_INTEGER)),
      extra,
    })
    .map(({ extra: x, ...r }) => ({ id: 'waypoints', type: 'passes_through', required: true, ...r, ...x })),
);

const columnValid = fc
  .record({
    rows: fc.array(fc.tuple(fc.constantFrom('2024-02-29', '2023-02-28', '2024-01-02T03:04:05Z', '2024-12-31', '', '2023-02-29'), fc.constantFrom('1', '2', '3', '12', '7', '', 'x')), { maxLength: 6 }),
    json: fc.boolean(),
    check: fc.oneof(
      fc.constantFrom<Obj>({ type: 'csv_columns_exact', columns: ['a', 'b'] }, { type: 'csv_columns_exact', columns: ['a', 'b'] }, { type: 'csv_columns_exact', columns: ['b', 'a'] }, { type: 'csv_columns_exact', columns: ['a'] }),
      fc.constantFrom<Obj>({ type: 'iso8601_date_column', column: 'a' }, { type: 'unique_key', columns: ['a'] }, { type: 'unique_key', columns: ['b'] }, { type: 'unique_key', columns: ['a', 'b'] }),
      fc.record({ column: fc.constantFrom('a', 'b'), maxBps: fc.constantFrom(0, 2500, 5000, 10_000) }).map((r) => ({ type: 'null_rate_max', ...r })),
      fc.record({ pattern: fc.constantFrom('\\d', '\\d+', '[0-9]{1,2}', '1|2|3', '[0-9]'), minBps: fc.constantFrom(0, 5000, 6667, 8000, 10_000) }).map((r) => ({ type: 'regex_match_rate_min', column: 'b', ...r })),
      fc.record({ min: fc.integer({ min: 0, max: 6 }), max: fc.integer({ min: 0, max: 6 }) }).map((r) => ({ type: 'row_count_range', min: Math.min(r.min, r.max), max: Math.max(r.min, r.max) })),
    ),
  })
  .map(({ rows, json, check }) => ({
    check: { ...base, ...check } as Obj,
    mime: (json ? 'application/json' : 'text/csv') as MimeType,
    text: json ? JSON.stringify(rows.map(([a, b]) => ({ a, b }))) : ['a,b', ...rows.map((r) => r.join(','))].join('\n'),
  }));

const values = (n: number) =>
  fc.oneof(
    fc.array(fc.integer({ min: -4, max: 4 }), { minLength: n, maxLength: n }),
    fc.array(fc.integer({ min: 0, max: 3 }), { minLength: n, maxLength: n }).map((ds) => ds.reduce<number[]>((acc, d) => [...acc, (acc.at(-1) ?? 0) + d], [])),
  );
const seriesValid = fc
  .integer({ min: 0, max: 6 })
  .chain((n) =>
    fc.record({
      cols: fc.tuple(values(n), values(n), values(n)),
      skew: fc.constantFrom(false, false, false, true),
      form: fc.constantFrom('pointer', 'pointer', 'csv', 'json-table'),
      kind: fc.constantFrom('equal_lengths', 'monotonic_column', 'passes_through'),
      minStep: fc.option(fc.integer({ min: 0, max: 3 }), { nil: undefined }),
      maxStep: fc.option(fc.integer({ min: 0, max: 4 }), { nil: undefined }),
      axes: fc.integer({ min: 1, max: 3 }),
      picks: fc.array(fc.nat(), { minLength: 1, maxLength: 4 }),
      jitter: fc.array(fc.integer({ min: -2, max: 2 }), { minLength: 12, maxLength: 12 }),
      tolerance: fc.integer({ min: 0, max: 2 }),
    }),
  )
  .map(({ cols, skew, form, kind, minStep, maxStep, axes, picks, jitter, tolerance }) => {
    const names = ['a', 'b', 'c'];
    const n = cols[0].length;
    const shape = kind === 'equal_lengths' ? 'pointer' : form;
    const data = shape === 'pointer' && skew ? [cols[0], cols[1], [...cols[2], 0]] : cols;
    const text =
      shape === 'pointer'
        ? JSON.stringify(Object.fromEntries(names.map((k, i) => [k, data[i]])))
        : shape === 'csv'
          ? ['a,b,c', ...Array.from({ length: n }, (_, r) => cols.map((c) => c[r]).join(','))].join('\n')
          : JSON.stringify(Array.from({ length: n }, (_, r) => Object.fromEntries(names.map((k, i) => [k, cols[i]![r]]))));
    const mime: MimeType = shape === 'csv' ? 'text/csv' : 'application/json';
    const ref = (k: string) => (shape === 'pointer' ? { pointer: `/${k}` } : { column: k });
    const used = names.slice(0, kind === 'equal_lengths' ? Math.max(2, axes) : axes).concat(skew && kind !== 'monotonic_column' && axes < 3 ? ['c'] : []);
    if (kind === 'equal_lengths') return { check: { id: 'lengths', type: 'equal_lengths', required: true, series: used.map(ref) } as Obj, mime, text };
    if (kind === 'monotonic_column') {
      const [lo, hi] = minStep !== undefined && maxStep !== undefined && minStep > maxStep ? [maxStep, minStep] : [minStep, maxStep];
      return { check: { id: 'time', type: 'monotonic_column', required: true, series: ref(skew ? 'c' : 'a'), ...(lo === undefined ? {} : { minStep: lo }), ...(hi === undefined ? {} : { maxStep: hi }) } as Obj, mime, text };
    }
    const idx = used.map((k) => names.indexOf(k));
    const rows = n ? [...picks.map((p) => p % n)].sort((x, y) => x - y) : [0];
    const waypoints = rows.map((r, k) => idx.map((i, s) => (n ? data[i]![r]! : 0) + jitter[(k * 3 + s) % 12]!));
    return { check: { id: 'waypoints', type: 'passes_through', required: true, series: used.map(ref), waypoints, tolerance } as Obj, mime, text };
  });

const referenceCase = fc
  .record({
    delivery: table,
    refs: fc.record({ csv: csvTable, json: jsonTable }),
    key: column,
    minBps: bps,
    store: fc.constantFrom('same', 'same', 'same', 'copy', 'copy', 'missing', 'other-bytes', 'tags', 'not-utf8'),
  })
  .map(({ delivery, refs, key, minBps, store }) => {
    const ref = store === 'copy' ? delivery : delivery.mime === 'text/csv' ? refs.csv : refs.json;
    const bytes = store === 'tags' ? utf8(`${ref.text}\u{E0041}`) : store === 'not-utf8' ? new Uint8Array([0xff, 0xfe]) : utf8(ref.text);
    const hash = sha(bytes);
    const references = new Map<string, Uint8Array>(store === 'missing' ? [] : [[hash, store === 'other-bytes' ? utf8(`${ref.text} `) : bytes]]);
    return { check: { ...base, type: 'reference_row_match_min', reference: { uri: 'file:///ref', sha256: hash }, keyColumn: key, minBps } as Record<string, unknown>, mime: delivery.mime, text: delivery.text, references };
  });

const one = (check: Record<string, unknown>, mime: MimeType, text: string, references: ReadonlyMap<string, Uint8Array> = new Map()) => {
  const c: Case = { checks: [check], mime, text, references, budget: CHECK_BUDGET };
  return { got: run(c), c };
};
const law = (name: string, arb: fc.Arbitrary<{ check: Record<string, unknown>; mime: MimeType; text: string; references?: ReadonlyMap<string, Uint8Array> }>, runs = 400) =>
  it(name, () => {
    fc.assert(
      fc.property(arb, ({ check, mime, text, references }) => {
        const { got, c } = one(check, mime, text, references);
        const want = decide(check, c);
        if (!want || NOT_MODELLED.test(got.outcomes[0]!.detail ?? '')) return;
        agrees(got.outcomes[0]!, want, got.spent);
      }),
      { seed: 1096, numRuns: runs },
    );
  });

describe('checks.generated: on generated checks and deliveries, hostile and malformed ones included, production gives the model\'s answer', () => {
  law('column checks fitted to the delivered columns', columnValid, 1500);
  law('column checks on CSV and JSON tables',fc.record({ check: columnCheck, delivery: table }).map(({ check, delivery }) => ({ check, ...delivery })), 1500);
  law(
    'null_rate_max on one generated cell of blanks, format characters, surrogates and words',
    fc
      .array(fc.constantFrom(' ', '\t', ' ', '​', '⠀', '️', 'ﾠ', '\u{E0100}', '\uD800', '\uDBFF', '\uDC00', '\u{1F600}', 'a', 'N', 'n', '/', 'A', '-', '?', 'null', 'nan', 'l'), { maxLength: 10 })
      .map((xs) => ({ check: { ...base, type: 'null_rate_max', column: 'v', maxBps: 0 }, mime: 'text/csv' as MimeType, text: `v\n"${xs.join('')}"\n` })),
    3000,
  );
  law('reference_row_match_min against a reference file', referenceCase, 600);
  law('hidden_characters_max per class', hiddenCase, 400);
  law('equal_lengths, monotonic_column and passes_through on well-formed checks, with their failure lines and work units', seriesValid, 3000);
  law('equal_lengths, monotonic_column and passes_through on malformed checks and hostile deliveries', fc.record({ check: seriesCheck, delivery: seriesDelivery }).map(({ check, delivery }) => ({ check, ...delivery })), 1500);
  law(
    'json_schema refuses every keyword outside the subset',
    fc.constantFrom('contains', 'if', '$ref', '$defs', 'format', 'patternProperties', 'prefixItems', 'propertyNames', 'multipleOf', 'dependentRequired', 'x-custom').map((k) => ({ check: { ...base, type: 'json_schema', schema: { type: 'object', [k]: {} } }, mime: 'application/json' as MimeType, text: '{}' })),
    20,
  );
  law(
    'signature_valid refuses a malformed check',
    fc
      .record({
        name: fc.constantFrom(...[...vectors.keys()].filter((n) => vectors.get(n)!.expect.outcome !== 'refused')),
        edit: fc.constantFrom<[string, unknown]>(['alg', 'rsa'], ['id', 'Bad Id'], ['required', 1], ['extra', 1], ['publicKey.format', 'pem'], ['publicKey.spkiSha256', 'sha256:AB'], ['message.encoding', 'hex'], ['signature.encoding', 'base64url'], ['signature.format', 'p1363'], ['message.pointer', 'x'], ['message.jsonEquals', 7], ['publicKey', {}]),
      })
      .map(({ name, edit: [path, value] }) => {
        const check = structuredClone(vectors.get(name)!.check);
        const [head, leaf] = path.split('.');
        if (leaf === undefined) check[head!] = value;
        else (check[head!] as Record<string, unknown>)[leaf] = value;
        return { check, mime: 'application/json' as MimeType, text: vectors.get(name)!.delivery };
      }),
    150,
  );
});

describe('checks.csv-reading: the CSV reader agrees with a character-by-character reading of RFC 4180', () => {
  it('on random text over the characters that matter (property)', () => {
    fc.assert(
      fc.property(fc.string({ unit: fc.constantFrom('a', 'b', ',', '"', '\n', '\r', ' '), maxLength: 30 }), (t) => {
        const r = readCsv(t);
        const want = r ? { ok: true, value: { header: r[0], rows: r.length - 1, cells: r.slice(1).flat().map((v) => (v === '' ? null : v)) } } : { ok: false };
        const got = parseCsv(t);
        expect(got.ok ? got : { ok: false }).toEqual(want);
      }),
      { seed: 41, numRuns: 20_000 },
    );
  });
});

describe('checks.signature-tamper: changing one byte a passing vector signs, or its key, makes it fail', () => {
  const good = [...vectors.values()].filter((v) => v.expect.outcome === 'pass');
  it('for every passing vector and a generated byte (property)', () => {
    fc.assert(
      fc.property(fc.constantFrom(...good), fc.constantFrom('signature', 'message', 'publicKey'), fc.nat(), fc.integer({ min: 1, max: 255 }), (v, field, at, x) => {
        const doc = JSON.parse(v.delivery) as Record<string, unknown>;
        const pointer = ((v.check[field] as Record<string, unknown>).pointer as string).slice(1);
        const value = doc[pointer] as string;
        const i = at % value.length;
        doc[pointer] = value.slice(0, i) + String.fromCharCode((value.charCodeAt(i) ^ x) & 0x7f || 0x41) + value.slice(i + 1);
        if (doc[pointer] === value) return;
        expect(one(v.check, 'application/json', JSON.stringify(doc)).got.outcomes[0]!.passed).toBe(false);
      }),
      { seed: 1096, numRuns: 300 },
    );
  });
});

describe('checks.budget: every run fits its work budget, and a smaller budget only makes it inconclusive', () => {
  const arb = fc.oneof(
    fc.record({ check: columnCheck, delivery: table }).map(({ check, delivery }) => ({ check, ...delivery, references: new Map<string, Uint8Array>() })),
    fc.record({ check: seriesCheck, delivery: seriesDelivery }).map(({ check, delivery }) => ({ check, ...delivery, references: new Map<string, Uint8Array>() })),
    seriesValid.map((s) => ({ ...s, references: new Map<string, Uint8Array>() })),
    referenceCase,
    hiddenCase.map((h) => ({ ...h, references: new Map<string, Uint8Array>() })),
  );
  it('the same outcome at exactly the work spent, and inconclusive one unit short (property)', () => {
    fc.assert(
      fc.property(arb, ({ check, mime, text, references }) => {
        const c: Case = { checks: [check], mime, text, references, budget: CHECK_BUDGET };
        const full = run(c);
        expect(run(c)).toEqual(full);
        expect(run({ ...c, budget: full.spent })).toEqual(full);
        if (full.spent === 0) return;
        const short = run({ ...c, budget: full.spent - 1 });
        expect(short.inconclusive).toEqual([full.outcomes[0]!.checkId]);
        expect(short.outcomes[0]).toEqual({ ...full.outcomes[0], passed: false, detail: 'inconclusive: the check work budget for this delivery ran out' });
      }),
      { seed: 1096, numRuns: 600 },
    );
  });
});

describe('checks.one-run: checks in one run give their own answers, in declaration order, with each id kept unique', () => {
  it('on generated lists of column checks (property)', () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(columnCheck, fc.constantFrom('c', 'c-2', 'd'), fc.boolean()), { minLength: 1, maxLength: 4 }), table, (items, delivery) => {
        const checks = items.map(([c, id, required]) => ({ ...c, id, required }));
        const together = run({ checks, ...delivery, references: new Map(), budget: CHECK_BUDGET }).outcomes;
        const ids = together.map((o) => o.checkId);
        expect(new Set(ids).size).toBe(ids.length);
        for (const [i, c] of checks.entries()) {
          const alone = run({ checks: [c], ...delivery, references: new Map(), budget: CHECK_BUDGET }).outcomes[0]!;
          expect({ ...together[i], checkId: c.id }).toEqual({ ...alone, checkId: c.id });
          if (!checks.slice(0, i).some((p) => p.id === c.id)) expect(together[i]!.checkId).toBe(c.id);
        }
      }),
      { seed: 1096, numRuns: 300 },
    );
  });
});

describe('checks.annotations: annotation keywords never change a json_schema outcome', () => {
  it('on generated schemas and values (property)', () => {
    const leaf = fc.constantFrom<Record<string, unknown>>({ type: 'integer' }, { type: 'string', minLength: 2 }, { enum: [1, 'a'] }, { const: 1 }, { minimum: 0, maximum: 3 }, { pattern: '^a' }, { type: 'array', uniqueItems: true }, {});
    const value = fc.constantFrom<unknown>(0, 1, 2.5, 'a', 'ab', 'b', [1, 1], [1, 2], null, { a: 1 });
    fc.assert(
      fc.property(leaf, value, fc.subarray(ANNOTATIONS, { minLength: 1 }), (schema, v, keys) => {
        const plain = one({ ...base, type: 'json_schema', schema }, 'application/json', JSON.stringify(v)).got;
        const noted = one({ ...base, type: 'json_schema', schema: { ...schema, ...Object.fromEntries(keys.map((k) => [k, k === 'examples' ? [] : 'x'])) } }, 'application/json', JSON.stringify(v)).got;
        expect(noted.outcomes).toEqual(plain.outcomes);
      }),
      { seed: 1096, numRuns: 200 },
    );
  });
});
