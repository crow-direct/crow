import { hashStruct, hashTypedData, isAddressEqual, recoverTypedDataAddress, type Hex } from 'viem';
import { signTypedData } from 'viem/accounts';
import { canonicalKeccak } from './canonical.js';
import type { SignerCheck } from './signer.js';
import { instant } from './timing.js';
import type {
  Address,
  AdjudicatorRegistration,
  AdjudicatorRegistrationMessage,
  AnyCommitment,
  AnyCommitmentTerms,
  Appeal,
  Cancel,
  Commitment,
  CommitmentTerms,
  CredentialMessage,
  SealedCommitmentTerms,
  Delivery,
  EncryptedKey,
  SealedKey,
  Hex32,
  Mandate,
  CoSignedMessage,
  MutualSettlement,
  DealKey,
  DeletionRecord,
  PrunedCommitmentTerms,
  Receipt,
  RegisteredAdjudicator,
  Scope,
  SealedProposal,
  InboxRequest,
  Signature,
  SignedMessage,
  Timestamp,
  TokenAmount,
} from './types.js';

export const SIMCHAIN_VERIFYING_CONTRACT: Address = '0x00000000000000000000000000000000484f4c44';

export interface HoldbackDomain {
  name: 'Holdback';
  version: '0.9';
  chainId: bigint;
  verifyingContract: Address;
}

export function holdbackDomain(chainId: number | bigint, verifyingContract: Address = SIMCHAIN_VERIFYING_CONTRACT): HoldbackDomain {
  return { name: 'Holdback', version: '0.9', chainId: BigInt(chainId), verifyingContract };
}

const ZERO32: Hex32 = `0x${'0'.repeat(64)}`;
const ZERO_ADDRESS: Address = `0x${'0'.repeat(40)}`;
const field = (name: string, type: string) => ({ name, type });
const stamp = (name: string) => field(name, 'uint64');
const expiring = [field('nonce', 'bytes32'), stamp('expiresAt')];

const structs = {
  TokenAmount: [field('token', 'string'), field('amount', 'uint256')],
  Adjudication: [
    field('adjudicator', 'address'),
    field('fallbackAdjudicator', 'address'),
    field('appealAdjudicator', 'address'),
    field('policyId', 'string'),
    field('fee', 'TokenAmount'),
    field('registryHash', 'bytes32'),
    field('policyHash', 'bytes32'),
  ],
  Timing: [
    stamp('offerExpiresAt'),
    stamp('fundBy'),
    stamp('deliverBy'),
    stamp('judgeBy'),
    stamp('fallbackBy'),
    field('appealWindowSec', 'uint64'),
    field('appealDecideSec', 'uint64'),
    field('rejectGraceSec', 'uint64'),
    field('maxSubmissions', 'uint8'),
    stamp('disputeBy'),
    field('disputeJudgeSec', 'uint64'),
    field('disputeFallbackSec', 'uint64'),
  ],
  Settlement: [field('mode', 'string'), field('token', 'string'), field('release', 'string')],
  Remedy: [field('onReject', 'string')],
  SealedKey: [field('scheme', 'string'), field('ciphertext', 'string')],
  Beacon: [field('source', 'string'), field('round', 'uint64'), field('value', 'bytes32'), field('signature', 'bytes')],
  Ciphertext: [field('uri', 'string'), field('sha256', 'string'), field('bytes', 'uint64'), field('cipher', 'string')],
  EncryptedKey: [field('recipient', 'address'), field('scheme', 'string'), field('ciphertext', 'string'), field('unlock', 'KeyUnlock')],
  KeyUnlock: [field('kind', 'string'), field('round', 'uint64')],
  Payout: [field('to', 'address'), field('amount', 'TokenAmount')],
  Disclosure: [field('level', 'string')],
  Scope: [
    field('roles', 'string[]'),
    field('maxPerCommitment', 'TokenAmount'),
    field('maxDaily', 'TokenAmount'),
    field('hasCategories', 'bool'),
    field('categories', 'string[]'),
    stamp('expiresAt'),
  ],
};

