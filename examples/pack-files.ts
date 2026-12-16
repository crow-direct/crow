import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { appendFileSync, createReadStream, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { packedPathFault, packFiles, sha256, type FileSource, type PackedList } from '@holdback/core/crypto';
import { fileListIn, FILES_LIMITS, FilesFetch, filesProblem, filesWindowSec, hasRepeatedKey, httpsFileStore, type FilesResult } from '@holdback/judgment';
import { plain } from '@holdback/testkit';
import { checkDelivery, UsageError } from './check-delivery.ts';
import { command } from './entry.ts';
import { count, eachAtOnce, hexOf, kindAt, partOf, pause, readFileTerms, realOf, runsHere, Stop, sweepParts, textOf, writeNew, type FileTerms } from './files-kit.ts';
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
    `       ${me} <terms.json> <folder> <output folder> [--data <work.json>] [--links <links file>] [--reference <file>]...`,
    '  plan says what the terms must allow and names each file it will pack, before you sign. --data is the JSON the file list is added to.',
    '  The first run packs and writes pieces.txt, the names to upload. Send pieces.txt to the owner of the store: it holds no key. The owner answers with a file of upload links, one per piece (examples/upload-links.ts).',
    '  The second run, with --links, uploads the pieces and checks them. Anyone who has a link can upload that one piece with it, so keep the links file private.',
    '  Exit 0: deliver the file. 1: the checks refuse it. 2: not ready. A later run carries on where the last one stopped.',
    `example: ${me} terms.json flight-42 flight-42-packed --data flight-log.json --links links.txt`,
  ].join('\n');

export interface PackOptions {
  terms: string;
  folder: string;
  out: string;
  data?: string;
  links?: string;
  signLinks?: (names: string) => string[];
  references?: string[];
  fetch?: typeof fetch;
  say?: (line: string) => void;
  now?: () => number;
  waitMs?: number;
  readMs?: number;
}

export interface Refused {
  path: string;
  why: string;
}

export interface FolderFiles {
  files: FileSource[];
  bytes: number;
  left: string[];
}

export const safePath = (path: string) => path.split('/').map((part) => part.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+|\.+$/g, '') || '_').join('/');

