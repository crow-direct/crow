import { quotedWords } from './plain.ts';

export const PROBLEMS: Readonly<Record<string, string>> = Object.freeze({
  invalid_signature: 'a signature does not verify',
  scope_exceeded: "the signer's mandate does not cover this",
  mandate_expired: "the signer's mandate has expired",
  nonce_reused: 'this nonce was already used',
  rulebook_unknown: 'the club or its rulebook is unknown',
  invalid_terms: 'the request or the terms are malformed',
  deadline_passed: 'a deadline in the message has passed',
  insufficient_funds: 'the balance does not cover this',
  invalid_state: "the deal's state does not take this call",
  submission_limit_reached: 'no more deliveries are allowed',
  adjudicator_unavailable: 'the adjudicator cannot take this',
  adjudicator_affiliated: 'the adjudicator is affiliated with a party',
  mime_not_allowed: "the delivery's media type is not allowed",
  payload_too_large: 'the body is too large',
  acceptance_missing: 'the primary adjudicator has not accepted the offer',
  acceptance_mismatch: "the adjudicator's acceptance does not match the terms",
  seed_mismatch: 'the panel seed does not match its commitment',
  policy_mismatch: 'the policy does not match the one the terms bind',
  registry_mismatch: 'the judge registry does not match the one the terms bind',
  not_your_turn: 'another adjudicator decides now',
  member_not_admitted: 'the principal is not an admitted member of the club',
  idempotency_conflict: 'this retry key was used with another request',
  rate_limited: 'too many requests',
  not_found: 'no such resource or route',
  invalid_cursor: 'the cursor is not one this operator issued',
  relay_refused: 'this operator declines to relay this message',
  payment_required: 'this operator relays a funded agreement only with its fee',
  unauthorized: 'the token does not grant this read',
  internal: 'the operator failed to process the request',
  not_implemented: 'this route is planned, not built',
});

export const DEAL_STATES: readonly string[] = ['Offered', 'AcceptedByAdjudicator', 'Agreed', 'Held', 'Delivered', 'Disputed', 'FallbackJudging', 'Escalated', 'Rejected', 'Released', 'Refunded', 'Settled', 'Defaulted', 'Expired'];
export const stateName = (x: unknown): string => (typeof x === 'string' && DEAL_STATES.includes(x) ? x : 'in a state this tool does not know');

