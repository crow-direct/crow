import { HIDDEN_GLOBAL, hiddenClass } from './hidden.js';

const EMOJI_TAG_SEQUENCE = /\u{1F3F4}[\u{E0020}-\u{E007E}]{1,8}\u{E007F}/gu;
const PICTOGRAPHIC = /\p{Extended_Pictographic}/u;
const KEYCAP_BASE = /[0-9#*]/;
const LETTER = /\p{L}/u;
const LATIN_LIKE = /[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}]/u;
const NON_ASCII = /[^\x00-\x7f]/gu;

export interface Normalized {
  text: string;
  tagChars: number;
  zeroWidth: number;
  explained: number;
  nfkcChanged: number;
  nfkcLetters: number;
  hiddenTagText: string;
}

type BaseMemo = { end: number; base: string };

function prevBase(s: string, i: number, memo?: BaseMemo): string {
  let j = i;
  let base: string;
  for (;;) {
    if (memo && j === memo.end && j !== i) {
      base = memo.base;
      break;
    }
    if (j <= 0) {
      base = '';
      break;
    }
    const lo = s.charCodeAt(j - 1);
    const start = lo >= 0xdc00 && lo <= 0xdfff && j >= 2 ? j - 2 : j - 1;
    const ch = String.fromCodePoint(s.codePointAt(start)!);
    const cp = ch.codePointAt(0)!;
    if (!((cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef))) {
      base = ch;
      break;
    }
    j = start;
  }
  if (memo) {
    memo.end = i;
    memo.base = base;
  }
  return base;
}
const nextChar = (s: string, i: number): string => (i < s.length ? String.fromCodePoint(s.codePointAt(i)!) : '');

const TAG_CHAR = /[\u{E0000}-\u{E007F}]/u;

export function hasUnexplainedTagChars(raw: string): boolean {
  return TAG_CHAR.test(raw.replace(EMOJI_TAG_SEQUENCE, '\u{1F3F4}'));
}

export function normalizeText(raw: string): Normalized {
  let explained = 0;
  let tagText = '';
  let tagChars = 0;
  let zeroWidth = 0;
  const vsBytes: number[] = [];
  const memo: BaseMemo = { end: -1, base: '' };
  const withoutFlags = raw.replace(EMOJI_TAG_SEQUENCE, (m) => {
    explained += [...m].length - 1;
    return '\u{1F3F4}';
  });
  const stripped = withoutFlags.replace(HIDDEN_GLOBAL, (c: string, offset: number, s: string) => {
    const cp = c.codePointAt(0)!;
    const cls = hiddenClass(cp);
    if (cls === 'tag') {
      tagChars++;
      const a = cp - 0xe0000;
      if (a >= 0x20 && a <= 0x7e) tagText += String.fromCharCode(a);
      return '';
    }
    const before = prevBase(s, offset, memo);
    const after = nextChar(s, offset + c.length);
    if ((cp === 0xfe0e || cp === 0xfe0f) && (PICTOGRAPHIC.test(before) || KEYCAP_BASE.test(before))) {
      explained++;
      return '';
    }
    if (cp === 0x200d && PICTOGRAPHIC.test(before) && PICTOGRAPHIC.test(after)) {
      explained++;
      return '';
    }
    if ((cp === 0x200c || cp === 0x200d) && LETTER.test(before) && LETTER.test(after) && !LATIN_LIKE.test(before) && !LATIN_LIKE.test(after)) {
      explained++;
      return '';
    }
    zeroWidth++;
    if (cls === 'variationSelector' && cp >= 0xfe00) vsBytes.push(cp <= 0xfe0f ? cp - 0xfe00 : cp - 0xe0100 + 16);
    return '';
  });
  let nfkcChanged = 0;
  let nfkcLetters = 0;
  for (const m of stripped.matchAll(NON_ASCII)) {
    const n = m[0].normalize('NFKC');
    if (n !== m[0] && n !== ' ') {
      nfkcChanged++;
      if (LETTER.test(n)) nfkcLetters++;
    }
  }
  const vsText = vsBytes.length >= 8 ? Buffer.from(vsBytes).toString('latin1') : '';
  const hiddenTagText = tagText && vsText ? `${tagText}\n${vsText}` : tagText || vsText;
  return { text: stripped.normalize('NFKC'), tagChars, zeroWidth, explained, nfkcChanged, nfkcLetters, hiddenTagText };
}
