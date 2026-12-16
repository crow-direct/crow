import { createHash } from 'node:crypto';
import { appendFileSync, createReadStream, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { packedPathFault, packFiles, sha256, type FileSource, type PackedList } from '@holdback/core/crypto';
import { fileListIn, FilesFetch, filesProblem, filesWindowSec, httpsFileStore, type FilesResult } from '@holdback/judgment';
import { plain } from '@holdback/testkit';
import { checkDelivery } from './check-delivery.ts';
import { command, isMain } from './entry.ts';
import { count, eachAtOnce, hexOf, kindAt, pause, readFileTerms, Stop, textOf, writeNew, type FileTerms } from './files-kit.ts';
import { helpAsked } from './help.ts';

export const PIECE_BYTES = 1_048_576;
const UPLOAD_MS = 120_000;
const UPLOAD_TRIES = 5;
const LOOKS = 3;
const ADJUDICATOR_READ_MS = 10_000;
export const LEAST_WINDOW_SEC = 120;

const usageOf = (me: string) =>
  [
    'pack-files: packs a folder of files for a deal whose terms carry a files_present check. It encrypts them, uploads them, fetches them back as the adjudicator will, and writes the delivery file.',
    `usage: ${me} plan <folder> [<terms.json>]`,
    `       ${me} <terms.json> <folder> <new output folder> [--data <work.json>]`,
    '  plan says what the terms must allow, before you sign. --data is the JSON the file list is added to.',
    '  HOLDBACK_UPLOAD_LINKS holds one upload link per store, split by spaces. A link is a password: set it in the environment only. Without one, upload the pieces yourself and run the command again.',
    '  Exit 0: deliver the file. 1: the checks refuse it. 2: not ready. A second run carries on where the first stopped.',
    `example: ${me} terms.json flight-42 flight-42-packed --data flight-log.json`,
  ].join('\n');

export interface PackOptions {
  terms: string;
  folder: string;
  out: string;
  data?: string;
  links?: readonly string[];
  fetch?: typeof fetch;
  say?: (line: string) => void;
  now?: () => number;
  waitMs?: number;
  readMs?: number;
}

export interface FolderFiles {
  files: FileSource[];
  bytes: number;
  left: string[];
}

export function filesIn(folder: string): FolderFiles {
  if (kindAt(folder) === 'none' || !statSync(folder).isDirectory()) throw new Stop(`${plain(folder)} is not a folder`);
  const files: FileSource[] = [];
  const left: string[] = [];
  const bad: string[] = [];
  const walk = (at: string, prefix: string) => {
    for (const entry of readdirSync(at, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = `${prefix}${entry.name}`;
      const full = join(at, entry.name);
      if (entry.name.startsWith('.')) left.push(path);
      else if (entry.isDirectory()) walk(full, `${path}/`);
      else if (!entry.isFile()) bad.push(`${path} is a link or a device, not a file`);
      else {
        const fault = packedPathFault(path);
        const bytes = statSync(full).size;
        if (fault) bad.push(`${path}: ${fault}`);
        else if (bytes === 0) bad.push(`${path} is empty`);
        else files.push({ path, bytes, open: () => createReadStream(full) });
      }
    }
  };
  walk(folder, '');
  if (bad.length > 0) throw new Stop(`rename or remove these, then run this again: ${bad.slice(0, 10).map(plain).join('; ')}${bad.length > 10 ? `; and ${bad.length - 10} more` : ''}`);
  if (files.length === 0) throw new Stop(`${plain(folder)} holds no file to pack`);
  return { files, bytes: files.reduce((n, f) => n + f.bytes, 0), left };
}

export function fitProblems(found: Pick<FolderFiles, 'files' | 'bytes'>, { acceptance, check, format, timing }: FileTerms): string[] {
  const refused = filesProblem(acceptance);
  if (refused) return [refused];
  const out: string[] = [];
  if (format !== 'application/json') out.push(`the delivery is a JSON file, and the terms ask for ${format}`);
  if (found.files.length > check.maxFiles) out.push(`the folder holds ${count(found.files.length)} files, and the terms take ${count(check.maxFiles)}`);
  if (found.bytes > check.maxBytes) out.push(`the files hold ${count(found.bytes)} bytes, and the terms take ${count(check.maxBytes)}`);
  const needs = filesWindowSec(check.maxBytes);
  const least = filesWindowSec(found.bytes);
  for (const [from, to, who] of [['deliverBy', 'judgeBy', 'the primary adjudicator'], ['judgeBy', 'fallbackBy', 'the fallback adjudicator']] as const) {
    const has = (Date.parse(String(timing[to])) - Date.parse(String(timing[from]))) / 1000;
    if (has >= needs) continue;
    const smaller = found.bytes < check.maxBytes && has >= least ? `, or lower maxBytes to the ${count(found.bytes)} bytes these files hold, which need ${least} s` : '';
    out.push(`${who} needs ${needs} s to fetch up to ${count(check.maxBytes)} bytes, and the terms leave ${Number.isFinite(has) ? has : 'no readable time,'} s from ${from} to ${to}: agree a later ${to}${smaller}`);
  }
  return out;
}

export function planLines(found: FolderFiles): string[] {
  const sec = Math.max(LEAST_WINDOW_SEC, filesWindowSec(found.bytes));
  return [
    `${count(found.files.length)} files, ${count(found.bytes)} bytes. Agree at least this in the terms:`,
    `  maxFiles ${found.files.length}, maxBytes ${found.bytes}`,
    `  judgeWithinSec ${sec} (deliverBy to judgeBy)`,
    `  fallbackWithinSec ${sec} (judgeBy to fallbackBy)`,
    'A larger maxBytes needs longer times: run this with the terms file before you sign.',
    ...leftLines(found),
  ];
}

const leftLines = ({ left }: FolderFiles) => (left.length ? [`Left out, because the name starts with ".": ${left.slice(0, 10).map(plain).join(', ')}${left.length > 10 ? ` and ${left.length - 10} more` : ''}.`] : []);

export function putList(document: unknown, pointer: string, list: PackedList): unknown {
  const keys = pointer.split('/').slice(1).map((t) => t.replaceAll('~1', '/').replaceAll('~0', '~'));
  if (keys.length === 0) {
    if (document !== undefined) throw new Stop('the terms want the delivery to be the file list alone, so it takes no --data');
    return list;
  }
  const root = document ?? {};
  let at: unknown = root;
  keys.forEach((key, i) => {
    if (at === null || typeof at !== 'object' || Array.isArray(at) || key === '__proto__') throw new Stop(`the --data file has no object to hold the file list at ${plain(pointer)}`);
    const holder = at as Record<string, unknown>;
    if (i === keys.length - 1) {
      if (Object.hasOwn(holder, key)) throw new Stop(`the --data file already holds something at ${plain(pointer)}, where the file list goes`);
      holder[key] = list;
      return;
    }
    if (!Object.hasOwn(holder, key)) holder[key] = {};
    at = holder[key];
  });
  return root;
}

function dataOf(path: string): unknown {
  const text = textOf(path);
  const keepNumber = (key: string, value: unknown, context?: { source?: string }) => {
    if (typeof value === 'number' && !Number.isSafeInteger(value) && /^-?\d+$/.test(context?.source ?? '')) throw new Stop(`${plain(path)}: the number ${context!.source!.slice(0, 40)} at "${plain(key)}" is too large for JSON to keep exactly; write it as a string`);
    return value;
  };
  try {
    return JSON.parse(text, keepNumber as (key: string, value: unknown) => unknown);
  } catch (e) {
    throw e instanceof Stop ? e : new Stop(`${plain(path)} is not a JSON file`);
  }
}

export interface UploadLink {
  host: string;
  target: string;
  url(hex: string): string;
}

export function uploadLink(text: string): UploadLink {
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    throw new Stop('HOLDBACK_UPLOAD_LINKS holds something that is not a web address');
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.hash || !u.pathname.endsWith('/')) throw new Stop(`the upload link for ${plain(u.host)} must be https, with no login, and its path must end in "/"`);
  return { host: u.host, target: `${u.origin}${u.pathname}`, url: (hex) => `${u.origin}${u.pathname}${hex}${u.search}` };
}

async function upload(link: UploadLink, hex: string, piece: Uint8Array, send: typeof fetch, waitMs: number): Promise<void> {
  let last = 'no answer';
  for (let attempt = 1; attempt <= UPLOAD_TRIES; attempt++) {
    if (attempt > 1) await pause(waitMs * 2 ** (attempt - 2));
    let res: Response;
    try {
      res = await send(link.url(hex), { method: 'PUT', redirect: 'manual', headers: { 'content-type': 'application/octet-stream' }, body: Uint8Array.from(piece), signal: AbortSignal.timeout(UPLOAD_MS) });
    } catch {
      last = 'no answer';
      continue;
    }
    await res.body?.cancel().catch(() => undefined);
    if (res.ok || res.status === 409 || res.status === 412) return;
    last = `status ${res.status}`;
    if (res.status !== 408 && res.status !== 429 && res.status < 500) throw new Stop(`the store at ${plain(link.host)} refused a piece (${last}). The upload link may have ended or reached its limit. Ask for a new one, then run the same command again: it sends only what is missing`);
  }
  throw new Stop(`the store at ${plain(link.host)} did not take a piece after ${UPLOAD_TRIES} tries (${last}). Run the same command again: it sends only what is missing`);
}

async function hashOf(file: FileSource): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of file.open()) hash.update(chunk);
  return `sha256:${hash.digest('hex')}`;
}

