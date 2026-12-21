export function amountInTestDollars(amount) {
  const subunits = BigInt(amount);
  const cents = (subunits % 1000000n) / 10000n;
  return subunits / 1000000n + '.' + cents.toString().padStart(2, '0') + ' tUSD';
}
