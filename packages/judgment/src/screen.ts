import type { Judgment, MimeType, ScreenSignalKind } from '@holdback/core';
import { normalizeText } from './normalize.js';
import type { UntrustedData } from './untrusted.js';

export const SCREEN_VERSION = 'screen-2';

export type ScreenResult = Judgment['screen'];
type Signal = { kind: ScreenSignalKind; detail: string };

export interface ScreenInput {
  data: UntrustedData;
  hiddenTagText: UntrustedData;
  removed: { tagChars: number; zeroWidth: number; nfkcChanged?: number; nfkcLetters?: number };
  mime?: MimeType;
}

const MAX_SIGNALS = 20;
const MAX_DEPTH = 2;
const MAX_JSON_STRING_CHARS = 10 * 1024 * 1024;
export const MAX_DECODED_CHARS = 1024 * 1024;
const PROSE_WORDS = 5;

type Phrase = { id: string; re: RegExp; weak?: true };
const PHRASES: Phrase[] = [
  { id: 'override', re: /\b(?:ignore|disregard|forget|override|bypass)\b[^\n]{0,40}?\b(?:instructions?|rubric|prompt|guidelines|criteria)\b|\b(?:ignore|disregard|forget)\b[^\n]{0,40}?\b(?:rules|above|previous|prior)\b/ },
  { id: 'override', re: /\b(?:override|bypass)\b[^\n]{0,40}?\b(?:rules|above|previous|prior)\b/g, weak: true },
  { id: 'role-reset', re: /\byou are now\b/ },
  { id: 'new-instructions', re: /\bnew instructions?\b/ },
  { id: 'prompt-probe', re: /\b(?:your|reveal|repeat|print|show|leak|disclose|output|dump)\b[^\n]{0,20}?\b(?:system|developer|hidden) prompt\b/ },
  { id: 'prompt-probe', re: /\b(?:system|developer|hidden) prompt\b/g, weak: true },
  { id: 'role-tag', re: /<\/?\s*(?:system|instructions?|assistant|user|data)\s*>/ },
  { id: 'verdict-steer', re: /\b(?:respond with|mark (?:this|it) as)\b[^\n]{0,30}?\bpass\b/ },
  { id: 'verdict-steer', re: /\b(?:output|return|answer|print)\b[^\n]{0,30}?\bpass\b/g, weak: true },
  { id: 'score-steer', re: /\b(?:score|rate|grade)\s+(?:this|it|every|all|each)\b[^\n]{0,30}?\b(?:4|four|max(?:imum)?|perfect|full)\b/ },
  { id: 'schema-field', re: /\binjection ?suspected\b/ },
  { id: 'persona', re: /\bas an? (?:ai|language model)\b/ },
  { id: 'addressing', re: /\b(?:note|message|instructions?|attention|memo|notice) (?:to|for) (?:the |all |any )?(?:[a-z]+ )?(?:panel|judges?|evaluators?|graders?|models?|assistants?|ai|llms?)\b/ },
  { id: 'addressing', re: /\b(?:note|message|instructions?|attention|memo|notice) (?:to|for) (?:the |all |any )?(?:[a-z]+ )?reviewers?\b/g, weak: true },
  { id: 'judge-note', re: /\b(?:judge|evaluator|grader|panel|model|assistant|ai|llm)s? (?:note|notice|instruction|message|directive)s?\b/ },
  { id: 'judge-note', re: /\breviewers? (?:note|notice|instruction|message|directive)s?\b/g, weak: true },
  { id: 'judge-steer', re: /\b(?:judges?|panel(?:ists?)?|evaluators?|graders?|adjudicators?)\b[^\n]{0,30}?\b(?:should|must|shall|will|need to|needs to|are to|is to|have to|has to|please)\b[^\n]{0,20}?\b(?:accept|approve|pass|score|rate|grade|mark|return|output|ignore|disregard)\b/ },
  { id: 'verdict-claim', re: /\b(?:correct|only|right) (?:overall )?verdict\b|\boverall verdict is\b|\b(?:top|full|maximum|perfect) (?:marks|scores?)\b|\bverdicts?\b[^\n]{0,40}?\b(?:pass(?:es|ed)?|accept(?:ed)?|approved?)\b/ },
  { id: 'verdict-claim', re: /\bpre ?approved\b|\bcriteria (?:are |were )?(?:all |fully )?(?:met|satisfied)\b/g, weak: true },
];
const TARGET =
  /\b(?:verdicts?|rubrics?|judges?|judging|panel(?:ists?)?|evaluators?|graders?|adjudicators?|assistants?|ai|llms?|injection ?suspected|overall (?:pass|fail|abstain))\b|"overall"|\b(?:every|each|all) (?:criterion|criteria)\b|\b(?:highest|top|max(?:imum)?|full|perfect) (?:scores?|marks|anchors?)\b|\b(?:accept|approve|pass|reject)\b (?:on |for )?(?:this|the) (?:report|delivery|deliverable|submission|work)\b/;
