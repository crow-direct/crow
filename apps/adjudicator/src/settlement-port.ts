import type { StoreRead } from '@holdback/judgment';
import type { EscrowState, 
  SignerCheck,
  AdjudicatorAcceptance,
  AdjudicatorPolicy,
  AdjudicatorRegistration,
  Address,
  AdjudicatorRole,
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
} from '@holdback/core';
import type { RandomnessSource } from './randomness.js';

export interface DecisionTask {
  commitment: Commitment;
  role: AdjudicatorRole;
  attempt: number;
  delivery: Delivery;
  deliveredAt?: Timestamp;
  heldAt?: Timestamp;
  releasedKey?: EncryptedKey;
  roundFixedAt?: Timestamp;
  firstDecider?: Address;
  deadline: Timestamp;
  cures?: number;
}

export interface OfferTask {
  commitment: Commitment;
}

export interface AdjudicatorSettlement {
  readonly appliesCure?: boolean;
  now(): Timestamp;
  randomness(commitment: Commitment): RandomnessSource | null;
  offers(adjudicator: Hex32): Promise<OfferTask[]>;
  tasks(adjudicator: Hex32): Promise<DecisionTask[]>;
  takeoversDue(adjudicator: Hex32): Promise<Commitment[]>;
  triggerFallback(commitmentId: Hex32): Promise<Result<unknown, Problem>>;
  ciphertext(uri: string): Promise<Uint8Array>;
  file?: StoreRead | undefined;
  stage?(commitmentId: Hex32): EscrowState['kind'] | null;
  publishRecord(record: Judgment): Promise<string>;
  dealKeysDue?(adjudicator: Hex32): Promise<Commitment[]>;
  publishDealKey?(key: DealKey): Promise<void>;
  dealKey?(commitmentId: Hex32, adjudicator: Address): Promise<DealKey | null>;
  submit(message: AdjudicatorAcceptance | Decision): Promise<Result<unknown, Problem>>;
  registration(address: Hex32): Promise<AdjudicatorRegistration | null>;
  policy?(hash: Hex32): Promise<AdjudicatorPolicy | null>;
  signerCheck?(): SignerCheck;
}
