import type { Address, Delivery, Judgment, MimeType, Sha256 } from '@holdback/core';
import { err, ok, type Result } from '@holdback/core';
import { sha256 } from '@holdback/core/crypto';
import { decodeJsonEscapes } from './hidden.js';
import { normalizeText } from './normalize.js';
import { UntrustedData } from './untrusted.js';
import { applyView, ViewNotApplied, type JudgedView } from './view.js';

export const MAX_PLAINTEXT_BYTES = 10 * 1024 * 1024;
export const MAX_CIPHERTEXT_BYTES = MAX_PLAINTEXT_BYTES + 28;
export const JUDGED_MAX_PLAINTEXT_BYTES = 1024 * 1024;
export const ALLOWED_MIME: readonly MimeType[] = ['text/csv', 'application/json', 'text/plain', 'text/markdown'];

export type Envelope = Delivery['encryptedKeys'][number];
export type KeyUnwrapper = (envelope: Envelope) => Promise<Uint8Array>;
export type ContentOpener = (ciphertext: Uint8Array, key: Uint8Array) => Promise<Uint8Array>;

export type IntakeErrorCode =
  | 'mime_not_allowed'
  | 'mime_mismatch'
  | 'payload_too_large'
  | 'ciphertext_hash_mismatch'
  | 'no_key_for_recipient'
  | 'key_unwrap_failed'
  | 'decrypt_failed'
  | 'plaintext_hash_mismatch'
  | 'not_utf8'
  | 'view_not_applied';

export interface IntakeError {
  code: IntakeErrorCode;
  detail: string;
}

export interface IntakeInput {
  delivery: Delivery;
  ciphertext: Uint8Array;
  recipient: Address;
  unwrapKey: KeyUnwrapper;
  open?: ContentOpener;
  format?: MimeType;
  view?: JudgedView;
}

export interface Intaken {
  raw: UntrustedData;
  data: UntrustedData;
  hiddenTagText: UntrustedData;
  removed: { tagChars: number; zeroWidth: number; nfkcChanged: number; nfkcLetters: number };
  mime: MimeType;
  record: Judgment['intake'];
}

const fail = (code: IntakeErrorCode, detail: string) => err<IntakeError>({ code, detail });

export const openAes256Gcm: ContentOpener = async (ciphertext, key) => {
  if (key.length !== 32) throw new Error('content key must be 32 bytes');
  if (ciphertext.length < 28) throw new Error('ciphertext too short');
  const k = await globalThis.crypto.subtle.importKey('raw', new Uint8Array(key), 'AES-GCM', false, ['decrypt']);
  const pt = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(ciphertext.subarray(0, 12)) }, k, new Uint8Array(ciphertext.subarray(12)));
  return new Uint8Array(pt);
};

export function refuseMime(mime: MimeType, format?: MimeType): IntakeError | undefined {
  if (!ALLOWED_MIME.includes(mime)) return { code: 'mime_not_allowed', detail: `${String(mime).slice(0, 80)} is not in the allowlist` };
  if (format !== undefined && mime !== format) return { code: 'mime_mismatch', detail: `delivered ${mime}; the commitment agreed ${format}` };
  return undefined;
}

export function refuseSize(plaintext: Uint8Array, view?: JudgedView): IntakeError | undefined {
  if (view !== undefined) {
    return plaintext.length > MAX_PLAINTEXT_BYTES ? { code: 'payload_too_large', detail: `plaintext is ${plaintext.length} bytes; a delivery holds at most ${MAX_PLAINTEXT_BYTES}` } : undefined;
  }
  return plaintext.length > JUDGED_MAX_PLAINTEXT_BYTES
    ? { code: 'payload_too_large', detail: `plaintext is ${plaintext.length} bytes; judgment reads at most ${JUDGED_MAX_PLAINTEXT_BYTES} (the judged-intake limit)` }
    : undefined;
}

export interface JudgedBytes {
  bytes: Uint8Array;
  view?: { sha256: Sha256; bytes: number };
}

