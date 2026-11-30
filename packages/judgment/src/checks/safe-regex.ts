import { err, ok, type Result } from '@holdback/core';
import { chargeChars, codePoints } from './cost.js';

export const MAX_PATTERN_CHARS = 200;
export const MAX_REPEAT = 1000;
export const MAX_STATES = 5_000;
export const MAX_COMPILE_STEPS = 50_000;
export const MAX_SUBJECT_CHARS = 10_000;
export class SubjectTooLong {}
const SUBJECT_TOO_LONG = new SubjectTooLong();

type Pred = (cp: number) => boolean;
type Node =
  | { t: 'char'; test: Pred }
  | { t: 'seq'; items: Node[] }
  | { t: 'alt'; options: Node[] }
  | { t: 'repeat'; node: Node; min: number; max: number };

const EMPTY: Node = { t: 'seq', items: [] };
const isEmpty = (n: Node) => n.t === 'seq' && n.items.length === 0;
function alt(options: Node[]): Node {
  if (options.length === 1) return options[0]!;
  return options.every(isEmpty) ? EMPTY : { t: 'alt', options };
}

export class StepBudget {
  constructor(public remaining: number) {}
  spend(n: number): void {
    this.remaining -= n;
    if (this.remaining < 0) throw new BudgetExhausted();
  }
}
export class BudgetExhausted extends Error {
  constructor() {
    super('check budget exhausted');
  }
}

export interface SafeRegex {
  fullMatch(subject: string, budget?: StepBudget): boolean;
  search(subject: string, budget?: StepBudget): boolean;
  readonly states: number;
}

class PatternError extends Error {}

const range = (lo: number, hi: number): Pred => (cp) => cp >= lo && cp <= hi;
const DIGIT: Pred = range(0x30, 0x39);
const WORD: Pred = (cp) => (cp >= 0x30 && cp <= 0x39) || (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a) || cp === 0x5f;
const SPACE_SET = new Set([0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff]);
const SPACE: Pred = (cp) => SPACE_SET.has(cp) || (cp >= 0x2000 && cp <= 0x200a);
const LINE_TERMINATORS = new Set([0x0a, 0x0d, 0x2028, 0x2029]);
const DOT: Pred = (cp) => !LINE_TERMINATORS.has(cp);
const not = (p: Pred): Pred => (cp) => !p(cp);
const SYNTAX = new Set([...'^$\\.*+?()[]{}|/-'].map((c) => c.codePointAt(0)!));
const CONTROL: Record<string, number> = { t: 0x09, n: 0x0a, r: 0x0d, f: 0x0c, v: 0x0b };
const CLASS_ESCAPES: Record<string, Pred> = { d: DIGIT, D: not(DIGIT), w: WORD, W: not(WORD), s: SPACE, S: not(SPACE) };

type Range = readonly [number, number];
const MAX_CODE_POINT = 0x10ffff;
function merge(ranges: readonly Range[]): Range[] {
  const out: Array<[number, number]> = [];
  for (const [lo, hi] of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi);
    else out.push([lo, hi]);
  }
  return out;
}
function complement(ranges: readonly Range[]): Range[] {
  const out: Range[] = [];
  let from = 0;
  for (const [lo, hi] of ranges) {
    if (lo > from) out.push([from, lo - 1]);
    from = hi + 1;
  }
  if (from <= MAX_CODE_POINT) out.push([from, MAX_CODE_POINT]);
  return out;
}
function inRanges(ranges: readonly Range[]): Pred {
  const los = Int32Array.from(ranges, (r) => r[0]);
  const his = Int32Array.from(ranges, (r) => r[1]);
  return (cp) => {
    let a = 0;
    let b = los.length - 1;
    while (a <= b) {
      const m = (a + b) >> 1;
      if (cp < los[m]!) b = m - 1;
      else if (cp > his[m]!) a = m + 1;
      else return true;
    }
    return false;
  };
}
const DIGIT_RANGES = merge([[0x30, 0x39]]);
const WORD_RANGES = merge([[0x30, 0x39], [0x41, 0x5a], [0x5f, 0x5f], [0x61, 0x7a]]);
const SPACE_RANGES = merge([...[...SPACE_SET].map((cp): Range => [cp, cp]), [0x2000, 0x200a]]);
const CLASS_RANGES: Record<string, Range[]> = {
  d: DIGIT_RANGES,
  D: complement(DIGIT_RANGES),
  w: WORD_RANGES,
  W: complement(WORD_RANGES),
  s: SPACE_RANGES,
  S: complement(SPACE_RANGES),
};

