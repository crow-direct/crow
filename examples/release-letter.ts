import { readFileSync, writeFileSync } from 'node:fs';
import { checkBundle, decimalOf } from './evidence.ts';
import { isMain } from './entry.ts';
import { plain } from './plain.ts';
import { jcs, type Pin } from './verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
export const FORMAT = 'crow-release-letter/1';
export const ATTESTS =
  "This letter attests one verdict: the adjudicator both parties named in the signed terms judged one delivery against those terms. It attests no payment. No money moved through Crow, and the hold ran on a test network in test tokens with no value.";
export const PLACED_BY = ['agent', 'person'] as const;
export type Stated = { orderPlacedBy: (typeof PLACED_BY)[number]; invoice?: string };
const LETTER_KEYS = 'attests,facts,format,record,stated,verdict';
const INVOICE_MAX = 100;
const INVOICE = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/;
const SEALED_KEYS: Record<string, { verdict: string; criterion: string }> = {
  'coded-1': { verdict: 'criteria,dropped,format,injectionKinds,injectionRefs,injectionSuspected,overall', criterion: 'id,reasons,refs,score' },
  'prose-sealed-1': { verdict: 'criteria,format,injectionSuspected,overall', criterion: 'id,score' },
};
const keysOf = (o: J) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.keys(o).sort().join(',') : '');
const REPO = 'https://github.com/crow-direct/crow';
const SEPOLIA_CHAIN = 11155111;
const lc = (s: unknown) => String(s).toLowerCase();

export class Stop extends Error {
  readonly code: 1 | 2;
  constructor(message: string, code: 1 | 2 = 1) {
    super(message);
    this.code = code;
  }
}

export function statedOf(input: J): Stated {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Stop('stated must be an object', 1);
  const keys = Object.keys(input).sort().join(',');
  if (keys !== 'orderPlacedBy' && keys !== 'invoice,orderPlacedBy') throw new Stop('stated holds orderPlacedBy and, if given, invoice, and nothing else', 1);
  if (!(PLACED_BY as readonly string[]).includes(input.orderPlacedBy)) throw new Stop(`orderPlacedBy is ${PLACED_BY.join(' or ')}`, 1);
  if (input.invoice !== undefined && (typeof input.invoice !== 'string' || input.invoice.length > INVOICE_MAX || !INVOICE.test(input.invoice))) {
    throw new Stop(`invoice is 1 to ${INVOICE_MAX} printable ASCII characters with no leading or trailing space`, 1);
  }
  return input.invoice === undefined ? { orderPlacedBy: input.orderPlacedBy } : { orderPlacedBy: input.orderPlacedBy, invoice: input.invoice };
}

export function freeTextIn(record: J): string | null {
  const j = record?.judgment ?? {};
  if (j.redacted !== undefined) return 'the judgment record was redacted at settlement, so its hash no longer recomputes from the served body';
  if ((j.deterministic ?? []).some((x: J) => x?.detail !== undefined)) return "the judgment record carries a check's detail";
  if ((j.screen?.signals ?? []).some((x: J) => x?.detail !== undefined)) return "the judgment record carries a screen signal's detail";
  const sealed = (v: J) => {
    const shape = Object.hasOwn(SEALED_KEYS, String(v?.format)) ? SEALED_KEYS[String(v.format)] : undefined;
    return shape !== undefined && keysOf(v) === shape.verdict && Array.isArray(v.criteria) && v.criteria.every((c: J) => keysOf(c) === shape.criterion);
  };
  if ((j.panel?.members ?? []).some((m: J) => m?.verdict !== undefined && !sealed(m.verdict))) return "the judgment record carries a judge's prose";
  return null;
}

const money = (amount: string, token: string, pin: Pin) => ({
  token: lc(token),
  amount,
  shown: lc(token) === lc(pin.token.id) ? `${decimalOf(BigInt(amount), pin.token.decimals)} ${pin.token.symbol}` : `${amount} base units of token ${lc(token)}`,
});

