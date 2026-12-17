import { told } from './voice.ts';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Hex } from 'viem';
import { stateName, takeIn, theirWords, wordsIn } from './answers.ts';
import { dealRecord } from './deal-record.ts';
import { fromParty, sleep, TEST_BUYER } from './goal-kit.ts';
import { plain as plainLine } from './plain.ts';
import { dueAgain, RELEASE, releaseList, releaseNotice, RELEASES_URL, releasesUrl, underWay } from './release.ts';
import { dealKeyOf, holdingKeyOf, loadConfig, startSellerAdapter, type RunningAdapter } from './seller-adapter.ts';
import { runChecks } from './setup-check.ts';
import { list, listingAdvice, listingOf, LISTING_URL } from './setup-list.ts';
import { reasonLine } from './seller-refusal.ts';
import { SAMPLE, SAMPLE_PRICE_UNITS, startSampleApi } from './setup-sample-api.ts';
import { deliver } from './setup-deliver.ts';
import { publish } from './setup-publish.ts';
import { CF_DIR, CF_FILES, cloudflare, recordOf, sellerSha256 } from './setup-cloudflare.ts';
import { leave } from './setup-leave.ts';
import { checkCardFile, checkPublished, otherOriginsOf, type OwnWorker } from './setup-published.ts';
import { privateKeyToAccount } from 'viem/accounts';
import { startWorkApi, WORK_CREDENTIAL_ENV, workFor, workPath } from './setup-work-api.ts';
import { addressOf, FILES, formsOf, holdingAddressOf, locked, pinnedReader, readKey, readState, realPath, seller, writeState, writeWhole, type Call, type FirstDeal, type J, type State } from './setup-seller.ts';
import { commitmentIdOf, jcs } from './verify.ts';

const plain = (s: unknown, max = 300) => plainLine(String(s ?? '')).slice(0, max);

export const CROW_OPERATORS = ['https://api.crow.direct', 'https://api2.crow.direct'];
export const NOT_LIVE = 'test world: this is not the live service';
const ENDED = ['Released', 'Refunded', 'Expired', 'Settled', 'Defaulted'];
const BEFORE_HOLD = ['Offered', 'AcceptedByAdjudicator', 'Agreed'];
const OPEN_STAGES = ['offered', 'starting', 'start-unknown', 'started', 'refused', 'delivering'];
const NODE_SETTINGS = ['NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'NODE_USE_ENV_PROXY'];

const USAGE = [
  'setup.mjs: makes one Crow folder on this machine and runs its first deal. Test tokens only.',
  'usage: node setup.mjs <command> [flags]',
  '  seller --sample | --template <file> [--file <path>] --payout <address|this-key> [--card <path>] [--allow-git] [--allow-synced] [--allow-served]',
  '                makes the folder, then runs the check. It sends nothing. Exit 3: an answer is missing, named in one JSON object.',
  "                --sample sells Crow's sample. --template sells your own work: a JSON file with the deliverable, the price,",
  '                the checks and deliverWithinSec; --file names finished work, delivered once a deal is funded.',
  '  check [--work <file>]',
  '                runs the conformance check: one JSON line per check, exit 0 only when all pass. It sends nothing.',
  "                --work runs a template's checks on a sample of the work.",
  '  first-deal [--preview] [--again] [--buyer <url>]',
  "                prints what it sends and to whom, then sells one job to Crow's test buyer and follows it to its end.",
  '                From a template with no finished work, it stops once the deal is funded and prints where the work goes;',
  '                run again with the work there, it delivers.',
  '                --preview prints that and stops. --again offers a new deal after one that ended without a release.',
  '  deliver [--schedule]',
  "                one pass over the folder's funded deals, then it exits: it delivers each one whose work passes the agreed",
  '                checks, holds a file that fails and names each failing check, and prints the deadline of each still due.',
  '                Exit 4: a funded deal still waits for its work. --schedule prints the entry that runs it every 5 minutes.',
  '  publish [--offer-id <id>] [--expires <UTC time>] [--expect <hash>] [--preview | --replace | --revoke]',
  "                a template folder's standing offer. Without --expect it shows one filled example and exits 3, sending nothing;",
  '                with the --expect it printed, it signs that template for the seller contract and writes the card entry.',
  '                It needs no ETH; the first take deploys the contract.',
  '  cloudflare --config <file> --account <ID> --at <address> (--quote-credential | --open) --quotes-per-day <n> [--offer-id <id>] [--worker-file <path>]',
  "                a seller's own Worker on your Cloudflare account, for work shaped by each buyer's input: writes the deploy in",
  "                <folder>/cloudflare and the card's quote entry. Exit 3: an answer is missing. It sends nothing to the account.",
  "  cloudflare --key   after the person's deploy: pipes the Worker's own signing key to the account's secret store.",
  '  check --published <URL> [--other-origin <origin>,...]',
  '                reads a live card and its defaults over https, as a buyer would. It sends no quote.',
  "  leave         exports the Worker's journal, then removes the Worker; it refuses while a deal is open.",
  "  status        prints the folder's state. It reads no key and sends nothing.",
  '  list --website <https URL> | --skip [--list-at <url>]',
  "                sends the website, and nothing else, to Crow's list of who uses it; --skip declines and sends nothing.",
  '                No deal depends on it. Exit 3: the answer is missing. Default --list-at: ' + LISTING_URL + '.',
  '  --folder      the party\'s folder. Default: ~/.crow/<name>.',
  '  --name        the party\'s name, in the folder\'s default path and on its card. Default: seller.',
  `  --operators   two or more operator URLs, comma-separated. Default: ${CROW_OPERATORS.join(',')}.`,
  "  --buyer       the test buyer's URL. Default: " + TEST_BUYER + '.',
  '  --releases    where first-deal and deliver read whether a newer release of this file exists, deliver at most once a day.',
  `                Default: ${RELEASES_URL}. "off" reads nothing. It sends no address and no version, and nothing updates itself.`,
  '  --test-world  a local test world, never the live service. It needs --operators, first-deal needs --buyer and list needs --list-at; every line then says so.',
].join('\n');

export function clearAmbient(env: Record<string, string | undefined> = process.env): void {
  for (const name of Object.keys(env)) if (/^(HOLDBACK|CROW)_/.test(name) || name === 'NODE_TLS_REJECT_UNAUTHORIZED') delete env[name];
}

class WrongCall extends Error {}

const COMMON = { values: ['--folder', '--name', '--operators', '--releases'], switches: ['--test-world'] };
const OWN: Record<string, { values: string[]; switches: string[] }> = {
  seller: { values: ['--payout', '--card', '--template', '--file'], switches: ['--sample', '--allow-git', '--allow-synced', '--allow-served'] },
  check: { values: ['--work', '--published', '--other-origin'], switches: [] },
  cloudflare: { values: ['--config', '--account', '--at', '--quotes-per-day', '--offer-id', '--worker-file'], switches: ['--quote-credential', '--open', '--key'] },
  leave: { values: [], switches: [] },
  'first-deal': { values: ['--buyer'], switches: ['--again', '--preview'] },
  deliver: { values: ['--deployment'], switches: ['--schedule'] },
  publish: { values: ['--offer-id', '--expires', '--expect', '--deployment'], switches: ['--preview', '--replace', '--revoke'] },
  status: { values: [], switches: [] },
  list: { values: ['--website', '--list-at'], switches: ['--skip'] },
};
function flagsOf(command: string, args: readonly string[]): Map<string, string> {
  const values = [...COMMON.values, ...OWN[command]!.values], switches = [...COMMON.switches, ...OWN[command]!.switches];
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (flags.has(a)) throw new WrongCall(`${plain(a, 40)} is given twice`);
    if (switches.includes(a)) flags.set(a, 'yes');
    else if (values.includes(a) && args[i + 1] !== undefined && !args[i + 1]!.startsWith('--')) flags.set(a, args[++i]!);
    else throw new WrongCall(values.includes(a) ? `${a} needs a value` : `${plain(a, 40)} is not an option of ${command}`);
  }
  return flags;
}

