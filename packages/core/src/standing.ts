import {
  compactSignatureToSignature,
  concat,
  decodeAbiParameters,
  domainSeparator,
  encodeAbiParameters,
  fromHex,
  getAddress,
  hashStruct,
  hashTypedData,
  keccak256,
  parseCompactSignature,
  recoverAddress,
  serializeSignature,
  stringToBytes,
  toHex,
  type Hex,
  type TypedData,
} from 'viem';
import { NO_SEALED_KEY, bodyHashes, commitmentId, eip712Types, messageDigest, termsDigest, typedDataOf, typedTermsOf, type HoldbackDomain } from './eip712.js';
import { recoversFrom } from './signer.js';
import { toTimestamp } from './timing.js';
import type { UnsignedMessage } from './eip712.js';
import type { Address, CommitmentTerms, Delivery, EncryptedKey, Hex32, Timestamp } from './types.js';

export const STANDING_SELLER_DOMAIN = { name: 'HoldbackStandingSeller', version: '1' } as const;

export const TAKE = 1;
export const STANDING_DELIVERY = 2;

export interface TimingOffsets {
  offerExpiresAt: number;
  fundBy: number;
  deliverBy: number;
  judgeBy: number;
  fallbackBy: number;
  appealWindowSec: number;
  appealDecideSec: number;
  rejectGraceSec: number;
  maxSubmissions: 1;
  disputeBy?: number;
  disputeJudgeSec?: number;
  disputeFallbackSec?: number;
}

export interface TakeFill {
  buyer: Address;
  buyerPaymentAddress: Address;
  buyerEncryptionPublicKey: string;
  nonceSeed: Hex32;
  createdAt: Timestamp;
}

export type TemplateTerms = Omit<CommitmentTerms, 'seller' | 'buyer' | 'buyerPaymentAddress' | 'buyerEncryptionPublicKey' | 'nonce' | 'createdAt' | 'disclosure' | 'timing' | 'settlement'> & { timing: TimingOffsets };

export type StandingDeliveryBody = Pick<Delivery, 'ciphertext' | 'plaintextSha256' | 'plaintextMime' | 'encryptedKeys' | 'submittedAt'>;

export interface StandingOffer {
  rules: Address;
  expiresAt: Timestamp;
  offerId: string;
  terms: TemplateTerms;
  delivery?: StandingDeliveryBody;
}

type Encoded = Record<string, unknown>;
const str = (s: string): Hex32 => keccak256(stringToBytes(s));
const secs = (t: Timestamp): bigint => {
  const ms = Date.parse(t);
  if (!Number.isFinite(ms) || ms % 1000 !== 0) throw new RangeError(`${t} is not a whole second`);
  return BigInt(ms / 1000);
};
const settlementOf = (o: StandingOffer): CommitmentTerms['settlement'] => ({ mode: 'guaranteed_on_decision', token: o.terms.price.token, release: o.delivery ? 'on_decision' : 'on_decision_and_key' });
const after = (createdAt: Timestamp, offset: number): Timestamp => toTimestamp(Date.parse(createdAt) + offset * 1000);
const ZERO_ADDRESS: Address = '0x0000000000000000000000000000000000000000';
const ZERO32: Hex32 = '0x0000000000000000000000000000000000000000000000000000000000000000';
const EPOCH: Timestamp = '1970-01-01T00:00:00Z';

