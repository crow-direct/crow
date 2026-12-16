import { createHash, webcrypto } from 'node:crypto';
import { err, ok, type Result } from '../result.js';
import type { Sha256 } from '../types.js';
import { isSha256, sha256 } from './hash.js';
import { draw, systemRandom, type RandomSource } from './random.js';

export const PACKED_FILES_FORMAT = 'packed-files-1';
export const PACKED_PATH_MAX_CHARS = 255;
export const PIECE_OVERHEAD_BYTES = 28;
const NONCE_BYTES = 12;
const KEY_BYTES = 32;

export interface PackedFile {
  path: string;
  bytes: number;
  sha256: Sha256;
}

export interface PackedList {
  format: typeof PACKED_FILES_FORMAT;
  pieceBytes: number;
  dataKey: string;
  pieces: Sha256[];
  files: PackedFile[];
}

export interface PackedLimits {
  maxBytes: number;
  maxFiles: number;
  maxPieceBytes: number;
  maxPieces: number;
}

export interface FileSource {
  path: string;
  bytes: number;
  open: () => AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
}

export type PackedFault =
  | { code: 'piece_missing' | 'piece_hash_mismatch' | 'piece_decrypt_failed'; piece: number }
  | { code: 'file_hash_mismatch'; file: number }
  | { code: 'padding_not_zero' };

export type PieceFetcher = (id: Sha256, maxBytes: number) => Promise<Uint8Array | null>;
export type FileSink = (file: number, chunk: Uint8Array) => void | Promise<void>;

const isCount = (v: unknown, min: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min;
const SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const KEY = /^[A-Za-z0-9_-]{43}$/;

export function packedPathFault(path: unknown): string | undefined {
  if (typeof path !== 'string' || path.length === 0 || path.length > PACKED_PATH_MAX_CHARS) return `a path is 1 to ${PACKED_PATH_MAX_CHARS} characters`;
  for (const part of path.split('/')) if (!SEGMENT.test(part) || part.endsWith('.')) return 'a path is relative: letters, digits, ".", "_" and "-" in parts split by "/", and no part starts or ends with "."';
  return undefined;
}

function pathsFault(paths: readonly string[]): string | undefined {
  const files = new Set<string>();
  for (const path of paths) {
    const fault = packedPathFault(path);
    if (fault) return fault;
    const key = path.toLowerCase();
    if (files.has(key)) return 'two files have the same path when case is ignored';
    files.add(key);
  }
  for (const key of files) {
    for (let at = key.indexOf('/'); at > 0; at = key.indexOf('/', at + 1)) if (files.has(key.slice(0, at))) return 'a path is both a file and a folder';
  }
  return undefined;
}

function keyBytes(text: string): Uint8Array<ArrayBuffer> | undefined {
  if (!KEY.test(text)) return undefined;
  const bytes = Uint8Array.from(Buffer.from(text, 'base64url'));
  return bytes.length === KEY_BYTES && Buffer.from(bytes).toString('base64url') === text ? bytes : undefined;
}

const onlyKeys = (v: object, keys: readonly string[]) => Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

export function parsePackedList(value: unknown, limits: PackedLimits): Result<PackedList, string> {
  if (!isObject(value) || !onlyKeys(value, ['format', 'pieceBytes', 'dataKey', 'pieces', 'files'])) return err('the file list holds exactly format, pieceBytes, dataKey, pieces and files');
  const { format, pieceBytes, dataKey, pieces, files } = value;
  if (format !== PACKED_FILES_FORMAT) return err(`format must be ${PACKED_FILES_FORMAT}`);
  if (!isCount(pieceBytes, 1) || pieceBytes > limits.maxPieceBytes) return err(`pieceBytes is a whole number from 1 to ${limits.maxPieceBytes}`);
  if (typeof dataKey !== 'string' || !keyBytes(dataKey)) return err('dataKey is 32 bytes as base64url without padding');
  if (!Array.isArray(files) || files.length === 0 || files.length > limits.maxFiles) return err(`files is a list of 1 to ${limits.maxFiles}`);
  let total = 0;
  for (const f of files as unknown[]) {
    if (!isObject(f) || !onlyKeys(f, ['path', 'bytes', 'sha256'])) return err('each file holds exactly path, bytes and sha256');
    if (typeof f['path'] !== 'string' || !isCount(f['bytes'], 1) || !isSha256(f['sha256'])) return err('each file has a path, at least 1 byte and a sha256:<64 lowercase hex>');
    total += f['bytes'];
    if (total > limits.maxBytes) return err(`the files add up to more than ${limits.maxBytes} bytes`);
  }
  const list = files as PackedFile[];
  const paths = pathsFault(list.map((f) => f.path));
  if (paths) return err(paths);
  if (!Array.isArray(pieces) || !pieces.every(isSha256)) return err('pieces is a list of sha256:<64 lowercase hex>');
  if (pieces.length > limits.maxPieces) return err(`the list names more than ${limits.maxPieces} pieces; use larger pieces`);
  if (pieces.length !== Math.ceil(total / pieceBytes)) return err(`the files need ${Math.ceil(total / pieceBytes)} pieces; the list names ${pieces.length}`);
  return ok({ format, pieceBytes, dataKey, pieces: [...(pieces as Sha256[])], files: list.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })) });
}

const importKey = (bytes: Uint8Array<ArrayBuffer>, usage: 'encrypt' | 'decrypt') => webcrypto.subtle.importKey('raw', bytes, { name: 'AES-GCM' }, false, [usage]);
const pieceData = (index: number) => Uint8Array.from(Buffer.from(`${PACKED_FILES_FORMAT}:${index}`, 'utf8'));

