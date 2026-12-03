const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g;
const INVISIBLE = /[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]|[\u{e0000}-\u{e007f}]/gu;
const LINE_BREAKS = /\r\n|[\r\n\u2028\u2029]/g;
const NOT_TEXT = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Cn}]/gu;

export const plain = (s: string): string => s.replace(LINE_BREAKS, ' ').replace(CONTROLS, '').replace(INVISIBLE, '');

export const REASON_MAX_CHARS = 200;

export function quotedWords(v: unknown, max = REASON_MAX_CHARS): string | undefined {
  if (typeof v !== 'string') return undefined;
  const text = plain(v.slice(0, max * 8)).normalize('NFC').replace(NOT_TEXT, '').replace(/\s+/gu, ' ').trim();
  if (text === '') return undefined;
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join('').trimEnd();
}
