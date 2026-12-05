// e2e-scenarios-appeal.ts, which runs on SimChain only. Every file imports from here or from a group, never from
import { fileURLToPath } from 'node:url';
import { paymentHashOf } from './e2e-chain.ts';
import { logsOf, short, Waits, type Deal, type Run } from './e2e-run.ts';

export type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface Scenario {
  id: string;
  title: string;
  waitsFor: string[];
  needs?: string;
  run(r: Run): Promise<void>;
}

export const PRICE = '25000000';
export const DATASET = { kind: 'dataset', description: 'customers.csv, one row per customer', format: 'text/csv' };
export const CHECKS = [
  { id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] },
  { id: 'rows', type: 'row_count_range', required: true, min: 3, max: 3 },
  { id: 'uniq', type: 'unique_key', required: true, columns: ['customer_id'] },
];
export const CSV = 'customer_id,email\n1,ada@example.com\n2,alan@example.com\n3,grace@example.com\n';
export const BAD_CSV = 'customer_id,email\n1,ada@example.com\n2,alan@example.com\n';
export const MEMO = 'The goods ship on Tuesday. Payment is due within 30 days of delivery.';
export const TRANSLATION = { kind: 'document', description: `Translate into French: "${MEMO}"`, format: 'text/plain' };
export const RUBRIC = {
  passThreshold: 300,
  criteria: [
    { id: 'faithful', description: 'Every sentence keeps its meaning, dates and amounts.', weight: 70, anchors: { '0': 'Meaning lost', '2': 'Minor errors', '4': 'Faithful' } },
    { id: 'fluent', description: 'Reads as natural, formal French.', weight: 30, anchors: { '0': 'Unreadable', '2': 'Awkward', '4': 'Natural' } },
  ],
};
export const FRENCH = 'Les marchandises sont expédiées mardi. Le paiement est dû dans les 30 jours suivant la livraison.';

export const here = (f: string) => fileURLToPath(new URL(f, import.meta.url));
export const lc = (a: string) => a.toLowerCase();

export async function requires(r: Run, tasks: string[]): Promise<void> {
  const missing: string[] = [];
  const { round } = r;
  for (const t of tasks) {
    if (t === 'T-217') {
      const club = await round.agent('master').club(round.demo.clubId);
      const source = club.rulebook.randomness?.source;
      if (round.chain && source !== 'drand-quicknet') missing.push(`T-217 (the club's beacon is ${source}, not drand-quicknet)`);
    } else if (t === 'T-221') {
      const served = await round.agent('master').trusted(`/v1/adjudicators/${round.demo.adjudicators.primary}`, (x) => x.registration?.signature ?? null).catch(() => null);
      if (!served) missing.push("T-221 (the demo primary's served registration carries no signature, so the world's registration store is not live)");
    } else if (!round.t220) {
      missing.push(`${t} (no API read shows it; pass --t220 once T-220 has deployed it)`);
    }
  }
  if (missing.length) {
    r.waitsFor = missing.map((m) => m.split(' ')[0]!);
    throw new Waits(r.waitsFor, missing.join('; '));
  }
}

export async function judgment(deal: Deal): Promise<J | null> {
  try {
    return await deal.buyer.call('GET', `/v1/commitments/${deal.id}/judgment`);
  } catch {
    return null;
  }
}

export const checksLine = (j: J | null) => (j?.deterministic ?? []).map((c: J) => `${c.checkId} ${c.passed ? 'pass' : 'FAIL'}`).join(', ');

export const lastBlock = (deal: Deal): bigint | undefined => (deal.record.chain?.block === undefined ? undefined : BigInt(deal.record.chain.block));

export function settledChecks(r: Run, deal: Deal, stage: string): void {
  const rec = deal.record;
  r.check('both operators serve the same state and event log', rec.operators?.agree === true, rec.operators?.views.map((v) => `${v.origin}: ${v.escrowState}, ${v.events} events`).join('; ') ?? 'no view');
  if (!r.round.chain || !rec.chain) return;
  r.check(`dealOf reads ${stage}`, rec.chain.stage === stage, rec.chain.stage);
  cppCheck(r, deal);
  const to = lc(r.round.demo.feeSchedule?.to ?? '');
  const payer = lc(deal.terms.buyerPaymentAddress ?? deal.buyer.address);
  const fees = logsOf(rec, 'Transfer').filter((l) => lc(l.args.from) === payer && lc(l.args.to) === to);
  const fee = deal.operatorFee ?? 0n;
  const seen = `${fees.length} transfer(s) from the payment address to the fee address ${short(to)}: ${fees.map((f) => r.round.amount(f.args.amount)).join(', ') || 'none'}`;
  if (fee > 0n) r.check('the operator fee is paid once', fees.length === 1 && BigInt(fees[0]!.args.amount) === fee, seen);
  else r.check('no operator fee moves: the fee is 0', fees.length === 0, seen);
}

export function cppCheck(r: Run, deal: Deal, label = ''): void {
  const { chain } = r.round;
  const rec = deal.record;
  if (!chain || !rec.chain) return;
  const key = lc(paymentHashOf(deal.terms, deal.id, chain.deployment));
  const authorized = logsOf(rec, 'PaymentAuthorized').some((l) => lc(l.args.paymentInfoHash) === key);
  r.check(`${label}CPP holds nothing for the deal`, authorized && rec.chain.payment.capturable === '0', `${authorized ? 'the funding authorized' : 'no PaymentAuthorized log names'} payment ${short(key)}; capturable ${r.round.amount(rec.chain.payment.capturable)}, refundable ${r.round.amount(rec.chain.payment.refundable)}`);
}

export function paidCheck(r: Run, deal: Deal, name: string, to: string, amount: bigint): void {
  if (!r.round.chain) return;
  const hits = logsOf(deal.record, 'Transfer').filter((l) => lc(l.args.to) === lc(to) && BigInt(l.args.amount) === amount);
  r.check(name, hits.length === 1, `${hits.length} Transfer log(s) of ${r.round.amount(amount)} to ${short(to)}`);
}
