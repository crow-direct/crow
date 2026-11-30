import { RoundAdjudicator, type AdjudicatorRole, type Serving } from './e2e-adjudicator.ts';
import { buyerKeys, buyerOpens, deliver, delta, eventsOf, finish, fund, get, logsOf, openDeal, reason, short, shortWindows, trigger, until, waitPast, type Deal, type Run } from './e2e-run.ts';
import { closeOnSimChain } from './e2e-scenarios-appeal.ts';
import { CHECKS, CSV, DATASET, PRICE, lastBlock, lc, paidCheck, requires, settledChecks, type J, type Scenario } from './e2e-scenario-kit.ts';
import { deliveryHashOf, freshNonce } from './verify.ts';

type Clock = { genesis: number; period: number };
const QUICKNET: Clock = { genesis: 1692803367, period: 3 };
const SIM: Clock = { genesis: 1, period: 1 };
const roundAtSec = (c: Clock, t: number): number => (t < c.genesis ? 0 : Math.floor((t - c.genesis) / c.period) + 1);

export const roundAfter = (c: Clock, lastChoiceSec: number, marginSec: number): number => roundAtSec(c, lastChoiceSec + marginSec) + 1;

export const fallbackRound = (c: Clock, judgeBy: string, marginSec: number): number => roundAfter(c, Math.floor(Date.parse(judgeBy) / 1000) - 1, marginSec);

export { QUICKNET, SIM, type Clock };

function priceFor(r: Run): string {
  if (r.round.chain) return PRICE;
  r.note("SimChain: the round's own adjudicator cannot bond at run time, so this deal is priced at 0; the money checks run on a chain");
  return '0';
}

const adjudicator = (r: Run, role: AdjudicatorRole): Promise<RoundAdjudicator> => RoundAdjudicator.ready(r, role);

function timeoutWindows(r: Run, extra: Record<string, number> = {}): Record<string, number> {
  const m = r.round.demo.minWindowSec;
  return shortWindows(r, { offerExpiresInSec: Math.max(2 * m, 20), fundWithinSec: Math.max(3 * m, 30), deliverWithinSec: Math.max(4 * m, 40), ...extra });
}

async function withSilent<T>(r: Run, primary: RoundAdjudicator, f: (serving: Serving) => Promise<T>): Promise<T> {
  const serving = await primary.serve(r, 'silent');
  try {
    return await f(serving);
  } finally {
    await serving.stop();
  }
}

function silentCheck(r: Run, deal: Deal, serving: Serving): void {
  const mine = serving.acted.filter((a) => a.id === deal.id);
  r.check("the round's primary accepts and never decides", mine.length === 1 && mine[0]!.did === 'accepted', `${mine.map((a) => a.did).join(', ') || 'nothing'}${serving.errors.length ? `; errors: ${serving.errors.join(' | ')}` : ''}`);
}

const views = (deal: Deal): Promise<J[]> => Promise.all(deal.buyer.sources().map((api) => get(deal.buyer, `/v1/commitments/${deal.id}`, api)));

const eventsOfType = (deal: Deal, type: string): Promise<J[][]> => Promise.all(deal.buyer.sources().map(async (api) => (await eventsOf(deal.buyer, deal.id, api)).filter((e) => e.type === type)));

const keysToBuyer = (deal: Deal) => logsOf(deal.record, 'KeyReleased').filter((l) => lc(l.args.recipient) === deal.buyer.address);

const callsOf = (deal: Deal, fn: string) => deal.record.transactions.flatMap((t) => t.calls).filter((c) => c.fn === fn);

async function sendTrigger(r: Run, deal: Deal, kind: 'fallback' | 'default', fn: 'triggerFallback' | 'triggerDefault', from: string[]): Promise<string> {
  try {
    await trigger(r, deal, kind);
    r.check(`${kind} relayed through the API`, true, 'accepted');
    return 'the round, through the API';
  } catch (e) {
    const why = reason(e);
    const now = (await views(deal)).map((v) => v.escrowState);
    if (!now.some((s) => from.includes(s))) return `someone else (the round's own ${kind} was refused: ${why})`;
    r.check(`${kind} relayed through the API`, false, why);
    if (!r.round.chain) throw e;
    const tx = await r.round.chain.trigger(r.round.key('buyer'), fn, deal.terms);
    deal.sent.push({ step: `${fn} (direct)`, tx });
    r.say(`${fn} sent directly by the buyer: ${r.round.chain.link(tx.tx)} (${tx.gasUsed} gas)`);
    return `the round, directly from the buyer's key (${r.round.chain.link(tx.tx)}, ${tx.gasUsed} gas)`;
  }
}

