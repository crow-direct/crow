import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { theirWords, withWords, wordsIn } from '../../examples/answers.ts';
import { told } from '../../examples/voice.ts';
import { plain } from '../../examples/goal-kit.ts';
import { releaseList, releaseNotice, releasesUrl } from '../../examples/release.ts';
import {
  draftTerms, fileFor, judgeLists, judgeOf, OUTSIDE_FACTS_ADVICE, outsideFacts, parseVerdictTerms, postTerms, postWork, preflightDelivery, readVerdicts, readVerdictTerms, Refused, sendTo, sha256, Side, signTermsAs, validateRubric, verdictTermsId, verifyVerdictTerms,
  type AcceptanceSpec, type Judge, type Send, type SignedVerdictFile, type VerdictTerms,
} from '../../examples/signed-verdict.ts';
import { checkFile, EXIT, main as checkMain } from './check.ts';
import { ALONE_NOTE, madeAlone, mark, row } from './show.ts';

const ME = 'node verdict.mjs';
const LIVE_API = 'https://api.crow.direct';
const KEYS = 'verdict-keys';
const REQUEST = 'request.json';
const FORMATS = ['text/markdown', 'text/plain', 'text/csv', 'application/json'] as const;
const MAX_JSON_BYTES = 4 * 1024 * 1024;

export const USAGE = [
  'verdict.mjs: asks judges whether one file meets terms that two people signed. No money is held, and nobody is made to pay.',
  'This is a test service. The companies that run the judges\' models read the terms and the file.',
  '',
  'Start:',
  `  ${ME} start                                    writes ${REQUEST}: what the file must be. Edit it first`,
  `  ${ME} file <${REQUEST}> <file>              says whether the file can be judged. Signs and sends nothing`,
  '',
  'Two people, each with their own key. The buyer asked for the file. The seller made it:',
  `  1. buyer   ${ME} card                         makes your key, and buyer.card.json to send to the seller`,
  `  2. seller  ${ME} offer <${REQUEST}> <file> --buyer buyer.card.json     checks the file and signs terms.json. Send it to the buyer`,
  `  3. buyer   ${ME} sign terms.json              shows the terms, and signs them. Send terms.json back`,
  `  4. seller  ${ME} send terms.json <file>       sends the file to the judges and saves the verdict`,
  `  5. buyer   ${ME} read terms.json <file>       reads the same verdict, checks that your copy of the file is the one judged, and saves it`,
  '',
  'One person trying it alone, with both keys:',
  `  ${ME} alone <${REQUEST}> <file>`,
  '',
  'Anyone, offline:',
  `  ${ME} check <verdict file> [--work <file>] [--judge <address>]`,
  '',
  'offer, sign, send and alone show what they will do and stop. Add --yes to go on.',
  'Exit 0: a verified verdict, ACCEPTED or REJECTED (REJECTED is a valid verdict), or a step done. 1: could not verify: do not rely on it. 2: not finished, or NOT SETTLED with an attempt left: run the command on the last line, at the time it gives. 3: stopped for your yes. 4: refused, or NOT SETTLED with no attempt left: running it again unchanged will not help; read why.',
].join('\n');

export const SAMPLE_REQUEST = {
  work: 'Say here what the file must be, so that a reader who sees only this text and the file can judge it. Example: a written summary of the meeting notes below, at most one page. The notes: <paste them here>',
  format: 'text/markdown',
  criteria: [
    { weight: 60, text: 'Say here one thing the judges score. Example: the summary names every decision in the notes.' },
    { weight: 40, text: 'Say here another. Example: the summary claims nothing the notes do not say.' },
  ],
  passMark: 300,
  checks: [{ id: 'no-hidden-text', type: 'hidden_characters_max', required: true, max: { total: 0 } }],
  attempts: 3,
  hours: 72,
};

class Stop extends Error {
  readonly code: number;
  readonly next: string | undefined;
  constructor(message: string, code: number = EXIT.refused, next?: string) {
    super(message);
    this.code = code;
    this.next = next;
  }
}

interface Trace {
  argv: readonly string[];
  attempt?: number;
  attempts?: number;
  workBy?: string;
  retryAfterSec?: number;
  posting?: 'terms' | 'work';
  detail?: string;
}
let trace: Trace = { argv: [] };

