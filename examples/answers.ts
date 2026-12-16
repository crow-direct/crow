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
  coverage_exceeded: "the adjudicator's bond does not cover this price",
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

export const DEAL_STATES: readonly string[] = ['Offered', 'AcceptedByAdjudicator', 'Agreed', 'Held', 'Delivered', 'Disputed', 'FallbackJudging', 'Escalated', 'Released', 'Refunded', 'Settled', 'Defaulted', 'Expired'];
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
export const ownValue = (json: string): string => (/\s/.test(json) || withoutLinks(json) !== json ? 'a value this tool does not repeat' : json);

export function theirWords(who: string, said: unknown): string | null {
  const words = typeof said === 'string' ? quotedWords(withoutLinks(said.slice(0, 1600).normalize('NFKC')), 300) : undefined;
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
  return `${type}: ${PROBLEMS[type]!}${typeof field === 'string' && field.length < 80 && field.split('.').every((w) => TERM_WORDS.has(w)) ? ` (the field ${field})` : ''}`;
}
export const refusedBy = (who: string, call: string, status: number, body: unknown): Error =>
  withWords(new Error(`${call}: ${problem(status, body)}`), theirWords(who, (body as { detail?: unknown } | null | undefined)?.detail));