class Parser {
  private i = 0;
  constructor(private readonly cps: number[]) {}

  parse(): Node[] {
    const options = this.alternatives();
    if (this.i < this.cps.length) throw new PatternError(`unexpected ) at ${this.i}`);
    return options;
  }

  private peek(offset = 0): string | undefined {
    const cp = this.cps[this.i + offset];
    return cp === undefined ? undefined : String.fromCodePoint(cp);
  }

  private alternatives(): Node[] {
    const options = [this.sequence()];
    while (this.peek() === '|') {
      this.i++;
      options.push(this.sequence());
    }
    return options;
  }

  private alternation(): Node {
    return alt(this.alternatives());
  }

  private sequence(): Node {
    const items: Node[] = [];
    for (let c = this.peek(); c !== undefined && c !== '|' && c !== ')'; c = this.peek()) {
      const item = this.quantified(this.atom());
      if (item.t === 'seq') items.push(...item.items);
      else items.push(item);
    }
    return items.length === 1 ? items[0]! : { t: 'seq', items };
  }

  private atom(): Node {
    const c = this.peek()!;
    if ('*+?{'.includes(c)) throw new PatternError(`quantifier ${c} has nothing to repeat at ${this.i}`);
    if (c === '}' || c === ']') throw new PatternError(`unbalanced ${c} at ${this.i}`);
    if (c === '^' || c === '$') throw new PatternError(`anchor ${c} is only allowed at the start (^) or end ($) of the pattern`);
    this.i++;
    if (c === '.') return { t: 'char', test: DOT };
    if (c === '\\') return { t: 'char', test: this.escape(false) };
    if (c === '[') return { t: 'char', test: this.charClass() };
    if (c === '(') {
      if (this.peek() === '?') {
        const next = this.peek(1);
        if (next === ':') this.i += 2;
        else if (next === '=' || next === '!' || (next === '<' && (this.peek(2) === '=' || this.peek(2) === '!'))) {
          throw new PatternError('lookaround assertions are not supported');
        } else throw new PatternError('only (...) and (?:...) groups are supported');
      }
      const inner = this.alternation();
      if (this.peek() !== ')') throw new PatternError('missing )');
      this.i++;
      return inner;
    }
    return { t: 'char', test: ((cp) => (x: number) => x === cp)(c.codePointAt(0)!) };
  }

  private escape(inClass: boolean): Pred {
    const c = this.peek();
    if (c === undefined) throw new PatternError('pattern ends with \\');
    this.i++;
    if (/[1-9]/.test(c) || c === 'k') throw new PatternError('backreferences are not supported');
    if (c in CLASS_ESCAPES) return CLASS_ESCAPES[c]!;
    if (c in CONTROL) return ((cp) => (x: number) => x === cp)(CONTROL[c]!);
    const cp = c.codePointAt(0)!;
    if (SYNTAX.has(cp) || (inClass && c === '-')) return (x) => x === cp;
    throw new PatternError(`escape \\${c} is not supported`);
  }

  private charClass(): Pred {
    let negate = false;
    if (this.peek() === '^') {
      negate = true;
      this.i++;
    }
    const ranges: Range[] = [];
    for (;;) {
      const c = this.peek();
      if (c === undefined) throw new PatternError('missing ]');
      if (c === ']') {
        this.i++;
        break;
      }
      const lo = this.classAtom();
      if (this.peek() === '-' && this.peek(1) !== undefined && this.peek(1) !== ']') {
        this.i++;
        const hi = this.classAtom();
        if (typeof lo !== 'number' || typeof hi !== 'number') throw new PatternError('a class escape cannot bound a range');
        if (lo > hi) throw new PatternError('character class range out of order');
        ranges.push([lo, hi]);
      } else if (typeof lo === 'number') ranges.push([lo, lo]);
      else ranges.push(...lo);
    }
    const merged = merge(ranges);
    return inRanges(negate ? complement(merged) : merged);
  }