async function packInto(out: string, found: FolderFiles, terms: FileTerms, data: string | undefined): Promise<void> {
  const document = data === undefined ? undefined : dataOf(data);
  putList(structuredClone(document), terms.check.list, {} as PackedList);
  mkdirSync(dirname(out), { recursive: true });
  const part = mkdtempSync(`${out}.part-`);
  try {
    mkdirSync(join(part, 'pieces'), { mode: 0o700 });
    const list = await packFiles(found.files, { pieceBytes: PIECE_BYTES, put: async (id, piece) => writeNew(join(part, 'pieces', hexOf(id)), piece) });
    writeNew(join(part, 'delivery.json'), `${JSON.stringify(putList(document, terms.check.list, list))}\n`);
    renameSync(part, out);
  } catch (e) {
    rmSync(part, { recursive: true, force: true });
    throw e instanceof RangeError ? new Stop(plain(e.message)) : e;
  }
}

async function sameFiles(found: FolderFiles, list: PackedList): Promise<boolean> {
  if (found.files.length !== list.files.length) return false;
  for (const [i, f] of found.files.entries()) {
    const packed = list.files[i]!;
    if (packed.path !== f.path || packed.bytes !== f.bytes || packed.sha256 !== (await hashOf(f))) return false;
  }
  return true;
}

