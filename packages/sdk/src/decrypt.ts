import type { Address, MimeType, Sha256 } from '@holdback/core';
import { open, unwrapKeyFor, type EncryptedKey } from '@holdback/core/crypto';
import { normalizeText, screen, UntrustedData, type ScreenResult } from '@holdback/judgment';

export interface DecryptInput {
  ciphertext: Uint8Array;
  plaintextSha256: Sha256;
  envelopes: readonly EncryptedKey[];
  recipient: Address;
  secretKey: Uint8Array;
  plaintextMime?: MimeType;
}

export interface Removed {
  tagChars: number;
  zeroWidth: number;
  nfkcChanged: number;
  nfkcLetters: number;
  explained: number;
}

export interface Decrypted<P> {
  plaintext: P;
  screen: ScreenResult;
  removed: Removed;
}

export function decryptDeliverable(input: DecryptInput, options?: { raw?: false }): Promise<Decrypted<string>>;
export function decryptDeliverable(input: DecryptInput, options: { raw: true }): Promise<Decrypted<Uint8Array>>;
export function decryptDeliverable(input: DecryptInput, options?: { raw?: boolean }): Promise<Decrypted<string | Uint8Array>>;
export async function decryptDeliverable(input: DecryptInput, options: { raw?: boolean } = {}): Promise<Decrypted<string | Uint8Array>> {
  const key = unwrapKeyFor(input.envelopes, input.recipient, input.secretKey);
  const raw = await open(input.ciphertext, key, input.plaintextSha256);
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(raw);
  const n = normalizeText(text);
  const removed: Removed = { tagChars: n.tagChars, zeroWidth: n.zeroWidth, nfkcChanged: n.nfkcChanged, nfkcLetters: n.nfkcLetters, explained: n.explained };
  const report = screen({
    data: UntrustedData.wrap(n.text),
    hiddenTagText: UntrustedData.wrap(n.hiddenTagText),
    removed,
    ...(input.plaintextMime ? { mime: input.plaintextMime } : {}),
  });
  return { plaintext: options.raw ? raw : n.text, screen: report, removed };
}
