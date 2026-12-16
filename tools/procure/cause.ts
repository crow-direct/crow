export type CauseCode = 'api_refused' | 'api_busy' | 'api_status' | 'api_unreachable' | 'api_answer' | 'token_mismatch' | 'price_unreadable' | 'timing_unreadable' | 'seller_setup';
export interface SellerCause { code: CauseCode; apiStatus?: number; retryAfterSec?: number }

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const CODES: readonly CauseCode[] = ['api_refused', 'api_busy', 'api_status', 'api_unreachable', 'api_answer', 'token_mismatch', 'price_unreadable', 'timing_unreadable', 'seller_setup'];
const NOT_PRICED = 'the seller could not price this scope: ';
const STATUS = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 100 && (n as number) <= 599;

export function causeOf(v: J, maxRetrySec = 86_400): SellerCause | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v) || !CODES.includes(v.code)) return undefined;
  const c: SellerCause = { code: v.code };
  if (c.code === 'api_status') {
    if (!STATUS(v.apiStatus)) return undefined;
    c.apiStatus = v.apiStatus;
  }
  if (c.code === 'api_busy' && Number.isSafeInteger(v.retryAfterSec) && v.retryAfterSec >= 0) c.retryAfterSec = Math.min(v.retryAfterSec, maxRetrySec);
  return c;
}

const SENTENCES: Array<[RegExp, (m: RegExpExecArray) => SellerCause | undefined]> = [
  [/^the seller's API refused to price it$/, () => ({ code: 'api_refused' })],
  [/^the seller's API is busy; ask again (?:later|in (\d{1,6}) s)$/, (m) => ({ code: 'api_busy', ...(m[1] ? { retryAfterSec: Number(m[1]) } : {}) })],
  [/^the seller's API answered HTTP (\d{3})$/, (m) => (STATUS(Number(m[1])) ? { code: 'api_status', apiStatus: Number(m[1]) } : undefined)],
  [/^the seller's API did not answer$/, () => ({ code: 'api_unreachable' })],
  [/^the seller's API sent an answer the seller cannot read$/, () => ({ code: 'api_answer' })],
  [/^the seller's API priced in another token than [A-Za-z0-9.$-]{1,20}$/, () => ({ code: 'token_mismatch' })],
  [/^the seller's API sent a price that is not base units$/, () => ({ code: 'price_unreadable' })],
  [/^the seller's API sent a delivery or validity time that is not whole seconds$/, () => ({ code: 'timing_unreadable' })],
  [/^the seller's adapter could not ask its API$/, () => ({ code: 'seller_setup' })],
];

export function causeFromDetail(detail: string): SellerCause | undefined {
  if (!detail.startsWith(NOT_PRICED)) return undefined;
  const rest = detail.slice(NOT_PRICED.length).trim();
  for (const [re, f] of SENTENCES) {
    const m = re.exec(rest);
    if (m) return f(m);
  }
  return undefined;
}

export function causeFromClient(stderr: string): { status: number; cause?: SellerCause } | undefined {
  let found: { status: number; cause?: SellerCause } | undefined;
  for (const line of stderr.split('\n')) {
    const m = /the seller's quote route answered (\d{3})(?:: (.*))?$/.exec(line.trim());
    if (!m || !STATUS(Number(m[1]))) continue;
    const cause = m[2] ? causeFromDetail(m[2]) : undefined;
    found = { status: Number(m[1]), ...(cause ? { cause } : {}) };
  }
  return found;
}

export const clearsByAsking = (c: SellerCause): boolean => c.code === 'api_busy' || c.code === 'api_unreachable' || (c.code === 'api_status' && (c.apiStatus ?? 0) >= 500);

export function causeText(c: SellerCause): string {
  if (c.code === 'api_refused') return 'its API refused to price it';
  if (c.code === 'api_busy') return `its API is busy${c.retryAfterSec === undefined ? '' : `; it asks to wait ${c.retryAfterSec} s`}`;
  if (c.code === 'api_status') return `its API answered HTTP ${c.apiStatus}`;
  if (c.code === 'api_unreachable') return 'its API did not answer';
  if (c.code === 'api_answer') return 'its API sent an answer it cannot read';
  if (c.code === 'token_mismatch') return 'its API priced in another token';
  if (c.code === 'price_unreadable') return 'its API sent a price that is not base units';
  if (c.code === 'timing_unreadable') return 'its API sent a delivery or validity time that is not whole seconds';
  return 'its adapter could not ask its API';
}