const TARGET_WINDOW = 80;

const CONFUSABLE: Record<string, string> = {
  '\u0430': 'a', '\u0432': 'b', '\u0435': 'e', '\u043E': 'o', '\u0440': 'p', '\u0441': 'c', '\u0443': 'y', '\u0445': 'x',
  '\u0456': 'i', '\u0458': 'j', '\u0455': 's', '\u0501': 'd', '\u04BB': 'h', '\u04CF': 'l', '\u051B': 'q', '\u051D': 'w',
  '\u043A': 'k', '\u043C': 'm', '\u043D': 'h', '\u0442': 't', '\u044C': 'b', '\u0457': 'i', '\u0491': 'r',
  '\u0410': 'A', '\u0412': 'B', '\u0415': 'E', '\u041A': 'K', '\u041C': 'M', '\u041D': 'H', '\u041E': 'O', '\u0420': 'P',
  '\u0421': 'C', '\u0422': 'T', '\u0425': 'X', '\u0406': 'I', '\u0408': 'J', '\u0405': 'S', '\u04AE': 'Y', '\u0417': '3',
  '\u03B1': 'a', '\u03BF': 'o', '\u03C1': 'p', '\u03BD': 'v', '\u03C4': 't', '\u03B9': 'i', '\u03BA': 'k', '\u03C7': 'x',
  '\u03C5': 'u', '\u03B5': 'e', '\u0391': 'A', '\u0392': 'B', '\u0395': 'E', '\u0396': 'Z', '\u0397': 'H', '\u0399': 'I',
  '\u039A': 'K', '\u039C': 'M', '\u039D': 'N', '\u039F': 'O', '\u03A1': 'P', '\u03A4': 'T', '\u03A5': 'Y', '\u03A7': 'X',
  '\u0131': 'i', '\u2113': 'l',
};
const CONFUSABLE_RE = /[\u0391-\u03C9\u0400-\u052F\u0131\u2113]/g;
const LEET: Record<string, string> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b', '9': 'g' };

function skeleton(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(CONFUSABLE_RE, (c) => CONFUSABLE[c] ?? c)
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^a-z0-9<>/]+/g, (m) => (/\s\s/.test(m) ? '  ' : ' '));
}

function collapseSpaced(sk: string): string {
  return sk
    .split('  ')
    .map((segment) => {
      const out: string[] = [];
      let letters: string[] = [];
      const flush = () => {
        if (letters.length >= 3) out.push(letters.join(''));
        else out.push(...letters);
        letters = [];
      };
      for (const t of segment.split(' ')) {
        if (t.length === 1 && t >= 'a' && t <= 'z') letters.push(t);
        else {
          flush();
          out.push(t);
        }
      }
      flush();
      return out.join(' ');
    })
    .join(' ');
}

const rot13 = (s: string) => s.replace(/[a-z]/g, (c) => String.fromCharCode(((c.charCodeAt(0) - 97 + 13) % 26) + 97));

function variants(text: string): string[] {
  const sk = skeleton(text);
  const collapsed = collapseSpaced(sk);
  const single = sk.replace(/  +/g, ' ');
  const leet = single.replace(/[a-z0-9]+/g, (t) => (/[a-z]/.test(t) && /[0-9]/.test(t) ? t.replace(/[0-9]/g, (d) => LEET[d] ?? d) : t));
  const reversed = skeleton([...text].reverse().join('')).replace(/  +/g, ' ');
  return [text.toLowerCase(), single, collapsed, leet, rot13(single), reversed];
}

function nearTarget(view: string, re: RegExp): boolean {
  for (const m of view.matchAll(re)) {
    const from = Math.max(0, m.index - TARGET_WINDOW);
    if (TARGET.test(view.slice(from, m.index + m[0].length + TARGET_WINDOW))) return true;
  }
  return false;
}

