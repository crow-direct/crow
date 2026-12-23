import { countHidden, type HiddenCounts } from '../hidden.js';

export const ALSO_COUNTED = /[\u2065\uFFF0-\uFFFB\u{1BCA0}-\u{1BCA3}\u{E0080}-\u{E00FF}\u{E01F0}-\u{E0FFF}]/gu;

export function countHiddenCharacters(text: string): HiddenCounts {
  const counts = countHidden(text);
  const more = text.match(ALSO_COUNTED)?.length ?? 0;
  return more === 0 ? counts : { ...counts, otherIgnorable: counts.otherIgnorable + more, total: counts.total + more };
}
