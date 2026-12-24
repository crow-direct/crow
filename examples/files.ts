import { told } from './voice.ts';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { FILES_LIMITS } from '@holdback/judgment';
import { plain } from '@holdback/testkit';
import type { Hex } from 'viem';
import { checkDelivery, UsageError } from './check-delivery.ts';
import { count, kindAt, pause, readFileTerms, Stop, textOf, writeNew } from './files-kit.ts';
import { helpAsked } from './help.ts';
import { openFiles } from './open-files.ts';
import { fitProblems, lookBack, overLimit, packFolder, planLines, scanFolder, type FolderFiles, type Refused } from './pack-files.ts';
import { pinnedSeller, signerFor } from './seller-adapter-core.ts';
import { asReceived, stateName, takeIn } from './answers.ts';
import { releaseList, releaseNotice, releasesUrl } from './release.ts';
import { linksFor, main as linksMain, signerIn } from './upload-links.ts';
import { commitmentIdOf } from './verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const ME = 'node files.mjs';
const DEAL_ID = /^0x[0-9a-fA-F]{64}$/;
const READ_MS = 30_000;
const SEEN_MS = 90_000;
const SEEN_EVERY_MS = 2_000;
const OWN_FILE_MAX_BYTES = 4 * 1024 * 1024;
const MB = (bytes: number) => `${(bytes / 1_000_000).toFixed(1)} MB`;

export const USAGE = [
  'files.mjs: sells and buys folders of files, such as photos, video and logs, on Crow. Test network only.',
  '',
  'To sell:',
  `  ${ME} plan <folder> [<deal>]                     what the folder needs, and each file that is refused and why. Sends nothing`,
  `  ${ME} pack <deal> <folder> <output folder>       encrypts the files, uploads them, and checks them as the adjudicator will`,
  '       [--data <work.json>]       the JSON your deal asks for; the file list is added to it',
  '       [--links <links file>]     upload with links from the owner of the store',
  '       [--bucket <https address>] upload to your own S3 or R2 bucket [--region <name>]',
  `  ${ME} deliver <deal> <output folder>             signs the delivery and sends it. A deal takes one delivery`,
  '',
  'To buy:',
  `  ${ME} open <work file> <new folder>              fetches the files you bought and writes them only if every one matches`,
  '       <work file> is the file take.mjs or buy.mjs saved. Run it where they saved it: your copy of the terms is there too',
  '       [--deal <deal, or your key store folder>]  when the work file was moved or renamed',
  '',
  'For the owner of a store:',
  `  ${ME} links <pieces.txt> <https address of the deal's folder in the bucket> [--hours <1 to 168>] [--region <name>] > links.txt`,
  '',
  '<deal> is the deal\'s ID (0x and 64 hex digits), or a file with its terms. With an ID, the terms come from the operators until the deal is final, and are checked against the ID.',
  'Exit 0: done. 1: refused. 2: not finished; the last line says what to do next.',
].join('\n');

export interface Io {
  fetch: typeof fetch;
  env: Record<string, string | undefined>;
  say: (line: string) => void;
  err: (line: string) => void;
  seenMs?: number;
  waitMs?: number;
  readMs?: number;
}

const operatorsIn = (env: Io['env']) => (env['HOLDBACK_OPERATORS'] || 'https://api.crow.direct,https://api2.crow.direct').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);

const unsigned = (doc: J): J => Object.fromEntries(Object.entries(doc as object).filter(([k]) => !['id', 'signatures', 'adjudicatorAcceptance'].includes(k)));

function isTermsOf(id: string, doc: J): boolean {
  try {
    if (doc.prunedTerms !== undefined || doc.privateTerms !== undefined || typeof doc.deliverable !== 'object' || typeof doc.acceptance !== 'object') return false;
    return commitmentIdOf(unsigned(doc)).toLowerCase() === id;
  } catch {
    return false;
  }
}

function* jsonIn(folders: readonly string[]): Generator<J> {
  for (const folder of folders) {
    if (kindAt(folder) !== 'folder') continue;
    for (const name of readdirSync(folder).filter((f) => f.endsWith('.json')).sort()) {
      const path = join(folder, name);
      const at = lstatSync(path);
      if (!at.isFile() || at.size > OWN_FILE_MAX_BYTES) continue;
      let doc: J;
      try {
        doc = JSON.parse(textOf(path));
      } catch {
        continue;
      }
      yield doc;
    }
  }
}

