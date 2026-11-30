import {
  problem,
  type AdjudicatorAcceptance,
  type Agree,
  type Appeal,
  type AnyCommitment,
  type Commitment,
  type Decision,
  type Delivery,
  type EarlyAccept,
  type FundingAuthorization,
  type Hex32,
  type MutualSettlement,
  type Problem,
  type Result,
  type TransferAuthorization,
} from '@holdback/core';
import { TIMEOUT_KINDS, type DryRunSubmission, type Submission, type TimeoutKind } from '@holdback/settlement';

export type Operation =
  | { kind: 'offer'; commitment: AnyCommitment }
  | { kind: 'acceptance'; message: AdjudicatorAcceptance }
  | { kind: 'agree'; message: Agree; fund?: FundingAuthorization; operatorFee?: TransferAuthorization }
  | { kind: 'hold'; commitment: AnyCommitment; acceptance: AdjudicatorAcceptance; agree: Agree; funding: FundingAuthorization }
  | { kind: 'fund'; message: FundingAuthorization }
  | { kind: 'deliver'; delivery: Delivery }
  | { kind: 'early_accept'; message: EarlyAccept }
  | { kind: 'decide'; message: Decision }
  // SimChain only: party appeals and bonds stay in the full protocol (ADR-0031 §8).
  | { kind: 'appeal'; appeal: Appeal }
  | { kind: 'settle'; message: MutualSettlement; delivery?: Delivery }
  | { kind: 'trigger'; commitmentId: Hex32; timeout: TimeoutKind };

// SimChain only: party appeals and bonds stay in the full protocol (ADR-0031 §8).
export const triggerPath = (t: TimeoutKind): string => t.replace(/_/g, '-');

export function commitmentIdOf(op: Operation): Hex32 {
  switch (op.kind) {
    case 'offer':
    case 'hold':
      return op.commitment.id;
    case 'deliver':
      return op.delivery.commitmentId;
    case 'appeal':
      return op.appeal.commitmentId;
    case 'trigger':
      return op.commitmentId;
    default:
      return op.message.commitmentId;
  }
}

