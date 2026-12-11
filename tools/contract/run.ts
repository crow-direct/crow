import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { onlyThese, simWorld } from '../../examples/negotiate.ts';
import { Budget } from '../duet/approvals.ts';
import { priceOf } from '../duet/measures.ts';
import { liveProvider, pinnedModel, THINKING_OUTPUT_TOKENS, type Provider } from '../duet/providers.ts';
import type { Contract } from './contract.ts';
import { BATCH, scenarioOf, SCENARIOS, type Scenario } from './scenarios.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type Hex = `0x${string}`;

const USAGE = [
  'contract: two model-driven agents write one contract by sending each other drafts, sign it and run it on Crow. Test tokens only.',
  'usage: pnpm contract [--task <id>]... [--batch] [--sepolia] [--buyer-model <id>] [--seller-model <id>] [--out <dir>]',
  `  --task          one of ${SCENARIOS.map((x) => x.id).join(', ')}; the default is tea-shop`,
  '  --batch         the five harder tasks, one after the other',
  '  --sepolia       run on the live test network with its live judges; the default is SimChain in this process',
  '  --buyer-model   a DeepSeek model in config/judges-live.yaml; the default is deepseek-v4-pro',
  '  --seller-model  the same for the seller',
  'It needs the agent keys: op run --env-file=config/secrets/agents.refs -- pnpm contract',
].join('\n');
const LIVE_OPERATORS = 'https://api.crow.direct,https://api2.crow.direct';
const OUT = fileURLToPath(new URL('../../reports/scratch/contract', import.meta.url));
export const MODEL_CAP_MICRO_USD = 2_000_000;
const WINDOWS = { offerExpiresInSec: 1800, fundWithinSec: 2700, judgeWithinSec: 300, fallbackWithinSec: 300, appealWindowSec: 0, appealDecideSec: 300 };
const SHOWN = 900;

export interface Pair {
  buyer: Provider;
  seller: Provider;
}
interface Options {
  tasks: Scenario[];
  sepolia: boolean;
  buyerModel: string | undefined;
  sellerModel: string | undefined;
  out: string;
}
function options(args: string[]): Options | string {
  try {
    const { values: v } = parseArgs({ args, options: { task: { type: 'string', multiple: true }, batch: { type: 'boolean' }, sepolia: { type: 'boolean' }, 'buyer-model': { type: 'string' }, 'seller-model': { type: 'string' }, out: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
    const ids = v.batch ? BATCH : (v.task ?? ['tea-shop']);
    const unknown = ids.filter((id) => !scenarioOf(id));
    if (unknown.length) return `there is no task ${unknown.join(', ')}\n${USAGE}`;
    return v.help ? USAGE : { tasks: ids.map((id) => scenarioOf(id)!), sepolia: v.sepolia ?? false, buyerModel: v['buyer-model'], sellerModel: v['seller-model'], out: v.out ?? OUT };
  } catch (e) {
    return `${(e as Error).message}\n${USAGE}`;
  }
}
function models(o: Options): Pair | string {
  const one = (id: string | undefined) => {
    const p = liveProvider('deepseek', pinnedModel('deepseek', id).model, process.env, { thinking: true });
    return typeof p === 'string' ? p : new Budget(MODEL_CAP_MICRO_USD).guard(p, THINKING_OUTPUT_TOKENS);
  };
  try {
    const buyer = one(o.buyerModel);
    const seller = one(o.sellerModel);
    return typeof buyer === 'string' ? buyer : typeof seller === 'string' ? seller : { buyer, seller };
  } catch (e) {
    return (e as Error).message;
  }
}

function wrap(text: string, width = 108): string[] {
  const out: string[] = [];
  for (const para of text.split(/\n+/)) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      if (line && line.length + word.length + 1 > width) {
        out.push(line);
        line = word;
      } else line = line ? `${line} ${word}` : word;
    }
    if (line) out.push(line);
  }
  return out;
}
const strings = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);

export async function main(args: string[], standIns?: (s: Scenario) => Pair): Promise<number> {
  const o = options(args);
  if (typeof o === 'string') {
    (o === USAGE ? console.log : console.error)(o);
    return o === USAGE ? 0 : 2;
  }
  const make = standIns ?? (() => models(o));
  const ready = make(o.tasks[0]!);
  if (typeof ready === 'string') {
    console.error(ready);
    return 2;
  }
  if (o.sepolia) process.env['HOLDBACK_OPERATORS'] = LIVE_OPERATORS;
  const close = process.env['HOLDBACK_OPERATORS'] ? async () => {} : await simWorld();
  const codes: number[] = [];
  try {
    if (o.tasks.length > 1) console.log(`${o.tasks.length} tasks, at most $${(o.tasks.length * 2 * MODEL_CAP_MICRO_USD) / 1_000_000} of model use in all\n`);
    for (const [n, task] of o.tasks.entries()) codes.push(await one(task, n === 0 ? ready : (make(task) as Pair), o.out));
    if (codes.length > 1) console.log(`\nBATCH\n${o.tasks.map((t, n) => `   ${t.id}: ${['released', 'stopped or refunded', '', 'no contract, or refused to sign'][codes[n]!]}`).join('\n')}`);
  } finally {
    await close();
  }
  return codes.length === 1 ? codes[0]! : codes.includes(1) ? 1 : 0;
}