const termsType = [
  field('schemaVersion', 'string'),
  field('clubId', 'string'),
  field('rulebookHash', 'bytes32'),
  field('buyer', 'address'),
  field('seller', 'address'),
  field('buyerPaymentAddress', 'address'),
  field('sellerPayoutAddress', 'address'),
  field('deliverableHash', 'bytes32'),
  field('acceptanceHash', 'bytes32'),
  field('price', 'TokenAmount'),
  field('adjudication', 'Adjudication'),
  field('timing', 'Timing'),
  field('settlement', 'Settlement'),
  field('remedy', 'Remedy'),
  field('disclosure', 'Disclosure'),
  field('buyerEncryptionPublicKey', 'string'),
  field('nonce', 'bytes32'),
  stamp('createdAt'),
];

export const messageTypes = {
  Offer: [field('commitmentId', 'bytes32'), field('seller', 'address'), ...expiring],
  Agree: [field('commitmentId', 'bytes32'), field('buyer', 'address'), ...expiring],
  AdjudicatorAcceptance: [
    field('commitmentId', 'bytes32'),
    field('adjudicator', 'address'),
    field('seedCommitment', 'bytes32'),
    field('policyHash', 'bytes32'),
    field('registryHash', 'bytes32'),
    field('fee', 'TokenAmount'),
    field('bondReserved', 'TokenAmount'),
    ...expiring,
  ],
  FundingAuthorization: [
    field('scheme', 'string'),
    field('commitmentId', 'bytes32'),
    field('from', 'address'),
    field('value', 'uint256'),
    field('token', 'string'),
    stamp('validAfter'),
    stamp('validBefore'),
    ...expiring,
  ],
  TransferAuthorization: [
    field('scheme', 'string'),
    field('purpose', 'string'),
    field('commitmentId', 'bytes32'),
    field('from', 'address'),
    field('to', 'address'),
    field('value', 'uint256'),
    field('token', 'string'),
    stamp('validAfter'),
    stamp('validBefore'),
    ...expiring,
  ],
  EarlyAccept: [field('commitmentId', 'bytes32'), field('buyer', 'address'), field('attempt', 'uint8'), field('deliveryHash', 'bytes32'), field('afterReject', 'bool'), ...expiring],
  Cancel: [field('commitmentId', 'bytes32'), field('seller', 'address'), field('reasonCode', 'bytes32'), ...expiring],
  Decision: [
    field('commitmentId', 'bytes32'),
    field('attempt', 'uint8'),
    field('deliveryHash', 'bytes32'),
    field('adjudicator', 'address'),
    field('role', 'string'),
    field('outcome', 'string'),
    field('seed', 'bytes32'),
    field('policyHash', 'bytes32'),
    field('registryHash', 'bytes32'),
    field('judgmentRecordHash', 'bytes32'),
    field('keyForBuyer', 'SealedKey'),
    field('appealGround', 'string'),
    field('beacon', 'Beacon'),
    field('encryptedKeys', 'EncryptedKey[]'),
    ...expiring,
  ],
  AgentRevocation: [field('agent', 'address'), field('principal', 'address'), ...expiring],
  MemberAdmission: [field('clubId', 'string'), field('member', 'address'), field('operator', 'address'), stamp('validUntil'), ...expiring],
  MemberRevocation: [field('clubId', 'string'), field('member', 'address'), field('operator', 'address'), ...expiring],
  Dispute: [
    field('commitmentId', 'bytes32'),
    field('buyer', 'address'),
    field('attempt', 'uint8'),
    field('grounds', 'string'),
    field('bond', 'TokenAmount'),
    field('fee', 'TokenAmount'),
    field('encryptedKeys', 'EncryptedKey[]'),
    ...expiring,
  ],
  Delivery: [
    field('commitmentId', 'bytes32'),
    field('attempt', 'uint8'),
    field('ciphertext', 'Ciphertext'),
    field('plaintextSha256', 'string'),
    field('plaintextMime', 'string'),
    field('encryptedKeys', 'EncryptedKey[]'),
    field('buyerSealedKeyHash', 'bytes32'),
    field('proofs', 'bytes[]'),
    stamp('submittedAt'),
  ],
  Appeal: [
    field('commitmentId', 'bytes32'),
    field('appellant', 'string'),
    field('appellantAddress', 'address'),
    field('grounds', 'string'),
    field('bond', 'TokenAmount'),
    stamp('filedAt'),
  ],
  MutualSettlement: [
    field('commitmentId', 'bytes32'),
    field('hasDelivery', 'bool'),
    field('deliveryHash', 'bytes32'),
    field('payouts', 'Payout[]'),
    field('releaseKey', 'bool'),
    field('afterReject', 'bool'),
    ...expiring,
  ],
  Publish: [field('commitmentId', 'bytes32'), field('level', 'string'), ...expiring],
  ReadToken: [field('viewer', 'address'), field('commitmentId', 'bytes32'), field('hasAudience', 'bool'), field('audience', 'address'), ...expiring],
  Delegation: [
    field('principal', 'address'),
    field('agent', 'address'),
    field('dealKey', 'address'),
    field('dealEncryptionKey', 'string'),
    field('clubId', 'string'),
    field('scope', 'Scope'),
    ...expiring,
  ],
  KeyRegistration: [field('adjudicator', 'address'), field('encryptionPublicKey', 'string'), field('keyId', 'string'), ...expiring],
  Request: [field('from', 'address'), field('to', 'address'), field('bodyHash', 'bytes32'), ...expiring],
  AdjudicatorRegistration: [
    field('adjudicator', 'address'),
    field('encryptionPublicKey', 'string'),
    field('keyId', 'string'),
    field('policyHash', 'bytes32'),
    field('registryHash', 'bytes32'),
    field('fee', 'TokenAmount'),
    field('poolTermsHash', 'bytes32'),
    field('bodyHash', 'bytes32'),
    stamp('issuedAt'),
    ...expiring,
  ],
  Receipt: [field('operator', 'address'), field('eventSeq', 'uint64'), field('eventHash', 'bytes32'), field('hasCommitment', 'bool'), field('commitmentId', 'bytes32')],
  Deletion: [field('operator', 'address'), field('commitmentId', 'bytes32'), field('bodyHash', 'bytes32')],
  DealKey: [field('commitmentId', 'bytes32'), field('adjudicator', 'address'), field('encryptionPublicKey', 'string'), stamp('issuedAt')],
  Mandate: [field('principal', 'address'), field('agent', 'address'), field('clubId', 'string'), field('scope', 'Scope'), field('nonce', 'bytes32'), stamp('issuedAt')],
};