export const standingTypes = () => ({
  TokenAmount: eip712Types.TokenAmount,
  Adjudication: eip712Types.Adjudication,
  Remedy: eip712Types.Remedy,
  Ciphertext: eip712Types.Ciphertext,
  EncryptedKey: eip712Types.EncryptedKey,
  KeyUnlock: eip712Types.KeyUnlock,
  TimingOffsets: eip712Types.Timing,
  StandingDelivery: [
    { name: 'ciphertext', type: 'Ciphertext' },
    { name: 'plaintextSha256', type: 'string' },
    { name: 'plaintextMime', type: 'string' },
    { name: 'encryptedKeys', type: 'EncryptedKey[]' },
    { name: 'submittedAt', type: 'uint64' },
  ],
  StandingOffer: [
    { name: 'rules', type: 'address' },
    { name: 'expiresAt', type: 'uint64' },
    { name: 'offerId', type: 'string' },
    { name: 'schemaVersion', type: 'string' },
    { name: 'clubId', type: 'string' },
    { name: 'rulebookHash', type: 'bytes32' },
    { name: 'sellerPayoutAddress', type: 'address' },
    { name: 'deliverableHash', type: 'bytes32' },
    { name: 'acceptanceHash', type: 'bytes32' },
    { name: 'price', type: 'TokenAmount' },
    { name: 'adjudication', type: 'Adjudication' },
    { name: 'timing', type: 'TimingOffsets' },
    { name: 'remedy', type: 'Remedy' },
    { name: 'delivery', type: 'StandingDelivery[]' },
  ],
}) as const satisfies TypedData;

function atEpoch(o: StandingOffer): CommitmentTerms {
  const t = o.terms.timing;
  return {
    ...o.terms,
    settlement: settlementOf(o),
    seller: ZERO_ADDRESS,
    buyer: ZERO_ADDRESS,
    buyerPaymentAddress: ZERO_ADDRESS,
    buyerEncryptionPublicKey: '',
    nonce: ZERO32,
    createdAt: EPOCH,
    disclosure: { level: 'public' },
    timing: {
      offerExpiresAt: after(EPOCH, t.offerExpiresAt),
      fundBy: after(EPOCH, t.fundBy),
      deliverBy: after(EPOCH, t.deliverBy),
      judgeBy: after(EPOCH, t.judgeBy),
      fallbackBy: after(EPOCH, t.fallbackBy),
      appealWindowSec: t.appealWindowSec,
      appealDecideSec: t.appealDecideSec,
      rejectGraceSec: t.rejectGraceSec,
      maxSubmissions: t.maxSubmissions,
      ...(t.disputeBy ? { disputeBy: after(EPOCH, t.disputeBy) } : {}),
      ...(t.disputeJudgeSec !== undefined ? { disputeJudgeSec: t.disputeJudgeSec } : {}),
      ...(t.disputeFallbackSec !== undefined ? { disputeFallbackSec: t.disputeFallbackSec } : {}),
    },
  } as CommitmentTerms;
}

function typedDelivery(d: StandingDeliveryBody): Encoded {
  const m = typedDataOf({ ...d, type: 'Delivery', commitmentId: ZERO32, attempt: 1, buyerSealedKeyHash: NO_SEALED_KEY, proofs: [] } as UnsignedMessage).message;
  return { ciphertext: m['ciphertext'], plaintextSha256: m['plaintextSha256'], plaintextMime: m['plaintextMime'], encryptedKeys: m['encryptedKeys'], submittedAt: m['submittedAt'] };
}

export function standingOfferMessage(o: StandingOffer): Encoded {
  const typed = typedTermsOf(atEpoch(o));
  return {
    rules: o.rules,
    expiresAt: secs(o.expiresAt),
    offerId: o.offerId,
    schemaVersion: typed['schemaVersion'],
    clubId: typed['clubId'],
    rulebookHash: typed['rulebookHash'],
    sellerPayoutAddress: typed['sellerPayoutAddress'],
    deliverableHash: typed['deliverableHash'],
    acceptanceHash: typed['acceptanceHash'],
    price: typed['price'],
    adjudication: typed['adjudication'],
    timing: typed['timing'],
    remedy: typed['remedy'],
    delivery: o.delivery ? [typedDelivery(o.delivery)] : [],
  };
}

export const templateHash = (o: StandingOffer): Hex32 => hashStruct({ primaryType: 'StandingOffer', types: standingTypes(), data: standingOfferMessage(o) } as Parameters<typeof hashStruct>[0]);

export const templateDigest = (o: StandingOffer, sellerContract: Address, chainId: number): Hex32 =>
  hashTypedData({ domain: { ...STANDING_SELLER_DOMAIN, chainId, verifyingContract: sellerContract }, types: standingTypes(), primaryType: 'StandingOffer', message: standingOfferMessage(o) } as Parameters<typeof hashTypedData>[0]);

