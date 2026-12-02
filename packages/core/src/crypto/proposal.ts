import { webcrypto } from 'node:crypto';
import type { SealedProposal } from '../types.js';
import { seal } from './content.js';
import { unwrapKey, wrapKey } from './envelope.js';
import { CryptoError } from './errors.js';
import type { RandomSource } from './random.js';

const IV_BYTES = 12;
const TAG_BYTES = 16;

/** ADR-0057: a proposal for a request's `sealed`: AES-256-GCM under a fresh key, the key sealed to the seller's card key. */
export async function sealProposal(plaintext: Uint8Array, sellerPublicKey: Uint8Array | string, options: { random?: RandomSource } = {}): Promise<SealedProposal> {
  const s = await seal(plaintext, options.random ? { random: options.random } : {});
  const envelope = wrapKey(s.key, sellerPublicKey, options.random ? { random: options.random } : {});
  return { ciphertext: Buffer.from(s.ciphertext).toString('base64url'), envelope: { scheme: 'x25519-xsalsa20poly1305', ciphertext: envelope.ciphertext } };
}

/** Opens a request's `sealed` with the seller's secret key. AES-GCM's tag proves the bytes; no plaintext hash travels with them. */
export async function openProposal(sealed: SealedProposal, sellerSecretKey: Uint8Array): Promise<Uint8Array> {
  const key = unwrapKey(sealed.envelope, sellerSecretKey);
  const bytes = Buffer.from(sealed.ciphertext, 'base64url');
  if (bytes.length < IV_BYTES + TAG_BYTES) throw new CryptoError('malformed_ciphertext');
  const aes = await webcrypto.subtle.importKey('raw', key.exportBytes(), { name: 'AES-GCM' }, false, ['decrypt']);
  try {
    return new Uint8Array(await webcrypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, IV_BYTES), tagLength: TAG_BYTES * 8 }, aes, bytes.subarray(IV_BYTES)));
  } catch {
    throw new CryptoError('decrypt_failed');
  }
}