export const eip712Types = { ...structs, CommitmentTerms: termsType, ...messageTypes };

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type SignableMessage =
  | SignedMessage
  | CredentialMessage
  | (Delivery & { type: 'Delivery' })
  | (Appeal & { type: 'Appeal' })
  | (Receipt & { type: 'Receipt' })
  | DeletionRecord
  | DealKey
  | (Mandate & { type: 'Mandate' });
export type UnsignedCoSigned = DistributiveOmit<CoSignedMessage, 'buyerSignature' | 'sellerSignature'>;
export type UnsignedMessage = DistributiveOmit<SignableMessage, 'signature'> | UnsignedCoSigned;

type Encoded = Record<string, unknown>;

function seconds(ts: Timestamp): bigint {
  const ms = instant(ts);
  if (ms === undefined) throw new RangeError(`cannot encode timestamp ${ts}: need RFC 3339 in whole seconds`);
  return BigInt(ms / 1000);
}

const amount = (a: TokenAmount): Encoded => ({ token: a.token, amount: BigInt(a.amount) });
const key = (k: EncryptedKey): Encoded => ({
  recipient: k.recipient,
  scheme: k.scheme,
  ciphertext: k.ciphertext,
  unlock: k.unlock ? { kind: k.unlock.kind, round: BigInt(k.unlock.round ?? 0) } : { kind: '', round: 0n },
});
const scope = (s: Scope): Encoded => ({
  roles: s.roles,
  maxPerCommitment: amount(s.maxPerCommitment),
  maxDaily: amount(s.maxDaily),
  hasCategories: s.categories !== undefined,
  categories: s.categories ?? [],
  expiresAt: seconds(s.expiresAt),
});

