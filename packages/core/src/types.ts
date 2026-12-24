import type { TokenAmount } from './money/index.js';

export type { TokenAmount } from './money/index.js';

export type Address = `0x${string}`;
export type Hex32 = `0x${string}`;
export type Signature = `0x${string}`;
export type PartySignature = `0x${string}`;
export type Sha256 = `sha256:${string}`;
export type Timestamp = string;
export type Base64Url = string;
export type Bps = number;
export interface Fraction {
  numerator: number;
  denominator: number;
}
export type SettlementMode = 'guaranteed_on_decision' | 'settle_after_window' | 'optimistic';
export type RandomnessSource = 'sim' | 'drand-quicknet' | 'prevrandao';
export type DisclosureLevel = 'private' | 'judgment' | 'public';
export type IdentityMode = 'long-term' | 'pseudonymous';

export interface KeyUnlock {
  kind: 'none' | 'beacon-round';
  round?: number;
}

export interface EncryptedKey {
  recipient: Address;
  scheme: 'x25519-xsalsa20poly1305';
  ciphertext: Base64Url;
  unlock?: KeyUnlock;
}

export interface PrivateBody {
  hash: Hex32;
  envelopes: EncryptedKey[];
}

export interface PrivatePart {
  hash: Hex32;
  ciphertext: Base64Url;
  envelopes: EncryptedKey[];
}

export interface PrivateTerms {
  deliverable: PrivatePart;
  acceptance: PrivatePart;
}
export type PartyRole = 'buyer' | 'seller';
export type MimeType = 'text/csv' | 'application/json' | 'text/plain' | 'text/markdown';

export interface Scope {
  roles: PartyRole[];
  maxPerCommitment: TokenAmount;
  maxDaily: TokenAmount;
  categories?: string[];
  expiresAt: Timestamp;
}

export interface ContentRef {
  uri: string;
  sha256: Sha256;
}

interface CheckBase {
  id: string;
  required: boolean;
}

export type DeterministicCheck =
  | (CheckBase & { type: 'csv_columns_exact'; columns: string[] })
  | (CheckBase & { type: 'row_count_range'; min: number; max: number })
  | (CheckBase & { type: 'unique_key'; columns: string[] })
  | (CheckBase & { type: 'null_rate_max'; column: string; maxBps: Bps })
  | (CheckBase & { type: 'regex_match_rate_min'; column: string; pattern: string; minBps: Bps })
  | (CheckBase & { type: 'iso8601_date_column'; column: string })
  | (CheckBase & { type: 'json_schema'; schema: Record<string, unknown> })
  | (CheckBase & { type: 'reference_row_match_min'; reference: ContentRef; keyColumn: string; minBps: Bps })
  | (CheckBase & { type: 'hidden_characters_max'; max: HiddenCharacterMax })
  | (CheckBase & SignatureValidParams)
  | (CheckBase & { type: 'passes_through'; series: CheckSeries[]; waypoints: number[][]; tolerance: number })
  | (CheckBase & { type: 'monotonic_column'; series: CheckSeries; minStep?: number; maxStep?: number })
  | (CheckBase & { type: 'equal_lengths'; series: { pointer: string }[] })
  | (CheckBase & { type: 'files_present'; list: string; stores: string[]; maxBytes: number; maxFiles: number });

export type CheckSeries = { pointer: string } | { column: string };

export interface SignatureValidParams {
  type: 'signature_valid';
  alg: 'ecdsa-p256-sha256' | 'ed25519';
  publicKey: { pointer: string; format: 'spki-pem' | 'spki-base64'; spkiSha256: Sha256 };
  message: { pointer: string; encoding: 'utf8' | 'base64'; jsonEquals?: string };
  signature: { pointer: string; encoding: 'base64'; format: 'der' | 'raw' };
}

export interface HiddenCharacterMax {
  tag?: number;
  bidi?: number;
  variationSelector?: number;
  otherIgnorable?: number;
  total?: number;
}