const ANCHORS = { '0': 'Not met', '2': 'Partly met', '4': 'Fully met' };
const MAX_WORK_CHARS = 4000;
const JOINED = String.raw`[\p{Script=Arabic}\p{Script=Syriac}\p{Script=Nko}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}\p{Script=Khmer}\p{Script=Myanmar}\p{Script=Tibetan}]`;
const NEEDED = new RegExp(
  [
    String.raw`(?<=${JOINED})[\u200c\u200d](?!\p{Default_Ignorable_Code_Point})`,
    String.raw`(?<=\p{Script=Mongolian})[\u180b-\u180d\u180f](?!\p{Default_Ignorable_Code_Point})`,
    String.raw`(?<=\p{Extended_Pictographic})[\ufe0e\ufe0f](?!\p{Variation_Selector})|(?<=[0-9#*])\ufe0f(?=\u20e3)`,
    String.raw`(?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}]\ufe0f?)\u200d(?=\p{Extended_Pictographic})`,
    String.raw`[\u0600-\u0605\u06dd\u070f\u0890\u0891\u08e2\r\n\t]`,
  ].join('|'),
  'gu',
);
const NOT_SHOWN = /[\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\u2800]/u;
function notShown(text: string): string | undefined {
  const found = NOT_SHOWN.exec(text.replace(NEEDED, ' '))?.[0];
  return found && `U+${found.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;
}

function firstDifference(a: unknown, b: unknown, at = ''): string | undefined {
  if (isDeepStrictEqual(a, b)) return undefined;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return at;
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const found = firstDifference((a as Json)[k], (b as Json)[k], at ? `${at}.${k}` : k);
    if (found !== undefined) return found;
  }
  return at;
}

function hiddenText(v: unknown, at = ''): string | undefined {
  if (typeof v === 'string') {
    const char = notShown(v);
    return char && `"${plain(at, 120)}" holds a character a screen does not show (${char})`;
  }
  if (typeof v !== 'object' || v === null) return undefined;
  for (const [k, x] of Object.entries(v)) {
    const found = hiddenText(k, at) ?? hiddenText(x, at ? `${at}.${k}` : k);
    if (found !== undefined) return found;
  }
  return undefined;
}

export function unshown(t: VerdictTerms, alone: boolean): string | undefined {
  const { deliverable: d, acceptance: a } = t;
  const own = {
    deliverable: { kind: 'document', description: d.description, format: d.format, salt: d.salt, ...(alone ? { notes: ALONE_NOTE } : {}) },
    acceptance: { deterministicChecks: a.deterministicChecks, rubric: { passThreshold: a.rubric.passThreshold, criteria: a.rubric.criteria.map((c, i) => ({ id: `c${i + 1}`, description: c.description, weight: c.weight, anchors: ANCHORS })) }, salt: a.salt },
  };
  const other = firstDifference({ deliverable: d, acceptance: a }, own);
  if (other !== undefined) return `"${plain(other, 120)}" is not as this tool writes it`;
  const hidden = hiddenText({ deliverable: d, acceptance: a });
  return hidden;
}

export interface Io {
  send: Send;
  api: string;
  releases?: string | null;
  say: (line: string) => void;
  now?: () => number;
  everyMs?: number;
  forMs?: number;
}

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const count = (n: number) => n.toLocaleString('en-US');

function bytesAt(path: string, max?: number): Uint8Array {
  if (!existsSync(path)) throw new Stop(`${plain(path)} is not there`);
  if (!statSync(path).isFile()) throw new Stop(`${plain(path)} is a folder. The judges take one file: name that file`);
  if (max !== undefined && statSync(path).size > max) throw new Stop(`${plain(path)} is larger than ${count(max)} bytes`);
  return new Uint8Array(readFileSync(path));
}

function jsonAt(path: string): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytesAt(path, MAX_JSON_BYTES)));
  } catch (e) {
    throw e instanceof Stop ? e : new Stop(`${plain(path)} is not a JSON file. Check its commas and quotes`);
  }
}

const suffix = Math.random().toString(36).slice(2, 10);
const part = (path: string) => `${path}.${suffix}.part`;

function save(path: string, value: unknown, mode = 0o644): void {
  writeFileSync(part(path), `${JSON.stringify(value, null, 2)}\n`, { flag: 'w', mode });
  try {
    linkSync(part(path), path);
  } finally {
    unlinkSync(part(path));
  }
}

function replace(path: string, value: unknown): void {
  writeFileSync(part(path), `${JSON.stringify(value, null, 2)}\n`, { flag: 'w' });
  renameSync(part(path), path);
}

export interface Request {
  description: string;
  format: (typeof FORMATS)[number];
  acceptance: AcceptanceSpec;
  attempts: number;
  minutes: number;
}

export function requestFrom(v: unknown): Request {
  const bad = (why: string): never => {
    throw new Stop(`the request cannot be used: ${why}. "${ME} start" writes an example`);
  };
  if (!isRecord(v)) return bad('it is not a JSON object');
  const unknown = Object.keys(v).filter((k) => !Object.hasOwn(SAMPLE_REQUEST, k));
  if (unknown.length) return bad(`it has a field this tool does not know, "${plain(unknown[0], 60)}"`);
  const { work, format, criteria, passMark, checks = [], attempts = 1, hours = SAMPLE_REQUEST.hours } = v;
  if (typeof work !== 'string' || work.trim() === '') return bad('"work" must say what the file must be');
  if (work.length > MAX_WORK_CHARS) return bad(`"work" has ${count(work.length)} characters, and the judges take at most ${count(MAX_WORK_CHARS)}`);
  const hidden = hiddenText(v);
  if (hidden !== undefined) return bad(`${hidden}, so the other person could not see all they sign. Remove it`);
  if (work === SAMPLE_REQUEST.work) return bad('it still holds the example text: write what the file must be in "work"');
  if (!FORMATS.includes(format as never)) return bad(`"format" must be one of ${FORMATS.join(', ')}. The judges read text only, so no photo, video, PDF or archive`);
  if (!Array.isArray(criteria) || !criteria.every((c) => isRecord(c) && typeof c['text'] === 'string' && c['text'].trim() !== '' && Number.isInteger(c['weight']))) return bad('"criteria" must be a list of {"weight": <whole number>, "text": "<what the judges score>"}');
  if (criteria.some((c) => SAMPLE_REQUEST.criteria.some((s) => s.text === c.text))) return bad('"criteria" still holds the example text');
  if (!Array.isArray(checks) || !checks.every(isRecord)) return bad('"checks" must be a list');
  if (criteria.length === 0 && checks.length === 0) return bad('it has no criteria and no checks, so there is nothing to judge');
  const second = checks.find((c) => c['type'] === 'files_present' || c['type'] === 'reference_row_match_min');
  if (second) return bad(`the check "${plain(second['id'], 60)}" (${plain(second['type'], 60)}) needs a second file, and a signed verdict takes one file`);
  if (!Number.isInteger(attempts) || (attempts as number) < 1) return bad('"attempts" must be a whole number, 1 or more');
  if (!Number.isInteger(hours) || (hours as number) < 1) return bad('"hours" must be a whole number, 1 or more');
  const rubric = {
    passThreshold: criteria.length === 0 ? 0 : (passMark as number),
    criteria: criteria.map((c, i) => ({ id: `c${i + 1}`, description: c.text as string, weight: c.weight as number, anchors: ANCHORS })),
  };
  const fault = validateRubric(rubric);
  if (fault) return bad(fault.startsWith('passThreshold') ? '"passMark" must be a whole number from 0 to 400, in hundredths: 300 is 3.00 of 4' : fault);
  return { description: work, format: format as Request['format'], acceptance: { deterministicChecks: checks, rubric } as unknown as AcceptanceSpec, attempts: attempts as number, minutes: (hours as number) * 60 };
}

export interface FileResult {
  ok: boolean;
  lines: string[];
}

export function fileResult(work: Uint8Array, r: Pick<Request, 'format' | 'acceptance'>, maxWorkBytes: number): FileResult {
  const refused = (why: string): FileResult => ({ ok: false, lines: [...row('Refused', why)] });
  if (work.length === 0) return refused('the file is empty.');
  if (work.length > maxWorkBytes) return refused(`the file is ${count(work.length)} bytes, and the judges take one file of at most ${count(maxWorkBytes)} bytes. Shorten it, or judge one part of it.`);
  const pre = preflightDelivery({ plaintext: work, mime: r.format, format: r.format, acceptance: r.acceptance });
  if (pre.refused) return refused(`the file does not read as ${r.format}: ${plain(pre.refused.detail, 200)}. The judges read text only, so no photo, video, PDF or archive.`);
  const failed = pre.deterministic.filter((c) => !c.passed);
  const lines = [...row('File', `${count(work.length)} bytes of at most ${count(maxWorkBytes)}, ${r.format}. It can be judged`)];
  for (const c of pre.deterministic) lines.push(...row('Check', `${plain(c.checkId, 60)} ${c.passed ? 'passes' : `FAILS${c.detail === undefined ? '' : `: ${plain(c.detail, 200)}`}`}`));
  if (failed.some((c) => c.required)) lines.push(...row('Warning', 'a required check fails, so the verdict will be REJECTED before any judge reads the file. Fix the file first, unless you want to see that.'));
  if (pre.panelRead) lines.push(...row('Warning', `the judges read at most ${count(pre.panelRead.maxChars)} characters, and this file has ${count(pre.panelRead.chars)}. They will see a sample of it, so the verdict may be NOT SETTLED.`));
  return { ok: true, lines };
}

const VENDOR: Record<string, string> = { claude: 'Anthropic', gemini: 'Google', deepseek: 'DeepSeek', gpt: 'OpenAI', qwen: 'Alibaba' };
export function noticeLines(judge: Pick<Judge, 'registryHash' | 'judges'>): string[] {
  const active = judgeLists().find((l) => l.hash === judge.registryHash)?.active ?? [];
  const makers = [...new Set(active.map((j) => VENDOR[j.family] ?? plain(j.family, 40)))];
  return [
    '',
    'READ THIS FIRST',
    ...row('Test service', 'do not rely on its verdict for a real decision.'),
    ...(judge.judges === 'scripted'
      ? row('Stand-ins', 'this service runs no model: its judges are stand-ins for a rehearsal.')
      : row('Who reads it', `the judges are AI models${makers.length ? ` made by ${makers.join(', ')}` : ''}. The companies that run them read the terms and the file. Send nothing private or secret, and nobody's personal data.`)),
    ...row('Money', 'none. Nothing is held, and nobody is made to pay.'),
  ];
}