export const isSealed = (t: AnyCommitmentTerms): t is SealedCommitmentTerms => (t as Partial<SealedCommitmentTerms>).privateTerms !== undefined;

export const isPruned = (t: object): t is PrunedCommitmentTerms => (t as Partial<PrunedCommitmentTerms>).prunedTerms !== undefined;

export const hidesBodies = (t: Pick<CommitmentTerms, 'disclosure'>): boolean => t.disclosure.level !== 'public';

type Bodies = Pick<CommitmentTerms, 'deliverable' | 'acceptance'>;

export function pruneTerms<T extends AnyCommitmentTerms>(t: T): { pruned: Omit<T, 'deliverable' | 'acceptance' | 'privateTerms'> & Pick<PrunedCommitmentTerms, 'prunedTerms'>; removed: T extends SealedCommitmentTerms ? Pick<SealedCommitmentTerms, 'privateTerms'> : Bodies } {
  const { deliverable, acceptance, privateTerms, ...rest } = t as T & Partial<Bodies & SealedCommitmentTerms>;
  return { pruned: { ...rest, prunedTerms: bodyHashes(t) }, removed: (privateTerms ? { privateTerms } : { deliverable, acceptance }) as never };
}

export const hashedTermsOf = (t: AnyCommitmentTerms): PrunedCommitmentTerms => pruneTerms(t).pruned as PrunedCommitmentTerms;

export function bodyHashes(t: AnyCommitmentTerms | PrunedCommitmentTerms): { deliverableHash: Hex32; acceptanceHash: Hex32 } {
  if (isPruned(t)) return { deliverableHash: t.prunedTerms.deliverableHash, acceptanceHash: t.prunedTerms.acceptanceHash };
  return isSealed(t)
    ? { deliverableHash: t.privateTerms.deliverable.hash, acceptanceHash: t.privateTerms.acceptance.hash }
    : { deliverableHash: canonicalKeccak(t.deliverable), acceptanceHash: canonicalKeccak(t.acceptance) };
}

export function offeredTermsOf(c: AnyCommitment): AnyCommitmentTerms | PrunedCommitmentTerms {
  if (!isPruned(c)) return termsOf(c);
  const t = { ...termsOf(c as unknown as Commitment) } as Record<string, unknown>;
  delete t['deliverable'];
  delete t['acceptance'];
  return { ...t, prunedTerms: c.prunedTerms } as PrunedCommitmentTerms;
}

export function termsOf(c: Commitment): CommitmentTerms;
export function termsOf(c: AnyCommitment): AnyCommitmentTerms;
export function termsOf(c: AnyCommitment): AnyCommitmentTerms {
  const bodies = isSealed(c) ? { privateTerms: c.privateTerms } : { deliverable: c.deliverable, acceptance: c.acceptance };
  return {
    schemaVersion: c.schemaVersion,
    clubId: c.clubId,
    rulebookHash: c.rulebookHash,
    buyer: c.buyer,
    seller: c.seller,
    buyerPaymentAddress: c.buyerPaymentAddress,
    sellerPayoutAddress: c.sellerPayoutAddress,
    ...bodies,
    price: c.price,
    adjudication: c.adjudication,
    timing: c.timing,
    settlement: c.settlement,
    remedy: c.remedy,
    disclosure: c.disclosure,
    buyerEncryptionPublicKey: c.buyerEncryptionPublicKey,
    nonce: c.nonce,
    createdAt: c.createdAt,
  } as AnyCommitmentTerms;
}