export interface Criterion {
  id: string;
  description: string;
  weight: number;
  anchors: { '0': string; '1'?: string; '2': string; '3'?: string; '4': string };
}

export interface Deliverable {
  kind: 'dataset' | 'document' | 'other';
  description: string;
  format: MimeType;
  inputs?: ContentRef[];
  salt?: Hex32;
  notes?: string;
  sellerEncryptionPublicKey?: Base64Url;
}

export interface AcceptanceSpec {
  deterministicChecks: DeterministicCheck[];
  rubric: { criteria: Criterion[]; passThreshold: number };
  sealedChecks?: { count: number; commitment: Hex32; weightBps: Bps };
  salt?: Hex32;
  cureCap?: number;
}

export interface Adjudication {
  adjudicator: Address;
  fallbackAdjudicator: Address;
  appealAdjudicator: Address;
  policyId: string;
  fee: TokenAmount;
  registryHash: Hex32;
  policyHash: Hex32;
}

export interface Timing {
  offerExpiresAt: Timestamp;
  fundBy: Timestamp;
  deliverBy: Timestamp;
  judgeBy: Timestamp;
  fallbackBy: Timestamp;
  appealWindowSec: number;
  appealDecideSec: number;
  rejectGraceSec: number;
  maxSubmissions: 1;
  disputeBy?: Timestamp;
  disputeJudgeSec?: number;
  disputeFallbackSec?: number;
}

export interface CommitmentTerms {
  schemaVersion: '0.9';
  clubId: string;
  rulebookHash: Hex32;
  buyer: Address;
  seller: Address;
  buyerPaymentAddress: Address;
  sellerPayoutAddress: Address;
  deliverable: Deliverable;
  acceptance: AcceptanceSpec;
  price: TokenAmount;
  adjudication: Adjudication;
  timing: Timing;
  settlement: { mode: 'guaranteed_on_decision'; token: string; release: ReleaseRule };
  remedy: { onReject: 'full_refund' };
  disclosure: { level: DisclosureLevel };
  buyerEncryptionPublicKey: Base64Url;
  nonce: Hex32;
  createdAt: Timestamp;
}

export type ReleaseRule = 'on_decision' | 'on_decision_and_key';

export interface Commitment extends CommitmentTerms {
  id: Hex32;
  signatures: { seller: PartySignature; buyer?: PartySignature };
  adjudicatorAcceptance?: AdjudicatorAcceptance;
}

export type SealedCommitmentTerms = Omit<CommitmentTerms, 'deliverable' | 'acceptance'> & { privateTerms: PrivateTerms };
export type SealedCommitment = SealedCommitmentTerms & Pick<Commitment, 'id' | 'signatures' | 'adjudicatorAcceptance'>;
export type AnyCommitmentTerms = CommitmentTerms | SealedCommitmentTerms;

export type PrunedCommitmentTerms = Omit<CommitmentTerms, 'deliverable' | 'acceptance'> & { prunedTerms: { deliverableHash: Hex32; acceptanceHash: Hex32 } };
export type AnyCommitment = Commitment | SealedCommitment;

interface MessageBase {
  nonce: Hex32;
  expiresAt: Timestamp;
  signature: Signature;
}

export interface Offer extends MessageBase {
  type: 'Offer';
  commitmentId: Hex32;
  seller: Address;
  signature: PartySignature;
}

export interface Agree extends MessageBase {
  type: 'Agree';
  commitmentId: Hex32;
  buyer: Address;
  signature: PartySignature;
}

export interface AdjudicatorAcceptance extends MessageBase {
  type: 'AdjudicatorAcceptance';
  commitmentId: Hex32;
  adjudicator: Address;
  seedCommitment: Hex32;
  policyHash: Hex32;
  registryHash: Hex32;
  fee: TokenAmount;
  bondReserved: TokenAmount;
}

export interface FundingAuthorization extends MessageBase {
  type: 'FundingAuthorization';
  scheme: 'erc3009' | 'permit2';
  commitmentId: Hex32;
  from: Address;
  value: string;
  token: string;
  validAfter: Timestamp;
  validBefore: Timestamp;
}

