import { readFileSync, writeFileSync } from 'node:fs';
import { isMain } from './entry.ts';
import { commitmentIdOf, jcs } from './verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const BODIES_FROM = "the party's own copy of the signed terms, which hashes to the commitment ID";

type Io = { out: (s: string) => void; err: (s: string) => void };

class Stop extends Error {
  readonly code: 1 | 2;
  constructor(message: string, code: 1 | 2) {
    super(message);
    this.code = code;
  }
}
const refuse = (m: string): never => {
  throw new Stop(m, 1);
};
const lc = (s: unknown) => String(s).toLowerCase();
const lowerHex = (v: J): J => JSON.parse(JSON.stringify(v ?? null), (_k, x) => (typeof x === 'string' && /^0x[0-9a-fA-F]+$/.test(x) ? x.toLowerCase() : x));
const idOf = (t: J): string | null => {
  try {
    return lc(commitmentIdOf(t));
  } catch {
    return null;
  }
};

export function withTerms(record: J, own: J): J {
  if (record?.record !== 'holdback-deal-record/1') refuse('the record is not a deal record (holdback-deal-record/1)');
  const id = lc(record.commitmentId);
  if (!/^0x[0-9a-f]{64}$/.test(id)) refuse('the record names no commitment ID');
  const t = record.terms;
  if (!t || typeof t !== 'object' || t.byOperator !== undefined || !t.signed) refuse('the record holds no agreed signed terms: write it again when every operator serves the same terms');
  if (idOf(t.signed) !== id) refuse(`the record's signed terms hash to ${idOf(t.signed) ?? 'nothing (malformed)'}, not the commitment ID ${id}: the record was changed after it was written`);
  if (!own || typeof own !== 'object') refuse('the terms file is not a JSON object');
  if (own.prunedTerms !== undefined || own.deliverable === undefined || own.acceptance === undefined) refuse('the terms file holds no bodies: give the offer you signed or approved, with its deliverable and acceptance');
  const mine = idOf(own);
  if (mine !== id) refuse(`the terms file is not this deal's signed terms: it hashes to ${mine ?? 'nothing (malformed)'}, not the commitment ID ${id}`);
  const rest = (x: J, drop: string[]) => jcs(lowerHex(Object.fromEntries(Object.entries(x).filter(([k]) => !drop.includes(k)))));
  const kept = Object.fromEntries(Object.entries(t.signed).filter(([k]) => !['deliverable', 'acceptance', 'prunedTerms'].includes(k)));
  if (rest(own, ['id', 'signatures', 'deliverable', 'acceptance']) !== rest(kept, [])) refuse("the terms file differs from the record's signed terms in a field outside the description and checks, which the signature does not cover");
  const signed = { ...kept, deliverable: own.deliverable, acceptance: own.acceptance };
  if (idOf(signed) !== id) refuse(`the record's terms with your description and checks hash to ${idOf(signed) ?? 'nothing (malformed)'}, not the commitment ID ${id}`);
  return { ...record, terms: { ...t, signed, bodiesFrom: BODIES_FROM } };
}

const USAGE = [
  "record-terms: puts the terms' description and checks back into a deal record from your own copy of the signed terms.",
  'Usage:',
  '  node examples/record-terms.ts <deal record> <terms file> [--out <file>]',
  'Once a deal is final the operators serve only the hashes of its description and checks (ADR-0058), so a record written',
  '  after that lacks them. The terms file is the offer you signed or approved: it must hash to the record\'s commitment ID',
  '  and match the record\'s signed terms in every other field. Only its description and checks enter the record.',
  'No network. Writes the record with the bodies to --out, else to stdout. Exit 0 written; 1 refused, nothing written; 2 could not run.',
].join('\n');

export async function main(argv: readonly string[], io: Io = { out: (s) => void process.stdout.write(s), err: (s) => void process.stderr.write(`${s}\n`) }): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    io.out(`${USAGE}\n`);
    return 0;
  }
  try {
    const [recordFile, termsFile, ...rest] = argv;
    if (!recordFile || !termsFile || recordFile.startsWith('--') || termsFile.startsWith('--')) throw new Stop('give the deal record, then the terms file', 2);
    if (rest.length && (rest.length !== 2 || rest[0] !== '--out')) throw new Stop('the only option is --out <file>', 2);
    const json = (file: string, what: string): J => {
      try {
        return JSON.parse(readFileSync(file, 'utf8'));
      } catch (e) {
        throw new Stop(`could not read the ${what} as JSON: ${(e as Error).message.slice(0, 120)}`, 2);
      }
    };
    const out = withTerms(json(recordFile, 'deal record'), json(termsFile, 'terms file'));
    const text = `${JSON.stringify(out, null, 2)}\n`;
    if (rest[1]) writeFileSync(rest[1], text);
    else io.out(text);
    io.err(`Record of ${out.commitmentId} written${rest[1] ? ` to ${rest[1]}` : ''} with the terms' description and checks from your own copy.`);
    return 0;
  } catch (e) {
    if (e instanceof Stop) {
      io.err(`record-terms: ${e.message}. Wrote nothing.${e.code === 2 ? `\n${USAGE}` : ''}`);
      return e.code;
    }
    io.err(`record-terms: could not run: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
}

if (isMain(import.meta.url, 'record-terms')) main(process.argv.slice(2)).then((code) => (process.exitCode = code));
