import { readFileSync } from 'node:fs';
import { text } from 'node:stream/consumers';
import { JUDGED_MAX_PLAINTEXT_BYTES } from '@holdback/judgment';
import { isMain } from './entry.ts';
import { plain } from './plain.ts';
import { checkRefusal } from './refused-checks.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface Warning {
  kind: 'placeholder' | 'pattern' | 'check' | 'price' | 'size' | 'release';
  path: string;
  found: string;
  why: string;
}

export const BASE_UNITS = /^(0|[1-9][0-9]{0,77})$/;
export const LONGEST_PATTERN_CHARS = 200;
export const LONGEST_MATCHED_CHARS = 10_000;
const PLACEHOLDER = /(\\?)\{\{[^{}]*\}\}/g;
const PLACEHOLDER_ANYWHERE = /\{\{[^{}]*\}\}/;
const FILLABLE = /^\{\{[A-Za-z][A-Za-z0-9]*(\.length)?\}\}$/;
const MOST_LINES = 50;
const NOT_SCHEMAS = new Set(['const', 'enum', '$schema', 'title', 'description', '$comment', 'examples', 'default']);

const isRecord = (v: J): boolean => v !== null && typeof v === 'object' && !Array.isArray(v);
const quote = (s: string): string => JSON.stringify(s.length > 80 ? `${plain(s.slice(0, 80))}...` : plain(s));
const step = (path: string, key: string): string => {
  const next = /^[A-Za-z_$][A-Za-z0-9_$-]{0,63}$/.test(key) ? `.${key}` : `[${quote(key)}]`;
  return path === '' ? next.replace(/^\./, '') : `${path}${next}`;
};
const at = (path: string): string => path || '(the document)';
const shown = (v: J): string => (typeof v === 'string' ? `the text ${quote(v)}` : v === null ? 'null' : Array.isArray(v) ? 'a list' : typeof v === 'object' ? 'an object' : `the JSON ${typeof v} ${String(v)}`);

function placeholders(doc: J, isTemplate: boolean, out: Warning[]): void {
  const read = (text: string, path: string, inName: boolean): void => {
    for (const [found, escaped] of text.matchAll(PLACEHOLDER)) {
      if (isTemplate && !inName && FILLABLE.test(escaped ? found.slice(1) : found)) continue;
      const why = !isTemplate
        ? 'nothing fills it after signing: the terms bind this text as written, and a check that holds it compares the delivery with these characters'
        : inName
          ? 'the seller adapter fills values, never field names, so every offer keeps it as written'
          : 'the seller adapter fills only a name of letters and digits, with or without .length, so every offer keeps this one as written';
      out.push({ kind: 'placeholder', path: at(path), found: `${inName ? 'a field name with ' : ''}the placeholder ${quote(found)}`, why });
    }
  };
  const todo: Array<[J, string]> = [[doc, '']];
  while (todo.length > 0) {
    const [node, path] = todo.pop()!;
    if (typeof node === 'string') read(node, path, false);
    else if (node !== null && typeof node === 'object') {
      const children: Array<[J, string]> = [];
      for (const [k, v] of Object.entries(node)) {
        const child = Array.isArray(node) ? `${path}[${k}]` : step(path, k);
        if (!Array.isArray(node)) read(k, child, true);
        children.push([v, child]);
      }
      for (let i = children.length - 1; i >= 0; i--) todo.push(children[i]!);
    }
  }
}

function pattern(text: string, path: string, out: Warning[]): void {
  if (text.length <= LONGEST_PATTERN_CHARS) return;
  out.push({ kind: 'pattern', path, found: `a pattern of ${text.length} characters`, why: `Crow's checks refuse a pattern over ${LONGEST_PATTERN_CHARS} characters, so the check cannot pass a delivery` });
}