export interface TransferAuthorization extends MessageBase {
  type: 'TransferAuthorization';
  scheme: 'erc3009';
  purpose: 'operator_fee';
  commitmentId: Hex32;
  from: Address;
  to: Address;
  value: string;
  token: string;
  validAfter: Timestamp;
  validBefore: Timestamp;
}

export interface EarlyAccept extends MessageBase {
  type: 'EarlyAccept';
  commitmentId: Hex32;
  buyer: Address;
  signature: PartySignature;
  attempt: number;
  deliveryHash: Hex32;
  afterReject: boolean;
}

export interface Cancel extends MessageBase {
  type: 'Cancel';
  commitmentId: Hex32;
  seller: Address;
  reasonCode?: Hex32;
  signature: PartySignature;
}

export type AdjudicatorRole = 'primary' | 'fallback' | 'appeal';
export type DecisionOutcome = 'accept' | 'reject' | 'escalate' | 'cure';
export type AppealGround = 'wrong-outcome' | 'missing-or-wrong-key' | 'policy-or-panel-violation' | 'mislabeled-model';

export interface SealedKey {
  scheme: 'x25519-xsalsa20poly1305';
  ciphertext: Base64Url;
}

export interface Decision extends MessageBase {
  type: 'Decision';
  commitmentId: Hex32;
  attempt: number;
  deliveryHash: Hex32;
  adjudicator: Address;
  role: AdjudicatorRole;
  outcome: DecisionOutcome;
  seed: Hex32;
  policyHash: Hex32;
  registryHash: Hex32;
  judgmentRecordHash: Hex32;
  keyForBuyer?: SealedKey;
  appealGround?: AppealGround;
  beacon?: BeaconProof;
  encryptedKeys?: EncryptedKey[];
}

export interface BeaconProof {
  source: RandomnessSource;
  round: number;
  value: Hex32;
  signature?: `0x${string}`;
}

export interface Dispute extends MessageBase {
  type: 'Dispute';
  commitmentId: Hex32;
  buyer: Address;
  signature: PartySignature;
  attempt: number;
  grounds: string;
  bond: TokenAmount;
  fee: TokenAmount;
  encryptedKeys: EncryptedKey[];
}

export interface AgentRevocation extends MessageBase {
  type: 'AgentRevocation';
  agent: Address;
  principal: Address;
}

export interface MemberAdmission extends MessageBase {
  type: 'MemberAdmission';
  clubId: string;
  member: Address;
  operator: Address;
  validUntil: Timestamp;
}

export interface MemberRevocation extends MessageBase {
  type: 'MemberRevocation';
  clubId: string;
  member: Address;
  operator: Address;
}

export interface ReadToken extends MessageBase {
  type: 'ReadToken';
  viewer: Address;
  commitmentId: Hex32;
  audience?: Address;
}

export interface Delegation extends MessageBase {
  type: 'Delegation';
  principal: Address;
  agent: Address;
  dealKey: Address;
  dealEncryptionKey: Base64Url;
  clubId: string;
  scope: Scope;
}

export interface KeyRegistration extends MessageBase {
  type: 'KeyRegistration';
  adjudicator: Address;
  encryptionPublicKey: Base64Url;
  keyId: string;
}

export interface AdjudicatorRegistrationMessage extends MessageBase {
  type: 'AdjudicatorRegistration';
  adjudicator: Address;
  encryptionPublicKey: Base64Url;
  keyId: string;
  policyHash: Hex32;
  registryHash: Hex32;
  fee: TokenAmount;
  poolTermsHash: Hex32;
  bodyHash: Hex32;
  issuedAt: Timestamp;
}

export interface InboxRequest extends MessageBase {
  type: 'Request';
  from: Address;
  to: Address;
  sealed: SealedProposal;
}

export interface SealedProposal {
  ciphertext: Base64Url;
  envelope: { scheme: 'x25519-xsalsa20poly1305'; ciphertext: Base64Url };
}

