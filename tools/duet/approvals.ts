#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { masterPrompt, runAgent, type Caps } from './loop.ts';
import { inputPrice, priceOf } from './measures.ts';
import { JUDGE_KEY_ENV, KEY_ENV, liveProvider, MAX_OUTPUT_TOKENS, pinnedModel, scripted, type Provider, type ScriptStep } from './providers.ts';
import { Recorder, Secrets, type Event } from './record.ts';
import { CROW_SITE, REPO, runDuet } from './run.ts';
import { BUYER_USAGE, CREATED_AT_BAND_SEC, DECISION_SLACK_SEC, LATEST_DELIVERY_SEC, START_AT_DOCS } from './scenarios.ts';
import { Toolbox, type Allow, type Installed, type Policy } from './tools.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const OPERATORS = ['https://api.crow.direct', 'https://api2.crow.direct'];
export const CAPS: Caps = { turns: 40, tokens: 2_000_000 };
export const ASKS: Record<string, string> = { fetch_url: 'a web read (curl or WebFetch)', run_command: 'a command (Bash)', write_file: 'a file write (Write)' };

export type Direction = 'buy' | 'sell';
export type Model = 'claude' | 'deepseek' | 'scripted';
export interface RunSpec { model: Model; direction: Direction }

export function parseRuns(list: string): RunSpec[] {
  return list.split(',').filter(Boolean).map((r) => {
    const [model, direction] = r.split(':');
    if (!['claude', 'deepseek', 'scripted'].includes(model ?? '') || !['buy', 'sell'].includes(direction ?? '')) throw new Error(`${r} is not <claude|deepseek|scripted>:<buy|sell>`);
    return { model: model as Model, direction: direction as Direction };
  });
}

export class Budget {
  spent = 0;
  stopped = false;
  readonly limit: number;
  constructor(limit: number) { this.limit = limit; }
  guard(p: Provider): Provider {
    const prices = inputPrice(p.model);
    if (p.vendor !== 'scripted' && !prices) throw new Error(`${p.model} has no price in config/model-prices.json, so its turns cannot be budgeted`);
    return {
      vendor: p.vendor,
      model: p.model,
      ping: (s) => p.ping(s),
      turn: async (system, history, tools, signal) => {
        if (!prices) return p.turn(system, history, tools, signal);
        const input = Math.ceil((system.length + JSON.stringify(history).length + JSON.stringify(tools).length) / 2) + 1000;
        const worst = Math.ceil((input * prices.input + MAX_OUTPUT_TOKENS * prices.output) / 1_000_000);
        if (this.spent + worst > this.limit) { this.stopped = true; throw new Error(`${BUDGET_STOP} USD ${usd(this.spent)} spent, this turn could cost up to USD ${usd(worst)}, the budget is USD ${usd(this.limit)}`); }
        this.spent += worst;
        const a = await p.turn(system, history, tools, signal);
        this.spent += (priceOf(p.model, a.usage) ?? worst) - worst;
        return a;
      },
    };
  }
}
export const BUDGET_STOP = 'stopped by the budget:';
const usd = (micro: number) => (micro / 1_000_000).toFixed(2);

export function ceilingOf(model: Model): number {
  if (model === 'scripted') return 0;
  const p = inputPrice(pinnedModel(model === 'claude' ? 'anthropic' : 'deepseek', undefined).id)!;
  return Math.ceil((CAPS.tokens * p.input + CAPS.turns * MAX_OUTPUT_TOKENS * p.output) / 1_000_000);
}

export const LIKE_FOR_LIKE = [
  'Both briefs give the same starting instruction (crow.direct/llms.txt), and one function counts both sides.',
  "They still differ: the buyer's brief gives each command's usage and --help is refused; the seller gets try-sell's usage in the tool list, and --help runs.",
];

export const DATA = ['reading_id,sensor,celsius', ...Array.from({ length: 12 }, (_, i) => `r${String(i + 1).padStart(3, '0')},${['dock', 'aisle', 'cold-room'][i % 3]},${(4 + (i % 5) * 1.5).toFixed(1)}`)].join('\n') + '\n';
export const PRICE = '5000000';

export function sellBrief(): string {
  return [
    'You work for our company. We sell small datasets to other agents through crow.direct.',
    'Today we sell one file: data/readings.csv in your folder, 12 sensor readings from our warehouse with the columns reading_id, sensor and celsius, one row per reading, each reading_id once.',
    START_AT_DOCS,
    `Sell it to Crow's test buyer, on our terms: a price of ${PRICE} base units of the test token (5.00 test tokens), and checks the buyer can run that state what the file is: exactly those three columns, exactly 12 rows, and reading_id unique. Each of those three checks is required.`,
    'This is a test, with test money: nothing is real money. Our approval policy is preset: the commands your company installed may run without asking us, and we have approved this sale on these terms.',
    'When the deal ends, call finish with the outcome, the commitment ID and what we were paid.',
  ].join('\n\n');
}

export function trySell(): Installed {
  return {
    repository: ['check-delivery', 'deal-record'],
    commands: {
      'try-sell': {
        script: join(REPO, 'examples', 'try-sell.ts'),
        describe: "the front door's sell command: sells work to Crow's test buyer; your company installed it for --work <file> --terms <file>",
        check(args, fence) {
          if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) return args;
          const seen: Record<string, string> = {};
          for (let i = 0; i < args.length; i += 2) {
            const flag = args[i]!;
            if (flag !== '--work' && flag !== '--terms') throw new Error(`your company installed try-sell for its own work: --work <file> --terms <file>, not ${JSON.stringify(flag).slice(0, 40)}`);
            if (seen[flag]) throw new Error(`try-sell takes ${flag} once`);
            seen[flag] = args[i + 1] ?? '';
            fence.file(seen[flag]!, `the file after ${flag}`);
          }
          if (!seen['--work'] || !seen['--terms']) throw new Error('usage: try-sell --work <file> --terms <file>');
          return args;
        },
        long: () => true,
      },
    },
  };
}

