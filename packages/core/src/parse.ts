import { isAddress, sha256 } from 'viem';
import { DRAND_QUICKNET_CHAIN_HASH } from './beacon.js';
import { tokenAmount } from './money/index.js';
import { problem, type Problem } from './problem.js';
import { err, ok, type Result } from './result.js';
import { instant, toTimestamp } from './timing.js';
import { plainValidators, signedValidators, type SchemaValidator } from './validators.js';
import type {
  AdjudicatorRegistration,
  AgentRegistration,
  AnyCommitment,
  Appeal,
  Club,
  Commitment,
  CommitmentStateView,
  Decision,
  Delivery,
  DisclosureBody,
  SealedCommitment,
  SettlementProjection,
  EncryptedKey,
  JudgeVerdict,
  CodedJudgeVerdict,
  Judgment,
  Mandate,
  Message,
  OperatorStatus,
  Page,
  Receipt,
  DealKey,
  DeletionRecord,
  SettlementEvent,
} from './types.js';

export const UNTRUSTED = 'x-holdback-untrusted';

const UINT32_MAX = 2 ** 32 - 1;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

function walk(value: unknown, signed: boolean, path = ''): string | undefined {
  if (typeof value === 'number') {
    return Number.isInteger(value) && !Number.isSafeInteger(value) ? `${path || '/'} is not an exact integer` : undefined;
  }
  if (typeof value === 'string') {
    return signed && ADDRESS.test(value) && !isAddress(value, { strict: true }) ? `${path || '/'} has an invalid address checksum` : undefined;
  }
  if (Array.isArray(value)) {
    for (const [i, v] of value.entries()) {
      const bad = walk(v, signed, `${path}/${i}`);
      if (bad) return bad;
    }
    return undefined;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value);
    const keys = entries.map(([k]) => k).sort();
    if (keys.length === 2 && keys[0] === 'amount' && keys[1] === 'token') {
      const { token, amount } = value as { token: string; amount: string };
      if (!tokenAmount(token, amount).ok) return `${path}/amount ${amount} is not a uint256 base-units amount`;
    }
    for (const [k, v] of entries) {
      const bad = walk(v, signed, `${path}/${k}`);
      if (bad) return bad;
    }
  }
  return undefined;
}

export type Parser<T> = (json: unknown) => Result<T, Problem>;
type SchemaError = NonNullable<SchemaValidator['errors']>[number];

const errorText = (e: SchemaError | undefined) => (e ? `${e.instancePath || '/'} ${e.message ?? 'is invalid'}` : 'is invalid');

function messageError(validators: Record<string, SchemaValidator>, value: unknown): string | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const type = (value as { type?: unknown }).type;
  if (typeof type !== 'string') return undefined;
  const own = Object.hasOwn(validators, `messages#${type}`) ? validators[`messages#${type}`] : undefined;
  if (!own) return '/type is not a message type';
  return own(value) ? undefined : errorText(own.errors?.[0]);
}

function parserFor<T>(key: string, signed: boolean, extra?: (value: T) => string | undefined, label = key): Parser<T> {
  const validators = signed ? signedValidators : plainValidators;
  const validate = Object.hasOwn(validators, key) ? validators[key] : undefined;
  if (!validate) throw new Error(`spec/schemas/${key}.schema.json not found`);
  const name = label;
  return (json) => {
    let copy: unknown;
    try {
      copy = structuredClone(json);
    } catch {
      return err(problem('invalid_terms', `${name}: not JSON data`));
    }
    if (!validate(copy)) {
      const errors = validate.errors ?? [];
      const why = (name === 'messages' ? messageError(validators, copy) : undefined) ?? errorText(errors[0]);
      return err(problem('invalid_terms', `${name}: ${why}`));
    }
    const refusal = walk(copy, signed) ?? extra?.(copy as T);
    return refusal === undefined ? ok(copy as T) : err(problem('invalid_terms', `${name}: ${refusal}`));
  };
}

export const parseRules = <T>(key: string, label: string, extra?: (value: T) => string | undefined): Parser<T> => parserFor<T>(key, true, extra, label);

const LOOSE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function realTimes(v: unknown): unknown {
  if (typeof v === 'string') {
    const ms = LOOSE_TIME.test(v) ? instant(v) : undefined;
    return ms === undefined ? v : toTimestamp(ms);
  }
  if (Array.isArray(v)) return v.map(realTimes);
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, realTimes(x)]));
  return v;
}