function termsLines(t: VerdictTerms, final = true): string[] {
  const { rubric, deterministicChecks } = t.acceptance;
  const facts = outsideFacts({ description: t.deliverable.description, acceptance: t.acceptance as never });
  return [
    '',
    'THE TERMS',
    ...t.deliverable.description.split('\n').flatMap((l, i) => row(i ? '' : 'The file', l, Infinity)),
    ...row('Format', `${t.deliverable.kind}, ${t.deliverable.format}`),
    ...(deterministicChecks.length ? deterministicChecks.flatMap((c, i) => row(i ? '' : 'Checks', JSON.stringify(c), Infinity)) : row('Checks', 'none')),
    ...rubric.criteria.flatMap((c, i) => row(i ? '' : 'Judges score', `weight ${c.weight}: ${c.description}`, Infinity)),
    ...(rubric.criteria.length ? row('Scores', Object.entries(ANCHORS).map(([n, what]) => `${n} is "${what}"`).join(', ')) : []),
    ...(rubric.criteria.length ? row('Pass mark', mark(rubric.passThreshold)) : row('Judges', 'none run: the checks decide')),
    ...row('Attempts', `${t.attempts}, until ${t.workBy}`),
    ...row('Judge', t.adjudicator),
    ...row('Buyer', t.buyer),
    ...row('Seller', t.seller),
    ...(!final ? [] : row('Signed too', `the judge's rules ${t.policyHash} and list of models ${t.registryHash}; the keys the verdict is sealed to, ${t.buyerEncryptionPublicKey} (buyer) and ${t.sellerEncryptionPublicKey} (seller); and the random numbers ${t.nonce}, ${t.deliverable.salt} and ${t.acceptance.salt}`)),
    ...(t.deliverable.notes === undefined ? [] : row('Note', t.deliverable.notes)),
    ...facts.flatMap((f) => row('Warning', `${f.where}: ${f.why}.`)),
    ...(facts.length ? row('', OUTSIDE_FACTS_ADVICE) : []),
  ];
}

type Role = 'buyer' | 'seller';
interface Held {
  role: Role;
  side: Side;
}

function heldKeys(): Held[] {
  if (!existsSync(KEYS)) return [];
  if (!lstatSync(KEYS).isDirectory()) throw new Stop(`${KEYS} is a link or a file, not the folder this tool keeps keys in: move it away`);
  return readdirSync(KEYS).filter((f) => /^(buyer|seller)\.json$/.test(f)).map((f) => {
    const k = jsonAt(join(KEYS, f)) as { key?: unknown; encryptionSecretKey?: unknown };
    if (!/^0x[0-9a-f]{64}$/.test(String(k.key)) || typeof k.encryptionSecretKey !== 'string') throw new Stop(`${join(KEYS, f)} does not hold a key this tool made: move it away`);
    return { role: f.slice(0, -5) as Role, side: new Side(k.key as `0x${string}`, new Uint8Array(Buffer.from(k.encryptionSecretKey, 'base64url'))) };
  });
}

function keyFor(role: Role): Side {
  const held = heldKeys().find((h) => h.role === role);
  if (held) return held.side;
  mkdirSync(KEYS, { recursive: true, mode: 0o700 });
  chmodSync(KEYS, 0o700);
  const side = new Side();
  save(join(KEYS, `${role}.json`), { key: side.key, encryptionSecretKey: Buffer.from(side.secretKey).toString('base64url') }, 0o600);
  return side;
}