function ownTerms(id: string, folders: readonly string[]): J | undefined {
  for (const doc of jsonIn(folders)) {
    const found = [doc?.checked?.terms, doc?.terms?.signed, doc].find((t) => isTermsOf(id, t));
    if (found) return found;
  }
  return undefined;
}

function beside(folder: string): string[] {
  const at = resolve(folder);
  return [at, at.endsWith('-files') ? at.slice(0, -'-files'.length) : `${at}-files`];
}

function idIn(doc: J): string | undefined {
  const named = String(doc?.commitmentId).toLowerCase();
  if (DEAL_ID.test(named)) return named;
  try {
    return commitmentIdOf(unsigned(doc.checked.terms)).toLowerCase();
  } catch {
    return undefined;
  }
}

async function dealOf(work: string, store: string, io: Io): Promise<string> {
  const ids = [...new Set([...jsonIn([resolve(store)])].map(idIn).filter((id) => id !== undefined))];
  if (ids.length === 0) throw new Stop(`${plain(store)} holds no deal: name the folder you gave take.mjs or buy.mjs as the key store`);
  const hash = sha256(new Uint8Array(readFileSync(work)));
  for (const id of ids) for (const api of operatorsIn(io.env)) if ((await deliveredOn(api, id, io.fetch))?.includes(hash)) return id;
  throw new Stop(`none of the ${count(ids.length)} ${ids.length === 1 ? 'deal' : 'deals'} in ${plain(store)} was delivered with this file, or no operator answered. Use the file your buyer command saved, unchanged, or name its deal with --deal <the deal's ID>`);
}

export async function termsAt(deal: string, io: Io, own: readonly string[] = []): Promise<string> {
  if (!DEAL_ID.test(deal)) {
    if (kindAt(deal) === 'none') throw new Stop(`${plain(deal)} is neither a file nor a deal's ID. Give the ID (0x and 64 hex digits) or the file with the deal's terms`);
    return deal;
  }
  const id = deal.toLowerCase();
  const path = `${id}.terms.json`;
  if (kindAt(path) !== 'none') {
    if (!isTermsOf(id, JSON.parse(textOf(path)))) throw new Stop(`${path} does not hold the terms of that deal: move it away, then run this again`);
    return path;
  }
  const keep = (terms: J, from: string) => {
    writeNew(path, `${JSON.stringify(terms, null, 2)}\n`);
    io.say(`The deal's terms are in ${path}, ${from} and checked against its ID.`);
    return path;
  };
  const mine = ownTerms(id, own);
  if (mine) return keep(mine, 'copied from your own files');
  const why: string[] = [];
  let deleted = false;
  for (const api of operatorsIn(io.env)) {
    try {
      const res = await io.fetch(`${api}/v1/commitments/${id}/terms`, { redirect: 'manual', signal: AbortSignal.timeout(READ_MS) });
      const body = res.ok ? takeIn('GET /v1/commitments/{commitmentId}/terms', (await res.json()) as J) : null;
      if (body && isTermsOf(id, asReceived(body))) return keep(asReceived(body), `read from ${new URL(api).host}`);
      if (body?.prunedTerms !== undefined) deleted = true;
      why.push(`${new URL(api).host} ${res.status === 404 ? 'knows no such deal' : res.ok ? (body?.prunedTerms !== undefined ? 'holds only hashes of its terms' : 'does not show its terms in the open, as for a private deal') : `answered ${res.status}`}`);
    } catch {
      why.push(`${plain(api)} did not answer`);
    }
  }
  if (deleted) throw new Stop(`the terms of deal ${id} could not be read: ${why.join('; ')}. The operators delete the text of the terms once a deal is final, so you need your own copy. take.mjs and buy.mjs keep it in your key store: add --deal <the folder you gave them as the key store>, or give a file with the terms you signed`);
  throw new Stop(`the terms of deal ${id} could not be read: ${why.join('; ')}. Check the ID, or give the file with the terms you signed in its place`);
}

const REFUSED_SHOWN = 50;

export function refusedLines(refused: readonly Refused[]): string[] {
  if (refused.length === 0) return [];
  return [
    `Refused: ${count(refused.length)} ${refused.length === 1 ? 'file' : 'files'}. Nothing can be packed until you fix ${refused.length === 1 ? 'it' : 'them'}:`,
    ...refused.slice(0, REFUSED_SHOWN).map(({ path, why }) => `  ${plain(path)}: ${plain(why)}`),
    ...(refused.length > REFUSED_SHOWN ? [`  and ${count(refused.length - REFUSED_SHOWN)} more`] : []),
  ];
}

