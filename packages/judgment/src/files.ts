import type { Sha256 } from '@holdback/core';
import { openPackedFiles, parsePackedList, sha256, type PackedLimits } from '@holdback/core/crypto';
import { hasShape, isPointer, resolve } from './checks/signature-valid.js';
import { hasRepeatedKey } from './json-keys.js';
import type { JudgmentCheck } from './terms.js';

export type FilesCheck = Extract<JudgmentCheck, { type: 'files_present' }>;

export const FILES_LIMITS = { maxBytes: 268_435_456, maxFiles: 1000, maxPieceBytes: 8_388_608, maxPieces: 1000, maxStores: 4 } as const;

export type FilesResult = { ok: true; files: number; bytes: number } | { ok: false; detail: string; missing?: true };
export type LoadedFiles = { results: Map<string, FilesResult> } | { unavailable: string; slow?: true };

export type StoreRead = (url: string, options: { maxBytes: number; signal: AbortSignal }) => Promise<Uint8Array | null>;

export function storeFault(store: unknown): string | undefined {
  const says = 'each store is an https address of a named host that ends in "/", with no port, login, query or fragment';
  if (typeof store !== 'string' || store.length > 1024 || !/^https:\/\/[a-z0-9.-]+\/([A-Za-z0-9._~-]+\/)*$/.test(store)) return says;
  const host = store.slice(8, store.indexOf('/', 8));
  const labels = host.split('.');
  if (labels.length < 2 || labels.some((l) => !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(l)) || !/^[a-z]([a-z0-9-]*[a-z0-9])?$/.test(labels.at(-1)!)) return says;
  if (/(^|\.)(localhost|local|internal|localdomain|home\.arpa)$/.test(host)) return 'a store is on the public internet';
  if (store.split('/').some((part) => part === '.' || part === '..')) return says;
  return undefined;
}

const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 1;

export function validateFilesPresent(check: unknown): string | undefined {
  if (!hasShape(check, ['id', 'type', 'required', 'list', 'stores', 'maxBytes', 'maxFiles'])) return 'files_present needs exactly id, type, required, list, stores, maxBytes and maxFiles';
  if (check['required'] !== true) return 'files_present is always required';
  if (!isPointer(check['list'])) return 'list must be an RFC 6901 JSON pointer';
  const stores = check['stores'];
  if (!Array.isArray(stores) || stores.length === 0 || stores.length > FILES_LIMITS.maxStores || new Set(stores).size !== stores.length) return `stores is a list of 1 to ${FILES_LIMITS.maxStores} different addresses`;
  for (const store of stores as unknown[]) {
    const fault = storeFault(store);
    if (fault) return fault;
  }
  if (!isCount(check['maxBytes']) || !isCount(check['maxFiles'])) return 'maxBytes and maxFiles are whole numbers, 1 or more';
  return undefined;
}

export function filesChecks(checks: readonly JudgmentCheck[]): FilesCheck[] {
  return checks.filter((c): c is FilesCheck => c.type === 'files_present');
}

export function filesProblem(acceptance: { deterministicChecks: readonly JudgmentCheck[]; rubric?: { criteria?: readonly unknown[] } }): string | undefined {
  const checks = filesChecks(acceptance.deterministicChecks);
  if (checks.length === 0) return undefined;
  if (checks.length > 1) return 'terms take one files_present check';
  if (acceptance.deterministicChecks.some((c) => c.required !== true)) return 'files_present needs every check in the terms to be required: a failed optional check would send the delivery, and the key to the files in it, to the judges';
  if ((acceptance.rubric?.criteria?.length ?? 0) > 0) return 'files_present needs terms with no rubric: the delivery holds the key to the files, and a rubric would send it to the judges';
  const check = checks[0]!;
  const invalid = validateFilesPresent(check);
  if (invalid) return invalid;
  if (check.maxBytes > FILES_LIMITS.maxBytes || check.maxFiles > FILES_LIMITS.maxFiles) return `files_present reads at most ${FILES_LIMITS.maxBytes} bytes in ${FILES_LIMITS.maxFiles} files here`;
  return undefined;
}

class StoreSilent extends Error {}

