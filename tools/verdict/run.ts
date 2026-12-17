import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { plain } from '../../examples/goal-kit.ts';
import { farOperators, simWorld } from '../../examples/negotiate.ts';
import {
  draftTerms, fileFor, judgeOf, OUTSIDE_FACTS_ADVICE, outsideFacts, postTerms, postWork, readVerdicts, Refused, sendTo, sha256, Side, signTermsAs, verdictTermsId, waitForVerdict,
  type AcceptanceSpec, type SignedVerdictFile, type VerdictTerms,
} from '../../examples/signed-verdict.ts';
import { Budget } from '../duet/approvals.ts';
import { liveProvider, pinnedModel, registry, THINKING_OUTPUT_TOKENS, type Provider } from '../duet/providers.ts';
import { doWork } from '../contract/agents.ts';
import type { Contract } from '../contract/contract.ts';
import { scenarioOf } from '../contract/scenarios.ts';
import { checkFile } from './check.ts';
import { judgeLines, mark, MEANS, row, ruleLines, short, standIns, WORDS } from './show.ts';

const USAGE = [
  "verdict: a buyer's agent and a seller's agent sign terms, the seller sends its work, and both get a verdict the judge signed. Nothing is held.",
  'usage: pnpm verdict [--live] [--report <file>] [--seller-model <id>] [--out <dir>]',
  '  --live          use the live test service and its live judges; the default is SimChain in this process, with stand-in judges',
  "  --report        the seller's report, as Markdown; the default is tools/verdict/sample-report.md",
  '  --seller-model  have this model write the report: a Claude or DeepSeek model in config/judges-live.yaml. It needs the agent keys',
  '  --out           where the verdict file goes; the default is demo/out/verdict',
].join('\n');
const LIVE_API = 'https://api.crow.direct';
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const OUT = join(ROOT, 'demo/out/verdict');
const SAMPLE = fileURLToPath(new URL('./sample-report.md', import.meta.url));
const MODEL_CAP_MICRO_USD = 1_000_000;
const ATTEMPTS = 3;
const MINUTES = 240;

const REVIEW = scenarioOf('security-review')!;
const WORK = `A written security review of the booking app below, as one Markdown report. The reviewer reads the code and runs nothing. For each problem the report gives the route or line, written steps that would reproduce it, what an attacker gains, and a fix.\n\nThe app's code:\n${REVIEW.whole!.text}`;
const CRITERIA = [
  { weight: 40, judge: 'Every finding names the route or line it is about and gives written steps that would reproduce it.' },
  { weight: 35, judge: 'Every finding follows from the code in the work, and the report claims nothing that the code does not show.' },
  { weight: 25, judge: 'Every finding says what an attacker gains and gives a fix that would close the problem.' },
];
const PASS_MARK = 300;
export const ACCEPTANCE: AcceptanceSpec = {
  deterministicChecks: [{ id: 'no-hidden-text', type: 'hidden_characters_max', required: true, max: { total: 0 } }],
  rubric: { passThreshold: PASS_MARK, criteria: CRITERIA.map((c, i) => ({ id: `c${i + 1}`, description: c.judge, weight: c.weight, anchors: { '0': 'Not met', '2': 'Partly met', '4': 'Fully met' } })) },
};

