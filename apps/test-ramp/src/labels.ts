export const LABEL_MAX_BYTES = 64;

export function cleanLabel(input: unknown, fallback: string): string {
  const t = typeof input === 'string' ? input.normalize('NFC').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}︀-️\u{E0100}-\u{E01EF}]/gu, '').replace(/\s+/g, ' ').trim() : '';
  const enc = new TextEncoder();
  const cps = Array.from(t);
  while (cps.length && enc.encode(cps.join('')).length > 64) cps.pop();
  return cps.join('').trim() || fallback;
}

export function defaultLabel(base: string, d: Date): string {
  const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()];
  const two = (n: number) => String(n).padStart(2, '0');
  return `${base} · ${d.getDate()} ${month} ${d.getFullYear()}, ${two(d.getHours())}:${two(d.getMinutes())}`;
}