async function takeOver(r: Run, deal: Deal): Promise<string> {
  r.step = 'fallback';
  r.say(`the primary stays silent; waiting for judgeBy ${deal.terms.timing.judgeBy}`);
  await waitPast(r, deal.buyer, deal.terms.timing.judgeBy);
  const before = (await views(deal)).map((v) => v.escrowState);
  if (!before.includes('Delivered')) return `nobody: the deal was already ${before.join(' / ')}`;
  return sendTrigger(r, deal, 'fallback', 'triggerFallback', ['Delivered']);
}

async function applyDefault(r: Run, deal: Deal): Promise<string> {
  r.step = 'default';
  r.say(`the fallback stays silent too; waiting for fallbackBy ${deal.terms.timing.fallbackBy}`);
  await waitPast(r, deal.buyer, deal.terms.timing.fallbackBy);
  const by = await sendTrigger(r, deal, 'default', 'triggerDefault', ['FallbackJudging']);
  const after = await until(r, deal.buyer, deal.id, ['Defaulted', 'Refunded'], 120_000);
  if (after.escrowState === 'Defaulted') {
    await trigger(r, deal, 'apply-default');
    await until(r, deal.buyer, deal.id, ['Refunded'], 120_000);
    return `\`default\`, sent by ${by}, moved the deal to Defaulted; then \`apply-default\` refunded it`;
  }
  return `\`default\`, sent by ${by}, refunded the deal at once (on chain, triggerDefault applies the default outcome in the same transaction), so \`apply-default\` had nothing to send`;
}

async function namesPosted(r: Run, deal: Deal, what: string, fn: string): Promise<void> {
  const signed = deliveryHashOf(deal.delivery);
  const posted = (await eventsOfType(deal, 'delivery.submitted')).map((es) => lc(es.at(-1)?.payload?.deliveryHash ?? 'none'));
  const served = (await views(deal)).map((v) => lc(v.deliveryHash ?? 'none'));
  const same = [...posted, ...served].every((h) => h === lc(signed));
  if (r.round.chain) {
    const named = lc(callsOf(deal, fn).at(-1)?.args?.[1]?.deliveryHash ?? 'none');
    const onChain = lc(await r.round.chain.deliveryHashOf(deal.id, lastBlock(deal)));
    r.check(`${what} names the posted delivery (D44)`, same && named === onChain && onChain === lc(signed), `${fn} names ${short(named)}; deliveryHashOf ${short(onChain)}; both operators' delivery.submitted ${posted.map(short).join(', ')}; the signed delivery ${short(signed)}`);
  } else {
    r.check(`${what} names the posted delivery (D44)`, same, `both operators' delivery.submitted ${posted.map(short).join(', ')} and the deliveryHash they serve after it ${served.map(short).join(', ')} equal the signed delivery ${short(signed)}`);
  }
}

async function keyChecks(r: Run, deal: Deal, work: string): Promise<void> {
  const served = await buyerKeys(deal);
  r.check('both operators serve the buyer its released key', served.every((n) => n === 1), `${served.join(' and ')} envelope(s)`);
  r.check('the buyer opens the work with its released key', await buyerOpens(r, deal, work), 'decrypted, sha256 checked against the delivery');
}

