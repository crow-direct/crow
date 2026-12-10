export const VIEW_KIND = 'select-1';
export const VIEW_MAX_POINTERS = 32;
export const VIEW_MAX_POINTER_CHARS = 1024;
export const VIEW_MAX_POINTER_TOKENS = 32;

export interface JudgedView {
  kind: typeof VIEW_KIND;
  include: string[];
  exclude?: string[];
}

const WILD = Symbol('wild');
type Token = string | typeof WILD;
type Pointer = readonly Token[];

export class ViewNotApplied extends Error {}

export function parsePointer(text: string): Pointer | string {
  if (typeof text !== 'string') return 'a pointer is text';
  if (text.length > VIEW_MAX_POINTER_CHARS) return `a pointer is at most ${VIEW_MAX_POINTER_CHARS} characters`;
  if (text === '') return [];
  if (!text.startsWith('/')) return `${JSON.stringify(text.slice(0, 80))} is not a JSON pointer: it is empty or starts with /`;
  const raw = text.slice(1).split('/');
  if (raw.length > VIEW_MAX_POINTER_TOKENS) return `${JSON.stringify(text.slice(0, 80))} has more than ${VIEW_MAX_POINTER_TOKENS} tokens`;
  const tokens: Token[] = [];
  for (const t of raw) {
    if (/~(?![01])/.test(t)) return `${JSON.stringify(text.slice(0, 80))} has a ~ that is not ~0 or ~1`;
    tokens.push(t === '*' ? WILD : t.replace(/~1/g, '/').replace(/~0/g, '~'));
  }
  return tokens;
}

export function validateView(v: unknown): string | undefined {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return 'judgedView is an object: kind, include and an optional exclude';
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!['kind', 'include', 'exclude'].includes(k)) return `judgedView has a field it does not take: ${k.slice(0, 40)}`;
  if (o['kind'] !== VIEW_KIND) return `judgedView.kind must be ${VIEW_KIND}`;
  for (const [name, list, min] of [['include', o['include'], 1], ['exclude', o['exclude'] ?? [], 0]] as const) {
    if (!Array.isArray(list) || list.length < min || list.length > VIEW_MAX_POINTERS) return `judgedView.${name} is a list of ${min} to ${VIEW_MAX_POINTERS} JSON pointers`;
    for (const p of list) {
      const parsed = parsePointer(p as string);
      if (typeof parsed === 'string') return `judgedView.${name}: ${parsed}`;
    }
  }
  return undefined;
}

const OBJ = 1;
const ARR = 2;

class Out {
  buf = new Uint8Array(65_536);
  len = 0;
  private room(n: number): void {
    if (this.len + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.len + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }
  byte(c: number): void {
    this.room(1);
    this.buf[this.len++] = c;
  }
  bytes(b: Uint8Array): void {
    this.room(b.length);
    this.buf.set(b, this.len);
    this.len += b.length;
  }
}

class Scan {
  i = 0;
  stack = new Uint8Array(256);
  readonly b: Uint8Array;
  readonly out: Out;
  constructor(b: Uint8Array, out: Out) {
    this.b = b;
    this.out = out;
  }

  fail(what: string): never {
    throw new ViewNotApplied(`the delivery is not JSON: ${what} at byte ${this.i}`);
  }

  ws(): void {
    const b = this.b;
    while (this.i < b.length) {
      const c = b[this.i]!;
      if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) return;
      this.i++;
    }
  }

  string(): number {
    const b = this.b;
    const start = this.i;
    if (b[this.i] !== 0x22) this.fail('expected a string');
    this.i++;
    for (;;) {
      if (this.i >= b.length) this.fail('a string does not end');
      const c = b[this.i]!;
      if (c === 0x22) {
        this.i++;
        return start;
      }
      if (c < 0x20) this.fail('a control character inside a string');
      if (c === 0x5c) {
        const e = b[this.i + 1];
        if (e === 0x75) {
          for (let k = 2; k < 6; k++) {
            const h = b[this.i + k];
            if (h === undefined || !((h >= 0x30 && h <= 0x39) || (h >= 0x41 && h <= 0x46) || (h >= 0x61 && h <= 0x66))) this.fail('a \\u escape without four hex digits');
          }
          this.i += 6;
          continue;
        }
        if (e !== 0x22 && e !== 0x5c && e !== 0x2f && e !== 0x62 && e !== 0x66 && e !== 0x6e && e !== 0x72 && e !== 0x74) this.fail('an unknown escape');
        this.i += 2;
        continue;
      }
      this.i++;
    }
  }

  digits(): void {
    const b = this.b;
    const start = this.i;
    while (this.i < b.length && b[this.i]! >= 0x30 && b[this.i]! <= 0x39) this.i++;
    if (this.i === start) this.fail('a number without digits');
  }

  number(): void {
    const b = this.b;
    if (b[this.i] === 0x2d) this.i++;
    if (b[this.i] === 0x30) this.i++;
    else if (b[this.i] !== undefined && b[this.i]! >= 0x31 && b[this.i]! <= 0x39) this.digits();
    else this.fail('expected a value');
    if (b[this.i] === 0x2e) {
      this.i++;
      this.digits();
    }
    if (b[this.i] === 0x65 || b[this.i] === 0x45) {
      this.i++;
      if (b[this.i] === 0x2b || b[this.i] === 0x2d) this.i++;
      this.digits();
    }
  }

  literal(word: string): void {
    for (let k = 0; k < word.length; k++) if (this.b[this.i + k] !== word.charCodeAt(k)) this.fail('expected a value');
    this.i += word.length;
  }

