import type { StepBudget } from './safe-regex.js';

export const CHARS_PER_UNIT = 16;
export const SET_UNITS = 8;

export function chargeChars(budget: StepBudget | undefined, chars: number): void {
  if (chars > 0) budget?.spend(Math.ceil(chars / CHARS_PER_UNIT));
}

export function chargeSort(budget: StepBudget | undefined, n: number): void {
  if (n > 1) budget?.spend(n * (32 - Math.clz32(n - 1)));
}

export const MAX_CANONICAL_DEPTH = 1000;

export function codePoints(s: string): number {
  let n = s.length;
  for (let i = 0; i < s.length - 1; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n--;
        i++;
      }
    }
  }
  return n;
}

const LONE_SURROGATE = /\p{Cs}/u;

function str(s: string, budget: StepBudget | undefined): string {
  chargeChars(budget, s.length);
  if (LONE_SURROGATE.test(s)) throw new TypeError('canonical JSON: lone surrogate in string');
  return JSON.stringify(s);
}

function scalar(v: unknown, budget: StepBudget | undefined): string | undefined {
  if (v === null) return 'null';
  switch (typeof v) {
    case 'boolean':
      return v ? 'true' : 'false';
    case 'string':
      return str(v, budget);
    case 'number':
      if (!Number.isFinite(v)) throw new TypeError(`canonical JSON: non-finite number ${v}`);
      return String(v);
  }
  return undefined;
}

export class TooDeep extends TypeError {
  constructor() {
    super(`canonical JSON: nested deeper than ${MAX_CANONICAL_DEPTH}`);
  }
}

type Open = { array: readonly unknown[]; next: number } | { entries: ReadonlyArray<readonly [string, unknown]>; next: number };

function visit(v: unknown, budget: StepBudget | undefined, parts: string[], depth: number, stack: Open[]): void {
  budget?.spend(1);
  if (depth > MAX_CANONICAL_DEPTH) throw new TooDeep();
  const s = scalar(v, budget);
  if (s !== undefined) parts.push(s);
  else if (Array.isArray(v)) {
    parts.push('[');
    stack.push({ array: v, next: 0 });
  } else if (typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    const entries = Object.entries(v as Record<string, unknown>);
    for (const [k, x] of entries) if (x === undefined) throw new TypeError(`canonical JSON: undefined at key ${k}`);
    chargeSort(budget, entries.length);
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    parts.push('{');
    stack.push({ entries, next: 0 });
  } else throw new TypeError(`canonical JSON: unsupported ${typeof v}`);
}

export function canonical(v: unknown, budget?: StepBudget): string {
  if (typeof v !== 'object' || v === null) {
    budget?.spend(1);
    const s = scalar(v, budget);
    if (s === undefined) throw new TypeError(`canonical JSON: unsupported ${typeof v}`);
    return s;
  }
  const parts: string[] = [];
  const stack: Open[] = [];
  visit(v, budget, parts, 1, stack);
  while (stack.length > 0) {
    const open = stack[stack.length - 1]!;
    const i = open.next;
    if ('array' in open ? i === open.array.length : i === open.entries.length) {
      parts.push('array' in open ? ']' : '}');
      stack.pop();
      continue;
    }
    open.next++;
    if (i > 0) parts.push(',');
    let child: unknown;
    if ('array' in open) child = open.array[i];
    else {
      const [k, x] = open.entries[i]!;
      parts.push(str(k, budget), ':');
      child = x;
    }
    visit(child, budget, parts, stack.length + 1, stack);
  }
  return parts.join('');
}