export function limitLines(found: Pick<FolderFiles, 'files' | 'bytes'>): string[] {
  const { maxBytes, maxFiles } = FILES_LIMITS;
  const out = [`Size: ${count(found.files.length)} files of at most ${count(maxFiles)}, and ${MB(found.bytes)} of at most ${MB(maxBytes)} (${count(maxBytes)} bytes) in one deal.`];
  if (!overLimit(found)) return out;
  const top = new Map<string, { files: number; bytes: number }>();
  for (const f of found.files) {
    const name = f.path.includes('/') ? `${f.path.split('/')[0]}/` : f.path;
    const t = top.get(name) ?? { files: 0, bytes: 0 };
    top.set(name, { files: t.files + 1, bytes: t.bytes + f.bytes });
  }
  const biggest = [...top].sort(([, a], [, b]) => b.bytes - a.bytes).slice(0, 5);
  const most = [...top].filter(([name]) => name.endsWith('/')).sort(([, a], [, b]) => b.files - a.files)[0];
  out.push('Refused: the folder is too large for one deal. Its largest parts:', ...biggest.map(([name, t]) => `  ${plain(name)}${name.endsWith('/') ? ` ${count(t.files)} files,` : ''} ${MB(t.bytes)}`));
  const huge = found.files.filter((f) => f.bytes > maxBytes);
  if (huge.length > 0) out.push(`To fix the size: cut ${huge.slice(0, 5).map((f) => plain(f.path)).join(', ')}${huge.length > 5 ? ` and ${huge.length - 5} more` : ''} into parts of at most ${MB(maxBytes)}, and sell them in more than one deal.`);
  else if (found.bytes > maxBytes) out.push(`To fix the size: split the folder into ${Math.ceil(found.bytes / maxBytes)} or more deals.`);
  if (found.files.length > maxFiles && most) out.push(`To fix the count: put many small files in one archive, for example: tar -cf ${plain(most[0].slice(0, -1))}.tar ${plain(most[0].slice(0, -1))}, then move the folder ${plain(most[0])} away.`);
  return out;
}

async function plan(folder: string, deal: string | undefined, io: Io): Promise<number> {
  const found = scanFolder(folder);
  if (found.files.length === 0 && found.refused.length === 0) throw new Stop(`${plain(folder)} holds no file to pack`);
  for (const line of [...limitLines(found), ...refusedLines(found.refused)]) io.say(line);
  if (found.refused.length > 0 || overLimit(found)) return 1;
  for (const line of planLines(found).slice(1)) io.say(line);
  if (deal === undefined) return 0;
  const problems = fitProblems(found, readFileTerms(await termsAt(deal, io)));
  io.say(problems.length === 0 ? 'These terms fit these files.' : `These terms do not fit these files: ${problems.map(plain).join('. ')}.`);
  return problems.length === 0 ? 0 : 1;
}