  scalar(emit: boolean): void {
    const start = this.i;
    const c = this.b[this.i];
    if (c === 0x22) this.string();
    else if (c === 0x74) this.literal('true');
    else if (c === 0x66) this.literal('false');
    else if (c === 0x6e) this.literal('null');
    else this.number();
    if (emit) this.out.bytes(this.b.subarray(start, this.i));
  }

  push(kind: number, depth: number): void {
    if (depth >= this.stack.length) {
      const next = new Uint8Array(this.stack.length * 2);
      next.set(this.stack);
      this.stack = next;
    }
    this.stack[depth] = kind;
  }

  walk(emit: boolean): void {
    const b = this.b;
    const out = this.out;
    let depth = 0;
    let state: 'value' | 'key' | 'after' = 'value';
    for (;;) {
      this.ws();
      if (state === 'value') {
        const c = b[this.i];
        if (c === 0x7b || c === 0x5b) {
          const close = c === 0x7b ? 0x7d : 0x5d;
          if (emit) out.byte(c);
          this.i++;
          this.ws();
          if (b[this.i] === close) {
            if (emit) out.byte(close);
            this.i++;
            state = 'after';
          } else {
            this.push(c === 0x7b ? OBJ : ARR, depth++);
            state = c === 0x7b ? 'key' : 'value';
          }
          continue;
        }
        this.scalar(emit);
        state = 'after';
        continue;
      }
      if (state === 'key') {
        const start = this.string();
        if (emit) out.bytes(b.subarray(start, this.i));
        this.ws();
        if (b[this.i] !== 0x3a) this.fail('expected :');
        if (emit) out.byte(0x3a);
        this.i++;
        state = 'value';
        continue;
      }
      if (depth === 0) return;
      const top = this.stack[depth - 1];
      const c = b[this.i];
      if (c === 0x2c) {
        if (emit) out.byte(0x2c);
        this.i++;
        state = top === OBJ ? 'key' : 'value';
        continue;
      }
      if ((top === OBJ && c === 0x7d) || (top === ARR && c === 0x5d)) {
        if (emit) out.byte(c);
        this.i++;
        depth--;
        continue;
      }
      this.fail(top === OBJ ? 'expected , or }' : 'expected , or ]');
    }
  }
}

const decoder = new TextDecoder('utf-8', { fatal: true });
const INDEX = /^(?:0|[1-9][0-9]*)$/;

function select(s: Scan, inc: readonly Pointer[], exc: readonly Pointer[], keep: boolean, d: number): boolean {
  if (exc.some((p) => p.length === d)) {
    s.walk(false);
    return false;
  }
  const kept = keep || inc.some((p) => p.length === d);
  const incNext = kept ? [] : inc.filter((p) => p.length > d);
  const excNext = exc.filter((p) => p.length > d);
  if (kept && excNext.length === 0) {
    s.walk(true);
    return true;
  }
  if (!kept && incNext.length === 0) {
    s.walk(false);
    return false;
  }
  s.ws();
  const b = s.b;
  const open = b[s.i];
  if (open !== 0x7b && open !== 0x5b) {
    s.scalar(kept);
    return kept;
  }
  const out = s.out;
  const close = open === 0x7b ? 0x7d : 0x5d;
  const mark = out.len;
  out.byte(open);
  s.i++;
  s.ws();
  let any = false;
  if (b[s.i] === close) s.i++;
  else {
    for (let n = 0; ; n++) {
      s.ws();
      const before = out.len;
      if (any) out.byte(0x2c);
      let matches: (t: Token) => boolean;
      if (open === 0x7b) {
        const start = s.string();
        const raw = b.subarray(start, s.i);
        const key = JSON.parse(decoder.decode(raw)) as string;
        matches = (t) => t === WILD || t === key;
        out.bytes(raw);
        s.ws();
        if (b[s.i] !== 0x3a) s.fail('expected :');
        s.i++;
        out.byte(0x3a);
      } else {
        const index = String(n);
        matches = (t) => t === WILD || (typeof t === 'string' && INDEX.test(t) && t === index);
      }
      const childInc = incNext.filter((p) => matches(p[d]!));
      const childExc = excNext.filter((p) => matches(p[d]!));
      if (select(s, childInc, childExc, kept, d + 1)) any = true;
      else out.len = before;
      s.ws();
      if (b[s.i] === 0x2c) {
        s.i++;
        continue;
      }
      if (b[s.i] === close) {
        s.i++;
        break;
      }
      s.fail(open === 0x7b ? 'expected , or }' : 'expected , or ]');
    }
  }
  if (!any && !kept) {
    out.len = mark;
    return false;
  }
  out.byte(close);
  return true;
}

const NULL = new TextEncoder().encode('null');

export function applyView(view: JudgedView, plaintext: Uint8Array): Uint8Array {
  const invalid = validateView(view);
  if (invalid) throw new ViewNotApplied(invalid);
  try {
    decoder.decode(plaintext);
  } catch {
    throw new ViewNotApplied('the delivery is not valid UTF-8');
  }
  const out = new Out();
  const s = new Scan(plaintext, out);
  const inc = view.include.map((p) => parsePointer(p) as Pointer);
  const exc = (view.exclude ?? []).map((p) => parsePointer(p) as Pointer);
  s.ws();
  if (s.i >= plaintext.length) s.fail('no value');
  const any = select(s, inc, exc, false, 0);
  s.ws();
  if (s.i !== plaintext.length) s.fail('more than one value');
  return any ? out.buf.slice(0, out.len) : NULL.slice();
}
