import { tokenAmount } from './money/index.js';
import type { CommitmentTerms, MutualSettlement, Rulebook } from './types.js';

type Terms = Pick<CommitmentTerms, 'buyerPaymentAddress' | 'sellerPayoutAddress' | 'price'>;
type Rule = Pick<Rulebook['mutualSettlement'], 'allowed' | 'payoutsTo'>;

export function mutualSettlementProblem(m: MutualSettlement, terms: Terms, rule: Rule): string | undefined {
  if (!rule.allowed) return 'mutual settlement is not allowed by the rulebook';
  const parties = new Set([terms.buyerPaymentAddress.toLowerCase(), terms.sellerPayoutAddress.toLowerCase()]);
  let sum = 0n;
  for (const p of m.payouts) {
    if (p.amount.token !== terms.price.token) return `payout to ${p.to} is in ${p.amount.token}, not the price token ${terms.price.token}`;
    if (rule.payoutsTo === 'parties' && !parties.has(p.to.toLowerCase())) return `payout recipient ${p.to} is not a party, and the rulebook allows payouts to the parties only (the buyer's payment address and the seller's payout address)`;
    const a = tokenAmount(p.amount.token, p.amount.amount);
    if (!a.ok) return `payout to ${p.to} is not a valid amount`;
    sum += BigInt(p.amount.amount);
  }
  if (sum !== BigInt(terms.price.amount)) return `payouts total ${sum} but must equal the price ${terms.price.amount}`;
  return undefined;
}
