export function finality(appealWindowSec: string | number | undefined, appealBy?: string): string {
  const window = Number(appealWindowSec ?? 0);
  if (window === 0) return 'final at the decision, since the terms have no appeal window';
  return `final at ${appealBy ?? 'the end of the appeal window'}, when the ${window} s appeal window closes, with nobody needing to act`;
}