export function scanFolder(folder: string): FolderFiles & { refused: Refused[] } {
  if (kindAt(folder) === 'none' || !statSync(folder).isDirectory()) throw new Stop(`${plain(folder)} is not a folder`);
  const files: FileSource[] = [];
  const left: string[] = [];
  const refused: Refused[] = [];
  const byLower = new Map<string, string>();
  const walk = (at: string, prefix: string) => {
    for (const entry of readdirSync(at, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = `${prefix}${entry.name}`;
      const full = join(at, entry.name);
      const refuse = (why: string) => void refused.push({ path, why });
      if (entry.name.startsWith('.')) left.push(path);
      else if (entry.isDirectory()) walk(full, `${path}/`);
      else if (!entry.isFile()) refuse('is a link or a device, not a file: put a copy of the file there');
      else {
        const fault = packedPathFault(path);
        const bytes = statSync(full).size;
        const twin = byLower.get(path.toLowerCase());
        byLower.set(path.toLowerCase(), path);
        if (fault) refuse(`${fault.startsWith('a path is relative') ? 'a name may hold only letters (A to Z), digits, ".", "_" and "-", and may not start or end with "."' : fault}: rename it, for example to ${safePath(path)}`);
        else if (twin !== undefined) refuse(`differs from ${twin} only by capital letters: rename one of them`);
        else if (bytes === 0) refuse('is empty: remove it, or put something in it');
        else files.push({ path, bytes, open: () => createReadStream(full) });
      }
    }
  };
  walk(folder, '');
  return { files, bytes: files.reduce((n, f) => n + f.bytes, 0), left, refused };
}

export function filesIn(folder: string): FolderFiles {
  const { refused, ...found } = scanFolder(folder);
  if (refused.length > 0) throw new Stop(`nothing was packed. Fix these, then run this again: ${refused.slice(0, 10).map(({ path, why }) => plain(/^(a (path|name)|differs)/.test(why) ? `${path}: ${why}` : `${path} ${why}`)).join('; ')}${refused.length > 10 ? `; and ${refused.length - 10} more` : ''}`);
  if (found.files.length === 0) throw new Stop(`${plain(folder)} holds no file to pack`);
  return found;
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

export function overLimit({ files, bytes }: Pick<FolderFiles, 'files' | 'bytes'>): string | undefined {
  if (bytes <= FILES_LIMITS.maxBytes && files.length <= FILES_LIMITS.maxFiles) return undefined;
  return `${count(files.length)} files, ${count(bytes)} bytes: an adjudicator takes at most ${count(FILES_LIMITS.maxFiles)} files and ${count(FILES_LIMITS.maxBytes)} bytes in one deal. Split the work into more deals, or put small files in one archive`;
}

export function planLines(found: FolderFiles): string[] {
  const over = overLimit(found);
  if (over) return [`${over}.`];
  const sec = Math.max(LEAST_WINDOW_SEC, filesWindowSec(found.bytes));
  return [
    `${count(found.files.length)} files, ${count(found.bytes)} bytes. Agree at least this in the terms:`,
    `  maxFiles ${found.files.length}, maxBytes ${found.bytes}`,
    `  judgeWithinSec ${sec} (deliverBy to judgeBy)`,
    `  fallbackWithinSec ${sec} (judgeBy to fallbackBy)`,
    'A larger maxBytes needs longer times: run this with the terms file before you sign.',
    'It packs these files. Check that none is private, such as a key:',
    ...found.files.map((f) => `  ${f.path} (${count(f.bytes)} bytes)`),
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

function decimal(text: string): string | undefined {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!m) return undefined;
  const digits = `${m[2]}${m[3] ?? ''}`.replace(/^0+/, '');
  const kept = digits.replace(/0+$/, '');
  return kept === '' ? '0' : `${m[1]}${kept}e${Number(m[4] ?? 0) - (m[3] ?? '').length + digits.length - kept.length}`;
}

function dataOf(path: string): unknown {
  const text = textOf(path);
  const keepNumber = (key: string, value: unknown, context?: { source?: string }) => {
    const source = context?.source;
    if (typeof value === 'number' && (source === undefined || decimal(source) !== decimal(String(value)))) throw new Stop(`${plain(path)}: JSON cannot keep the number ${(source ?? '').slice(0, 40)} at "${plain(key)}" exactly. Write it as a string`);
    return value;
  };
  let data: unknown;
  try {
    data = JSON.parse(text, keepNumber as (key: string, value: unknown) => unknown);
  } catch (e) {
    throw e instanceof Stop ? e : new Stop(`${plain(path)} is not a JSON file`);
  }
  if (hasRepeatedKey(text)) throw new Stop(`${plain(path)} names the same key twice in one object, so one value would be lost: rename or remove one`);
  return data;
}

export interface UploadLink {
  host: string;
  target: string;
  hex: string;
  url: string;
  headers: Record<string, string>;
}

export function uploadLinks(text: string): UploadLink[] {
  return text.split(/\s+/).filter(Boolean).map((line, i) => {
    let u: URL;
    try {
      u = new URL(line);
    } catch {
      throw new Stop(`link ${i + 1} in the links file is not a web address`);
    }
    const [, target, hex] = /^(.*\/)([0-9a-f]{64})$/.exec(`${u.origin}${u.pathname}`) ?? [];
    if (u.protocol !== 'https:' || u.username || u.password || u.hash || !target || !hex) throw new Stop(`link ${i + 1} in the links file must be https, with no login, and its path must end in the name of a piece`);
    const signed = (u.searchParams.get('X-Amz-SignedHeaders') ?? '').split(';');
    const checksum: Record<string, string> = signed.includes('x-amz-checksum-sha256') ? { 'x-amz-checksum-sha256': Buffer.from(hex, 'hex').toString('base64') } : {};
    return { host: u.host, target, hex, url: u.href, headers: { 'content-type': 'application/octet-stream', ...checksum } };
  });
}

async function upload(link: UploadLink, piece: Uint8Array, send: typeof fetch, waitMs: number): Promise<void> {
  let last = 'no answer';
  for (let attempt = 1; attempt <= UPLOAD_TRIES; attempt++) {
    if (attempt > 1) await pause(waitMs * 2 ** (attempt - 2));
    let res: Response;
    try {
      res = await send(link.url, { method: 'PUT', redirect: 'manual', headers: link.headers, body: Uint8Array.from(piece), signal: AbortSignal.timeout(UPLOAD_MS) });
    } catch {
      last = 'no answer';
      continue;
    }
    await res.body?.cancel().catch(() => undefined);
    if (res.ok || res.status === 409 || res.status === 412) return;
    last = `status ${res.status}`;
    if (res.status !== 408 && res.status !== 429 && res.status < 500) throw new Stop(`the store at ${plain(link.host)} refused a piece (${last}). The links may have ended. Ask the store's owner for new ones, then run the same command again: it sends only what is missing`);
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
  sweepParts(out);
  const part = mkdtempSync(partOf(out));
  try {
    mkdirSync(join(part, 'pieces'), { mode: 0o700 });
    const list = await packFiles(found.files, { pieceBytes: PIECE_BYTES, put: async (id, piece) => writeNew(join(part, 'pieces', hexOf(id)), piece) });
    if (!(await sameFiles(found, list))) throw new Stop('a file changed while it was being packed, so nothing was kept. Run this again when nothing writes to the folder');
    writeNew(join(part, 'pieces.txt'), `${[...new Set(list.pieces)].map(hexOf).join('\n')}\n`);
    writeNew(join(part, 'deal.txt'), `${terms.dealHash}\n`);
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

export async function lookBack(terms: FileTerms, text: string, send: typeof fetch, waitMs = 2_000, readMs = ADJUDICATOR_READ_MS): Promise<{ results: Map<string, FilesResult> } | { results: null; why: string; held: number; answered: boolean }> {
  const fetching = new FilesFetch(terms.acceptance.deterministicChecks, text);
  const read = httpsFileStore(send);
  for (let look = 1; ; look++) {
    const step = await fetching.advance(read, { readTimeoutMs: readMs, signal: new AbortController().signal });
    if (step.kind === 'settled') return { results: step.results };
    if (look === LOOKS) return { results: null, held: fetching.taken, answered: step.kind !== 'no-answer', why: step.kind === 'no-answer' ? `a store the terms name does not serve a piece within ${readMs / 1000} s, the time an adjudicator gives it` : step.detail };
    await pause(waitMs);
  }
}

function sentIn(file: string): string[] {
  return kindAt(file) === 'none' ? [] : readFileSync(file, 'utf8').split('\n').filter(Boolean);
}

async function uploadAll(out: string, sentFile: string, list: PackedList, links: readonly UploadLink[], say: (line: string) => void, send: typeof fetch, waitMs: number): Promise<void> {
  const names = [...new Set(list.pieces)].map(hexOf);
  const stores = new Map<string, Map<string, UploadLink>>();
  for (const link of links) stores.set(link.target, (stores.get(link.target) ?? new Map<string, UploadLink>()).set(link.hex, link));
  for (const [target, byName] of stores) {
    const sent = new Set(sentIn(sentFile));
    const due = names.filter((hex) => !sent.has(`${target}${hex}`));
    const host = new URL(target).host;
    const without = due.filter((hex) => !byName.has(hex)).length;
    if (without > 0) throw new Stop(`the links file has no link to ${plain(host)} for ${count(without)} of the pieces still to send. Send the store's owner ${plain(join(out, 'pieces.txt'))} and ask for one link per name`);
    await eachAtOnce(due, async (hex) => {
      let piece: Uint8Array;
      try {
        piece = new Uint8Array(readFileSync(join(out, 'pieces', hex)));
      } catch {
        throw new Stop(`piece ${hex} is gone from ${plain(out)}: pack the files into a new folder`);
      }
      if (sha256(piece) !== `sha256:${hex}`) throw new Stop(`piece ${hex} in ${plain(out)} was changed: pack the files into a new folder`);
      await upload(byName.get(hex)!, piece, send, waitMs);
      appendFileSync(sentFile, `${target}${hex}\n`, { mode: 0o600 });
    });
    say(`Uploaded to ${plain(host)}: ${count(due.length)} pieces now, ${count(names.length)} in all.`);
  }
}

export async function packFolder(o: PackOptions): Promise<0 | 1 | 2> {
  const say = o.say ?? console.log;
  const send = o.fetch ?? fetch;
  const waitMs = o.waitMs ?? 2_000;
  const terms = readFileTerms(o.terms);
  let links = o.links === undefined ? [] : uploadLinks(textOf(o.links));
  if (o.links !== undefined && links.length === 0) throw new Stop(`${plain(o.links)} holds no link`);
  const out = resolve(o.out);
  const found = filesIn(o.folder);
  if (`${realOf(out)}${sep}`.startsWith(`${realOf(resolve(o.folder))}${sep}`)) throw new Stop('the output folder is inside the folder to pack: choose one outside it');
  const problems = fitProblems(found, terms);
  if (problems.length > 0) throw new Stop(`these terms do not fit these files, so nothing was packed or sent: ${problems.map(plain).join('. ')}`);
  const deliverBy = Date.parse(String(terms.timing['deliverBy']));
  if (!((o.now ?? Date.now)() < deliverBy)) throw new Stop(`deliverBy (${plain(String(terms.timing['deliverBy']))}) has passed, so nothing was packed or sent`);

  const deliveryFile = join(out, 'delivery.json');
  const fresh = kindAt(out) === 'none';
  if (fresh) await packInto(out, found, terms, o.data);
  else if (kindAt(out) !== 'folder' || kindAt(deliveryFile) !== 'other' || kindAt(join(out, 'deal.txt')) !== 'other') throw new Stop(`${plain(o.out)} is there already and was not made by this command: choose a new folder`);
  if (textOf(join(out, 'deal.txt')).trim() !== terms.dealHash) throw new Stop(`${plain(o.out)} was packed for other terms, and each deal needs its own key: pack into a new folder`);
  const text = textOf(deliveryFile);
  const list = fileListIn(terms.check, text);
  if (!list.ok) throw new Stop(`${plain(deliveryFile)}: ${plain(list.error)}`);
  if (!fresh && !(await sameFiles(found, list.value))) throw new Stop(`the files in ${plain(o.folder)} are not the ones packed in ${plain(o.out)}: pack them into a new folder`);
  if (!fresh && o.data !== undefined && !isDeepStrictEqual(JSON.parse(text), JSON.parse(JSON.stringify(putList(dataOf(o.data), terms.check.list, list.value))))) {
    throw new Stop(`${plain(deliveryFile)} does not hold what ${plain(o.data)} holds now, so nothing was sent. To use the new data, pack into a new folder. To keep delivery.json as it is, run this without --data`);
  }
  for (const line of leftLines(found)) say(line);
  say(`${fresh ? 'Packed' : 'Already packed'}: ${count(list.value.files.length)} files, ${count(found.bytes)} bytes, in ${count(list.value.pieces.length)} encrypted pieces. ${plain(deliveryFile)} holds the key to them: send it only as the delivery.`);

  const references = o.references ? { references: o.references } : {};
  const before = checkDelivery({ terms: o.terms, file: deliveryFile, ...references });
  if (before.exitCode === 1 || before.preflight.inconclusive.length > 0 || before.needsReference) {
    for (const line of before.lines) say(line);
    say('Nothing was uploaded.');
    return before.exitCode === 1 ? 1 : 2;
  }
  if (o.signLinks) links = uploadLinks(o.signLinks(textOf(join(out, 'pieces.txt'))).join('\n'));
  if (links.length === 0 && fresh) {
    say(`Next: send ${plain(join(out, 'pieces.txt'))} to the owner of the store and ask for one upload link per name. It holds no key. Then run the same command again with --links <links file>. If you upload the files in ${plain(join(out, 'pieces'))} yourself, run it again without --links.`);
    return 2;
  }
  const sentFile = join(out, 'uploaded.txt');
  await uploadAll(out, sentFile, list.value, links, say, send, waitMs);

  const seen = await lookBack(terms, text, send, waitMs, o.readMs ?? ADJUDICATOR_READ_MS);
  if (!seen.results) {
    const unseen = new Set(list.value.pieces.slice(seen.held).map(hexOf));
    if (seen.answered && kindAt(sentFile) !== 'none') writeFileSync(sentFile, sentIn(sentFile).filter((line) => !unseen.has(line.slice(-64))).map((line) => `${line}\n`).join(''));
    say(`Do not deliver yet: ${plain(seen.why)}. The stores are ${terms.check.stores.map(plain).join(' and ')}. Run the same command again: it ${seen.answered ? 'sends the pieces it did not find and looks once more. If that does not help, pack into a new folder: a store that keeps its first copy never takes a better one' : 'looks once more'}.`);
    return 2;
  }
  const checked = checkDelivery({ terms: o.terms, file: deliveryFile, files: seen.results, ...references });
  for (const line of checked.lines) say(line);
  if (checked.exitCode !== 0) return checked.exitCode;
  if ((o.now ?? Date.now)() >= deliverBy) {
    say(`Too late: deliverBy (${plain(String(terms.timing['deliverBy']))}) passed while the files were sent.`);
    return 2;
  }
  say(`Ready. Deliver this file before ${plain(String(terms.timing['deliverBy']))}: ${plain(deliveryFile)}`);
  return 0;
}

export async function main(argv: readonly string[]): Promise<number> {
  const usage = usageOf(command('pack-files', import.meta.url));
  const asked = helpAsked(argv);
  if (asked !== null) {
    (asked === 0 ? console.log : console.error)(usage);
    return asked;
  }
  const args: string[] = [];
  const given = new Map<string, string[]>();
  let bad = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('--')) args.push(a);
    else if (!['--data', '--links', '--reference'].includes(a) || argv[i + 1] === undefined || (a !== '--reference' && given.has(a))) bad = true;
    else given.set(a, [...(given.get(a) ?? []), argv[++i]!]);
  }
  try {
    if (!bad && args[0] === 'plan' && given.size === 0 && (args.length === 2 || args.length === 3)) {
      const found = filesIn(args[1]!);
      for (const line of planLines(found)) console.log(line);
      if (overLimit(found)) return 1;
      if (args[2] === undefined) return 0;
      const problems = fitProblems(found, readFileTerms(args[2]));
      console.log(problems.length === 0 ? 'These terms fit these files.' : `Do not sign these terms: ${problems.map(plain).join('. ')}.`);
      return problems.length === 0 ? 0 : 1;
    }
    if (bad || args.length !== 3) {
      console.error(usage);
      return 2;
    }
    const [data, links, references] = [given.get('--data')?.[0], given.get('--links')?.[0], given.get('--reference')];
    return await packFolder({ terms: args[0]!, folder: args[1]!, out: args[2]!, ...(data === undefined ? {} : { data }), ...(links === undefined ? {} : { links }), ...(references ? { references } : {}) });
  } catch (e) {
    console.error(`${command('pack-files', import.meta.url)}: ${e instanceof Stop || e instanceof UsageError ? e.message : `could not run (${plain(e instanceof Error ? e.message : 'error')})`}`);
    return 2;
  }
}

if (runsHere(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