export const takeNonce = (th: Hex32, seed: Hex32): Hex32 => keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }], [th, seed]));

export function templateFrom(t: CommitmentTerms, o: { rules: Address; expiresAt: Timestamp; offerId: string; delivery?: StandingDeliveryBody }): StandingOffer {
  const at = Date.parse(t.createdAt);
  const off = (ts: Timestamp): number => {
    const s = (Date.parse(ts) - at) / 1000;
    if (!Number.isInteger(s) || s < 0) throw new RangeError(`a template counts its dates in whole seconds after createdAt; ${ts} is ${s} s after ${t.createdAt}`);
    return s;
  };
  const timing = t.timing;
  return {
    rules: o.rules,
    expiresAt: o.expiresAt,
    offerId: o.offerId,
    terms: {
      schemaVersion: t.schemaVersion,
      clubId: t.clubId,
      rulebookHash: t.rulebookHash,
      sellerPayoutAddress: t.sellerPayoutAddress,
      deliverable: t.deliverable,
      acceptance: t.acceptance,
      price: t.price,
      adjudication: t.adjudication,
      remedy: t.remedy,
      timing: {
        offerExpiresAt: off(timing.offerExpiresAt),
        fundBy: off(timing.fundBy),
        deliverBy: off(timing.deliverBy),
        judgeBy: off(timing.judgeBy),
        fallbackBy: off(timing.fallbackBy),
        appealWindowSec: timing.appealWindowSec,
        appealDecideSec: timing.appealDecideSec,
        rejectGraceSec: timing.rejectGraceSec,
        maxSubmissions: timing.maxSubmissions,
        ...(timing.disputeBy ? { disputeBy: off(timing.disputeBy) } : {}),
        ...(timing.disputeJudgeSec !== undefined ? { disputeJudgeSec: timing.disputeJudgeSec } : {}),
        ...(timing.disputeFallbackSec !== undefined ? { disputeFallbackSec: timing.disputeFallbackSec } : {}),
      },
    },
    ...(o.delivery ? { delivery: o.delivery } : {}),
  };
}

export function takeTerms(o: StandingOffer, fill: TakeFill, sellerContract: Address): CommitmentTerms {
  const t = o.terms.timing;
  const at = fill.createdAt;
  return {
    ...o.terms,
    settlement: settlementOf(o),
    seller: sellerContract,
    buyer: fill.buyer,
    buyerPaymentAddress: fill.buyerPaymentAddress,
    buyerEncryptionPublicKey: fill.buyerEncryptionPublicKey,
    disclosure: { level: 'public' },
    nonce: takeNonce(templateHash(o), fill.nonceSeed),
    createdAt: at,
    timing: {
      offerExpiresAt: after(at, t.offerExpiresAt),
      fundBy: after(at, t.fundBy),
      deliverBy: after(at, t.deliverBy),
      judgeBy: after(at, t.judgeBy),
      fallbackBy: after(at, t.fallbackBy),
      appealWindowSec: t.appealWindowSec,
      appealDecideSec: t.appealDecideSec,
      rejectGraceSec: t.rejectGraceSec,
      maxSubmissions: t.maxSubmissions,
      ...(t.disputeBy ? { disputeBy: after(at, t.disputeBy) } : {}),
      ...(t.disputeJudgeSec !== undefined ? { disputeJudgeSec: t.disputeJudgeSec } : {}),
      ...(t.disputeFallbackSec !== undefined ? { disputeFallbackSec: t.disputeFallbackSec } : {}),
    },
  } as CommitmentTerms;
}

export function standingDeliveryFor(o: StandingOffer, id: Hex32): Omit<Delivery, 'signature'> | null {
  return o.delivery ? { commitmentId: id, attempt: 1, ...o.delivery, buyerSealedKeyHash: NO_SEALED_KEY, proofs: [] } : null;
}

