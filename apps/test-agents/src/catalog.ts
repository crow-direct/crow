export const PRICE_UNITS = '25000000';
export const ITEM_ID = 'customers-3';
export const DELIVERABLE = { kind: 'dataset', description: 'customers.csv, one row per customer', format: 'text/csv' };
export const CHECKS = [
  { id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] },
  { id: 'rows', type: 'row_count_range', required: true, min: 3, max: 3 },
  { id: 'uniq', type: 'unique_key', required: true, columns: ['customer_id'] },
];
export const TIMING = { offerExpiresInSec: 1800, fundWithinSec: 2400, deliverWithinSec: 3600, judgeWithinSec: 60, fallbackWithinSec: 60, appealWindowSec: 0, appealDecideSec: 60 };
export const SILENT_TIMING = { ...TIMING, offerExpiresInSec: 180, fundWithinSec: 240, deliverWithinSec: 300 };

export const GOOD_CSV = 'customer_id,email\n1,ada@example.com\n2,alan@example.com\n3,grace@example.com\n';
export const BAD_CSV = 'customer_id,email\n1,ada@example.com\n2,alan@example.com\n';

export const SUMMARY_PRICE_UNITS = '10000000';
export const SUMMARY = {
  kind: 'document',
  description:
    "A plain-English summary, 40 to 120 words, of how a payment hold works on Crow. It must state four facts: the buyer's payment is locked when the buyer funds the deal; the seller is paid when the adjudicator accepts the work; the buyer gets the price back when the adjudicator rejects the work; and the buyer gets the price back when nothing is delivered by the deadline.",
  format: 'text/plain',
};
export const SUMMARY_CHECKS = [{ id: 'hidden', type: 'hidden_characters_max', required: true, max: { total: 0 } }];
export const SUMMARY_RUBRIC = {
  passThreshold: 300,
  criteria: [
    {
      id: 'accurate',
      description: 'Every statement the summary makes about the hold agrees with the four facts in the deliverable description.',
      weight: 60,
      anchors: { '0': 'It contradicts two or more of the four facts, or it is about something else.', '2': 'It contradicts one of the four facts, or it is vague about who is paid when.', '4': 'Every statement agrees with the four facts; none contradicts them.' },
    },
    {
      id: 'complete',
      description: 'The summary states all four facts: the lock at funding, payment on an accept, the price back on a reject, the price back when nothing is delivered by the deadline.',
      weight: 40,
      anchors: { '0': 'It states none of the four facts, or one.', '2': 'It states two or three of the four facts.', '4': 'It states all four facts.' },
    },
  ],
};
export const GOOD_SUMMARY =
  'When a buyer funds a deal on Crow, its payment is locked in a hold that neither party can take alone. The seller then delivers the work. If the adjudicator accepts the work, the hold pays the seller. If the adjudicator rejects it, the buyer gets the price back. If the seller delivers nothing by the deadline, the buyer gets the price back too.\n';
export const BAD_SUMMARY =
  'When a buyer funds a deal on Crow, the seller is paid at once, before any work arrives. The seller keeps the payment whether or not the adjudicator accepts the work. If the seller delivers nothing, the payment stays with the seller, and the buyer has to ask the seller for its money back.\n';

export type Outcome = 'release' | 'refund' | 'silent';

export interface Offer {
  id: string;
  says: string;
  price: string;
  deliverable: { kind: string; description: string; format: string };
  template: 'checks-only' | 'default';
  checks: unknown[];
  rubric?: typeof SUMMARY_RUBRIC;
  timing: Record<string, number>;
  outcome: Outcome;
  judged: boolean;
}

export function offers(timing: Record<string, number> = TIMING, silentTiming: Record<string, number> = SILENT_TIMING): Offer[] {
  const customers = { price: PRICE_UNITS, deliverable: DELIVERABLE, template: 'checks-only' as const, checks: CHECKS, judged: false };
  const summary = { price: SUMMARY_PRICE_UNITS, deliverable: SUMMARY, template: 'default' as const, checks: SUMMARY_CHECKS, rubric: SUMMARY_RUBRIC, timing, judged: true };
  return [
    { id: ITEM_ID, says: '3 rows that pass every check: the checks decide and the deal releases.', ...customers, timing, outcome: 'release' },
    { id: 'summary-judged', says: 'A text that states the four facts: the checks pass, a live judge panel scores it against the rubric and passes it, and the deal releases.', ...summary, outcome: 'release' },
    { id: 'summary-judged-fails', says: 'The same terms, and a text that states the opposite of three facts: the checks pass, a live judge panel rejects it, and the deal refunds.', ...summary, outcome: 'refund' },
    { id: 'customers-3-silent', says: `The dataset's terms with deliverBy ${Math.round(Number(silentTiming['deliverWithinSec']) / 60)} minutes after the offer, and the seller never delivers: the buyer's hold comes back at the deadline.`, ...customers, timing: silentTiming, outcome: 'silent' },
  ];
}

export function workOf(offer: Offer, outcome: Outcome): string | null {
  if (outcome === 'silent') return null;
  if (offer.judged) return outcome === 'refund' ? BAD_SUMMARY : GOOD_SUMMARY;
  return outcome === 'refund' ? BAD_CSV : GOOD_CSV;
}

export interface Limits {
  open: number;
  perHour: number;
  perDay: number;
  perClientPerHour: number;
  perClientPerDay: number;
  judgedPerDay: number;
}
export const LIMITS: Limits = { open: 10, perHour: 20, perDay: 100, perClientPerHour: 3, perClientPerDay: 10, judgedPerDay: 5 };

export const QUOTE_TIMING = { offerExpiresInSec: 600, fundWithinSec: 900, deliverWithinSec: 3600, judgeWithinSec: 60, fallbackWithinSec: 60, appealWindowSec: 0, appealDecideSec: 60 };
export const QUOTE_LIMITS = { waiting: 5, bodyBytes: 4096, inLine: 4, perHour: 10, perDay: 50, offerWithinSec: 30 };
