import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { openPackedFiles, PIECE_OVERHEAD_BYTES, sha256, type PackedList } from '@holdback/core/crypto';
import { faultDetail, fileListIn, httpsFileStore, readPiece } from '@holdback/judgment';
import { plain } from '@holdback/testkit';
import { command, isMain } from './entry.ts';
import { count, eachAtOnce, hexOf, kindAt, pause, PIECE_READ_MS, readFileTerms, Stop, textOf, writeNew } from './files-kit.ts';
import { helpAsked } from './help.ts';

const TRIES = 3;

const usageOf = (me: string) =>
  [
    'open-files: fetches the files of a deal you paid for, opens them with the key in the delivery, and writes them only if every one matches the list.',
    `usage: ${me} <terms.json> <delivery.json> <new folder>`,
    '  Exit 0: every file is there. 1: the files do not match the list. 2: not finished; a second run fetches only what is missing.',
    `example: ${me} terms.json work.json flight-42`,
  ].join('\n');

export interface OpenOptions {
  terms: string;
  delivery: string;
  folder: string;
  fetch?: typeof fetch;
  say?: (line: string) => void;
  waitMs?: number;
}

function heldPiece(cache: string, id: string): Uint8Array | null {
  const path = join(cache, hexOf(id));
  if (kindAt(path) !== 'other') return null;
  const bytes = new Uint8Array(readFileSync(path));
  return sha256(bytes) === id ? bytes : null;
}

async function download(list: PackedList, stores: readonly string[], cache: string, send: typeof fetch, waitMs: number): Promise<string[]> {
  const read = httpsFileStore(send);
  const order = [...stores];
  const size = list.pieceBytes + PIECE_OVERHEAD_BYTES;
  const faults: string[] = [];
  await eachAtOnce([...new Set(list.pieces)], async (id) => {
    if (heldPiece(cache, id)) return;
    let got: Awaited<ReturnType<typeof readPiece>> = 'no-answer';
    for (let attempt = 1; attempt <= TRIES && !(got instanceof Uint8Array); attempt++) {
      if (attempt > 1) await pause(waitMs);
      got = await readPiece(read, order, id, size, { readTimeoutMs: PIECE_READ_MS, signal: new AbortController().signal });
    }
    if (!(got instanceof Uint8Array)) {
      faults.push(got === 'no-answer' ? 'a store does not answer' : 'no store holds a piece');
      return;
    }
    const path = join(cache, hexOf(id));
    rmSync(path, { force: true });
    writeNew(path, got);
  });
  return faults;
}

export async function openFiles(o: OpenOptions): Promise<0 | 1 | 2> {
  const say = o.say ?? console.log;
  const terms = readFileTerms(o.terms);
  const list = fileListIn(terms.check, textOf(o.delivery));
  if (!list.ok) throw new Stop(`${plain(o.delivery)}: ${plain(list.error)}`);
  const { files, pieces } = list.value;
  const folder = resolve(o.folder);
  if (kindAt(folder) !== 'none') throw new Stop(`${plain(o.folder)} is there already: name a new folder, so no file of yours is written over`);
  const cache = `${folder}.pieces`;
  mkdirSync(dirname(folder), { recursive: true });
  if (kindAt(cache) === 'none') mkdirSync(cache, { mode: 0o700 });
  else if (kindAt(cache) !== 'folder') throw new Stop(`${plain(cache)} is a link or a file, not a folder: move it away`);

  const faults = await download(list.value, terms.check.stores, cache, o.fetch ?? fetch, o.waitMs ?? 2_000);
  if (faults.length > 0) {
    say(`Not finished: ${count(faults.length)} of ${count(pieces.length)} pieces did not arrive (${[...new Set(faults)].join('; ')}). No file was written. The pieces that did arrive are in ${plain(cache)}: run the same command again to fetch the rest.`);
    return 2;
  }

  const part = mkdtempSync(`${folder}.part-`);
  let open: { file: number; fd: number } | null = null;
  const close = () => {
    if (open) closeSync(open.fd);
    open = null;
  };
  try {
    const opened = await openPackedFiles(list.value, async (id) => heldPiece(cache, id), (file, chunk) => {
      if (open?.file !== file) {
        close();
        const path = join(part, files[file]!.path);
        mkdirSync(dirname(path), { recursive: true });
        open = { file, fd: openSync(path, 'wx') };
      }
      for (let at = 0; at < chunk.length; ) at += writeSync(open!.fd, chunk, at);
    });
    close();
    if (!opened.ok) {
      say(`These are not the files the delivery lists: ${faultDetail(opened.error)}. No file was written.`);
      return 1;
    }
    renameSync(part, folder);
  } finally {
    close();
    rmSync(part, { recursive: true, force: true });
  }
  for (const id of pieces) rmSync(join(cache, hexOf(id)), { force: true });
  if (readdirSync(cache).length === 0) rmdirSync(cache);
  say(`${count(files.length)} files, ${count(files.reduce((n, f) => n + f.bytes, 0))} bytes, in ${plain(o.folder)}. Each one matches the size and SHA-256 in the delivery.`);
  return 0;
}

export async function main(argv: readonly string[]): Promise<number> {
  const usage = usageOf(command('open-files', import.meta.url));
  const asked = helpAsked(argv);
  if (asked !== null || argv.length !== 3 || argv.some((a) => a.startsWith('--'))) {
    (asked === 0 ? console.log : console.error)(usage);
    return asked ?? 2;
  }
  try {
    return await openFiles({ terms: argv[0]!, delivery: argv[1]!, folder: argv[2]! });
  } catch (e) {
    console.error(`${command('open-files', import.meta.url)}: ${e instanceof Stop ? e.message : `could not run (${plain(e instanceof Error ? e.message : 'error')})`}`);
    return 2;
  }
}

if (isMain(import.meta.url, 'open-files')) process.exitCode = await main(process.argv.slice(2));