const isHttp = (u: string): boolean => {
  try {
    return ['http:', 'https:'].includes(new URL(u).protocol);
  } catch {
    return false;
  }
};
const isLocal = (u: string): boolean => {
  const host = new URL(u).hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost') || /^127\./.test(host) || host === '::1' || host === '0.0.0.0' || host === '::' || /^::ffff:127\./.test(host)) return true;
  const inside = /^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (!inside) return false;
  const high = parseInt(inside[1]!, 16), low = parseInt(inside[2]!, 16);
  return high >> 8 === 127 || (high === 0 && low === 0);
};
const notLiveHost = (u: string): string => (new URL(u).protocol !== 'https:' ? 'is not https' : isLocal(u) ? 'is this machine' : '');
function operatorsOf(text: string | undefined, testWorld: boolean): string[] {
  if (text === undefined) {
    if (testWorld) throw new WrongCall("--test-world needs --operators: the test world's own operator URLs. Nothing was sent");
    return CROW_OPERATORS;
  }
  if (/[\x00-\x1f\x7f]/.test(text)) throw new WrongCall('--operators holds a line break or another control character. Nothing was sent');
  const list = text.split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
  if (list.length < 2 || !list.every(isHttp)) throw new WrongCall('--operators takes two or more http or https URLs, comma-separated');
  const hosts = list.map((u) => new URL(u).host.toLowerCase());
  const twice = hosts.find((h, i) => hosts.indexOf(h) !== i);
  if (twice !== undefined) throw new WrongCall(`--operators names ${plain(twice, 80)} twice: each operator is a host of its own. Nothing was sent`);
  if (!testWorld) for (const u of list) if (notLiveHost(u)) throw new WrongCall(`--operators: ${plain(u, 120)} ${notLiveHost(u)}. Without --test-world an operator is an https host that is not this machine. Nothing was sent`);
  return list;
}