const ALONE = 'ONE PERSON, BOTH KEYS. You are trying it alone, so the verdict shows what the judges said. It does not show that two people agreed.';
const PAIR = (role: Role) => `TWO PEOPLE. You are the ${role}, and you hold the ${role}'s key only. The other person holds theirs.`;
const modeLine = (t: VerdictTerms, role: Role) => {
  const mine = new Set(heldKeys().map((h) => h.side.address));
  return madeAlone({ terms: t }) === true || (mine.has(t.buyer) && mine.has(t.seller)) ? ALONE : PAIR(role);
};

interface TermsFile {
  format: 'verdict-terms-1';
  terms: VerdictTerms;
  signatures: { seller: `0x${string}`; buyer?: `0x${string}` };
}

async function termsFileAt(path: string, needs: 'seller' | 'both'): Promise<TermsFile> {
  const f = jsonAt(path);
  if (!isRecord(f) || f['format'] !== 'verdict-terms-1' || !isRecord(f['signatures'])) throw new Stop(`${plain(path)} is not a terms file this tool made`);
  const read = (needs === 'seller' ? parseVerdictTerms : readVerdictTerms)(f['terms']);
  if (!read.ok) throw new Stop(`${plain(path)} holds terms that cannot be used: ${plain(read.error.detail, 300)}`);
  const signatures = f['signatures'] as TermsFile['signatures'];
  if (!(await verifyVerdictTerms(read.value, signatures.seller, 'seller'))) throw new Stop(`${plain(path)} was changed after the seller signed it, or the seller did not sign it: ask for a new one`);
  if (needs === 'both' && signatures.buyer === undefined) throw new Stop(`the buyer has not signed ${plain(path)} yet. Send it to the buyer, who runs "${ME} sign ${plain(path)}" and sends it back`);
  if (signatures.buyer !== undefined && !(await verifyVerdictTerms(read.value, signatures.buyer, 'buyer'))) throw new Stop(`the buyer's signature in ${plain(path)} is not for these terms: ask the buyer to sign again`);
  return { format: 'verdict-terms-1', terms: read.value, signatures };
}

async function service(io: Io): Promise<{ judge: Judge; now: number }> {
  let found: Awaited<ReturnType<typeof judgeOf>>;
  try {
    found = await judgeOf(io.send);
  } catch (e) {
    throw e instanceof Refused ? e : new Stop(`${plain(io.api)} did not answer. Check your connection, then run the same command again. Nothing was sent`, EXIT.again, same());
  }
  if (!found) throw new Stop(`${plain(io.api)} offers no signed verdicts now. Nothing was sent`);
  return found;
}

function judgesUp(judge: Judge, acceptance: Pick<AcceptanceSpec, 'rubric'>): void {
  if (judge.judges === 'unavailable' && acceptance.rubric.criteria.length > 0) throw new Stop('the service says its judges are unavailable now (signedVerdicts.judges is "unavailable"), so it judges no file that needs a panel. Nothing was signed or sent. Terms with checks only, and no criteria, need no judge');
}

function mustBeCurrent(t: VerdictTerms, judge: Judge, now: number): void {
  judgesUp(judge, t.acceptance);
  if (t.adjudicator !== judge.adjudicator) throw new Stop(`these terms name the judge ${t.adjudicator}, and the service's judge is ${judge.adjudicator}: do not go on unless you expected another judge`);
  if (t.policyHash !== judge.policyHash || t.registryHash !== judge.registryHash) throw new Stop(`the service changed its judges since these terms were made, so it would refuse them: the seller runs "${ME} offer" again`);
  if (!(now < Date.parse(t.workBy))) throw new Stop(`these terms ended at ${t.workBy}: the seller runs "${ME} offer" again`);
}

const all = (io: Io, lines: readonly string[]) => lines.forEach((l) => io.say(l));
const quoted = (argv: readonly string[]) => `${ME} ${argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ')}`;
const again = (argv: readonly string[]) => `${quoted(argv.filter((a) => a !== '--yes'))} --yes`;
const typed = () => trace.argv.filter((x) => x !== '--yes');
const termsPath = () => (typed()[0] === 'send' || typed()[0] === 'read' ? (typed()[1] ?? 'terms.json') : 'terms.json');
const same = () => {
  const [name, , file] = typed();
  return name === 'alone' && file !== undefined && existsSync('terms.json') ? quoted(['send', 'terms.json', file, '--yes']) : quoted(trace.argv);
};
function readCommand(): string {
  const [name, , b] = trace.argv.filter((x) => x !== '--yes');
  return name === 'read' ? same() : quoted(['read', termsPath(), ...(b ? [b] : [])]);
}
const sendCommand = () => quoted(['send', termsPath(), typed()[2] ?? '<the file>', '--yes']);

function stopForYes(io: Io, argv: readonly string[], what: string): number {
  io.say('');
  io.say(`Stopped. Nothing was signed or sent. ${what}`);
  io.say(`   ${again(argv)}`);
  return 3;
}

async function draft(request: string, path: string, buyerOf: () => Pick<Side, 'address' | 'encryptionPublicKey'>, sellerOf: () => Side, io: Io, notes?: string) {
  const r = requestFrom(jsonAt(request));
  const { judge, now } = await service(io);
  judgesUp(judge, r.acceptance);
  if (r.attempts > judge.maxAttempts) throw new Stop(`the request asks for ${r.attempts} attempts, and the service takes at most ${judge.maxAttempts}: lower "attempts"`);
  const work = bytesAt(path);
  const file = fileResult(work, r, judge.maxWorkBytes);
  return { r, judge, work, file, make: () => {
    const drafted = draftTerms({ buyer: buyerOf() as Side, seller: sellerOf(), judge, now, attempts: r.attempts, minutes: r.minutes, deliverable: { kind: 'document', description: r.description, format: r.format, ...(notes === undefined ? {} : { notes }) }, acceptance: r.acceptance });
    const read = parseVerdictTerms(drafted);
    if (!read.ok) throw new Stop(`the request cannot be used: ${plain(read.error.detail, 300)}`);
    return drafted;
  } };
}