  private classAtom(): number | readonly Range[] {
    const c = this.peek()!;
    this.i++;
    if (c !== '\\') return c.codePointAt(0)!;
    const e = this.peek();
    if (e !== undefined && e in CLASS_RANGES) {
      this.i++;
      return CLASS_RANGES[e]!;
    }
    if (e !== undefined && e in CONTROL) {
      this.i++;
      return CONTROL[e]!;
    }
    if (e !== undefined && (SYNTAX.has(e.codePointAt(0)!) || e === '-')) {
      this.i++;
      return e.codePointAt(0)!;
    }
    this.escape(true);
    throw new PatternError('unsupported class escape');
  }

  private quantified(node: Node): Node {
    const c = this.peek();
    let min: number;
    let max: number;
    if (c === '*') [min, max] = [0, Infinity];
    else if (c === '+') [min, max] = [1, Infinity];
    else if (c === '?') [min, max] = [0, 1];
    else if (c === '{') {
      const m = /^\{(\d{1,6})(,(\d{0,6}))?\}/.exec(String.fromCodePoint(...this.cps.slice(this.i, this.i + 16)));
      if (!m) throw new PatternError(`malformed repeat {...} at ${this.i}`);
      min = Number.parseInt(m[1]!, 10);
      max = m[2] === undefined ? min : m[3] === '' ? Infinity : Number.parseInt(m[3]!, 10);
      if (min > MAX_REPEAT || (max !== Infinity && max > MAX_REPEAT)) throw new PatternError(`repeat bound exceeds ${MAX_REPEAT}`);
      if (min > max) throw new PatternError('repeat {n,m} with n > m');
      this.i += m[0].length - 1;
    } else return node;
    this.i++;
    if (this.peek() === '?') this.i++;
    const after = this.peek();
    if (after !== undefined && '*+?{'.includes(after)) throw new PatternError(`quantifier ${after} follows a quantifier at ${this.i}`);
    if (max === 0 || isEmpty(node)) return EMPTY;
    if (min === 1 && max === 1) return node;
    return { t: 'repeat', node, min, max };
  }
}

type State = { k: 'char'; test: Pred; out: number } | { k: 'split'; a: number; b: number } | { k: 'match' };

class Compiler {
  readonly states: State[] = [{ k: 'match' }];
  private steps = 0;

  private push(s: State): number {
    if (this.states.length >= MAX_STATES) throw new PatternError(`pattern too large (over ${MAX_STATES} states)`);
    this.states.push(s);
    return this.states.length - 1;
  }

  build(node: Node, next: number): number {
    if (++this.steps > MAX_COMPILE_STEPS) throw new PatternError(`pattern too costly to compile (over ${MAX_COMPILE_STEPS} steps)`);
    switch (node.t) {
      case 'char':
        return this.push({ k: 'char', test: node.test, out: next });
      case 'seq':
        return node.items.reduceRight((cont, item) => this.build(item, cont), next);
      case 'alt': {
        const entries = node.options.map((o) => this.build(o, next));
        return entries.reduceRight((rest, e) => this.push({ k: 'split', a: e, b: rest }));
      }
      case 'repeat': {
        let tail: number;
        if (node.max === Infinity) {
          const loop = this.push({ k: 'split', a: -1, b: next });
          (this.states[loop] as { a: number }).a = this.build(node.node, loop);
          tail = loop;
        } else {
          tail = next;
          for (let i = node.min; i < node.max; i++) tail = this.push({ k: 'split', a: this.build(node.node, tail), b: next });
        }
        for (let i = 0; i < node.min; i++) tail = this.build(node.node, tail);
        return tail;
      }
    }
  }
}

const MARK = new Int32Array(MAX_STATES).fill(-1);
let gen = 0;