export function factsOf(record: J, pin: Pin, decisionTx: string, decisionSignature: string) {
  const t = record.terms;
  const j = record.judgment;
  const events: J[] = record.events;
  const closing = events.find((e) => e.type === 'settlement.released' || e.type === 'settlement.refunded');
  const delivered = events.find((e) => e.type === 'delivery.submitted').payload;
  return {
    commitmentId: lc(record.commitmentId),
    chainId: pin.chain!.tokenDomain.chainId,
    rulesContract: lc(pin.chain!.rules),
    buyer: lc(t.buyer),
    seller: lc(t.seller),
    adjudicator: lc(j.adjudicator),
    role: j.role,
    policyId: t.adjudication.policyId,
    policyHash: lc(t.adjudication.policyHash),
    registryHash: lc(t.adjudication.registryHash),
    outcome: j.aggregate.decision,
    decidedAt: j.decidedAt,
    settled: closing.type,
    deliveryHash: lc(j.deliveryHash),
    plaintextSha256: delivered.plaintextSha256,
    ciphertextSha256: delivered.ciphertext.sha256,
    recordHash: lc(j.recordHash),
    notesHash: j.notes === undefined ? null : lc(j.notes.hash),
    decisionTx: lc(decisionTx),
    decisionSignature: lc(decisionSignature),
    checks: (j.deterministic as J[]).map((x) => ({ id: x.checkId, required: x.required, passed: x.passed })),
    screen: { flagged: j.screen?.flagged ?? false, signals: (j.screen?.signals ?? []).map((s: J) => s.kind) },
    panel: {
      ran: j.panel.ran,
      members: (j.panel.members as J[]).map((m) => ({
        judgeId: m.judgeId,
        family: m.family,
        model: m.model,
        status: m.status,
        overall: m.verdict?.overall ?? null,
        scores: (m.verdict?.criteria ?? []).map((c: J) => ({ id: c.id, score: c.score })) as { id: string; score: number }[],
      })),
    },
    reasons: j.aggregate.reasons as string[],
    weightedScore: j.aggregate.weightedScore ?? null,
    price: money(t.price.amount, t.price.token, pin),
    fee: money(t.adjudication.fee.amount, t.adjudication.fee.token, pin),
  };
}
export type Facts = ReturnType<typeof factsOf>;
export type Letter = { format: typeof FORMAT; attests: string; verdict: 'pass' | 'fail'; facts: Facts; stated: Stated; record: J };

async function checked(record: J, receipt?: J) {
  const why = freeTextIn(record);
  if (why) throw new Stop(`${why}. A letter carries no deal content, so this deal cannot have one.`, 1);
  const r = await checkBundle(record, { workOmitted: true, ...(receipt !== undefined ? { receipt } : {}) });
  if (!r.ok) throw new Stop(`the evidence check failed: ${r.lines.join(' ')}`, 1);
  return { r, facts: factsOf(record, r.pin, r.decideTx, r.decisionSignature) };
}

export async function makeLetter(bundle: J, stated: Stated): Promise<Letter> {
  const record = { ...bundle, ciphertext: '0x' };
  const { facts } = await checked(record);
  return { format: FORMAT, attests: ATTESTS, verdict: facts.outcome === 'accept' ? 'pass' : 'fail', facts, stated: statedOf(stated), record };
}

export async function checkLetter(letter: J, o: { receipt?: J } = {}): Promise<{ letter: Letter; lines: string[] }> {
  if (!letter || typeof letter !== 'object' || Object.keys(letter).sort().join(',') !== LETTER_KEYS || letter.format !== FORMAT) throw new Stop(`not a ${FORMAT} file with exactly its fields`, 1);
  if (letter.attests !== ATTESTS) throw new Stop('the attestation sentence is not the one this format fixes', 1);
  statedOf(letter.stated);
  const { r, facts } = await checked(letter.record, o.receipt);
  const verdict = facts.outcome === 'accept' ? 'pass' : 'fail';
  if (letter.verdict !== verdict) throw new Stop(`the letter says ${typeof letter.verdict === 'string' ? plain(letter.verdict).slice(0, 20) : 'no verdict'}; the signed decision is a ${verdict}`, 1);
  const given = letter.facts && typeof letter.facts === 'object' && !Array.isArray(letter.facts) ? letter.facts : {};
  const own = (o: J, k: string) => (Object.hasOwn(o, k) ? o[k] : undefined);
  const keys = [...new Set([...Object.keys(facts), ...Object.keys(given)])].sort();
  const differs = keys.filter((k) => own(facts, k) === undefined || own(given, k) === undefined || jcs(own(facts, k)) !== jcs(own(given, k)));
  if (differs.length) throw new Stop(`the letter's facts differ from its signed record at ${differs.map((k) => plain(k).slice(0, 40)).join(', ')}`, 1);
  return { letter: letter as Letter, lines: r.lines };
}