export async function packFiles(
  sources: readonly FileSource[],
  options: { pieceBytes: number; put: (id: Sha256, piece: Uint8Array) => Promise<void>; random?: RandomSource },
): Promise<PackedList> {
  const { pieceBytes, put } = options;
  const random = options.random ?? systemRandom;
  if (!isCount(pieceBytes, 1)) throw new RangeError('pieceBytes is a whole number, 1 or more');
  if (sources.length === 0) throw new RangeError('there is no file to pack');
  const fault = pathsFault(sources.map((s) => s.path));
  if (fault) throw new RangeError(fault);
  const dataKey = draw(random, KEY_BYTES);
  const key = await importKey(dataKey, 'encrypt');
  const pieces: Sha256[] = [];
  const files: PackedFile[] = [];
  let room = new Uint8Array(pieceBytes);
  let used = 0;
  const flush = async () => {
    const nonce = draw(random, NONCE_BYTES);
    const body = new Uint8Array(await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: pieceData(pieces.length) }, key, room));
    const piece = new Uint8Array(NONCE_BYTES + body.length);
    piece.set(nonce, 0);
    piece.set(body, NONCE_BYTES);
    const id = sha256(piece);
    await put(id, piece);
    pieces.push(id);
    room = new Uint8Array(pieceBytes);
    used = 0;
  };
  for (const source of sources) {
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of source.open()) {
      hash.update(chunk);
      bytes += chunk.length;
      for (let at = 0; at < chunk.length; ) {
        const take = Math.min(pieceBytes - used, chunk.length - at);
        room.set(chunk.subarray(at, at + take), used);
        used += take;
        at += take;
        if (used === pieceBytes) await flush();
      }
    }
    if (bytes === 0 || bytes !== source.bytes) throw new RangeError(`${source.path} holds ${bytes} bytes; ${source.bytes} were announced, and an empty file cannot be packed`);
    files.push({ path: source.path, bytes, sha256: `sha256:${hash.digest('hex')}` });
  }
  if (used > 0) await flush();
  return { format: PACKED_FILES_FORMAT, pieceBytes, dataKey: Buffer.from(dataKey).toString('base64url'), pieces, files };
}

export class PackedReader {
  readonly list: PackedList;
  readonly #rawKey: Uint8Array<ArrayBuffer>;
  readonly #sink: FileSink | undefined;
  #key: webcrypto.CryptoKey | undefined;
  #hash = createHash('sha256');
  #piece = 0;
  #file = 0;
  #left: number;
  #bytes = 0;
  #fault: PackedFault | undefined;

  constructor(list: PackedList, sink?: FileSink) {
    const raw = keyBytes(list.dataKey);
    if (!raw) throw new RangeError('parse the list with parsePackedList first');
    this.list = list;
    this.#rawKey = raw;
    this.#sink = sink;
    this.#left = list.files[0]!.bytes;
  }

  get piece(): number {
    return this.#piece;
  }

  get done(): boolean {
    return this.#fault === undefined && this.#piece === this.list.pieces.length;
  }

  get bytes(): number {
    return this.#bytes;
  }

  async take(piece: Uint8Array): Promise<PackedFault | undefined> {
    if (this.#fault) return this.#fault;
    const { list } = this;
    const index = this.#piece;
    const id = list.pieces[index];
    if (id === undefined) throw new RangeError('every piece was taken');
    if (piece.length !== list.pieceBytes + PIECE_OVERHEAD_BYTES || sha256(piece) !== id) return { code: 'piece_hash_mismatch', piece: index };
    this.#key ??= await importKey(this.#rawKey, 'decrypt');
    let plain: Uint8Array;
    try {
      const sealed = Uint8Array.from(piece);
      plain = new Uint8Array(await webcrypto.subtle.decrypt({ name: 'AES-GCM', iv: sealed.subarray(0, NONCE_BYTES), additionalData: pieceData(index) }, this.#key, sealed.subarray(NONCE_BYTES)));
    } catch {
      return (this.#fault = { code: 'piece_decrypt_failed', piece: index });
    }
    let at = 0;
    while (at < plain.length && this.#file < list.files.length) {
      const chunk = plain.subarray(at, at + Math.min(this.#left, plain.length - at));
      this.#hash.update(chunk);
      if (this.#sink) await this.#sink(this.#file, chunk);
      at += chunk.length;
      this.#left -= chunk.length;
      this.#bytes += chunk.length;
      if (this.#left > 0) continue;
      if (`sha256:${this.#hash.digest('hex')}` !== list.files[this.#file]!.sha256) return (this.#fault = { code: 'file_hash_mismatch', file: this.#file });
      this.#file++;
      this.#left = list.files[this.#file]?.bytes ?? 0;
      this.#hash = createHash('sha256');
    }
    if (plain.subarray(at).some((b) => b !== 0)) return (this.#fault = { code: 'padding_not_zero' });
    this.#piece++;
    return undefined;
  }
}

export async function openPackedFiles(list: PackedList, fetchPiece: PieceFetcher, sink?: FileSink): Promise<Result<{ bytes: number }, PackedFault>> {
  const reader = new PackedReader(list, sink);
  while (!reader.done) {
    const piece = await fetchPiece(list.pieces[reader.piece]!, list.pieceBytes + PIECE_OVERHEAD_BYTES);
    if (piece === null) return err({ code: 'piece_missing', piece: reader.piece });
    const fault = await reader.take(piece);
    if (fault) return err(fault);
  }
  return ok({ bytes: reader.bytes });
}
