import { MAX_CIPHERTEXT_BYTES } from '../crypto/content.js';
import type { Sha256 } from '../types.js';

export { MAX_CIPHERTEXT_BYTES };

export interface CiphertextStore {
  put(bytes: Uint8Array): Promise<Sha256>;
  get(id: Sha256): Promise<Uint8Array>;
}

export interface StoreOptions {
  maxBytes?: number;
}

export type StoreErrorCode = 'invalid_id' | 'not_found' | 'hash_mismatch' | 'not_a_file' | 'empty' | 'too_large' | 'invalid_option' | 'io_error';

const MESSAGES: Record<StoreErrorCode, string> = {
  invalid_id: 'object id must be sha256: followed by 64 lowercase hex digits',
  not_found: 'no object with this id',
  hash_mismatch: 'stored bytes do not match their id',
  not_a_file: 'stored object is not a regular file',
  empty: 'refusing to store zero bytes',
  too_large: 'object exceeds the store size limit',
  invalid_option: 'maxBytes must be a positive safe integer no larger than the delivery schema maximum',
  io_error: 'the store could not complete a filesystem operation',
};

export class StoreError extends Error {
  override readonly name = 'StoreError';
  readonly code: StoreErrorCode;

  constructor(code: StoreErrorCode) {
    super(MESSAGES[code]);
    this.code = code;
  }
}

const ID = /^sha256:([0-9a-f]{64})$/;

export function idHex(id: unknown): string {
  const match = typeof id === 'string' ? ID.exec(id) : null;
  if (!match) throw new StoreError('invalid_id');
  return match[1]!;
}

export function resolveMaxBytes(options: StoreOptions): number {
  const maxBytes = options.maxBytes ?? MAX_CIPHERTEXT_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_CIPHERTEXT_BYTES) throw new StoreError('invalid_option');
  return maxBytes;
}

export function checkPut(bytes: Uint8Array, maxBytes: number): void {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) throw new StoreError('empty');
  if (bytes.length > maxBytes) throw new StoreError('too_large');
}
