import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { command, isMain } from '../../examples/entry.ts';
import { plain } from '../../examples/goal-kit.ts';
import {
  canonicalKeccak, checkDraw, judgeLists, readSignedVerdict, seedOpensCommitment, sha256, verdictAcceptanceId, verdictOutcomeOf, verdictRecordHash, verdictTermsId, verdictWorkId, verifyVerdict, verifyVerdictAcceptance, verifyVerdictTerms, verifyVerdictWork,
  type SignedVerdictFile,
} from '../../examples/signed-verdict.ts';
import type { LoadedRegistry } from '../../packages/judgment/dist/index.js';
import { judgeLines, madeAlone, MEANS, row, ruleLines, standIns, WORDS } from './show.ts';

export const EXIT = { verified: 0, unverified: 1, again: 2, yes: 3, refused: 4 } as const;

const inDownload = Object.hasOwn(globalThis, 'crowEntry');
const USAGE = [
  'check a signed verdict file on this computer. It sends nothing and needs no service.',
  `usage: ${inDownload ? command('verdict-check', import.meta.url) : 'pnpm verdict:check'} <file> --judge <address> --work <file> [--json]`,
  '  --judge  the address you expect to have judged; the check fails when it is another one, and is not finished without it',
  '  --work   the file itself; the check fails when it is not the file that was judged, and is not finished without it',
  '  --json   print one JSON object, with each check apart, instead of text',
  'Exit 0: verified, ACCEPTED or REJECTED. 1: could not verify, do not rely on it. 2: not finished: give --judge and --work, or the verdict is NOT SETTLED and attempts remain. 4: refused, such as a file it cannot read, or NOT SETTLED with no attempt left.',
].join('\n');
const MAX_FILE_BYTES = 8 * 1024 * 1024;

export type State = 'ok' | 'fails' | 'not_checked';
export interface Part {
  state: State;
  why: string;
}
export const PARTS = ['signature', 'judge', 'terms', 'file', 'decision', 'panel', 'people'] as const;
export type Parts = Record<(typeof PARTS)[number], Part>;
const LABEL: Record<keyof Parts, string> = { signature: 'Signature', judge: 'Judge', terms: 'Terms', file: 'File', decision: 'Decision', panel: 'Judges', people: 'People' };

export interface Checked {
  ok: boolean;
  finished: boolean;
  code: number;
  lines: string[];
  parts: Parts;
  json: Record<string, unknown>;
}

const safely = async (f: () => Promise<boolean>) => f().catch(() => false);
const part = (failures: string[], ok: string, open?: string): Part => (failures.length ? { state: 'fails', why: failures.join('; ') } : open ? { state: 'not_checked', why: open } : { state: 'ok', why: ok });