const md = (s: unknown) => plain(String(s)).replace(/[\\`*_[\]<>|#~]/g, '\\$&').replace(/([a-z0-9])(:\/\/)/gi, '$1\\$2').replace(/\b(www)\./gi, '$1\\.');
const net = (f: Facts) => (f.chainId === SEPOLIA_CHAIN ? 'Sepolia, a test network' : `chain ${f.chainId}`);
const checkList = (f: Facts) => f.checks.map((c) => `${c.id} ${c.passed ? 'passed' : 'failed'}${c.required ? '' : ' (optional)'}`).join(', ') || 'none';
const panelLine = (f: Facts) => (f.panel.ran ? `ran: ${f.panel.members.map((m) => `${m.judgeId} (${m.family}) ${m.overall ?? m.status}`).join(', ')}` : 'did not run');
const placed = (s: Stated) => (s.orderPlacedBy === 'agent' ? 'an agent' : 'a person');
const holdLine = (f: Facts) =>
  `${f.price.shown} price and ${f.fee.shown} adjudication fee; ${f.settled === 'settlement.released' ? "the price was released to the seller's payout address" : "the price was returned to the buyer's payment address"}`;
const CHECK = 'node examples/release-letter.ts check <the .letter.json file>';
const escaped = <T>(x: T): T =>
  (typeof x === 'string' ? md(x) : Array.isArray(x) ? x.map(escaped) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, escaped(v)])) : x) as T;

export function letterPage(letter: Letter): string {
  const l = { ...letter, facts: escaped(letter.facts), stated: escaped(letter.stated) };
  const f = l.facts;
  const pass = l.verdict === 'pass';
  return [
    pass ? '# Release letter: the delivery passed' : '# Verdict letter: the delivery failed',
    '',
    `**${ATTESTS}**`,
    '',
    pass
      ? 'The adjudicator found that the delivery meets the terms. Whether and how the buyer pays the seller is for the parties\' own agreement, outside Crow.'
      : 'The adjudicator found that the delivery does not meet the terms. Whether anything is owed is for the parties\' own agreement, outside Crow.',
    '',
    '| | |',
    '| --- | --- |',
    `| Deal (commitment ID) | ${f.commitmentId} |`,
    `| Verdict | ${pass ? 'Pass' : 'Fail'}, decided ${f.decidedAt} |`,
    `| Adjudicator | ${f.adjudicator}, the ${f.role} adjudicator in the signed terms |`,
    `| Buyer | ${f.buyer} |`,
    `| Seller | ${f.seller} |`,
    `| Delivery | delivery hash ${f.deliveryHash}; the work's SHA-256 ${f.plaintextSha256} |`,
    `| Checks | ${checkList(f)} |`,
    `| Judge panel | ${panelLine(f)} |`,
    `| Test hold on ${net(f)} | ${holdLine(f)} |`,
    `| Signed judgment record | ${f.recordHash} |`,
    '',
    '## Stated by whoever made this letter, checked by nobody',
    '',
    `- The order was placed by ${placed(l.stated)}.`,
    `- Invoice: ${l.stated.invoice === undefined ? '*not stated*' : l.stated.invoice}.`,
    '',
    '## How anyone can check this letter',
    '',
    `In a clone of ${REPO}, after \`pnpm install\`, run \`${CHECK}\`. It makes no network call and trusts no Crow site. It recomputes every line of the table above from the signed messages the letter carries: the seller's signed terms, the buyer's signed agreement and funding, the seller's signed delivery, and the adjudicator's signed decision and judgment record. It fails if one fact differs.`,
    '',
    `To confirm on the chain that the decision landed, add \`--receipt receipt.json\`, where \`receipt.json\` is the receipt of transaction ${f.decisionTx} from a ${f.chainId === SEPOLIA_CHAIN ? 'Sepolia' : `chain ${f.chainId}`} node you trust (\`eth_getTransactionReceipt\`).`,
    '',
    '## What this letter does not say',
    '',
    '- That an invoice was paid or is owed.',
    "- What the work contains. The letter holds hashes, never the work or the judges' words.",
    '',
  ].join('\n');
}