export function requestOf(op: Operation): { path: string; body: unknown } {
  const c = (suffix: string) => `/v1/commitments/${commitmentIdOf(op)}/${suffix}`;
  switch (op.kind) {
    case 'offer':
      return { path: '/v1/commitments', body: op.commitment };
    case 'acceptance':
      return { path: c('acceptance'), body: op.message };
    case 'agree':
      return { path: c('agree'), body: op.fund ? { ...op.message, fund: op.fund, ...(op.operatorFee ? { operatorFee: op.operatorFee } : {}) } : op.message };
    case 'hold':
      return { path: '/v1/holds', body: { commitment: op.commitment, acceptance: op.acceptance, agree: op.agree, funding: op.funding } };
    case 'fund':
      return { path: c('fund'), body: op.message };
    case 'deliver':
      return { path: c('deliveries'), body: op.delivery };
    case 'early_accept':
      return { path: c('accept'), body: op.message };
    case 'decide':
      return { path: c('decisions'), body: op.message };
    case 'appeal':
      return { path: c('appeals'), body: op.appeal };
    case 'settle':
      return { path: c('settlements'), body: { ...op.message, ...(op.delivery ? { delivery: op.delivery } : {}) } };
    case 'trigger':
      return { path: c(`triggers/${triggerPath(op.timeout)}`), body: {} };
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function operationOf(segments: readonly string[], body: unknown): Result<Operation, Problem> {
  const fail = (type: Problem['type'], detail: string) => ({ ok: false as const, error: problem(type, detail) });
  if (segments[0] !== 'v1') return fail('not_found', 'no such route');
  if (!isObject(body)) return fail('invalid_terms', 'the body must be a JSON object');
  const b = body as Record<string, unknown>;
  if (segments.length === 2 && segments[1] === 'commitments') return { ok: true, value: { kind: 'offer', commitment: b as unknown as AnyCommitment } };
  if (segments.length === 2 && segments[1] === 'holds') {
    for (const part of ['commitment', 'acceptance', 'agree', 'funding'] as const) if (!isObject(b[part])) return fail('invalid_terms', `a one-shot hold needs ${part}`);
    return {
      ok: true,
      value: { kind: 'hold', commitment: b['commitment'] as AnyCommitment, acceptance: b['acceptance'] as AdjudicatorAcceptance, agree: b['agree'] as Agree, funding: b['funding'] as FundingAuthorization },
    };
  }
  if (segments[1] !== 'commitments' || segments.length < 4) return fail('not_found', 'no such route');
  const id = segments[2] as Hex32;
  const action = segments[3];
  let op: Operation;
  if (action === 'triggers' && segments.length === 5) {
    const timeout = TIMEOUT_KINDS.find((t) => triggerPath(t) === segments[4]);
    if (!timeout) return fail('not_found', `no trigger ${segments[4]}`);
    return { ok: true, value: { kind: 'trigger', commitmentId: id, timeout } };
  }
  if (segments.length !== 4) return fail('not_found', 'no such route');
  switch (action) {
    case 'acceptance':
      op = { kind: 'acceptance', message: b as unknown as AdjudicatorAcceptance };
      break;
    case 'agree': {
      const { fund, operatorFee, ...message } = b as Record<string, unknown>;
      if (fund !== undefined && !isObject(fund)) return fail('invalid_terms', 'fund must be a funding authorization');
      if (operatorFee !== undefined && !isObject(operatorFee)) return fail('invalid_terms', 'operatorFee must be a transfer authorization');
      if (operatorFee !== undefined && fund === undefined) return fail('invalid_terms', 'operatorFee is paid with the funded agreement: send it with fund');
      op = fund
        ? { kind: 'agree', message: message as unknown as Agree, fund: fund as unknown as FundingAuthorization, ...(operatorFee ? { operatorFee: operatorFee as unknown as TransferAuthorization } : {}) }
        : { kind: 'agree', message: message as unknown as Agree };
      break;
    }
    case 'fund':
      op = { kind: 'fund', message: b as unknown as FundingAuthorization };
      break;
    case 'deliveries':
      op = { kind: 'deliver', delivery: b as unknown as Delivery };
      break;
    case 'accept':
      op = { kind: 'early_accept', message: b as unknown as EarlyAccept };
      break;
    case 'decisions':
      op = { kind: 'decide', message: b as unknown as Decision };
      break;
    case 'appeals':
      // SimChain only: party appeals and bonds stay in the full protocol (ADR-0031 §8).
      op = { kind: 'appeal', appeal: b as unknown as Appeal };
      break;
    case 'settlements': {
      const { delivery, ...message } = b as Record<string, unknown>;
      if (delivery !== undefined && !isObject(delivery)) return fail('invalid_terms', 'delivery, when given, is the seller-signed delivery the settlement names (delivery.schema.json)');
      op = { kind: 'settle', message: message as unknown as MutualSettlement, ...(delivery !== undefined ? { delivery: delivery as unknown as Delivery } : {}) };
      break;
    }
    default:
      return fail('not_found', 'no such route');
  }
  if (commitmentIdOf(op) !== id) return fail('invalid_terms', `the body names commitment ${String(commitmentIdOf(op))}, the path ${id}`);
  return { ok: true, value: op };
}

export function submissionsOf(op: Operation): Submission[] {
  switch (op.kind) {
    case 'offer':
      return [{ kind: 'offer', commitment: op.commitment }];
    case 'acceptance':
      return [{ kind: 'adjudicator_accept', message: op.message }];
    case 'agree':
      return op.fund ? [{ kind: 'agree_and_fund', agree: op.message, funding: op.fund, ...(op.operatorFee ? { operatorFee: op.operatorFee } : {}) }] : [{ kind: 'agree', message: op.message }];
    case 'hold':
      return [
        { kind: 'offer', commitment: op.commitment },
        { kind: 'adjudicator_accept', message: op.acceptance },
        { kind: 'agree_and_fund', agree: op.agree, funding: op.funding },
      ];
    case 'fund':
      return [{ kind: 'fund', message: op.message }];
    case 'deliver':
      return [{ kind: 'deliver', delivery: op.delivery }];
    case 'early_accept':
      return [{ kind: 'early_accept', message: op.message }];
    case 'decide':
      return [{ kind: 'decide', message: op.message }];
    case 'appeal':
      // SimChain only: party appeals and bonds stay in the full protocol (ADR-0031 §8).
      return [{ kind: 'appeal', appeal: op.appeal }];
    case 'settle':
      return [{ kind: 'mutual_settle', message: op.message, ...(op.delivery ? { delivery: op.delivery } : {}) }];
    case 'trigger':
      return [{ kind: 'trigger', commitmentId: op.commitmentId, timeout: op.timeout }];
  }
}

export function submissionKeys(key: string, count: number): string[] {
  return count === 1 ? [key] : Array.from({ length: count }, (_, i) => `${key}#${i}`);
}

const drop = <T extends object>(o: T, ...keys: string[]): T => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k))) as T;

export function unsigned(op: Operation): Operation {
  switch (op.kind) {
    case 'offer':
      return { ...op, commitment: { ...op.commitment, signatures: {} as Commitment['signatures'] } };
    case 'hold':
      return {
        ...op,
        commitment: { ...op.commitment, signatures: {} as Commitment['signatures'] },
        agree: drop(op.agree, 'signature'),
        funding: drop(op.funding, 'signature'),
      };
    case 'agree':
      return op.fund
        ? { ...op, message: drop(op.message, 'signature'), fund: drop(op.fund, 'signature'), ...(op.operatorFee ? { operatorFee: drop(op.operatorFee, 'signature') } : {}) }
        : { ...op, message: drop(op.message, 'signature') };
    case 'fund':
    case 'early_accept':
      return { ...op, message: drop(op.message, 'signature') } as Operation;
    case 'deliver':
      return { ...op, delivery: drop(op.delivery, 'signature') };
    case 'appeal':
      return { ...op, appeal: drop(op.appeal, 'signature') };
    case 'settle':
      return { ...op, message: drop(op.message, 'buyerSignature', 'sellerSignature') };
    default:
      return op;
  }
}

export const asDryRun = (s: Submission): DryRunSubmission => s as DryRunSubmission;

export function previewSubmission(op: Operation, current: string | null): Submission {
  const subs = submissionsOf(op);
  if (op.kind !== 'hold' || current === null) return subs[0]!;
  return current === 'Offered' ? subs[1]! : subs[2]!;
}
