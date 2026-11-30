const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g;
const INVISIBLE = /[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]|[\u{e0000}-\u{e007f}]/gu;
const LINE_BREAKS = /\r\n|[\r\n\u2028\u2029]/g;

export const plain = (s: string): string => s.replace(LINE_BREAKS, ' ').replace(CONTROLS, '').replace(INVISIBLE, '');
