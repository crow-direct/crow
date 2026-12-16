import { BAD_CSV, CHECKS, CSV, DATASET, PRICE, checksLine, judgment, lc, paidCheck, settledChecks, type J, type Scenario } from './e2e-scenario-kit.ts';
import { buyerKeys, buyerOpens, deliver, delta, eventsOf, finish, fund, logsOf, openDeal, until, type Deal, type Run } from './e2e-run.ts';

async function untilReturned(deal: Deal, timeoutMs: number): Promise<void> {
  const returned = (e: J) => e.type === 'judgment.decided' && e.payload?.outcome === 'cure';
  for (const end = Date.now() + timeoutMs; Date.now() < end; await new Promise((ok) => setTimeout(ok, 500))) {
    const seen = await Promise.all(deal.buyer.sources().map((api) => eventsOf(deal.buyer, deal.id, api)));
    if (seen.every((events) => events.some(returned))) return;
  }
  throw new Error(`no operator shows the delivery returned after ${timeoutMs / 1000} s`);
}

function priceMoved(r: Run, deal: Deal, buyer: string, seller: string): void {
  const price = BigInt(PRICE);
  const fee = BigInt(deal.terms.adjudication.fee.amount);
  r.check('the seller is paid the price once', delta(deal.record, seller) === price, `seller ${r.round.amount(delta(deal.record, seller))}`);
  r.check('the buyer pays the price, one adjudication fee and the operator fee', delta(deal.record, buyer) === -(price + fee + (deal.operatorFee ?? 0n)), `buyer ${r.round.amount(delta(deal.record, buyer))}`);
  paidCheck(r, deal, 'the price reaches the seller on chain', seller, price);
}

export const RETURNS: Scenario[] = [
  {
    id: '13',
    title: 'A delivery returned for a fix, then delivered again and paid (API)',
    waitsFor: [],
    async run(r) {
      const { round } = r;
      const [buyer, seller] = [round.address('buyer'), round.address('seller')];
      const deal = await openDeal(r, { label: 'checks-only, a first delivery that drops a row', template: 'checks-only', deliverable: DATASET, checks: CHECKS, price: PRICE }, [buyer, seller, round.demo.adjudicators.primary]);
      await fund(r, deal);
      await deliver(r, deal, BAD_CSV);
      r.step = 'returned';
      await untilReturned(deal, 300_000);
      const held = await until(r, deal.seller, deal.id, ['Held'], 60_000);
      r.check('the failed delivery is returned and the deal stays funded', held.escrowState === 'Held', `${held.escrowState}: checks ${checksLine(await judgment(deal))}`);
      const early = await buyerKeys(deal);
      r.check('no key reaches the buyer for the returned delivery', early.every((n) => n === 0), `the key read serves ${early.join(' and ')} envelope(s)`);
      await deliver(r, deal, CSV);
      r.step = 'outcome';
      const done = await until(r, deal.buyer, deal.id, ['Released', 'Refunded', 'Escalated', 'Rejected'], 300_000);
      r.check('the deal ends Released', done.escrowState === 'Released', `${done.escrowState}: checks ${checksLine(await judgment(deal))}`);
      if (done.escrowState === 'Released') r.check('the buyer opens the second delivery', await buyerOpens(r, deal, CSV), 'decrypted, sha256 checked against the delivery');
      await finish(r, deal);
      priceMoved(r, deal, buyer, seller);
      settledChecks(r, deal, 'Released');
      if (round.chain) {
        const returned = logsOf(deal.record, 'ReturnedForCure');
        const again = logsOf(deal.record, 'Redelivered');
        r.check('the chain records one return and one new delivery', returned.length === 1 && again.length === 1 && lc(again[0]!.args.replaced) === lc(returned[0]!.args.deliverable), `${returned.length} ReturnedForCure, ${again.length} Redelivered`);
      }
    },
  },
  {
    id: '14',
    title: 'A reject held for a short grace period, then accepted by the buyer (API)',
    waitsFor: [],
    async run(r) {
      const { round } = r;
      const [buyer, seller] = [round.address('buyer'), round.address('seller')];
      const rejectGraceSec = 5 * round.demo.minWindowSec;
      const deal = await openDeal(r, { label: `checks-only, a reject held ${rejectGraceSec} s`, template: 'checks-only', deliverable: DATASET, checks: CHECKS, cureCap: 0, price: PRICE, timing: { judgeWithinSec: round.demo.minWindowSec, fallbackWithinSec: round.demo.minWindowSec, appealWindowSec: 0, appealDecideSec: round.demo.minWindowSec, rejectGraceSec } }, [buyer, seller, round.demo.adjudicators.primary]);
      r.check('the terms name the grace period', deal.terms.timing.rejectGraceSec === rejectGraceSec, `rejectGraceSec ${deal.terms.timing.rejectGraceSec}`);
      await fund(r, deal);
      await deliver(r, deal, BAD_CSV);
      r.step = 'rejected';
      const held = await until(r, deal.buyer, deal.id, ['Rejected', 'Released', 'Refunded', 'Escalated'], 300_000);
      r.check('the reject is held, and the price with it', held.escrowState === 'Rejected' && Boolean(held.deadlines.rejectGraceEndsAt), `${held.escrowState} until ${held.deadlines.rejectGraceEndsAt ?? 'no time'}: checks ${checksLine(await judgment(deal))}`);
      const early = await buyerKeys(deal);
      r.check('no key reaches the buyer before it accepts', early.every((n) => n === 0), `the key read serves ${early.join(' and ')} envelope(s)`);
      r.step = 'accept';
      const accepted = await deal.buyer.earlyAccept(deal.terms, deal.delivery);
      r.say(`${accepted.escrowState}: the buyer read the rejected work and accepted it within the grace period`);
      const done = await until(r, deal.buyer, deal.id, ['Released', 'Refunded'], 120_000);
      r.check('the deal ends Released by the buyer', done.escrowState === 'Released', done.escrowState);
      if (done.escrowState === 'Released') r.check('the buyer opens the work with its released key', await buyerOpens(r, deal, BAD_CSV), 'decrypted, sha256 checked against the delivery');
      await finish(r, deal);
      priceMoved(r, deal, buyer, seller);
      settledChecks(r, deal, 'Released');
      if (round.chain) {
        const [rejects, ended] = [logsOf(deal.record, 'RejectHeld'), logsOf(deal.record, 'RejectGraceEnded')];
        r.check('the chain records the held reject, and no refund', rejects.length === 1 && ended.length === 0 && logsOf(deal.record, 'Refunded').length === 0, `${rejects.length} RejectHeld, ${ended.length} RejectGraceEnded`);
      }
    },
  },
];