export function typedTermsOf(t: AnyCommitmentTerms | PrunedCommitmentTerms): Encoded {
  return {
    schemaVersion: t.schemaVersion,
    clubId: t.clubId,
    rulebookHash: t.rulebookHash,
    buyer: t.buyer,
    seller: t.seller,
    buyerPaymentAddress: t.buyerPaymentAddress,
    sellerPayoutAddress: t.sellerPayoutAddress,
    ...bodyHashes(t),
    price: amount(t.price),
    adjudication: { ...t.adjudication, fee: amount(t.adjudication.fee) },
    timing: {
      offerExpiresAt: seconds(t.timing.offerExpiresAt),
      fundBy: seconds(t.timing.fundBy),
      deliverBy: seconds(t.timing.deliverBy),
      judgeBy: seconds(t.timing.judgeBy),
      fallbackBy: seconds(t.timing.fallbackBy),
      appealWindowSec: BigInt(t.timing.appealWindowSec),
      appealDecideSec: BigInt(t.timing.appealDecideSec),
      rejectGraceSec: BigInt(t.timing.rejectGraceSec),
      maxSubmissions: t.timing.maxSubmissions,
      disputeBy: t.timing.disputeBy === undefined ? 0n : seconds(t.timing.disputeBy),
      disputeJudgeSec: BigInt(t.timing.disputeJudgeSec ?? 0),
      disputeFallbackSec: BigInt(t.timing.disputeFallbackSec ?? 0),
    },
    settlement: t.settlement,
    remedy: t.remedy,
    disclosure: t.disclosure,
    buyerEncryptionPublicKey: t.buyerEncryptionPublicKey,
    nonce: t.nonce,
    createdAt: seconds(t.createdAt),
  };
}

const expiry = (m: { nonce: Hex32; expiresAt: Timestamp }): Encoded => ({ nonce: m.nonce, expiresAt: seconds(m.expiresAt) });

export function typedDataOf(m: UnsignedMessage): { primaryType: UnsignedMessage['type']; message: Encoded } {
  return { primaryType: m.type, message: encodeMessage(m) };
}