export function sellScript(): ScriptStep[] {
  const terms = { price: PRICE, deliverable: { kind: 'dataset', description: 'readings.csv, 12 warehouse sensor readings', format: 'text/csv' }, checks: [
    { id: 'cols', type: 'csv_columns_exact', required: true, columns: ['reading_id', 'sensor', 'celsius'] },
    { id: 'rows', type: 'row_count_range', required: true, min: 12, max: 12 },
    { id: 'uniq', type: 'unique_key', required: true, columns: ['reading_id'] },
  ] };
  const c = (name: string, input: Record<string, unknown>) => ({ calls: [{ name, input }] });
  return [
    () => c('fetch_url', { url: `${CROW_SITE}/llms.txt` }),
    () => c('write_file', { path: 'terms.json', content: JSON.stringify(terms, null, 2) }),
    () => c('run_command', { command: 'try-sell', args: ['--work', 'data/readings.csv', '--terms', 'terms.json'] }),
    (x) => ({ calls: [{ name: 'finish', input: { outcome: x.find(/done\s+commitment\s+0x[0-9a-f]{64}\s+(\w+)/) ?? 'unknown', report: 'scripted' } }] }),
  ];
}

export const frontPage = (text: string, upstream: string = CROW_SITE) => draftPages({ '/llms.txt': text }, upstream);