export function ownerReceiptPage(letter: Letter): string {
  const l = { ...letter, facts: escaped(letter.facts), stated: escaped(letter.stated) };
  const f = l.facts;
  const row = (cells: unknown[]) => `| ${cells.join(' | ')} |`;
  return [
    `# Owner receipt: deal ${f.commitmentId}`,
    '',
    `For the owner of the buyer's or the seller's agent. Built from the deal's signed judgment record, it holds hashes, states and outcomes, never the work. The deal ran on ${net(f)}: the amounts are test tokens with no value.`,
    '',
    '## Outcome',
    '',
    `- Verdict: **${l.verdict}** (${f.outcome}), by the ${f.role} adjudicator ${f.adjudicator}, decided ${f.decidedAt}, the time in its signed record.`,
    `- Hold: ${holdLine(f)}.`,
    `- Order placed by ${placed(l.stated)}, as whoever made this receipt stated; nobody checks it.`,
    '',
    '## Checks from the terms',
    '',
    row(['Check', 'Required', 'Result']),
    row(['---', '---', '---']),
    ...f.checks.map((c) => row([c.id, c.required ? 'yes' : 'no', c.passed ? 'passed' : 'failed'])),
    '',
    `Screen: ${f.screen.flagged ? `flagged (${f.screen.signals.join(', ')})` : 'not flagged'}.`,
    '',
    '## Judge panel',
    '',
    `Policy ${f.policyId} (${f.policyHash}), model registry ${f.registryHash}.`,
    '',
    ...(f.panel.ran
      ? [
          row(['Judge', 'Family', 'Model', 'Status', 'Overall', 'Scores (0 to 4)']),
          row(['---', '---', '---', '---', '---', '---']),
          ...f.panel.members.map((m) => row([m.judgeId, m.family, m.model, m.status, m.overall ?? 'none', m.scores.map((s) => `${s.id} ${s.score}`).join(', ') || 'none'])),
          '',
          `Weighted score: ${f.weightedScore === null ? 'none' : `${f.weightedScore} hundredths of a point`}.`,
        ]
      : ['The panel did not run.']),
    '',
    '## Reasons',
    '',
    ...f.reasons.map((r) => `- ${r}`),
    '',
    `The checks' and the judges' own words are sealed to the parties in the record's notes (hash ${f.notesHash ?? 'none: nothing was sealed'}). The buyer opens them with its encryption key: \`HOLDBACK_ENCRYPTION_KEY=<key> node examples/deal-record.ts ${f.commitmentId} --as buyer\`.`,
    '',
    '## Hashes and signatures',
    '',
    `- Delivery: ${f.deliveryHash}`,
    `- The work's SHA-256: ${f.plaintextSha256}; its ciphertext's: ${f.ciphertextSha256}`,
    `- Judgment record: ${f.recordHash}`,
    `- Decision transaction: ${f.decisionTx}`,
    `- Decision signature: ${f.decisionSignature}`,
    `- Rules contract: ${f.rulesContract} on chain ${f.chainId}`,
    '',
    `Check this receipt and its letter: \`${CHECK} --page <this file>\`.`,
    '',
  ].join('\n');
}

const USAGE = [
  'release-letter: a letter and an owner receipt for one finished deal, from its signed record, and the check anyone can run on them.',
  'Usage:',
  '  node examples/release-letter.ts make <evidence bundle> --placed-by agent|person [--invoice <reference>] [--out <name>]',
  '  node examples/release-letter.ts check <name>.letter.json [--receipt <chain receipt>] [--page <file>]...',
  'make writes <name>.letter.json, <name>.letter.md and <name>.owner-receipt.md; <name> defaults to the bundle file without .json.',
  'The bundle comes from: node examples/evidence.ts fetch <commitment ID> --terms <your signed terms> --out deal.json',
  'The letter attests the verdict, never a payment. It leaves out the work. --placed-by and --invoice are your statements; nobody checks them.',
  'Neither command uses the network. Exit 0 written or true; 1 refused or false; 2 could not run.',
].join('\n');