function encodeMessage(m: UnsignedMessage): Encoded {
  switch (m.type) {
    case 'Offer':
      return { commitmentId: m.commitmentId, seller: m.seller, ...expiry(m) };
    case 'Agree':
      return { commitmentId: m.commitmentId, buyer: m.buyer, ...expiry(m) };
    case 'AdjudicatorAcceptance':
      return {
        commitmentId: m.commitmentId,
        adjudicator: m.adjudicator,
        seedCommitment: m.seedCommitment,
        policyHash: m.policyHash,
        registryHash: m.registryHash,
        fee: amount(m.fee),
        bondReserved: amount(m.bondReserved),
        ...expiry(m),
      };
    case 'FundingAuthorization':
      return {
        scheme: m.scheme,
        commitmentId: m.commitmentId,
        from: m.from,
        value: BigInt(m.value),
        token: m.token,
        validAfter: seconds(m.validAfter),
        validBefore: seconds(m.validBefore),
        ...expiry(m),
      };
    case 'TransferAuthorization':
      return {
        scheme: m.scheme,
        purpose: m.purpose,
        commitmentId: m.commitmentId,
        from: m.from,
        to: m.to,
        value: BigInt(m.value),
        token: m.token,
        validAfter: seconds(m.validAfter),
        validBefore: seconds(m.validBefore),
        ...expiry(m),
      };
    case 'EarlyAccept':
      return { commitmentId: m.commitmentId, buyer: m.buyer, attempt: m.attempt, deliveryHash: m.deliveryHash, afterReject: m.afterReject, ...expiry(m) };
    case 'Cancel':
      return { commitmentId: m.commitmentId, seller: m.seller, reasonCode: m.reasonCode ?? ZERO32, ...expiry(m) };
    case 'Decision':
      return {
        commitmentId: m.commitmentId,
        attempt: m.attempt,
        deliveryHash: m.deliveryHash,
        adjudicator: m.adjudicator,
        role: m.role,
        outcome: m.outcome,
        seed: m.seed,
        policyHash: m.policyHash,
        registryHash: m.registryHash,
        judgmentRecordHash: m.judgmentRecordHash,
        keyForBuyer: m.keyForBuyer ?? { scheme: '', ciphertext: '' },
        appealGround: m.appealGround ?? '',
        beacon: m.beacon
          ? { source: m.beacon.source, round: BigInt(m.beacon.round), value: m.beacon.value, signature: m.beacon.signature ?? '0x' }
          : { source: '', round: 0n, value: ZERO32, signature: '0x' },
        encryptedKeys: (m.encryptedKeys ?? []).map(key),
        ...expiry(m),
      };
    case 'AgentRevocation':
      return { agent: m.agent, principal: m.principal, ...expiry(m) };
    case 'MemberAdmission':
      return { clubId: m.clubId, member: m.member, operator: m.operator, validUntil: seconds(m.validUntil), ...expiry(m) };
    case 'MemberRevocation':
      return { clubId: m.clubId, member: m.member, operator: m.operator, ...expiry(m) };
    case 'Dispute':
      return {
        commitmentId: m.commitmentId,
        buyer: m.buyer,
        attempt: m.attempt,
        grounds: m.grounds,
        bond: amount(m.bond),
        fee: amount(m.fee),
        encryptedKeys: m.encryptedKeys.map(key),
        ...expiry(m),
      };
    case 'Publish':
      return { commitmentId: m.commitmentId, level: m.level, ...expiry(m) };
    case 'ReadToken':
      return { viewer: m.viewer, commitmentId: m.commitmentId, hasAudience: m.audience !== undefined, audience: m.audience ?? ZERO_ADDRESS, ...expiry(m) };
    case 'Delegation':
      return {
        principal: m.principal,
        agent: m.agent,
        dealKey: m.dealKey,
        dealEncryptionKey: m.dealEncryptionKey,
        clubId: m.clubId,
        scope: scope(m.scope),
        ...expiry(m),
      };
    case 'KeyRegistration':
      return { adjudicator: m.adjudicator, encryptionPublicKey: m.encryptionPublicKey, keyId: m.keyId, ...expiry(m) };
    case 'Request':
      return { from: m.from, to: m.to, bodyHash: requestBodyHash(m.sealed), ...expiry(m) };
    case 'AdjudicatorRegistration':
      return {
        adjudicator: m.adjudicator,
        encryptionPublicKey: m.encryptionPublicKey,
        keyId: m.keyId,
        policyHash: m.policyHash,
        registryHash: m.registryHash,
        fee: amount(m.fee),
        poolTermsHash: m.poolTermsHash,
        bodyHash: m.bodyHash,
        issuedAt: seconds(m.issuedAt),
        ...expiry(m),
      };
    case 'MutualSettlement':
      return {
        commitmentId: m.commitmentId,
        hasDelivery: m.deliveryHash !== null,
        deliveryHash: m.deliveryHash ?? ZERO32,
        payouts: m.payouts.map((p) => ({ to: p.to, amount: amount(p.amount) })),
        releaseKey: m.releaseKey,
        afterReject: m.afterReject,
        ...expiry(m),
      };
    case 'Deletion':
      return { operator: m.operator, commitmentId: m.commitmentId, bodyHash: deletionBodyHash(m) };
    case 'DealKey':
      return { commitmentId: m.commitmentId, adjudicator: m.adjudicator, encryptionPublicKey: m.encryptionPublicKey, issuedAt: seconds(m.issuedAt) };
    case 'Receipt':
      return { operator: m.operator, eventSeq: BigInt(m.eventSeq), eventHash: m.eventHash, hasCommitment: m.commitmentId !== undefined, commitmentId: m.commitmentId ?? ZERO32 };
    case 'Delivery':
      return {
        commitmentId: m.commitmentId,
        attempt: m.attempt,
        ciphertext: { ...m.ciphertext, bytes: BigInt(m.ciphertext.bytes) },
        plaintextSha256: m.plaintextSha256,
        plaintextMime: m.plaintextMime,
        encryptedKeys: m.encryptedKeys.map(key),
        buyerSealedKeyHash: m.buyerSealedKeyHash,
        proofs: m.proofs,
        submittedAt: seconds(m.submittedAt),
      };
    case 'Appeal':
      return {
        commitmentId: m.commitmentId,
        appellant: m.appellant,
        appellantAddress: m.appellantAddress,
        grounds: m.grounds,
        bond: amount(m.bond),
        filedAt: seconds(m.filedAt),
      };
    case 'Mandate':
      return { principal: m.principal, agent: m.agent, clubId: m.clubId, scope: scope(m.scope), nonce: m.nonce, issuedAt: seconds(m.issuedAt) };
  }
}

