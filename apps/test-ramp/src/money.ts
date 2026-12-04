const WHOLE_USD = /^[1-9][0-9]{0,8}$/;

export const BASE_UNITS_PER_CENT = 10_000n;

export function usdToCents(usd: string): bigint {
  if (!WHOLE_USD.test(usd)) throw new RangeError('usd must be a whole number of test dollars as a decimal string, such as "25"');
  return BigInt(usd) * 100n;
}

export function centsToBaseUnits(cents: bigint): bigint {
  if (cents <= 0n) throw new RangeError('cents must be positive');
  return cents * BASE_UNITS_PER_CENT;
}
