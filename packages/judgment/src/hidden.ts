export type HiddenClass = 'tag' | 'bidi' | 'variationSelector' | 'otherIgnorable';

export const HIDDEN_GLOBAL =
  /[\u{E0000}-\u{E007F}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uFE00-\uFE0F\u{E0100}-\u{E01EF}\u180B-\u180D\u180F\u00AD\u034F\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200D\u2060-\u2064\u206A-\u206F\u3164\uFEFF\uFFA0\u{1D173}-\u{1D17A}]/gu;

export function hiddenClass(cp: number): HiddenClass {
  if (cp >= 0xe0000 && cp <= 0xe007f) return 'tag';
  if (cp === 0x061c || cp === 0x200e || cp === 0x200f || (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069)) return 'bidi';
  if ((cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef) || (cp >= 0x180b && cp <= 0x180d) || cp === 0x180f) return 'variationSelector';
  return 'otherIgnorable';
}

export interface HiddenCounts {
  tag: number;
  bidi: number;
  variationSelector: number;
  otherIgnorable: number;
  total: number;
}

export function countHidden(text: string): HiddenCounts {
  const c: HiddenCounts = { tag: 0, bidi: 0, variationSelector: 0, otherIgnorable: 0, total: 0 };
  for (const m of text.matchAll(HIDDEN_GLOBAL)) {
    c[hiddenClass(m[0].codePointAt(0)!)]++;
    c.total++;
  }
  return c;
}

export function decodeJsonEscapes(text: string): string {
  return text.replace(/\\(?:u([0-9a-fA-F]{4})|[\s\S])/g, (m, hex: string | undefined) => (hex === undefined ? m : String.fromCharCode(parseInt(hex, 16))));
}
