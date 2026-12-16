import { PackedReader, parsePackedList, PIECE_OVERHEAD_BYTES, sha256, type PackedFault, type PackedLimits, type PackedList } from '@holdback/core/crypto';
import { err, ok, type Result } from '@holdback/core';
import { hasShape, isPointer, resolve } from './checks/signature-valid.js';
import { hasRepeatedKey } from './json-keys.js';
import { freeBuffer, freeRead } from './file-store.js';
import type { JudgmentCheck } from './terms.js';

export type FilesCheck = Extract<JudgmentCheck, { type: 'files_present' }>;

export const FILES_LIMITS = { maxBytes: 268_435_456, maxFiles: 1000, maxPieceBytes: 8_388_608, maxPieces: 1000, maxStores: 4 } as const;

export const FILES_TIME = { bytesPerSec: 1_048_576, pieceMs: 100 } as const;

export function filesWindowSec(maxBytes: number, { bytesPerSec, pieceMs }: { bytesPerSec: number; pieceMs: number } = FILES_TIME): number {
  return Math.ceil((maxBytes + FILES_LIMITS.maxPieceBytes) / bytesPerSec + (Math.min(FILES_LIMITS.maxPieces, maxBytes) * pieceMs) / 1000);
}

export type FilesResult = { ok: true; files: number; bytes: number } | { ok: false; detail: string };
export type FilesStep = { kind: 'settled'; results: Map<string, FilesResult> } | { kind: 'missing' | 'wrong-length'; detail: string } | { kind: 'no-answer' };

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

export async function readPiece(read: StoreRead, stores: string[], id: string, size: number, { readTimeoutMs, signal }: FetchLimits): Promise<Uint8Array | 'missing' | 'no-answer' | number> {
  let silent = false;
  let length: number | undefined;
  for (const store of [...stores]) {
    if (signal.aborted) return 'no-answer';
    try {
      const bytes = await within(read, `${store}${id.slice('sha256:'.length)}`, size, signal, readTimeoutMs);
      if (bytes && bytes.length !== size) length = bytes.length;
      else if (bytes && sha256(bytes) === id) return bytes;
      if (bytes) freeRead(bytes);
    } catch {
      silent = true;
    }
    stores.push(...stores.splice(stores.indexOf(store), 1));
  }
  return silent ? 'no-answer' : (length ?? 'missing');
}

export function faultDetail(error: PackedFault): string {
  switch (error.code) {
    case 'file_hash_mismatch':
      return `file ${error.file + 1} does not match its SHA-256`;
    case 'padding_not_zero':
      return 'the pieces hold bytes that no listed file covers';
    default:
      return `the key in the list does not open piece ${error.piece + 1}`;
  }
}

function documentIn(text: string): Result<unknown, string> {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return err('not a JSON document');
  }
  return hasRepeatedKey(text) ? err('the delivery repeats a key, so it has more than one reading') : ok(document);
}

function listAt(check: FilesCheck, document: unknown): Result<PackedList, string> {
  const invalid = validateFilesPresent(check);
  if (invalid) return err(`check invalid: ${invalid}`);
  const named = resolve(document, check.list);
  if (!named) return err('no file list at the pointer');
  const limits: PackedLimits = {
    maxBytes: Math.min(check.maxBytes, FILES_LIMITS.maxBytes),
    maxFiles: Math.min(check.maxFiles, FILES_LIMITS.maxFiles),
    maxPieceBytes: FILES_LIMITS.maxPieceBytes,
    maxPieces: FILES_LIMITS.maxPieces,
  };
  const list = parsePackedList(named.value, limits);
  return list.ok ? list : err(`file list: ${list.error}`);
}

export function fileListIn(check: FilesCheck, text: string): Result<PackedList, string> {
  const document = documentIn(text);
  return document.ok ? listAt(check, document.value) : document;
}

interface OpenCheck {
  id: string;
  reader: PackedReader;
  stores: string[];
  plain: { buffer?: ArrayBufferLike };
}

export interface FetchLimits {
  readTimeoutMs: number;
  signal: AbortSignal;
}

export class FilesFetch {
  readonly #settled = new Map<string, FilesResult>();
  readonly #open: OpenCheck[] = [];
  #taken = 0;

  constructor(checks: readonly JudgmentCheck[], text: string) {
    const named = filesChecks(checks);
    if (named.length === 0) return;
    const refuse = (detail: string) => named.forEach((c) => this.#settled.set(c.id, { ok: false, detail }));
    const document = documentIn(text);
    if (!document.ok) {
      refuse(document.error);
      return;
    }
    for (const check of named) {
      const started = this.#start(check, document.value);
      if (typeof started === 'string') this.#settled.set(check.id, { ok: false, detail: started });
      else this.#open.push(started);
    }
  }

  #start(check: FilesCheck, document: unknown): OpenCheck | string {
    const list = listAt(check, document);
    if (!list.ok) return list.error;
    const plain: OpenCheck['plain'] = {};
    const reader = new PackedReader(list.value, (_file, chunk) => void (plain.buffer = chunk.buffer));
    return { id: check.id, reader, stores: [...check.stores], plain };
  }

  get taken(): number {
    return this.#taken;
  }

  async advance(read: StoreRead, { readTimeoutMs, signal }: FetchLimits): Promise<FilesStep> {
    while (this.#open.length > 0) {
      if (signal.aborted) return { kind: 'no-answer' };
      const check = this.#open[0]!;
      const { reader } = check;
      const { list } = reader;
      if (reader.done) {
        this.#settle({ ok: true, files: list.files.length, bytes: reader.bytes });
        continue;
      }
      const got = await readPiece(read, check.stores, list.pieces[reader.piece]!, list.pieceBytes + PIECE_OVERHEAD_BYTES, { readTimeoutMs, signal });
      const name = `piece ${reader.piece + 1} of ${list.pieces.length}`;
      if (got === 'missing') return { kind: 'missing', detail: `no store the terms name holds ${name}` };
      if (got === 'no-answer') return { kind: 'no-answer' };
      if (typeof got === 'number') return { kind: 'wrong-length', detail: `a store serves ${got} bytes for ${name}, and a piece has ${list.pieceBytes + PIECE_OVERHEAD_BYTES}` };
      const fault = await reader.take(got);
      freeRead(got);
      if (check.plain.buffer) freeBuffer(check.plain.buffer);
      delete check.plain.buffer;
      this.#taken++;
      if (fault) this.#settle({ ok: false, detail: faultDetail(fault) });
    }
    return { kind: 'settled', results: new Map(this.#settled) };
  }

  #settle(result: FilesResult): void {
    this.#settled.set(this.#open.shift()!.id, result);
  }
}

export function evaluateFilesPresent(check: FilesCheck, files: ReadonlyMap<string, FilesResult> | undefined): { passed: boolean; detail: string } {
  const invalid = validateFilesPresent(check);
  if (invalid) return { passed: false, detail: `check invalid: ${invalid}` };
  const result = files?.get(check.id);
  if (!result) return { passed: false, detail: 'the files were not fetched' };
  return result.ok ? { passed: true, detail: `${result.files} files, ${result.bytes} bytes, all present and whole` } : { passed: false, detail: result.detail };
}
