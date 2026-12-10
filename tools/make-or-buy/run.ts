import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { onlyThese, simWorld } from '../../examples/negotiate.ts';
import { inputPrice } from '../duet/measures.ts';
import { liveProvider, pinnedModel, type Provider } from '../duet/providers.ts';
import { GOALS, type Goal } from './goals.ts';
import type { Pair } from './report.ts';

const USAGE = [
  'make-or-buy: gives one model each goal twice with the same budget, alone and able to buy through Crow, and compares the results. Test tokens only.',
  'usage: pnpm make-or-buy [--buyer scripted|claude|deepseek] [--seller scripted|claude|deepseek] [--buyer-model <id>] [--seller-model <id>] [--goal <id>]... [--repeat <1-10>] [--out <dir>]',
  `goals: ${GOALS.map((g) => g.id).join(', ')}`,
  'A live buyer or seller needs the agent keys: op run --env-file=config/secrets/agents.refs -- pnpm make-or-buy --buyer claude --seller deepseek',
].join('\n');
const OUT = fileURLToPath(new URL('../../reports/scratch/make-or-buy', import.meta.url));
const VENDOR = { claude: 'anthropic', deepseek: 'deepseek' } as const;
type Who = 'scripted' | keyof typeof VENDOR;
const isWho = (v: string): v is Who => v === 'scripted' || v in VENDOR;

interface Options {
  buyer: Who;
  seller: Who;
  buyerModel: string | undefined;
  sellerModel: string | undefined;
  goals: Goal[];
  repeat: number;
  out: string;
}
function options(args: string[]): Options | string {
  try {
    const { values: v } = parseArgs({ args, options: { buyer: { type: 'string' }, seller: { type: 'string' }, 'buyer-model': { type: 'string' }, 'seller-model': { type: 'string' }, goal: { type: 'string', multiple: true }, repeat: { type: 'string' }, out: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
    if (v.help) return USAGE;
    const buyer = v.buyer ?? 'scripted';
    const seller = v.seller ?? 'scripted';
    if (!isWho(buyer) || !isWho(seller)) return `--buyer and --seller take scripted, claude or deepseek\n${USAGE}`;
    const unknown = (v.goal ?? []).filter((g) => !GOALS.some((x) => x.id === g));
    if (unknown.length) return `there is no goal ${unknown.join(', ')}\n${USAGE}`;
    if (v.repeat !== undefined && !/^([1-9]|10)$/.test(v.repeat)) return `--repeat takes a whole number from 1 to 10\n${USAGE}`;
    return { buyer, seller, buyerModel: v['buyer-model'], sellerModel: v['seller-model'], goals: GOALS.filter((g) => !v.goal || v.goal.includes(g.id)), repeat: Number(v.repeat ?? 1), out: v.out ?? OUT };
  } catch (e) {
    return `${(e as Error).message}\n${USAGE}`;
  }
}

function provider(who: Who, id: string | undefined): Provider | string | undefined {
  if (who === 'scripted') return undefined;
  const { model } = pinnedModel(VENDOR[who], id);
  return inputPrice(model) ? liveProvider(VENDOR[who], model, process.env) : `${model} has no price in config/model-prices.json`;
}
const strings = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);

export async function main(args: string[]): Promise<number> {
  const o = options(args);
  if (typeof o === 'string') {
    (o === USAGE ? console.log : console.error)(o);
    return o === USAGE ? 0 : 2;
  }
  let buyer: Provider | string | undefined;
  let seller: Provider | string | undefined;
  try {
    buyer = provider(o.buyer, o.buyerModel);
    seller = provider(o.seller, o.sellerModel);
  } catch (e) {
    buyer = (e as Error).message;
  }
  for (const p of [buyer, seller]) {
    if (typeof p !== 'string') continue;
    console.error(p);
    return 2;
  }
  const closeWorld = await simWorld(500);
  const { connect, faucet, OPERATORS, units } = await import('../../examples/goal-kit.ts');
  onlyThese(OPERATORS);
  const { runArm, BUDGET, MODEL_CAP } = await import('./agent.ts');
  const { Purchase, Shop } = await import('./market.ts');
  const { modelWork, preparedWork } = await import('./seller.ts');
  const { scriptedBuyer } = await import('./scripted.ts');
  const { report, total, verdict } = await import('./report.ts');

  const log = console.log;
  const chain: string[] = [];
  const quietly = async <T>(f: () => Promise<T>): Promise<T> => {
    console.log = (...x: unknown[]) => void chain.push(x.join(' '));
    try {
      return await f();
    } finally {
      console.log = log;
    }
  };
  const at = new Date().toISOString();
  const pairs: Pair[] = [];
  let sellerMicroUsd = 0n;
  const name = (p: Provider | string | undefined) => (typeof p === 'object' ? p.model : 'scripted');
  log(`make or buy: buyer ${name(buyer)}, seller ${name(seller)}; ${o.goals.length} goals, ${o.repeat} ${o.repeat === 1 ? 'run' : 'runs'} each way; ${typeof buyer === 'object' ? `at most $${units(MODEL_CAP * BigInt(2 * o.goals.length * o.repeat))} of buyer model use in all, and ` : ''}a budget of $${units(BUDGET)} for each run`);
  const w = await quietly(connect);
  const shop = new Shop(w, typeof seller === 'object' ? modelWork(seller, (x) => (sellerMicroUsd += x)) : preparedWork);
  const broken = shop.done.then(() => new Promise<never>(() => {}));
  try {
    await quietly(() => faucet(w, shop.me.agent));
    for (const goal of o.goals) {
      for (let repeat = 1; repeat <= o.repeat; repeat++) {
        const alone = await runArm({ goal, provider: (buyer as Provider | undefined) ?? scriptedBuyer(goal, 'alone') });
        const purchase = new Purchase(w, shop.card);
        const fee = await quietly(async () => {
          await faucet(w, purchase.me.agent);
          return purchase.fee();
        });
        const withCrow = await quietly(() => Promise.race([runArm({ goal, provider: (buyer as Provider | undefined) ?? scriptedBuyer(goal, 'with Crow'), market: { purchase, fee } }), broken]));
        const pair: Pair = { goal: goal.id, repeat, alone: { ...alone, score: goal.score(alone.files) }, withCrow: { ...withCrow, score: goal.score(withCrow.files) } };
        pairs.push(pair);
        const one = (a: Pair['alone']) => `${a.score.points} of ${a.score.of} for $${units(total(a))}`;
        log(`${goal.id} ${repeat}: alone ${one(pair.alone)}; with Crow ${one(pair.withCrow)}, bought ${withCrow.bought.join(', ') || 'nothing'}; ${verdict([pair]).finding}`);
      }
    }
  } finally {
    await shop.close();
    await closeWorld();
    if (pairs.length) {
      const dir = join(o.out, at.replace(/[:.]/g, '-'));
      mkdirSync(dir, { recursive: true });
      const text = report(GOALS, pairs, { buyer: name(buyer), seller: name(seller), at });
      writeFileSync(join(dir, 'report.md'), text);
      writeFileSync(join(dir, 'runs.json'), `${JSON.stringify({ at, buyer: name(buyer), seller: name(seller), sellerModelMicroUsd: sellerMicroUsd, pairs, chain }, strings, 2)}\n`);
      log(`\n${text}\nrecord: ${dir}`);
    }
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(await main(process.argv.slice(2)));
