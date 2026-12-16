import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { farOperators, onlyThese, simWorld } from '../../examples/negotiate.ts';
import { Budget } from '../duet/approvals.ts';
import { priceOf } from '../duet/measures.ts';
import { DEFAULT_MODEL, liveProvider, pinnedModel, registry, THINKING_OUTPUT_TOKENS, type Provider } from '../duet/providers.ts';
import type { Contract } from './contract.ts';
import { BATCH, scenarioOf, SCENARIOS, wholeIn, type Scenario } from './scenarios.ts';
import { SPACES } from './spaces.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type Hex = `0x${string}`;

const USAGE = [
  'contract: two model-driven agents write one contract by sending each other drafts, sign it and run it on Crow. Test tokens only.',
  'usage: pnpm contract [--task <id>]... [--batch] [--sepolia] [--buyer-model <id>] [--seller-model <id>] [--out <dir>]',
  `  --task          one of ${SCENARIOS.map((x) => x.id).join(', ')}; the default is tea-shop`,
  '  --batch         the five harder tasks, one after the other',
  '  --sepolia       run on the live test network with its live judges; the default is SimChain in this process',
  '  --buyer-model   a Claude or DeepSeek model in config/judges-live.yaml; the default is deepseek-v4-pro, or the one the task names',
  '  --seller-model  the same for the seller',
  'It needs the agent keys: op run --env-file=config/secrets/agents.refs -- pnpm contract',
].join('\n');
const LIVE_OPERATORS = 'https://api.crow.direct,https://api2.crow.direct';
const OUT = fileURLToPath(new URL('../../reports/scratch/contract', import.meta.url));
export const MODEL_CAP_MICRO_USD = 3_000_000;
const WINDOWS = { offerExpiresInSec: 3600, fundWithinSec: 4500, judgeWithinSec: 300, fallbackWithinSec: 300, appealWindowSec: 0, appealDecideSec: 300 };
const SHOWN = 900;

