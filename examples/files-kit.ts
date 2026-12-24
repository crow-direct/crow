import { randomBytes } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalKeccak } from '@holdback/core';
import { filesChecks, type FilesCheck, type JudgmentAcceptance } from '@holdback/judgment';
import { plain } from '@holdback/testkit';

export class Stop extends Error {}

export const PIECE_READ_MS = 30_000;
export const AT_ONCE = 4;

export interface FileTerms {
  acceptance: JudgmentAcceptance;
  check: FilesCheck;
  format: string;
  timing: Record<string, unknown>;
  dealHash: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function textOf(path: string): string {
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(path);
  } catch {
    throw new Stop(`cannot read ${plain(path)}`);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Stop(`${plain(path)} is not UTF-8 text`);
  }
}

export function readFileTerms(path: string): FileTerms {
  let terms: unknown;
  try {
    terms = JSON.parse(textOf(path));
  } catch (e) {
    throw e instanceof Stop ? e : new Stop(`${plain(path)} is not a JSON file`);
  }
  const hashed = isRecord(terms) ? ['prunedTerms', 'privateTerms'].find((k) => terms[k] !== undefined) : undefined;
  if (hashed) throw new Stop(`${plain(path)} holds hashes of the terms (${hashed}), so its text cannot be trusted: the hashes could belong to other terms. Use the terms you signed, or the deal's ID`);
  const acceptance = isRecord(terms) ? terms['acceptance'] : undefined;
  const deliverable = isRecord(terms) ? terms['deliverable'] : undefined;
  const timing = isRecord(terms) ? terms['timing'] : undefined;
  const checks = isRecord(acceptance) ? acceptance['deterministicChecks'] : undefined;
  if (!Array.isArray(checks) || !checks.every(isRecord) || !isRecord(timing) || !isRecord(deliverable)) throw new Stop(`${plain(path)} is not a deal's terms: it needs acceptance.deterministicChecks, deliverable and timing`);
  const [check] = filesChecks((acceptance as unknown as JudgmentAcceptance).deterministicChecks);
  if (!check) throw new Stop(`${plain(path)} has no files_present check, so these terms take no separate files`);
  const signed = Object.fromEntries(Object.entries(terms as Record<string, unknown>).filter(([k]) => !['id', 'signatures', 'adjudicatorAcceptance'].includes(k)));
  return { dealHash: canonicalKeccak(signed), acceptance: acceptance as unknown as JudgmentAcceptance, check, format: String(deliverable['format']), timing };
}

export function kindAt(path: string): 'none' | 'folder' | 'other' {
  const at = lstatSync(path, { throwIfNoEntry: false });
  return !at ? 'none' : at.isDirectory() ? 'folder' : 'other';
}

export function writeNew(path: string, content: Uint8Array | string): void {
  const fd = openSync(path, 'wx', 0o600);
  try {
    const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    for (let at = 0; at < bytes.length; ) at += writeSync(fd, bytes, at);
  } finally {
    closeSync(fd);
  }
}

export async function eachAtOnce<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failed = false;
  const lane = async () => {
    while (!failed && next < items.length) {
      try {
        await work(items[next++]!);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  };
  const ended = await Promise.allSettled(Array.from({ length: AT_ONCE }, lane));
  for (const r of ended) if (r.status === 'rejected') throw r.reason;
}

export const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const count = (n: number) => n.toLocaleString('en-US');
export const hexOf = (id: string) => id.slice('sha256:'.length);

export function realOf(path: string): string {
  const parent = dirname(path);
  if (kindAt(path) === 'none') return parent === path ? path : join(realOf(parent), basename(path));
  return realpathSync.native(path);
}

const partOf = (path: string) => `${path}.part-`;

export function newPart(path: string): string {
  const part = `${partOf(path)}${randomBytes(16).toString('hex')}`;
  mkdirSync(part, { mode: 0o700 });
  return part;
}

export function sweepParts(path: string): void {
  const parent = dirname(path);
  if (kindAt(parent) !== 'folder') return;
  const stem = partOf(basename(path));
  for (const name of readdirSync(parent)) {
    if (name.startsWith(stem) && /^[0-9a-f]{32}$/.test(name.slice(stem.length)) && kindAt(join(parent, name)) === 'folder') rmSync(join(parent, name), { recursive: true });
  }
}

export function runsHere(metaUrl: string): boolean {
  if (Object.hasOwn(globalThis, 'crowEntry')) return false;
  const script = process.argv[1];
  return Boolean(script) && kindAt(script!) !== 'none' && realpathSync.native(script!) === realpathSync.native(fileURLToPath(metaUrl));
}
