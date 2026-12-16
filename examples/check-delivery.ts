import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { preflightDelivery, referenceLookups, SAMPLE_HEAD, SAMPLE_TAIL, filesChecks, type FilesResult, type JudgmentAcceptance, type JudgmentCheck, type PanelRead, type Preflight, type PreflightInput } from '@holdback/judgment';
import { plain, safeJson } from '@holdback/testkit';

type Mime = PreflightInput['mime'];

export interface CheckDeliveryOptions {
  terms: string;
  file: string;
  mime?: string;
  references?: string[];
  files?: ReadonlyMap<string, FilesResult>;
}

export interface CheckDeliveryResult {
  preflight: Preflight;
  mime: string;
  panelRead?: PanelRead;
  lines: string[];
  needsReference: boolean;
  exitCode: 0 | 1 | 2;
}

export class UsageError extends Error {}

const USAGE = [
  "check-delivery: runs a deal's deterministic checks on one file, offline: exit 0 when they do not refuse it, 1 when the adjudicator would reject it, 2 when a check cannot be decided or the command cannot run. It does not run the screen or the judges.",
  'usage: node examples/check-delivery.ts <terms.json> <file> [--reference <file>]... [--mime <type>] [--json]',
  'example: node examples/check-delivery.ts terms.json work.json',
].join('\n');
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function bytesOf(path: string): Uint8Array {
  try {
    return new Uint8Array(readFileSync(path));
  } catch {
    throw new UsageError(`cannot read ${plain(path)}`);
  }
}

function readTerms(path: string): { acceptance: JudgmentAcceptance; format: string } {
  let terms: unknown;
  try {
    terms = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytesOf(path)));
  } catch (e) {
    if (e instanceof UsageError) throw e;
    throw new UsageError(`${plain(path)} is not a JSON file`);
  }
  const acceptance = isRecord(terms) ? terms['acceptance'] : undefined;
  const deliverable = isRecord(terms) ? terms['deliverable'] : undefined;
  if (!isRecord(acceptance) || !Array.isArray(acceptance['deterministicChecks'])) {
    throw new UsageError(`${plain(path)} has no acceptance.deterministicChecks list: pass the commitment as you signed it`);
  }
  const malformed = acceptance['deterministicChecks'].findIndex((c) => !isRecord(c) || typeof c['id'] !== 'string' || typeof c['type'] !== 'string' || typeof c['required'] !== 'boolean');
  if (malformed >= 0) throw new UsageError(`${plain(path)}: acceptance.deterministicChecks[${malformed}] needs a string id, a string type and a boolean required`);
  const rubric = acceptance['rubric'];
  if (!isRecord(rubric) || !Array.isArray(rubric['criteria'])) throw new UsageError(`${plain(path)} has no acceptance.rubric.criteria list: pass the commitment as you signed it`);
  if (!isRecord(deliverable) || typeof deliverable['format'] !== 'string') throw new UsageError(`${plain(path)} has no deliverable.format`);
  return { acceptance: acceptance as unknown as JudgmentAcceptance, format: deliverable['format'] };
}

const list = (ids: readonly string[]) => ids.map(plain).join(', ');
const sha256 = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
type ReferenceCheck = Extract<JudgmentCheck, { type: 'reference_row_match_min' }>;
const isReferenceCheck = (c: JudgmentCheck): c is ReferenceCheck => c.type === 'reference_row_match_min';
const committed = (c: ReferenceCheck): string => (typeof c.reference?.sha256 === 'string' ? c.reference.sha256 : '');
const count = (n: number) => n.toLocaleString('en-US');

export type { PanelRead };

function panelReadNote(r: PanelRead): string {
  const sizes = `Note: the judges read at most ${count(r.maxChars)} characters, and this file is ${count(r.chars)} characters after intake.`;
  const what =
    r.sampling === 'seeded'
      ? `They read the header row, the first ${SAMPLE_HEAD} and last ${SAMPLE_TAIL} rows and further rows drawn at random with a seed fixed before judging, up to that limit, and not the other rows; the checks above run on the whole file.`
      : 'They read the first line in full, then lines at even intervals up to that limit, and not the lines in between; a panel that reads a sample escalates the deal instead of deciding it, and under rubric terms the deal can then end with the buyer refunded.';
  return `${sizes} ${what} This note does not change the result above.`;
}

