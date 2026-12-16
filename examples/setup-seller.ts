import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { StandingOffer } from '@holdback/core';
import { getAddress, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Agent } from './agent.ts';
import { same } from './goal-kit.ts';
import { holdingKeyOf } from './seller-adapter.ts';
import { checkServedSettlement, jcs, knownPins } from './verify.ts';
import { plain as plainLine } from './plain.ts';
import { freePort, SAMPLE, SAMPLE_PRICE_UNITS, sampleAddresses } from './setup-sample-api.ts';
import { DELIVERY_LIMITS, FORMATS, hiddenCharacters, keyFileOf, readWorkFile, readWorkTemplate, readyPath, refuseEnvFile, TEMPLATE_EXAMPLE, WORK_DIR, workAddresses } from './setup-work-api.ts';

export type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const FILES = { state: 'crow.json', lock: 'crow.lock', ignore: '.gitignore', keys: 'keys', key: join('keys', 'signing.key'), configuration: 'adapter.json', template: 'template.json', journal: 'journal.json', marker: 'first-deal.started', releases: 'releases.checked', sampleTerms: join('sample', 'terms.json'), sampleResult: join('sample', 'result.csv'), sampleCut: join('sample', 'result-with-a-column-removed.csv'), deals: 'deals' };
export const CARD_FILE = 'agent.json';
export const TIMING = { offerExpiresInSec: 600, fundWithinSec: 900, deliverWithinSec: 3600, judgeWithinSec: 60, fallbackWithinSec: 60, appealWindowSec: 0, appealDecideSec: 60 };
export const RUBRIC_TIMING = { judgeWithinSec: 87_000, appealDecideSec: 87_000 };
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;

export interface Call {
  folder: string;
  operators: string[];
  testWorld: boolean;
  flags: Map<string, string>;
  say(line: Record<string, unknown>): void;
  note(line: Record<string, unknown>): void;
  hide(value: string, whole?: boolean): void;
}

export interface FirstDeal {
  startedAt: string;
  buyer?: string;
  journalBefore?: string[];
  commitmentId?: string;
  state?: string;
  detail?: string;
  record?: string;
  endedAt?: string;
}

export interface State {
  crow: 'setup/1';
  role: 'seller';
  sells: 'sample' | 'template';
  work?: { price: string; format: string; deliverWithinSec: number };
  name: string;
  createdAt: string;
  keyStartedAt?: string;
  address?: string;
  payout?: { address: string; thisKey: boolean };
  card?: string;
  files?: { configuration?: string };
  steps: Record<string, string>;
  firstDeal?: FirstDeal;
  ended?: FirstDeal[];
  listing?: Listing;
  listingFailed?: { website: string; to: string; at: string; status: number | null; reason: string };
  standing?: StandingRecord[];
}

export interface StandingRecord {
  offerId: string;
  chainId: number;
  seller: StandingOffer['rules'];
  key: StandingOffer['rules'];
  salt: `0x${string}`;
  template: StandingOffer;
  signature: Hex;
  publishedAt: string;
  mandateUntil?: string;
  replacedAt?: string;
  revokeSignedAt?: string;
}

export type Listing = { website: string; to: string; at: string; status: number } | { skipped: true; at: string };

export function readState(folder: string): State | undefined {
  let text: string;
  try {
    text = readFileSync(join(folder, FILES.state), 'utf8');
  } catch {
    return undefined;
  }
  const s = JSON.parse(text) as State;
  if (s?.crow !== 'setup/1' || typeof s.steps !== 'object' || s.steps === null) throw new Error(`${FILES.state} is not a setup/1 state file`);
  return s;
}

export function writeWhole(path: string, text: string | Uint8Array, mode = 0o600): void {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  writeFileSync(tmp, text, { mode, flag: 'wx' });
  chmodSync(tmp, mode);
  renameSync(tmp, path);
}
export const writeState = (folder: string, s: State): void => writeWhole(join(folder, FILES.state), `${JSON.stringify(s, null, 2)}\n`);
const sha256 = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex');

