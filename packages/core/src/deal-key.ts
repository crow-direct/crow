import nacl from 'tweetnacl';
import { bytesToHex, hexToBytes, type Hex } from 'viem';
import { decodePublicKey, encodePublicKey, encryptionKeyPairFromSecretKey, generateEncryptionKeyPair, sha256, type RandomSource } from './crypto/index.js';
import { signMessage, verifyMessage, type HoldbackDomain } from './eip712.js';
import { systemRandom } from './crypto/random.js';
import type { Address, DealKey, Hex32, Sha256, Timestamp } from './types.js';

export interface DealSecret {
  secretKey: Hex;
  publicKey: string;
}

export function makeDealSecret(random: RandomSource = systemRandom): DealSecret {
  const pair = generateEncryptionKeyPair(random);
  return { secretKey: bytesToHex(pair.secretKey), publicKey: encodePublicKey(pair.publicKey) };
}

export function dealSecretBytes(s: DealSecret): Uint8Array {
  const bytes = hexToBytes(s.secretKey);
  if (bytes.length !== 32 || encodePublicKey(encryptionKeyPairFromSecretKey(bytes).publicKey) !== s.publicKey) throw new Error('deal secret does not match its public key');
  return bytes;
}

export async function signDealKey(signingKey: Hex, domain: HoldbackDomain, o: { commitmentId: Hex32; adjudicator: Address; encryptionPublicKey: string; issuedAt: Timestamp }): Promise<DealKey> {
  const unsigned: Omit<DealKey, 'signature'> = { type: 'DealKey', commitmentId: o.commitmentId, adjudicator: o.adjudicator.toLowerCase() as Address, encryptionPublicKey: o.encryptionPublicKey, issuedAt: o.issuedAt };
  return { ...unsigned, signature: await signMessage(signingKey, domain, unsigned) };
}

const lowOrder = (key: Uint8Array): boolean => nacl.scalarMult(nacl.box.keyPair().secretKey, key).every((b) => b === 0);

export async function verifyDealKey(domain: HoldbackDomain, k: unknown, expected: { commitmentId: Hex32; adjudicator: Address }): Promise<boolean> {
  if (k === null || typeof k !== 'object') return false;
  const d = k as Partial<DealKey>;
  if (d.type !== 'DealKey' || typeof d.commitmentId !== 'string' || typeof d.adjudicator !== 'string' || typeof d.encryptionPublicKey !== 'string' || typeof d.issuedAt !== 'string' || typeof d.signature !== 'string') return false;
  if (d.commitmentId.toLowerCase() !== expected.commitmentId.toLowerCase() || d.adjudicator.toLowerCase() !== expected.adjudicator.toLowerCase()) return false;
  try {
    if (lowOrder(decodePublicKey(d.encryptionPublicKey))) return false;
    return await verifyMessage(domain, d as DealKey, expected.adjudicator);
  } catch {
    return false;
  }
}

export const dealKeyDigest = (publicKey: string): Sha256 => sha256(new TextEncoder().encode(publicKey));