async function within(read: StoreRead, url: string, maxBytes: number, total: AbortSignal, readTimeoutMs: number): Promise<Uint8Array | null> {
  const signal = AbortSignal.any([total, AbortSignal.timeout(readTimeoutMs)]);
  signal.throwIfAborted();
  let stop: () => void = () => {};
  const late = new Promise<never>((_, reject) => {
    stop = () => reject(new Error('the store did not answer in time'));
    signal.addEventListener('abort', stop, { once: true });
  });
  try {
    return await Promise.race([read(url, { maxBytes, signal }), late]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

async function checkFiles(check: FilesCheck, document: unknown, read: StoreRead, signal: AbortSignal, readTimeoutMs: number): Promise<FilesResult> {
  const named = resolve(document, check.list);
  if (!named) return { ok: false, detail: 'no file list at the pointer' };
  const limits: PackedLimits = {
    maxBytes: Math.min(check.maxBytes, FILES_LIMITS.maxBytes),
    maxFiles: Math.min(check.maxFiles, FILES_LIMITS.maxFiles),
    maxPieceBytes: FILES_LIMITS.maxPieceBytes,
    maxPieces: FILES_LIMITS.maxPieces,
  };
  const list = parsePackedList(named.value, limits);
  if (!list.ok) return { ok: false, detail: `file list: ${list.error}` };
  const order = [...check.stores];
  const fetchPiece = async (id: Sha256, maxBytes: number): Promise<Uint8Array | null> => {
    let silent = false;
    for (const store of [...order]) {
      let bytes: Uint8Array | null;
      try {
        bytes = await within(read, `${store}${id.slice('sha256:'.length)}`, maxBytes, signal, readTimeoutMs);
      } catch {
        silent = true;
        order.push(...order.splice(order.indexOf(store), 1));
        continue;
      }
      if (bytes && sha256(bytes) === id) return bytes;
    }
    if (silent) throw new StoreSilent();
    return null;
  };
  const opened = await openPackedFiles(list.value, fetchPiece);
  if (opened.ok) return { ok: true, files: list.value.files.length, bytes: opened.value.bytes };
  const { error } = opened;
  switch (error.code) {
    case 'piece_missing':
      return { ok: false, missing: true, detail: `no store the terms name holds piece ${error.piece + 1} of ${list.value.pieces.length}` };
    case 'file_hash_mismatch':
      return { ok: false, detail: `file ${error.file + 1} does not match its SHA-256` };
    case 'padding_not_zero':
      return { ok: false, detail: 'the pieces hold bytes that no listed file covers' };
    default:
      return { ok: false, detail: `the key in the list does not open piece ${error.piece + 1}` };
  }
}

export async function loadFiles(checks: readonly JudgmentCheck[], text: string, read: StoreRead, { timeoutMs, readTimeoutMs }: { timeoutMs: number; readTimeoutMs: number }): Promise<LoadedFiles> {
  const results = new Map<string, FilesResult>();
  const named = filesChecks(checks);
  if (named.length === 0) return { results };
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    for (const c of named) results.set(c.id, { ok: false, detail: 'not a JSON document' });
    return { results };
  }
  if (hasRepeatedKey(text)) {
    for (const c of named) results.set(c.id, { ok: false, detail: 'the delivery repeats a key, so it has more than one reading' });
    return { results };
  }
  const signal = AbortSignal.timeout(timeoutMs);
  for (const check of named) {
    const invalid = validateFilesPresent(check);
    if (invalid) {
      results.set(check.id, { ok: false, detail: `check invalid: ${invalid}` });
      continue;
    }
    try {
      results.set(check.id, await checkFiles(check, document, read, signal, readTimeoutMs));
    } catch (e) {
      if (!(e instanceof StoreSilent)) throw e;
      return { unavailable: signal.aborted ? `the files did not arrive within ${timeoutMs} ms` : 'a store the terms name did not answer for a piece of the files', slow: true };
    }
  }
  return { results };
}

export function evaluateFilesPresent(check: FilesCheck, files: ReadonlyMap<string, FilesResult> | undefined): { passed: boolean; detail: string } {
  const invalid = validateFilesPresent(check);
  if (invalid) return { passed: false, detail: `check invalid: ${invalid}` };
  const result = files?.get(check.id);
  if (!result) return { passed: false, detail: 'the files were not fetched' };
  return result.ok ? { passed: true, detail: `${result.files} files, ${result.bytes} bytes, all present and whole` } : { passed: false, detail: result.detail };
}