const at = (path: string) => {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
};
export function keyPlaceProblem(folder: string): string {
  const keys = at(join(folder, FILES.keys)), key = at(join(folder, FILES.key));
  if (keys && (keys.isSymbolicLink() || !keys.isDirectory())) return `${FILES.keys}/ is ${keys.isSymbolicLink() ? 'a symbolic link' : 'not a folder'}: the key would be written, or read, somewhere else. Remove it; the setup makes ${FILES.keys}/ itself`;
  if (key && (key.isSymbolicLink() || !key.isFile())) return `${FILES.key} is ${key.isSymbolicLink() ? 'a symbolic link' : 'not a plain file'}: the setup reads no key through a link. Remove it`;
  return '';
}

export function readKey(folder: string): Hex {
  const wrong = keyPlaceProblem(folder);
  if (wrong) throw new Error(wrong);
  let key: string;
  try {
    key = readFileSync(join(folder, FILES.key), 'utf8').trim();
  } catch {
    throw new Error(`the folder has no ${FILES.key}: run the seller command first`);
  }
  if (!/^0x[0-9a-f]{64}$/.test(key)) throw new Error(`${FILES.key} does not hold one key: 0x and 64 lowercase hex characters`);
  return key as Hex;
}
export const addressOf = (key: Hex): string => privateKeyToAccount(key).address.toLowerCase();
export const holdingAddressOf = (key: Hex): string => addressOf(holdingKeyOf(key));

export function formsOf(key: string): string[] {
  const hex = key.replace(/^0x/, '').toLowerCase();
  const bytes = Buffer.from(hex, 'hex');
  return [hex, hex.toUpperCase(), bytes.toString('base64'), bytes.toString('base64url'), bytes.toString('base64').replace(/=+$/, '')];
}

export function realPath(path: string): string {
  let existing = resolve(path);
  const rest: string[] = [];
  while (!existsSync(existing) && dirname(existing) !== existing) {
    rest.unshift(basename(existing));
    existing = dirname(existing);
  }
  return join(realpathSync(existing), ...rest);
}
const inside = (child: string, parent: string): boolean => {
  const r = relative(parent, child);
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
};
const SYNCED = [/^Dropbox/i, /^OneDrive/i, /^Google ?Drive/i, /^iCloud ?Drive/i, /^Mobile Documents$/i, /^CloudStorage$/i, /^Nextcloud/i, /^pCloud ?Drive/i, /^Syncthing$/i, /^Box( Sync)?$/i];

export function placeProblems(folder: string, card: string): Array<{ flag: string; detail: string }> {
  const out: Array<{ flag: string; detail: string }> = [];
  const real = realPath(folder), realCard = realPath(card);
  for (let dir = real; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) {
      out.push({ flag: '--allow-git', detail: `${real} is inside the git work tree at ${dir}: a commit there could carry the key. Choose a folder outside it with --folder, or pass --allow-git to keep this one (its .gitignore covers keys/).` });
      break;
    }
    if (dirname(dir) === dir) break;
  }
  const synced = real.split(sep).find((part) => SYNCED.some((re) => re.test(part)));
  const icloud = process.platform === 'darwin' ? ['Desktop', 'Documents'].find((name) => inside(real.toLowerCase(), realPath(join(homedir(), name)).toLowerCase())) : undefined;
  if (synced) out.push({ flag: '--allow-synced', detail: `${real} is under ${synced}, a folder a sync service copies to other machines: the key would go with it. Choose another folder with --folder, or pass --allow-synced to keep this one.` });
  else if (icloud) out.push({ flag: '--allow-synced', detail: `${real} is under your ${icloud} folder, which iCloud copies to other machines when its Desktop and Documents option is on: the key would go with it. Choose another folder with --folder, or pass --allow-synced to keep this one.` });
  if (inside(real.toLowerCase(), realCard.toLowerCase()) || inside(realCard.toLowerCase(), real.toLowerCase())) out.push({ flag: '--allow-served', detail: `${real} and the card's folder ${realCard} hold one another: a folder that is served would hold keys/. Choose a card folder outside it with --card, or pass --allow-served to keep both.` });
  return out;
}

export class LockHeld extends Error {
  readonly pid: number;
  constructor(message: string, pid: number) {
    super(message);
    this.pid = pid;
  }
}