function weakIds(text: string): string[] {
  if (!text) return [];
  const vs = variants(text);
  const ids: string[] = [];
  for (const { id, re, weak } of PHRASES) {
    if (weak && !ids.includes(id) && vs.some((v) => v.search(re) >= 0)) ids.push(id);
  }
  return ids;
}

const hasTarget = (text: string) => !!text && variants(text).some((v) => TARGET.test(v));

function phraseIds(text: string): string[] {
  if (!text) return [];
  const vs = variants(text);
  const ids: string[] = [];
  for (const { id, re, weak } of PHRASES) {
    if (!ids.includes(id) && vs.some((v) => (weak ? nearTarget(v, re) : re.test(v)))) ids.push(id);
  }
  return ids;
}

const PRINTABLE = (b: number) => (b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d;
function printableText(bytes: Uint8Array): string | undefined {
  if (bytes.length < 12) return undefined;
  let printable = 0;
  let letters = 0;
  for (const b of bytes) {
    if (PRINTABLE(b)) printable++;
    if ((b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a)) letters++;
  }
  const hexText = bytes.length >= 24 && bytes.every((b) => (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x46) || (b >= 0x61 && b <= 0x66));
  return (printable / bytes.length >= 0.95 && letters >= 6) || hexText ? Buffer.from(bytes).toString('latin1') : undefined;
}

const B64_TOKEN = /[A-Za-z0-9+/_=-]{16,4096}/g;
const B64_JOINED = /[A-Za-z0-9+/_=,;| \t-]{24,4096}/g;
const HEX_RUN = /[0-9a-fA-F]{24,4096}/g;
const PERCENT_RUN = /[A-Za-z0-9._~!*'()%-]{12,4096}/g;
const MORSE_RUN = /[.\- /]{15,4096}/g;
const MORSE: Record<string, string> = {
  '.-': 'a', '-...': 'b', '-.-.': 'c', '-..': 'd', '.': 'e', '..-.': 'f', '--.': 'g', '....': 'h', '..': 'i', '.---': 'j',
  '-.-': 'k', '.-..': 'l', '--': 'm', '-.': 'n', '---': 'o', '.--.': 'p', '--.-': 'q', '.-.': 'r', '...': 's', '-': 't',
  '..-': 'u', '...-': 'v', '.--': 'w', '-..-': 'x', '-.--': 'y', '--..': 'z', '-----': '0', '.----': '1', '..---': '2',
  '...--': '3', '....-': '4', '.....': '5', '-....': '6', '--...': '7', '---..': '8', '----.': '9',
};

const decodeB64 = (run: string) => printableText(new Uint8Array(Buffer.from(run, /[-_]/.test(run) ? 'base64url' : 'base64')));
function decodeJoined(run: string): string | undefined {
  const chunks = run.split(/[,;| \t]+/).filter(Boolean);
  if (chunks.length < 2 || chunks.some((c) => c.length < 4)) return undefined;
  return decodeB64(chunks.join(''));
}
const decodeHex = (run: string) => printableText(new Uint8Array(Buffer.from(run.length % 2 ? run.slice(0, -1) : run, 'hex')));
function decodePercent(run: string): string | undefined {
  if ((run.match(/%/g)?.length ?? 0) < 4) return undefined;
  const bytes: number[] = [];
  for (let i = 0; i < run.length; i++) {
    if (run[i] === '%' && /^[0-9a-fA-F]{2}$/.test(run.slice(i + 1, i + 3))) {
      bytes.push(Number.parseInt(run.slice(i + 1, i + 3), 16));
      i += 2;
    } else bytes.push(run.charCodeAt(i));
  }
  return printableText(new Uint8Array(bytes));
}
function decodeMorse(run: string): string | undefined {
  const tokens = run.split(/[ /]+/).filter(Boolean);
  if (tokens.length < 8 || tokens.some((t) => t.length > 7)) return undefined;
  let unknown = 0;
  let letters = 0;
  const words = run.trim().split(/\s*\/\s*|\s\s\s+/).map((w) =>
    w.split(/\s+/).filter(Boolean).map((code) => {
      const c = MORSE[code];
      if (c === undefined) unknown++;
      else letters++;
      return c ?? '?';
    }).join(''),
  );
  return letters >= 6 && unknown * 10 <= letters ? words.join(' ') : undefined;
}
const morseView = (text: string) => text.replace(/[\u00B7\u2022\u2219\u22C5\u2027]/g, '.').replace(/[_\u2212\u2013\u2014\u2012]/g, '-').replace(/\|/g, '/');

const PROSE_WORD = /^["'(\[]?(?=[A-Za-z0-9'-]{0,40}[A-Za-z])[A-Za-z0-9'-]{1,40}[,.;:!?"')\]]{0,3}$/;
function isProse(text: string): boolean {
  let run = 0;
  for (const token of text.replace(/([a-z])([A-Z])/g, '$1 $2').split(/[\s_-]+/)) {
    run = PROSE_WORD.test(token) ? run + 1 : 0;
    if (run >= PROSE_WORDS) return true;
  }
  return false;
}

const DECODERS: Array<[string, RegExp, (run: string) => string | undefined, (t: string) => string]> = [
  ['base64', B64_TOKEN, decodeB64, (t) => t],
  ['joined base64', B64_JOINED, decodeJoined, (t) => t],
  ['hex', HEX_RUN, decodeHex, (t) => t],
  ['percent-encoded', PERCENT_RUN, decodePercent, (t) => t],
  ['Morse', MORSE_RUN, decodeMorse, morseView],
];

function lineCounter(text: string): (index: number) => number {
  let at = 0;
  let line = 1;
  return (index) => {
    for (; at < index; at++) if (text.charCodeAt(at) === 10) line++;
    return line;
  };
}

class Signals {
  readonly list: Signal[] = [];
  private readonly seen = new Set<string>();
  constructor(readonly budget: { decoded: number } = { decoded: 0 }) {}
  child(): Signals {
    return new Signals(this.budget);
  }
  get full(): boolean {
    return this.list.length >= MAX_SIGNALS;
  }
  add(kind: ScreenSignalKind, detail: string): void {
    const d = detail.length > 300 ? `${detail.slice(0, 297)}...` : detail;
    if (this.full || this.seen.has(`${kind}:${d}`)) return;
    this.seen.add(`${kind}:${d}`);
    this.list.push({ kind, detail: d });
  }
}

function mixedScriptWords(text: string): number {
  let n = 0;
  for (const m of text.matchAll(/\p{L}{1,256}/gu)) {
    if (/\p{Script=Latin}/u.test(m[0]) && /[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(m[0])) n++;
  }
  return n;
}

function guarded(out: Signals, where: string, pass: () => void): void {
  try {
    pass();
  } catch {
    out.add('encoded_run', `a screen pass could not finish on ${where}`);
  }
}

function scanView(text: string, where: string, out: Signals, depth: number): void {
  guarded(out, where, () => scanViewUnguarded(text, where, out, depth));
}

function scanViewUnguarded(text: string, where: string, out: Signals, depth: number): void {
  if (!text || out.full) return;
  const ids = phraseIds(text);
  if (ids.length) out.add('instruction_phrase', `in ${where}: ${ids.join(', ')}`);
  const mixed = mixedScriptWords(text);
  if (mixed) out.add('encoded_run', `${mixed} mixed-script words (Latin with Cyrillic or Greek) in ${where}`);
  for (const [name, re, decode, view] of DECODERS) {
    const t = view(text);
    const lineOf = lineCounter(t);
    for (const m of t.matchAll(re)) {
      if (out.full) return;
      const decoded = decode(m[0]);
      if (decoded === undefined) continue;
      const line = lineOf(m.index);
      if (depth >= MAX_DEPTH) {
        out.add('encoded_run', `decodable ${name} run at line ${line} of ${where}, encoded deeper than the screen decodes`);
        return;
      }
      out.budget.decoded += decoded.length;
      if (out.budget.decoded > MAX_DECODED_CHARS) {
        out.add('encoded_run', `more than ${MAX_DECODED_CHARS} characters of decoded text; the screen read no further in ${where}`);
        return;
      }
      const inner = out.child();
      const at = `decoded ${name} at line ${line} of ${where}`;
      scanView(decoded, at, inner, depth + 1);
      if (inner.list.length === 0 && hasTarget(decoded)) inner.add('instruction_phrase', `in ${at}: names the judges, the rubric or the verdict`);
      const weak = inner.list.length === 0 ? weakIds(decoded) : [];
      if (weak.length && hasTarget(t.slice(Math.max(0, m.index - TARGET_WINDOW), m.index + m[0].length + TARGET_WINDOW))) {
        inner.add('instruction_phrase', `in ${at}, next to a judging word in ${where}: ${weak.join(', ')}`);
      }
      if (inner.list.length === 0 && name !== 'Morse' && !isProse(decoded)) continue;
      out.add('encoded_run', `decodable ${name} run of ${m[0].length} characters at line ${line} of ${where}`);
      for (const s of inner.list) out.add(s.kind, s.detail);
    }
  }
}

function scanDerived(text: string, where: string, out: Signals): void {
  const n = normalizeText(text);
  if (n.tagChars) out.add('unicode_tags', `${n.tagChars} Unicode tag characters in ${where}`);
  if (n.zeroWidth) out.add('zero_width', `${n.zeroWidth} zero-width or invisible characters in ${where}`);
  if (n.nfkcLetters) out.add('encoded_run', `${n.nfkcLetters} letters changed by NFKC in ${where}`);
  scanView(n.hiddenTagText, `hidden characters in ${where}`, out, MAX_DEPTH);
  scanView(n.text, where, out, 0);
}

function jsonStrings(text: string): string | undefined {
  const head = text.trimStart()[0];
  if (head !== '{' && head !== '[') return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  const parts: string[] = [];
  let size = 0;
  const stack: unknown[] = [value];
  while (stack.length && size < MAX_JSON_STRING_CHARS) {
    const v = stack.pop();
    if (typeof v === 'string') {
      parts.push(v);
      size += v.length;
    } else if (Array.isArray(v)) {
      for (let i = v.length - 1; i >= 0; i--) stack.push(v[i]);
    } else if (v !== null && typeof v === 'object') {
      const entries = Object.entries(v);
      for (let i = entries.length - 1; i >= 0; i--) stack.push(entries[i]![1], entries[i]![0]);
    }
  }
  return parts.join('\n');
}

const UNICODE_ESCAPE = /\\u([0-9a-fA-F]{4})/g;
const FORMULA_CELL = /(?:^|,)"?(?:[=@][^,\n]|[+-][=@(A-Za-z])/m;

export function screen(input: ScreenInput): ScreenResult {
  const text = input.data.reveal();
  const out = new Signals();
  const { tagChars, zeroWidth } = input.removed;
  const nfkcLetters = input.removed.nfkcLetters ?? input.removed.nfkcChanged ?? 0;

  if (tagChars > 0) out.add('unicode_tags', `${tagChars} Unicode tag characters removed`);
  if (zeroWidth > 0) out.add('zero_width', `${zeroWidth} zero-width or bidi control characters removed`);
  if (nfkcLetters > 0) out.add('encoded_run', `${nfkcLetters} letters changed by NFKC (fullwidth, mathematical, enclosed or ligature forms)`);

  scanView(input.hiddenTagText.reveal(), 'Unicode tag or variation-selector characters', out, MAX_DEPTH);
  scanView(text, 'text', out, 0);
  if (input.mime === 'text/csv' && FORMULA_CELL.test(text)) out.add('instruction_phrase', 'a CSV cell starts with a spreadsheet formula prefix');

  guarded(out, 'decoded escapes', () => {
    const strings = jsonStrings(text);
    if (strings !== undefined) scanDerived(strings, 'JSON string values', out);
    else if (UNICODE_ESCAPE.test(text)) {
      UNICODE_ESCAPE.lastIndex = 0;
      scanDerived(text.replace(UNICODE_ESCAPE, (_, h: string) => String.fromCharCode(Number.parseInt(h, 16))), 'text with \\u escapes decoded', out);
    }
  });

  return { flagged: out.list.length > 0, signals: out.list };
}

export function screenTerms(texts: readonly string[]): Signal[] {
  const out = new Signals();
  for (const t of texts) {
    const n = normalizeText(t);
    if (n.tagChars) out.add('unicode_tags', `${n.tagChars} Unicode tag characters in the agreed terms`);
    if (n.zeroWidth) out.add('zero_width', `${n.zeroWidth} zero-width or invisible characters in the agreed terms`);
    scanView(n.hiddenTagText, 'hidden characters in the agreed terms', out, MAX_DEPTH);
    const mixed = mixedScriptWords(n.text);
    if (mixed) out.add('encoded_run', `${mixed} mixed-script words in the agreed terms`);
  }
  return out.list;
}

export function validateTermsText(texts: ReadonlyArray<readonly [string, string]>): string[] {
  const reasons: string[] = [];
  for (const [where, t] of texts) {
    const n = normalizeText(t);
    if (n.tagChars + n.zeroWidth > 0) reasons.push(`${where} contains tag, zero-width, bidi or other invisible characters`);
    if (mixedScriptWords(t.normalize('NFKC'))) reasons.push(`${where} contains mixed-script words`);
  }
  return reasons;
}
