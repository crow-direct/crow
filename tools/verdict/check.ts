import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { command, isMain } from '../../examples/entry.ts';
import { plain } from '../../examples/goal-kit.ts';
import { checkDraw, judgeLists, readSignedVerdict, sha256, verifySignedVerdict, type SignedVerdictFile } from '../../examples/signed-verdict.ts';
import { judgeLines, madeAlone, MEANS, row, ruleLines, standIns, WORDS } from './show.ts';

const inDownload = Object.hasOwn(globalThis, 'crowEntry');
const USAGE = [
  'check a signed verdict file on this computer. It sends nothing and needs no service.',
  `usage: ${inDownload ? command('verdict-check', import.meta.url) : 'pnpm verdict:check'} <file> [--judge <address>] [--work <file>]`,
  '  --judge  the address you expect to have judged; the check fails when it is another one, and is not finished without it (exit 2)',
  '  --work   the work itself; the check fails when it is not the work that was judged',
].join('\n');
const MAX_FILE_BYTES = 8 * 1024 * 1024;

export interface Checked {
  ok: boolean;
  finished: boolean;
  lines: string[];
}

export async function checkFile(json: unknown, o: { judge?: string; work?: Uint8Array } = {}): Promise<Checked> {
  const fails = (why: string): Checked => ({ ok: false, finished: true, lines: ['THIS VERDICT DOES NOT CHECK OUT', `   ${plain(why, 600)}`] });
  const parsed = readSignedVerdict(json);
  if (!parsed.ok) return fails(`the file is not a signed verdict: ${parsed.error.detail}`);
  const f: SignedVerdictFile = parsed.value;
  const signed = await verifySignedVerdict(f, o.judge ? { adjudicator: o.judge as `0x${string}` } : {});
  if (!signed.ok) return fails(signed.error.detail);
  if (o.work && sha256(o.work) !== f.work.workSha256) return fails('the work you gave is not the work that was judged: its SHA-256 differs');
  const draw = checkDraw(f, judgeLists());
  if (draw.state === 'differs') return fails('the judges in the record are not the ones the seed gives');
  const { verdict: v, terms } = f;
  const yes = (text: string) => row('ok', text);
  const alone = madeAlone(f);
  const signers = alone === true
    ? [...row('ONE PERSON', 'held both keys, and the signed terms say so. This verdict does not show that two people agreed.'), ...yes('both of that person\'s keys signed these terms')]
    : alone === 'unknown'
      ? [...yes('two keys signed these terms'), ...row('not known', 'whether one person held both keys: this file holds only a hash of the terms, not their text. Ask for the file with the terms in it.')]
      : yes('both sides signed these terms');
  const open = [
    ...(o.judge ? [] : ['WHO THE JUDGE IS']),
    ...(alone === 'unknown' ? ['WHETHER ONE PERSON HELD BOTH KEYS'] : []),
    ...(draw.state === 'unknown_registry' ? ['WHETHER THESE ARE THE RIGHT JUDGES'] : []),
    ...(o.work ? [] : ['WHICH FILE WAS JUDGED']),
  ];
  return {
    ok: true,
    finished: o.judge !== undefined,
    lines: [
      open.length === 0 ? 'THIS VERDICT CHECKS OUT' : `THE SIGNATURES IN THIS FILE MATCH. NOT CHECKED: ${open.join(', ')}`,
      ...signers,
      ...yes("the judge fixed its panel's seed before the seller signed the work"),
      ...yes('the judge signed this outcome and this record, and neither has changed since'),
      ...(draw.state === 'matches' ? yes(draw.seats < draw.pool ? `these ${draw.seats} judges are the ones the seed gives` : `the same ${draw.seats} judges sit on every panel, and these are they`) : []),
      ...(draw.state === 'unknown_registry' ? row('not checked', "whether these are the right judges: this copy of the tool does not hold the judge list the terms name") : []),
      ...(o.work ? yes('the work you gave is the work that was judged') : row('not checked', 'which work was judged: pass it with --work')),
      ...(o.judge ? yes('the judge is the one you expected') : row('not checked', `who the judge is: compare ${terms.adjudicator} with the address it publishes, or pass it with --judge`)),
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
      ...(o.judge ? [] : ['', 'Not finished: run it again with --judge <address>. Take the address from the judge, not from this file: anyone can sign a verdict as their own judge.']),
    ],
  };
}

export async function main(args: string[]): Promise<number> {
  let file: string | undefined;
  let judge: string | undefined;
  let work: string | undefined;
  try {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { judge: { type: 'string' }, work: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
    if (values.help) {
      console.log(USAGE);
      return 0;
    }
    [file, judge, work] = [positionals[0], values.judge, values.work];
    if (!file || positionals.length > 1) throw new Error('name one verdict file');
    if (judge !== undefined && !/^0x[0-9a-fA-F]{40}$/.test(judge)) throw new Error('--judge takes an address: 0x and 40 hex characters');
  } catch (e) {
    console.error(`${(e as Error).message}\n${USAGE}`);
    return 2;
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
    return 2;
  }
  const r = await checkFile(json, { ...(judge ? { judge } : {}), ...(bytes ? { work: bytes } : {}) });
  console.log(r.lines.join('\n'));
  return r.ok ? (r.finished ? 0 : 2) : 1;
}

if (isMain(import.meta.url, 'verdict-check')) process.exit(await main(process.argv.slice(2)));