function saveNew(name: string, value: unknown): string {
  for (let n = 1; ; n++) {
    const path = n === 1 ? `${name}.json` : `${name}-${n}.json`;
    if (!existsSync(path)) return (save(path, value), path);
    if (lstatSync(path).isFile() && readFileSync(path, 'utf8') === `${JSON.stringify(value, null, 2)}\n`) return path;
  }
}

const sentFile = (termsId: string) => join(KEYS, `sent-${termsId.slice(2, 10)}.json`);
interface Sent {
  format: 'verdict-sent-1';
  termsId: string;
  workSha256: string;
  bytes: number;
  file: string;
  at: string;
}
function sentBefore(termsId: string): Sent | undefined {
  if (!existsSync(sentFile(termsId))) return undefined;
  const s = jsonAt(sentFile(termsId)) as Partial<Sent>;
  if (s.format !== 'verdict-sent-1' || s.termsId !== termsId || typeof s.workSha256 !== 'string') throw new Stop(`${sentFile(termsId)} is not a record this tool wrote: move it away`);
  return s as Sent;
}

const usedLine = (view: { attemptsUsed: number; attempts: number }) => `No attempt was used: ${view.attemptsUsed} of ${view.attempts} are used, and this file is still attempt ${view.attemptsUsed + 1} of ${view.attempts}`;

async function saveVerdicts(side: Side, f: TermsFile, judge: string, io: Io, clock: () => number, sent?: Uint8Array, copy?: { terms: string; bytes?: Uint8Array }, repeat = false): Promise<number> {
  const work = sent ?? copy?.bytes;
  const given = work && sha256(work);
  const wait = sent && given;
  const id = verdictTermsId(f.terms);
  const end = Date.now() + (io.forMs ?? 300_000);
  let view = await readVerdicts(io.send, side, id, clock());
  if (view.state === 'judging') io.say('The judges are reading. This takes up to a few minutes.');
  while (view.state === 'judging' && Date.now() < end) {
    await new Promise((r) => setTimeout(r, io.everyMs ?? 2000));
    view = await readVerdicts(io.send, side, id, clock());
  }
  const mine = wait !== undefined && view.verdicts.some((v) => v.work.workSha256 === wait);
  if (view.state === 'judging') throw new Stop(`no verdict yet: the judges are still reading. Read it later with this command, which sends nothing`, EXIT.again, readCommand());
  if (wait !== undefined && !mine && view.problem) throw withWords(new Stop(`the file was not judged. ${usedLine(view)}. Run the command below: it sends the same file under the same signed terms`, EXIT.again, same()), theirWords('The service', view.problem));
  if (wait !== undefined && !mine) throw new Stop(`the service is not judging the file any more, and holds no verdict for it: it may have restarted while the judges read it. ${usedLine(view)}. Run the command below: it sends the same file under the same signed terms, and the judges read it again from the start, with new judge calls`, EXIT.again, same());
  if (view.verdicts.length === 0) throw new Stop(`the seller has not sent the file yet. Run the same command again after the seller runs "${ME} send"`, EXIT.again, same());
  const list = releaseList(io.releases ?? null).then((r) => r && { ...r, ends: [] });
  const newer = await releaseNotice(list, () => view.state === 'ended');
  if (newer) all(io, ['', ...row('Release', newer)]);
  let failed = false;
  let target: { outcome: string; attempt: number; attempts: number; code: number } | undefined;
  const mineOf = view.verdicts.find((d) => d.work.workSha256 === given);
  const later = mineOf !== undefined && view.verdicts.some((d) => d.verdict.attempt > mineOf.verdict.attempt);
  const over = view.state === 'ended' || later;
  const overLine = `NOT SETTLED, and ${view.state === 'ended' ? `these terms are over: ${endedWhy(view, f.terms.workBy)}` : 'a later attempt under these terms has its own verdict'}. No attempt is left for this file, so there is nothing to send.${view.state === 'ended' ? ' New work needs new terms.' : ''}`;
  for (const d of view.verdicts) {
    const file: SignedVerdictFile = await fileFor(side, f.terms, { post: { terms: undefined as never, signatures: f.signatures as never }, acceptance: view.acceptance }, view, d.work.workSha256);
    const checked = await checkFile(file, { ...(f.terms.adjudicator === judge ? { judge } : {}), ...(work && d.work.workSha256 === given ? { work } : {}) });
    if (!checked.ok) {
      failed = true;
      all(io, checked.lines);
      continue;
    }
    if (d.work.workSha256 === given) target = { outcome: d.verdict.outcome, attempt: d.verdict.attempt, attempts: d.verdict.attempts, code: checked.code };
    const name = saveNew(`verdict-${id.slice(2, 10)}-attempt-${d.verdict.attempt}`, file);
    io.say('');
    all(io, checked.lines);
    if (d === mineOf && d.verdict.outcome === 'inconclusive' && over) io.say(overLine);
    io.say('');
    io.say(`Saved: ${name}. It shows the terms and the details of the checks, so send it only to people who may read them.`);
    if (!work) {
      io.say('The service sends you no copy of the file that was judged. Get it from the other person, then check that it is the one:');
      io.say(`   ${ME} read ${plain(copy?.terms)} <the file>`);
    }
    io.say('Anyone who has both can check them offline:');
    io.say(`   ${ME} check ${name} --judge ${f.terms.adjudicator} --work <the file>`);
  }
  if (copy?.bytes && !view.verdicts.some((d) => d.work.workSha256 === given)) {
    io.say('');
    io.say('THE FILE YOU GAVE IS NOT THE ONE THAT WAS JUDGED. Its SHA-256 differs from each file judged under these terms. Ask the other person for the file they sent to the judges.');
    return EXIT.unverified;
  }
  if (failed) return EXIT.unverified;
  if (!target) return EXIT.again;
  if (target.outcome !== 'inconclusive' || target.code === EXIT.unverified) return target.code;
  if (over) {
    if (sent) io.say(`\n${overLine}`);
    return EXIT.refused;
  }
  if (!sent) return target.code;
  const file = plain(typed()[2] ?? 'the file');
  const change = `The judges do not read the same file twice under these terms: change ${file} first, such as by making what the terms ask for plain or the file shorter, then send it as attempt ${view.attemptsUsed + 1} of ${view.attempts}, before ${f.terms.workBy}`;
  io.say('');
  if (repeat) {
    io.say(`NOT SETTLED already, for this same file, so running this again unchanged will not help. ${change}, with this command again.`);
    return EXIT.refused;
  }
  io.say(`NOT SETTLED decides nothing, and used attempt ${target.attempt} of ${target.attempts}. ${change}:`);
  io.say(`   ${sendCommand()}`);
  return EXIT.again;
}