async function deliver(deal: string, packed: string, io: Io): Promise<number> {
  const path = await termsAt(deal, io);
  const terms = readFileTerms(path);
  const file = join(packed, 'delivery.json');
  if (kindAt(file) !== 'other') throw new Stop(`${plain(packed)} holds no delivery.json: name the output folder of "${ME} pack"`);
  if (kindAt(join(packed, 'deal.txt')) !== 'other' || textOf(join(packed, 'deal.txt')).trim() !== terms.dealHash) throw new Stop(`${plain(packed)} was packed for other terms: pack the files for this deal into a new folder`);
  const key = io.env['HOLDBACK_KEY'];
  if (!key) throw new Stop('set HOLDBACK_KEY in the environment to the key that signed the offer. Nothing was sent');
  const bytes = new Uint8Array(readFileSync(file));
  const seen = await lookBack(terms, textOf(file), io.fetch, io.waitMs, io.readMs);
  if (!seen.results) throw new Stop(`nothing was delivered: ${plain(seen.why)}. Run "${ME} pack" again with the same folders: it sends what is missing`);
  const checked = checkDelivery({ terms: path, file, files: seen.results });
  if (checked.exitCode !== 0) {
    for (const line of checked.lines) io.say(line);
    io.say('Nothing was delivered.');
    return checked.exitCode;
  }
  const operators = operatorsIn(io.env);
  const plainTerms = unsigned(JSON.parse(textOf(path)));
  const { pin } = await pinnedSeller(operators, key);
  const signer = signerFor(key as Hex, operators, pin, plainTerms);
  const id = commitmentIdOf(plainTerms);
  const work = sha256(bytes);
  const shownBy = async () => Promise.all(operators.map(async (api) => (await deliveredOn(api, id, io.fetch))?.includes(work) ?? false));
  const all = (shown: boolean[]) => shown.every(Boolean);
  const done = () => (io.say(`Delivered. Every operator you named shows it. The adjudicator fetches the files and decides before ${plain(String(terms.timing['judgeBy']))}. Keep the files in the store until the buyer has them.`), 0);
  if (all(await shownBy())) return (io.say('This same delivery was made already, and every operator you named shows it. Nothing was sent.'), 0);
  const now = await signer.trusted<string>(`/v1/commitments/${id}`, (x) => String(x.escrowState));
  if (now !== 'Held') throw new Stop(`the deal is ${stateName(now)}, and a deal takes one delivery, while it is Held: ${['Offered', 'AcceptedByAdjudicator', 'Agreed'].includes(now) ? 'the buyer has not paid yet, so wait and run this again' : 'there is nothing to deliver now'}. Nothing was sent`);
  const { prepared, intent } = await signer.prepareDelivery(plainTerms, bytes);
  const { path: to, body } = await signer.sign(prepared, intent);
  const said: string[] = [];
  let shown: boolean[] = [];
  for (const api of operators) {
    said.push(`${plain(new URL(api).host)} ${await signer.call('POST', to, body, api).then(() => 'took it', (e: Error) => `answered: ${plain(e.message).slice(0, 200)}`)}`);
    for (const end = Date.now() + (io.seenMs ?? SEEN_MS); !all((shown = await shownBy())) && Date.now() < end; ) await pause(Math.min(SEEN_EVERY_MS, io.seenMs ?? SEEN_MS));
    if (all(shown)) return done();
  }
  throw new Stop(`sent, but not every operator shows the delivery: ${operators.map((api, i) => `${plain(new URL(api).host)} ${shown[i] ? 'shows it' : 'does not'}`).join(', ')} (${said.join('; ')}). Run the same command again in a minute: it looks first, and the deal takes one delivery only`);
}

const sha256 = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

async function deliveredOn(api: string, id: string, send: typeof fetch): Promise<string[] | undefined> {
  try {
    const res = await send(`${api}/v1/commitments/${id}/events?limit=200`, { redirect: 'manual', signal: AbortSignal.timeout(READ_MS) });
    if (!res.ok) return undefined;
    const items = ((await res.json()) as J).items as J[];
    return items.filter((e) => e.type === 'delivery.submitted').map((e) => String(e.payload?.plaintextSha256));
  } catch {
    return undefined;
  }
}

async function open(work: string, folder: string, given: string | undefined, io: Io): Promise<number> {
  const store = given !== undefined && kindAt(given) === 'folder' ? given : undefined;
  const named = (store === undefined ? given : undefined) ?? /^(0x[0-9a-f]{64})\.work/.exec(basename(work))?.[1];
  if (named === undefined && store === undefined) throw new Stop(`the name of ${plain(work)} does not start with a deal's ID: add --deal <your key store folder, the deal's ID, or the file with its terms>`);
  if (kindAt(work) === 'none') throw new Stop(`${plain(work)} is not there. It is the file your buyer command saved after the payment: its last line names it`);
  const id = named ?? (await dealOf(work, store!, io));
  const path = await termsAt(id, io, [...(store === undefined ? [] : beside(store)), ...beside(dirname(work))]);
  const deal = commitmentIdOf(unsigned(JSON.parse(textOf(path))));
  const recorded = (await Promise.all(operatorsIn(io.env).map((api) => deliveredOn(api, deal, io.fetch)))).filter((x) => x !== undefined && x.length > 0).flat();
  if (recorded.length === 0) io.say('No operator you named shows the delivery of this deal, so the work file was not compared with it.');
  else if (!recorded.includes(sha256(new Uint8Array(readFileSync(work))))) {
    io.say(`${plain(work)} is not the file that was delivered in this deal: its SHA-256 differs from the one the operators recorded. Use the file your buyer command saved, unchanged. No file was written.`);
    return 1;
  }
  return openFiles({ terms: path, delivery: work, folder, fetch: io.fetch, say: io.say, ...(io.waitMs === undefined ? {} : { waitMs: io.waitMs }) });
}

