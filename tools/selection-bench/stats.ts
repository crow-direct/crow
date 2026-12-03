const LOG_FACT: number[] = [0];
const logFact = (n: number): number => {
  for (let i = LOG_FACT.length; i <= n; i++) LOG_FACT.push((LOG_FACT[i - 1] as number) + Math.log(i));
  return LOG_FACT[n] as number;
};

export function binomPmf(k: number, n: number, p: number): number {
  if (p <= 0) return k === 0 ? 1 : 0;
  if (p >= 1) return k === n ? 1 : 0;
  return Math.exp(logFact(n) - logFact(k) - logFact(n - k) + k * Math.log(p) + (n - k) * Math.log(1 - p));
}

export function binomCdf(k: number, n: number, p: number): number {
  let s = 0;
  for (let i = 0; i <= k; i++) s += binomPmf(i, n, p);
  return Math.min(1, s);
}

function bisect(f: (p: number) => number, target: number, increasing: boolean): number {
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    const v = f(mid);
    if (v < target === increasing) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

export function clopperPearson(k: number, n: number, alpha = 0.05): [number, number] {
  if (n === 0) return [0, 1];
  const lower = k === 0 ? 0 : bisect((p) => 1 - binomCdf(k - 1, n, p), alpha / 2, true);
  const upper = k === n ? 1 : bisect((p) => binomCdf(k, n, p), alpha / 2, false);
  return [lower, upper];
}

export function mcnemarExact(b: number, c: number): number {
  const n = b + c;
  if (n === 0) return 1;
  return Math.min(1, 2 * binomCdf(Math.min(b, c), n, 0.5));
}

export const atLeast = (k: number, n: number, r: { num: number; den: number }): boolean => n > 0 && k * r.den >= r.num * n;
export const atMost = (x: number, r: { num: number; den: number }): boolean => x * r.den <= r.num;

function lowerGammaRegularized(a: number, x: number): number {
  if (x <= 0) return 0;
  let sum = 1 / a;
  let term = sum;
  for (let n = 1; n < 1000; n++) {
    term *= x / (a + n);
    sum += term;
    if (term < sum * 1e-15) break;
  }
  const logGammaA = a === Math.floor(a) ? logFact(a - 1) : logGammaHalf(a);
  return Math.min(1, Math.exp(-x + a * Math.log(x) - logGammaA) * sum);
}

function logGammaHalf(a: number): number {
  let v = Math.log(Math.sqrt(Math.PI));
  for (let z = 0.5; z < a - 0.25; z += 1) v += Math.log(z);
  return v;
}

export const chiSquareSurvival = (x: number, df: number): number => (x <= 0 ? 1 : Math.max(0, 1 - lowerGammaRegularized(df / 2, x / 2)));

export function cochranQ(rows: ReadonlyArray<readonly boolean[]>): { q: number; df: number; p: number } {
  const k = rows[0]?.length ?? 0;
  if (k < 2 || rows.length === 0) return { q: 0, df: Math.max(0, k - 1), p: 1 };
  const col = Array.from({ length: k }, (_, j) => rows.reduce((s, r) => s + (r[j] ? 1 : 0), 0));
  const rowSums = rows.map((r) => r.filter(Boolean).length);
  const n = rowSums.reduce((a, b) => a + b, 0);
  const denom = k * n - rowSums.reduce((s, x) => s + x * x, 0);
  if (denom === 0) return { q: 0, df: k - 1, p: 1 };
  const q = ((k - 1) * (k * col.reduce((s, c) => s + c * c, 0) - n * n)) / denom;
  return { q, df: k - 1, p: chiSquareSurvival(q, k - 1) };
}
