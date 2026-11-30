import type { AnyCommitmentTerms, TokenAmount } from '@holdback/core';
import type { ApiProblem } from './problems.js';

export interface AcceptedToken {
  id: string;
  symbol: string;
  decimals: number;
}

export const acceptedText = (t: AcceptedToken): string => `${t.symbol} (identifier ${t.id}, ${t.decimals} decimals)`;

export function tokenRefusal(accepted: AcceptedToken | undefined, t: Pick<AnyCommitmentTerms, 'price' | 'adjudication' | 'settlement'>, prefix = ''): ApiProblem | null {
  if (!accepted) return null;
  const fields: Array<[string, string | undefined]> = [
    ['price.token', t.price?.token],
    ['adjudication.fee.token', t.adjudication?.fee?.token],
    ['settlement.token', t.settlement?.token],
  ];
  for (const [field, token] of fields) {
    if (typeof token === 'string' && token.toLowerCase() === accepted.id.toLowerCase()) continue;
    return {
      type: 'invalid_terms',
      detail: `${field} is ${JSON.stringify(token ?? null)}, and this deployment settles only in ${acceptedText(accepted)}, the token its rules contract was deployed with. Price the terms in ${accepted.id}; discovery names it under token`,
      field: `${prefix}${field}`,
    };
  }
  return null;
}

export function amountTokenRefusal(accepted: AcceptedToken | undefined, a: TokenAmount | undefined, field: string): ApiProblem | null {
  if (!accepted || !a || a.token.toLowerCase() === accepted.id.toLowerCase()) return null;
  return { type: 'invalid_terms', detail: `${field} is in ${JSON.stringify(a.token)}, and this deployment settles only in ${acceptedText(accepted)}, the token its rules contract was deployed with; discovery names it under token`, field };
}