export function parse(argv: readonly string[], options: readonly string[], repeat: readonly string[] = []): { args: string[]; given: Map<string, string[]> } | null {
  const args: string[] = [];
  const given = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('--')) args.push(a);
    else if (!options.includes(a) || argv[i + 1] === undefined || (given.has(a) && !repeat.includes(a))) return null;
    else given.set(a, [...(given.get(a) ?? []), argv[++i]!]);
  }
  return { args, given };
}

async function pack([deal, folder, out]: string[], given: Map<string, string[]>, io: Io): Promise<number> {
  const [data, links, bucket, region] = ['--data', '--links', '--bucket', '--region'].map((name) => given.get(name)?.[0]);
  if (links !== undefined && bucket !== undefined) throw new Stop('give --links or --bucket, not both: --links is for a store another party owns, and --bucket for your own');
  const signer = bucket === undefined ? undefined : signerIn(io.env, '24', region);
  const found = scanFolder(folder!);
  if (found.refused.length > 0) {
    for (const line of refusedLines(found.refused)) io.say(line);
    return 1;
  }
  const code = await packFolder({
    terms: await termsAt(deal!, io), folder: folder!, out: out!, fetch: io.fetch, say: io.say,
    ...(data === undefined ? {} : { data }), ...(links === undefined ? {} : { links }),
    ...(signer ? { signLinks: (names: string) => linksFor(names, bucket!, signer) } : {}),
    ...(given.has('--reference') ? { references: given.get('--reference')! } : {}),
    ...(io.waitMs === undefined ? {} : { waitMs: io.waitMs }), ...(io.readMs === undefined ? {} : { readMs: io.readMs }),
  });
  if (code === 2 && links === undefined && bucket === undefined && kindAt(join(out!, 'uploaded.txt')) === 'none') io.say(`If the bucket is your own, run the same command again with --bucket <the https address of the deal's folder in it> instead.`);
  if (code === 0) io.say(`Next: ${ME} deliver ${plain(deal!)} ${plain(out!)}`);
  return code;
}

const listIn = (io: Io) => releaseList(releasesUrl(operatorsIn(io.env), io.env['CROW_RELEASES_URL']));

async function withDeliverNotice(io: Io, run: (to: Io) => Promise<number>): Promise<number> {
  const list = listIn(io), closing: string[] = [];
  try {
    return await run({ ...io, say: (line) => void closing.push(line) });
  } finally {
    const line = await releaseNotice(list, () => false);
    if (line) io.err(line);
    closing.forEach(io.say);
  }
}

async function withOpenNotice(io: Io, run: () => Promise<number>): Promise<number> {
  const list = listIn(io);
  const dated = await releaseNotice(list, () => false);
  if (dated) io.err(dated);
  const code = await run();
  const newer = dated === null && code === 0 ? await releaseNotice(list, () => true) : null;
  if (newer) io.err(newer);
  return code;
}

export async function main(argv: readonly string[], io: Io = { fetch, env: process.env, say: console.log, err: console.error }): Promise<number> {
  const asked = helpAsked(argv);
  if (asked !== null) {
    (asked === 0 ? io.say : io.err)(USAGE);
    return asked;
  }
  const [name, ...rest] = argv;
  try {
    if (name === 'links') return linksMain(rest, io.env);
    const p = name === 'pack' ? parse(rest, ['--data', '--links', '--bucket', '--region', '--reference'], ['--reference']) : parse(rest, name === 'open' ? ['--deal'] : []);
    const n = p?.args.length;
    if (p && name === 'plan' && (n === 1 || n === 2)) return await plan(p.args[0]!, p.args[1], io);
    if (p && name === 'pack' && n === 3) return await pack(p.args, p.given, io);
    if (p && name === 'deliver' && n === 2) return await withDeliverNotice(io, (to) => deliver(p.args[0]!, p.args[1]!, to));
    if (p && name === 'open' && n === 2) return await withOpenNotice(io, () => open(p.args[0]!, p.args[1]!, p.given.get('--deal')?.[0], io));
    io.err(USAGE);
    return 2;
  } catch (e) {
    io.err(`files.mjs ${name}: ${e instanceof Stop || e instanceof UsageError ? e.message : `could not finish: ${told(e)}`}`);
    return 2;
  }
}