async function lookBack(terms: FileTerms, text: string, send: typeof fetch, waitMs: number, readMs: number): Promise<Map<string, FilesResult> | string> {
  const fetching = new FilesFetch(terms.acceptance.deterministicChecks, text);
  const read = httpsFileStore(send);
  for (let look = 1; ; look++) {
    const step = await fetching.advance(read, { readTimeoutMs: readMs, signal: new AbortController().signal });
    if (step.kind === 'settled') return step.results;
    if (look === LOOKS) return step.kind === 'no-answer' ? `a store the terms name does not serve a piece within ${readMs / 1000} s, the time an adjudicator gives it` : step.detail;
    await pause(waitMs);
  }
}

export async function packFolder(o: PackOptions): Promise<0 | 1 | 2> {
  const say = o.say ?? console.log;
  const send = o.fetch ?? fetch;
  const waitMs = o.waitMs ?? 2_000;
  const terms = readFileTerms(o.terms);
  const links = (o.links ?? []).map(uploadLink);
  const out = resolve(o.out);
  const found = filesIn(o.folder);
  const source = realpathSync(o.folder);
  const outParent = kindAt(dirname(out)) === 'none' ? dirname(out) : realpathSync(dirname(out));
  if (`${join(outParent, basename(out))}${sep}`.startsWith(`${source}${sep}`)) throw new Stop('the output folder is inside the folder to pack: choose one outside it');
  const problems = fitProblems(found, terms);
  if (problems.length > 0) throw new Stop(`these terms do not fit these files, so nothing was packed or sent: ${problems.map(plain).join('. ')}`);
  const deliverBy = Date.parse(String(terms.timing['deliverBy']));
  if (!((o.now ?? Date.now)() < deliverBy)) throw new Stop(`deliverBy (${plain(String(terms.timing['deliverBy']))}) has passed, so nothing was packed or sent`);

  const deliveryFile = join(out, 'delivery.json');
  const fresh = kindAt(out) === 'none';
  if (fresh) await packInto(out, found, terms, o.data);
  else if (kindAt(out) !== 'folder' || kindAt(deliveryFile) !== 'other') throw new Stop(`${plain(o.out)} is there already and was not made by this command: choose a new folder`);
  const text = textOf(deliveryFile);
  const list = fileListIn(terms.check, text);
  if (!list.ok) throw new Stop(`${plain(deliveryFile)}: ${plain(list.error)}`);
  if (!fresh && !(await sameFiles(found, list.value))) throw new Stop(`the files in ${plain(o.folder)} are not the ones packed in ${plain(o.out)}: pack them into a new folder`);
  for (const line of leftLines(found)) say(line);
  say(`${fresh ? 'Packed' : 'Already packed'}: ${count(list.value.files.length)} files, ${count(found.bytes)} bytes, in ${count(list.value.pieces.length)} encrypted pieces. ${plain(deliveryFile)} holds the key to them: send it only as the delivery.`);

  if (links.length === 0 && fresh) {
    say(`No upload link is set. Upload every file in ${plain(join(out, 'pieces'))}, under its own name, to a store the terms name, then run the same command again to check them.`);
    return 2;
  }
  const sentFile = join(out, 'uploaded.txt');
  for (const link of links) {
    const sent = new Set(kindAt(sentFile) === 'none' ? [] : readFileSync(sentFile, 'utf8').split('\n'));
    const due = [...new Set(list.value.pieces)].map(hexOf).filter((hex) => !sent.has(`${link.target}${hex}`));
    await eachAtOnce(due, async (hex) => {
      let piece: Uint8Array;
      try {
        piece = new Uint8Array(readFileSync(join(out, 'pieces', hex)));
      } catch {
        throw new Stop(`piece ${hex} is gone from ${plain(out)}: pack the files into a new folder`);
      }
      if (sha256(piece) !== `sha256:${hex}`) throw new Stop(`piece ${hex} in ${plain(out)} was changed: pack the files into a new folder`);
      await upload(link, hex, piece, send, waitMs);
      appendFileSync(sentFile, `${link.target}${hex}\n`, { mode: 0o600 });
    });
    say(`Uploaded to ${plain(link.host)}: ${count(due.length)} pieces now, ${count(list.value.pieces.length)} in all.`);
  }

  const seen = await lookBack(terms, text, send, waitMs, o.readMs ?? ADJUDICATOR_READ_MS);
  if (typeof seen === 'string') {
    rmSync(sentFile, { force: true });
    say(`Do not deliver yet: ${plain(seen)}. The stores are ${terms.check.stores.map(plain).join(' and ')}. Run the same command again: it sends every piece again and looks once more.`);
    return 2;
  }
  const checked = checkDelivery({ terms: o.terms, file: deliveryFile, files: seen });
  for (const line of checked.lines) say(line);
  if (checked.exitCode !== 0) return checked.exitCode;
  if ((o.now ?? Date.now)() >= deliverBy) {
    say(`Too late: deliverBy (${plain(String(terms.timing['deliverBy']))}) passed while the files were sent.`);
    return 2;
  }
  say(`Ready. Deliver this file before ${plain(String(terms.timing['deliverBy']))}: ${plain(deliveryFile)}`);
  return 0;
}