export function judgedBytes(plaintext: Uint8Array, mime: MimeType, view?: JudgedView): Result<JudgedBytes, IntakeError> {
  if (view === undefined) return ok({ bytes: plaintext });
  if (mime !== 'application/json') return fail('view_not_applied', `the judged view selects from JSON; the delivery is ${mime}`);
  let bytes: Uint8Array;
  try {
    bytes = applyView(view, plaintext);
  } catch (e) {
    if (e instanceof ViewNotApplied) return fail('view_not_applied', e.message);
    throw e;
  }
  if (bytes.length > JUDGED_MAX_PLAINTEXT_BYTES) return fail('payload_too_large', `the judged view is ${bytes.length} bytes; judgment reads at most ${JUDGED_MAX_PLAINTEXT_BYTES} (the judged-intake limit)`);
  return ok({ bytes, view: { sha256: sha256(bytes), bytes: bytes.length } });
}

export type Decoded = Omit<Intaken, 'record'>;

export function decodePlaintext(plaintext: Uint8Array, mime: MimeType): Result<Decoded, IntakeError> {
  let raw: string;
  try {
    raw = new TextDecoder('utf-8', { fatal: true }).decode(plaintext);
  } catch {
    return fail('not_utf8', 'plaintext is not valid UTF-8');
  }
  const n = normalizeText(raw);
  const units = Math.max(n.text.length, raw.includes('\\u') ? decodeJsonEscapes(raw).normalize('NFKC').length : 0);
  if (units > JUDGED_MAX_PLAINTEXT_BYTES) return fail('payload_too_large', `the text is ${units} UTF-16 units once normalized; judgment reads at most ${JUDGED_MAX_PLAINTEXT_BYTES} (the judged-intake limit)`);
  return ok({
    raw: UntrustedData.wrap(raw),
    data: UntrustedData.wrap(n.text),
    hiddenTagText: UntrustedData.wrap(n.hiddenTagText),
    removed: { tagChars: n.tagChars, zeroWidth: n.zeroWidth, nfkcChanged: n.nfkcChanged, nfkcLetters: n.nfkcLetters },
    mime,
  });
}

export async function intake(input: IntakeInput): Promise<Result<Intaken, IntakeError>> {
  const { delivery, ciphertext, recipient } = input;
  const mime = delivery.plaintextMime;
  const mimeRefused = refuseMime(mime, input.format);
  if (mimeRefused) return err(mimeRefused);
  if (ciphertext.length > MAX_CIPHERTEXT_BYTES) return fail('payload_too_large', `ciphertext is ${ciphertext.length} bytes`);
  if (sha256(ciphertext) !== delivery.ciphertext.sha256) return fail('ciphertext_hash_mismatch', 'ciphertext does not match delivery.ciphertext.sha256');

  const envelope = delivery.encryptedKeys.find((e) => e.recipient.toLowerCase() === recipient.toLowerCase());
  if (!envelope) return fail('no_key_for_recipient', `no content key escrowed to ${recipient}`);
  let key: Uint8Array;
  try {
    key = await input.unwrapKey(envelope);
  } catch {
    return fail('key_unwrap_failed', 'the escrowed key could not be unwrapped');
  }

  let plaintext: Uint8Array;
  try {
    plaintext = await (input.open ?? openAes256Gcm)(ciphertext, key);
  } catch {
    return fail('decrypt_failed', 'the escrowed key does not decrypt the ciphertext');
  }
  const sizeRefused = refuseSize(plaintext, input.view);
  if (sizeRefused) return err(sizeRefused);
  if (sha256(plaintext) !== delivery.plaintextSha256) return fail('plaintext_hash_mismatch', 'plaintext does not match delivery.plaintextSha256');

  const judged = judgedBytes(plaintext, mime, input.view);
  if (!judged.ok) return judged;
  const decoded = decodePlaintext(judged.value.bytes, mime);
  if (!decoded.ok) return decoded;
  return ok({ ...decoded.value, record: { plaintextHashVerified: true, mime, bytes: plaintext.length, normalized: true, ...(judged.value.view ? { view: judged.value.view } : {}) } });
}
