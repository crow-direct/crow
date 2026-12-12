import { plusSeconds, type AcceptanceSpec, type Address, type CommitmentTerms, type ReleaseRule, type Deliverable, type DeterministicCheck, type Hex32, type Timestamp, type TokenAmount } from '@holdback/core';
import type { PartyIdentity } from './accounts.js';

export interface AdjudicatorSlate {
  primary: Address;
  fallback: Address;
  appeal: Address;
}

export interface RelativeTiming {
  offerExpiresInSec: number;
  fundWithinSec: number;
  deliverWithinSec: number;
  judgeWithinSec: number;
  fallbackWithinSec: number;
  appealWindowSec: number;
  appealDecideSec: number;
  rejectGraceSec: number;
}

export const DEFAULT_TIMING: RelativeTiming = {
  offerExpiresInSec: 900,
  fundWithinSec: 1800,
  deliverWithinSec: 86_400,
  judgeWithinSec: 300,
  fallbackWithinSec: 300,
  appealWindowSec: 0,
  appealDecideSec: 300,
  rejectGraceSec: 0,
};

export type BuyerIdentity = PartyIdentity & {
  paymentAddress?: Address;
};

export interface TermsInput {
  clubId: string;
  buyer: BuyerIdentity;
  adjudicators: AdjudicatorSlate;
  price: TokenAmount;
  deliverable: Deliverable;
  checks?: DeterministicCheck[];
  rubric?: AcceptanceSpec['rubric'];
  cureCap?: number;
  release?: ReleaseRule;
  fee?: TokenAmount;
  timing?: Partial<RelativeTiming>;
}

export interface TermsDraft {
  clubId: string;
  buyer: BuyerIdentity;
  adjudicators: AdjudicatorSlate;
  price: TokenAmount;
  deliverable: Deliverable;
  acceptance: AcceptanceSpec;
  fee?: TokenAmount;
  release?: ReleaseRule;
  timing: RelativeTiming;
}

function draft(input: TermsInput, acceptance: AcceptanceSpec): TermsDraft {
  return {
    clubId: input.clubId,
    buyer: { ...input.buyer },
    adjudicators: { ...input.adjudicators },
    price: { ...input.price },
    deliverable: structuredClone(input.deliverable),
    acceptance: { ...structuredClone(acceptance), ...(input.cureCap === undefined ? {} : { cureCap: input.cureCap }) },
    ...(input.fee ? { fee: { ...input.fee } } : {}),
    ...(input.release ? { release: input.release } : {}),
    timing: { ...DEFAULT_TIMING, ...input.timing },
  };
}

export function defaultTerms(input: TermsInput): TermsDraft {
  if (!input.rubric || input.rubric.criteria.length === 0) throw new TypeError('defaultTerms needs a rubric with at least one criterion; use checksOnlyTerms when the checks decide alone');
  return draft(input, { deterministicChecks: input.checks ?? [], rubric: input.rubric });
}

export function checksOnlyTerms(input: Omit<TermsInput, 'rubric'> & { checks: DeterministicCheck[] }): TermsDraft {
  if (input.checks.length === 0) throw new TypeError('checksOnlyTerms needs at least one deterministic check');
  return draft(input, { deterministicChecks: input.checks, rubric: { criteria: [], passThreshold: 0 } });
}

export interface ResolvedTerms {
  seller: Address;
  sellerPayoutAddress?: Address;
  rulebookHash: Hex32;
  policyId: string;
  policyHash: Hex32;
  registryHash: Hex32;
  fee: TokenAmount;
  nonce: Hex32;
  createdAt: Timestamp;
}

export function completeTerms(d: TermsDraft, r: ResolvedTerms): CommitmentTerms {
  const ms = Date.parse(r.createdAt);
  if (!Number.isFinite(ms) || ms % 1000 !== 0) throw new RangeError(`createdAt ${r.createdAt} must be a whole-second timestamp`);
  const createdAt = plusSeconds(r.createdAt, 0);
  const deliverBy = plusSeconds(createdAt, d.timing.deliverWithinSec);
  const judgeBy = plusSeconds(deliverBy, d.timing.judgeWithinSec);
  return {
    schemaVersion: '0.9',
    clubId: d.clubId,
    rulebookHash: r.rulebookHash,
    buyer: d.buyer.address,
    seller: r.seller,
    buyerPaymentAddress: d.buyer.paymentAddress ?? d.buyer.address,
    sellerPayoutAddress: r.sellerPayoutAddress ?? r.seller,
    deliverable: structuredClone(d.deliverable),
    acceptance: structuredClone(d.acceptance),
    price: { ...d.price },
    adjudication: {
      adjudicator: d.adjudicators.primary,
      fallbackAdjudicator: d.adjudicators.fallback,
      appealAdjudicator: d.adjudicators.appeal,
      policyId: r.policyId,
      fee: { ...(d.fee ?? r.fee) },
      registryHash: r.registryHash,
      policyHash: r.policyHash,
    },
    timing: {
      offerExpiresAt: plusSeconds(createdAt, d.timing.offerExpiresInSec),
      fundBy: plusSeconds(createdAt, d.timing.fundWithinSec),
      deliverBy,
      judgeBy,
      fallbackBy: plusSeconds(judgeBy, d.timing.fallbackWithinSec),
      appealWindowSec: d.timing.appealWindowSec,
      appealDecideSec: d.timing.appealDecideSec,
      rejectGraceSec: d.timing.rejectGraceSec,
      maxSubmissions: 1,
    },
    settlement: { mode: 'guaranteed_on_decision', token: d.price.token, release: d.release ?? 'on_decision_and_key' },
    remedy: { onReject: 'full_refund' },
    disclosure: { level: 'public' },
    buyerEncryptionPublicKey: d.buyer.encryptionPublicKey,
    nonce: r.nonce,
    createdAt,
  };
}