function endedWhy(view: { verdicts: Array<{ verdict: { outcome: string } }>; attemptsUsed: number; attempts: number }, workBy: string): string {
  return view.verdicts.at(-1)?.verdict.outcome === 'accept' ? 'the judges accepted a later file' : view.attemptsUsed >= view.attempts ? `all ${view.attempts} attempts are used` : `they ended at ${workBy}`;
}

async function sendWork(seller: Side, f: TermsFile, judge: Judge, now: number, work: Uint8Array, path: string, io: Io): Promise<number> {
  const skew = now - (io.now ?? Date.now)();
  const clock = () => (io.now ?? Date.now)() + skew;
  const id = verdictTermsId(f.terms);
  const sha = sha256(work);
  trace.workBy = f.terms.workBy;
  trace.posting = 'terms';
  const accepted = await postTerms(io.send, judge, f.terms, f.signatures as never);
  trace.posting = undefined;
  const end = Date.now() + (io.forMs ?? 300_000);
  let view = await readVerdicts(io.send, seller, id, clock());
  if (view.state === 'judging') io.say('The judges are reading a file under these terms already. This waits for their verdict before it sends anything.');
  while (view.state === 'judging' && Date.now() < end) {
    await new Promise((r) => setTimeout(r, io.everyMs ?? 2000));
    view = await readVerdicts(io.send, seller, id, clock());
  }
  if (view.state === 'judging') throw new Stop('the judges are still reading a file under these terms. Nothing was sent. Run the same command again later', EXIT.again, same());
  [trace.attempt, trace.attempts] = [view.attemptsUsed + 1, view.attempts];
  if (view.verdicts.some((v) => v.work.workSha256 === sha)) {
    io.say('');
    io.say('These judges already decided on this same file, so this is its verdict again. Nothing was sent. No attempt was used.');
    return saveVerdicts(seller, f, judge.adjudicator, io, clock, work, undefined, true);
  }
  const before = sentBefore(id);
  if (before && before.workSha256 !== sha && !view.verdicts.some((v) => v.work.workSha256 === before.workSha256)) {
    throw new Stop(`${plain(path)} differs from the file this tool tried to send under these terms at ${before.at}: that one was ${before.bytes} bytes with SHA-256 ${before.workSha256}, and the judges have no verdict on it. Nothing was sent, and no attempt was used. Put that file back and run the same command again. To send this file instead, move ${sentFile(id)} away first`);
  }
  if (view.state === 'ended') {
    const last = view.verdicts.at(-1)?.verdict.outcome;
    throw new Stop(`these terms take no more work: ${last === 'accept' ? 'the judges accepted an earlier file' : view.attemptsUsed >= view.attempts ? `all ${view.attempts} attempts are used` : `they ended at ${f.terms.workBy}`}. Nothing was sent. New work needs new terms`);
  }
  replace(sentFile(id), { format: 'verdict-sent-1', termsId: id, workSha256: sha, bytes: work.length, file: path, at: new Date(clock()).toISOString() } satisfies Sent);
  trace.posting = 'work';
  const receipt = await postWork(io.send, seller, f.terms, accepted, work);
  trace.posting = undefined;
  io.say('');
  io.say(receipt.state === 'decided' ? 'These judges already decided on this same file, so this is its verdict again. No attempt was used.' : `Sent, encrypted to the judge, as attempt ${view.attemptsUsed + 1} of ${view.attempts}.`);
  return saveVerdicts(seller, f, judge.adjudicator, io, clock, work);
}

function sameRequest(r: Request, t: VerdictTerms): boolean {
  const { deliverable: d, acceptance: a } = t;
  const strip = (x: AcceptanceSpec) => ({ deterministicChecks: x.deterministicChecks, rubric: x.rubric });
  return d.description === r.description && d.format === r.format && t.attempts === r.attempts && isDeepStrictEqual(strip(a as AcceptanceSpec), strip(r.acceptance));
}

