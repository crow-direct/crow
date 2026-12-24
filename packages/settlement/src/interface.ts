import type {
  SignerCheck,
  AnyCommitmentTerms,
  PrunedCommitmentTerms,
  AdjudicatorAcceptance,
  Agree,
  Address,
  AnyCommitment,
  Cancel,
  CommitmentStateView,
  Decision,
  Delivery,
  EarlyAccept,
  EncryptedKey,
  FundingAuthorization,
  Hex32,
  MutualSettlement,
  Problem,
  SettlementEvent,
  Signature,
  TokenAmount,
  TransferAuthorization,
} from '@holdback/core';

export type TimeoutKind = 'expire_offer' | 'reclaim' | 'fallback' | 'default' | 'apply_default' | 'appeal_expiry' | 'settle' | 'refund';

export const TIMEOUT_KINDS: readonly TimeoutKind[] = ['expire_offer', 'reclaim', 'fallback', 'default', 'apply_default', 'appeal_expiry', 'settle', 'refund'];

export class NothingSent extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    if (cause instanceof Error) this.name = cause.name;
  }
}

export type Submission =
  | { kind: 'offer'; commitment: AnyCommitment }
  | { kind: 'adjudicator_accept'; message: AdjudicatorAcceptance }
  | { kind: 'agree'; message: Agree }
  | { kind: 'fund'; message: FundingAuthorization }
  | { kind: 'agree_and_fund'; agree: Agree; funding: FundingAuthorization; operatorFee?: TransferAuthorization }
  | { kind: 'deliver'; delivery: Delivery }
  | { kind: 'early_accept'; message: EarlyAccept }
  | { kind: 'cancel'; message: Cancel }
  | { kind: 'decide'; message: Decision }
  | { kind: 'mutual_settle'; message: MutualSettlement; delivery?: Delivery }
  | { kind: 'trigger'; commitmentId: Hex32; timeout: TimeoutKind };

type Unsigned<T> = T extends { signature: Signature } ? Omit<T, 'signature'> & { signature?: Signature } : T;

export type DryRunSubmission =
  | Exclude<Submission, { kind: 'offer' | 'agree' | 'fund' | 'agree_and_fund' | 'deliver' | 'early_accept' | 'cancel' | 'mutual_settle' }>
  | { kind: 'offer'; commitment: Omit<AnyCommitment, 'signatures'> & { signatures: { seller?: Signature; buyer?: Signature } } }
  | { kind: 'agree'; message: Unsigned<Agree> }
  | { kind: 'fund'; message: Unsigned<FundingAuthorization> }
  | { kind: 'agree_and_fund'; agree: Unsigned<Agree>; funding: Unsigned<FundingAuthorization>; operatorFee?: Unsigned<TransferAuthorization> }
  | { kind: 'deliver'; delivery: Unsigned<Delivery> }
  | { kind: 'early_accept'; message: Unsigned<EarlyAccept> }
  | { kind: 'cancel'; message: Unsigned<Cancel> }
  | { kind: 'mutual_settle'; message: Omit<MutualSettlement, 'buyerSignature' | 'sellerSignature'> & { buyerSignature?: Signature; sellerSignature?: Signature }; delivery?: Delivery };

export interface SubmitOptions {
  idempotencyKey?: string;
  via?: string;
}

export type SubmitResult =
  | {
      ok: true;
      commitmentId: Hex32;
      state: CommitmentStateView;
      events: SettlementEvent[];
      replayed: boolean;
      dryRun: boolean;
      signatureCheck: 'verified' | 'skipped' | 'none';
    }
  | { ok: false; problem: Problem };

export interface StateOptions {
  balances?: boolean;
}

export interface Settlement {
  readonly kind: 'sim' | 'local' | 'testnet';
  readonly beaconMarginSec?: number;
  readonly blockSec?: number;
  submit(submission: Submission, options?: SubmitOptions): Promise<SubmitResult>;
  validate(submission: DryRunSubmission): Promise<SubmitResult>;
  trigger(commitmentId: Hex32, timeout: TimeoutKind, options?: SubmitOptions): Promise<SubmitResult>;
  state(commitmentId: Hex32, options?: StateOptions): Promise<CommitmentStateView | null>;
  events(fromSeq?: number): AsyncIterable<SettlementEvent>;
  balances(addresses: readonly Address[]): Promise<Record<Address, TokenAmount>>;
  keysFor(commitmentId: Hex32, recipient: Address): Promise<EncryptedKey[]>;
  terms?(commitmentId: Hex32): AnyCommitmentTerms | PrunedCommitmentTerms | null;
  signerCheck?(): SignerCheck;
}