function status(c: Call): number {
  const state = readState(c.folder);
  if (!state) {
    c.say({ step: 'status', folder: c.folder, exists: existsSync(c.folder) });
    return 0;
  }
  let open: Array<{ commitmentId: string; stage: string }> = [];
  try {
    const journal = JSON.parse(readFileSync(join(c.folder, FILES.journal), 'utf8')) as { deals?: Record<string, { stage?: string }> };
    open = Object.entries(journal.deals ?? {}).filter(([, d]) => OPEN_STAGES.includes(String(d.stage))).map(([id, d]) => ({ commitmentId: plain(id, 80), stage: plain(d.stage, 40) }));
  } catch {
  }
  const deal = (d: FirstDeal | undefined) => (d === undefined ? null : Object.fromEntries(Object.entries(d).filter(([k]) => k !== 'journalBefore').map(([k, v]) => [k, plain(v, 300)])));
  c.say({ step: 'status', folder: c.folder, exists: true, role: plain(state.role, 20), sells: plain(state.sells, 20), name: plain(state.name, 40), steps: Object.keys(state.steps).map((s) => plain(s, 40)), address: state.address === undefined ? null : plain(state.address, 42), payout: state.payout ? { address: plain(state.payout.address, 42), thisKey: state.payout.thisKey === true } : null, card: state.card === undefined ? null : plain(state.card, 300), ...(state.sells === 'template' ? { work: shown(state.work), workPath: openWorkPath(c.folder, state) } : {}), firstDeal: deal(state.firstDeal), ended: (state.ended ?? []).map(deal), openDeals: open, listing: shown(listingOf(state)), ...(failedListingOf(state) ? { listingFailed: shown(failedListingOf(state)) } : {}) });
  return 0;
}
const openWorkPath = (folder: string, state: State): string | null => {
  const id = state.firstDeal?.state === undefined ? state.firstDeal?.commitmentId : undefined;
  return state.work && typeof id === 'string' && /^0x[0-9a-f]{64}$/.test(id) && ['text/csv', 'application/json', 'text/plain', 'text/markdown'].includes(state.work.format) ? workPath(folder, id, state.work.format) : null;
};
const shown = (record: object | undefined): Record<string, unknown> | null =>
  record === undefined ? null : Object.fromEntries(Object.entries(record).filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v) || v === null).map(([k, v]) => [plain(k, 40), typeof v === 'string' ? plain(v, 300) : v]));
const failedListingOf = (state: { listingFailed?: unknown }): object | undefined => {
  const f = state.listingFailed as { website?: unknown } | null | undefined;
  return f !== null && typeof f === 'object' && !Array.isArray(f) && typeof f.website === 'string' ? f : undefined;
};

async function listStep(c: Call): Promise<number> {
  const skip = c.flags.has('--skip');
  const website = c.flags.get('--website');
  if (skip && website !== undefined) throw new WrongCall('give --website or --skip, not both. Nothing was sent');
  const given = c.flags.get('--list-at');
  if (given !== undefined && !isHttp(given)) throw new WrongCall('--list-at takes the address that receives the listing, such as ' + LISTING_URL);
  if (given !== undefined && (new URL(given).username !== '' || new URL(given).password !== '')) throw new WrongCall('--list-at must carry no user name and no password. Nothing was sent');
  if (skip || website === undefined) return list(c, { skip });
  const to = given ?? (c.testWorld ? undefined : LISTING_URL);
  if (to === undefined) throw new WrongCall("--test-world needs --list-at: the test world's own receiver of the listing. Nothing was sent");
  if (!c.testWorld && notLiveHost(to)) throw new WrongCall(`--list-at: ${urlLine(to)} ${notLiveHost(to)}. Without --test-world the receiver is an https host that is not this machine. Nothing was sent`);
  return list(c, { website, skip: false, to: new URL(to).href });
}

function oursOf(folder: string): { ours?: OwnWorker } {
  try {
    const rec = recordOf(readState(folder));
    if (!rec || rec.leftAt) return {};
    const b = JSON.parse(readFileSync(join(folder, CF_DIR, CF_FILES.bundle), 'utf8')) as { seller: { slug: string; card: unknown; config: unknown; files: unknown } };
    const key = readKey(folder);
    return { ours: { origin: `https://${rec.at}`, configSha256: sellerSha256(b.seller), workerAddress: rec.workerAddress, sign: (message) => privateKeyToAccount(key).signMessage({ message }) } };
  } catch {
    return {};
  }
}

function cardCheckOf(folder: string): Array<ReturnType<typeof checkCardFile>> {
  let card: string | undefined;
  try {
    card = readState(folder)?.card;
  } catch {
    return [];
  }
  if (card === undefined) return [];
  let text: string | undefined;
  try {
    text = readFileSync(join(card, 'agent.json'), 'utf8');
  } catch {
    text = undefined;
  }
  return [checkCardFile(text)];
}

async function check(c: Call): Promise<number> {
  const published = c.flags.get('--published');
  if (published === undefined && c.flags.has('--other-origin')) throw new WrongCall('--other-origin goes with --published');
  if (published !== undefined && c.flags.has('--work')) throw new WrongCall('give --published or --work, not both');
  const results = published !== undefined ? await checkPublished(published, { otherOrigins: otherOriginsOf(c.flags.get('--other-origin')), ...oursOf(c.folder) }) : [...(await runChecks(c.folder, { work: c.flags.get('--work') })), ...cardCheckOf(c.folder)];
  for (const r of results) c.say({ step: 'check', ...r });
  return results.every((r) => r.ok) ? 0 : 1;
}

const urlLine = (u: string): string => plain(new URL(u).href, 200);

async function buyerCard(url: string): Promise<{ buyer: string; encryptionPublicKey: string; intake: string }> {
  const card = (await fromParty(`${url}/agent.json`)).body;
  if (card?.type !== 'crow-buyer' || !/^0x[0-9a-fA-F]{40}$/.test(card.buyer ?? '') || !/^[A-Za-z0-9_-]{43}$/.test(card.buyerEncryptionPublicKey ?? '')) throw new Error(`${urlLine(url)}/agent.json is not a crow-buyer card with an address and an encryption key`);
  if (typeof card.intake?.api !== 'string' || !isHttp(card.intake.api) || new URL(card.intake.api).origin !== new URL(url).origin) throw new Error(`the card's intake is not on ${new URL(url).origin}`);
  return { buyer: String(card.buyer).toLowerCase(), encryptionPublicKey: card.buyerEncryptionPublicKey, intake: new URL(card.intake.api).href };
}