export const STANDING_OFFER_ABI = {
  type: 'tuple',
  components: [
    { name: 'rules', type: 'address' },
    { name: 'expiresAt', type: 'uint64' },
    { name: 'offerIdHash', type: 'bytes32' },
    { name: 'schemaVersionHash', type: 'bytes32' },
    { name: 'clubIdHash', type: 'bytes32' },
    { name: 'rulebookHash', type: 'bytes32' },
    { name: 'sellerPayoutAddress', type: 'address' },
    { name: 'deliverableHash', type: 'bytes32' },
    { name: 'acceptanceHash', type: 'bytes32' },
    { name: 'token', type: 'address' },
    { name: 'price', type: 'uint256' },
    { name: 'adjudicator', type: 'address' },
    { name: 'fallbackAdjudicator', type: 'address' },
    { name: 'appealAdjudicator', type: 'address' },
    { name: 'policyIdHash', type: 'bytes32' },
    { name: 'fee', type: 'uint256' },
    { name: 'registryHash', type: 'bytes32' },
    { name: 'policyHash', type: 'bytes32' },
    {
      name: 'timing',
      type: 'tuple',
      components: [
        { name: 'offerExpiresAt', type: 'uint64' },
        { name: 'fundBy', type: 'uint64' },
        { name: 'deliverBy', type: 'uint64' },
        { name: 'judgeBy', type: 'uint64' },
        { name: 'fallbackBy', type: 'uint64' },
        { name: 'appealWindowSec', type: 'uint64' },
        { name: 'appealDecideSec', type: 'uint64' },
        { name: 'rejectGraceSec', type: 'uint64' },
        { name: 'maxSubmissions', type: 'uint8' },
        { name: 'disputeBy', type: 'uint64' },
        { name: 'disputeJudgeSec', type: 'uint64' },
        { name: 'disputeFallbackSec', type: 'uint64' },
      ],
    },
    { name: 'remedyHash', type: 'bytes32' },
    {
      name: 'delivery',
      type: 'tuple[]',
      components: [
        { name: 'ciphertextHash', type: 'bytes32' },
        { name: 'plaintextSha256Hash', type: 'bytes32' },
        { name: 'plaintextMimeHash', type: 'bytes32' },
        { name: 'encryptedKeysHash', type: 'bytes32' },
        { name: 'submittedAt', type: 'uint64' },
      ],
    },
  ],
} as const;
export const FILL_ABI = {
  type: 'tuple',
  components: [
    { name: 'buyer', type: 'address' },
    { name: 'buyerPaymentAddress', type: 'address' },
    { name: 'buyerKeyHash', type: 'bytes32' },
    { name: 'nonceSeed', type: 'bytes32' },
    { name: 'createdAt', type: 'uint64' },
  ],
} as const;

const struct = (primaryType: string, data: Encoded): Hex32 => hashStruct({ primaryType, types: eip712Types, data } as Parameters<typeof hashStruct>[0]);
const keyHash = (k: EncryptedKey): Hex32 => struct('EncryptedKey', { recipient: k.recipient, scheme: k.scheme, ciphertext: k.ciphertext, unlock: { kind: k.unlock?.kind ?? '', round: BigInt(k.unlock?.round ?? 0) } });