async function partsOf(f: SignedVerdictFile, o: { judge?: string; work?: Uint8Array; lists?: LoadedRegistry[] }): Promise<{ parts: Parts; draw: ReturnType<typeof checkDraw> }> {
  const { terms, signatures, acceptance, work, verdict, record, notes } = f;
  const adjudicator = terms.adjudicator;
  const termsId = verdictTermsId(terms);
  const acceptanceId = verdictAcceptanceId(acceptance);
  const signature = part(
    [
      ...((await safely(() => verifyVerdict(verdict, adjudicator))) ? [] : [`the judge the terms name, ${adjudicator}, did not sign this verdict as it stands`]),
      ...((await safely(() => verifyVerdictAcceptance(acceptance, adjudicator))) ? [] : ['the judge did not sign the acceptance']),
    ],
    `the judge the terms name, ${adjudicator}, signed this verdict and its acceptance`,
  );
  const judge: Part = o.judge === undefined
    ? { state: 'not_checked', why: `compare ${adjudicator} with the address the judge publishes, or pass it with --judge` }
    : o.judge.toLowerCase() === adjudicator.toLowerCase()
      ? { state: 'ok', why: `${adjudicator} is the judge you expected` }
      : { state: 'fails', why: `the terms name the judge ${adjudicator}, not ${o.judge}` };
  const termsPart = part(
    [
      ...((await safely(() => verifyVerdictTerms(terms, signatures.buyer, 'buyer'))) ? [] : ['the buyer did not sign these terms']),
      ...((await safely(() => verifyVerdictTerms(terms, signatures.seller, 'seller'))) ? [] : ['the seller did not sign these terms']),
      ...(acceptance.termsId === termsId ? [] : ['the acceptance is for other terms']),
      ...(verdict.termsId === termsId && verdict.acceptanceId === acceptanceId ? [] : ['the verdict is for other terms or another acceptance']),
      ...(verdict.attempts === terms.attempts && verdict.attempt >= 1 && verdict.attempt <= verdict.attempts ? [] : ['the verdict shows another number of attempts than the terms allow']),
    ],
    `${{ true: "both of one person's keys", false: 'both sides', unknown: 'two keys' }[String(madeAlone(f))]} signed these exact terms, and the verdict is under them`,
  );
  const given = o.work && sha256(o.work);
  const file = part(
    [
      ...((await safely(() => verifyVerdictWork(work, terms.seller))) ? [] : ['the seller did not sign the work message']),
      ...(work.termsId === termsId && work.acceptanceId === acceptanceId ? [] : ['the work message answers other terms']),
      ...(verdict.workId === verdictWorkId(work) ? [] : ['the verdict is about another work message']),
      ...(given === undefined || given === work.workSha256 ? [] : [`the file you gave is not the file that was judged: its SHA-256 is ${given}, and the judged file's is ${work.workSha256}`]),
    ],
    `the file you gave is the file that was judged, ${work.workSha256}`,
    given === undefined ? `which file was judged: the verdict names ${work.workSha256}; pass the file with --work` : undefined,
  );
  const draw = checkDraw(f, o.lists ?? judgeLists());
  const decision = part(
    [
      ...(verdict.recordHash === verdictRecordHash(record) ? [] : ['the record was changed after the judge signed the verdict']),
      ...(verdict.outcome === verdictOutcomeOf(record.aggregate.decision) ? [] : ['the outcome is not the one in the record']),
      ...(record.panel.seed === verdict.seed && record.panel.seedCommitment === acceptance.seedCommitment && seedOpensCommitment(verdict.seed, verdict.attempt, acceptance.seedCommitment) ? [] : ["the panel's seed is not the one the judge fixed before the work"]),
      ...(record.panel.policyHash === terms.policyHash ? [] : ['the record names another policy than the terms']),
      ...(!record.panel.ran || record.panel.members.length === acceptance.panelSize ? [] : ['the record shows another number of judges than the judge fixed before the work']),
      ...(record.intake.mime === work.mime ? [] : ['the record names another format than the work message']),
      ...(!notes || (record.notes && canonicalKeccak(notes) === record.notes.hash) ? [] : ['the opened notes are not the ones the record holds']),
    ],
    `${WORDS[verdict.outcome]} follows from the record the judge signed`,
  );
  const panel: Part = draw.state === 'matches'
    ? { state: 'ok', why: draw.seats < draw.pool ? `these ${draw.seats} judges are the ones the seed gives` : `the same ${draw.seats} judges sit on every panel, and these are they` }
    : draw.state === 'differs'
      ? { state: 'fails', why: 'the judges in the record are not the ones the seed gives' }
      : draw.state === 'no_panel'
        ? { state: 'ok', why: 'no judge ran: the checks decided' }
        : { state: 'not_checked', why: `whether these are the right judges: this copy of the tool does not hold the judge list the terms name, ${terms.registryHash}. Check with a copy that holds it` };
  const alone = madeAlone(f);
  const people: Part = alone === true
    ? { state: 'ok', why: 'one person held both keys, and the signed terms say so. This verdict does not show that two people agreed' }
    : alone === false
      ? { state: 'ok', why: 'the signed terms do not say that one person held both keys. They do not prove two people either: ask who holds each key' }
      : { state: 'not_checked', why: 'whether one person held both keys: this file holds only a hash of the terms, not their text. Ask for the file with the terms in it' };
  return { parts: { signature, judge, terms: termsPart, file, decision, panel, people }, draw };
}