export const SILENT: Scenario[] = [
  {
    id: '3b',
    title: 'Timeouts: the default outcome when primary and fallback are silent (API)',
    waitsFor: ['T-221'],
    async run(r) {
      await requires(r, ['T-221']);
      const { round } = r;
      const [buyer, seller] = [round.address('buyer'), round.address('seller')];
      const price = priceFor(r);
      const primary = await adjudicator(r, 'adjudicator-1');
      const fallback = await adjudicator(r, 'adjudicator-2');
      let deal!: Deal;
      let takenBy = '';
      let defaulted = '';
      await withSilent(r, primary, async (serving) => {
        deal = await openDeal(r, { label: "the round's silent primary and silent fallback", template: 'checks-only', deliverable: DATASET, checks: CHECKS, price, timing: timeoutWindows(r), adjudicators: { primary: primary.address, fallback: fallback.address, appeal: round.demo.adjudicators.appeal } }, [buyer, seller, primary.address, fallback.address]);
        await fund(r, deal);
        await deliver(r, deal, CSV);
        takenBy = await takeOver(r, deal);
        const judging = await until(r, deal.buyer, deal.id, ['FallbackJudging'], 120_000);
        r.check('the fallback trigger moves the deal to FallbackJudging', judging.escrowState === 'FallbackJudging', `sent by ${takenBy}`);
        defaulted = await applyDefault(r, deal);
        silentCheck(r, deal, serving);
      });
      r.say(defaulted);
      deal.record.notes.push(`fallback takeover sent by ${takenBy}; ${defaulted}`);
      const [triggered, dflt] = await Promise.all([eventsOfType(deal, 'fallback.triggered'), eventsOfType(deal, 'default.triggered')]);
      await finish(r, deal);
      const states = deal.record.operators?.views.map((v) => v.escrowState) ?? [];
      r.check('the deal ends Refunded by the default outcome', states.length > 0 && states.every((s) => s === 'Refunded') && dflt.every((es) => es.length === 1) && triggered.every((es) => es.length === 1), `${states.join(' / ')}; fallback.triggered ${triggered.map((es) => es.length).join(' and ')}, default.triggered ${dflt.map((es) => es.length).join(' and ')} event(s)`);
      r.check('the buyer gets the price and the adjudication fee back', delta(deal.record, buyer) === -(deal.operatorFee ?? 0n), `buyer ${round.amount(delta(deal.record, buyer))} (the operator fee is never refunded)`);
      const keys = await buyerKeys(deal);
      r.check('no key reaches the buyer', keys.every((n) => n === 0), `the key read serves ${keys.join(' and ')} envelope(s) to the buyer`);
      settledChecks(r, deal, 'Refunded');
      if (round.chain) {
        r.check('the seller is paid nothing (compensation from bonds is Phase 4 on the contract)', delta(deal.record, seller) === 0n, `seller ${round.amount(delta(deal.record, seller))}`);
        paidCheck(r, deal, 'the price and the adjudication fee return to the buyer on chain', buyer, BigInt(price) + BigInt(deal.terms.adjudication.fee.amount));
        const dTx = logsOf(deal.record, 'Defaulted');
        const refunded = logsOf(deal.record, 'Refunded');
        r.check('triggerDefault defaults and refunds in one transaction', dTx.length === 1 && refunded.length === 1 && dTx[0]!.tx === refunded[0]!.tx && callsOf(deal, 'triggerDefault').length === 1, `${dTx.length} Defaulted and ${refunded.length} Refunded log(s)${dTx[0] ? `, Defaulted in ${short(dTx[0].tx)}` : ''}${refunded[0] ? `, Refunded in ${short(refunded[0].tx)}` : ''}`);
        const takeover = logsOf(deal.record, 'FallbackTriggered');
        r.check('triggerFallback lands once, after judgeBy', takeover.length === 1 && callsOf(deal, 'triggerFallback').length === 1, `${takeover.length} FallbackTriggered log(s), beacon round ${takeover[0]?.args?.beaconRound ?? 'none'}`);
        r.check('no KeyReleased log names the buyer', keysToBuyer(deal).length === 0, `${keysToBuyer(deal).length} log(s)`);
      } else {
        deal.record.notes.push(`SimChain paid the seller ${round.amount(delta(deal.record, seller))} from the default outcome: its rulebook's compensation rate of a price of 0`);
      }
    },
  },
  {
    id: '4',
    title: 'Fallback when the primary is silent (API)',
    waitsFor: ['T-217', 'T-221'],
    async run(r) {
      await requires(r, ['T-217', 'T-221']);
      const { round } = r;
      const [buyer, seller] = [round.address('buyer'), round.address('seller')];
      const { fallback, appeal } = round.demo.adjudicators;
      const price = priceFor(r);
      const primary = await adjudicator(r, 'adjudicator-1');
      const timing = timeoutWindows(r, { fallbackWithinSec: Math.max(round.demo.minWindowSec, 180) });
      let deal!: Deal;
      let done: J = null;
      await withSilent(r, primary, async (serving) => {
        deal = await openDeal(r, { label: "the round's silent primary, the demo fallback and appeal adjudicators", template: 'checks-only', deliverable: DATASET, checks: CHECKS, price, timing, adjudicators: { primary: primary.address, fallback, appeal } }, [buyer, seller, primary.address, fallback]);
        await fund(r, deal);
        await deliver(r, deal, CSV);
        r.step = 'fallback';
        r.say(`the primary stays silent; at judgeBy ${deal.terms.timing.judgeBy} the world's takeover hands the deal to the demo fallback ${short(fallback)}`);
        const left = Date.parse(deal.terms.timing.fallbackBy) - (await deal.buyer.settlementNow());
        done = await until(r, deal.buyer, deal.id, ['Released', 'Refunded'], Math.max(left, 0) + 60_000).catch((e) => {
          r.check('the demo fallback adjudicator decides', false, reason(e));
          return null;
        });
        silentCheck(r, deal, serving);
      });
      if (!done) {
        const takenBy = await takeOver(r, deal);
        const how = await applyDefault(r, deal);
        deal.record.notes.push(`the fallback did not decide; takeover sent by ${takenBy}; ${how}`);
        await finish(r, deal);
        return;
      }
      const [decided, triggered] = await Promise.all([eventsOfType(deal, 'judgment.decided'), eventsOfType(deal, 'fallback.triggered')]);
      const judgeBy = Date.parse(deal.terms.timing.judgeBy);
      r.check("the world's takeover sends fallback at judgeBy", triggered.every((es) => es.length === 1 && Date.parse(es[0].at) >= judgeBy), triggered.map((es) => es.map((e) => `fallback.triggered at ${e.at}${e.submittedVia ? ` via ${e.submittedVia}` : ''}`).join(', ') || 'none').join('; '));
      r.check('the deal ends Released, as the work passes', done.escrowState === 'Released', done.escrowState);
      if (done.escrowState === 'Released') await keyChecks(r, deal, CSV);
      const { rulebook } = await deal.buyer.club(round.demo.clubId);
      const source: string = rulebook.randomness?.source ?? 'sim';
      const clock = source === 'drand-quicknet' ? QUICKNET : source === 'sim' ? SIM : null;
      const margin = round.chain ? await round.chain.beaconMarginSec() : 0;
      const want = clock ? fallbackRound(clock, deal.terms.timing.judgeBy, margin) : null;
      const rounds = decided.map((es) => es.at(-1)?.payload?.beaconRound ?? null);
      await closeOnSimChain(r, deal, done);
      await finish(r, deal);
      const fee = BigInt(deal.terms.adjudication.fee.amount);
      r.check('the seller is paid the price', delta(deal.record, seller) === BigInt(price), `seller ${round.amount(delta(deal.record, seller))}`);
      r.check('the buyer pays the price, the adjudication fee and the operator fee', delta(deal.record, buyer) === -(BigInt(price) + fee + (deal.operatorFee ?? 0n)), `buyer ${round.amount(delta(deal.record, buyer))}`);
      settledChecks(r, deal, 'Released');
      if (round.chain) {
        const decides = callsOf(deal, 'decide');
        const log = logsOf(deal.record, 'Decided');
        r.check('the demo fallback adjudicator decides', decided.every((es) => es.at(-1)?.payload?.role === 'fallback') && log.length === 1 && lc(log[0]!.args.adjudicator) === fallback, `Decided by ${log.map((l) => short(l.args.adjudicator)).join(', ') || 'nobody'}; role ${decided.map((es) => es.at(-1)?.payload?.role ?? 'none').join(' / ')}`);
        const named = decides.at(-1)?.args?.[1]?.beaconRound;
        const takeover = logsOf(deal.record, 'FallbackTriggered')[0]?.args?.beaconRound;
        r.check("the fallback decision's beacon is drand-quicknet at the fallback's round, the first after judgeBy - 1 + the margin", source === 'drand-quicknet' && want !== null && Number(named) === want && Number(takeover) === want && rounds.every((x) => Number(x) === want), `the club's beacon ${source}; margin ${margin} s; the fallback's round ${want ?? 'unknown'}; decide's beaconRound ${named ?? 'none'}, FallbackTriggered's ${takeover ?? 'none'}, both operators' ${rounds.join(' and ')}; HoldbackRules verified its BLS signature, or decide would have reverted`);
        r.check('the key reaches the buyer on chain', keysToBuyer(deal).length === 1, `${keysToBuyer(deal).length} KeyReleased log(s) to the buyer`);
        paidCheck(r, deal, 'the price reaches the seller on chain', seller, BigInt(price));
        paidCheck(r, deal, 'the adjudication fee goes to the fallback, whose decision settles', fallback, fee);
      } else {
        const actors = decided.map((es) => lc(es.at(-1)?.actor ?? 'none'));
        r.check('the demo fallback adjudicator decides', decided.every((es) => es.at(-1)?.payload?.role === 'fallback') && actors.every((a) => a === fallback), `judgment.decided by ${actors.map(short).join(' / ')}, role ${decided.map((es) => es.at(-1)?.payload?.role ?? 'none').join(' / ')}`);
        r.check(`the fallback decision's beacon is ${source} at the fallback's round, the first after judgeBy - 1 + the margin`, want !== null && rounds.every((x) => Number(x) === want), `the fallback's round ${want ?? 'unknown'} (margin ${margin} s); both operators' judgment.decided ${rounds.join(' and ')}; drand quicknet is checked on a chain`);
      }
    },
  },
  {
    id: '9',
    title: 'Early accept before the primary decides (API)',
    waitsFor: ['T-221'],
    async run(r) {
      await requires(r, ['T-221']);
      const { round } = r;
      const [buyer, seller] = [round.address('buyer'), round.address('seller')];
      const price = priceFor(r);
      const primary = await adjudicator(r, 'adjudicator-1');
      let deal!: Deal;
      let late = '';
      await withSilent(r, primary, async (serving) => {
        deal = await openDeal(r, { label: "the round's silent primary; the buyer accepts early", template: 'checks-only', deliverable: DATASET, checks: CHECKS, price, timing: timeoutWindows(r), adjudicators: { primary: primary.address, fallback: round.demo.adjudicators.fallback, appeal: round.demo.adjudicators.appeal } }, [buyer, seller, primary.address]);
        await fund(r, deal);
        await deliver(r, deal, CSV);
        r.step = 'accept';
        const accepted = await deal.buyer.earlyAccept(deal.terms, deal.delivery);
        r.say(`${accepted.escrowState}: the buyer opened its envelope from the seller's signed delivery and accepted early`);
        const done = await until(r, deal.buyer, deal.id, ['Released'], 120_000);
        r.check('the deal ends Released by the early accept', done.escrowState === 'Released', done.escrowState);
        r.step = 'late';
        late = await primary.decide(r, deal.id, deal.terms, 'reject').then(() => 'accepted', (e: unknown) => reason(e));
        silentCheck(r, deal, serving);
      });
      const after = (await views(deal)).map((v) => v.escrowState);
      r.check("the primary's later decision is refused", /\/decisions: \w+: /.test(late) && after.every((s) => s === 'Released'), `${late}; the deal stays ${after.join(' / ')}`);
      await keyChecks(r, deal, CSV);
      await finish(r, deal);
      await namesPosted(r, deal, 'the early accept', 'earlyAccept');
      const fee = BigInt(deal.terms.adjudication.fee.amount);
      r.check('the seller is paid the price', delta(deal.record, seller) === BigInt(price), `seller ${round.amount(delta(deal.record, seller))}`);
      r.check('the buyer pays the price and the operator fee; the adjudication fee comes back', delta(deal.record, buyer) === -(BigInt(price) + (deal.operatorFee ?? 0n)), `buyer ${round.amount(delta(deal.record, buyer))}; adjudication fee ${round.amount(fee)}`);
      settledChecks(r, deal, 'Released');
      if (round.chain) {
        r.check('the key reaches the buyer on chain', keysToBuyer(deal).length === 1 && Number(keysToBuyer(deal)[0]!.args.path) === 1, `${keysToBuyer(deal).length} KeyReleased log(s) to the buyer, path ${keysToBuyer(deal).map((l) => l.args.path).join(', ') || 'none'} (1 is the early accept)`);
        r.check('no Decided log', logsOf(deal.record, 'Decided').length === 0, `${logsOf(deal.record, 'Decided').length} log(s)`);
        paidCheck(r, deal, 'the price reaches the seller on chain', seller, BigInt(price));
        paidCheck(r, deal, 'the adjudication fee returns to the buyer on chain', buyer, fee);
      }
    },
  },
  {
    id: '10b',
    title: 'Mutual settlement after delivery (API)',
    waitsFor: ['T-221'],
    async run(r) {
      await requires(r, ['T-221']);
      const { round } = r;
      if (!round.chain) throw new Error("SimChain: the round's own adjudicator cannot bond at run time, so its deal would be priced at 0, and a settlement of a price of 0 has no payout to carry; 10b runs on a chain (anvil in the tests, Sepolia live)");
      const [buyer, seller] = [round.address('buyer'), round.address('seller')];
      const price = priceFor(r);
      const primary = await adjudicator(r, 'adjudicator-1');
      const total = BigInt(price);
      const share = (total * 6_000n) / 10_000n;
      let deal!: Deal;
      await withSilent(r, primary, async (serving) => {
        deal = await openDeal(r, { label: "settled by agreement after delivery, 60 % to the seller, the key released", template: 'checks-only', deliverable: DATASET, checks: CHECKS, price, timing: timeoutWindows(r), adjudicators: { primary: primary.address, fallback: round.demo.adjudicators.fallback, appeal: round.demo.adjudicators.appeal } }, [buyer, seller, primary.address]);
        await fund(r, deal);
        await deliver(r, deal, CSV);
        r.step = 'settle';
        const token = round.demo.token;
        const payouts = [{ to: seller, amount: { token, amount: share.toString() } }, { to: buyer, amount: { token, amount: (total - share).toString() } }];
        const nonce = freshNonce();
        const intent = { kind: 'settlement' as const, terms: deal.terms, payouts, releaseKey: true, deliveryHash: deliveryHashOf(deal.delivery), nonce };
        const prepared = await deal.buyer.call('POST', '/v1/prepare/settlement', { commitmentId: deal.id, nonce, payouts, releaseKey: true });
        const mine = await deal.buyer.sign(prepared, intent);
        const theirs = await deal.seller.sign(prepared, intent);
        const settled = await deal.buyer.call('POST', mine.path, { ...mine.body, sellerSignature: theirs.body.sellerSignature });
        r.say(`${settled.escrowState}: both signed one MutualSettlement after delivery, ${round.amount(share)} to the seller and ${round.amount(total - share)} to the buyer, releaseKey true`);
        const done = await until(r, deal.buyer, deal.id, ['Settled'], 120_000);
        r.check('the deal ends Settled', done.escrowState === 'Settled', done.escrowState);
        silentCheck(r, deal, serving);
      });
      await keyChecks(r, deal, CSV);
      await finish(r, deal);
      await namesPosted(r, deal, 'the settlement', 'mutualSettle');
      r.check('the payouts sum to the price, 60 % to the seller', delta(deal.record, seller) === share, `seller ${round.amount(delta(deal.record, seller))}`);
      r.check('the buyer gets the rest of the price and the adjudication fee back', delta(deal.record, buyer) === -(share + (deal.operatorFee ?? 0n)), `buyer ${round.amount(delta(deal.record, buyer))}`);
      settledChecks(r, deal, 'Settled');
      if (round.chain) {
        const settle = callsOf(deal, 'mutualSettle').at(-1)?.args?.[1];
        r.check('the settlement carries the delivery and releaseKey', settle?.hasDelivery === true && settle?.releaseKey === true, `hasDelivery ${settle?.hasDelivery}, releaseKey ${settle?.releaseKey}`);
        r.check('the key reaches the buyer on chain', keysToBuyer(deal).length === 1 && Number(keysToBuyer(deal)[0]!.args.path) === 2, `${keysToBuyer(deal).length} KeyReleased log(s) to the buyer, path ${keysToBuyer(deal).map((l) => l.args.path).join(', ') || 'none'} (2 is a mutual settlement)`);
        paidCheck(r, deal, 'the seller\'s share reaches it on chain', seller, share);
      }
    },
  },
];
