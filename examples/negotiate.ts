import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { Hex } from 'viem';
import type { Brief, Draft, Negotiator } from './negotiate-kit.ts';
import type { Message } from './negotiate-parties.ts';
import { inOwnNames } from './verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const USAGE = [
  'Two agents negotiate a contract and execute it on Crow. Test tokens only.',
  'usage: pnpm demo:negotiate [--sepolia] [--live] [--budget <tokens>] [--out <dir>]',
  '  --sepolia   run on the live test network, with its live judges and Etherscan links; the default is SimChain in this process',
  '  --live      put a model behind each agent (needs the agent keys, docs/demo.md); the default is scripted agents',
  "  --budget    the most the buyer's user pays for the work, in whole tokens; the default is 18",
  '  --out       where the transcript and the record go; the default is demo/out/negotiated',
].join('\n');
const LIVE_OPERATORS = 'https://api.crow.direct,https://api2.crow.direct';
const OUT = fileURLToPath(new URL('../demo/out/negotiated', import.meta.url));
const WIDTH = 13;
export const MODEL_CAP_MICRO_USD = 1_000_000;
const H = 3600n;

export const GOAL = 'Open our online tea shop in France on Monday.';
export const buyerBrief = (budget = 18n): Brief => ({
  want: { price: (budget < 12n ? budget : 12n) * 1_000_000n, deliverWithinSec: H, passMark: 340n, maxChars: 120n },
  limit: { price: budget * 1_000_000n, deliverWithinSec: 3n * H, passMark: 300n, maxChars: 180n },
  rounds: 6,
});
export const sellerBrief = (): Brief => ({
  want: { price: 20_000_000n, deliverWithinSec: 4n * H, passMark: 280n, maxChars: 190n },
  limit: { price: 15_000_000n, deliverWithinSec: H + H / 2n, passMark: 320n, maxChars: 170n },
  rounds: 6,
});