async function run(argv: readonly string[], io: Io): Promise<number> {
  const yes = argv.includes('--yes');
  const args = argv.filter((a) => a !== '--yes');
  const at = args.indexOf('--buyer');
  const card = at < 0 ? undefined : args.splice(at, 2)[1];
  const [name, a, b, ...more] = args;
  const takes = (n: number) => more.length === 0 && [name, a, b].filter((x) => x !== undefined).length === n + 1 && !args.some((x) => x.startsWith('--')) && (name === 'offer') === (at >= 0) && (at < 0 || card !== undefined);

  if (name === 'start' && takes(0)) {
    if (existsSync(REQUEST)) throw new Stop(`${REQUEST} is there already, and was left as it is`);
    save(REQUEST, SAMPLE_REQUEST);
    io.say(`Wrote ${REQUEST}. Write what the file must be and what the judges score, then run: ${ME} file ${REQUEST} <file>`);
    return 0;
  }
  if (name === 'file' && takes(2)) {
    const { file } = await draft(a!, b!, () => new Side(), () => new Side(), io).then((d) => (d.make(), d));
    all(io, file.lines);
    return file.ok ? EXIT.verified : EXIT.refused;
  }
  if (name === 'card' && takes(0)) {
    const side = keyFor('buyer');
    const made = { format: 'verdict-card-1', role: 'buyer', address: side.address, encryptionPublicKey: side.encryptionPublicKey };
    if (!existsSync('buyer.card.json')) save('buyer.card.json', made);
    else if (JSON.stringify(jsonAt('buyer.card.json')) !== JSON.stringify(made)) throw new Stop('buyer.card.json is another key\'s card: move it away, then run this again');
    io.say(`You are the buyer, ${side.address}. Your key is in ${KEYS}/buyer.json: never send that file.`);
    io.say('Send buyer.card.json to the seller. Tell them your address another way too, such as by phone, so they know the card is yours.');
    return 0;
  }
  if (name === 'offer' && takes(2)) {
    const c = jsonAt(card!);
    if (!isRecord(c) || c['format'] !== 'verdict-card-1' || c['role'] !== 'buyer' || typeof c['address'] !== 'string' || typeof c['encryptionPublicKey'] !== 'string') throw new Stop(`${plain(card)} is not a buyer's card: the buyer makes one with "${ME} card"`);
    const buyer = { address: c['address'] as `0x${string}`, encryptionPublicKey: c['encryptionPublicKey'] };
    if (heldKeys().some((h) => h.side.address === buyer.address)) throw new Stop(`this card is your own: its key is in ${KEYS}. Use the other person's card, or run "${ME} alone" to try it with both keys`);
    if (existsSync('terms.json')) {
      const f = await termsFileAt('terms.json', 'seller');
      const mine = heldKeys().find((h) => h.role === 'seller' && h.side.address === f.terms.seller);
      if (!mine || f.terms.buyer !== buyer.address || !sameRequest(requestFrom(jsonAt(a!)), f.terms)) throw new Stop('terms.json is there already, and holds other terms than this offer: move it away, then run this again');
      io.say(`You signed terms.json already, for this request and this buyer. Send it to the buyer, who runs "${ME} sign terms.json" and sends it back.`);
      return EXIT.verified;
    }
    const d = await draft(a!, b!, () => buyer, () => (yes ? keyFor('seller') : new Side()), io);
    if (!d.file.ok) return (all(io, d.file.lines), EXIT.refused);
    const terms = d.make();
    io.say(PAIR('seller'));
    all(io, [...noticeLines(d.judge), ...termsLines(terms, yes).filter((l) => yes || !l.startsWith('   Seller')), '', 'THE FILE', ...d.file.lines]);
    if (!yes) return stopForYes(io, argv, 'To sign these terms as the seller, run:');
    save('terms.json', { format: 'verdict-terms-1', terms, signatures: { seller: await signTermsAs(keyFor('seller'), terms) } } satisfies TermsFile);
    io.say('');
    io.say(`Signed. The file was not sent. Send terms.json to the buyer, who runs "${ME} sign terms.json" and sends it back.`);
    io.say(`Your key is in ${KEYS}/seller.json: never send that file.`);
    return 0;
  }
  if (name === 'sign' && takes(1)) {
    const f = await termsFileAt(a!, 'seller');
    const buyer = heldKeys().find((h) => h.side.address === f.terms.buyer)?.side;
    if (!buyer || buyer.encryptionPublicKey !== f.terms.buyerEncryptionPublicKey) throw new Stop(`these terms name the buyer ${f.terms.buyer}, and that key is not in ${KEYS} here. Run this in the folder where you ran "${ME} card"`);
    const { judge, now } = await service(io);
    mustBeCurrent(f.terms, judge, now);
    const other = unshown(f.terms, heldKeys().some((h) => h.side.address === f.terms.seller));
    if (other !== undefined) throw new Stop(`do not sign these terms: ${other}, so this tool cannot show you all you would sign. Ask the seller for terms made with "${ME} offer"`);
    if (f.signatures.buyer !== undefined) return (io.say(`You signed ${plain(a)} already. Send it back to the seller.`), 0);
    io.say(modeLine(f.terms, 'buyer'));
    all(io, [...noticeLines(judge), ...termsLines(f.terms)]);
    if (!yes) return stopForYes(io, argv, 'To sign these terms as the buyer, run:');
    replace(a!, { ...f, signatures: { ...f.signatures, buyer: await signTermsAs(buyer, f.terms) } });
    io.say('');
    io.say(`Signed. Send ${plain(a)} back to the seller. After the seller sends the file to the judges, and to you, run: ${ME} read ${plain(a)} <the file>`);
    return 0;
  }
  if (name === 'send' && takes(2)) {
    const f = await termsFileAt(a!, 'both');
    const seller = heldKeys().find((h) => h.side.address === f.terms.seller)?.side;
    if (!seller) throw new Stop(`these terms name the seller ${f.terms.seller}, and that key is not in ${KEYS} here. Only the seller sends the file: run this in the folder where you ran "${ME} offer"`);
    const { judge, now } = await service(io);
    mustBeCurrent(f.terms, judge, now);
    const work = bytesAt(b!);
    const file = fileResult(work, { format: f.terms.deliverable.format as Request['format'], acceptance: f.terms.acceptance }, judge.maxWorkBytes);
    if (!file.ok) return (all(io, file.lines), EXIT.refused);
    io.say(modeLine(f.terms, 'seller'));
    all(io, [...noticeLines(judge), '', 'THE FILE', ...file.lines]);
    if (!yes) return stopForYes(io, argv, 'To send the file to the judges, run:');
    const code = await sendWork(seller, f, judge, now, work, b!, io);
    if (code === 0 && modeLine(f.terms, 'seller') !== ALONE) io.say('The buyer can read this verdict now, and gets no copy of the file from the service. Send them the file too, so that they can check it is the one that was judged.');
    return code;
  }
  if (name === 'read' && (takes(1) || takes(2))) {
    const bytes = b === undefined ? undefined : bytesAt(b);
    const f = await termsFileAt(a!, 'both');
    const mine = heldKeys().find((h) => h.side.address === f.terms.buyer || h.side.address === f.terms.seller);
    if (!mine) throw new Stop(`only the two people who signed can read the verdict, and neither key is in ${KEYS} here`);
    const { judge, now } = await service(io);
    const skew = now - (io.now ?? Date.now)();
    io.say(modeLine(f.terms, mine.role));
    return saveVerdicts(mine.side, f, judge.adjudicator, io, () => (io.now ?? Date.now)() + skew, undefined, { terms: a!, ...(bytes ? { bytes } : {}) }).catch((e: unknown) => {
      if (e instanceof Refused && e.status === 404) throw new Stop(`the service holds nothing under these terms yet: the seller has not sent the file. Run the same command again after the seller runs "${ME} send"`, EXIT.again, same());
      throw e;
    });
  }
  if (name === 'alone' && takes(2)) {
    if (yes && existsSync('terms.json')) {
      const f = await termsFileAt('terms.json', 'both');
      const seller = heldKeys().find((h) => h.side.address === f.terms.seller)?.side;
      if (!seller || !heldKeys().some((h) => h.side.address === f.terms.buyer) || madeAlone({ terms: f.terms }) !== true) throw new Stop(`terms.json is there already, and is not terms you made alone in this folder: move it away for new terms`);
      if (!sameRequest(requestFrom(jsonAt(a!)), f.terms)) throw new Stop(`terms.json is there already, and holds other terms than ${plain(a)}: to send a file under the terms you signed, put ${plain(a)} back as it was; for new terms, move terms.json away`);
      const { judge, now } = await service(io);
      mustBeCurrent(f.terms, judge, now);
      const work = bytesAt(b!);
      const file = fileResult(work, { format: f.terms.deliverable.format as Request['format'], acceptance: f.terms.acceptance }, judge.maxWorkBytes);
      if (!file.ok) return (all(io, file.lines), EXIT.refused);
      io.say(ALONE);
      io.say('These are the terms you signed before, in terms.json: this goes on with them, and signs nothing new.');
      return sendWork(seller, f, judge, now, work, b!, io);
    }
    if (heldKeys().length === 1) throw new Stop(`${KEYS} here holds the key of one side of a two-person verdict: try it alone in a new folder`);
    const d = await draft(a!, b!, () => (yes ? keyFor('buyer') : new Side()), () => (yes ? keyFor('seller') : new Side()), io, ALONE_NOTE);
    if (!d.file.ok) return (all(io, d.file.lines), EXIT.refused);
    const terms = d.make();
    io.say(ALONE);
    all(io, [...noticeLines(d.judge), ...termsLines(terms, yes).filter((l) => yes || !/^ {3}(Buyer|Seller) /.test(l)), '', 'THE FILE', ...d.file.lines]);
    if (!yes) return stopForYes(io, argv, 'To sign as both sides and send the file to the judges, run:');
    const f: TermsFile = { format: 'verdict-terms-1', terms, signatures: { seller: await signTermsAs(keyFor('seller'), terms), buyer: await signTermsAs(keyFor('buyer'), terms) } };
    save('terms.json', f);
    const { now } = await service(io);
    return sendWork(keyFor('seller'), f, d.judge, now, d.work, b!, io);
  }
  console.error(USAGE);
  return EXIT.refused;
}

