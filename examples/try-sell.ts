import { readFileSync, statSync } from 'node:fs';
import type { Hex } from 'viem';
import { checksFor, DELIVERABLE, FPS, newLab, newOrder, recordEpisode } from './robot-episode.ts';
import { at, chainLines, connect, faucet, flags, fromParty, plain, run, say, short, sleep, TEST_BUYER, until, Unavailable, type J } from './goal-kit.ts';
import { stateName, takeIn, theirWords, withWords } from './answers.ts';
import { inOwnNames } from './verify.ts';

const option = flags([
  "try-sell: sells work to Crow's test buyer under deterministic checks, with fresh keys and test tokens only. --sample robot-log sells a robot's joint log, --sample robot-episode a robot arm episode in the LeRobot v3 layout; --work and --terms sell your own; --outcome refund delivers work that fails a check.",
  'usage: node try-sell.mjs [--buyer <test buyer URL>] [--sample customers|robot-log|robot-episode] [--work <file> --terms <file>] [--outcome release|refund]',
  'example: node try-sell.mjs --sample robot-log',
], ['--buyer', '--sample', '--work', '--terms', '--outcome']);
const BUYER = (option('--buyer') ?? TEST_BUYER).replace(/\/+$/, '');
const OUTCOME = option('--outcome') ?? 'release';

const JOINTS = ['base', 'shoulder', 'elbow', 'wrist'];
const ROBOT_COLUMNS = ['t_ms', 'joint', 'position_rad', 'torque_nm'];
const robotRows = (times: number[]) => [ROBOT_COLUMNS.join(','), ...times.flatMap((t) => JOINTS.map((j, i) => `${t},${j},${((t + i) / 100).toFixed(3)},${(1.5 + i / 10).toFixed(2)}`))].join('\n') + '\n';
type Sample = { price: string; deliverable: J; checks: J[]; good: string | Uint8Array; bad: string | Uint8Array; says: string; note?: string };
const SAMPLES: Record<string, Sample | (() => Promise<Sample>)> = {
  customers: {
    price: '25000000',
    deliverable: { kind: 'dataset', description: 'customers.csv, one row per customer', format: 'text/csv' },
    checks: [
      { id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] },
      { id: 'rows', type: 'row_count_range', required: true, min: 3, max: 3 },
      { id: 'uniq', type: 'unique_key', required: true, columns: ['customer_id'] },
    ],
    good: 'customer_id,email\n1,ada@example.com\n2,alan@example.com\n3,grace@example.com\n',
    bad: 'customer_id,email\n1,ada@example.com\n2,alan@example.com\n',
    says: '3 rows of customer_id,email',
  },
  'robot-log': {
    price: '10000000',
    deliverable: { kind: 'dataset', description: 'robot-log.csv: one pick-and-place run, one row per joint reading', format: 'text/csv' },
    checks: [
      { id: 'format', type: 'csv_columns_exact', required: true, columns: ROBOT_COLUMNS },
      { id: 'rows', type: 'row_count_range', required: true, min: 6, max: 600 },
      { id: 'one-reading', type: 'unique_key', required: true, columns: ['t_ms', 'joint'] },
      { id: 'positions', type: 'null_rate_max', required: true, column: 'position_rad', maxBps: 0 },
      { id: 'joints', type: 'regex_match_rate_min', required: true, column: 'joint', pattern: '^(base|shoulder|elbow|wrist)$', minBps: 10000 },
    ],
    good: robotRows([0, 20, 40]),
    bad: robotRows([0]),
    says: "one robot run's data log, 12 joint readings",
  },
  'robot-episode': async () => {
    const lab = await newLab();
    const order = newOrder();
    const seconds = 10;
    const wp = (w: number[]) => w.join(',');
    return {
      price: '20000000',
      deliverable: DELIVERABLE,
      checks: checksFor(lab, order),
      good: await recordEpisode(lab, order, { seconds }),
      bad: await recordEpisode(lab, order, { seconds, faults: { nonce: newOrder().nonce } }),
      says: `one robot arm episode in the LeRobot v3 layout, ${seconds * FPS} frames (${seconds} s at ${FPS} Hz)`,
      note: `the seller drew the order itself, because the test buyer issues no orders yet: nonce ${order.nonce}; waypoints in degrees w1 ${wp(order.waypoints.w1)}, w2 ${wp(order.waypoints.w2)}, w3 ${wp(order.waypoints.w3)}`,
    };
  },
};
const TIMING = { offerExpiresInSec: 600, fundWithinSec: 900, deliverWithinSec: 3600, judgeWithinSec: 60, fallbackWithinSec: 60, appealWindowSec: 0, appealDecideSec: 60 };
const MAX_FILE = 1 << 20;