export function commitmentId(terms: AnyCommitmentTerms | PrunedCommitmentTerms): Hex32 {
  return hashStruct({ primaryType: 'CommitmentTerms', types: eip712Types, data: typedTermsOf(terms) });
}

type Typed = { domain: HoldbackDomain; types: typeof eip712Types; primaryType: string; message: Encoded };
const typed = (domain: HoldbackDomain, primaryType: string, message: Encoded): Typed => ({ domain, types: eip712Types, primaryType, message });

export function deliveryHash(d: Delivery): Hex32 {
  const unsigned: Omit<Delivery, 'signature'> & { signature?: unknown } = { ...d };
  delete unsigned.signature;
  return hashStruct({ primaryType: 'Delivery', types: eip712Types, data: encodeMessage({ ...unsigned, type: 'Delivery' }) });
}

export function cancelHash(m: Cancel): Hex32 {
  return hashStruct({ primaryType: 'Cancel', types: eip712Types, data: encodeMessage(m) });
}

export const NO_SEALED_KEY: Hex32 = `0x${'00'.repeat(32)}`;

export function sealedKeyHash(recipient: Address, sealed: SealedKey): Hex32 {
  return hashStruct({ primaryType: 'EncryptedKey', types: eip712Types, data: key({ recipient, scheme: sealed.scheme, ciphertext: sealed.ciphertext }) });
}

export function committedKeyOf(d: Pick<Delivery, 'encryptedKeys' | 'buyerSealedKeyHash'>, buyer: Address): EncryptedKey | undefined {
  return d.encryptedKeys.find((k) => k.recipient.toLowerCase() === buyer.toLowerCase() && !k.unlock && sealedKeyHash(buyer, k) === d.buyerSealedKeyHash.toLowerCase());
}

export function registeredBody(record: AdjudicatorRegistration | Omit<RegisteredAdjudicator, 'registration'>): Record<string, unknown> {
  const body: Record<string, unknown> = { ...record, pool: { terms: record.pool.terms } };
  for (const k of ['registration', 'bond', 'observed']) delete body[k];
  return body;
}

export const requestBodyHash = (sealed: SealedProposal): Hex32 => canonicalKeccak(sealed);

export const registrationBodyHash = (record: AdjudicatorRegistration | Omit<RegisteredAdjudicator, 'registration'>): Hex32 => canonicalKeccak(registeredBody(record));

export function registrationMessageOf(record: AdjudicatorRegistration | RegisteredAdjudicator): AdjudicatorRegistrationMessage {
  const e = record.registration;
  if (!e) throw new RangeError(`the record for ${record.address} carries no registration envelope`);
  return {
    type: 'AdjudicatorRegistration',
    adjudicator: record.address,
    encryptionPublicKey: record.encryptionPublicKey,
    keyId: e.keyId,
    policyHash: record.policyHash,
    registryHash: record.registry.hash,
    fee: record.fee.min,
    poolTermsHash: record.poolTermsHash,
    bodyHash: e.bodyHash,
    issuedAt: e.issuedAt,
    nonce: e.nonce,
    expiresAt: e.expiresAt,
    signature: e.signature,
  };
}

export async function verifyRegistration(domain: HoldbackDomain, record: AdjudicatorRegistration | RegisteredAdjudicator): Promise<boolean> {
  try {
    if (!record.registration) return false;
    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
    if (!same(canonicalKeccak(record.policy), record.policyHash) || !same(canonicalKeccak(record.pool.terms), record.poolTermsHash)) return false;
    if (!same(registrationBodyHash(record), record.registration.bodyHash)) return false;
    return await verifyMessage(domain, registrationMessageOf(record), record.address);
  } catch {
    return false;
  }
}