export function ioFrom(env: Record<string, string | undefined>): Io {
  const api = (env['HOLDBACK_OPERATORS'] || LIVE_API).split(',')[0]!.trim().replace(/\/+$/, '');
  return { api, send: sendTo(api), say: (l) => console.log(l), releases: releasesUrl([api], env['CROW_RELEASES_URL']) };
}

export async function main(argv: readonly string[], io: Io = ioFrom(process.env)): Promise<number> {
  if (argv[0] === '--help' || argv[0] === '-h') return (console.log(USAGE), 0);
  if (argv[0] === 'check') return checkMain(argv.slice(1));
  trace = { argv };
  const send: Send = async (path, init) => {
    const r = await io.send(path, init);
    const after = Number(r.headers.get('retry-after') ?? Number.NaN);
    if (!r.ok && Number.isFinite(after) && after > 0) trace.retryAfterSec = Math.min(Math.ceil(after), MAX_RETRY_AFTER_SEC);
    if (!r.ok) trace.detail = String(((await r.clone().json().catch(() => ({}))) as { detail?: unknown }).detail ?? '');
    return r;
  };
  try {
    return await run(argv, { ...io, send });
  } catch (e) {
    if (wordsIn(e)) console.error(wordsIn(e));
    return stopped(e);
  }
}

const BUSY = /is judging as much work as it takes at once/;
const MAX_RETRY_AFTER_SEC = 7 * 86_400;
const utc = (ms: number) => `${new Date(ms).toISOString().slice(0, 19).replace('T', ' ')} UTC`;

function stopped(e: unknown): number {
  const say = (line: string) => console.error(line);
  const attempt = trace.attempt === undefined ? 'Nothing was judged, and no attempt was used' : `No attempt was used: the file is still attempt ${trace.attempt} of ${trace.attempts}`;
  if (e instanceof Refused) {
    const busy = e.status === 429 || e.status >= 500 || (e.type === 'adjudicator_unavailable' && trace.posting === 'work' && BUSY.test(trace.detail ?? ''));
    say(`verdict.mjs: the service refused (${e.status} ${plain(e.type, 40)}): ${plain(e.message, 600)}.`);
    if (!busy) {
      say('Running the same command again will not change this: read the reason above. Nothing more was sent.');
      return EXIT.refused;
    }
    const at = Date.now() + (trace.retryAfterSec ?? 60) * 1000;
    if (trace.workBy !== undefined && !(at < Date.parse(trace.workBy))) {
      say(`${attempt}. The service takes more only after ${utc(at)}, and these terms end at ${trace.workBy}: new work needs new terms.`);
      return EXIT.refused;
    }
    say(`${attempt}. The command below sends the same signed terms and the same file. Run it after ${utc(at)} (in ${trace.retryAfterSec ?? 60} seconds)${trace.workBy ? `, before the terms end at ${trace.workBy}` : ''}:`);
    say(`   ${same()}`);
    return EXIT.again;
  }
  if (e instanceof Stop) {
    say(`verdict.mjs: ${e.message}.`);
    if (e.next) say(`   ${e.next}`);
    return e.code;
  }
  say(`verdict.mjs: could not finish: ${told(e)}. The service did not answer, or its answer was lost on the way.`);
  say('Nothing is lost. The command below reads what the service holds before it sends anything, so it never starts a second attempt for the same file.');
  if (trace.argv[0] !== 'read' && existsSync(termsPath())) say(`To read only, sending nothing: ${readCommand()}`);
  say('To go on:');
  say(`   ${same()}`);
  return EXIT.again;
}