function schemaPatterns(schema: J, path: string, out: Warning[]): void {
  const todo: Array<[J, string]> = [[schema, path]];
  while (todo.length > 0) {
    const [node, here] = todo.pop()!;
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) todo.push([node[i], `${here}[${i}]`]);
    }
    if (!isRecord(node)) continue;
    if (typeof node.pattern === 'string') {
      pattern(node.pattern, step(here, 'pattern'), out);
      for (const bound of ['minLength', 'maxLength']) {
        if (typeof node[bound] === 'number' && node[bound] > LONGEST_MATCHED_CHARS) {
          out.push({ kind: 'pattern', path: step(here, bound), found: `${node[bound]} characters on a field that also has a pattern`, why: `Crow's pattern engine reads no string over ${LONGEST_MATCHED_CHARS} characters, and a check whose pattern meets a longer value fails, whatever the value holds` });
        }
      }
    }
    const children: Array<[J, string]> = [];
    for (const [k, v] of Object.entries(node)) {
      if (NOT_SCHEMAS.has(k)) continue;
      if (k === 'properties' && isRecord(v)) {
        for (const [name, field] of Object.entries(v as object)) children.push([field, step(step(here, k), name)]);
      } else children.push([v, step(here, k)]);
    }
    for (let i = children.length - 1; i >= 0; i--) todo.push(children[i]!);
  }
}

function checkPatterns(checks: J, path: string, out: Warning[], isTemplate: boolean): void {
  if (!Array.isArray(checks)) return;
  const ids = new Set<string>();
  checks.forEach((c: J, i) => {
    if (typeof c?.id === 'string') {
      if (ids.has(c.id)) out.push({ kind: 'check', path: `${path}[${i}].id`, found: `the check id ${quote(c.id)} is used again`, why: 'Crow refuses terms in which two checks share an id, so these cannot be signed' });
      ids.add(c.id);
    }
    const before = out.length;
    if (c?.type === 'regex_match_rate_min' && typeof c.pattern === 'string') pattern(c.pattern, `${path}[${i}].pattern`, out);
    if (c?.type === 'json_schema') schemaPatterns(c.schema, `${path}[${i}].schema`, out);
    if (out.length === before && !(isTemplate && PLACEHOLDER_ANYWHERE.test(JSON.stringify(c) ?? ''))) engine(c, `${path}[${i}]`, out);
  });
}

function engine(check: J, path: string, out: Warning[]): void {
  if (!isRecord(check) || typeof check.type !== 'string') return;
  const reason = checkRefusal(check);
  if (reason === undefined) return;
  const id = typeof check.id === 'string' ? `the check ${quote(check.id)}` : 'a check with no id';
  out.push({ kind: 'check', path, found: id, why: `Crow's checks refuse it (${plain(reason)}), so it cannot pass a delivery` });
}

function sizes(checks: J, path: string, out: Warning[]): void {
  if (!Array.isArray(checks)) return;
  const exact = checks.find((c: J) => c?.type === 'csv_columns_exact' && Array.isArray(c.columns));
  const columns = Math.max(1, exact ? exact.columns.length : 1);
  const per = columns === 1 ? 'a row takes at least 1 byte' : `a row of ${columns} columns takes at least ${columns} bytes`;
  const limit = `the ${JUDGED_MAX_PLAINTEXT_BYTES.toLocaleString('en-US')} bytes Crow's adjudicators judge (limits.maxJudgedPlaintextBytes)`;
  checks.forEach((c: J, i) => {
    if (c?.type === 'json_schema' && isRecord(c.schema)) {
      const { minItems, minLength } = c.schema;
      if (c.schema.type === 'array' && Number.isSafeInteger(minItems) && 2 * minItems + 1 > JUDGED_MAX_PLAINTEXT_BYTES) {
        out.push({ kind: 'size', path: `${path}[${i}].schema.minItems`, found: `at least ${minItems} items`, why: `an array of that many takes at least ${2 * minItems + 1} bytes, over ${limit}, and a larger delivery is rejected before any check runs` });
      }
      if (c.schema.type === 'string' && Number.isSafeInteger(minLength) && minLength + 2 > JUDGED_MAX_PLAINTEXT_BYTES) {
        out.push({ kind: 'size', path: `${path}[${i}].schema.minLength`, found: `at least ${minLength} characters`, why: `a string that long takes at least ${minLength + 2} bytes, over ${limit}, and a larger delivery is rejected before any check runs` });
      }
      return;
    }
    if (c?.type !== 'row_count_range') return;
    if (Number.isSafeInteger(c.min) && c.min * columns > JUDGED_MAX_PLAINTEXT_BYTES) {
      out.push({ kind: 'size', path: `${path}[${i}].min`, found: `at least ${c.min} rows`, why: `${per}, so every delivery the check accepts is over ${limit}, and a larger delivery is rejected before any check runs` });
    } else if (Number.isSafeInteger(c.max) && c.max * columns > JUDGED_MAX_PLAINTEXT_BYTES) {
      out.push({ kind: 'size', path: `${path}[${i}].max`, found: `up to ${c.max} rows`, why: `${per}, so a delivery near that many rows can be over ${limit}; a larger delivery is rejected before any check runs, so agree on a size that fits` });
    }
  });
}