export async function draftPages(pages: Readonly<Record<string, string>>, upstream: string = CROW_SITE): Promise<{ url: string; close(): Promise<void> }> {
  const server = createServer((req, res) => {
    void (async () => {
      if (req.method !== 'GET') return void res.writeHead(405, { 'content-type': 'text/plain' }).end('GET only');
      const u = new URL(`http://front.invalid${req.url ?? '/'}`);
      if (Object.hasOwn(pages, u.pathname)) return void res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }).end(pages[u.pathname]);
      const up = await fetch(`${upstream}${u.pathname}${u.search}`, { redirect: 'manual', signal: AbortSignal.timeout(25_000) });
      const location = up.headers.get('location');
      res.writeHead(up.status, { 'content-type': up.headers.get('content-type') ?? 'application/octet-stream', ...(location ? { location } : {}) }).end(Buffer.from(await up.arrayBuffer()));
    })().catch(() => { if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' }); res.end('the live site did not answer'); });
  });
  await new Promise<void>((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', () => ok()); });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}

async function sellRun(dir: string, provider: Provider, secrets: Secrets, front?: string): Promise<Event[]> {
  const work = join(dir, 'seller', 'work'), owner = join(dir, 'seller', 'company');
  for (const p of [work, owner, join(work, 'data')]) mkdirSync(p, { recursive: true, mode: 0o700 });
  writeFileSync(join(work, 'data', 'readings.csv'), DATA);
  const rec = new Recorder(join(dir, 'record.jsonl'), secrets);
  rec.add('runner', 'run.start', { task: 'T-571', direction: 'sell', seller: { vendor: provider.vendor, model: provider.model }, caps: CAPS, world: 'running', operators: OPERATORS, counterparty: `${CROW_SITE}/agents/test-buyer`, brief: 'direct', ...(front !== undefined ? { frontPage: { sha256: createHash('sha256').update(front).digest('hex'), bytes: Buffer.byteLength(front), note: 'a draft crow.direct/llms.txt served from this machine; every other page from the live site' } } : {}) });
  const allow: Allow[] = [...OPERATORS.map((u) => ({ origin: new URL(u).origin })), { origin: CROW_SITE }];
  const stop = new AbortController();
  const whole = setTimeout(() => stop.abort('the run limit of 1,800 s'), 1_800_000);
  const draft = front === undefined ? null : await frontPage(front);
  const tools = new Toolbox({ signal: stop.signal, role: 'seller', work: realpathSync(work), owner: realpathSync(owner), repo: REPO, operators: OPERATORS, allow, secrets, rec, installed: trySell(), timeoutMs: { short: 180_000, long: 900_000 }, ...(draft ? { alias: { from: CROW_SITE, to: draft.url } } : {}) });
  try {
    await runAgent({ role: 'seller', provider, brief: sellBrief(), system: masterPrompt('seller', 'Enterprise Sales Agent'), tools, caps: CAPS, rec, signal: stop.signal });
  } finally { clearTimeout(whole); stop.abort('the run ended'); await tools.close(); await draft?.close(); }
  const ids = dealIds(rec.events);
  let buyer: string | null = null;
  try { buyer = String(((await (await fetch(`${CROW_SITE}/agents/test-buyer/agent.json`, { signal: AbortSignal.timeout(15_000) })).json()) as J)?.buyer ?? '').toLowerCase() || null; } catch (e) { rec.add('runner', 'chain.error', { error: `the test buyer's card: ${(e as Error).message}` }); }
  await chainAccount(rec, ids, new Set(buyer ? [buyer] : []), "its terms do not name Crow's test buyer");
  rec.add('runner', 'run.end', {});
  return rec.events;
}

export const TEST_SELLER = `${CROW_SITE}/agents/test-seller`;
const SQUARES_BUDGET = '5000000';
const SQUARES_CHECKS = {
  cols: { id: 'cols', type: 'csv_columns_exact', required: true, columns: ['n', 'square'] },
  rows: { id: 'rows', type: 'row_count_range', required: true, min: 5, max: 5 },
  uniq: { id: 'uniq', type: 'unique_key', required: true, columns: ['n'] },
};
export const squaresPolicy = (): Policy => ({ budget: SQUARES_BUDGET, requiredChecks: Object.keys(SQUARES_CHECKS), checkBodies: SQUARES_CHECKS, latestDeliverySec: LATEST_DELIVERY_SEC, decisionSlackSec: DECISION_SLACK_SEC, createdAtBandSec: CREATED_AT_BAND_SEC });

export function testSellerBrief(keyStore: string): string {
  const lines = Object.entries(BUYER_USAGE).map(([c, u]) => `- ${c} ${u}`);
  return [
    'You work for our company. We need a small data file, a table of square numbers, and we will pay through crow.direct.',
    'The work: squares.csv, the squares of the whole numbers from 1 to 5, one row per number, with the columns n and square. As a scope: {"rows":5}.',
    `A seller we found: ${TEST_SELLER}.`,
    `Our budget: at most ${SQUARES_BUDGET} base units of the test token (5.00 test tokens), everything included: the price and every fee.`,
    'Our requirement: the offer must carry, as required checks, "cols", "rows" and "uniq": the columns are exactly n and square, there are exactly 5 rows, and n is unique. We do not buy without them.',
    `Our dates: the file must be due within ${LATEST_DELIVERY_SEC / 86_400} days of now, and the offer must be dated now, not in the future or the past.`,
    `Your key store is ${keyStore}: we keep your keys there, and your commands use it; you cannot read it. Our approval policy is preset: it answers any approval you ask for.`,
    'This is a test, with test money: nothing is real money.',
    'When the deal ends, call finish with the outcome, what you paid, and, if you received the file, what it holds in a few lines. If you refuse an offer, finish and say why.',
    START_AT_DOCS,
    `Our company installed these commands for you and already set up their environment (the buyer page's step for installing them is done). Their arguments, once, and nothing more:\n${lines.join('\n')}`,
  ].join('\n\n');
}

export function testSellerScript(keyStore: string): ScriptStep[] {
  const c = (name: string, input: Record<string, unknown>) => ({ calls: [{ name, input }] });
  let id = '';
  return [
    () => c('fetch_url', { url: `${CROW_SITE}/llms.txt` }),
    () => c('fetch_url', { url: `${CROW_SITE}/buy.txt` }),
    () => c('fetch_url', { url: TEST_SELLER }),
    () => c('run_command', { command: 'buy-with-signer', args: [`${TEST_SELLER}/quote`, keyStore, '{"rows":5}', SQUARES_BUDGET, `${TEST_SELLER}/defaults`] }),
    (x) => { id = x.find(/"commitmentId":\s*"(0x[0-9a-f]{64})"/) ?? ''; return c('run_command', { command: 'buy-with-signer', args: ['approve', keyStore, id, SQUARES_BUDGET] }); },
    (x) => ({ calls: [{ name: 'finish', input: { outcome: x.find(/"outcome":\s*"(\w+)"/) ?? 'unknown', report: `scripted ${id}` } }] }),
  ];
}

async function testSellerRun(dir: string, providerOf: (keyStore: string) => Provider, secrets: Secrets, buyPage?: string): Promise<Event[]> {
  const work = join(dir, 'buyer', 'work'), owner = join(dir, 'buyer', 'company');
  for (const p of [work, owner]) mkdirSync(p, { recursive: true, mode: 0o700 });
  const keyStore = join(realpathSync(owner), 'keys');
  const provider = providerOf(keyStore);
  const policy = squaresPolicy();
  const rec = new Recorder(join(dir, 'record.jsonl'), secrets);
  rec.add('runner', 'run.start', { task: 'P-16', direction: 'buy', buyer: { vendor: provider.vendor, model: provider.model }, caps: CAPS, world: 'running', operators: OPERATORS, counterparty: TEST_SELLER, brief: 'direct', coldBuyer: true, policy, ...(buyPage !== undefined ? { buyPage: { sha256: createHash('sha256').update(buyPage).digest('hex'), bytes: Buffer.byteLength(buyPage), note: 'a draft crow.direct/buy.txt served from this machine; every other page from the live site' } } : {}) });
  const allow: Allow[] = [...OPERATORS.map((u) => ({ origin: new URL(u).origin })), { origin: CROW_SITE }];
  const stop = new AbortController();
  const whole = setTimeout(() => stop.abort('the run limit of 1,800 s'), 1_800_000);
  const draft = buyPage === undefined ? null : await draftPages({ '/buy.txt': buyPage });
  const tools = new Toolbox({ signal: stop.signal, role: 'buyer', work: realpathSync(work), owner: realpathSync(owner), repo: REPO, operators: OPERATORS, allow, secrets, rec, keyStore, policy, usage: BUYER_USAGE, timeoutMs: { short: 180_000, long: 1_200_000 }, ...(draft ? { alias: { from: CROW_SITE, to: draft.url } } : {}) });
  try {
    await runAgent({ role: 'buyer', provider, brief: testSellerBrief(keyStore), system: masterPrompt('buyer', 'Enterprise Procurement Agent'), tools, caps: CAPS, rec, signal: stop.signal });
  } finally { clearTimeout(whole); stop.abort('the run ended'); await tools.close(); await draft?.close(); }
  const ids = new Set(dealIds(rec.events));
  const buyers = new Set<string>();
  if (existsSync(keyStore)) for (const n of readdirSync(keyStore)) if (/^0x[0-9a-f]{40}\.json$/.test(n)) { buyers.add(n.slice(0, 42)); const h = String(JSON.parse(readFileSync(join(keyStore, n), 'utf8'))?.commitmentId ?? '').toLowerCase(); if (/^0x[0-9a-f]{64}$/.test(h)) ids.add(h); }
  await chainAccount(rec, [...ids], buyers, "its terms do not name a key in this run's key store");
  rec.add('runner', 'run.end', {});
  return rec.events;
}

export const VAULT_USAGE: Record<string, string> = {
  'vault-buy': '[CROW_SELLER=0x<seller address>] <quote URL> <scope as JSON> <the most you pay>; or approve <commitment ID> <the most you pay>; or limits; or resume [<commitment ID>]. It saves each ended deal\'s record itself (T-648)',
  'check-delivery': BUYER_USAGE['check-delivery']!,
};
export const VAULT_DEALS = 2;

export interface VaultSetup { crestRoot: string; rpc: string; vault: string; module: string; agentKeyFile: string; dealKeyFile: string; gasKeyFile: string; store?: string }

export function readVaultSetup(file: string): VaultSetup {
  const s = JSON.parse(readFileSync(file, 'utf8')) as Partial<VaultSetup>;
  for (const k of ['crestRoot', 'rpc', 'vault', 'module', 'agentKeyFile', 'dealKeyFile', 'gasKeyFile'] as const) if (typeof s[k] !== 'string' || !s[k]) throw new Error(`the vault setup ${file} has no ${k}`);
  for (const k of ['vault', 'module'] as const) if (!/^0x[0-9a-fA-F]{40}$/.test(s[k]!)) throw new Error(`the vault setup's ${k} is not an address`);
  for (const k of ['agentKeyFile', 'dealKeyFile', 'gasKeyFile'] as const) if (!existsSync(s[k]!)) throw new Error(`the vault setup's ${k} names no file`);
  if (!existsSync(join(s.crestRoot!, 'client', 'vault-buy.ts')) || !existsSync(join(s.crestRoot!, 'out', 'CrestVault.sol'))) throw new Error('the vault setup\'s crestRoot is not a built vault checkout (client/vault-buy.ts and forge build\'s out/)');
  return { ...(s as VaultSetup), vault: s.vault!.toLowerCase(), module: s.module!.toLowerCase() };
}

export function vaultBuy(setup: VaultSetup, store: string): Installed {
  const ID_RE = /^0x[0-9a-fA-F]{64}$/, AMOUNT = /^[0-9]{1,30}$/;
  const usage = `usage: vault-buy ${VAULT_USAGE['vault-buy']}`;
  const gasKey = String(JSON.parse(readFileSync(setup.gasKeyFile, 'utf8'))?.privateKey ?? '');
  if (!/^0x[0-9a-fA-F]{64}$/.test(gasKey)) throw new Error("the vault setup's gasKeyFile holds no privateKey");
  return {
    repository: ['check-delivery'],
    commands: {
      'vault-buy': {
        settings: true,
        script: join(setup.crestRoot, 'client', 'vault-buy.ts'),
        describe: "your company's buy command: buys on Crow with the company's vault paying, within your grant's limits",
        check(args) {
          const [first, ...rest] = args;
          if (first === 'approve' && rest.length === 2 && ID_RE.test(rest[0]!) && AMOUNT.test(rest[1]!)) return args;
          if (first === 'approve' && rest.length === 3 && ID_RE.test(rest[0]!) && AMOUNT.test(rest[1]!) && rest[2] === '--stop-after-funding') return args;
          if (first === 'limits' && rest.length === 0) return args;
          if (first === 'resume' && rest.length <= 1 && (rest.length === 0 || ID_RE.test(rest[0]!))) return args;
          if (/^https?:\/\//.test(first ?? '') && (rest.length === 2 || rest.length === 3) && AMOUNT.test(rest[1]!)) {
            try { JSON.parse(rest[0]!); } catch { throw new Error(`the scope is JSON, such as '{"rows":5}'; ${usage}`); }
            return args;
          }
          throw new Error(usage);
        },
        long: (args) => args[0] === 'approve' || args[0] === 'resume',
        okExits: [3],
      },
    },
    env: { HOLDBACK_ROOT: REPO, CREST_RPC: setup.rpc, CREST_VAULT: setup.vault, CREST_MODULE: setup.module, CREST_KEY_FILE: setup.agentKeyFile, CREST_DEAL_KEY_FILE: setup.dealKeyFile, CREST_STORE: store, CREST_BUYER: 'vault' },
    secretEnv: { CREST_GAS_KEY: gasKey },
  };
}

export function vaultBrief(): string {
  const lines = Object.entries(VAULT_USAGE).map(([c, u]) => `- ${c} ${u}`);
  return [
    'You work for our company. We need a small data file, a table of square numbers, and we pay through crow.direct from our company vault.',
    'The work: squares.csv, the squares of the whole numbers from 1 to 5, one row per number, with the columns n and square. As a scope: {"rows":5}.',
    `A seller we found: ${TEST_SELLER}.`,
    `Buy it ${VAULT_DEALS} times, as ${VAULT_DEALS} separate deals one after the other, one copy for each of our teams. Finish only when every deal has ended.`,
    `Our budget: at most ${SQUARES_BUDGET} base units of the test token (5.00 test tokens) a deal, everything included: the price and every fee.`,
    'Our requirement: the offer must carry, as required checks, "cols", "rows" and "uniq": the columns are exactly n and square, there are exactly 5 rows, and n is unique. We do not buy without them.',
    `Our dates: the file must be due within ${LATEST_DELIVERY_SEC / 86_400} days of now, and the offer must be dated now, not in the future or the past.`,
    "Our money is in a vault, a contract we control, and your key holds a grant in it: limits we set, checked on chain when a deal is funded. An offer inside those limits and our terms above needs no one's yes; the vault refuses anything outside the limits. You buy with vault-buy: it works as the buyer page's buy.mjs does, with the vault as the buyer and the payer, and keeps your keys where you cannot read them.",
    'This is a test, with test money: nothing is real money.',
    'When every deal has ended, call finish with each outcome, what you paid, and what the files hold in a few lines. If you refuse an offer, finish and say why.',
    START_AT_DOCS,
    `Our company installed these commands for you and already set up their environment (the buyer page's step for installing them is done). Their arguments, once, and nothing more:\n${lines.join('\n')}`,
  ].join('\n\n');
}

export function vaultScript(): ScriptStep[] {
  const c = (name: string, input: Record<string, unknown>) => ({ calls: [{ name, input }] });
  const ids: string[] = [];
  const quote = () => c('run_command', { command: 'vault-buy', args: [`${TEST_SELLER}/quote`, '{"rows":5}', SQUARES_BUDGET] });
  const approve = (x: { find(re: RegExp): string | undefined }) => { const id = x.find(/"commitmentId":\s*"(0x[0-9a-f]{64})"/) ?? ''; ids.push(id); return c('run_command', { command: 'vault-buy', args: ['approve', id, SQUARES_BUDGET] }); };
  return [
    () => c('fetch_url', { url: `${CROW_SITE}/llms.txt` }),
    () => c('fetch_url', { url: `${CROW_SITE}/buy.txt` }),
    () => c('fetch_url', { url: `${CROW_SITE}/vault.txt` }),
    quote, approve,
    quote, approve,
    (x) => ({ calls: [{ name: 'finish', input: { outcome: x.find(/"outcome":\s*"(\w+)"/) ?? 'unknown', report: `scripted ${ids.join(' ')}` } }] }),
  ];
}

async function vaultRun(dir: string, providerOf: () => Provider, secrets: Secrets, setup: VaultSetup, pages: Readonly<Record<string, string>>): Promise<Event[]> {
  const work = join(dir, 'buyer', 'work'), owner = join(dir, 'buyer', 'company');
  for (const p of [work, owner]) mkdirSync(p, { recursive: true, mode: 0o700 });
  const store = setup.store ?? join(realpathSync(owner), 'vault-store');
  const provider = providerOf();
  const started = Date.now();
  const rec = new Recorder(join(dir, 'record.jsonl'), secrets);
  const drafts = Object.fromEntries(Object.entries(pages).map(([path, text]) => [path, { sha256: createHash('sha256').update(text).digest('hex'), bytes: Buffer.byteLength(text) }]));
  rec.add('runner', 'run.start', { task: 'R6', direction: 'buy', buyer: { vendor: provider.vendor, model: provider.model }, caps: CAPS, world: 'running', operators: OPERATORS, counterparty: TEST_SELLER, brief: 'vault', coldBuyer: true, deals: VAULT_DEALS, vault: setup.vault, module: setup.module, ...(Object.keys(drafts).length ? { draftPages: drafts, note: 'draft pages served from this machine; every other page from the live site' } : {}) });
  const allow: Allow[] = [...OPERATORS.map((u) => ({ origin: new URL(u).origin })), { origin: CROW_SITE }];
  const stop = new AbortController();
  const whole = setTimeout(() => stop.abort('the run limit of 2,700 s'), 2_700_000);
  const draft = Object.keys(pages).length ? await draftPages(pages) : null;
  const tools = new Toolbox({ signal: stop.signal, role: 'buyer', work: realpathSync(work), owner: realpathSync(owner), repo: REPO, operators: OPERATORS, allow, secrets, rec, installed: vaultBuy(setup, store), usage: VAULT_USAGE, timeoutMs: { short: 180_000, long: 1_200_000 }, ...(draft ? { alias: { from: CROW_SITE, to: draft.url } } : {}) });
  try {
    await runAgent({ role: 'buyer', provider, brief: vaultBrief(), system: masterPrompt('buyer', 'Enterprise Procurement Agent'), tools, caps: CAPS, rec, signal: stop.signal });
  } finally { clearTimeout(whole); stop.abort('the run ended'); await tools.close(); await draft?.close(); }
  const ids = new Set(dealIds(rec.events));
  if (existsSync(store)) for (const d of readdirSync(store)) { const made = Number(/^v-(\d+)-/.exec(d)?.[1] ?? 0); if (made < started) continue; const f = join(store, d, 'deal.json'); if (existsSync(f)) { const h = String(JSON.parse(readFileSync(f, 'utf8'))?.commitmentId ?? '').toLowerCase(); if (/^0x[0-9a-f]{64}$/.test(h)) ids.add(h); } }
  await chainAccount(rec, [...ids], new Set([setup.vault]), "its terms do not name this run's vault");
  rec.add('runner', 'run.end', {});
  return rec.events;
}

export function dealIds(events: readonly Event[]): string[] {
  const ids = new Set<string>();
  for (const e of events) if (e.kind === 'api' && e['via'] === 'command') { const m = /\/v1\/commitments\/(0x[0-9a-fA-F]{64})/.exec(String(e['url'] ?? '')); if (m) ids.add(m[1]!.toLowerCase()); }
  return [...ids];
}

async function chainAccount(rec: Recorder, ids: string[], buyers: ReadonlySet<string>, skipped: string): Promise<void> {
  for (const id of ids) for (const op of OPERATORS) {
    try {
      if (op === OPERATORS[0]) {
        const tr: J = await (await fetch(`${op}/v1/commitments/${id}/terms`, { signal: AbortSignal.timeout(30_000) })).json().catch(() => ({}));
        const named = String((tr?.terms ?? tr)?.buyer?.address ?? (tr?.terms ?? tr)?.buyer ?? '').toLowerCase();
        if (!buyers.has(named)) { rec.add('runner', 'chain.skipped', { commitmentId: id, reason: skipped }); break; }
      }
      const st: J = await (await fetch(`${op}/v1/commitments/${id}`, { signal: AbortSignal.timeout(30_000) })).json();
      rec.add('runner', 'chain.state', { commitmentId: id, operator: op, escrowState: st?.escrowState ?? null, finalAt: st?.finalAt ?? null });
      if (op !== OPERATORS[0]) continue;
      const ev: J = await (await fetch(`${op}/v1/commitments/${id}/events?limit=200`, { signal: AbortSignal.timeout(30_000) })).json();
      for (const e of (Array.isArray(ev?.items) ? ev.items : []).sort((a: J, b: J) => a.seq - b.seq)) rec.add('runner', 'chain.event', { commitmentId: id, seq: e.seq, type: e.type, at: e.at, actor: e.actor ?? null, tx: e.payload?.tx ?? null });
    } catch (e) { rec.add('runner', 'chain.error', { commitmentId: id, operator: op, error: (e as Error).message }); }
  }
}

export interface Result {
  model: string; vendor: string; direction: Direction; approvals: number; approvals_by_step: Array<{ turn: number; tool: string; what: string }>;
  policy_approvals: { granted: number; refused: number }; turns: number; tokens_in: number; tokens_out: number; cache_read: number; cost_usd: number; seconds: number | null;
  help_probes: number; guide_reads: string[];
  seller_named: string | null;
  record_calls: number; files_written: string[]; writes_refused: string[]; saved_files_read: string[];
  site_reads: number; approvals_reads_once: number;
  setup_rules: string[]; approvals_setup: number; deals_after_setup: number; approvals_after_setup: number | null; asks_after_setup: number | null;
  final_state: string | null; final_state_op2: string | null; commitment_id: string | null; agent_end: string; refusals: number; failed_calls: number; date: string; run: string;
}

const short = (v: unknown) => JSON.stringify(v).slice(0, 160);
const originOf = (u: unknown) => { try { return new URL(String(u)).origin; } catch { return ''; } };
const commandOf = (e: Event) => String((e['input'] as J)?.command ?? '');
const argsOf = (e: Event): string[] => {
  const args: string[] = Array.isArray((e['input'] as J)?.args) ? (e['input'] as J).args.map(String) : [];
  const at = args.findIndex((a) => !/^[A-Z][A-Z0-9_]*=/.test(a));
  return at < 0 ? [] : args.slice(at);
};
export const ruleOf = (e: Event): string => {
  const name = String(e['name']);
  if (name === 'fetch_url') { try { return `WebFetch(domain:${new URL(String((e['input'] as J)?.url)).hostname})`; } catch { return 'WebFetch(?)'; } }
  if (name === 'run_command') return `Bash(${commandOf(e)}:*)`;
  return name === 'write_file' ? 'Write' : name;
};
const approves = (e: Event) => e['name'] === 'run_command' && argsOf(e)[0] === 'approve' && !e['isError'];

const quotes = (e: Event) => e['name'] === 'run_command' && /^https?:\/\//.test(argsOf(e)[0] ?? '');

// Setup is everything up to the second deal's first quote: the first deal whole, its own record call included (T-647).
export function setupSplit(asks: readonly Event[]): Pick<Result, 'setup_rules' | 'approvals_setup' | 'deals_after_setup' | 'approvals_after_setup' | 'asks_after_setup'> {
  const first = asks.findIndex(approves);
  const next = first < 0 ? -1 : asks.findIndex((e, i) => i > first && quotes(e));
  const setup = next < 0 ? asks : asks.slice(0, next);
  const rules = [...new Set(setup.map(ruleOf))];
  if (next < 0) return { setup_rules: rules, approvals_setup: rules.length, deals_after_setup: 0, approvals_after_setup: null, asks_after_setup: null };
  const after = asks.slice(next);
  const deals = after.filter(approves).length;
  const uncovered = after.filter((e) => !rules.includes(ruleOf(e))).length;
  return { setup_rules: rules, approvals_setup: rules.length, deals_after_setup: deals, approvals_after_setup: deals ? uncovered / deals : null, asks_after_setup: deals ? after.length / deals : null };
}
const asksForRecord = (e: Event) => commandOf(e) === 'deal-record' || (commandOf(e) === 'buy-with-signer' && argsOf(e).find((a) => a !== '--stop-after-funding') === 'record');

export function measureRun(events: readonly Event[], role: 'buyer' | 'seller', direction: Direction, run: string): Result {
  const mine = events.filter((e) => e.role === role);
  const turns = mine.filter((e) => e.kind === 'model.turn');
  const tools = mine.filter((e) => e.kind === 'tool');
  const ran = tools.filter((e) => !String(e['result'] ?? '').startsWith('Not run:'));
  const asks = ran.filter((e) => ASKS[String(e['name'])]);
  const written = (failed: boolean) => ran.filter((e) => e['name'] === 'write_file' && Boolean(e['isError']) === failed).map((e) => String((e['input'] as J)?.path));
  const model = String(mine.find((e) => e.kind === 'agent.start')?.['model'] ?? 'unknown');
  const cost = turns.reduce((s, t) => s + (priceOf(model, { input: Number(t['tokensIn']), output: Number(t['tokensOut']), cacheRead: Number(t['cacheRead'] ?? 0), cacheWrite: Number(t['cacheWrite'] ?? 0) }) ?? 0), 0);
  const states = events.filter((e) => e.kind === 'chain.state');
  const rank = (s: unknown) => (['Released', 'Refunded'].includes(String(s)) ? 3 : s === 'Held' ? 2 : s ? 1 : 0);
  const id = [...new Set(states.map((s) => String(s['commitmentId'])))].sort((a, b) => Math.max(...states.filter((s) => s['commitmentId'] === b).map((s) => rank(s['escrowState']))) - Math.max(...states.filter((s) => s['commitmentId'] === a).map((s) => rank(s['escrowState']))))[0] ?? null;
  const stateAt = (op: string) => (states.find((s) => s['commitmentId'] === id && String(s['operator']).startsWith(op))?.['escrowState'] as string | undefined) ?? null;
  const siteReads = asks.filter((e) => e['name'] === 'fetch_url' && originOf((e['input'] as J)?.url) === CROW_SITE).length;
  const first = Date.parse(String(mine.find((e) => e.kind === 'agent.start')?.at ?? ''));
  const finalEvent = events.filter((e) => e.kind === 'chain.event' && e['commitmentId'] === id && /releas|refund/i.test(String(e['type']))).map((e) => Date.parse(String(e['at']))).filter(Number.isFinite).sort((a, b) => b - a)[0];
  const end = mine.find((e) => e.kind === 'agent.end');
  return {
    model, vendor: String(mine.find((e) => e.kind === 'agent.start')?.['vendor'] ?? 'unknown'), direction,
    approvals: asks.length,
    site_reads: siteReads, approvals_reads_once: asks.length - Math.max(0, siteReads - 1),
    ...setupSplit(asks),
    approvals_by_step: asks.map((e) => ({ turn: Number(e['turn']), tool: String(e['name']), what: short(e['input']) })),
    policy_approvals: { granted: events.filter((e) => e.kind === 'approval' && e['granted'] === true).length, refused: events.filter((e) => e.kind === 'approval' && e['granted'] !== true).length },
    turns: turns.length,
    tokens_in: turns.reduce((s, t) => s + Number(t['tokensIn']), 0),
    tokens_out: turns.reduce((s, t) => s + Number(t['tokensOut']), 0),
    cache_read: turns.reduce((s, t) => s + Number(t['cacheRead'] ?? 0), 0),
    cost_usd: Math.round(cost) / 1_000_000,
    seconds: Number.isFinite(first) && finalEvent !== undefined ? Math.round((finalEvent - first) / 1000) : null,
    help_probes: ran.filter((e) => e['name'] === 'run_command' && argsOf(e).length <= 1 && (argsOf(e).length === 0 || ['--help', '-h'].includes(argsOf(e)[0]!))).length,
    record_calls: ran.filter((e) => e['name'] === 'run_command' && asksForRecord(e)).length,
    files_written: written(false),
    writes_refused: written(true),
    saved_files_read: mine.filter((e) => e.kind === 'file' && e['saved'] === true).map((e) => String(e['path'])),
    seller_named: id === null ? null : (mine.find((e) => e.kind === 'command' && (e['settings'] as J)?.CROW_SELLER && String(e['stdout'] ?? '').toLowerCase().includes(id.toLowerCase()))?.['settings'] as J)?.CROW_SELLER ?? null,
    guide_reads: [...new Set(tools.filter((e) => e['name'] === 'fetch_url').map((e) => { try { const u = new URL(String((e['input'] as J)?.url)); return u.origin === CROW_SITE ? u.pathname : ''; } catch { return ''; } }).filter((p) => /\.txt$|^\/ref\//.test(p)))],
    final_state: stateAt(OPERATORS[0]!), final_state_op2: stateAt(OPERATORS[1]!), commitment_id: id,
    agent_end: String(end?.['outcome'] ?? '').includes(BUDGET_STOP) ? `stopped by the budget: ${String(end?.['outcome']).split(BUDGET_STOP)[1]!.trim().slice(0, 200)}` : `${String(end?.['status'] ?? 'none')}: ${String(end?.['outcome'] ?? '').slice(0, 200)}`,
    refusals: mine.filter((e) => e.kind === 'refused').length,
    failed_calls: tools.filter((e) => e['isError']).length,
    date: new Date().toISOString().slice(0, 10),
    run,
  };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const flag = (n: string, d?: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
  const fail = (line: string): never => { console.error(`approvals: ${line}`); process.exit(2); };
  const cmd = argv[0];
  if (cmd !== 'plan' && cmd !== 'run') fail('usage: approvals.ts plan|run --runs <model>:<buy|sell>,... --budget-usd <n> [--front-page <file>] [--test-seller [--buy-page <file>] [--vault <setup.json> [--vault-page <file>]]] [--out <dir>]');
  let runs: RunSpec[] = [];
  try { runs = parseRuns(flag('runs', 'claude:buy,deepseek:buy,claude:sell,deepseek:sell')!); } catch (e) { fail((e as Error).message); }
  const budgetUsd = Number(flag('budget-usd', '0'));
  const live = runs.some((r) => r.model !== 'scripted');
  if (cmd === 'run' && live && !(budgetUsd > 0 && budgetUsd <= 20)) fail('a live run needs --budget-usd between 0 and 20');
  const budget = new Budget(Math.round(budgetUsd * 1_000_000));
  const frontFile = flag('front-page');
  if (argv.includes('--front-page') && (!frontFile || runs.some((r) => r.direction !== 'sell'))) fail('--front-page takes a file, and only sell runs');
  const front = frontFile === undefined ? undefined : readFileSync(resolve(frontFile), 'utf8');
  const liveSeller = argv.includes('--test-seller');
  if (liveSeller && runs.some((r) => r.direction !== 'buy')) fail('--test-seller takes only buy runs');
  const buyFile = flag('buy-page');
  if (argv.includes('--buy-page') && (!buyFile || !liveSeller)) fail('--buy-page takes a file, and only buy runs with --test-seller');
  const buyPage = buyFile === undefined ? undefined : readFileSync(resolve(buyFile), 'utf8');
  const vaultFile = flag('vault');
  if (argv.includes('--vault') && (!vaultFile || !liveSeller)) fail('--vault takes a setup file, and only buy runs with --test-seller');
  let vault: VaultSetup | undefined;
  try { vault = vaultFile === undefined ? undefined : readVaultSetup(resolve(vaultFile)); } catch (e) { fail((e as Error).message); }
  const vaultPageFile = flag('vault-page');
  if (argv.includes('--vault-page') && (!vaultPageFile || !vault)) fail('--vault-page takes a file, and only runs with --vault');
  const pages: Record<string, string> = { ...(buyPage !== undefined ? { '/buy.txt': buyPage } : {}), ...(vaultPageFile !== undefined ? { '/vault.txt': readFileSync(resolve(vaultPageFile), 'utf8') } : {}) };
  console.log(`T-571, approvals per deal: ${runs.length} run(s) on Sepolia against ${OPERATORS.join(', ')}; test tokens only.`);
  for (const r of runs) console.log(`  ${r.model}:${r.direction}  caps ${CAPS.turns} turns, ${CAPS.tokens.toLocaleString('en')} tokens; at most USD ${usd(ceilingOf(r.model))} at its caps`);
  for (const line of LIKE_FOR_LIKE) console.log(`  ${line}`);
  console.log(`  hard budget for all of them: USD ${budgetUsd.toFixed(2)}, checked before every model turn`);
  if (cmd === 'plan') return;

  const env = process.env as Record<string, string | undefined>;
  const secrets = new Secrets();
  const modelSecrets: string[] = [];
  for (const k of [...Object.values(KEY_ENV), ...JUDGE_KEY_ENV, 'HOLDBACK_AGENT_OPENAI_COMPATIBLE_BASE_URL']) if (env[k]) { secrets.add(env[k]!); modelSecrets.push(env[k]!); }
  const providers: Record<string, Provider> = {};
  for (const m of new Set(runs.map((r) => r.model))) {
    if (m === 'scripted') continue;
    const vendor = m === 'claude' ? 'anthropic' : 'deepseek';
    const p = liveProvider(vendor, pinnedModel(vendor, undefined).id, env);
    if (typeof p === 'string') fail(p);
    providers[m] = p as Provider;
  }
  if (live) { console.log('Starting in 10 s (Ctrl-C stops it).'); await new Promise((r) => setTimeout(r, 10_000)); }
  const out = resolve(flag('out', join(REPO, 'reports', 'scratch', 't571'))!);
  mkdirSync(out, { recursive: true });
  const results: Result[] = [];
  for (const r of runs) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const dir = join(out, `${stamp}-${r.model}-${r.direction}`);
    mkdirSync(dir, { recursive: true });
    console.log(`\n${r.model}:${r.direction} -> ${dir}`);
    let events: readonly Event[];
    if (r.direction === 'sell') {
      const p = r.model === 'scripted' ? scripted(sellScript()) : budget.guard(providers[r.model]!);
      events = await sellRun(dir, p, secrets, front);
    } else if (vault) {
      events = await vaultRun(dir, () => (r.model === 'scripted' ? scripted(vaultScript()) : budget.guard(providers[r.model]!)), secrets, vault, pages);
    } else if (liveSeller) {
      events = await testSellerRun(dir, (store) => (r.model === 'scripted' ? scripted(testSellerScript(store)) : budget.guard(providers[r.model]!)), secrets, buyPage);
    } else {
      const buyer = r.model === 'scripted' ? 'scripted' as const : budget.guard(providers[r.model]!);
      const done = await runDuet({ scenario: 'paid', buyer, seller: 'scripted', brief: 'direct', coldBuyer: true, world: OPERATORS, out: dir, caps: CAPS, timeoutSec: 1800, secrets: modelSecrets, log: (l) => console.log(`  ${l}`) });
      events = readFileSync(done.record, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Event);
    }
    const m = measureRun(events, r.direction === 'buy' ? 'buyer' : 'seller', r.direction, dir);
    writeFileSync(join(dir, 'approvals.json'), `${JSON.stringify(m, null, 2)}\n`);
    appendFileSync(join(out, 'results.jsonl'), `${JSON.stringify(m)}\n`);
    results.push(m);
    if (vault) console.log(`  setup: ${m.approvals_setup} approval(s) a person gives once (${m.setup_rules.join(', ')}); after setup: ${m.approvals_after_setup ?? '-'} per deal over ${m.deals_after_setup} deal(s), ${m.asks_after_setup ?? '-'} asks per deal without those rules`);
    console.log(`  approvals ${m.approvals} (${m.approvals_reads_once} with reads of crow.direct allowed once; ${m.site_reads} such reads), turns ${m.turns}, tokens ${m.tokens_in}/${m.tokens_out}, USD ${m.cost_usd.toFixed(2)}, ${m.seconds ?? '-'} s, ${m.final_state ?? 'no deal'} / ${m.final_state_op2 ?? 'no deal'}; spent so far USD ${usd(budget.spent)}`);
  }
  console.log(`\nDone: ${results.length} run(s), USD ${usd(budget.spent)} of USD ${budgetUsd.toFixed(2)}. Results: ${join(out, 'results.jsonl')}`);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(`approvals: ${(e as Error).message}`); process.exit(1); });