async function whatToSell(): Promise<{ price: string; deliverable: J; checks: J[]; work: Uint8Array; says: string; note?: string }> {
  const work = option('--work'), termsFile = option('--terms'), sample = option('--sample');
  if ((work === undefined) !== (termsFile === undefined)) throw new Error('--work and --terms go together: the work to deliver and the JSON file with its price, deliverable and checks');
  if (work !== undefined) {
    if (sample !== undefined || OUTCOME !== 'release') throw new Error('--work and --terms take neither --sample nor --outcome: the checks you wrote decide');
    const readSmall = (f: string): Buffer => {
      if (!statSync(f).isFile()) throw new Error(`${plain(f)} is not a regular file`);
      const b = readFileSync(f);
      if (b.length > MAX_FILE) throw new Error(`${plain(f)} is over ${MAX_FILE} bytes`);
      return b;
    };
    const bytes = readSmall(work);
    const t = JSON.parse(readSmall(termsFile!).toString('utf8'));
    if (!/^[0-9]{1,30}$/.test(String(t?.price)) || typeof t?.deliverable?.kind !== 'string' || typeof t?.deliverable?.format !== 'string' || !Array.isArray(t?.checks)) throw new Error(`${plain(termsFile)} must be {"price": "<base units>", "deliverable": {"kind", "description", "format"}, "checks": [...]}`);
    return { price: String(t.price), deliverable: t.deliverable, checks: t.checks, work: new Uint8Array(bytes), says: `${plain(work, 80)} (${bytes.length} bytes)` };
  }
  const entry = Object.hasOwn(SAMPLES, sample ?? 'customers') ? SAMPLES[sample ?? 'customers'] : undefined;
  if (!entry) throw new Error(`--sample is customers, robot-log or robot-episode, not ${plain(sample)}`);
  if (OUTCOME !== 'release' && OUTCOME !== 'refund') throw new Error(`--outcome is release or refund, not ${plain(OUTCOME)}`);
  const s = typeof entry === 'function' ? await entry() : entry;
  const bytes = OUTCOME === 'refund' ? s.bad : s.good;
  return { price: s.price, deliverable: s.deliverable, checks: s.checks, work: typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes, says: s.says, ...(s.note ? { note: s.note } : {}) };
}