function headline(p: Preflight, rubricEmpty: boolean, unfetched: readonly string[]): string {
  if (p.refused) return `Result: reject. Intake refuses this file (${p.refused.code}: ${plain(p.refused.detail)}), so the adjudicator rejects it with no check run and the buyer is refunded.`;
  const open = new Set([...p.inconclusive, ...unfetched]);
  const failed = p.deterministic.filter((o) => !o.passed && !open.has(o.checkId));
  const required = failed.filter((o) => o.required).map((o) => o.checkId);
  const optional = failed.filter((o) => !o.required).map((o) => o.checkId);
  switch (p.result) {
    case 'reject':
      return `Result: reject. The required ${required.length === 1 ? 'check' : 'checks'} ${list(required)} ${required.length === 1 ? 'fails' : 'fail'}, so the adjudicator rejects this file and the buyer is refunded.`;
    case 'escalate':
      return `Result: escalate. The ${p.inconclusive.length === 1 ? 'check' : 'checks'} ${list(p.inconclusive)} ran out of ${p.inconclusive.length === 1 ? 'its' : 'their'} work budget, so the adjudicator cannot decide ${p.inconclusive.length === 1 ? 'it' : 'them'} and the deal escalates.`;
    case 'accept':
      return 'Result: accept. Every check passes and the rubric is empty, so the checks alone decide and the adjudicator accepts this file.';
    case 'panel':
      if (rubricEmpty) return `Result: the judges decide. No required check fails, but the optional ${optional.length === 1 ? 'check' : 'checks'} ${list(optional)} ${optional.length === 1 ? 'fails' : 'fail'}, so a judge panel decides although the rubric is empty.`;
      return 'Result: the judges decide. No required check fails. A judge panel scores the rubric next; this command runs neither the screen nor the judges.';
  }
}

