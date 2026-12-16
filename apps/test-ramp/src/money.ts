const WHOLE_USD = /^[1-9][0-9]{0,8}$/;

export const BASE_UNITS_PER_CENT = 10_000n;

export function usdToCents(usd: string): bigint {
  if (!WHOLE_USD.test(usd)) throw new RangeError('Enter a whole dollar amount, such as 25.');
  return BigInt(usd) * 100n;
}

export function centsToBaseUnits(cents: bigint): bigint {
  if (cents <= 0n) throw new RangeError('cents must be positive');
  return cents * BASE_UNITS_PER_CENT;
}

export function baseUnitsToUsd(baseUnits: bigint): string {
  const cents = baseUnits / BASE_UNITS_PER_CENT;
  const dollars = (cents / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `$${dollars}.${(cents % 100n).toString().padStart(2, '0')}`;
}

export function exactUsd(baseUnits: bigint): string {
  const rest = (baseUnits % BASE_UNITS_PER_CENT).toString().padStart(4, '0').replace(/0+$/, '');
  return `${baseUnitsToUsd(baseUnits)}${rest}`;
}