function metered(p: Provider): { provider: Provider; used: { calls: number; microUsd: number } } {
  const used = { calls: 0, microUsd: 0 };
  return {
    used,
    provider: {
      ...p,
      turn: async (...a: Parameters<Provider['turn']>) => {
        used.calls++;
        const r = await p.turn(...a);
        used.microUsd += priceOf(p.model, r.usage) ?? 0;
        return r;
      },
    },
  };
}

async function one(task: Scenario, pair: Pair, out: string): Promise<number> {
  const printed: string[] = [];
  const log = console.log;
  console.log = (text = '') => {
    printed.push(String(text));
    log(text);
  };
  const started = new Date();
  const buyer = metered(pair.buyer);
  const seller = metered(pair.seller);
  const record: J = { task: { id: task.id, level: task.level, title: task.title, modelledOn: task.modelledOn, baggage: task.baggage }, startedAt: started.toISOString(), models: { buyer: pair.buyer.model, seller: pair.seller.model }, modelUse: { buyer: buyer.used, seller: seller.used }, steps: [] };
  try {
    return await play(task, { buyer: buyer.provider, seller: seller.provider }, record);
  } catch (e) {
    const { plain, Refusal } = await import('../../examples/goal-kit.ts');
    const refused = e instanceof Refusal;
    record.stopped = plain((e as Error).message, 2000);
    console.log(`\n${refused ? 'refused' : 'stopped'}: ${record.stopped}`);
    console.log(record.fundingStarted ? `the buyer signed ${record.fundingStarted}, so its payment may be held: if no work is delivered in time, the payment goes back` : 'the buyer signed nothing, and no money moved');
    return refused ? 3 : 1;
  } finally {
    console.log = log;
    record.seconds = Math.round((Date.now() - started.getTime()) / 1000);
    const dir = join(out, `${started.toISOString().replace(/[:.]/g, '-')}-${task.id}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'transcript.txt'), `${printed.join('\n')}\n`);
    writeFileSync(join(dir, 'record.json'), `${JSON.stringify(record, strings, 2)}\n`);
    log(`\nrecord, with the whole reasoning: ${dir}\n`);
  }
}

async function play(task: Scenario, pair: Pair, record: J): Promise<number> {
  const kit = await import('../../examples/goal-kit.ts');
  onlyThese(kit.OPERATORS);
  const { answerTo, Party, readProposal, settled, who } = await import('../../examples/negotiate-parties.ts');
  const { contractOfProposal, contractOfTerms, redline, sameContract, termsOf, written } = await import('./contract.ts');
  const { doWork, Negotiator, TRIES, TURN_MS } = await import('./agents.ts');
  const { plain, sleep } = kit;
  const reasonText = (s: string) => s.split('\n').map((l) => plain(l, 20_000)).join('\n');

  console.log('Two agents write a contract and run it on Crow');
  console.log(`task: ${task.title}`);
  const { settlement } = (await (await fetch(`${kit.OPERATORS[0]}/.well-known/holdback.json`)).json()) as J;
  record.world = settlement?.kind === 'chain' ? `chain ${plain(settlement.chainId, 20)}` : 'SimChain';
  console.log(`buyer ${pair.buyer.model}, seller ${pair.seller.model}; ${record.world}; test tokens only`);
  console.log("THINKS is the reasoning text the model's provider returned with each answer. The other agent never sees it. It may not be everything the model weighed.");
  console.log('SAYS is what the other agent receives.\n');

  const stop = new AbortController();
  const w = await kit.connect();
  const symbol = w.pin.token.symbol;
  const token = w.pin.token.id;
  const buyer = new Party(w);
  const seller = new Party(w);
  await kit.faucet(w, buyer.agent);
  await kit.faucet(w, seller.agent);

  for (const side of ['buyer', 'seller'] as const) {
    if (!task.baggage[side].length) continue;
    console.log(`\nONLY THE ${side.toUpperCase()} KNOWS`);
    for (const b of task.baggage[side]) wrap(b).forEach((l, i) => console.log(`   ${i ? '  ' : '- '}${l}`));
  }

  let n = 0;
  let table: Contract | undefined;
  const think = (reasoning: readonly string[]) => {
    const text = reasonText(reasoning.join('\n')).trim();
    if (!text) return console.log('   THINKS  (the provider returned no reasoning)');
    const cut = Array.from(text).slice(0, SHOWN).join('');
    wrap(cut).forEach((l, i) => console.log(`   ${i ? '      ' : 'THINKS'}  ${l}`));
    if (cut.length < text.length) console.log(`           [${Array.from(text).length - SHOWN} more characters in record.json]`);
  };
  const step = (by: 'buyer' | 'seller', does: string, t: { reasoning: string[]; message: string; contract?: Contract; heard: boolean }): void => {
    const name = `${by.toUpperCase()} ${who(by === 'buyer' ? buyer : seller)}`;
    console.log(`\n${++n}. ${name} ${does}`);
    think(t.reasoning);
    console.log(`   SAYS    "${plain(t.message, 200)}"${t.heard ? '' : ' (shown here only: signing is the answer the other agent gets)'}`);
    if (t.contract) {
      const lines = table ? redline(table, t.contract, symbol) : written(t.contract, symbol);
      lines.forEach((l, i) => wrap(l).forEach((x, k) => console.log(`   ${i || k ? '     ' : table ? 'EDITS' : 'DRAFT'}   ${k ? '  ' : ''}${x}`)));
      table = t.contract;
    }
    record.steps.push({ at: new Date().toISOString(), by, does, says: t.message, reasoning: t.reasoning, ...(t.contract ? { contract: t.contract } : {}) });
  };

  const selling = (async () => {
    const mind = new Negotiator('seller', task, pair.seller, symbol, { signal: stop.signal });
    const seen = new Set<string>();
    const offers = new Map<Hex, { terms: J; contract: Contract }>();
    let round = 0;
    const sign = async (to: { from: string; encryptionPublicKey: string; id: Hex }, c: Contract): Promise<Hex> => {
      const made = await seller.agent.offer({
        nonce: to.id, template: 'default', clubId: w.clubId, seller: seller.agent.address, buyer: { address: to.from, encryptionPublicKey: to.encryptionPublicKey }, adjudicators: w.adjudicators,
        ...termsOf(c, token), timing: { ...WINDOWS, deliverWithinSec: c.minutes * 60 },
      });
      offers.set(made.id, { terms: made.terms, contract: c });
      return made.id;
    };
    while (!stop.signal.aborted) {
      for (const row of (await seller.inbox.list()).rows.reverse()) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        const ask = await readProposal(seller, row);
        if ('why' in ask) continue;
        const theirs = contractOfProposal(ask.proposal, token);
        if (typeof theirs === 'string') {
          await seller.decline(ask.from, ask.encryptionPublicKey, ask.id, theirs, ask.expiresAt);
          continue;
        }
        const { move, reasoning } = await mind.next(theirs, ask.want, ++round);
        if (stop.signal.aborted) return;
        if (move.kind === 'accept') {
          await sign(ask, theirs);
          step('seller', 'signs the draft as it stands', { reasoning, message: move.message, heard: false });
        } else if (move.kind === 'walk') {
          step('seller', 'walks away', { reasoning, message: move.message, heard: true });
          await seller.decline(ask.from, ask.encryptionPublicKey, ask.id, move.message, ask.expiresAt);
        } else {
          step('seller', 'changes the contract and signs its own draft', { reasoning, message: move.message, contract: move.contract, heard: true });
          await sign(ask, move.contract);
          await seller.decline(ask.from, ask.encryptionPublicKey, ask.id, move.message, ask.expiresAt);
        }
      }
      for (const [id, o] of offers) {
        const states: J[] = await Promise.all(seller.agent.sources().map((api) => seller.agent.call('GET', `/v1/commitments/${id}`, undefined, api).catch(() => ({}))));
        if (!states.every((s) => s.escrowState === 'Held')) continue;
        offers.delete(id);
        const { file, reasoning } = await doWork(pair.seller, task, o.contract, stop.signal);
        record.work = { file, reasoning };
        await seller.agent.deliver(o.terms, new TextEncoder().encode(file));
        console.log(`\n${++n}. SELLER ${who(seller)} does the work and delivers it sealed`);
        think(reasoning);
      }
      await sleep(w.pin.chain ? 1500 : 100);
    }
  })();

  const buying = (async (): Promise<{ id: Hex; contract: Contract } | undefined> => {
    const mind = new Negotiator('buyer', task, pair.buyer, symbol, { signal: stop.signal });
    const address = seller.agent.address;
    let theirs: Contract | undefined;
    let mine: Contract | undefined;
    let said: string | undefined;
    let open: Hex | undefined;
    for (let round = 1; ; round++) {
      if (open && theirs && mine && sameContract(theirs, mine)) return pay(open, theirs, undefined);
      const { move, reasoning } = await mind.next(theirs, said, round);
      stop.signal.throwIfAborted();
      if (move.kind === 'walk') {
        step('buyer', 'walks away', { reasoning, message: move.message, heard: false });
        return undefined;
      }
      if (move.kind === 'accept') return pay(open!, theirs!, { reasoning, message: move.message });
      const asked = move.contract;
      mine = asked;
      step('buyer', theirs ? 'changes the contract and sends it back' : 'sends the first draft', { reasoning, message: move.message, contract: asked, heard: true });
      const t = termsOf(asked, token);
      const id = await buyer.request(seller.card, {
        type: 'crow-proposal', offer: 'contract', buyer: buyer.agent.address, buyerEncryptionPublicKey: buyer.agent.encryptionPublicKey, want: move.message, scope: { offer: 'contract' },
        terms: { template: 'default', disclosure: 'public', ...t, timing: { deliverWithinSec: asked.minutes * 60 } }, ...(open ? { answers: open } : {}),
      });
      const a = await answerTo(buyer, address, id, (x) => contractOfTerms(x, token), (c) => sameContract(c, asked), { signal: stop.signal, waitMs: TRIES * TURN_MS + 60_000 });
      if (!a.offer) return undefined;
      open = a.offer.id;
      theirs = a.draft;
      said = a.said;
    }
    async function pay(id: Hex, c: Contract, why: { reasoning: string[]; message: string } | undefined) {
      if (why) step('buyer', 'signs the draft as it stands', { ...why, heard: false });
      console.log('\nTHE CONTRACT BOTH SIGN');
      for (const l of written(c, symbol)) wrap(l).forEach((x, k) => console.log(`   ${k ? '  ' : ''}${x}`));
      console.log('');
      const windows = { offer: WINDOWS.offerExpiresInSec, fund: WINDOWS.fundWithinSec, deliverBy: c.minutes * 60, judge: WINDOWS.judgeWithinSec, fallback: WINDOWS.fallbackWithinSec, appealWindow: WINDOWS.appealWindowSec, appealDecide: WINDOWS.appealDecideSec };
      const terms = await kit.checkOffer(w, buyer.agent, id, address, { ...termsOf(c, token), windows });
      stop.signal.throwIfAborted();
      record.fundingStarted = id;
      record.contract = c;
      await kit.fund(w, buyer.agent, terms, c.price + 5_000_000n);
      return { id, contract: c };
    }
  })();

  const failed = selling.then(() => new Promise<never>(() => {}));
  try {
    const deal = await Promise.race([buying, failed]);
    if (!deal) {
      record.outcome = { state: 'no contract' };
      console.log('\nNo contract: the buyer signed nothing, and no money moved.');
      return 3;
    }
    const done = await Promise.race([settled(buyer, deal.id), failed]);
    const j = (await buyer.agent.call('GET', `/v1/commitments/${deal.id}/judgment`).catch(() => null)) as J;
    const released = done.escrowState === 'Released';
    const members: J[] = j?.panel?.members ?? [];
    const standIn = members.some((m) => String(m.model).startsWith('placeholder-'));
    console.log('\nOUTCOME');
    console.log(`   checks: ${(j?.deterministic ?? []).map((c: J) => `${plain(c.checkId, 40)} ${c.passed ? 'pass' : 'FAIL'}`).join(', ') || 'none'}`);
    console.log(`   judges: ${members.map((m) => `${plain(m.model, 60)} ${plain(m.verdict?.overall ?? m.status, 20)}`).join(', ') || 'no panel ran'}${standIn ? ' (stand-ins that accept the work: no model judged it)' : ''}`);
    console.log(`   ${released ? 'the payment went to the seller and the file to the buyer, in one step' : 'the work did not meet the contract: the payment went back, and the seller keeps the file'}`);
    record.outcome = { state: done.escrowState, commitmentId: deal.id, judgment: j };
    if (released) {
      console.log('   the file:');
      for (const l of (await buyer.agent.openDelivery(deal.id)).trim().split('\n')) console.log(`   ${plain(l, 400)}`);
    }
    await kit.chainLines(w, buyer.agent, deal.id);
    console.log(`   commitment ${deal.id}`);
    return released ? 0 : 1;
  } finally {
    stop.abort(new Error('the run ended'));
    await Promise.allSettled([selling, buying]);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(await main(process.argv.slice(2)));