export interface Pair {
  buyer: Provider;
  seller: Provider;
  reader?: Provider;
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
function thinking(): (chars: number) => void {
  let shown = 0;
  return (chars) => {
    if (!process.stderr.isTTY) return;
    if (chars < shown) shown = 0;
    if (chars - shown < 500) return;
    shown = chars;
    process.stderr.write(`\r   ... thinking, ${chars.toLocaleString('en-US')} characters so far\x1b[K\r`);
  };
}

export function models(o: { buyerModel?: string | undefined; sellerModel?: string | undefined }, s: Scenario, env = process.env): Pair | string {
  const one = (id: string = DEFAULT_MODEL.deepseek) => {
    const found = registry().find((r) => r.id === id);
    if (!found) throw new Error(`there is no model ${id} in config/judges-live.yaml: pick one of ${registry().map((r) => r.id).join(', ')}`);
    const vendor = found.provider === 'anthropic' ? 'anthropic' : 'deepseek';
    const p = liveProvider(vendor, pinnedModel(vendor, id).model, env, { thinking: { progress: thinking() } });
    if (typeof p === 'string') throw new Error(p);
    return new Budget(MODEL_CAP_MICRO_USD).guard(p, THINKING_OUTPUT_TOKENS);
  };
  try {
    return { buyer: one(o.buyerModel ?? s.models?.buyer), seller: one(o.sellerModel ?? s.models?.seller), ...(SPACES[s.id] ? { reader: one() } : {}) };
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
  const far = o.sepolia ? undefined : farOperators();
  if (far) {
    console.error(far);
    return 2;
  }
  const pairs: Pair[] = [];
  for (const task of o.tasks) {
    const pair = standIns ? standIns(task) : models(o, task);
    if (typeof pair === 'string') {
      console.error(pair);
      return 2;
    }
    pairs.push(pair);
  }
  if (o.sepolia) process.env['HOLDBACK_OPERATORS'] = LIVE_OPERATORS;
  const close = process.env['HOLDBACK_OPERATORS'] ? async () => {} : await simWorld();
  const codes: number[] = [];
  try {
    if (o.tasks.length > 1) console.log(`${o.tasks.length} tasks, at most $${(o.tasks.length * 3 * MODEL_CAP_MICRO_USD) / 1_000_000} of model use in all\n`);
    for (const [n, task] of o.tasks.entries()) codes.push(await one(task, pairs[n]!, o.out));
    if (codes.length > 1) console.log(`\nBATCH\n${o.tasks.map((t, n) => `   ${t.id}: ${['released', 'stopped or refunded', '', 'no deal, or refused to sign'][codes[n]!]}`).join('\n')}`);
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
  const reader = pair.reader && metered(pair.reader);
  const record: J = { task: { id: task.id, level: task.level, title: task.title, modelledOn: task.modelledOn, baggage: task.baggage }, startedAt: started.toISOString(), models: { buyer: pair.buyer.model, seller: pair.seller.model }, modelUse: { buyer: buyer.used, seller: seller.used, ...(reader ? { reader: reader.used } : {}) }, steps: [] };
  try {
    return await play(task, { buyer: buyer.provider, seller: seller.provider, ...(reader ? { reader: reader.provider } : {}) }, record);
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
  const { contractOfProposal, contractOfTerms, LEVEL, redline, sameContract, termsOf, written } = await import('./contract.ts');
  const { doWork, MESSAGES, Negotiator, TRIES, TURN_MS } = await import('./agents.ts');
  const { inOwnNames } = await import('../../examples/verify.ts');
  const after = await import('./after.ts');
  const { plain, sleep } = kit;
  const reasonText = (s: string) => s.split('\n').map((l) => plain(l, 20_000)).join('\n');

  console.log('Two agents write a contract and run it on Crow');
  console.log(`task: ${task.title}`);
  const { settlement } = (await (await fetch(`${kit.OPERATORS[0]}/.well-known/holdback.json`)).json()) as J;
  record.world = settlement?.kind === 'chain' ? `chain ${plain(settlement.chainId, 20)}` : 'SimChain';
  console.log(`buyer ${pair.buyer.model}, seller ${pair.seller.model}; ${record.world}; test tokens only`);
  console.log("THINKS is the reasoning text the model's provider returned with each answer. The other agent never sees it. It may not be everything the model weighed.");
  for (const side of ['buyer', 'seller'] as const) if (pair[side].vendor === 'anthropic') console.log(`The ${side} runs on Claude. Claude's API returns no raw reasoning, so none is shown for it.`);
  console.log('SAYS is what the other agent receives.');
  console.log(`Each agent may send ${MESSAGES} messages: a draft, a set of questions or a set of answers. Then they sign, or there is no deal.\n`);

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
  const code = wholeIn(task);
  const shown = (c: Contract): string[] => written(code ? { ...c, work: c.work.replace(code, () => ` [${task.whole!.name}, ${task.whole!.text.split('\n').length} lines, unchanged] `) } : c, symbol);
  const think = (by: 'buyer' | 'seller', reasoning: readonly string[]) => {
    const text = reasonText(reasoning.join('\n')).trim();
    if (!text) return console.log(`   THINKS  (${pair[by].vendor === 'anthropic' ? "Claude's API returns no raw reasoning" : 'the provider returned no reasoning'})`);
    const cut = Array.from(text).slice(0, SHOWN).join('');
    wrap(cut).forEach((l, i) => console.log(`   ${i ? '      ' : 'THINKS'}  ${l}`));
    if (cut.length < text.length) console.log(`           [${Array.from(text).length - SHOWN} more characters in record.json]`);
  };
  const step = (by: 'buyer' | 'seller', does: string, t: { reasoning: string[]; message: string; contract?: Contract; heard: boolean }): void => {
    const name = `${by.toUpperCase()} ${who(by === 'buyer' ? buyer : seller)}`;
    console.log(`\n${++n}. ${name} ${does}`);
    think(by, t.reasoning);
    console.log(`   SAYS    "${plain(t.message, 200)}"${t.heard ? '' : ' (shown here only: signing is the answer the other agent gets)'}`);
    if (t.contract) {
      const lines = table ? redline(table, t.contract, symbol) : shown(t.contract);
      lines.forEach((l, i) => wrap(l).forEach((x, k) => console.log(`   ${i || k ? '     ' : table ? 'EDITS' : 'DRAFT'}   ${k ? '  ' : ''}${x}`)));
      table = t.contract;
    }
    record.steps.push({ at: new Date().toISOString(), by, does, says: t.message, reasoning: t.reasoning, ...(t.contract ? { contract: t.contract } : {}) });
  };

  const talk = (by: 'buyer' | 'seller', does: string, word: 'ASKS' | 'ANSWERS', t: { reasoning: string[]; lines: string[] }): void => {
    console.log(`\n${++n}. ${by.toUpperCase()} ${who(by === 'buyer' ? buyer : seller)} ${does}`);
    think(by, t.reasoning);
    t.lines.forEach((l, i) => wrap(`${i + 1}) ${plain(l, 500)}`).forEach((x, k) => console.log(`   ${i || k ? ' '.repeat(7) : word.padEnd(7)} ${k ? '   ' : ''}${x}`)));
    record.steps.push({ at: new Date().toISOString(), by, does, [word.toLowerCase()]: t.lines, reasoning: t.reasoning });
  };
  const waitMs = 2 * MESSAGES * TRIES * TURN_MS + 60_000;
  const lines = (v: unknown): string[] => (Array.isArray(v) ? v.slice(0, 3).map((x) => plain(x, 500)) : []);
  const asks = (by: 'buyer' | 'seller', me: typeof buyer, to: () => { seller: string; encryptionPublicKey: string }) => async (questions: string[], reasoning: string[]): Promise<string[]> => {
    stop.signal.throwIfAborted();
    talk(by, 'asks before going on', 'ASKS', { reasoning, lines: questions });
    const card = to();
    const id = await me.request(card, { type: 'crow-question', questions, replyTo: me.card });
    for (const end = Date.now() + TRIES * TURN_MS + 60_000; Date.now() < end; await sleep(w.pin.chain ? 1000 : 100)) {
      stop.signal.throwIfAborted();
      for (const row of (await me.inbox.list()).rows) {
        const m = await me.open(row);
        if (m && m.from === card.seller.toLowerCase() && m.body.type === 'crow-answer' && m.body.answersTo === id) return lines(m.body.answers);
      }
    }
    throw new Error(`the ${by === 'buyer' ? 'seller' : 'buyer'} never answered a question`);
  };
  const answers = async (by: 'buyer' | 'seller', me: typeof buyer, mind: InstanceType<typeof Negotiator>, m: { id: string; from: string; body: J }): Promise<void> => {
    const questions = lines(m.body.questions);
    if (!questions.length || typeof m.body.replyTo?.encryptionPublicKey !== 'string') return;
    const a = await mind.answer(questions);
    stop.signal.throwIfAborted();
    talk(by, 'answers', 'ANSWERS', { reasoning: a.reasoning, lines: a.answers });
    await me.request({ seller: m.from, encryptionPublicKey: m.body.replyTo.encryptionPublicKey }, { type: 'crow-answer', answersTo: m.id, answers: a.answers });
  };

  const refused = (by: 'buyer' | 'seller') => (r: { why: string; call: unknown; reasoning: string }): void => {
    (record.refused ??= []).push({ at: new Date().toISOString(), by, ...r });
    wrap(`(the form sent the ${by}'s attempt back: ${plain(r.why, 600)})`).forEach((l) => console.log(`   ${l}`));
  };

  const selling = (async () => {
    const mind = new Negotiator('seller', task, pair.seller, symbol, { signal: stop.signal, ask: asks('seller', seller, () => buyer.card), refused: refused('seller') });
    const seen = new Set<string>();
    const offers = new Map<Hex, { terms: J; contract: Contract }>();
    const sign = async (to: { from: string; encryptionPublicKey: string; id: Hex }, c: Contract): Promise<Hex> => {
      const made = await seller.agent.offer({
        nonce: to.id, disclosure: LEVEL, template: 'default', clubId: w.clubId, seller: seller.agent.address, buyer: { address: to.from, encryptionPublicKey: to.encryptionPublicKey }, adjudicators: w.adjudicators,
        ...termsOf(c, token), timing: { ...WINDOWS, deliverWithinSec: c.minutes * 60 },
      });
      offers.set(made.id, { terms: made.terms, contract: c });
      return made.id;
    };
    while (!stop.signal.aborted) {
      for (const row of (await seller.inbox.list()).rows.reverse()) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        const m = await seller.open(row);
        if (m?.body.type === 'crow-question') {
          if (m.from === buyer.agent.address) await answers('seller', seller, mind, m);
          continue;
        }
        if (m?.body.type === 'crow-answer') continue;
        const ask = await readProposal(seller, row);
        if ('why' in ask) continue;
        const theirs = contractOfProposal(ask.proposal, token);
        if (typeof theirs === 'string') {
          await seller.decline(ask.from, ask.encryptionPublicKey, ask.id, theirs, ask.expiresAt);
          continue;
        }
        const { move, reasoning } = await mind.next(theirs, ask.want);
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
        think('seller', reasoning);
      }
      await sleep(w.pin.chain ? 1500 : 100);
    }
  })();

  const buying = (async (): Promise<{ id: Hex; contract: Contract; terms: J } | undefined> => {
    const mind = new Negotiator('buyer', task, pair.buyer, symbol, { signal: stop.signal, ask: asks('buyer', buyer, () => seller.card), refused: refused('buyer') });
    const heard = new Set<string>();
    const listen = async (done: AbortSignal): Promise<never> => {
      while (!done.aborted) {
        stop.signal.throwIfAborted();
        for (const row of (await buyer.inbox.list()).rows) {
          if (heard.has(row.id)) continue;
          heard.add(row.id);
          const m = await buyer.open(row);
          if (m?.body.type === 'crow-question' && m.from === seller.agent.address) await answers('buyer', buyer, mind, m);
        }
        await sleep(w.pin.chain ? 1000 : 100);
      }
      return new Promise<never>(() => {});
    };
    const address = seller.agent.address;
    let theirs: Contract | undefined;
    let mine: Contract | undefined;
    let said: string | undefined;
    let open: Hex | undefined;
    for (;;) {
      if (open && theirs && mine && sameContract(theirs, mine)) return pay(open, theirs, undefined);
      const { move, reasoning } = await mind.next(theirs, said);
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
        terms: { template: 'default', disclosure: LEVEL, ...t, timing: { deliverWithinSec: asked.minutes * 60 } }, ...(open ? { answers: open } : {}),
      });
      const done = new AbortController();
      const a = await Promise.race([answerTo(buyer, address, id, (x) => contractOfTerms(x, token), (c) => sameContract(c, asked), { signal: stop.signal, waitMs }), listen(done.signal)]).finally(() => done.abort());
      if (!a.offer) return undefined;
      open = a.offer.id;
      theirs = a.draft;
      said = a.said;
    }
    async function pay(id: Hex, c: Contract, why: { reasoning: string[]; message: string } | undefined) {
      if (why) step('buyer', 'signs the draft as it stands', { ...why, heard: false });
      console.log('\nTHE CONTRACT BOTH SIGN');
      for (const l of shown(c)) wrap(l).forEach((x, k) => console.log(`   ${k ? '  ' : ''}${x}`));
      console.log('');
      const windows = { offer: WINDOWS.offerExpiresInSec, fund: WINDOWS.fundWithinSec, deliverBy: c.minutes * 60, judge: WINDOWS.judgeWithinSec, fallback: WINDOWS.fallbackWithinSec, appealWindow: WINDOWS.appealWindowSec, appealDecide: WINDOWS.appealDecideSec };
      const terms = await kit.checkOffer(w, buyer.agent, id, address, { ...termsOf(c, token), windows, disclosure: LEVEL });
      stop.signal.throwIfAborted();
      record.fundingStarted = id;
      record.contract = c;
      await kit.fund(w, buyer.agent, terms, c.price + 5_000_000n);
      return { id, contract: c, terms };
    }
  })();

  const failed = selling.then(() => new Promise<never>(() => {}));
  try {
    const deal = await Promise.race([buying, failed]);
    if (!deal) {
      record.outcome = { state: 'no deal' };
      const space = SPACES[task.id];
      console.log(`\nNO DEAL: the buyer signed nothing, and no money moved.${space ? ` Each side gets what walking away is worth: the buyer ${space.walk.buyer.points} points and the seller ${space.walk.seller.points}.` : ''}`);
      return 3;
    }
    const done = await Promise.race([settled(buyer, deal.id), failed]);
    const j = inOwnNames(await buyer.agent.readJudgment(deal.id).catch(() => null), deal.terms) as J;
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
    await settlementOf(deal.id);
    await aftermath(deal.contract);
    return released ? 0 : 1;
  } finally {
    stop.abort(new Error('the run ended'));
    await Promise.allSettled([selling, buying]);
  }

  async function settlementOf(id: Hex): Promise<void> {
    try {
      const events: J[] = await buyer.agent.trusted(`/v1/commitments/${id}/events?limit=200`, (x) => x.items.map((e: J) => ({ seq: e.seq, type: e.type, at: e.at, tx: e.payload?.tx ?? null })));
      const of = (...types: string[]) => events.filter((e) => types.includes(e.type)).sort((a, b) => a.seq - b.seq)[0];
      const [funded, delivered, decided, paid] = [of('hold.funded'), of('delivery.submitted'), of('judgment.decided'), of('settlement.released', 'settlement.refunded', 'settlement.reclaimed')];
      const end = !paid || paid.type === 'settlement.released' ? 'paid' : 'refunded';
      record.settlement = {
        source: "the operators' records, which agree",
        transactions: { funded: funded?.tx ?? null, delivered: delivered?.tx ?? null, decided: decided?.tx ?? null },
        times: { held: funded?.at ?? null, delivered: delivered?.at ?? null, [end]: paid?.at ?? null },
      };
      const at = (e: J) => (e ? plain(e.at, 40) : 'not in the records');
      console.log("   times, from the operators' records:");
      console.log(`     held       ${at(funded)}`);
      console.log(`     delivered  ${at(delivered)}`);
      console.log(`     ${end.padEnd(9)}  ${at(paid)}`);
    } catch (e) {
      record.settlementFailed = plain((e as Error).message, 300);
      console.log(`   times not read: ${record.settlementFailed}`);
    }
  }

  async function aftermath(c: Contract): Promise<void> {
    const space = SPACES[task.id];
    if (space && pair.reader) {
      console.log('\nWHAT THE CONTRACT IS WORTH (a reader from neither side says what it chose, and the points follow from that)');
      try {
        const x = await after.score(pair.reader, task, c);
        record.score = x;
        for (const a of x.placed) {
          const i = space.issues.find((y) => y.id === a.issue)!;
          const says = a.choice === 'other' ? `something of their own: "${a.quote}"` : (i.choices.find((y) => y.id === a.choice)?.says ?? 'nothing said');
          wrap(`${i.about}: ${says}${a.note ? ` (${a.note})` : ''}`).forEach((l, k) => console.log(`   ${k ? '  ' : ''}${l}`));
        }
        const { worth, rank, couldBothGain: g } = x;
        const say = (s: string) => wrap(s).forEach((l, k) => console.log(`   ${k ? '  ' : ''}${l}`));
        if (!worth || !rank) say(`No total and no rank: the two agents settled ${x.open.length === 1 ? 'a point' : `${x.open.length} points`} in their own words (${x.open.map((id) => space.issues.find((y) => y.id === id)!.about).join('; ')}), and the list has no points for that.`);
        else {
          for (const side of ['buyer', 'seller'] as const) console.log(`   ${side.toUpperCase()}: ${worth[side].points} points, and walking away was worth ${worth[side].walk}. Better for it than ${rank[side]} in 100 of the contracts worth signing.`);
          if (g) say(`Left on the table: with "${space.issues.find((y) => y.id === g.issue)!.choices.find((y) => y.id === g.to)!.says}" on "${space.issues.find((y) => y.id === g.issue)!.about}", the buyer gains ${g.buyer} more and the seller ${g.seller} more.`);
          else console.log('   No single change would have helped both.');
        }
      } catch (e) {
        record.scoreFailed = plain((e as Error).message, 300);
        console.log(`   not scored: ${record.scoreFailed}`);
      }
    }
    if (!task.later.length) return;
    console.log('\nWHAT HAPPENS LATER (each agent reads the signed contract alone, and neither sees what the other says)');
    record.later = [];
    for (const e of task.later) {
      wrap(e.happens).forEach((l, i) => console.log(`   ${i ? '  ' : '* '}${l}`));
      try {
        const t = await after.test(pair, task, c, e);
        record.later.push(t);
        for (const side of ['buyer', 'seller'] as const) {
          const r = t[side];
          wrap(`${side}: ${r.what} [acts: ${r.acts}; pays: ${r.pays}${r.covered === 'yes' ? '' : r.covered === 'partly' ? '; only partly covered' : '; not covered'}${r.quote && !r.found ? '; its quote is not in the contract' : ''}]`).forEach((l, i) => console.log(`     ${i ? '  ' : ''}${l}`));
        }
        console.log(`     -> ${t.result}`);
      } catch (x) {
        record.later.push({ id: e.id, failed: plain((x as Error).message, 300) });
        console.log(`     not read: ${plain((x as Error).message, 300)}`);
      }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(await main(process.argv.slice(2)));
