import { err, ok, type MimeType, type Result } from '@holdback/core';
import { sha256 } from '@holdback/core/crypto';
import { decodeJsonEscapes, type HiddenCounts } from '../hidden.js';
import { JUDGED_MAX_PLAINTEXT_BYTES } from '../intake.js';
import { hasUnexplainedTagChars } from '../normalize.js';
import type { JudgmentCheck } from '../terms.js';
import type { UntrustedData } from '../untrusted.js';
import { chargeChars, codePoints, MAX_CANONICAL_DEPTH, SET_UNITS, TooDeep } from './cost.js';
import { countHiddenCharacters } from './hidden-count.js';
import { isIso8601 } from './iso8601.js';
import { compileJsonSchema, type Validator } from './json-schema.js';
import { BudgetExhausted, compileSafeRegex, countsAsMatch, MAX_SUBJECT_CHARS, StepBudget, SubjectTooLong, type SafeRegex } from './safe-regex.js';
import { evaluateSignatureValid, exactNumbers, jsonDelivery, NUMBER_TOO_LARGE, unread, validateSignatureCheck, type ParsedDelivery } from './signature-valid.js';
import { evaluateEqualLengths, validateEqualLengths } from './equal-lengths.js';
import { evaluateMonotonicColumn, validateMonotonicColumn } from './monotonic-column.js';
import { evaluateFilesPresent, validateFilesPresent, type FilesResult } from '../files.js';
import { evaluatePassesThrough, validatePassesThrough } from './passes-through.js';
import { cellAt, cellText, isNonScalar, jsonTable, toTable, type Cell, type Table } from './table.js';

export { countHiddenCharacters } from './hidden-count.js';

export type CheckType = JudgmentCheck['type'];

export interface CheckOutcome {
  checkId: string;
  required: boolean;
  passed: boolean;
  detail?: string;
}

export interface CheckInput {
  data: UntrustedData;
  mime: MimeType;
  references?: ReadonlyMap<string, Uint8Array>;
  files?: ReadonlyMap<string, FilesResult>;
}

export interface CheckRun {
  outcomes: CheckOutcome[];
  inconclusive: string[];
}

const REGISTRY = {
  csv_columns_exact: true,
  row_count_range: true,
  unique_key: true,
  null_rate_max: true,
  regex_match_rate_min: true,
  iso8601_date_column: true,
  json_schema: true,
  reference_row_match_min: true,
  hidden_characters_max: true,
  signature_valid: true,
  passes_through: true,
  monotonic_column: true,
  equal_lengths: true,
  files_present: true,
} as const satisfies Record<CheckType, true>;
export const CHECK_TYPES: ReadonlySet<CheckType> = new Set(Object.keys(REGISTRY) as CheckType[]);

const COMPARES_NUMBERS: ReadonlySet<CheckType> = new Set(['unique_key', 'regex_match_rate_min', 'reference_row_match_min']);

export const CHECK_BUDGET = 50_000_000;
const ISO_CELL_UNITS = 2;
const REFERENCE_BYTES_PER_UNIT = 4;

export const NULL_TOKENS: ReadonlySet<string> = new Set(['null', 'nil', 'n/a', 'nan', 'undefined', '-', '--', '?']);
const BLANK_CHAR = /[\s\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2800\u3164\uFE00-\uFE0F\uFFA0\u{E0100}-\u{E01EF}]/u;

const ASCII_BLANK = (cp: number) => cp === 0x20 || (cp >= 0x09 && cp <= 0x0d);
const isBlank = (cp: number) => (cp < 0x80 ? ASCII_BLANK(cp) : BLANK_CHAR.test(String.fromCodePoint(cp)));