await run(async () => {
  const started = Date.now();
  console.log("Crow seller deal with Crow's test buyer: test tokens only, nothing here is real money");
  if (!/^https?:\/\/\S+$/.test(BUYER)) throw new Error('--buyer takes the test buyer URL, such as https://crow.direct/agents/test-buyer');
  const sale = await whatToSell();
  at('keys');
  const w = await connect();
  const seller = w.fresh();
  say(`seller ${short(seller.address)}: fresh keys, held in memory only; paid at this address (no separate payout address)`);
  at('faucet');
  await faucet(w, seller);

  at('buyer');
  const card = (await fromParty(`${BUYER}/agent.json`)).body;
  if (card?.type !== 'crow-buyer' || !/^0x[0-9a-fA-F]{40}$/.test(card.buyer ?? '') || !/^[A-Za-z0-9_-]{43}$/.test(card.buyerEncryptionPublicKey ?? '')) throw new Unavailable(`${plain(BUYER)}/agent.json is not a crow-buyer card with an address and an encryption key`);
  if (new URL(card.intake?.api ?? 'x:').origin !== new URL(BUYER).origin) throw new Unavailable(`the card's intake is not on ${new URL(BUYER).origin}`);
  const buyer = String(card.buyer).toLowerCase();
  say(`Crow's test buyer at ${plain(BUYER)}: it buys from ${short(buyer)}`);

  at('offer');
  if (sale.note) say(sale.note);
  const disclosure = Array.isArray(card.accepts?.disclosures) && card.accepts.disclosures.includes('private') ? 'private' : 'public';
  const { id, terms } = await seller.offer({
    disclosure,
    template: 'checks-only', clubId: w.clubId, seller: seller.address,
    buyer: { address: buyer, encryptionPublicKey: card.buyerEncryptionPublicKey },
    adjudicators: w.adjudicators, price: { token: w.pin.token.id, amount: sale.price }, deliverable: sale.deliverable, checks: sale.checks, timing: TIMING,
    ...(OUTCOME === 'refund' ? { cureCap: 0 } : {}),
  });
  say(`${short(id)} offered: ${sale.says} for ${w.tusd(sale.price)}, checks ${sale.checks.map((c: J) => plain(c.id, 40)).join(', ')}`);
  at('post');
  const posted = await fetch(card.intake.api, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commitmentId: id }), signal: AbortSignal.timeout(15_000) });
  const raw: J = await posted.json().catch(() => null);
  const answer: J = posted.ok && raw !== null ? takeIn('intake', raw) : raw;
  if (posted.status !== 202 && posted.status !== 200) throw withWords(new Error(`the test buyer refused the offer (status ${posted.status})`), theirWords(new URL(card.intake.api).host, [answer?.error, answer?.rule && `rule ${answer.rule}`].filter(Boolean).join(', ')));
  say('the test buyer took the offer: it agrees and funds once the adjudicator accepts');

  at('held');
  await until(seller, id as Hex, ['Held'], 5 * 60_000, 2000);
  say('Held on every operator: the test buyer agreed and funded');
  at('deliver');
  const delivered = await seller.deliver(terms, sale.work);
  say(`${stateName(delivered.escrowState)}: ${sale.work.length} bytes, encrypted to the buyer and the three adjudicators`);

  at('outcome');
  const done = await until(seller, id as Hex, ['Released', 'Refunded'], 300_000, 2000);
  try {
    const j = inOwnNames(await seller.readJudgment(id as Hex), terms);
    say(`${done.escrowState}: checks ${j.deterministic.map((c: J) => `${plain(c.checkId, 40)} ${c.passed ? 'pass' : 'FAIL'}`).join(', ')}; decision ${plain(j.aggregate?.decision, 20)}`);
  } catch {
    say(`${done.escrowState}: no judgment record served`);
  }
  for (let i = 0; i < 10; i += 1, await sleep(2000)) {
    const s = (await fromParty(`${BUYER}/status/${id}`, {}, 'status').catch(() => null))?.body;
    if (s && !['accepted', 'funded'].includes(s.status)) {
      const words = theirWords(new URL(BUYER).host, [s.status, s.detail].filter(Boolean).join(': '));
      if (words) say(words);
      break;
    }
  }
  const expected = OUTCOME === 'refund' ? 'Refunded' : 'Released';
  if (done.escrowState !== expected) throw new Error(`the deal ended ${done.escrowState}, not ${expected}`);
  at('balances');
  say(`seller ${w.tusd(await seller.trusted(`/v1/balances/${seller.address}`, (x) => x.amount))}`);
  await chainLines(w, seller, id as Hex);
  at('final');
  say(`${done.escrowState} in ${Math.round((Date.now() - started) / 1000)} s with Crow's test buyer as the other party`);
  at('done');
  say(`commitment ${id} ${done.escrowState}`);
});