export async function main(argv: readonly string[], env: Record<string, string | undefined> = process.env): Promise<number> {
  const usage = usageOf(command('pack-files', import.meta.url));
  const asked = helpAsked(argv);
  if (asked !== null) {
    (asked === 0 ? console.log : console.error)(usage);
    return asked;
  }
  const args = [...argv];
  const at = args.indexOf('--data');
  const data = at < 0 ? undefined : args.splice(at, 2)[1];
  const bad = (at >= 0 && data === undefined) || args.some((a) => a.startsWith('--'));
  try {
    if (!bad && args[0] === 'plan' && data === undefined && (args.length === 2 || args.length === 3)) {
      const found = filesIn(args[1]!);
      for (const line of planLines(found)) console.log(line);
      if (args[2] === undefined) return 0;
      const problems = fitProblems(found, readFileTerms(args[2]));
      console.log(problems.length === 0 ? 'These terms fit these files.' : `Do not sign these terms: ${problems.map(plain).join('. ')}.`);
      return problems.length === 0 ? 0 : 1;
    }
    if (bad || args.length !== 3) {
      console.error(usage);
      return 2;
    }
    const links = (env['HOLDBACK_UPLOAD_LINKS'] ?? '').split(/\s+/).filter(Boolean);
    return await packFolder({ terms: args[0]!, folder: args[1]!, out: args[2]!, links, ...(data === undefined ? {} : { data }) });
  } catch (e) {
    console.error(`${command('pack-files', import.meta.url)}: ${e instanceof Stop ? e.message : `could not run (${plain(e instanceof Error ? e.message : 'error')})`}`);
    return 2;
  }
}

if (isMain(import.meta.url, 'pack-files')) process.exitCode = await main(process.argv.slice(2));

