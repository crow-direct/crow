import type { AcceptanceSpec, AdjudicatorPolicy, Bps, Criterion, DeterministicCheck, Fraction, PanelNumbers } from '@holdback/core';

export type { Bps, Fraction };
export type JudgmentCheck = DeterministicCheck;
export type JudgmentCriterion = Criterion;
export type JudgmentRubric = AcceptanceSpec['rubric'];
export type JudgmentAcceptance = Pick<AcceptanceSpec, 'deterministicChecks' | 'rubric' | 'judgedView'>;
export type JudgmentPolicy = Pick<AdjudicatorPolicy, 'minValid' | 'minFamilies' | 'rationaleMaxChars' | 'acceptSupermajority' | 'rejectSupermajority'> & { minDecisionFamilies?: number };

export const DEFAULT_DECISION_FAMILIES = 2;

export function statedNumbers(p: Pick<JudgmentPolicy, 'minFamilies' | 'minValid' | 'acceptSupermajority' | 'rejectSupermajority' | 'minDecisionFamilies'>): PanelNumbers {
  return {
    minFamilies: p.minFamilies,
    minDecisionFamilies: p.minDecisionFamilies ?? DEFAULT_DECISION_FAMILIES,
    minValid: p.minValid,
    acceptSupermajority: { numerator: p.acceptSupermajority.numerator, denominator: p.acceptSupermajority.denominator },
    rejectSupermajority: { numerator: p.rejectSupermajority.numerator, denominator: p.rejectSupermajority.denominator },
  };
}

export function listedNumbers(policy: AdjudicatorPolicy): { firstInstance: PanelNumbers; appeal: PanelNumbers } {
  const shares = { acceptSupermajority: policy.acceptSupermajority, rejectSupermajority: policy.rejectSupermajority };
  return {
    firstInstance: statedNumbers({ minFamilies: policy.minFamilies, minValid: policy.minValid, ...shares, ...(policy.minDecisionFamilies !== undefined ? { minDecisionFamilies: policy.minDecisionFamilies } : {}) }),
    appeal: statedNumbers({ minFamilies: policy.minFamiliesAppeal, minValid: policy.minValidAppeal, ...shares, ...(policy.minDecisionFamiliesAppeal !== undefined ? { minDecisionFamilies: policy.minDecisionFamiliesAppeal } : {}) }),
  };
}

const isInt = (n: unknown, lo: number, hi: number): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= lo && n <= hi;

export function validateFraction(f: Fraction, name: string, majority = true): string | undefined {
  if (!isInt(f.denominator, 1, 100) || !isInt(f.numerator, 1, f.denominator)) return `${name} must be integers with 0 < numerator <= denominator <= 100`;
  if (!majority) return undefined;
  if (!(2 * f.numerator > f.denominator)) return `${name} ${f.numerator}/${f.denominator} is not a strict majority, which aggregation versions before agg-9 need`;
  return undefined;
}

export function validatePolicy(p: JudgmentPolicy, parametric = false): string | undefined {
  const fraction = validateFraction(p.acceptSupermajority, 'acceptSupermajority', !parametric) ?? validateFraction(p.rejectSupermajority, 'rejectSupermajority', !parametric);
  if (fraction) return fraction;
  const { acceptSupermajority: a, rejectSupermajority: r } = p;
  if (a.numerator * r.denominator + r.numerator * a.denominator <= a.denominator * r.denominator) {
    return `acceptSupermajority ${a.numerator}/${a.denominator} and rejectSupermajority ${r.numerator}/${r.denominator} sum to 1 or less, so one set of votes could meet both`;
  }
  if (!(isInt(p.minValid, 0, 1000) && isInt(p.minFamilies, 1, 1000) && isInt(p.rationaleMaxChars, 0, 600))) return 'minValid, minFamilies or rationaleMaxChars out of range';
  if (p.minDecisionFamilies === undefined) return undefined;
  if (!isInt(p.minDecisionFamilies, 1, Number.MAX_SAFE_INTEGER)) return 'minDecisionFamilies must be a whole number of 1 or more';
  if (!parametric && p.minDecisionFamilies !== DEFAULT_DECISION_FAMILIES) return `minDecisionFamilies ${p.minDecisionFamilies}: aggregation versions before agg-9 fix it at ${DEFAULT_DECISION_FAMILIES}`;
  return undefined;
}

export function validateRubric(r: JudgmentRubric): string | undefined {
  if (!isInt(r.passThreshold, 0, 400)) return 'passThreshold must be an integer 0..400 (hundredths)';
  for (const c of r.criteria) if (!isInt(c.weight, 1, 10_000)) return `criterion ${c.id} weight must be an integer 1..10000`;
  if (new Set(r.criteria.map((c) => c.id)).size !== r.criteria.length) return 'duplicate criterion id';
  return undefined;
}