export const readAgain = <T>(parse: Parser<T>): Parser<T> => (json) => {
  let copy: unknown;
  let respelled: unknown;
  try {
    copy = structuredClone(json);
    respelled = realTimes(copy);
  } catch {
    return parse(json);
  }
  const r = parse(respelled);
  return r.ok ? ok(copy as T) : r;
};

export function repeatedCheckId(checks: ReadonlyArray<{ id: string }> | undefined): string | undefined {
  const seen = new Set<string>();
  for (const { id } of checks ?? []) {
    if (seen.has(id)) return id;
    seen.add(id);
  }
  return undefined;
}

function commitmentRules(c: AnyCommitment): string | undefined {
  const mode: string = c.settlement.mode;
  const max: number = c.timing.maxSubmissions;
  if (mode !== 'guaranteed_on_decision') return `settlement.mode ${mode} is not supported in Phase 1 (guaranteed_on_decision only)`;
  if (max !== 1) return `timing.maxSubmissions ${max} is not supported in Phase 1 (1 only)`;
  for (const key of ['appealWindowSec', 'appealDecideSec'] as const) {
    if (c.timing[key] > UINT32_MAX) return `timing.${key} ${c.timing[key]} exceeds ${UINT32_MAX}`;
  }
  if (!(Date.parse(c.createdAt) < Date.parse(c.timing.offerExpiresAt))) return 'createdAt must be before timing.offerExpiresAt';
  const repeated = repeatedCheckId((c as Partial<Commitment>).acceptance?.deterministicChecks);
  if (repeated !== undefined) return `acceptance.deterministicChecks: id ${repeated} is used by more than one check`;
  const sealed = (c as Partial<SealedCommitment>).privateTerms;
  if (sealed) return unlockRule([...sealed.deliverable.envelopes, ...sealed.acceptance.envelopes]);
  return undefined;
}

function unlockRule(keys: readonly EncryptedKey[] | undefined): string | undefined {
  const timed = keys?.find((k) => k.unlock?.kind === 'beacon-round');
  return timed ? `key for ${timed.recipient} unlocks at a beacon round, which is not supported in Phase 1 (none only)` : undefined;
}

function clubRules(c: Club): string | undefined {
  const { source, chainHash } = c.rulebook.randomness;
  if (source !== 'sim' && source !== 'drand-quicknet') return `rulebook.randomness.source ${source} has no beacon verifier (sim or drand-quicknet)`;
  if (source === 'drand-quicknet' && chainHash !== DRAND_QUICKNET_CHAIN_HASH) return `rulebook.randomness.chainHash ${chainHash} is not the drand quicknet chain hash ${DRAND_QUICKNET_CHAIN_HASH}`;
  const share = c.rulebook.mutualSettlement.adjudicatorFeeShareAfterDeliveryBps;
  if (share !== 0) return `rulebook.mutualSettlement.adjudicatorFeeShareAfterDeliveryBps ${share} must be 0 in Phase 1`;
  return undefined;
}

function beaconRule(b: NonNullable<Decision['beacon']>): string | undefined {
  if (b.source === 'sim') return undefined;
  if (b.source !== 'drand-quicknet') return `beacon source ${b.source} has no beacon verifier (sim or drand-quicknet)`;
  if (b.round === 0) return 'beacon round 0 does not exist on drand quicknet (round 1 is its genesis)';
  const bytes = b.signature ? (b.signature.length - 2) / 2 : 0;
  if (bytes !== 48) return `a drand quicknet beacon carries a 48-byte signature, not ${bytes} bytes`;
  if (sha256(b.signature as `0x${string}`) !== b.value) return 'beacon value is not sha256 of the signature';
  return undefined;
}

function messageRules(m: Message): string | undefined {
  if ((m.type === 'EarlyAccept' || m.type === 'Decision' || m.type === 'Dispute') && m.attempt > 255) return `attempt ${m.attempt} exceeds uint8`;
  if (m.type === 'Decision' && m.beacon) {
    const beacon = beaconRule(m.beacon);
    if (beacon) return beacon;
  }
  if (m.type === 'Publish' && m.level === 'private') return 'a Publish raises the level, so it names judgment or public';
  if (m.type === 'Decision' || m.type === 'Dispute') {
    const timed = unlockRule(m.encryptedKeys);
    if (timed) return timed;
  }
  if ((m.type === 'FundingAuthorization' || m.type === 'TransferAuthorization') && !tokenAmount(m.token, m.value).ok) return `value ${m.value} is not a canonical uint256 decimal`;
  if (m.type === 'MutualSettlement') {
    const seen = new Set<string>();
    for (const p of m.payouts) {
      const to = p.to.toLowerCase();
      if (seen.has(to)) return `payout recipient ${p.to} appears more than once`;
      seen.add(to);
    }
    if (new Set(m.payouts.map((p) => p.amount.token)).size > 1) return 'payouts must all be in one token';
  }
  return undefined;
}