export function standingOfferView(o: StandingOffer) {
  const typed = typedTermsOf(atEpoch(o)) as Encoded & { timing: Record<string, bigint | number> };
  const t = o.terms;
  if (!/^0x[0-9a-f]{40}$/.test(t.price.token)) throw new RangeError(`token ${t.price.token} is not a lowercase ERC-20 address (ADR-0025)`);
  const d = o.delivery ? (typedDelivery(o.delivery) as { ciphertext: Encoded; submittedAt: bigint }) : null;
  return {
    rules: getAddress(o.rules),
    expiresAt: secs(o.expiresAt),
    offerIdHash: str(o.offerId),
    schemaVersionHash: str(t.schemaVersion),
    clubIdHash: str(t.clubId),
    rulebookHash: t.rulebookHash,
    sellerPayoutAddress: getAddress(t.sellerPayoutAddress),
    ...bodyHashes(atEpoch(o)),
    token: getAddress(t.price.token),
    price: BigInt(t.price.amount),
    adjudicator: getAddress(t.adjudication.adjudicator),
    fallbackAdjudicator: getAddress(t.adjudication.fallbackAdjudicator),
    appealAdjudicator: getAddress(t.adjudication.appealAdjudicator),
    policyIdHash: str(t.adjudication.policyId),
    fee: BigInt(t.adjudication.fee.amount),
    registryHash: t.adjudication.registryHash,
    policyHash: t.adjudication.policyHash,
    timing: {
      offerExpiresAt: BigInt(typed.timing['offerExpiresAt']!),
      fundBy: BigInt(typed.timing['fundBy']!),
      deliverBy: BigInt(typed.timing['deliverBy']!),
      judgeBy: BigInt(typed.timing['judgeBy']!),
      fallbackBy: BigInt(typed.timing['fallbackBy']!),
      appealWindowSec: BigInt(typed.timing['appealWindowSec']!),
      appealDecideSec: BigInt(typed.timing['appealDecideSec']!),
      rejectGraceSec: BigInt(typed.timing['rejectGraceSec']!),
      maxSubmissions: Number(typed.timing['maxSubmissions']),
      disputeBy: BigInt(typed.timing['disputeBy']!),
      disputeJudgeSec: BigInt(typed.timing['disputeJudgeSec']!),
      disputeFallbackSec: BigInt(typed.timing['disputeFallbackSec']!),
    },
    remedyHash: struct('Remedy', t.remedy as unknown as Encoded),
    delivery:
      o.delivery && d
        ? [
            {
              ciphertextHash: struct('Ciphertext', d.ciphertext),
              plaintextSha256Hash: str(o.delivery.plaintextSha256),
              plaintextMimeHash: str(o.delivery.plaintextMime),
              encryptedKeysHash: keccak256(o.delivery.encryptedKeys.length ? concat(o.delivery.encryptedKeys.map(keyHash)) : '0x'),
              submittedAt: d.submittedAt,
            },
          ]
        : [],
  };
}

export function fillView(f: TakeFill) {
  return { buyer: getAddress(f.buyer), buyerPaymentAddress: getAddress(f.buyerPaymentAddress), buyerKeyHash: str(f.buyerEncryptionPublicKey), nonceSeed: f.nonceSeed, createdAt: secs(f.createdAt) };
}

export function encodeStandingSignature(kind: typeof TAKE | typeof STANDING_DELIVERY, o: StandingOffer, keySignature: Hex, fill: TakeFill): Hex {
  return encodeAbiParameters([{ type: 'uint8' }, STANDING_OFFER_ABI, { type: 'bytes' }, FILL_ABI], [kind, standingOfferView(o), keySignature, fillView(fill)] as never);
}

function standingKind(signature: Hex): number | null {
  const sim = decodeSim(signature);
  if (sim) return sim.kind;
  try {
    const [kind] = decodeAbiParameters([{ type: 'uint8' }, STANDING_OFFER_ABI, { type: 'bytes' }, FILL_ABI], signature);
    return Number(kind);
  } catch {
    return null;
  }
}

export const isTakeSignature = (signature: Hex): boolean => standingKind(signature) === TAKE;
export const isStandingDeliverySignature = (signature: Hex): boolean => standingKind(signature) === STANDING_DELIVERY;

export interface StandingBlob {
  kind: number;
  offer: ReturnType<typeof standingOfferView>;
  keySignature: Hex;
  fill: ReturnType<typeof fillView>;
}

export function decodeStandingSignature(signature: Hex): StandingBlob | null {
  try {
    const [kind, offer, keySignature, fill] = decodeAbiParameters([{ type: 'uint8' }, STANDING_OFFER_ABI, { type: 'bytes' }, FILL_ABI], signature);
    if (kind !== TAKE && kind !== STANDING_DELIVERY) return null;
    return { kind, offer: offer as StandingBlob['offer'], keySignature, fill: fill as StandingBlob['fill'] };
  } catch {
    return null;
  }
}