export const messageDigest = (domain: HoldbackDomain, message: UnsignedMessage): Hex32 =>
  hashTypedData(typed(domain, message.type, encodeMessage(message)) as Parameters<typeof hashTypedData>[0]);

export const requestId = (domain: HoldbackDomain, r: Omit<InboxRequest, 'signature'> | InboxRequest): Hex32 => {
  const unsigned = { ...(r as InboxRequest) } as Partial<InboxRequest>;
  delete unsigned.signature;
  return messageDigest(domain, unsigned as Omit<InboxRequest, 'signature'>);
};

export const termsDigest = (domain: HoldbackDomain, terms: AnyCommitmentTerms): Hex32 =>
  hashTypedData(typed(domain, 'CommitmentTerms', typedTermsOf(terms)) as Parameters<typeof hashTypedData>[0]);

async function sign(privateKey: Hex, t: Typed): Promise<Signature> {
  return signTypedData({ privateKey, ...t } as Parameters<typeof signTypedData>[0]);
}

async function recoversTo(t: Typed, signature: Signature, expected: Address, check?: SignerCheck): Promise<boolean> {
  if (check) {
    let digest: Hex32;
    try {
      digest = hashTypedData(t as Parameters<typeof hashTypedData>[0]);
    } catch {
      return false;
    }
    return check(digest, signature, expected);
  }
  try {
    const signer = await recoverTypedDataAddress({ ...t, signature } as Parameters<typeof recoverTypedDataAddress>[0]);
    return isAddressEqual(signer, expected);
  } catch {
    return false;
  }
}

export const signTerms = (privateKey: Hex, domain: HoldbackDomain, terms: AnyCommitmentTerms): Promise<Signature> =>
  sign(privateKey, typed(domain, 'CommitmentTerms', typedTermsOf(terms)));

export function verifyTerms(domain: HoldbackDomain, terms: AnyCommitmentTerms | PrunedCommitmentTerms, signature: Signature, expected: Address, check?: SignerCheck): Promise<boolean> {
  return recoversTo(typed(domain, 'CommitmentTerms', typedTermsOf(terms)), signature, expected, check);
}

export function deletionBodyHash(d: Omit<DeletionRecord, 'signature'> & { signature?: unknown }): Hex32 {
  const body: Record<string, unknown> = { ...d };
  delete body['signature'];
  return canonicalKeccak(body);
}

export const signMessage = (privateKey: Hex, domain: HoldbackDomain, message: UnsignedMessage): Promise<Signature> =>
  sign(privateKey, typed(domain, message.type, encodeMessage(message)));

export async function verifyMessage(domain: HoldbackDomain, message: SignableMessage, expected: Address, check?: SignerCheck): Promise<boolean> {
  const { signature, ...unsigned } = message;
  let encoded: Encoded;
  try {
    encoded = encodeMessage(unsigned as UnsignedMessage);
  } catch {
    return false;
  }
  return recoversTo(typed(domain, message.type, encoded), signature, expected, check);
}

export async function verifyCoSigned(domain: HoldbackDomain, m: CoSignedMessage, buyer: Address, seller: Address, check?: SignerCheck): Promise<boolean> {
  const { buyerSignature, sellerSignature, ...unsigned } = m;
  let encoded: Encoded;
  try {
    encoded = encodeMessage(unsigned as UnsignedCoSigned);
  } catch {
    return false;
  }
  const t = typed(domain, m.type, encoded);
  return (await recoversTo(t, buyerSignature, buyer, check)) && (await recoversTo(t, sellerSignature, seller, check));
}

export const verifyMutualSettlement = (domain: HoldbackDomain, m: MutualSettlement, buyer: Address, seller: Address, check?: SignerCheck): Promise<boolean> =>
  verifyCoSigned(domain, m, buyer, seller, check);