function adjudicatorRules(a: AdjudicatorRegistration): string | undefined {
  for (const key of ['acceptSupermajority', 'rejectSupermajority'] as const) {
    const { numerator: n, denominator: d } = a.policy[key];
    if (n > d) return `policy.${key} ${n}/${d} is above one`;
    if (n === 0) return `policy.${key} ${n}/${d} is zero`;
  }
  const { acceptSupermajority: acc, rejectSupermajority: rej } = a.policy;
  if (acc.numerator * rej.denominator + rej.numerator * acc.denominator <= acc.denominator * rej.denominator) {
    return `policy.acceptSupermajority ${acc.numerator}/${acc.denominator} and policy.rejectSupermajority ${rej.numerator}/${rej.denominator} sum to 1 or less, so one set of votes could meet both`;
  }
  return undefined;
}

export const parseAdjudicator = parserFor<AdjudicatorRegistration>('adjudicator', false, adjudicatorRules);
export const parseAgent = parserFor<AgentRegistration>('agent', true);
export const parseAppeal = parserFor<Appeal>('appeal', true);
export const parseClub = parserFor<Club>('club', false, clubRules);
export const parseCommitmentState = parserFor<CommitmentStateView>('commitment-state', false);
export const parseAnyCommitment = parserFor<AnyCommitment>('commitment', true, commitmentRules);
export const parseCommitment: Parser<Commitment> = (json) => {
  const r = parseAnyCommitment(json);
  if (r.ok && 'privateTerms' in r.value) return err(problem('invalid_terms', 'commitment: this reader needs the plaintext bodies; open privateTerms first (ADR-0024)'));
  return r as Result<Commitment, Problem>;
};
export const readCommitment = readAgain(parseCommitment);
export const parseDisclosure = parserFor<DisclosureBody>('disclosure', true);
export const parseProjection = parserFor<SettlementProjection>('projection', false);
export const parseDelivery = parserFor<Delivery>('delivery', true, (d) => unlockRule(d.encryptedKeys));
export const readDelivery = readAgain(parseDelivery);
export const parseEvent = parserFor<SettlementEvent>('event', false);
export const parseJudgeVerdict = parserFor<JudgeVerdict>('judge-verdict#prose', false, undefined, 'judge-verdict');
export const parseCodedJudgeVerdict = parserFor<CodedJudgeVerdict>('judge-verdict#coded', false, undefined, 'judge-verdict');
export const parseAnyJudgeVerdict = parserFor<JudgeVerdict | CodedJudgeVerdict>('judge-verdict', false);
export const parseJudgment = parserFor<Judgment>('judgment', false, (j) =>
  'privateRecord' in j ? 'privateRecord is not supported in Phase 1' : undefined,
);
export const parseMandate = parserFor<Mandate>('mandate', true);
export const parseMessage = parserFor<Message>('messages', true, messageRules);
export const parseOperatorStatus = parserFor<OperatorStatus>('operator-status', false);
export const parsePage = parserFor<Page>('page', false);
export const parseReceipt = parserFor<Receipt>('receipt', true);
export const parseDeletion = parserFor<DeletionRecord>('deletion', true);
export const parseDealKey = parserFor<DealKey>('deal-key', true);
const parseSignedVerdictShape = parserFor<unknown>('signed-verdict', true);

export const parsers = {
  adjudicator: parseAdjudicator,
  agent: parseAgent,
  appeal: parseAppeal,
  club: parseClub,
  'commitment-state': parseCommitmentState,
  commitment: parseAnyCommitment,
  delivery: parseDelivery,
  'deal-key': parseDealKey,
  deletion: parseDeletion,
  disclosure: parseDisclosure,
  projection: parseProjection,
  event: parseEvent,
  'judge-verdict': parseAnyJudgeVerdict,
  judgment: parseJudgment,
  mandate: parseMandate,
  messages: parseMessage,
  'operator-status': parseOperatorStatus,
  page: parsePage,
  receipt: parseReceipt,
  'signed-verdict': parseSignedVerdictShape,
} as const;