const NOT_A_VERDICT: Part = { state: 'not_checked', why: 'the file is not a signed verdict' };

export async function checkFile(json: unknown, o: { judge?: string; work?: Uint8Array; lists?: LoadedRegistry[] } = {}): Promise<Checked> {
  const parsed = readSignedVerdict(json);
  if (!parsed.ok) {
    const parts = Object.fromEntries(PARTS.map((p) => [p, NOT_A_VERDICT])) as Parts;
    const why = `the file is not a signed verdict: ${parsed.error.detail}`;
    return { ok: false, finished: true, code: EXIT.unverified, parts, lines: ['THIS VERDICT DOES NOT CHECK OUT', ...row('', why, 600), '', 'Could not verify: do not rely on this verdict.'], json: report(EXIT.unverified, parts, null, { why }) };
  }
  const f: SignedVerdictFile = parsed.value;
  const { parts, draw } = await partsOf(f, o);
  const partLines = PARTS.flatMap((p) => row(LABEL[p], `${parts[p].state === 'ok' ? 'ok' : parts[p].state === 'fails' ? 'FAILS' : 'not checked'}: ${parts[p].why}`, 1200));
  const ok = PARTS.every((p) => parts[p].state !== 'fails');
  if (!ok) {
    return { ok, finished: true, code: EXIT.unverified, parts, lines: ['THIS VERDICT DOES NOT CHECK OUT', ...partLines, '', 'Could not verify: do not rely on this verdict.'], json: report(EXIT.unverified, parts, null) };
  }
  const finished = PARTS.every((p) => parts[p].state === 'ok');
  const { verdict: v } = f;
  const alone = madeAlone(f);
  const settled = v.outcome !== 'inconclusive';
  const left = v.attempt < v.attempts && Date.now() < Date.parse(f.terms.workBy);
  const next = settled ? undefined : left
    ? `The seller can send a changed file under these terms as attempt ${v.attempt + 1} of ${v.attempts}, until ${f.terms.workBy}, unless a later attempt has ended these terms: the judges do not read the same file twice`
    : `No attempt is left under these terms${v.attempt < v.attempts ? `: they ended at ${f.terms.workBy}` : ''}, so they end without a decision. New work needs new terms`;
  const open = [
    ...(o.judge ? [] : ['WHO THE JUDGE IS']),
    ...(alone === 'unknown' ? ['WHETHER ONE PERSON HELD BOTH KEYS'] : []),
    ...(draw.state === 'unknown_registry' ? ['WHETHER THESE ARE THE RIGHT JUDGES'] : []),
    ...(o.work ? [] : ['WHICH FILE WAS JUDGED']),
  ];
  const missing = [...(o.judge ? [] : ['--judge <address>']), ...(o.work ? [] : ['--work <the file>'])];
  const toFinish = [
    ...(missing.length ? [`run it again with ${missing.join(' and ')}.${o.judge ? '' : ' Take the address from the judge, not from this file: anyone can sign a verdict as their own judge.'}${o.work ? '' : ' Without the file, this verdict may be about another one.'}`] : []),
    ...(alone === 'unknown' ? ['ask for the verdict file with the terms in it, and check that one.'] : []),
    ...(draw.state === 'unknown_registry' ? [`check it with a copy of the tool that holds the judge list ${f.terms.registryHash}.`] : []),
  ];
  const code = !finished ? EXIT.again : settled ? EXIT.verified : next !== undefined && left ? EXIT.again : EXIT.refused;
  return {
    ok,
    finished,
    code,
    parts,
    json: report(code, parts, f, { finished, ...(next ? { next } : {}) }),
    lines: [
      open.length === 0 ? 'THIS VERDICT CHECKS OUT' : `THE SIGNATURES IN THIS FILE MATCH. NOT CHECKED: ${open.join(', ')}`,
      ...(alone === true ? row('ONE PERSON', 'held both keys, and the signed terms say so. This verdict does not show that two people agreed.') : []),
      ...partLines,
      '',
      ...row('Verdict', `${WORDS[v.outcome]}, attempt ${v.attempt} of ${v.attempts}: ${MEANS[v.outcome]}`),
      ...row('Decided', v.decidedAt),
      ...judgeLines(f),
      ...(standIns(f) ? row('Note', 'these judges are stand-ins for a rehearsal: no model read the work') : []),
      ...ruleLines(f, o.work),
      '',
      'WHAT IT DOES NOT SHOW',
      ...row('-', 'that two different companies signed. One company can hold both keys, so ask who holds the buyer\'s.'),
      ...row('-', 'how many other terms the same two sides tried first.'),
      ...row('-', 'that what the work says is true. The judges saw the terms and the file, and nothing else.'),
      ...row('-', 'that anyone was paid. Nothing was held.'),
      '',
      !finished
        ? `Not finished: ${toFinish.join(' Then ')}`
        : settled
          ? `Verified. The verdict is ${WORDS[v.outcome]}: ${MEANS[v.outcome]}. Exit 0 means the verdict is genuine, whatever it says; it does not mean the work was accepted.`
          : `Verified, and NOT SETTLED: ${MEANS[v.outcome]}, so this verdict decides nothing. ${next}. Exit ${code}, not 0: nothing is settled.`,
    ],
  };
}