const TYPE = {
  tokenAmount: 'TokenAmount(string token,uint256 amount)',
  keyUnlock: 'KeyUnlock(string kind,uint64 round)',
  encryptedKey: 'EncryptedKey(address recipient,string scheme,string ciphertext,KeyUnlock unlock)',
  adjudication: 'Adjudication(address adjudicator,address fallbackAdjudicator,address appealAdjudicator,string policyId,TokenAmount fee,bytes32 registryHash,bytes32 policyHash)',
  timingOffsets:
    'TimingOffsets(uint64 offerExpiresAt,uint64 fundBy,uint64 deliverBy,uint64 judgeBy,uint64 fallbackBy,uint64 appealWindowSec,uint64 appealDecideSec,uint64 rejectGraceSec,uint8 maxSubmissions,uint64 disputeBy,uint64 disputeJudgeSec,uint64 disputeFallbackSec)',
  ciphertext: 'Ciphertext(string uri,string sha256,uint64 bytes,string cipher)',
  standingDelivery: 'StandingDelivery(Ciphertext ciphertext,string plaintextSha256,string plaintextMime,EncryptedKey[] encryptedKeys,uint64 submittedAt)',
  standingOffer:
    'StandingOffer(address rules,uint64 expiresAt,string offerId,string schemaVersion,string clubId,bytes32 rulebookHash,address sellerPayoutAddress,bytes32 deliverableHash,bytes32 acceptanceHash,TokenAmount price,Adjudication adjudication,TimingOffsets timing,Remedy remedy,StandingDelivery[] delivery)',
} as const;
const typeHash = (...parts: string[]) => keccak256(stringToBytes(parts.join('')));
const enc = (types: string[], values: unknown[]) => encodeAbiParameters(types.map((type) => ({ type })), values as never);

export function templateHashOfView(o: StandingBlob['offer']): Hex32 {
  if (o.delivery.length > 1) throw new RangeError('a template carries at most one standing delivery');
  const tokenHash = keccak256(stringToBytes(o.token.toLowerCase()));
  const amount = (v: bigint) => keccak256(enc(['bytes32', 'bytes32', 'uint256'], [typeHash(TYPE.tokenAmount), tokenHash, v]));
  const adjudication = keccak256(
    enc(['bytes32', 'address', 'address', 'address', 'bytes32', 'bytes32', 'bytes32', 'bytes32'], [typeHash(TYPE.adjudication, TYPE.tokenAmount), o.adjudicator, o.fallbackAdjudicator, o.appealAdjudicator, o.policyIdHash, amount(o.fee), o.registryHash, o.policyHash]),
  );
  const t = o.timing;
  const timing = keccak256(
    enc(
      ['bytes32', 'uint64', 'uint64', 'uint64', 'uint64', 'uint64', 'uint64', 'uint64', 'uint64', 'uint8', 'uint64', 'uint64', 'uint64'],
      [typeHash(TYPE.timingOffsets), t.offerExpiresAt, t.fundBy, t.deliverBy, t.judgeBy, t.fallbackBy, t.appealWindowSec, t.appealDecideSec, t.rejectGraceSec, t.maxSubmissions, t.disputeBy, t.disputeJudgeSec, t.disputeFallbackSec],
    ),
  );
  const d = o.delivery[0];
  const deliveries = d
    ? keccak256(keccak256(enc(['bytes32', 'bytes32', 'bytes32', 'bytes32', 'bytes32', 'uint64'], [typeHash(TYPE.standingDelivery, TYPE.ciphertext, TYPE.encryptedKey, TYPE.keyUnlock), d.ciphertextHash, d.plaintextSha256Hash, d.plaintextMimeHash, d.encryptedKeysHash, d.submittedAt])))
    : keccak256('0x');
  const offerType = typeHash(TYPE.standingOffer, TYPE.adjudication, TYPE.ciphertext, TYPE.encryptedKey, TYPE.keyUnlock, 'Remedy(string onReject)', TYPE.standingDelivery, TYPE.timingOffsets, TYPE.tokenAmount);
  return keccak256(
    enc(
      ['bytes32', 'address', 'uint64', 'bytes32', 'bytes32', 'bytes32', 'bytes32', 'address', 'bytes32', 'bytes32', 'bytes32', 'bytes32', 'bytes32', 'bytes32', 'bytes32'],
      [offerType, o.rules, o.expiresAt, o.offerIdHash, o.schemaVersionHash, o.clubIdHash, o.rulebookHash, o.sellerPayoutAddress, o.deliverableHash, o.acceptanceHash, amount(o.price), adjudication, timing, o.remedyHash, deliveries],
    ),
  );
}