function previewLine(c: Call, state: State, key: Hex, buyerUrl: string): Record<string, unknown> {
  const payout = state.payout!;
  return {
    step: 'preview',
    sends: [
      { to: c.operators, what: 'reads only, as the deal goes: the discovery document, the club, the adjudicators, the settlement time and the deal by its commitment ID.' },
      { to: c.operators[0], what: `the faucet grant for this deal: the deal's fresh address, and ${holdingAddressOf(key)}, the one holding address every grant of this folder names.` },
      { to: c.operators, what: `the signed offer. The whole terms become public: the description, every check, the price, the deadlines, the adjudicators, the buyer's address, the deal's fresh address and the payout address ${payout.address}.` },
      { to: urlLine(buyerUrl), what: 'a read of its card, then the commitment ID.' },
      { to: c.operators, what: "the delivery: the encrypted work and its sealed keys. Its size, its time and its SHA-256 become public; its content does not." },
    ],
    payout: payout.thisKey
      ? `The payout address is this folder's standing address ${payout.address}. Every deal names it in its public terms, which links this folder's deals to one another, and its key is on this machine.`
      : `The payout address ${payout.address} is in the public terms of every deal, which links this folder's deals to one another.`,
    money: 'Test tokens only: nothing here is real money.',
  };
}

async function firstDeal(c: Call): Promise<number> {
  const state = readState(c.folder);
  if (!state || !state.payout || !state.address) {
    c.say({ step: 'first-deal', ok: false, detail: `${c.folder} has no finished ${FILES.state}: run the seller command first. Nothing was sent.` });
    return 1;
  }
  const again = c.flags.has('--again');
  const continued = !again && state.firstDeal?.commitmentId !== undefined && state.firstDeal.state === undefined ? state.firstDeal : undefined;
  const given = c.flags.get('--buyer')?.replace(/\/+$/, '');
  if (given !== undefined && !isHttp(given)) throw new WrongCall("--buyer takes the test buyer's URL, such as https://crow.direct/agents/test-buyer");
  if (continued && (continued.buyer === undefined || !isHttp(continued.buyer))) throw new Error(`${FILES.state} names no buyer for the deal it holds. Run first-deal --again to offer a new one. Nothing was sent`);
  if (continued && given !== undefined && new URL(given).href !== new URL(continued.buyer!).href) throw new WrongCall(`this folder's open deal was offered to ${urlLine(continued.buyer!)}: run first-deal without --buyer to continue it, or with --again to offer a new one. Nothing was sent`);
  const buyerUrl = continued?.buyer ?? given ?? (c.testWorld ? undefined : TEST_BUYER);
  if (buyerUrl === undefined) throw new WrongCall("--test-world needs --buyer: the test world's own test buyer. Nothing was sent");
  if (!c.testWorld && notLiveHost(buyerUrl)) throw new WrongCall(`--buyer: ${urlLine(buyerUrl)} ${notLiveHost(buyerUrl)}. Without --test-world the buyer is an https host that is not this machine. Nothing was sent`);

  if (c.flags.has('--preview')) {
    c.say({ ...previewLine(c, state, readKey(c.folder), buyerUrl), sent: 'nothing: this is the preview only. Run first-deal without --preview to send it.' });
    return 0;
  }
  return locked(c.folder, 0, () => runFirstDeal(c, state, buyerUrl, again));
}

async function writeRecord(c: Call, state: State, id: Hex, started: number): Promise<number> {
  const payout = state.payout!;
  let record = await dealRecord(id, { operators: c.operators, party: 'seller' });
  const count = (ok: boolean | null) => record.checks.filter((x) => x.ok === ok).length;
  const unsound = () => count(false) > 0 || record.disagreements.length > 0;
  const until = Date.now() + (c.testWorld ? 15_000 : 120_000);
  for (let i = 0; i < 10 && Date.now() < until && (unsound() || payeeOf(record, payout.address).wait); i++) {
    await sleep(c.testWorld ? 300 : 6000);
    record = await dealRecord(id, { operators: c.operators, party: 'seller' });
  }
  mkdirSync(join(c.folder, FILES.deals), { recursive: true });
  const file = join(c.folder, FILES.deals, `${id}.json`);
  writeWhole(file, `${JSON.stringify(record, null, 2)}\n`);
  const sound = !unsound();
  const payee = payeeOf(record, payout.address);
  state.firstDeal = { ...state.firstDeal!, ...(sound && payee.asAnswered ? { record: file } : {}) };
  writeState(c.folder, state);
  c.say({ step: 'record', ok: sound, file, checks: { passed: count(true), failed: count(false), notRun: count(null) }, operatorsAgree: record.disagreements.length === 0 });
  c.say({
    step: 'first-deal', ok: sound && payee.asAnswered, state: 'Released', commitmentId: id, buyer: plain(record.row.buyer, 42), paidTo: payee.paidTo === null ? null : plain(payee.paidTo, 42),
    payoutAddress: record.row.sellerPayoutAddress === null ? null : plain(record.row.sellerPayoutAddress, 42), ...(payee.note ? { detail: payee.note } : {}),
    price: record.row.price, transactions: (record.row.transactions ?? []).map((t) => plain(t, 200)), record: file, seconds: Math.round((Date.now() - started) / 1000),
  });
  return sound && payee.asAnswered ? 0 : 1;
}