function report(code: number, parts: Parts, f: SignedVerdictFile | null, o: { why?: string; finished?: boolean; next?: string } = {}): Record<string, unknown> {
  const v = f?.verdict;
  const { why, finished, next } = o;
  return {
    format: 'verdict-check-1',
    result: f === null || code === EXIT.unverified ? 'not_verified' : finished ? 'verified' : 'not_finished',
    exit: code,
    meaning: 'result "verified" means every check below is ok. It does not mean the work was accepted: read verdict.accepted. Exit 0 only for a verified ACCEPTED or REJECTED; a verified NOT SETTLED exits 2 while an attempt is left, else 4.',
    checks: Object.fromEntries(PARTS.map((p) => [p, { ...parts[p], ...(p === 'file' && f ? { judgedSha256: f.work.workSha256 } : {}) }])),
    verdict: v ? { outcome: v.outcome, accepted: v.outcome === 'accept', settled: v.outcome !== 'inconclusive', attempt: v.attempt, attempts: v.attempts, termsId: v.termsId, adjudicator: v.adjudicator, decidedAt: v.decidedAt } : null,
    ...(next ? { next } : {}),
    ...(why ? { why } : {}),
  };
}

export async function main(args: string[]): Promise<number> {
  let file: string | undefined;
  let judge: string | undefined;
  let work: string | undefined;
  let asJson = false;
  try {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { judge: { type: 'string' }, work: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
    if (values.help) {
      console.log(USAGE);
      return 0;
    }
    [file, judge, work, asJson] = [positionals[0], values.judge, values.work, values.json ?? false];
    if (!file || positionals.length > 1) throw new Error('name one verdict file');
    if (judge !== undefined && !/^0x[0-9a-fA-F]{40}$/.test(judge)) throw new Error('--judge takes an address: 0x and 40 hex characters');
  } catch (e) {
    console.error(`${(e as Error).message}\n${USAGE}`);
    return EXIT.refused;
  }
  let json: unknown;
  let bytes: Uint8Array | undefined;
  try {
    const raw = readFileSync(file);
    if (raw.length > MAX_FILE_BYTES) throw new Error(`it is larger than ${MAX_FILE_BYTES} bytes`);
    json = JSON.parse(raw.toString('utf8'));
    if (work !== undefined) bytes = new Uint8Array(readFileSync(work));
  } catch (e) {
    console.error(`cannot read the file: ${plain((e as Error).message, 200)}`);
    return EXIT.refused;
  }
  const r = await checkFile(json, { ...(judge ? { judge } : {}), ...(bytes ? { work: bytes } : {}) });
  console.log(asJson ? JSON.stringify(r.json, null, 2) : r.lines.join('\n'));
  return r.code;
}

if (isMain(import.meta.url, 'verdict-check')) process.exit(await main(process.argv.slice(2)));