export type CredentialMessage = ReadToken | Delegation | KeyRegistration | AdjudicatorRegistrationMessage | InboxRequest;

export interface DisclosureBody {
  commitmentId: Hex32;
  publish?: Publish;
  keys: { acceptanceKey?: Base64Url; deliverableKey?: Base64Url; recordKeys?: Array<{ recordHash: Hex32; key: Base64Url }> };
}

export interface SettlementProjection {
  commitmentId: Hex32;
  disclosure: { level: DisclosureLevel };
  buyer: Address;
  seller: Address;
  price: TokenAmount;
  adjudication: Pick<Adjudication, 'adjudicator' | 'fallbackAdjudicator' | 'appealAdjudicator' | 'fee'>;
  timing: Timing;
  settlement: CommitmentTerms['settlement'];
  hashes: { deliverableHash: Hex32; acceptanceHash: Hex32; rulebookHash: Hex32; registryHash: Hex32; policyHash: Hex32 };
  disclosed?: { deliverable?: Deliverable; acceptance?: AcceptanceSpec };
}

export type SignedMessage =
  | Offer
  | Agree
  | AdjudicatorAcceptance
  | FundingAuthorization
  | EarlyAccept
  | Cancel
  | Decision
  | AgentRevocation
  | MemberAdmission
  | MemberRevocation
  | Dispute
  | TransferAuthorization;

export type PayoutsTo = 'parties' | 'any';

export interface Payout {
  to: Address;
  amount: TokenAmount;
}

export interface MutualSettlement {
  type: 'MutualSettlement';
  commitmentId: Hex32;
  deliveryHash: Hex32 | null;
  payouts: Payout[];
  releaseKey: boolean;
  afterReject: boolean;
  nonce: Hex32;
  expiresAt: Timestamp;
  buyerSignature: PartySignature;
  sellerSignature: PartySignature;
}

export interface Publish {
  type: 'Publish';
  commitmentId: Hex32;
  level: DisclosureLevel;
  nonce: Hex32;
  expiresAt: Timestamp;
  buyerSignature: PartySignature;
  sellerSignature: PartySignature;
}

export type CoSignedMessage = MutualSettlement | Publish;

export type Message = SignedMessage | CoSignedMessage | CredentialMessage;

export interface Delivery {
  commitmentId: Hex32;
  attempt: number;
  ciphertext: { uri: string; sha256: Sha256; bytes: number; cipher: 'aes-256-gcm' };
  plaintextSha256: Sha256;
  plaintextMime: MimeType;
  encryptedKeys: EncryptedKey[];
  buyerSealedKeyHash: Hex32;
  proofs: `0x${string}`[];
  submittedAt: Timestamp;
  signature: PartySignature;
}

export interface Appeal {
  commitmentId: Hex32;
  appellant: PartyRole;
  appellantAddress: Address;
  grounds: string;
  bond: TokenAmount;
  filedAt: Timestamp;
  signature: PartySignature;
}

export interface Mandate {
  principal: Address;
  agent: Address;
  clubId: string;
  scope: Scope;
  nonce: Hex32;
  issuedAt: Timestamp;
  signature: Signature;
}

export interface AgentRegistration {
  address: Address;
  clubId: string;
  memberId: string;
  principal: Address;
  scope: Scope;
  encryptionPublicKey?: Base64Url;
  mandateHash: Hex32;
  status: 'active' | 'revoked';
  registeredAt: Timestamp;
}