export function payeeOf(record: { row: { paidTo: string | null; sellerPayoutAddress: string | null; outcome: string | null; price?: { amount?: unknown } | null }; checks: Array<{ check: string; ok: boolean | null }> }, answer: string): { paidTo: string | null; asAnswered: boolean; wait: boolean; note?: string } {
  const paidTo = record.row.paidTo;
  if (paidTo !== null) return { paidTo, asAnswered: paidTo === answer, wait: false, ...(paidTo === answer ? {} : { note: `The deal paid ${plain(paidTo, 42)}, not the payout address ${answer} this folder was given.` }) };
  const noPostings = record.checks.some((x) => x.check === 'postings follow the outcome' && x.ok === null);
  const named = record.row.sellerPayoutAddress;
  const passed = record.checks.some((x) => x.check === 'postings follow the outcome' && x.ok === true);
  if (record.row.outcome === 'Released' && record.row.price?.amount === '0' && passed) {
    return named === answer
      ? { paidTo: null, asAnswered: true, wait: false, note: `The deal released at a price of 0, so nothing was due to the seller. Its signed terms name ${answer}, the payout address this folder was given.` }
      : { paidTo: null, asAnswered: false, wait: false, note: `The signed terms of this deal pay ${plain(named, 42)}, not the payout address ${answer} this folder was given.` };
  }
  if (!noPostings) return { paidTo: null, asAnswered: false, wait: true, note: 'The deal is released, and the operators do not show its payment yet. Run the same command again to read the record anew.' };
  if (record.row.outcome === 'Released' && named === answer) return { paidTo: null, asAnswered: true, wait: false, note: `The operators' events for this deal carry no postings, so the record names no payee. The signed terms of this released deal pay ${answer}, the payout address this folder was given; the transactions show the transfer.` };
  return { paidTo: null, asAnswered: false, wait: false, note: `The signed terms of this deal pay ${plain(named, 42)}, not the payout address ${answer} this folder was given.` };
}

function markerTimeOf(file: string): number {
  try {
    const m = JSON.parse(readFileSync(file, 'utf8')) as { startedAtMs?: unknown; startedAt?: unknown };
    const ms = Number.isSafeInteger(m.startedAtMs) ? (m.startedAtMs as number) : Date.parse(String(m.startedAt));
    if (Number.isSafeInteger(ms) && ms > 0) return ms;
  } catch {
  }
  return Date.now();
}