const UNITS = 'base units as a decimal string: digits only, with no point, sign or leading zero, such as "25000000" for 25 of a token with 6 decimals';

function money(value: J, path: string, out: Warning[]): void {
  const object = isRecord(value);
  const amount = object ? value.amount : value;
  if (typeof amount === 'string' && BASE_UNITS.test(amount)) return;
  const found = object && amount === undefined ? 'an object with no amount' : shown(amount);
  out.push({ kind: 'price', path: object ? `${path}.amount` : path, found, why: `money is ${UNITS}; another form can be refused or read as another sum` });
}

export function checkTerms(doc: J): Warning[] {
  const prices: Warning[] = [];
  const patterns: Warning[] = [];
  const size: Warning[] = [];
  const rest: Warning[] = [];
  const isTemplate = isRecord(doc) && isRecord(doc.deliverable) && Array.isArray(doc.checks) && doc.price === undefined && doc.acceptance === undefined;
  placeholders(doc, isTemplate, rest);
  for (const [body, prefix] of [[doc, ''], [doc?.terms, 'terms.'], [doc?.submit?.body, 'submit.body.']] as const) {
    if (!isRecord(body)) continue;
    if ((body.settlement?.release ?? body.release) === 'on_decision') {
      const path = body.settlement?.release === undefined ? `${prefix}release` : `${prefix}settlement.release`;
      rest.push({ kind: 'release', path, found: 'on_decision, the rule that lets a delivery commit no key for the buyer', why: 'an adjudicator that accepts then makes the key, and nothing on chain checks it. It is for one file sold to many buyers; for work made for one buyer use on_decision_and_key, the default' });
    }
    if (body.price !== undefined) money(body.price, `${prefix}price`, prices);
    if (body.fee !== undefined) money(body.fee, `${prefix}fee`, prices);
    if (body.adjudication?.fee !== undefined) money(body.adjudication.fee, `${prefix}adjudication.fee`, prices);
    checkPatterns(body.checks, `${prefix}checks`, patterns, isTemplate);
    checkPatterns(body.acceptance?.deterministicChecks, `${prefix}acceptance.deterministicChecks`, patterns, isTemplate);
    sizes(body.checks, `${prefix}checks`, size);
    sizes(body.acceptance?.deterministicChecks, `${prefix}acceptance.deterministicChecks`, size);
  }
  return [...prices, ...patterns, ...size, ...rest];
}

export const line = (w: Warning): string => `warning: ${w.path.length > 200 ? `a long path ending ${JSON.stringify(w.path.slice(-160))}` : w.path}: ${w.found}. Why it may matter: ${w.why}.`;

async function main(args: string[]): Promise<number> {
  if (args.length > 1 || (args[0]?.startsWith('-') && args[0] !== '-') || (args.length === 0 && process.stdin.isTTY)) {
    console.error('Use: node examples/check-terms.ts <terms.json>, or send the JSON on standard input.');
    return 1;
  }
  let doc: J;
  try {
    const input = args[0] === undefined || args[0] === '-' ? await text(process.stdin) : readFileSync(args[0], 'utf8');
    doc = JSON.parse(input.replace(/^\ufeff/, ''));
  } catch (e) {
    console.error(e instanceof SyntaxError ? 'Nothing checked: the input is not JSON.' : `Nothing checked: cannot read the input (${plain(String((e as NodeJS.ErrnoException).code ?? 'unknown error'))}).`);
    return 1;
  }
  const warnings = checkTerms(doc);
  for (const w of warnings.slice(0, MOST_LINES)) console.error(line(w));
  if (warnings.length > MOST_LINES) console.error(`warning: ${warnings.length - MOST_LINES} more warnings are not shown.`);
  return 0;
}

if (isMain(import.meta.url, 'check-terms')) main(process.argv.slice(2)).then((code) => (process.exitCode = code));