export async function locked<T>(folder: string, waitMs: number, body: () => T | Promise<T>): Promise<T> {
  const lock = join(folder, FILES.lock);
  for (const end = Date.now() + waitMs; ; await new Promise((r) => setTimeout(r, 100))) {
    try {
      writeFileSync(lock, `${process.pid}\n`, { flag: 'wx', mode: 0o600 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    let pid = NaN;
    try {
      pid = Number(readFileSync(lock, 'utf8').trim());
    } catch {
      continue;
    }
    let gone = pid === process.pid;
    if (!gone && Number.isSafeInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0);
      } catch (e) {
        gone = (e as NodeJS.ErrnoException).code === 'ESRCH';
      }
    }
    if (gone) rmSync(lock, { force: true });
    else if (Date.now() >= end) throw new LockHeld(`another run of this command${Number.isSafeInteger(pid) ? ` (process ${pid})` : ''} is working in ${folder}: wait for it to end. If none is, delete ${FILES.lock}`, pid);
  }
  try {
    return await body();
  } finally {
    rmSync(lock, { force: true });
  }
}

const QUESTIONS = {
  '--sample': `What do you sell? Pass --sample for Crow's sample product. For your own work pass --template <file>, a JSON file such as ${TEMPLATE_EXAMPLE}: price is base units of the test token (5000000 is 5.00 tUSDC), checks are the declarative checks of the commitment schema, ${DELIVERY_LIMITS}, and deliverWithinSec, the seconds from the offer to the delivery deadline, may be left out. Add --file <path> when the work is finished: every deal then delivers it once it is funded.`,
  '--payout': 'Where are you paid? Give an address whose key is not on this machine (--payout 0x...), or answer this-key (--payout this-key) to be paid at this folder\'s own standing address.',
};

class Refused extends Error {}

export async function seller(c: Call): Promise<number> {
  const folder = c.folder;
  const before = readState(folder);
  const kept = before !== undefined && before.steps['payout'] !== undefined && before.steps['key'] !== undefined && before.address !== undefined && before.payout !== undefined && at(join(folder, FILES.key))?.isFile() === true;
  const name = c.flags.get('--name') ?? (kept ? before.name : undefined) ?? 'seller';
  const templateGiven = c.flags.get('--template'), fileGiven = c.flags.get('--file');
  if (templateGiven !== undefined && c.flags.has('--sample')) throw new Error('give --sample or --template, not both. Nothing was made or sent');
  const sells: State['sells'] | undefined = templateGiven !== undefined ? 'template' : c.flags.has('--sample') ? 'sample' : kept ? before.sells : undefined;
  if (fileGiven !== undefined && sells !== 'template') throw new Error('--file names finished work for a folder that sells from a template: give --template <file> with it. Nothing was made or sent');
  const card = realPath(c.flags.get('--card') ?? (kept ? before.card : undefined) ?? `${folder}-card`);

  const payoutGiven = c.flags.get('--payout');
  const missing = [...(sells !== undefined ? [] : ['--sample' as const]), ...(payoutGiven !== undefined || kept ? [] : ['--payout' as const])];
  if (missing.length) {
    c.say({ step: 'seller', ok: false, exit: 3, missing: missing.map((flag) => ({ flag, question: QUESTIONS[flag] })), next: 'Ask the person each question, then run the same command again with each flag. Nothing was made or sent.' });
    return 3;
  }
  if (payoutGiven !== undefined && payoutGiven !== 'this-key') {
    let ok = /^0x[0-9a-fA-F]{40}$/.test(payoutGiven);
    if (ok && payoutGiven !== payoutGiven.toLowerCase() && payoutGiven.slice(2) !== payoutGiven.slice(2).toUpperCase()) {
      try {
        ok = getAddress(payoutGiven) === payoutGiven;
      } catch {
        ok = false;
      }
    }
    if (!ok) throw new Error('--payout takes this-key, or an address: 0x and 40 hex characters, with a valid checksum if in mixed case');
    if (payoutGiven.toLowerCase() === ZERO_ADDRESS) throw new Error(`--payout ${ZERO_ADDRESS} is the zero address, which nobody holds: a payment there is lost. Give an address whose key the person holds, or this-key`);
  }

  const template = templateGiven === undefined ? undefined : readWorkTemplate(templateGiven);
  const format = template?.deliverable.format ?? (kept ? before.work?.format : undefined);
  let finished: Uint8Array | undefined;
  if (fileGiven !== undefined) {
    refuseEnvFile(fileGiven, '--file');
    const read = readWorkFile(fileGiven, true, keyFileOf(folder));
    if (!read?.bytes) throw new Error(`--file: ${realPath(fileGiven)} ${read?.problem ?? 'is not there'}. Nothing was made or sent`);
    if (format === undefined) throw new Error('--file needs the template that says what format the work has: give --template <file> with it. Nothing was made or sent');
    finished = read.bytes;
  }

  const problems = placeProblems(folder, card).filter((p) => !c.flags.has(p.flag));
  if (problems.length) {
    for (const p of problems) c.say({ step: 'folder', ok: false, flag: p.flag, detail: p.detail });
    return 1;
  }

  mkdirSync(folder, { recursive: true, mode: 0o700 });
  try {
    return await locked(folder, 30_000, async () => {
      let state = readState(folder);
      const others = readdirSync(folder).filter((n) => n !== FILES.lock && !/^\.crow\.json\..*\.tmp$/.test(n));
      if (!state && others.length) throw new Refused(`${folder} is not empty and has no ${FILES.state}: the setup makes a folder of its own and adopts nothing that was put there (it holds ${others.slice(0, 5).join(', ')}). Choose an empty folder with --folder, or move those away`);
      const linked = keyPlaceProblem(folder);
      if (linked) throw new Refused(linked);
      chmodSync(folder, 0o700);
      if (state && state.sells !== sells) throw new Refused(`${folder} sells ${state.sells === 'sample' ? "Crow's sample" : 'work from a template'}, and a folder sells one kind for good. Make another folder for ${sells === 'sample' ? 'the sample' : 'your own work'} with --folder or --name`);
      if (template && state?.firstDeal?.commitmentId !== undefined && state.firstDeal.state === undefined) throw new Refused(`this folder's open deal ${state.firstDeal.commitmentId} was offered from the template it has: run first-deal to finish it, then give a new template`);
      state ??= { crow: 'setup/1', role: 'seller', sells: sells!, name, createdAt: new Date().toISOString(), steps: {} };
      state.card = card;
      const done = (step: string) => {
        state.steps[step] ??= new Date().toISOString();
        writeState(folder, state);
      };
      writeState(folder, state);
      if (!existsSync(join(folder, FILES.ignore))) writeFileSync(join(folder, FILES.ignore), '# Written by setup.mjs: the keys never go into a repository.\nkeys/\n');
      done('folder');

      const keysDir = join(folder, FILES.keys), keyFile = join(folder, FILES.key);
      if (!at(keysDir)) mkdirSync(keysDir, { mode: 0o700 });
      chmodSync(keysDir, 0o700);
      for (const n of readdirSync(keysDir)) if (/^\.signing\.key\..*\.tmp$/.test(n)) rmSync(join(keysDir, n), { force: true });
      if (at(keyFile)) {
        if (state.steps['key'] === undefined && state.keyStartedAt === undefined) throw new Refused(`${FILES.key} is in the folder, and ${FILES.state} does not say this setup made it: the setup adopts no key it did not make. Move that file away, then run the same command again`);
      } else {
        if (state.steps['key'] !== undefined) throw new Refused(`${FILES.state} says this setup made the key of ${state.address}, and ${FILES.key} is gone. Put the file back. To start over with a new key, use an empty folder (--folder)`);
        state.keyStartedAt = new Date().toISOString();
        writeState(folder, state);
        writeWhole(keyFile, `${generatePrivateKey()}\n`, 0o600);
      }
      chmodSync(keyFile, 0o600);
      const key = readKey(folder);
      c.hide(key);
      c.hide(holdingKeyOf(key));
      const address = addressOf(key);
      if (state.address !== undefined && state.address !== address) throw new Refused(`${FILES.key} is not the key ${FILES.state} names (${state.address}): this folder was changed by hand. Put the right file back, or use an empty folder (--folder)`);
      state.address = address;
      done('key');

      const earlier = kept ? state.payout : undefined;
      const payout = payoutGiven === undefined ? earlier! : payoutGiven === 'this-key' ? { address, thisKey: true } : { address: payoutGiven.toLowerCase(), thisKey: payoutGiven.toLowerCase() === address };
      const changed = earlier !== undefined && earlier.address !== payout.address;
      if (changed && existsSync(join(folder, FILES.marker))) throw new Refused(`this folder's first deal started, and its offer names ${earlier.address} as the payout address. For another payout address, make a new folder (--folder)`);
      state.payout = payout;
      done('payout');

      if (sells === 'sample') {
        if (!existsSync(join(folder, FILES.template))) writeWhole(join(folder, FILES.template), `${JSON.stringify(SAMPLE.template, null, 2)}\n`);
      } else if (template) {
        writeWhole(join(folder, FILES.template), `${JSON.stringify({ deliverable: template.deliverable, checks: template.checks }, null, 2)}\n`);
        state.work = { price: template.price, format: template.deliverable.format, deliverWithinSec: template.deliverWithinSec };
        writeState(folder, state);
      } else if (!state.work || !existsSync(join(folder, FILES.template))) {
        throw new Refused(`${folder} sells from a template, and ${FILES.template} or its price in ${FILES.state} is gone: run the seller command with --template <file> again`);
      }
      done('template');
      if (finished) {
        const dir = join(folder, WORK_DIR);
        if (at(dir)?.isSymbolicLink() || (at(dir) && !at(dir)!.isDirectory())) throw new Refused(`${WORK_DIR}/ is not a plain folder: the setup writes no work through a link. Remove it; the setup makes ${WORK_DIR}/ itself`);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeWhole(readyPath(folder, state.work!.format), finished);
      } else if (template) {
        for (const ext of Object.values(FORMATS)) rmSync(join(folder, WORK_DIR, `ready.${ext}`), { force: true });
      }
      const configFile = join(folder, FILES.configuration);
      const there = existsSync(configFile) ? readFileSync(configFile) : undefined;
      if (there && sha256(there) !== state.files?.configuration) throw new Refused(`${FILES.configuration} is not the file this setup wrote: it was changed, or another program put it there. The seller command keeps no configuration it did not write. Move that file away, then run the same command again to have it written anew`);
      if (!there || changed || template) {
        const port = there ? Number(new URL((JSON.parse(there.toString('utf8')) as J).sellerApi.quote).port) : await freePort();
        const own = sells === 'template' ? { sellerApi: workAddresses(port), scope: {}, timing: { ...TIMING, deliverWithinSec: state.work!.deliverWithinSec }, redelivery: { refetchEverySec: 0 } } : { sellerApi: sampleAddresses(port), scope: SAMPLE.scope, timing: TIMING };
        const text = `${JSON.stringify({ port: 0, sellerApi: own.sellerApi, template: FILES.template, scope: own.scope, signingKey: 'per-deal', payoutAddress: payout.address, timing: own.timing, rubricTiming: RUBRIC_TIMING, pollMs: 3000, ...('redelivery' in own ? { redelivery: own.redelivery } : {}) }, null, 2)}\n`;
        state.files = { ...state.files, configuration: sha256(text) };
        writeState(folder, state);
        writeWhole(configFile, text);
      }
      done('configuration');

      mkdirSync(card, { recursive: true });
      const draft = (): boolean => {
        try {
          return String((JSON.parse(readFileSync(join(card, CARD_FILE), 'utf8')) as J).status).startsWith('draft');
        } catch {
          return false;
        }
      };
      if (!existsSync(join(card, CARD_FILE)) || (template && draft())) {
        const sold = sells === 'template' ? { deliverable: (JSON.parse(readFileSync(join(folder, FILES.template), 'utf8')) as J).deliverable, amount: state.work!.price, scope: {} } : { deliverable: SAMPLE.template.deliverable, amount: SAMPLE_PRICE_UNITS, scope: SAMPLE.scope };
        writeWhole(join(card, CARD_FILE), `${JSON.stringify({ type: 'crow-agent', status: 'draft: not published, and no quote address yet', name, sells: [{ deliverable: sold.deliverable, price: { amount: sold.amount, unit: "base units of the settlement layer's test token" }, scope: sold.scope }] }, null, 2)}\n`, 0o644);
      }
      done('card');

      c.say({
        step: 'seller', ok: true, folder, card, address, payout: payout.address,
        keys: `${FILES.key} holds the signing key, mode 0600, on this machine only. Never read, print or copy it.`,
        ...(payout.thisKey ? { payoutNote: `Every deal names this folder's standing address ${address} as its payout address in its public terms, which links this folder's deals to one another. Its key is on this machine, in ${FILES.key}.` } : { payoutNote: `Every deal names ${payout.address} as its payout address in its public terms, which links this folder's deals to one another.` }),
        ...(template && hiddenCharacters(template) > 0 ? { templateWarning: `The template's deliverable or checks carry ${hiddenCharacters(template)} characters a person does not see on a screen. They become part of the public terms, which a buyer's agent and the adjudicators read. Remove them unless you mean them.` } : {}),
        ...(sells === 'template' ? { sells: 'template', work: { ...state.work!, ready: existsSync(readyPath(folder, state.work!.format)) ? readyPath(folder, state.work!.format) : null }, workNote: existsSync(readyPath(folder, state.work!.format)) ? `Every deal of this folder delivers ${readyPath(folder, state.work!.format)} once it is funded and the file passes the deal's checks.` : `No work is finished yet: first-deal stops once the deal is funded and prints where the work goes and when it is due. To test the checks first, run check --work <a sample of the work>.` } : {}),
        sent: 'nothing',
        next: "Next, the listing step: list --website <https URL> sends your website to Crow's list of who uses it, and list --skip declines. No deal depends on it. Then first-deal.",
      });
      return 0;
    });
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    c.say({ step: 'folder', ok: false, detail: `${e.message}. Nothing was sent.` });
    return 1;
  }
}

export function modeProblem(folder: string): string {
  const linked = keyPlaceProblem(folder);
  if (linked) return linked;
  if (process.platform === 'win32') return '';
  const mode = (p: string) => statSync(join(folder, p)).mode & 0o777;
  if (mode(FILES.keys) !== 0o700) return `${FILES.keys}/ has mode ${mode(FILES.keys).toString(8)}, not 700`;
  if (mode(FILES.key) !== 0o600) return `${FILES.key} has mode ${mode(FILES.key).toString(8)}, not 600`;
  return '';
}

const SEPOLIA_CHAIN_ID = 11155111;
export type Pin = ReturnType<typeof knownPins>[number];

export async function pinnedReader(c: Pick<Call, 'operators' | 'testWorld'>, nothing: string): Promise<{ reader: Agent; pin: Pin }> {
  const plain = (s: unknown) => plainLine(String(s ?? '')).slice(0, 300);
  const found = await new Agent(c.operators, generatePrivateKey(), crypto.getRandomValues(new Uint8Array(32))).trusted('/.well-known/holdback.json', (x: J) => ({ domain: x.domain, settlement: x.settlement ?? null, token: x.demo?.token?.id }));
  const pin = knownPins().find((p) => same(p.domain, found.domain));
  const sepolia = pin !== undefined && pin.domain.chainId === SEPOLIA_CHAIN_ID && pin.chain !== undefined;
  if (!c.testWorld && !sepolia) throw new Error(`these operators serve the EIP-712 domain ${plain(jcs(found.domain))}, not Crow's deployment on Sepolia (chain ${SEPOLIA_CHAIN_ID}). ${nothing}`);
  if (c.testWorld && (pin === undefined || sepolia)) throw new Error(`--test-world takes a local test world, and these operators serve the EIP-712 domain ${plain(jcs(found.domain))}. ${nothing}`);
  checkServedSettlement(pin!, found.settlement);
  if (found.token !== pin!.token.id) throw new Error(`these operators run no ${pin!.token.symbol} demo. ${nothing}`);
  return { reader: new Agent(c.operators, generatePrivateKey(), crypto.getRandomValues(new Uint8Array(32)), pin!.domain, pin!.chain), pin: pin! };
}