async function runFirstDeal(c: Call, state: State, buyerUrl: string, again: boolean): Promise<number> {
  const started = Date.now();
  const save = (change: Partial<FirstDeal>) => {
    state.firstDeal = { startedAt: new Date().toISOString(), ...state.firstDeal, ...change };
    writeState(c.folder, state);
  };
  const giveUp = (how: string, detail: string, extra: Record<string, unknown> = {}): number => {
    save({ state: how, detail: plain(detail, 600), endedAt: new Date().toISOString() });
    c.say({ step: 'first-deal', ok: false, state: how, commitmentId: state.firstDeal?.commitmentId ?? null, ...extra, detail: `${plain(detail, 600)} Run first-deal --again to offer a new one.` });
    return 1;
  };
  const before = state.firstDeal;
  if (before?.state === 'Released') {
    if (before.record === undefined && /^0x[0-9a-f]{64}$/.test(String(before.commitmentId))) return writeRecord(c, state, before.commitmentId as Hex, started);
    c.say({ step: 'first-deal', ok: true, state: 'Released', commitmentId: before.commitmentId, record: before.record ?? null, detail: 'The first deal is done. Nothing was sent now.' });
    return 0;
  }
  if (before !== undefined && (before.state !== undefined || again)) {
    if (!again) {
      c.say({ step: 'first-deal', ok: false, state: plain(before.state, 40), commitmentId: before.commitmentId ?? null, detail: `The first deal ended without a release${before.detail ? `: ${plain(before.detail, 400)}` : '.'} Run first-deal --again to offer a new one. Nothing was sent now.` });
      return 1;
    }
    state.ended = [...(state.ended ?? []), { ...before, state: before.state ?? 'SetAside', endedAt: before.endedAt ?? new Date().toISOString() }];
    delete state.firstDeal;
    writeState(c.folder, state);
  }

  const results = await runChecks(c.folder);
  const failed = results.filter((r) => !r.ok);
  for (const r of failed) c.say({ step: 'check', ...r });
  if (failed.length) {
    c.say({ step: 'first-deal', ok: false, detail: `The check fails (${failed.map((r) => r.check).join(', ')}): fix it, then run check. Nothing was sent.` });
    return 1;
  }
  c.say({ step: 'check', ok: true, checks: results.map((r) => r.check) });

  const key = readKey(c.folder);
  const payout = state.payout!;
  const advice = listingAdvice(state);
  if (advice !== undefined) c.note({ step: 'list', advisory: true, detail: advice });
  c.say(previewLine(c, state, key, buyerUrl));

  const marker = join(c.folder, FILES.marker);
  if (!existsSync(marker)) {
    const now = Date.now();
    writeFileSync(marker, `${JSON.stringify({ step: 'marker', startedAt: new Date(now).toISOString(), startedAtMs: now, operators: c.operators, buyer: buyerUrl })}\n`);
  }
  c.note({ step: 'marker', file: marker, startedAtMs: markerTimeOf(marker), detail: 'The first deal starts: the next requests are the first that name this folder to the operators and the test buyer.' });
  save({ buyer: buyerUrl });

  const work = state.sells === 'template' ? state.work : undefined;
  if (state.sells === 'template' && !work) throw new Error(`${FILES.state} names no price for the work: run the seller command with --template again. Nothing was sent`);
  let api: { close(): Promise<void> } | undefined;
  let adapter: RunningAdapter | undefined;
  try {
    const { reader, pin } = await pinnedReader(c, 'Nothing was signed or offered');
    c.say({ step: 'discovery', ok: true, chainId: pin.domain.chainId, token: pin.token.symbol });

    const credential = randomBytes(24).toString('base64url');
    c.hide(credential, true);
    const config = { ...loadConfig(join(c.folder, FILES.configuration)), disclosure: 'public' as const, journal: join(c.folder, FILES.journal), quoteAuth: { kind: 'bearer' as const, env: 'CROW_SETUP_QUOTE' }, log: (line: string) => c.note({ step: 'adapter', log: line }) };
    const port = Number(new URL(String(config.sellerApi.quote)).port);
    const workCredential = randomBytes(24).toString('base64url');
    c.hide(workCredential, true);
    api = work ? await startWorkApi({ token: pin.token.id, price: work.price, folder: c.folder, format: work.format, credential: workCredential, port }) : await startSampleApi(pin.token.id, port);
    adapter = await startSellerAdapter(config, { HOLDBACK_KEY: key, HOLDBACK_OPERATORS: c.operators.join(','), CROW_RELEASES_URL: 'off', CROW_SETUP_QUOTE: credential, ...(work ? { [WORK_CREDENTIAL_ENV]: workCredential } : {}) });
    c.say({ step: 'adapter', ok: true, quote: `${adapter.url}/quote`, sells: state.sells });

    const card = await buyerCard(buyerUrl);
    const journal = () => adapter!.deals();
    const setAside = new Set((state.ended ?? []).map((e) => e.commitmentId));
    let id = state.firstDeal?.commitmentId as Hex | undefined;
    if (id === undefined && state.firstDeal?.journalBefore !== undefined) {
      const known = new Set(state.firstDeal.journalBefore);
      const gained = journal().filter((d) => !known.has(d.id) && !setAside.has(d.id) && OPEN_STAGES.includes(d.stage));
      if (gained.length === 1) id = gained[0]!.id;
    }
    const resumed = id !== undefined;
    if (id === undefined) {
      save({ journalBefore: journal().map((d) => d.id) });
      const answer = await fetch(`${adapter.url}/quote`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` }, body: JSON.stringify({ buyer: card.buyer, buyerEncryptionPublicKey: card.encryptionPublicKey, scope: work ? {} : SAMPLE.firstScope }), signal: AbortSignal.timeout(300_000) });
      const quote = (await answer.json().catch(() => null)) as J;
      if (answer.status !== 200 || !/^0x[0-9a-f]{64}$/.test(String(quote?.commitmentId))) throw new Error(`the adapter made no offer (status ${answer.status}): ${plain(quote?.detail ?? quote?.type, 400)}`);
      id = quote.commitmentId as Hex;
      save({ commitmentId: id });
      c.say({ step: 'offer', ok: true, commitmentId: id, price: { token: plain(quote.price?.token, 80), amount: plain(quote.price?.amount, 80) }, expiresAt: plain(quote.expiresAt, 40), buyer: card.buyer });
    } else {
      save({ commitmentId: id });
      c.say({ step: 'offer', ok: true, commitmentId: id, resumed: true, detail: 'This deal was offered by an earlier run: no second offer is made.' });
    }
    const deal = journal().find((d) => d.id === id);
    if (/^0x[0-9a-f]{64}$/.test(String(deal?.terms?.nonce))) c.hide(dealKeyOf(key, deal!.terms.nonce as Hex));

    let clock: { settlement: number; readAt: number } | undefined;
    const standing = async (): Promise<{ states: string[]; ended: string | undefined }> => {
      const states = await Promise.all(reader.sources().map((op) => reader.call('GET', `/v1/commitments/${id}`, undefined, op).then((s: J) => stateName(s.escrowState))));
      if (states.every((s) => s === states[0]) && ENDED.includes(states[0]!)) return { states, ended: states[0]! };
      const timing = deal?.terms?.timing;
      if (timing && states.every((s) => BEFORE_HOLD.includes(s))) {
        if (clock === undefined || c.testWorld || Date.now() - clock.readAt > 30_000) clock = { settlement: await reader.settlementNow(), readAt: Date.now() };
        const time = clock.settlement + (Date.now() - clock.readAt);
        if (time > Date.parse(timing.fundBy) || (states.some((s) => s !== 'Agreed') && time > Date.parse(timing.offerExpiresAt))) return { states, ended: 'Expired' };
      }
      return { states, ended: undefined };
    };
    let now: string[], ended: string | undefined;
    try {
      ({ states: now, ended } = await standing());
    } catch (e) {
      if (!resumed) throw e;
      return giveUp('Unknown', `The operators do not serve the deal this folder recorded (${plain(told(e), 200)}).`);
    }
    if (ended === undefined && (deal === undefined || (!OPEN_STAGES.includes(deal.stage) && deal.stage !== 'delivered'))) {
      return giveUp('SetAside', deal === undefined ? "This folder's journal does not hold the deal, so the adapter cannot deliver it." : `The adapter closed the deal${deal.note ? `: ${plain(deal.note, 300)}` : ''}.`);
    }

    if (ended === undefined && now.every((s) => ['Offered', 'AcceptedByAdjudicator'].includes(s))) {
      const served = await reader.trusted<J>(`/v1/commitments/${id}/terms`);
      const servedId = served.id;
      const terms = Object.fromEntries(Object.entries(served).filter(([k]) => k !== 'id' && k !== 'signatures')) as J;
      const lc = (v: unknown) => String(v).toLowerCase();
      const expected: Array<[string, unknown, unknown]> = [
        ['commitment ID', commitmentIdOf(terms), id], ['served ID', lc(servedId), id],
        ['payout address', lc(terms.sellerPayoutAddress), payout.address],
        ['seller', lc(terms.seller), addressOf(dealKeyOf(key, terms.nonce as Hex))],
        ['buyer', lc(terms.buyer), card.buyer], ['buyer payment address', lc(terms.buyerPaymentAddress), card.buyer], ['buyer encryption key', terms.buyerEncryptionPublicKey, card.encryptionPublicKey],
        ['price', jcs({ token: lc(terms.price?.token), amount: terms.price?.amount }), jcs({ token: lc(pin.token.id), amount: work ? work.price : SAMPLE_PRICE_UNITS })],
      ];
      const wrong = expected.find(([, got, want]) => got !== want);
      if (wrong) return giveUp('Withheld', `The signed offer's ${wrong[0]} is ${plain(wrong[1], 120)}, not ${plain(wrong[2], 120)}: the commitment ID was not sent to the buyer, and the offer expires by itself. Run check first.`);
      c.say({ step: 'terms', ok: true, payout: payout.address, seller: lc(terms.seller), buyer: card.buyer, detail: 'The offer every operator serves names the payout address you gave, this deal\'s own key as the seller, and the buyer\'s card.' });

      const posted = await fetch(card.intake, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commitmentId: id }), signal: AbortSignal.timeout(30_000) });
      const taken = (await posted.json().catch(() => null)) as J;
      if (posted.ok && taken !== null) takeIn('intake', taken, new URL(card.intake).host);
      const words = theirWords(new URL(card.intake).host, [taken?.error ?? taken?.detail, taken?.rule && `rule ${taken.rule}`].filter(Boolean).join(', '));
      if (words && posted.status !== 202 && posted.status !== 200) c.note({ step: 'post', unchecked: words });
      if (posted.status === 422 || posted.status === 400 || posted.status === 409) return giveUp('RefusedByBuyer', `The test buyer refused the offer (status ${posted.status}). The offer expires by itself.`);
      if (posted.status !== 202 && posted.status !== 200) throw new Error(`the test buyer answered ${posted.status}${Number.isSafeInteger(taken?.retryAfterSec) ? `; it asks to wait ${taken.retryAfterSec} s` : ''}`);
      c.say({ step: 'post', ok: true, to: urlLine(card.intake), detail: 'The test buyer took the offer: it agrees and funds once the adjudicator accepts.' });
    }

    let end = ended;
    for (const stop = Date.now() + (c.testWorld ? 120_000 : 1_200_000); end === undefined; await sleep(c.testWorld ? 250 : 3000)) {
      ({ states: now, ended: end } = await standing());
      if (end !== undefined) break;
      const live = journal().find((d) => d.id === id);
      if (work && live?.stage === 'closed') return giveUp('SetAside', `The adapter closed the deal${live.note ? `: ${plain(live.note, 300)}` : ''}.`);
      if (work && live && now.every((s) => s === 'Held') && ['offered', 'starting', 'started', 'refused'].includes(live.stage)) {
        const found = workFor(c.folder, id, work.format);
        const held = { step: 'first-deal', state: 'Held', commitmentId: id, deliverBy: plain(live.terms?.timing?.deliverBy, 40), workPath: found.path };
        const rerun = 'then run the same command again: it runs the agreed checks on the file and delivers it when they pass';
        if (found.problem) {
          c.say({ ...held, ok: false, detail: `The deal is funded, and the work cannot be delivered as it is: ${plain(found.problem, 400)}. Put the work at ${found.path} before ${held.deliverBy}, ${rerun}.` });
          return 1;
        }
        if (!found.bytes) {
          c.say({ ...held, ok: true, detail: `The deal is funded and waits for the work. Put the finished work at ${found.path} before ${held.deliverBy}, ${rerun}. Nothing is delivered until then; after the deadline the buyer may take its money back.` });
          return 0;
        }
        if (live.stage === 'refused' && live.refusedSha256 === createHash('sha256').update(found.bytes).digest('hex')) {
          const failed = (live.reason?.checks ?? []).map((k) => ({ check: plain(k.checkId, 60), required: k.required, outcome: k.outcome, message: plain(k.message, 300) }));
          c.say({ ...held, ok: false, failed, detail: `The work at ${found.from} was not delivered: ${live.reason ? plain(reasonLine(live.reason), 600) : 'the adapter refused it'}. Correct the file before ${held.deliverBy}, ${rerun}.` });
          return 1;
        }
      }
      if (Date.now() > stop) throw new Error(`the deal is still ${now.map((s) => plain(s, 40)).join(' / ')} after ${c.testWorld ? 120 : 1200} s`);
    }
    await adapter.close();
    adapter = undefined;
    if (end !== 'Released') {
      return giveUp(plain(end, 40), end === 'Expired' ? 'The offer expired before the buyer funded it.' : end === 'Refunded' ? 'The deal ended in a refund: the buyer has its money back.' : `The deal ended ${plain(end, 40)}.`);
    }
    save({ state: 'Released', endedAt: new Date().toISOString() });
    return await writeRecord(c, state, id, started);
  } catch (e) {
    const offered = state.firstDeal?.commitmentId !== undefined;
    if (wordsIn(e)) c.note({ step: 'first-deal', unchecked: wordsIn(e) });
    c.say({ step: 'first-deal', ok: false, commitmentId: state.firstDeal?.commitmentId ?? null, detail: `${plain(told(e), 900)}. ${offered ? 'Run the same command again: it continues this deal and makes no second offer.' : 'No offer was made. Fix what this line names, then run the same command again.'}` });
    return 1;
  } finally {
    await adapter?.close().catch(() => undefined);
    await api?.close().catch(() => undefined);
  }
}