interface Options {
  sepolia: boolean;
  live: boolean;
  budget: bigint;
  out: string;
}
function options(args: string[]): Options | string {
  try {
    const { values: v } = parseArgs({ args, options: { sepolia: { type: 'boolean' }, live: { type: 'boolean' }, budget: { type: 'string' }, out: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
    if (v.help) return USAGE;
    if (v.budget !== undefined && !/^[1-9][0-9]{0,2}$/.test(v.budget)) return `--budget takes a whole number of tokens from 1 to 999\n${USAGE}`;
    return { sepolia: v.sepolia ?? false, live: v.live ?? false, budget: BigInt(v.budget ?? 18), out: v.out ?? OUT };
  } catch (e) {
    return `${(e as Error).message}\n${USAGE}`;
  }
}

export function onlyThese(loaded: readonly string[]): void {
  const meant = (process.env['HOLDBACK_OPERATORS'] ?? '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
  if (meant.join() !== loaded.join()) throw new Error(`the operator addresses loaded before this command chose its world (${loaded.join(', ')}), so it stops here: nothing was sent`);
}

export async function simWorld(faucetPerClient?: number): Promise<() => Promise<void>> {
  const { MemoryStorage, PublicWorld } = await import('@holdback/demo-cloud');
  const { serveTwoOrigins } = await import('./two-origins.ts');
  const served = await serveTwoOrigins(await PublicWorld.open({ storage: new MemoryStorage(), env: {}, ...(faucetPerClient ? { faucetPerClient } : {}) }), { tickMs: 100 });
  process.env['HOLDBACK_OPERATORS'] = served.urls.join(',');
  return served.close;
}

const loopback = (address: string): boolean => {
  try {
    return /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/.test(new URL(address).hostname);
  } catch {
    return false;
  }
};
export function farOperators(): string | undefined {
  const far = (process.env['HOLDBACK_OPERATORS'] ?? '').split(',').map((s) => s.trim()).filter((s) => s && !loopback(s));
  return far.length ? `HOLDBACK_OPERATORS names ${far.map((s) => s.slice(0, 80)).join(', ')}, which is not on this computer: nothing was sent. Unset it to run on SimChain, or pass --sepolia for the live test network` : undefined;
}

async function models(): Promise<{ buyer: J; seller: J } | string> {
  const duet = (await import(new URL('../tools/duet/providers.ts', import.meta.url).href)) as J;
  const { Budget } = (await import(new URL('../tools/duet/approvals.ts', import.meta.url).href)) as J;
  const buyer = duet.liveProvider('deepseek', duet.pinnedModel('deepseek').model, process.env);
  const seller = duet.liveProvider('anthropic', duet.pinnedModel('anthropic').model, process.env);
  if (typeof buyer === 'string') return buyer;
  if (typeof seller === 'string') return seller;
  return { buyer: new Budget(MODEL_CAP_MICRO_USD).guard(buyer), seller: new Budget(MODEL_CAP_MICRO_USD).guard(seller) };
}

const UNSENT = ' (shown here only: signing is the answer the other agent gets)';
const strings = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);

export async function main(args: string[], standIns?: { buyer: J; seller: J }): Promise<number> {
  const o = options(args);
  if (typeof o === 'string') {
    const help = o === USAGE;
    (help ? console.log : console.error)(o);
    return help ? 0 : 2;
  }
  const far = o.sepolia ? undefined : farOperators();
  if (far) {
    console.error(far);
    return 2;
  }
  let pair: { buyer: J; seller: J } | undefined;
  if (o.live) {
    const found = standIns ?? (await models());
    if (typeof found === 'string') {
      console.error(found);
      return 2;
    }
    pair = found;
  }
  if (o.sepolia) process.env['HOLDBACK_OPERATORS'] = LIVE_OPERATORS;
  const close = process.env['HOLDBACK_OPERATORS'] ? async () => {} : await simWorld();
  const printed: string[] = [];
  const log = console.log;
  console.log = (text = '') => {
    const row = text === '' || /^[A-Z][A-Z ]+$/.test(text) || !printed.includes('') ? String(text) : `  ${text}`;
    printed.push(row);
    log(row);
  };
  const started = new Date();
  const record: J = { startedAt: started.toISOString(), agents: pair ? { buyer: pair.buyer.model, seller: pair.seller.model } : 'scripted', goal: GOAL, messages: [] };
  try {
    return await play(o, pair, record);
  } catch (e) {
    const { plain, Refusal } = await import('./goal-kit.ts');
    const refused = e instanceof Refusal;
    record.stopped = plain((e as Error).message, 2000);
    console.log('');
    console.log(`${refused ? 'refused' : 'stopped'}: ${record.stopped}`);
    console.log(record.fundingStarted ? `the buyer signed ${record.fundingStarted}, so its payment may be held: read that commitment on the operators, and if no work is delivered in time the payment goes back` : 'the buyer signed nothing, and no money moved');
    return refused ? 3 : 1;
  } finally {
    console.log = log;
    const dir = join(o.out, started.toISOString().replace(/[:.]/g, '-'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'transcript.txt'), `${printed.join('\n')}\n`);
    writeFileSync(join(dir, 'record.json'), `${JSON.stringify(record, strings, 2)}\n`);
    log(`\nrecord: ${dir}`);
    await close();
  }
}

async function play(o: Options, pair: { buyer: J; seller: J } | undefined, record: J): Promise<number> {
  const kit = await import('./goal-kit.ts');
  const { bargain, frenchCsv, LABEL, line, PRODUCTS, shown, TERMS } = await import('./negotiate-kit.ts');
  const { buy, FEES_MAX, Party, sell, settled, who } = await import('./negotiate-parties.ts');
  const { modelNegotiator } = await import('./negotiate-live.ts');
  const { at, plain, say, short } = kit;
  onlyThese(kit.OPERATORS);

  const discovery = (await (await fetch(`${kit.OPERATORS[0]}/.well-known/holdback.json`)).json()) as J;
  const liveJudges = discovery.demo?.judges?.panel === 'live';
  const judges = liveJudges ? 'live judges' : 'scripted judges (no model judges the work)';
  const world = discovery.settlement?.kind !== 'chain' ? 'SimChain' : String(discovery.settlement.chainId) === '11155111' ? "Ethereum's test network, Sepolia" : `chain ${plain(discovery.settlement.chainId, 20)}`;
  record.world = world;
  console.log('Two agents negotiate a contract and execute it on Crow');
  console.log(`${pair ? `model agents (buyer ${pair.buyer.model}, seller ${pair.seller.model})` : 'scripted agents'}, ${judges}, ${world}; test tokens only`);
  if (pair) console.log(`the words in quotes are what each model says openly, not a record of how it decided; at most $${MODEL_CAP_MICRO_USD / 1_000_000} of model use for each agent`);

  const brief = { buyer: buyerBrief(o.budget), seller: sellerBrief() };
  console.log('');
  console.log('GOAL');
  console.log(`The user tells their agent: "${GOAL}"`);
  console.log('');
  console.log('NEED');
  at('world');
  const w = await kit.connect();
  const symbol = w.pin.token.symbol;
  const limits = (b: Brief) => TERMS.map((t) => `${LABEL[t]} ${shown(t, b.limit[t], symbol)}`).join(', ');
  at('plan');
  say(`1. set the prices in euros; 2. put ${PRODUCTS.length} product texts into French; 3. publish the shop`);
  at('buy');
  say('the agent does 1 and 3 itself; step 2 needs a translator, so it asks a seller agent for a contract');
  at('limits');
  say(`set by the user, never shown to the seller: ${limits(brief.buyer)}; fees on top, at most ${shown('price', FEES_MAX, symbol)}`);
  const buyer = new Party(w);
  const seller = new Party(w);
  at('buyer');
  await kit.faucet(w, buyer.agent);
  at('seller');
  await kit.faucet(w, seller.agent);

  console.log('');
  console.log('NEGOTIATION');
  const table: Array<{ by: string; draft: Draft }> = [];
  let n = 0;
  const head = (text: string) => console.log(`${String(++n).padStart(2)}  ${text}`);
  const under = (text: string) => console.log(`    ${text}`);
  let asked = 0;
  const tell = (m: Message): void => {
    asked ||= Date.now();
    record.messages.push(m);
    if (m.draft) table.push({ by: m.by, draft: m.draft });
    if (m.kind === 'request') head(`BUYER ${who(buyer)} ${m.answers ? 'sends a counter' : 'sends a request'}`);
    else if (m.kind === 'offer') head(`SELLER ${who(seller)} agrees to the counter and signs it as offer ${short(m.offer)}`);
    else if (m.offer) head(`SELLER ${who(seller)} declines${m.requestId === record.messages[0].requestId ? ', and signs the offer it prefers' : ' again, and signs a closer offer'}, ${short(m.offer)}`);
    else head(`SELLER ${who(seller)} declines, with no other offer`);
    if ('reason' in m && m.reason) under(`"${plain(m.reason)}"${m.kind === 'offer' ? UNSENT : ''}`);
    if (m.draft) under(line(m.draft, symbol));
  };
  const accepted = (draft: Draft, reason?: string): void => {
    record.agreed = draft;
    if (reason) record.acceptReason = plain(reason, 200);
    head(`BUYER ${who(buyer)} accepts: every term is within its limits`);
    if (reason) under(`"${plain(reason, 200)}"${UNSENT}`);
    console.log('');
    console.log('HOW THE CONTRACT CAME TOGETHER');
    const cell = (s: string) => s.padEnd(WIDTH + 2);
    console.log(`${''.padEnd(18)}${table.map((c) => cell(c.by)).join('')}agreed`);
    for (const t of TERMS) console.log(`${LABEL[t].padEnd(18)}${table.map((c) => cell(shown(t, c.draft[t], symbol).replace(' characters', ''))).join('')}${shown(t, draft[t], symbol)}`);
    console.log('');
    console.log('CONTRACT');
  };

  const stop = new AbortController();
  const make = (side: 'buyer' | 'seller'): Negotiator => (pair ? modelNegotiator(side, brief[side], pair[side], symbol, { signal: stop.signal }) : bargain(side, brief[side], symbol));
  const selling = sell(seller, {
    brief: brief.seller,
    negotiator: make('seller'),
    work: frenchCsv,
    tell,
    ignored: (why) => say(`the seller ignores a request: ${plain(why)}`),
    delivered: (d) => {
      at('deliver');
      say(`the seller delivers ${d.bytes} bytes, sealed: the buyer sees only the hash ${d.sha256.slice(0, 19)}... until the payment releases`);
    },
    signal: stop.signal,
  });
  const buying = buy(buyer, seller.card, { brief: brief.buyer, negotiator: make('buyer'), tell, accepted, funding: (id) => (record.fundingStarted = id), signal: stop.signal });
  const failed = selling.then(() => new Promise<never>(() => {}));
  try {
    const end = await Promise.race([buying, failed]);
    if (!end.agreed) {
      record.outcome = { state: 'no agreement', by: end.by, reason: end.reason };
      if (end.by === 'buyer') head(`BUYER ${who(buyer)} walks away`);
      if (end.by === 'buyer') under(`"${plain(end.reason)}"`);
      console.log('');
      console.log('OUTCOME');
      at('outcome');
      say('no agreement: the buyer signed nothing, and no money moved');
      return 3;
    }
    const { id, terms, draft } = end.deal;
    at('signed');
    say(`both agents signed the same terms, the buyer with its payment in one call: commitment ${id}`);
    console.log('');
    console.log('EXECUTION');
    const done = await Promise.race([settled(buyer, id), failed]);
    record.secondsFromRequestToEnd = Math.round((Date.now() - asked) / 1000);
    return await outcome({ id, draft, terms, state: done.escrowState });
  } finally {
    stop.abort(new Error('the run ended'));
    await Promise.allSettled([selling, buying]);
  }

  async function outcome(d: { id: Hex; draft: Draft; terms: J; state: string }): Promise<number> {
    const { id, state } = d;
    const j = inOwnNames(await buyer.agent.readJudgment(id).catch(() => null), d.terms);
    at('checks');
    say((j?.deterministic ?? []).map((c: J) => `${plain(c.checkId, 40)} ${c.passed ? 'pass' : 'FAIL'}`).join(', ') || 'no judgment record served');
    at('judges');
    say(`${(j?.panel?.members ?? []).map((m: J) => `${plain(m.model, 60)} ${plain(m.verdict?.overall ?? m.status, 20)}`).join(', ') || 'no panel ran'}${liveJudges ? '' : ' (scripted, no model ran)'}; decision ${plain(j?.aggregate?.decision, 20)}, pass mark ${shown('passMark', d.draft.passMark, symbol)}`);
    at(state === 'Released' ? 'release' : 'refund');
    const released = state === 'Released';
    say(released ? `the payment and the key release together: ${shown('price', d.draft.price, symbol)} to the seller, the work to the buyer` : 'the work did not meet the contract: the price goes back to the buyer, and the seller keeps the work');
    if (released) {
      at('open');
      const rows = (await buyer.agent.openDelivery(id)).trim().split('\n');
      say(`the buyer opens the work, hash checked: ${rows.length - 1} texts, first ${plain(rows[1], 220)}`);
    }
    const [b, s] = await Promise.all([buyer, seller].map((p) => p.agent.trusted(`/v1/balances/${p.agent.address}`, (x) => x.amount as string)));
    at('balances');
    say(`buyer ${w.tusd(b!)}, seller ${w.tusd(s!)}`);
    at('time');
    say(`${record.secondsFromRequestToEnd} s from the first request to the ${released ? 'payment' : 'refund'}`);
    const events = (await buyer.agent.trusted(`/v1/commitments/${id}/events?limit=200`, (x) => x.items.map((e: J) => ({ seq: e.seq, type: e.type, tx: e.payload?.tx })))) as J[];
    record.commitmentId = id;
    record.terms = d.terms;
    record.outcome = { state, decision: j?.aggregate?.decision ?? null, judgment: j, events: events.sort((x, y) => x.seq - y.seq) };
    console.log('');
    console.log('SETTLEMENT');
    if (w.pin.chain) {
      await kit.chainLines(w, buyer.agent, id);
      at('record');
      for (const path of ['', '/judgment']) say(`${kit.OPERATORS[0]}/v1/commitments/${id}${path}`);
    } else {
      at('events');
      say(events.map((e) => plain(e.type, 40)).join(', '));
      at('links');
      say('SimChain runs inside this command and has no explorer; run with --sepolia for Etherscan links');
    }
    at('kept');
    say("each agent keeps the whole contract; once the deal is final, the operators delete the description and the checks, and keep their hashes");
    console.log('');
    console.log('GOAL');
    at('step 2');
    say(released ? `done: the ${PRODUCTS.length} texts are in French, so the agent can go on to step 3` : 'still open: the agent has the price back and can ask another seller');
    return released ? 0 : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(await main(process.argv.slice(2)));
