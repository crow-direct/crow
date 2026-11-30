import { mulBps, type BaseUnits } from './money/index.js';
import type { OperatorFeeSchedule, TokenAmount } from './types.js';

export type { OperatorFeeSchedule } from './types.js';

export function operatorFeeDue(price: TokenAmount, s: OperatorFeeSchedule): TokenAmount {
  const zero = { token: price.token, amount: '0' as BaseUnits };
  if (price.token !== s.token) return zero;
  const share = mulBps(price, BigInt(s.bps), 'ceil');
  if (!share.ok) throw new RangeError(`operator fee schedule: ${share.error.kind}`);
  let fee = BigInt(share.value.amount);
  if (fee < BigInt(s.min)) fee = BigInt(s.min);
  if (s.max !== null && fee > BigInt(s.max)) fee = BigInt(s.max);
  return { token: price.token, amount: fee.toString() as BaseUnits };
}

export function operatorFeeRule(s: OperatorFeeSchedule, fmt: (amount: string) => string): string {
  const cap = s.max === null ? '' : `, at most ${fmt(s.max)}`;
  return `${s.bps} bp of the price rounded up, at least ${fmt(s.min)}${cap}`;
}