export function releasesOf(c: Pick<Call, 'folder' | 'operators' | 'testWorld' | 'flags'>, command: string): string | null {
  if (!['first-deal', 'deliver'].includes(command) || c.flags.has('--preview') || c.flags.has('--schedule') || !existsSync(join(c.folder, FILES.state))) return null;
  const url = releasesUrl(c.testWorld ? [] : c.operators, c.flags.get('--releases'));
  if (command === 'first-deal') return existsSync(join(c.folder, FILES.marker)) ? url : null;
  const checked = join(c.folder, FILES.releases);
  return existsSync(checked) && !dueAgain(statSync(checked).mtimeMs, Date.now()) ? null : url;
}

async function listFor(c: Call, command: string) {
  const list = await releaseList(releasesOf(c, command));
  if (list && command === 'deliver') writeWhole(join(c.folder, FILES.releases), `${new Date().toISOString()}\n`);
  return list;
}

function nothingUnderWay(folder: string): boolean {
  const file = join(folder, FILES.journal);
  if (!existsSync(file)) return true;
  const journal = JSON.parse(readFileSync(file, 'utf8')) as { deals?: Record<string, Parameters<typeof underWay>[0]> };
  return !Object.values(journal.deals ?? {}).some((d) => underWay(d, Date.now()));
}