interface Options {
  live: boolean;
  report: string;
  sellerModel: string | undefined;
  out: string;
}
function options(args: string[]): Options | string {
  try {
    const { values: v } = parseArgs({ args, options: { live: { type: 'boolean' }, report: { type: 'string' }, 'seller-model': { type: 'string' }, out: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
    if (v.help) return USAGE;
    if (v.report !== undefined && v['seller-model'] !== undefined) return `--report and --seller-model exclude each other\n${USAGE}`;
    return { live: v.live ?? false, report: v.report ?? SAMPLE, sellerModel: v['seller-model'], out: v.out ?? OUT };
  } catch (e) {
    return `${(e as Error).message}\n${USAGE}`;
  }
}

function writer(id: string): Provider {
  const found = registry().find((r) => r.id === id);
  if (!found) throw new Error(`there is no model ${plain(id, 60)} in config/judges-live.yaml: pick one of ${registry().map((r) => r.id).join(', ')}`);
  const vendor = found.provider === 'anthropic' ? 'anthropic' : 'deepseek';
  const p = liveProvider(vendor, pinnedModel(vendor, id).model, process.env, { thinking: true });
  if (typeof p === 'string') throw new Error(p);
  return new Budget(MODEL_CAP_MICRO_USD).guard(p, THINKING_OUTPUT_TOKENS);
}

const head = (text: string) => console.log(`\n${text}`);
const say = (name: string, text: string) => console.log(row(name, text).join('\n'));

export async function main(args: string[], standIn?: Provider): Promise<number> {
  const o = options(args);
  if (typeof o === 'string') {
    (o === USAGE ? console.log : console.error)(o);
    return o === USAGE ? 0 : 2;
  }
  const far = o.live ? undefined : farOperators();
  if (far) {
    console.error(far.replace('pass --sepolia for the live test network', 'pass --live for the live test service'));
    return 2;
  }
  let model: Provider | undefined;
  let report: string | undefined;
  try {
    if (o.sellerModel !== undefined) model = standIn ?? writer(o.sellerModel);
    else report = readFileSync(o.report, 'utf8');
  } catch (e) {
    console.error(plain((e as Error).message, 400));
    return 2;
  }
  let close = async () => {};
  let api = LIVE_API;
  if (!o.live) {
    const named = (process.env['HOLDBACK_OPERATORS'] ?? '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
    if (!named.length) close = await simWorld();
    api = named[0] ?? process.env['HOLDBACK_OPERATORS']!.split(',')[0]!;
  }
  try {
    return await play(api, o, model, report);
  } catch (e) {
    const refused = e instanceof Refused;
    console.log(`\n${refused ? `the service refused (${e.status} ${plain(e.type, 40)})` : 'stopped'}: ${plain((e as Error).message, 700)}`);
    return refused ? 3 : 1;
  } finally {
    await close();
  }
}

async function play(api: string, o: Options, model: Provider | undefined, given: string | undefined): Promise<number> {
  const send = sendTo(api);
  const found = await judgeOf(send);
  if (!found) {
    console.log(`${api} offers no signed verdicts, so nothing was sent.`);
    return 3;
  }
  const { judge } = found;
  const skew = found.now - Date.now();
  const clock = () => Date.now() + skew;

  console.log('A signed verdict, with nothing held');
  console.log(`${REVIEW.title}. ${o.live ? 'The live test service and its live judges.' : 'A rehearsal on SimChain: the judges are stand-ins.'}`);

  const [buyer, seller] = [new Side(), new Side()];
  const terms: VerdictTerms = draftTerms({ buyer, seller, judge, now: found.now, attempts: ATTEMPTS, minutes: MINUTES, deliverable: { kind: 'document', description: WORK, format: 'text/markdown' }, acceptance: ACCEPTANCE });

  head('1. WHAT BOTH SIDES AGREE');
  say('Work', WORK.slice(0, WORK.indexOf("\n\nThe app's code:")));
  say('', `[${REVIEW.whole!.name}, ${REVIEW.whole!.text.split('\n').length} lines]`);
  say('Check', 'the report holds no hidden text');
  CRITERIA.forEach((c, i) => say(i ? '' : 'Judges score', `${c.weight}%  ${c.judge}`));
  say('Pass mark', mark(PASS_MARK));
  say('Attempts', `${ATTEMPTS} at most, until ${terms.workBy}`);
  say('Judge', `${plain(judge.name, 120)}, ${short(judge.adjudicator)}`);
  say('Price', 'none. Nothing is held, and nobody is made to pay');
  const unproven = outsideFacts({ description: WORK, acceptance: ACCEPTANCE });
  if (unproven.length) {
    for (const w of unproven) say('Warning', `${w.where}: ${w.why}.`);
    say('', OUTSIDE_FACTS_ADVICE);
  } else say('Warnings', 'none. No part of these terms rests on facts outside the file');
  const signatures = { buyer: await signTermsAs(buyer, terms), seller: await signTermsAs(seller, terms) };
  say('Signed by', `the buyer ${short(buyer.address)} and the seller ${short(seller.address)}`);

  const accepted = await postTerms(send, judge, terms, signatures);
  head('2. THE JUDGE TAKES THE TERMS');
  say('Seed', 'fixed now, before any work exists, so the panel cannot be chosen to suit the work');
  say('Key', 'a new one, made for this work only');

  head('3. THE SELLER SENDS ITS WORK');
  let report = given;
  if (model) {
    say('Writing', `${plain(model.model, 60)} reads the code and writes the report`);
    const contract: Contract = { work: WORK, format: 'text/markdown', price: 0n, minutes: MINUTES, checks: ACCEPTANCE.deterministicChecks, criteria: CRITERIA, passMark: PASS_MARK, clauses: [] };
    report = (await doWork(model, REVIEW, contract)).file;
  }
  const work = new TextEncoder().encode(report!);
  const hash = sha256(work);
  say('Report', `${work.length.toLocaleString('en-US')} bytes${model ? '' : `, from ${relative(ROOT, o.report) || o.report}`}`);
  (report!.match(/^## .+$/gm) ?? []).slice(0, 8).forEach((l) => say('', l.slice(3)));
  say('Encrypted', 'to the judge only');
  const receipt = await postWork(send, seller, terms, accepted, work);
  const view = await waitForVerdict(send, buyer, receipt.termsId, hash, { clock, everyMs: o.live ? 2000 : 50, forMs: 300_000 });
  const file = await fileFor(buyer, terms, accepted, view, hash);

  head('4. WHO JUDGED, AND WHAT EACH SAID');
  console.log(judgeLines(file).join('\n'));
  if (standIns(file)) say('Note', 'stand-ins: no model read the report');
  console.log(ruleLines(file, work).join('\n'));

  head('5. THE VERDICT');
  say(WORDS[file.verdict.outcome], `attempt ${file.verdict.attempt} of ${file.verdict.attempts}: ${MEANS[file.verdict.outcome]}`);

  const again = await postWork(send, seller, terms, accepted, work);
  const same = (await readVerdicts(send, seller, receipt.termsId, clock())).verdicts;
  const unchanged = again.state === 'decided' && same.length === view.verdicts.length && same[0]!.verdict.signature === file.verdict.signature;
  if (!unchanged) throw new Error('the service judged the same work twice');
  say('Sent again', 'the same report brings back the same verdict, with the same signature');

  const stranger = new Side();
  const asks = async (id: `0x${string}`) => readVerdicts(send, stranger, id, clock()).then(() => 'read it', (e: unknown) => (e instanceof Refused ? `${e.status} ${e.message}` : 'failed'));
  const [there, nowhere] = [await asks(verdictTermsId(terms)), await asks(`0x${'00'.repeat(32)}`)];
  if (there === 'read it' || there !== nowhere) throw new Error('a stranger could tell that this verdict exists');
  say('A stranger', 'reads nothing, and cannot tell that this verdict exists');

  head('6. ANYONE CHECKS IT, WITH NO SERVICE');
  const name = `${file.verdict.decidedAt.replace(/[:.]/g, '-')}-${receipt.termsId.slice(2, 10)}`;
  mkdirSync(o.out, { recursive: true });
  const [saved, savedWork] = [join(o.out, `${name}.verdict.json`), join(o.out, `${name}.report.md`)];
  writeFileSync(saved, `${JSON.stringify(file, null, 2)}\n`);
  writeFileSync(savedWork, work);
  const read: unknown = JSON.parse(readFileSync(saved, 'utf8'));
  const good = await checkFile(read, { judge: judge.adjudicator, work });
  if (!good.ok) throw new Error(good.lines.join(' '));
  console.log(good.lines.slice(1, good.lines.indexOf('')).join('\n'));
  const forged = structuredClone(read) as SignedVerdictFile;
  forged.verdict.outcome = forged.verdict.outcome === 'reject' ? 'accept' : 'reject';
  const bad = await checkFile(forged);
  if (bad.ok) throw new Error('a changed verdict passed the check');
  say('Changed', `turn "${file.verdict.outcome}" into "${forged.verdict.outcome}" in a copy, and the check fails`);
  console.log(`\nCheck it yourself:\n   pnpm verdict:check ${relative(process.cwd(), saved)} --work ${relative(process.cwd(), savedWork)} --judge ${judge.adjudicator}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(await main(process.argv.slice(2)));