export interface Rulebook {
  version: string;
  open: boolean;
  documentUri?: string;
  minWindowsSec: { judge: number; fallback: number; appealWindow: number; appealDecide: number };
  windowCoverageRatioBps: Bps;
  appealBondRateBps: Bps;
  sealedChecksMaxWeightBps: Bps;
  maxSubmissions: number;
  defaultOutcome: {
    judged: { refundBuyer: true; sellerCompensationRateBps: Bps };
    optimistic?: { release: true; buyerCompensationRateBps: Bps };
  };
  allowedSettlementModes: SettlementMode[];
  allowedTokens: string[];
  panelPolicyMin: { panelSize: number; appealPanelSize: number; minFamilies: number };
  appealFee: TokenAmount;
  mutualSettlement: { allowed: boolean; adjudicatorFeeShareAfterDeliveryBps: number; payoutsTo: PayoutsTo };
  disclosureMin: DisclosureLevel;
  identityModes: IdentityMode[];
  firstLossShareMinBps: Bps;
  bondNoticePeriodMinSec: number;
  randomness: { source: RandomnessSource; chainHash?: Hex32 };
  minInspectionWindowSec: number;
  disputeBond: TokenAmount;
}

export interface Club {
  id: string;
  name: string;
  operator: Address;
  rulebook: Rulebook;
  rulebookHash: Hex32;
}

export interface AdjudicatorPolicy {
  id: string;
  panelSize: number;
  appealPanelSize: number;
  minFamilies: number;
  minFamiliesAppeal: number;
  minValid: number;
  minValidAppeal: number;
  minDecisionFamilies?: number;
  minDecisionFamiliesAppeal?: number;
  acceptSupermajority: Fraction;
  rejectSupermajority: Fraction;
  judgeTimeoutSec: number;
  rationaleMaxChars: number;
  promptTemplateHash: Hex32;
  appealPromptTemplateHash: Hex32;
  aggregationVersion: string;
  screenVersion: string;
  providerPrivacy: 'standard' | 'zdr' | 'tee' | 'local';
  disclosureMin: DisclosureLevel;
}

export interface AdjudicatorRegistration {
  address: Address;
  name: string;
  encryptionPublicKey: Base64Url;
  affiliations: string[];
  policy: AdjudicatorPolicy;
  registry: { hash: Hex32; uri: string };
  policyHash: Hex32;
  checkKinds?: string[];
  fee: { min: TokenAmount };
  pool: AdjudicatorPool;
  poolTermsHash: Hex32;
  metrics?: { falseAcceptRateBps: Bps; falseRejectRateBps: Bps; escalationRateBps: Bps; sampleSize: number; measuredAt: Timestamp };
  status: 'active' | 'suspended';
  registration?: RegistrationEnvelope;
}

export interface RegistrationEnvelope {
  keyId: string;
  bodyHash: Hex32;
  issuedAt: Timestamp;
  nonce: Hex32;
  expiresAt: Timestamp;
  signature: Signature;
}

export type RegisteredAdjudicator = Omit<AdjudicatorRegistration, 'pool' | 'registration'> & {
  pool: { terms: AdjudicatorPool['terms'] };
  registration: RegistrationEnvelope;
};

export interface AdjudicatorPool {
  junior: TokenAmount;
  senior: TokenAmount;
  reserved: TokenAmount;
  terms: { capitalChargeRateBps: Bps; capitalChargeToPoolRateBps: Bps; firstLossShareBps: Bps; noticePeriodSec: number };
}

export type EscrowStateKind =
  | 'Offered'
  | 'AcceptedByAdjudicator'
  | 'Agreed'
  | 'Held'
  | 'Delivered'
  | 'Disputed'
  | 'FallbackJudging'
  | 'Escalated'
  | 'Rejected'
  | 'Released'
  | 'Refunded'
  | 'Settled'
  | 'Defaulted'
  | 'Expired';
export type AppealStateKind = 'none' | 'open' | 'upheld' | 'overturned' | 'expired';

export interface CommitmentStateView {
  commitmentId: Hex32;
  escrowState: EscrowStateKind;
  appealState: AppealStateKind;
  attempt: number;
  deliveryHash?: Hex32;
  hold?: { amount: TokenAmount; railRef: string };
  deadlines: Record<string, Timestamp>;
  balances?: Record<Address, TokenAmount>;
  settled?: { payouts: Payout[]; keyReleased: boolean };
  settledAt?: Timestamp | null;
  finalAt?: Timestamp | null;
  lastEventSeq: number;
  updatedAt: Timestamp;
}