const COMMANDS: Record<string, (c: Call) => number | Promise<number>> = {
  seller: async (c) => {
    const made = await seller(c);
    return made === 0 ? check(c) : made;
  },
  check,
  'first-deal': firstDeal,
  deliver,
  publish,
  cloudflare: (c) => cloudflare(c),
  leave: (c) => leave(c),
  status,
  list: listStep,
};

export async function main(argv: readonly string[]): Promise<number> {
  clearAmbient();
  const [command, ...rest] = argv;
  const testWorld = rest.includes('--test-world') || command === '--test-world';
  const text = (s: string) => s.split('\n').map((l) => (testWorld ? `[${NOT_LIVE}] ${l}` : l)).join('\n');
  const hidden = new Set<string>();
  const json = (line: Record<string, unknown>) => {
    let out = JSON.stringify(testWorld ? { ...line, notLive: NOT_LIVE } : line);
    for (const form of hidden) out = out.split(form).join('[a secret, removed]');
    return out;
  };
  const say: Call['say'] = (line) => console.log(json(line));
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 18)) {
    console.error(text(`setup.mjs: this needs Node 22.18 or later; this is Node ${process.versions.node}. Nothing was made or sent.`));
    return 2;
  }
  const set = NODE_SETTINGS.find((name) => process.env[name]);
  if (set !== undefined) {
    console.error(text(`setup.mjs: ${set} is set in the environment. It changes how Node runs this file: it can load other code, trust another certificate authority, or send requests through a proxy. Run the command again without it, for example with: env -u ${set} node setup.mjs ... Nothing was made or sent.`));
    return 2;
  }
  if (command === '--help' || command === '-h') {
    console.log(text(USAGE));
    return 0;
  }
  try {
    if (command === undefined || !Object.hasOwn(COMMANDS, command)) throw new WrongCall(command === undefined ? 'name a command' : `${plain(command, 40)} is not a command of this file`);
    const flags = flagsOf(command, rest);
    const operators = operatorsOf(flags.get('--operators'), testWorld);
    const name = flags.get('--name') ?? 'seller';
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(name)) throw new WrongCall('--name takes 1 to 40 lowercase letters, digits and hyphens');
    const deployment = flags.get('--deployment');
    if (deployment !== undefined) {
      if (!testWorld) throw new WrongCall('--deployment pins a local test chain, and needs --test-world. Nothing was sent');
      let d: { chainId?: unknown };
      try {
        d = JSON.parse(readFileSync(deployment, 'utf8')) as { chainId?: unknown };
      } catch {
        throw new WrongCall('--deployment takes a deployment file in JSON. Nothing was sent');
      }
      if (d?.chainId !== 31337) throw new WrongCall("--deployment takes a local chain's deployment (chain 31337) only. Nothing was sent");
      process.env['HOLDBACK_DEPLOYMENT'] = JSON.stringify(d);
    }
    const folder = realPath(resolve(flags.get('--folder') ?? join(homedir(), '.crow', name)));
    const hide: Call['hide'] = (value, whole = false) => {
      for (const form of whole ? [value] : formsOf(value)) hidden.add(form);
    };
    if (command !== 'status' && command !== 'list' && existsSync(join(folder, FILES.key))) {
      try {
        const key = readKey(folder);
        hide(key);
        hide(holdingKeyOf(key));
      } catch {
      }
    }
    let named = false;
    const call: Call = { folder, operators, testWorld, flags, say: (line) => ((named ||= line['commitmentId'] !== undefined), say(line)), note: (line) => console.error(json(line)), hide };
    const code = await COMMANDS[command]!(call);
    const notice = await releaseNotice(listFor(call, command).catch(() => null), () => code === 0 && !(command === 'deliver' && named) && nothingUnderWay(folder));
    if (notice) call.note({ step: 'release', release: RELEASE, detail: notice });
    return code;
  } catch (e) {
    if (e instanceof WrongCall) {
      console.error(`setup.mjs: ${text(`${e.message}.`)}\n${text(USAGE)}`);
      return 2;
    }
    if (wordsIn(e)) console.error(json({ step: plain(command, 40), unchecked: wordsIn(e) }));
    say({ step: plain(command, 40), ok: false, detail: plain(told(e), 900) });
    return 1;
  }
}