export async function standingKeyOf(signature: Hex, sellerContract: Address, chainId: number): Promise<Address | null> {
  const b = decodeStandingSignature(signature);
  if (!b) return null;
  try {
    const digest = keccak256(concat(['0x1901', domainSeparator({ domain: { ...STANDING_SELLER_DOMAIN, chainId, verifyingContract: getAddress(sellerContract) } }), templateHashOfView(b.offer)]));
    const n = (b.keySignature.length - 2) / 2;
    const v = n === 65 ? parseInt(b.keySignature.slice(130, 132), 16) : 27;
    if ((n !== 64 && n !== 65) || (v !== 27 && v !== 28)) return null;
    const full = n === 64 ? serializeSignature(compactSignatureToSignature(parseCompactSignature(b.keySignature))) : b.keySignature;
    return await recoverAddress({ hash: digest, signature: full });
  } catch {
    return null;
  }
}

const SIM_TAG = 'holdback-standing-sim-1';

export function encodeSimStandingSignature(kind: typeof TAKE | typeof STANDING_DELIVERY, o: StandingOffer, keySignature: Hex, fill: TakeFill): Hex {
  return toHex(stringToBytes(JSON.stringify({ sim: SIM_TAG, kind, offer: o, keySignature, fill })));
}

function decodeSim(blob: Hex): { kind: number; offer: StandingOffer; keySignature: Hex; fill: TakeFill } | null {
  try {
    const v = JSON.parse(fromHex(blob, 'string')) as { sim?: unknown; kind?: unknown; offer?: StandingOffer; keySignature?: Hex; fill?: TakeFill };
    if (v.sim !== SIM_TAG || (v.kind !== TAKE && v.kind !== STANDING_DELIVERY) || !v.offer || !v.keySignature || !v.fill) return null;
    return { kind: v.kind, offer: v.offer, keySignature: v.keySignature, fill: v.fill };
  } catch {
    return null;
  }
}

export interface StandingSellerState {
  address: Address;
  key: Address;
  revoked?: readonly Hex32[];
  retired?: boolean;
}

export async function standingApproval(seller: StandingSellerState, domain: HoldbackDomain, chainId: number, now: Timestamp, digest: Hex32, blob: Hex): Promise<boolean> {
  const b = decodeSim(blob);
  if (!b) return false;
  try {
    const { offer, fill } = b;
    if (offer.delivery === undefined && b.kind === STANDING_DELIVERY) return false;
    if (b.kind === TAKE) {
      const th = templateHash(offer);
      if (seller.retired || (seller.revoked ?? []).some((r) => r.toLowerCase() === th.toLowerCase())) return false;
      if (!(Date.parse(now) < Date.parse(offer.expiresAt)) || Date.parse(fill.createdAt) > Date.parse(now)) return false;
    }
    if (getAddress(offer.terms.sellerPayoutAddress) === getAddress(seller.address)) return false;
    if (getAddress(offer.rules) !== getAddress(domain.verifyingContract)) return false;
    if (!(await recoversFrom(templateDigest(offer, seller.address, chainId), b.keySignature, seller.key))) return false;
    const terms = takeTerms(offer, fill, seller.address);
    if (b.kind === TAKE) return digest.toLowerCase() === termsDigest(domain, terms).toLowerCase();
    const id = commitmentId(terms);
    const d = standingDeliveryFor(offer, id)!;
    return digest.toLowerCase() === messageDigest(domain, { ...d, type: 'Delivery' } as UnsignedMessage).toLowerCase();
  } catch {
    return false;
  }
}