function simulate(states: State[], start: number, subject: string, anchoredStart: boolean, anchoredEnd: boolean, budget?: StepBudget): boolean {
  if (gen > 0x3fff_0000) {
    MARK.fill(-1);
    gen = 0;
  }
  const add = (list: number[], s: number) => {
    let moves = 0;
    const stack = [s];
    while (stack.length) {
      const x = stack.pop()!;
      if (MARK[x] === gen) continue;
      MARK[x] = gen;
      const st = states[x]!;
      if (st.k === 'split') {
        moves++;
        stack.push(st.b, st.a);
      } else list.push(x);
    }
    if (moves > 0) budget?.spend(moves);
  };
  gen++;
  let current: number[] = [];
  add(current, start);
  const accepts = (list: number[]) => list.some((x) => states[x]!.k === 'match');
  for (let i = 0; i < subject.length; ) {
    const cp = subject.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;
    budget?.spend(current.length + 1);
    if (!anchoredEnd && accepts(current)) return true;
    gen++;
    const next: number[] = [];
    for (const x of current) {
      const st = states[x]!;
      if (st.k === 'char' && st.test(cp)) add(next, st.out);
    }
    if (!anchoredStart) add(next, start);
    current = next;
    if (current.length === 0 && anchoredStart) return false;
  }
  return accepts(current);
}

function fits(subject: string, budget?: StepBudget): boolean {
  if (subject.length <= MAX_SUBJECT_CHARS) return true;
  if (subject.length > 2 * MAX_SUBJECT_CHARS) return false;
  chargeChars(budget, subject.length);
  return codePoints(subject) <= MAX_SUBJECT_CHARS;
}

function mustFit(subject: string, budget?: StepBudget): void {
  if (!fits(subject, budget)) throw SUBJECT_TOO_LONG;
}

export function countsAsMatch(re: SafeRegex, subject: string, budget?: StepBudget): boolean {
  if (subject.length > 2 * MAX_SUBJECT_CHARS) return false;
  try {
    return re.fullMatch(subject, budget);
  } catch (e) {
    if (e instanceof SubjectTooLong) return false;
    throw e;
  }
}

interface Nfa {
  states: State[];
  start: number;
}
function nfa(node: Node): Nfa {
  const c = new Compiler();
  const start = c.build(node, 0);
  return { states: c.states, start };
}

export function compileSafeRegex(pattern: string): Result<SafeRegex, string> {
  if (pattern.length > MAX_PATTERN_CHARS) return err(`pattern longer than ${MAX_PATTERN_CHARS} characters`);
  let cps = [...pattern].map((c) => c.codePointAt(0)!);
  let anchoredStart = false;
  let anchoredEnd = false;
  if (cps[0] === 0x5e) {
    anchoredStart = true;
    cps = cps.slice(1);
  }
  if (cps.at(-1) === 0x24) {
    let backslashes = 0;
    for (let i = cps.length - 2; i >= 0 && cps[i] === 0x5c; i--) backslashes++;
    if (backslashes % 2 === 0) {
      anchoredEnd = true;
      cps = cps.slice(0, -1);
    }
  }
  try {
    const options = new Parser(cps).parse();
    const whole = nfa(alt(options));
    const full = (s: string, b?: StepBudget) => {
      mustFit(s, b);
      return simulate(whole.states, whole.start, s, true, true, b);
    };
    type Part = Nfa & { anchoredStart: boolean; anchoredEnd: boolean };
    let parts: Part[];
    if (options.length === 1 || (!anchoredStart && !anchoredEnd)) parts = [{ ...whole, anchoredStart, anchoredEnd }];
    else {
      const first = anchoredStart ? options.slice(0, 1) : [];
      const last = anchoredEnd ? options.slice(-1) : [];
      const middle = options.slice(first.length, options.length - last.length);
      parts = [];
      if (first.length) parts.push({ ...nfa(first[0]!), anchoredStart: true, anchoredEnd: false });
      if (middle.length) parts.push({ ...nfa(alt(middle)), anchoredStart: false, anchoredEnd: false });
      if (last.length) parts.push({ ...nfa(last[0]!), anchoredStart: false, anchoredEnd: true });
    }
    const search = (s: string, b?: StepBudget) => {
      mustFit(s, b);
      return parts.some((p) => simulate(p.states, p.start, s, p.anchoredStart, p.anchoredEnd, b));
    };
    const states = whole.states.length + (parts.length > 1 ? parts.reduce((n, p) => n + p.states.length, 0) : 0);
    return ok({ fullMatch: full, search, states });
  } catch (e) {
    if (e instanceof PatternError) return err(e.message);
    throw e;
  }
}