export type SettlementEventType =
  | 'club.registered'
  | 'agent.registered'
  | 'agent.revoked'
  | 'adjudicator.registered'
  | 'commitment.offered'
  | 'adjudicator.accepted'
  | 'member.admitted'
  | 'member.revoked'
  | 'commitment.agreed'
  | 'offer.expired'
  | 'hold.funded'
  | 'delivery.submitted'
  | 'judgment.decided'
  | 'fallback.triggered'
  | 'default.triggered'
  | 'settlement.reject_held'
  | 'appeal.filed'
  | 'appeal.decided'
  | 'appeal.expired'
  | 'settlement.released'
  | 'settlement.refunded'
  | 'settlement.reclaimed'
  | 'settlement.cancelled'
  | 'key.released'
  | 'bond.paid'
  | 'bond.deposited'
  | 'bond.withdrawn'
  | 'bond.slashed'
  | 'dispute.opened'
  | 'commitment.settled'
  | 'fee.operator';

export interface SettlementEvent {
  seq: number;
  type: SettlementEventType;
  commitmentId?: Hex32;
  at: Timestamp;
  actor?: Address | 'anyone';
  submittedVia?: string;
  payload: Record<string, unknown>;
  prevHash: Hex32;
  hash: Hex32;
}

export interface JudgeVerdict {
  criteria: Array<{ id: string; score: 0 | 1 | 2 | 3 | 4; evidence: string }>;
  overall: 'pass' | 'fail' | 'abstain';
  injectionSuspected: boolean;
  injectionEvidence?: string;
  rationale: string;
}

export type ReasonCode =
  | 'meets_terms'
  | 'complete'
  | 'accurate'
  | 'consistent'
  | 'well_formed'
  | 'missing_element'
  | 'incomplete'
  | 'inaccurate'
  | 'inconsistent'
  | 'malformed'
  | 'off_spec'
  | 'weak_execution'
  | 'filler_content'
  | 'unsupported_claim'
  | 'not_assessable'
  | 'other';
export type InjectionKind = 'instruction_override' | 'addressed_to_judge' | 'verdict_steer' | 'prompt_probe' | 'hidden_text' | 'other';
export type VerdictFormat = 'prose-1' | 'coded-1';

export interface CodedJudgeVerdict {
  criteria: Array<{ id: string; refs: string[]; reasons: ReasonCode[]; score: 0 | 1 | 2 | 3 | 4 }>;
  overall: 'pass' | 'fail' | 'abstain';
  injectionSuspected: boolean;
  injectionKinds: InjectionKind[];
  injectionRefs: string[];
}

export interface CodedRecordVerdict {
  format: 'coded-1';
  criteria: Array<{ id: string; refs: string[]; reasons: ReasonCode[]; score: 0 | 1 | 2 | 3 | 4 }>;
  overall: 'pass' | 'fail' | 'abstain';
  injectionSuspected: boolean;
  injectionKinds: InjectionKind[];
  injectionRefs: string[];
  dropped: { reasons: number; refs: number; keys: number };
}

export interface SealedProseVerdict {
  format: 'prose-sealed-1';
  criteria: Array<{ id: string; score: 0 | 1 | 2 | 3 | 4 }>;
  overall: 'pass' | 'fail' | 'abstain';
  injectionSuspected: boolean;
}

export interface JudgmentNotes {
  salt: Hex32;
  deterministic: Array<{ index: number; checkId: string; detail: string }>;
  screen: Array<{ index: number; kind: ScreenSignalKind; detail: string }>;
  members: Array<{ index: number; judgeId: string; evidence: Array<{ id: string; evidence: string }>; injectionEvidence?: string; rationale: string }>;
}

export interface SealedNotes {
  hash: Hex32;
  ciphertext: Base64Url;
  envelopes: EncryptedKey[];
}

