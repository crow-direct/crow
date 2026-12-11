import { preflightDelivery, validateCheck } from '@holdback/judgment';
import { plain, type J } from './goal-kit.ts';

export type Format = 'text/csv' | 'application/json' | 'text/plain' | 'text/markdown';

export function checkProblem(check: J): string | undefined {
  if (typeof check?.type !== 'string') return 'a check needs a type';
  try {
    return validateCheck(check);
  } catch (e) {
    return `malformed (${(e as Error).message})`;
  }
}

export function workProblem(work: string, format: Format, checks: J[], rubric: J): string | undefined {
  const p = preflightDelivery({ plaintext: new TextEncoder().encode(work), mime: format, format, acceptance: { deterministicChecks: checks, rubric } as J });
  if (p.refused) return plain(p.refused.detail, 200);
  const failed = p.deterministic.filter((x) => x.required && !x.passed).map((x) => plain(x.checkId, 40));
  return failed.length ? `the checks ${failed.join(', ')} fail` : undefined;
}