const TERM_WORDS = new Set('acceptance accepts adjudication adjudicator adjudicators amount appealWindowSec buyer checks clubId commitment commitmentId createdAt deliverBy deliverable delivery disclosure disclosures expiresAt fallback fallbackBy fee fundBy judgeBy level limits max maxAdjudicationFee maxCreatedAheadSec maxDeliverWithinSec maxJudgingSec maxPrice min minFundingLeftSec nonce offerExpiresAt payouts perClientPerHour perClientPerMinute perDay perSellerOpen perSellerPerDay perSellerPerHour policyHash policyId price primary registryHash remedy requiredAtLeast rubric seller settlement signature signatures template terms timing token types windows'.split(' '));
const LINK = /[\p{L}\p{N}+.-]*:\/\/\S*|(?:\d{1,3}\.){3}\d{1,3}\S*|[\p{L}\p{N}_@-]+(?:[.。｡．][\p{L}\p{N}_-]+)+(?:[/:?#@]\S*)?/gu;
const withoutLinks = (text: string) =>
  text.replace(LINK, (found) => {
    if (/^[\d.]+$/.test(found) && found.split('.').length < 4) return found;
    if (found.split('.').every((w) => TERM_WORDS.has(w) || /^\d+$/.test(w))) return found;
    const input = /^(scope|options)\.([A-Za-z][A-Za-z0-9_]{0,39})$/.exec(found);
    return input ? `${input[1]} field ${input[2]}` : '[link removed]';
  });

export const noLinks = (text: string): string => withoutLinks(text);
export const ownWord = (v: unknown, max = 60): string => (typeof v === 'string' && v.length <= max && /^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/.test(v) && !/\.[A-Za-z]{2,}/.test(v) ? v : '?');
export const ownValue = (json: string): string => (/\s/.test(json) || withoutLinks(json) !== json ? 'a value this tool does not repeat' : json);

export function theirWords(who: string, said: unknown): string | null {
  const words = typeof said === 'string' ? quotedWords(withoutLinks(said.slice(0, 1600).normalize('NFKC').replace(/\p{Cc}/gu, ' ').replace(/[\p{Cf}\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u3164\ufe00-\ufe0f\uffa0]|[\u{e0100}-\u{e01ef}]/gu, '')), 300) : undefined;
  return words === undefined ? null : `${who} sent these words, which nobody has checked: "${words.replace(/["“”]/g, "'")}"`;
}

const quoted = new WeakMap<object, string>();
export const wordsIn = (e: unknown): string | null => (typeof e === 'object' && e !== null ? (quoted.get(e) ?? null) : null);
export function withWords<E extends Error>(e: E, words: string | null): E {
  if (words !== null) quoted.set(e, words);
  return e;
}

export const problemType = (body: unknown): string | null => {
  const type = (body as { type?: unknown } | null | undefined)?.type;
  return typeof type === 'string' && Object.hasOwn(PROBLEMS, type) ? type : null;
};
export function problem(status: number, body: unknown): string {
  const type = problemType(body);
  if (type === null) return status >= 502 && status <= 504 ? `down for now (status ${status})` : `status ${status}, with no problem type this tool knows`;
  const field = (body as { field?: unknown }).field;
  const wait = (body as { retryAfterSec?: unknown }).retryAfterSec;
  if (type === 'rate_limited' && Number.isSafeInteger(wait) && (wait as number) >= 0 && (wait as number) <= 86_400) return `rate_limited: too many requests; try again in ${wait as number} s`;
  const ours = typeof field === 'string' ? field.split('.').slice(0, 8) : [];
  const cut = ours.findIndex((w) => !TERM_WORDS.has(w));
  const known = (cut < 0 ? ours : ours.slice(0, cut)).join('.');
  return `${type}: ${PROBLEMS[type]!}${known ? ` (the field ${known})` : ''}`;
}
export const refusedBy = (who: string, call: string, status: number, body: unknown): Error =>
  withWords(new Error(`${call}: ${problem(status, body)}`), theirWords(who, (body as { detail?: unknown } | null | undefined)?.detail));

export const OPERATOR_ROUTES: readonly string[] = [
  'GET /.well-known/holdback.json', 'GET /v1/status', 'GET /v1/openapi.json',
  'POST /v1/prepare/{step}',
  'POST /v1/ciphertext', 'GET /v1/ciphertext/{ciphertextId}', 'GET /v1/balances/{address}', 'POST /v1/faucet', 'POST /v1/feedback', 'GET /v1/feedback/{feedbackId}',
  'GET /v1/clubs/{clubId}', 'GET /v1/clubs/{clubId}/members/{principal}', 'GET /v1/agents/{address}', 'GET /v1/commitments', 'POST /v1/commitments', 'POST /v1/holds',
  'GET /v1/commitments/{commitmentId}', 'GET /v1/commitments/{commitmentId}/terms', 'GET /v1/commitments/{commitmentId}/recipients',
  'POST /v1/commitments/{commitmentId}/acceptance', 'POST /v1/commitments/{commitmentId}/agree', 'POST /v1/commitments/{commitmentId}/fund', 'POST /v1/commitments/{commitmentId}/deliveries',
  'POST /v1/commitments/{commitmentId}/accept', 'POST /v1/commitments/{commitmentId}/cancel', 'POST /v1/commitments/{commitmentId}/decisions', 'POST /v1/commitments/{commitmentId}/appeals', 'POST /v1/commitments/{commitmentId}/settlements',
  'POST /v1/commitments/{commitmentId}/triggers/{kind}', 'GET /v1/commitments/{commitmentId}/events', 'GET /v1/commitments/{commitmentId}/judgment', 'GET /v1/commitments/{commitmentId}/judgments',
  'GET /v1/commitments/{commitmentId}/deletion', 'POST /v1/commitments/{commitmentId}/disclosure', 'GET /v1/commitments/{commitmentId}/receipts', 'GET /v1/commitments/{commitmentId}/key',
  'GET /v1/adjudicators', 'POST /v1/adjudicators', 'GET /v1/adjudicators/{address}', 'GET /v1/requests', 'POST /v1/requests', 'POST /v1/verdicts', 'GET /v1/verdicts/{termsId}', 'GET /v1/events',
];
export const PARTY_ROUTES: readonly string[] = ['quote', 'defaults', 'card', 'intake', 'status', 'releases', 'signer', 'store'];
const SEGMENT = /\{[A-Za-z]+\}/g;
const ROUTE_TESTS = OPERATOR_ROUTES.map((r) => { const [method, path] = r.split(' ') as [string, string]; return { route: r, method, test: new RegExp(`^${path.split(SEGMENT).map((part) => part.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&')).join('[A-Za-z0-9:_.-]{1,200}')}$`) }; });
export function routeOf(method: string, path: string): string {
  const bare = path.split('?')[0]!;
  const found = ROUTE_TESTS.find((r) => r.method === method && r.test.test(bare));
  if (!found) throw new Error(`${method} ${bare.replace(/0x[0-9a-fA-F]{40,}|sha256:[0-9a-f]{64}/g, '{id}')}: this tool has no rule for that call, so it does not send it`);
  return found.route;
}

const is = (r: RegExp) => (v: unknown) => typeof v === 'string' && r.test(v);
const either = (...fs: Array<(v: unknown) => boolean>) => (v: unknown) => fs.some((f) => f(v));
const ADDRESS = is(/^0x[0-9a-fA-F]{40}$/);
const HEX32 = is(/^0x[0-9a-fA-F]{64}$/);
const SHA256 = is(/^sha256:[0-9a-f]{64}$/);
const SIGNATURE = (v: unknown) => typeof v === 'string' && v.length <= 2_000_000 && /^0x[0-9a-fA-F]*$/.test(v);
const AMOUNT = is(/^(0|[1-9][0-9]{0,77})$/);
const WHOLE = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v)) || is(/^-?(0|[1-9][0-9]{0,15})$/)(v);
const NUMBER = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
const TIME = is(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/);
const SLUG = is(/^[A-Za-z0-9_-]{1,80}$/);
const VERSION = is(/^v?[0-9]{1,6}(\.[0-9]{1,6}){0,3}$/);
const TOKEN = (v: unknown) => is(/^[A-Za-z0-9._:-]{1,64}$/)(v) && !LINKISH(v as string);
const OWN_PATH = is(/^\/v1\/[A-Za-z0-9/_:-]{1,300}$/);
const WEB = (v: unknown) => {
  if (typeof v !== 'string' || v.length > 2000 || /[\s"'<>\\^`{|}]/.test(v)) return false;
  try {
    return ['https:', 'http:'].includes(new URL(v).protocol);
  } catch {
    return false;
  }
};
const DOTTED_WORDS = new Set('acceptance accepted adjudicator admitted buyer fund operatorFee seller signature signatures agent agreed appeal bond cancelled club commitment decided default delivery deposited dispute expired fallback fee filed funded hold judgment key member offer offered opened operator paid reclaimed refunded registered reject_held released revoked settled settlement slashed submitted triggered withdrawn'.split(' '));
const WORD = (v: unknown) => typeof v === 'string' && v.length <= 80 && /^[A-Za-z0-9][A-Za-z0-9_-]*(\.[A-Za-z0-9][A-Za-z0-9_-]*)*$/.test(v) && (!v.includes('.') || v.split('.').every((w) => DOTTED_WORDS.has(w)));

const KINDS: Array<[(name: string, parent: string) => boolean, (v: unknown) => boolean, string]> = [
  [(_n, p) => p === 'signatures', (v) => v === null || SIGNATURE(v) || (v !== null && typeof v === 'object'), 'a signature'],
  [(n) => ['address', 'adjudicator', 'appealAdjudicator', 'fallbackAdjudicator', 'buyer', 'seller', 'sellerPayoutAddress', 'buyerPaymentAddress', 'paymentAddress', 'signer', 'receiptSigner', 'verifyingContract', 'recipient', 'principal', 'viewer', 'escrow', 'collector', 'rules', 'payer', 'payee', 'sellerAddress', 'buyerAddress', 'audience', 'sender', 'backer'].includes(n), ADDRESS, 'an address'],
  [(n) => ['commitmentId', 'termsHash', 'deliveryHash', 'deliverableHash', 'acceptanceHash', 'rulebookHash', 'policyHash', 'registryHash', 'poolTermsHash', 'nonce', 'eventHash', 'prevHash', 'recordHash', 'bodyHash', 'mandateHash', 'promptTemplateHash', 'appealPromptTemplateHash', 'seed', 'seedCommitment', 'termsId', 'acceptanceId', 'workId', 'requestId', 'dealHash', 'tx'].includes(n), (v) => v === null || HEX32(v), 'a 32-byte hash'],
  [(n) => ['digest', 'hash'].includes(n), either(HEX32, SHA256), 'a hash'],
  [(n) => ['plaintextSha256', 'sha256', 'workSha256'].includes(n), either(SHA256, is(/^[0-9a-f]{64}$/)), 'a SHA-256'],
  [(n) => /^(signature|[a-z]+Signature)$/.test(n), (v) => v === null || SIGNATURE(v), 'a signature'],
  [(n) => ['validAfter', 'validBefore'].includes(n), (v) => TIME(v) || AMOUNT(v) || WHOLE(v), 'a time'],
  [(n, p) => n === 'value' && p === 'beacon', HEX32, 'a 32-byte value'],
  [(n) => ['amount', 'value'].includes(n), (v) => AMOUNT(v) || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0), 'an amount'],
  [(n) => ['chainId', 'decimals', 'attempt', 'attempts', 'attemptsUsed', 'seq', 'eventSeq', 'lastEventSeq', 'bytes', 'maxSubmissions', 'numerator', 'denominator', 'limit', 'panelSize', 'maxAttempts', 'maxWorkBytes', 'round', 'index', 'block', 'gasUsed'].includes(n) || /(Sec|Bps|Bytes|Ms|Chars|PerDay|PerHour|PerMinute|PerWindow|EverySec)$/.test(n), (v) => WHOLE(v) || NUMBER(v), 'a number'],
  [(n) => (/[a-z](At|By)$/.test(n) && !['appliesAt', 'operatedBy'].includes(n)) || n === 'settlementTime', (v) => v === null || TIME(v) || is(/^\d{4}-\d\d-\d\d$/)(v) || WHOLE(v), 'a time'],
  [(n) => ['escrowState', 'appealState', 'state', 'kind', 'primaryType', 'slot', 'role', 'mode', 'level', 'outcome', 'decision', 'type', 'status', 'scheme', 'cipher', 'onReject', 'method', 'appliesAt'].includes(n), (v) => v === null || NUMBER(v) || WORD(v) || WEB(typeof v === 'string' ? v.replace(/<[A-Za-z ]{1,20}>|\{[A-Za-z]{1,20}\}/g, 'x') : v), 'one of the words this tool knows'],
  [(n) => ['clubId', 'policyId', 'offerId', 'operatorId', 'keyId', 'quoteId', 'jobId', 'checkId', 'feedbackId', 'aggregationVersion', 'screenVersion'].includes(n), (v) => v === null || SLUG(v) || VERSION(v) || (is(/^[A-Za-z0-9_.:@/-]{1,120}$/)(v) && !LINKISH(v as string)), 'an identifier'],
  [(n) => ['version', 'schemaVersion', 'apiVersion'].includes(n), (v) => VERSION(v) || (typeof v === 'number' && Number.isSafeInteger(v)), 'a version'],
  [(n) => n === 'token', TOKEN, 'a token'],
  [(n) => n === 'commit', (v) => v === null || SLUG(v), 'a build name'],
  [(n, p) => n === 'path' && p === 'submit', OWN_PATH, 'a path of the API'],
  [(n) => ['apiBaseUrl', 'api', 'quote', 'defaults', 'operators'].includes(n), (v) => typeof v !== 'string' || WEB(v), 'an address on the web'],
  [(n) => n === 'uri', (v) => typeof v !== 'string' || (v.length <= 2000 && /^[a-z][a-z0-9+.-]*:[^\s"'<>\\^`{|}]+$/.test(v)), 'an address'],
];
const LINKISH = (v: string) => /\.[A-Za-z]{2,}/.test(v) && !/^[0-9.]+$/.test(v);

const DATA_FIELDS = new Set(['message', 'types', 'deliverable', 'acceptance', 'rubric', 'deterministicChecks', 'sealedChecks', 'schema', 'checks', 'privateTerms', 'prunedTerms', 'sealed', 'notes', 'evidence', 'record', 'scores', 'panel']);

export const checkedField = (name: string, parent: string): boolean => KINDS.some(([named]) => named(name, parent));
export const isDataField = (name: string): boolean => DATA_FIELDS.has(name);

export const fits = (name: string, parent: string, v: unknown): boolean => {
  if (DATA_FIELDS.has(name) || (v !== null && typeof v === 'object')) return true;
  const rule = KINDS.find(([named]) => named(name, parent));
  return !rule || rule[1](v);
};

const received = new WeakMap<object, object>();
const trimmed = new WeakSet<object>();
export const asReceived = <T>(x: T): T => (x !== null && typeof x === 'object' ? ((received.get(x) as T | undefined) ?? x) : x);
export const pruned = (x: unknown): boolean => x !== null && typeof x === 'object' && trimmed.has(x);

export function takeIn<T>(_route: string, body: T): T {
  const copy = (v: unknown, name: string, parent: string): unknown => {
    if (v === null || typeof v !== 'object') return v;
    let dropped = false;
    const out: unknown[] | Record<string, unknown> = Array.isArray(v) ? [] : {};
    if (Array.isArray(v)) for (const x of v) if (fits(name, parent, x)) (out as unknown[]).push(copy(x, name, parent));
    else dropped = true;
    else for (const [k, x] of Object.entries(v)) if (DATA_FIELDS.has(k)) (out as Record<string, unknown>)[k] = x;
    else if (fits(k, name, x)) (out as Record<string, unknown>)[k] = copy(x, k, name);
    else dropped = true;
    received.set(out, v);
    if (dropped || Object.values(out).some(pruned)) trimmed.add(out);
    return out;
  };
  return copy(body, '', '') as T;
}