export function isNullish(c: Cell, budget?: StepBudget): boolean {
  if (c === null || isNonScalar(c)) return true;
  let start = 0;
  let end = c.length;
  while (start < end) {
    budget?.spend(1);
    const cp = c.codePointAt(start)!;
    if (!isBlank(cp)) break;
    start += cp > 0xffff ? 2 : 1;
  }
  while (end > start) {
    budget?.spend(1);
    const lo = c.charCodeAt(end - 1);
    const hi = end - 2 >= start ? c.charCodeAt(end - 2) : 0;
    const at = lo >= 0xdc00 && lo <= 0xdfff && hi >= 0xd800 && hi <= 0xdbff ? end - 2 : end - 1;
    if (!isBlank(c.codePointAt(at)!)) break;
    end = at;
  }
  if (start === end) return true;
  if (end - start > 32) return false;
  const core = c.slice(start, end);
  return codePoints(core) <= 16 && NULL_TOKENS.has(core.toLowerCase());
}

const DETAIL_MAX = 300;
function cap(s: string): string {
  if (s.length <= DETAIL_MAX) return s;
  let end = DETAIL_MAX - 3;
  const last = s.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${s.slice(0, end)}...`;
}
const pct = (count: number, total: number) => (total ? `${count}/${total}` : '0/0');
const bps = (b: number) => `${b} bps`;
const isBps = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= 10_000;
const isCount = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const HIDDEN_KEYS = ['tag', 'bidi', 'variationSelector', 'otherIgnorable', 'total'] as const;

type Prepared = { error: string } | { error?: undefined; regex?: SafeRegex; schema?: Validator };

function prepare(check: JudgmentCheck): Prepared {
  const type: string = check.type;
  if (!CHECK_TYPES.has(type as CheckType)) return { error: `unknown check type ${type.slice(0, 40)}` };
  const reason = (error: string | undefined): Prepared => (error === undefined ? {} : { error });
  switch (check.type) {
    case 'row_count_range':
      return reason(check.min > check.max ? 'min is greater than max' : undefined);
    case 'null_rate_max':
      return reason(isBps(check.maxBps) ? undefined : 'maxBps must be an integer 0..10000');
    case 'reference_row_match_min':
      return reason(isBps(check.minBps) ? undefined : 'minBps must be an integer 0..10000');
    case 'regex_match_rate_min': {
      if (!isBps(check.minBps)) return { error: 'minBps must be an integer 0..10000' };
      const r = compileSafeRegex(check.pattern);
      return r.ok ? { regex: r.value } : { error: `pattern refused: ${r.error}` };
    }
    case 'hidden_characters_max': {
      const keys = Object.keys(check.max ?? {});
      if (keys.length === 0) return { error: 'max must name at least one class' };
      for (const k of keys) {
        if (!(HIDDEN_KEYS as readonly string[]).includes(k)) return { error: `unknown hidden-character class ${k.slice(0, 40)}` };
        if (!isCount((check.max as Record<string, unknown>)[k])) return { error: `max.${k} must be a non-negative integer` };
      }
      return {};
    }
    case 'json_schema': {
      const r = compileJsonSchema(check.schema);
      return r.ok ? { schema: r.value } : { error: `schema refused: ${r.error}` };
    }
    case 'signature_valid':
      return reason(validateSignatureCheck(check));
    case 'passes_through':
      return reason(validatePassesThrough(check));
    case 'monotonic_column':
      return reason(validateMonotonicColumn(check));
    case 'equal_lengths':
      return reason(validateEqualLengths(check));
    case 'files_present':
      return reason(validateFilesPresent(check));
    default:
      return {};
  }
}

export function validateCheck(check: JudgmentCheck): string | undefined {
  return prepare(check).error;
}

type Indexed = Table & { index: Map<string, number>; repeated: Set<string> };

function indexed(t: Table, budget: StepBudget): Indexed {
  const index = new Map<string, number>();
  const repeated = new Set<string>();
  for (const [i, c] of t.columns.entries()) {
    budget.spend(1);
    if (index.has(c)) repeated.add(c);
    else index.set(c, i);
  }
  return { ...t, index, repeated };
}

const twice = (name: string) => `column ${name} appears more than once`;

function column(t: Indexed, name: string, budget: StepBudget): number | string {
  budget.spend(1);
  if (t.repeated.has(name)) return twice(name);
  return t.index.get(name) ?? `column ${name} not found`;
}

function list(items: readonly string[]): string {
  let out = '';
  for (const [i, item] of items.entries()) {
    out += i === 0 ? item : `, ${item}`;
    if (out.length > DETAIL_MAX) break;
  }
  return out;
}

type Outcome = { passed: boolean; detail?: string };
const pass = (detail?: string): Outcome => (detail === undefined ? { passed: true } : { passed: true, detail });
const fail = (detail: string): Outcome => ({ passed: false, detail });

function hiddenText(input: CheckInput): string {
  const text = input.data.reveal();
  return input.mime === 'application/json' && text.includes('\\u') ? decodeJsonEscapes(text) : text;
}

interface Run {
  input: CheckInput;
  budget: StepBudget;
  table(): Result<Indexed, string>;
  values(): Result<Indexed, string>;
  json(): ParsedDelivery;
  exact(): ParsedDelivery;
  hidden(): HiddenCounts;
  reference(sha: string, bytes: Uint8Array): Result<Indexed, string>;
}

function once<T>(f: () => T): () => T {
  let done: { value: T } | undefined;
  return () => {
    done ??= { value: f() };
    return done.value;
  };
}

function newRun(input: CheckInput, budget: StepBudget, checks: readonly JudgmentCheck[]): Run {
  const json = once((): ParsedDelivery => jsonDelivery(input.data.reveal()));
  const exact = once((): ParsedDelivery => exactNumbers(json()));
  const table = once((): Result<Indexed, string> => {
    try {
      let t: Result<Table, string>;
      if (input.mime === 'application/json') {
        const doc = json();
        t = doc.ok ? jsonTable(doc.value, budget) : err(unread(doc, 'deliverable is not valid JSON'));
      } else t = toTable(input.data.reveal(), input.mime, budget);
      return t.ok ? ok(indexed(t.value, budget)) : t;
    } catch (e) {
      if (e instanceof BudgetExhausted) throw e;
      return err('deliverable could not be read as a table');
    }
  });
  const tooLarge = once((): boolean => {
    if (input.mime !== 'application/json') return false;
    const doc = exact();
    return !doc.ok && doc.tooLarge === true;
  });
  const values = (): Result<Indexed, string> => (tooLarge() ? err(NUMBER_TOO_LARGE) : table());
  const hidden = once((): HiddenCounts => {
    chargeChars(budget, input.data.reveal().length);
    const counts = countHiddenCharacters(hiddenText(input));
    budget.spend(counts.total);
    return counts;
  });
  const uses = new Map<string, number>();
  for (const c of checks) if (c.type === 'reference_row_match_min') uses.set(c.reference.sha256, (uses.get(c.reference.sha256) ?? 0) + 1);
  const references = new Map<string, () => Result<Indexed, string>>();
  const reference = (sha: string, bytes: Uint8Array) => {
    const left = (uses.get(sha) ?? 1) - 1;
    uses.set(sha, left);
    let f = references.get(sha);
    if (!f) {
      f = once(() => readReference(sha, bytes, input.mime, budget));
      references.set(sha, f);
    }
    const r = f();
    if (left <= 0) references.delete(sha);
    return r;
  };
  return { input, budget, table, values, json, exact, hidden, reference };
}

function readReference(sha: string, bytes: Uint8Array, mime: MimeType, budget: StepBudget): Result<Indexed, string> {
  if (bytes.length > JUDGED_MAX_PLAINTEXT_BYTES) return err(`reference is ${bytes.length} bytes; judgment reads at most ${JUDGED_MAX_PLAINTEXT_BYTES} (the judged-intake limit)`);
  budget.spend(Math.ceil(bytes.length / REFERENCE_BYTES_PER_UNIT));
  if (sha256(bytes) !== sha) return err('reference bytes do not match the committed hash');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return err('reference is not valid UTF-8');
  }
  if (hasUnexplainedTagChars(text)) return err('reference contains Unicode tag characters');
  const rr = toTable(text, mime, budget, 'reference file');
  return rr.ok ? ok(indexed(rr.value, budget)) : err(`reference: ${rr.error}`);
}

function keyOf(c: Cell, budget: StepBudget): string {
  const k = JSON.stringify(c);
  budget.spend(1);
  chargeChars(budget, k.length);
  return k;
}

function evaluate(check: JudgmentCheck, prepared: Prepared, run: Run): Outcome {
  if (prepared.error !== undefined) return fail(`check invalid: ${prepared.error}`);
  const { input, budget } = run;
  if (check.type === 'json_schema') {
    const doc = run.exact();
    if (!doc.ok) return fail(unread(doc, 'deliverable is not valid JSON'));
    const e = prepared.schema!(doc.value, budget);
    return e === undefined ? pass() : fail(`schema: ${e}`);
  }
  if (check.type === 'signature_valid') return evaluateSignatureValid(check, run, budget);
  if (check.type === 'passes_through') return evaluatePassesThrough(check, run, budget);
  if (check.type === 'monotonic_column') return evaluateMonotonicColumn(check, run, budget);
  if (check.type === 'equal_lengths') return evaluateEqualLengths(check, run, budget);
  if (check.type === 'files_present') return evaluateFilesPresent(check, input.files);
  if (check.type === 'hidden_characters_max') {
    budget.spend(1);
    const counts = run.hidden();
    const over = HIDDEN_KEYS.filter((k) => check.max[k] !== undefined && counts[k] > check.max[k]!);
    const summary = HIDDEN_KEYS.map((k) => `${k} ${counts[k]}`).join(', ');
    return over.length ? fail(`over the limit for ${over.join(', ')} (${summary})`) : pass(summary);
  }
  if (check.type === 'csv_columns_exact' && input.mime !== 'text/csv') return fail(`csv_columns_exact needs a text/csv deliverable, not ${input.mime}`);
  const tr = COMPARES_NUMBERS.has(check.type) ? run.values() : run.table();
  if (!tr.ok) return fail(tr.error);
  const t = tr.value;
  switch (check.type) {
    case 'csv_columns_exact': {
      const n = t.columns.length === check.columns.length ? check.columns.length : 0;
      budget.spend(n + 1);
      const same = n === check.columns.length && t.columns.every((c, i) => c === check.columns[i]);
      return same ? pass() : fail(`columns are [${list(t.columns)}]; expected [${list(check.columns)}]`);
    }
    case 'row_count_range': {
      const n = t.rows;
      return n >= check.min && n <= check.max ? pass(`${n} rows`) : fail(`${n} rows; expected ${check.min} to ${check.max}`);
    }
    case 'unique_key': {
      const named = check.columns.map((c) => column(t, c, budget));
      const missing = named.find((i) => typeof i === 'string');
      if (missing !== undefined) return fail(missing as string);
      const idx = [...new Set(named as number[])];
      const seen = new Set<string>();
      for (let r = 0; r < t.rows; r++) {
        const key = JSON.stringify(idx.map((i) => cellAt(t, r, i)));
        budget.spend(SET_UNITS);
        chargeChars(budget, key.length);
        if (seen.has(key)) return fail(`duplicate key at row ${r + 1}`);
        seen.add(key);
      }
      return pass();
    }
    case 'null_rate_max': {
      const i = column(t, check.column, budget);
      if (typeof i === 'string') return fail(i);
      let nulls = 0;
      for (let r = 0; r < t.rows; r++) {
        budget.spend(1);
        if (isNullish(cellAt(t, r, i), budget)) nulls++;
      }
      const ok = nulls * 10_000 <= check.maxBps * t.rows;
      return ok ? pass(`null ${pct(nulls, t.rows)}`) : fail(`null ${pct(nulls, t.rows)} exceeds ${bps(check.maxBps)}`);
    }
    case 'regex_match_rate_min': {
      const i = column(t, check.column, budget);
      if (typeof i === 'string') return fail(i);
      const re = prepared.regex!;
      let matches = 0;
      for (let r = 0; r < t.rows; r++) {
        budget.spend(1);
        const s = cellText(cellAt(t, r, i));
        if (s !== null && countsAsMatch(re, s, budget)) matches++;
      }
      const ok = t.rows === 0 || matches * 10_000 >= check.minBps * t.rows;
      return ok ? pass(`match ${pct(matches, t.rows)}`) : fail(`match ${pct(matches, t.rows)} below ${bps(check.minBps)}`);
    }
    case 'iso8601_date_column': {
      const i = column(t, check.column, budget);
      if (typeof i === 'string') return fail(i);
      for (let r = 0; r < t.rows; r++) {
        const c = cellAt(t, r, i);
        budget.spend(ISO_CELL_UNITS);
        if (c !== null && (isNonScalar(c) || !isIso8601(c))) return fail(`row ${r + 1} is not an ISO 8601 date`);
      }
      return pass();
    }
    case 'reference_row_match_min': {
      const bytes = input.references?.get(check.reference.sha256);
      if (!bytes) return fail('reference not available');
      const rr = run.reference(check.reference.sha256, bytes);
      if (!rr.ok) return fail(rr.error);
      const ref = rr.value;
      const rk = column(ref, check.keyColumn, budget);
      const dk = column(t, check.keyColumn, budget);
      if (typeof rk === 'string') return fail(`reference: ${rk}`);
      if (typeof dk === 'string') return fail(dk);
      const map = ref.columns.map((c) => {
        budget.spend(1);
        return t.index.get(c) ?? -1;
      });
      const inReference = ref.columns.find((c) => ref.repeated.has(c));
      if (inReference !== undefined) return fail(`reference: ${twice(inReference)}`);
      const inDelivery = ref.columns.find((c) => t.repeated.has(c));
      if (inDelivery !== undefined) return fail(twice(inDelivery));
      const byKey = new Map<string, number>();
      for (let r = 0; r < t.rows; r++) {
        const k = keyOf(cellAt(t, r, dk), budget);
        budget.spend(SET_UNITS);
        if (!byKey.has(k)) byKey.set(k, r);
      }
      let matched = 0;
      for (let r = 0; r < ref.rows; r++) {
        const k = keyOf(cellAt(ref, r, rk), budget);
        budget.spend(SET_UNITS);
        const d = byKey.get(k);
        if (d !== undefined && map.every((di, ri) => di >= 0 && keyOf(cellAt(t, d, di), budget) === keyOf(cellAt(ref, r, ri), budget))) matched++;
      }
      const ok = ref.rows === 0 || matched * 10_000 >= check.minBps * ref.rows;
      return ok ? pass(`reference match ${pct(matched, ref.rows)}`) : fail(`reference match ${pct(matched, ref.rows)} below ${bps(check.minBps)}`);
    }
  }
}

export function runChecks(checks: readonly JudgmentCheck[], input: CheckInput, budget = new StepBudget(CHECK_BUDGET)): CheckRun {
  const run = newRun(input, budget, checks);
  const inconclusive: string[] = [];
  const used = new Set<string>(checks.map((c) => c.id));
  const taken = new Set<string>();
  const uniqueId = (id: string): string => {
    if (!taken.has(id)) {
      taken.add(id);
      return id;
    }
    for (let n = 2; ; n++) {
      const tail = `-${n}`;
      const out = `${id.slice(0, 40 - tail.length)}${tail}`;
      if (!used.has(out) && !taken.has(out)) {
        taken.add(out);
        return out;
      }
    }
  };
  const outcomes = checks.map((check) => {
    const id = uniqueId(check.id);
    let o: Outcome;
    try {
      o = evaluate(check, prepare(check), run);
    } catch (e) {
      if (e instanceof BudgetExhausted) {
        inconclusive.push(id);
        o = fail('inconclusive: the check work budget for this delivery ran out');
      } else if (e instanceof TooDeep) {
        o = fail(`a value is nested deeper than ${MAX_CANONICAL_DEPTH} levels`);
      } else if (e instanceof SubjectTooLong) {
        o = fail(`a pattern met a string over ${MAX_SUBJECT_CHARS} code points`);
      } else {
        o = fail('check could not be evaluated on this input');
      }
    }
    const out: CheckOutcome = { checkId: id, required: check.required, passed: o.passed };
    if (o.detail !== undefined) out.detail = cap(o.detail);
    return out;
  });
  return { outcomes, inconclusive };
}

export function evaluateChecks(checks: readonly JudgmentCheck[], input: CheckInput, budget?: StepBudget): CheckOutcome[] {
  return runChecks(checks, input, budget).outcomes;
}