export function checkDelivery(options: CheckDeliveryOptions): CheckDeliveryResult {
  const { acceptance, format } = readTerms(options.terms);
  const plaintext = bytesOf(options.file);
  const mime = options.mime ?? format;
  const refChecks = acceptance.deterministicChecks.filter(isReferenceCheck);
  const loadable = new Set<string>(referenceLookups(acceptance.deterministicChecks).map((l) => l.sha256));
  const references = new Map<string, Uint8Array>();
  for (const path of options.references ?? []) {
    const bytes = bytesOf(path);
    const hash = sha256(bytes);
    if (!refChecks.some((c) => committed(c) === hash)) throw new UsageError(`the reference file ${plain(path)} hashes to ${hash}, which no reference check in the terms commits to`);
    if (loadable.has(hash)) references.set(hash, bytes);
  }
  const preflight = preflightDelivery({ plaintext, mime: mime as Mime, format: format as Mime, acceptance, references, ...(options.files ? { files: options.files } : {}) });

  const open = new Set(preflight.inconclusive);
  const unloadable = refChecks.filter((c) => !loadable.has(committed(c))).map((c) => c.id);
  const missing = refChecks.filter((c) => loadable.has(committed(c)) && !references.has(committed(c))).map((c) => c.id);
  const unfetched = options.files ? [] : filesChecks(acceptance.deterministicChecks).map((c) => c.id);
  const refusedAnyway = preflight.deterministic.some((o) => o.required && !o.passed && !open.has(o.checkId) && !unfetched.includes(o.checkId));
  const filesUnknown = !preflight.refused && unfetched.length > 0 && !refusedAnyway;
  const unknown = filesUnknown || (!preflight.refused && missing.length > 0);
  const judged = acceptance.rubric.criteria.length > 0 || preflight.result === 'panel';
  const read = !preflight.refused && judged ? preflight.panelRead : undefined;
  const notes = preflight.refused
    ? []
    : [
        ...(unloadable.length
          ? [`Note: the URI of the reference ${unloadable.length === 1 ? 'check' : 'checks'} ${list(unloadable)} does not end in ${unloadable.length === 1 ? 'its' : 'their'} committed hash, so the adjudicator never loads it and the ${unloadable.length === 1 ? 'check fails' : 'checks fail'} for every file.`]
          : []),
        ...(references.size
          ? ['Note: the adjudicator reads each reference from its own content store by the committed hash, and does not judge until it gets those bytes. Check that the stores of the adjudicators the terms name hold the file (POST /v1/ciphertext stores it under its hash).']
          : []),
        ...(read ? [panelReadNote(read)] : []),
      ];
  const lines = [
    filesUnknown && missing.length === 0
      ? `Result: not known. The check ${list(unfetched)} fetches the files this delivery lists, and this command does not go online. Run examples/pack-files.ts, which fetches them as the adjudicator will.`
      : unknown
      ? `Result: not known. The terms name a reference file for ${list(missing)}, and the adjudicator judges only once it has that file; download it from the URI in the terms and pass it with --reference <file>.`
      : headline(preflight, acceptance.rubric.criteria.length === 0, unfetched),
    `File: ${plain(options.file)}, ${count(preflight.bytes)} bytes, ${preflight.plaintextSha256}, checked as ${plain(mime)} (agreed: ${plain(format)}).`,
    ...(preflight.deterministic.length ? ['Checks:'] : []),
    ...preflight.deterministic.map((o) => {
      const state = open.has(o.checkId) || unfetched.includes(o.checkId) ? 'OPEN' : o.passed ? 'pass' : 'FAIL';
      return `  ${state}  ${plain(o.checkId)} (${o.required ? 'required' : 'optional'})${o.detail === undefined ? '' : `: ${plain(o.detail)}`}`;
    }),
    ...notes,
    'This result holds for these exact bytes: the hash above is the plaintextSha256 your delivery will carry.',
  ];
  return { preflight, mime, ...(read ? { panelRead: read } : {}), lines, needsReference: !preflight.refused && missing.length > 0, exitCode: unknown ? 2 : preflight.result === 'reject' ? 1 : preflight.result === 'escalate' ? 2 : 0 };
}

function parseArgs(argv: readonly string[]): CheckDeliveryOptions & { json: boolean } {
  const positional: string[] = [];
  let mime: string | undefined;
  let json = false;
  const references: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--json') json = true;
    else if (a === '--reference') {
      const path = argv[++i];
      if (path === undefined) throw new UsageError('--reference needs a file');
      references.push(path);
    } else if (a === '--mime') {
      mime = argv[++i];
      if (mime === undefined) throw new UsageError('--mime needs a value');
    } else if (a.startsWith('--')) throw new UsageError(`unknown option ${plain(a)}`);
    else positional.push(a);
  }
  if (positional.length !== 2) throw new UsageError('give the terms file and the file to deliver');
  return { terms: positional[0]!, file: positional[1]!, json, references, ...(mime === undefined ? {} : { mime }) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const argv = process.argv.slice(2), isHelp = (a: string | undefined) => a === '--help' || a === '-h';
    if (argv.some(isHelp)) {
      (isHelp(argv[0]) ? console.log : console.error)(USAGE);
      process.exit(isHelp(argv[0]) ? 0 : 2);
    }
    const options = parseArgs(process.argv.slice(2));
    const r = checkDelivery(options);
    console.log(options.json ? safeJson({ file: options.file, mime: r.mime, ...r.preflight, ...(r.exitCode === 2 && r.preflight.result !== 'escalate' ? { result: 'unknown' } : {}), ...(r.panelRead ? { panelRead: r.panelRead } : {}) }) : r.lines.join('\n'));
    process.exitCode = r.exitCode;
  } catch (e) {
    console.error(e instanceof UsageError ? `check-delivery: ${e.message}\n${USAGE}` : `check-delivery: could not run (${plain(e instanceof Error ? e.name : 'error')}); this says nothing about the file`);
    process.exitCode = 2;
  }
}
