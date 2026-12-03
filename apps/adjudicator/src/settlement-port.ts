import type {
  SignerCheck,
  AdjudicatorAcceptance,
  AdjudicatorPolicy,
  AdjudicatorRegistration,
  Address,
  AdjudicatorRole,
  AppealGround,
  Commitment,
  DealKey,
  Decision,
  Delivery,
  EncryptedKey,
  Hex32,
  Judgment,
  Problem,
  Result,
  Timestamp,
  TokenAmount,
} from '@holdback/core';
import type { RandomnessSource } from './randomness.js';

export interface DecisionTask {
  commitment: Commitment;
  role: AdjudicatorRole;
  attempt: number;
  delivery: Delivery;
  releasedKey?: EncryptedKey;
  roundFixedAt?: Timestamp;
  firstOutcome?: 'accept' | 'reject';
  firstDecider?: Address;
  // SimChain only: party appeals and bonds stay in the full protocol (ADR-0031 §8).
  appealGround?: AppealGround;
  deadline: Timestamp;
}

export interface OfferTask {
  commitment: Commitment;
  unencumberedBond: TokenAmount;
}

export interface AdjudicatorSettlement {
  readonly phaseOne?: boolean;
  now(): Timestamp;
  randomness(commitment: Commitment): RandomnessSource | null;
  offers(adjudicator: Hex32): Promise<OfferTask[]>;
  tasks(adjudicator: Hex32): Promise<DecisionTask[]>;
  takeoversDue(adjudicator: Hex32): Promise<Commitment[]>;
  triggerFallback(commitmentId: Hex32): Promise<Result<unknown, Problem>>;
  appealExpiriesDue(adjudicator: Hex32): Promise<Hex32[]>;
  // SimChain only: party appeals and bonds stay in the full protocol (ADR-0031 §8).
  expireAppeal(commitmentId: Hex32): Promise<Result<unknown, Problem>>;
  // SimChain only: party appeals and bonds stay in the full protocol (ADR-0031 §8).
  bondCover(adjudicator: Hex32, commitment: Commitment): Promise<bigint>;
  ciphertext(uri: string): Promise<Uint8Array>;
  publishRecord(record: Judgment): Promise<string>;
  dealKeysDue?(adjudicator: Hex32): Promise<Commitment[]>;
  publishDealKey?(key: DealKey): Promise<void>;
  dealKey?(commitmentId: Hex32, adjudicator: Address): Promise<DealKey | null>;
  submit(message: AdjudicatorAcceptance | Decision): Promise<Result<unknown, Problem>>;
  registration(address: Hex32): Promise<AdjudicatorRegistration | null>;
  policy?(hash: Hex32): Promise<AdjudicatorPolicy | null>;
  signerCheck?(): SignerCheck;
}