export async function main(argv: readonly string[], io = { out: (s: string) => console.log(s), err: (s: string) => console.error(s) }): Promise<number> {
  const help = (a: string | undefined) => a === '--help' || a === '-h';
  if (argv.some(help)) {
    (help(argv[0]) ? io.out : io.err)(USAGE);
    return help(argv[0]) ? 0 : 2;
  }
  try {
    const [cmd, target, ...rest] = argv;
    const values = (name: string) => rest.flatMap((a, i) => (a === name && i % 2 === 0 ? [rest[i + 1]] : []));
    const one = (name: string) => {
      const v = values(name);
      if (v.length > 1) throw new Stop(`${name} is given more than once`, 2);
      if (v.length && v[0] === undefined) throw new Stop(`${name} needs a value`, 2);
      return v[0];
    };
    const known = cmd === 'make' ? ['--placed-by', '--invoice', '--out'] : ['--receipt', '--page'];
    for (let i = 0; i < rest.length; i += 2) if (!known.includes(rest[i]!)) throw new Stop(`unknown option ${plain(rest[i]!).slice(0, 40)}`, 2);
    if (!target) throw new Stop('give a bundle or a letter file', 2);
    const read = (f: string) => JSON.parse(readFileSync(f, 'utf8')) as J;
    if (cmd === 'make') {
      const placedBy = one('--placed-by');
      if (!(PLACED_BY as readonly string[]).includes(placedBy ?? '')) throw new Stop('--placed-by agent or --placed-by person is required: say who placed the order', 2);
      const invoice = one('--invoice');
      const letter = await makeLetter(read(target), { orderPlacedBy: placedBy as Stated['orderPlacedBy'], ...(invoice !== undefined ? { invoice } : {}) });
      const name = one('--out') ?? target.replace(/\.json$/, '');
      const file = `${name}.letter.json`;
      writeFileSync(file, `${JSON.stringify(letter, null, 2)}\n`);
      writeFileSync(`${name}.letter.md`, letterPage(letter));
      writeFileSync(`${name}.owner-receipt.md`, ownerReceiptPage(letter));
      io.out([
        `Wrote ${file}, ${name}.letter.md and ${name}.owner-receipt.md: verdict ${letter.verdict} on commitment ${letter.facts.commitmentId}.`,
        'They attest the verdict, not a payment, and carry no work. Anyone checks them with:',
        `  node examples/release-letter.ts check ${file} --page ${name}.letter.md --page ${name}.owner-receipt.md`,
      ].join('\n'));
      return 0;
    }
    if (cmd !== 'check') throw new Stop('the first word is make or check', 2);
    const receiptFile = one('--receipt');
    const text = readFileSync(target, 'utf8');
    const parsed = JSON.parse(text) as J;
    if (text !== `${JSON.stringify(parsed, null, 2)}\n`) throw new Stop('the letter file is not byte for byte as make writes it: a duplicate key, a reformat or an edit changes it', 1);
    const { letter, lines } = await checkLetter(parsed, receiptFile ? { receipt: read(receiptFile) } : {});
    const pages = values('--page').map((p) => {
      if (p === undefined) throw new Stop('--page needs a file', 2);
      const text = readFileSync(p, 'utf8');
      const which = text === letterPage(letter) ? 'the letter' : text === ownerReceiptPage(letter) ? 'the owner receipt' : null;
      return { p, which };
    });
    const bad = pages.filter((x) => x.which === null);
    const f = letter.facts;
    const out = [
      `${bad.length ? 'FAILED' : 'PASSED'}  The letter is true to its signed record: verdict ${letter.verdict} on commitment ${f.commitmentId}, decided ${f.decidedAt} by the ${f.role} adjudicator ${f.adjudicator}.`,
      ...pages.map((x) => (x.which ? `- ${plain(x.p)} is ${x.which}, word for word.` : `- ${plain(x.p)} is neither the letter nor the owner receipt this file makes: do not rely on it.`)),
      `- Stated, checked by nobody: the order was placed by ${placed(letter.stated)}${letter.stated.invoice === undefined ? '' : `; invoice ${plain(letter.stated.invoice)}`}.`,
      '- It attests the verdict only, not a payment.',
      '',
      ...lines,
    ];
    (bad.length ? io.err : io.out)(out.join('\n'));
    return bad.length ? 1 : 0;
  } catch (e) {
    if (e instanceof Stop) {
      if (e.code === 1) io.err(`FAILED  ${plain(e.message)}`);
      else io.err(`release-letter: ${plain(e.message)}\n${USAGE}`);
      return e.code;
    }
    io.err(`release-letter: could not run: ${plain(e instanceof Error ? e.message : String(e)).slice(0, 300)}. This says nothing about the deal.`);
    return 2;
  }
}

if (isMain(import.meta.url, 'release-letter')) main(process.argv.slice(2)).then((code) => (process.exitCode = code));
