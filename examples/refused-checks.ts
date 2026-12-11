import { validateCheck, type JudgmentCheck } from '@holdback/judgment';
import { plain } from './plain.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface RefusedCheck {
  at: number;
  id: string | undefined;
  why: string;
}

export function checkRefusal(check: J): string | undefined {
  try {
    return validateCheck(check as JudgmentCheck);
  } catch {
    return 'the engine could not read the check';
  }
}

export function refusedChecks(checks: J, skip: (check: J) => boolean = () => false): RefusedCheck[] {
  if (!Array.isArray(checks)) return [];
  const out: RefusedCheck[] = [];
  checks.forEach((c: J, at) => {
    if (c === null || typeof c !== 'object' || typeof c.type !== 'string' || skip(c)) return;
    const why = checkRefusal(c);
    if (why !== undefined) out.push({ at, id: typeof c.id === 'string' ? c.id : undefined, why });
  });
  return out;
}

export const refusedText = (r: RefusedCheck): string =>
  `the check ${r.id === undefined ? 'with no id' : JSON.stringify(plain(r.id).slice(0, 80))} is one Crow's checks refuse (${plain(r.why)}), so no delivery can pass it`;

export const refusedTexts = (checks: J): string[] => refusedChecks(checks).map(refusedText);