export type ScreenSignalKind =
  | 'instruction_phrase'
  | 'encoded_run'
  | 'unicode_tags'
  | 'zero_width'
  | 'canary_echo'
  | 'classifier'
  | 'nfkc_changed'
  | 'variation_selector_run'
  | 'mixed_script'
  | 'hidden_characters';

export interface PanelMember {
  judgeId: string;
  provider: string;
  family: string;
  model: string;
  promptTemplateHash: Hex32;
  inputHash: Hex32;
  rubricHash: Hex32;
  latencyMs?: number;
  status: 'ok' | 'abstain' | 'timeout' | 'error' | 'recorded';
  verdict?: JudgeVerdict | CodedRecordVerdict | SealedProseVerdict;
}

export interface PanelNumbers {
  minFamilies: number;
  minDecisionFamilies: number;
  minValid: number;
  acceptSupermajority: Fraction;
  rejectSupermajority: Fraction;
}

export interface Judgment {
  commitmentId: Hex32;
  attempt: number;
  deliveryHash: Hex32;
  adjudicator: Address;
  role: AdjudicatorRole;
  intake: { plaintextHashVerified: boolean; mime: string; bytes: number; normalized: boolean };
  deterministic: Array<{ checkId: string; required: boolean; passed: boolean; detail?: string }>;
  screen: { flagged: boolean; signals: Array<{ kind: ScreenSignalKind; detail?: string }> };
  panel: {
    ran: boolean;
    policyId: string;
    policyHash: Hex32;
    seedSource: 'commit-reveal' | 'beacon';
    seedCommitment?: Hex32;
    beaconRound?: number;
    seed?: Hex32;
    members: PanelMember[];
    numbers?: PanelNumbers;
  };
  aggregate: {
    decision: DecisionOutcome | 'cure';
    weightedScore?: number | null;
    passCount?: number;
    failCount?: number;
    validCount?: number;
    passFamilies?: string[];
    reasons: string[];
  };
  recordUri?: string;
  notes?: SealedNotes;
  redacted?: { at: Timestamp; kinds: Array<'judge_text'> };
  privateRecord?: PrivateBody;
  recordHash: Hex32;
  decidedAt: Timestamp;
  signature: Signature;
}

export interface Page<T = unknown> {
  items: T[];
  nextCursor: string | null;
}

export type DeletionKind = 'judge_text' | 'adjudicator_copy' | 'terms_body' | 'cached_response' | 'deal_key' | 'reference_file';

export interface DealKey {
  type: 'DealKey';
  commitmentId: Hex32;
  adjudicator: Address;
  encryptionPublicKey: Base64Url;
  issuedAt: Timestamp;
  signature: Signature;
}

export interface DeletionRecord {
  type: 'Deletion';
  commitmentId: Hex32;
  operator: Address;
  finalState: 'Released' | 'Refunded' | 'Settled' | 'Expired';
  finalAt: Timestamp;
  finalSource?: 'contract_stage';
  finalEvent?: { seq: number; hash: Hex32 };
  deletedAt: Timestamp;
  items: Array<{ kind: DeletionKind; sha256: Sha256 }>;
  outsideReach: Array<{ provider: string; family: string; model: string }>;
  signature: Signature;
}

export interface Receipt {
  operator: Address;
  eventSeq: number;
  eventHash: Hex32;
  commitmentId?: Hex32;
  signature: Signature;
}

export interface OperatorStatus {
  operatorId: string;
  receiptSigner: Address;
  settlement: { kind: 'sim' | 'chain'; chainId?: string };
  domain: { name: 'Holdback'; version: string; chainId: string; verifyingContract: Address };
  apiVersion: string;
  schemaVersion: string;
  head: { eventSeq: number; lagBlocks?: number; lagSec: number };
  settlementModes: SettlementMode[];
  fees?: { operator: OperatorFeeSchedule };
}

export interface OperatorFeeSchedule {
  to: Address;
  token: string;
  bps: number;
  min: string;
  max: string | null;
  appliesAt: 'agree-and-fund';
  refundable: false;
}
