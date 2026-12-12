import { hkdfSync } from 'node:crypto';
import nacl from 'tweetnacl';
import { NO_SEALED_KEY, sealedKeyHash } from '../eip712.js';
import type { Address, Base64Url, CommitmentTerms, Delivery, Hex32, SealedKey } from '../types.js';
import { CONTENT_KEY_BYTES, ContentKey } from './content.js';
import { CryptoError } from './errors.js';
import { draw, systemRandom, type RandomSource } from './random.js';

export const ENVELOPE_SCHEME = 'x25519-xsalsa20poly1305' as const;
const KEY_BYTES = 32;
const NONCE_BYTES = 24;
const ENVELOPE_BYTES = KEY_BYTES + NONCE_BYTES + CONTENT_KEY_BYTES + 16;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

export interface EncryptionKeyPair {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

export interface WrapOptions {
  random?: RandomSource;
}

export interface Recipient {
  recipient: Address;
  publicKey: Uint8Array | Base64Url;
}

export type EncryptedKey = { recipient: Address } & SealedKey;

function decodeBase64Url(text: unknown): Uint8Array | undefined {
  if (typeof text !== 'string' || !BASE64URL.test(text) || text.length % 4 === 1) return undefined;
  const bytes = Buffer.from(text, 'base64url');
  return bytes.toString('base64url') === text ? new Uint8Array(bytes) : undefined;
}

const encodeBase64Url = (bytes: Uint8Array): Base64Url => Buffer.from(bytes).toString('base64url');

function canonicalPoint(key: Uint8Array): boolean {
  if (key.length !== KEY_BYTES || (key[KEY_BYTES - 1]! & 0x80) !== 0) return false;
  const nonReduced = key[KEY_BYTES - 1] === 0x7f && key.subarray(1, KEY_BYTES - 1).every((b) => b === 0xff) && key[0]! >= 0xed;
  return !nonReduced;
}

const allZero = (bytes: Uint8Array): boolean => bytes.every((b) => b === 0);

export function encryptionKeyPairFromSecretKey(secretKey: Uint8Array): EncryptionKeyPair {
  if (!(secretKey instanceof Uint8Array) || secretKey.length !== KEY_BYTES) throw new CryptoError('invalid_secret_key');
  return nacl.box.keyPair.fromSecretKey(Uint8Array.from(secretKey));
}

export function generateEncryptionKeyPair(random: RandomSource = systemRandom): EncryptionKeyPair {
  return encryptionKeyPairFromSecretKey(draw(random, KEY_BYTES));
}

export const encodePublicKey = (publicKey: Uint8Array): Base64Url => {
  if (!canonicalPoint(publicKey)) throw new CryptoError('invalid_public_key');
  return encodeBase64Url(publicKey);
};

export function decodePublicKey(publicKey: Uint8Array | Base64Url): Uint8Array {
  const bytes = typeof publicKey === 'string' ? decodeBase64Url(publicKey) : publicKey instanceof Uint8Array ? Uint8Array.from(publicKey) : undefined;
  if (!bytes || !canonicalPoint(bytes)) throw new CryptoError('invalid_public_key');
  return bytes;
}

export function wrapKey(key: ContentKey, recipientPublicKey: Uint8Array | Base64Url, options: WrapOptions = {}): SealedKey {
  if (!(key instanceof ContentKey)) throw new CryptoError('invalid_key');
  const publicKey = decodePublicKey(recipientPublicKey);
  const random = options.random ?? systemRandom;
  const ephemeral = nacl.box.keyPair.fromSecretKey(draw(random, KEY_BYTES));
  const shared = nacl.box.before(publicKey, ephemeral.secretKey);
  if (allZero(nacl.scalarMult(ephemeral.secretKey, publicKey))) throw new CryptoError('invalid_public_key');
  const nonce = draw(random, NONCE_BYTES);
  const box = nacl.box.after(key.exportBytes(), nonce, shared);
  const envelope = new Uint8Array(ENVELOPE_BYTES);
  envelope.set(ephemeral.publicKey, 0);
  envelope.set(nonce, KEY_BYTES);
  envelope.set(box, KEY_BYTES + NONCE_BYTES);
  return { scheme: ENVELOPE_SCHEME, ciphertext: encodeBase64Url(envelope) };
}

export interface BuyerOfDeal {
  id: Hex32;
  buyer: Address;
  buyerEncryptionPublicKey: Uint8Array | Base64Url;
}

const DERIVED_SEAL = 'holdback/derived-seal/1';
const bytesOfHex = (text: string, length: number): Uint8Array => {
  if (!new RegExp(`^0x[0-9a-fA-F]{${length * 2}}$`).test(text)) throw new CryptoError('invalid_key');
  return Uint8Array.from(Buffer.from(text.slice(2), 'hex'));
};

export function sealForBuyer(key: ContentKey, deal: BuyerOfDeal): SealedKey {
  if (!(key instanceof ContentKey)) throw new CryptoError('invalid_key');
  const publicKey = decodePublicKey(deal.buyerEncryptionPublicKey);
  const info = Buffer.concat([Buffer.from(DERIVED_SEAL), Buffer.from([0]), bytesOfHex(deal.buyer, 20), publicKey]);
  const okm = new Uint8Array(hkdfSync('sha256', key.exportBytes(), bytesOfHex(deal.id, 32), info, KEY_BYTES + NONCE_BYTES));
  const parts = [okm.slice(0, KEY_BYTES), okm.slice(KEY_BYTES)];
  return wrapKey(key, publicKey, { random: () => parts.shift()! });
}

export function keysForDelivery(
  key: ContentKey,
  deal: BuyerOfDeal,
  adjudicators: readonly Recipient[],
  options: WrapOptions = {},
): Pick<Delivery, 'encryptedKeys' | 'buyerSealedKeyHash' | 'proofs'> {
  const sealed = sealForBuyer(key, deal);
  return {
    encryptedKeys: [...wrapKeyForRecipients(key, adjudicators, options), { recipient: deal.buyer, ...sealed }],
    buyerSealedKeyHash: sealedKeyHash(deal.buyer, sealed),
    proofs: [],
  };
}

export function buyerKeyProblem(key: ContentKey, deal: BuyerOfDeal & { settlement: Pick<CommitmentTerms['settlement'], 'release'> }, d: Pick<Delivery, 'encryptedKeys' | 'buyerSealedKeyHash'>): string | undefined {
  if (d.buyerSealedKeyHash === NO_SEALED_KEY) return deal.settlement.release === 'on_decision' ? undefined : 'the delivery commits no key for the buyer';
  const sealed = sealForBuyer(key, deal);
  if (sealedKeyHash(deal.buyer, sealed) !== d.buyerSealedKeyHash.toLowerCase()) return "the key the delivery commits to the buyer is not the work's content key sealed to the buyer";
  const listed = d.encryptedKeys.filter((k) => sameAddress(k.recipient, deal.buyer));
  if (listed.length > 1) return 'the delivery lists more than one key for the buyer';
  if (listed.some((k) => k.scheme !== sealed.scheme || k.ciphertext !== sealed.ciphertext)) return 'the key the delivery lists for the buyer is not the one it commits';
  return undefined;
}

export function isEnvelope(sealed: SealedKey): boolean {
  const envelope = sealed?.scheme === ENVELOPE_SCHEME ? decodeBase64Url(sealed.ciphertext) : undefined;
  if (envelope?.length !== ENVELOPE_BYTES) return false;
  const ephemeral = envelope.slice(0, KEY_BYTES);
  return canonicalPoint(ephemeral) && !allZero(nacl.scalarMult(new Uint8Array(KEY_BYTES).fill(1), ephemeral));
}

export function unwrapKey(sealed: SealedKey, recipientSecretKey: Uint8Array): ContentKey {
  if (sealed?.scheme !== ENVELOPE_SCHEME) throw new CryptoError('unsupported_scheme');
  if (!(recipientSecretKey instanceof Uint8Array) || recipientSecretKey.length !== KEY_BYTES) throw new CryptoError('invalid_secret_key');
  const envelope = decodeBase64Url(sealed.ciphertext);
  if (!envelope || envelope.length !== ENVELOPE_BYTES) throw new CryptoError('malformed_envelope');
  const ephemeralPublicKey = envelope.slice(0, KEY_BYTES);
  if (!canonicalPoint(ephemeralPublicKey)) throw new CryptoError('malformed_envelope');
  if (allZero(nacl.scalarMult(Uint8Array.from(recipientSecretKey), ephemeralPublicKey))) throw new CryptoError('malformed_envelope');
  const nonce = envelope.slice(KEY_BYTES, KEY_BYTES + NONCE_BYTES);
  const box = envelope.slice(KEY_BYTES + NONCE_BYTES);
  const opened = nacl.box.open(box, nonce, ephemeralPublicKey, Uint8Array.from(recipientSecretKey));
  if (!opened || opened.length !== CONTENT_KEY_BYTES) throw new CryptoError('unwrap_failed');
  return ContentKey.fromBytes(opened);
}

const sameAddress = (a: Address, b: Address): boolean => a.toLowerCase() === b.toLowerCase();

export function wrapKeyForRecipients(key: ContentKey, recipients: readonly Recipient[], options: WrapOptions = {}): EncryptedKey[] {
  recipients.forEach((r, i) => {
    if (recipients.findIndex((o) => sameAddress(o.recipient, r.recipient)) !== i) throw new CryptoError('duplicate_recipient');
  });
  return recipients.map((r) => ({ recipient: r.recipient, ...wrapKey(key, r.publicKey, options) }));
}

export function unwrapKeyFor(encryptedKeys: readonly EncryptedKey[], recipient: Address, recipientSecretKey: Uint8Array): ContentKey {
  const mine = encryptedKeys.filter((e) => sameAddress(e.recipient, recipient));
  if (mine.length === 0) throw new CryptoError('no_envelope_for_recipient');
  if (mine.length > 1) throw new CryptoError('duplicate_recipient');
  return unwrapKey(mine[0]!, recipientSecretKey);
}
