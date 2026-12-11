import { plain, refuse, same, units, type J } from './goal-kit.ts';
import { agreedBodies } from './verify.ts';

export type Side = 'buyer' | 'seller';
export const TERMS = ['price', 'deliverWithinSec', 'passMark', 'maxChars'] as const;
export type Term = (typeof TERMS)[number];
export type Draft = Record<Term, bigint>;

export interface Brief {
  want: Draft;
  limit: Draft;
  rounds: number;
}

export type Move = { kind: 'accept'; reason?: string } | { kind: 'propose'; draft: Draft; reason: string } | { kind: 'walk'; reason: string };
export interface Position {
  mine: Draft | undefined;
  theirs: Draft | undefined;
  said: string | undefined;
  round: number;
}
export interface Negotiator {
  next(p: Position): Promise<Move>;
}

const UNIT: Draft = { price: 500_000n, deliverWithinSec: 900n, passMark: 10n, maxChars: 5n };
const BUYER_WANTS_MORE: Record<Term, boolean> = { price: false, deliverWithinSec: false, passMark: true, maxChars: false };
const wantsMore = (side: Side, t: Term) => (side === 'buyer') === BUYER_WANTS_MORE[t];

export const draftOfEach = (f: (t: Term) => bigint): Draft => Object.fromEntries(TERMS.map((t) => [t, f(t)])) as Draft;
export const sameDraft = (a: Draft, b: Draft): boolean => TERMS.every((t) => a[t] === b[t]);
export const outside = (side: Side, limit: Draft, d: Draft): Term[] => TERMS.filter((t) => (wantsMore(side, t) ? d[t] < limit[t] : d[t] > limit[t]));

function hours(sec: bigint): string {
  const h = sec / 3600n;
  const m = (sec % 3600n) / 60n;
  return [h ? `${h} h` : '', m ? `${m} min` : ''].filter(Boolean).join(' ') || `${sec} s`;
}
export function shown(t: Term, v: bigint, symbol: string): string {
  if (t === 'price') return `${units(v)} ${symbol}`;
  if (t === 'deliverWithinSec') return hours(v);
  if (t === 'passMark') return `${v / 100n}.${(v % 100n).toString().padStart(2, '0')} of 4`;
  return `${v} characters`;
}
export const LABEL: Record<Term, string> = { price: 'price', deliverWithinSec: 'deliver within', passMark: "judges' pass mark", maxChars: 'longest text' };
export const line = (d: Draft, symbol: string): string => TERMS.map((t) => `${LABEL[t]} ${shown(t, d[t], symbol)}`).join(', ');

const OBJECTION: Record<Side, Record<Term, (v: string) => string>> = {
  seller: {
    price: (v) => `${v} does not pay a second reader`,
    deliverWithinSec: (v) => `${v} is too short for one`,
    passMark: (v) => `a ${v} pass mark leaves no room for taste`,
    maxChars: (v) => `French runs longer than English, so ${v} would cut a text`,
  },
  buyer: {
    price: (v) => `${v} is over my budget`,
    deliverWithinSec: (v) => `${v} is too late for the launch`,
    passMark: (v) => `a ${v} pass mark is low for a shop page`,
    maxChars: (v) => `the page has no room for ${v}`,
  },
};
export function objection(side: Side, terms: readonly Term[], d: Draft, symbol: string): string {
  const words = terms.map((t) => OBJECTION[side][t](shown(t, d[t], symbol))).join('; ');
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}.`;
}

function closer(side: Side, t: Term, brief: Brief, mine: bigint, theirs: bigint): bigint {
  const limit = brief.limit[t];
  const middle = ((mine + theirs) / 2n / UNIT[t]) * UNIT[t];
  const past = wantsMore(side, t) ? middle < limit : middle > limit;
  const back = wantsMore(side, t) ? middle > mine : middle < mine;
  return past || back || middle === mine ? limit : middle;
}

export function bargain(side: Side, brief: Brief, symbol: string): Negotiator {
  return {
    async next({ mine, theirs, round }) {
      if (!theirs) return { kind: 'propose', draft: brief.want, reason: '' };
      const open = outside(side, brief.limit, theirs);
      if (open.length === 0) return { kind: 'accept' };
      const reason = objection(side, open, theirs, symbol);
      if (round >= brief.rounds) return { kind: 'walk', reason };
      if (!mine) return { kind: 'propose', draft: brief.want, reason };
      const draft = draftOfEach((t) => (open.includes(t) ? closer(side, t, brief, mine[t], theirs[t]) : theirs[t]));
      return sameDraft(draft, mine) ? { kind: 'walk', reason } : { kind: 'propose', draft, reason };
    },
  };
}

export function withinLimits(side: Side, brief: Brief, move: Move, theirs: Draft | undefined): string | undefined {
  if (move.kind === 'walk') return undefined;
  if (move.kind === 'accept' && !theirs) return 'there is nothing to accept yet';
  const draft = move.kind === 'accept' ? theirs! : move.draft;
  const broken = outside(side, brief.limit, draft);
  return broken.length ? `the ${side}'s own limits do not allow ${broken.map((t) => LABEL[t]).join(', ')}` : undefined;
}

export async function decide(side: Side, brief: Brief, negotiator: Negotiator, p: Position): Promise<Move> {
  const move = await negotiator.next(p);
  const broken = withinLimits(side, brief, move, p.theirs);
  return broken ? refuse(broken) : move;
}

export const WINDOWS = { offerExpiresInSec: 900, fundWithinSec: 1800, judgeWithinSec: 300, fallbackWithinSec: 300, appealWindowSec: 0, appealDecideSec: 300 };

export interface Product {
  sku: string;
  en: string;
}
export const PRODUCTS: readonly Product[] = [
  { sku: 'TEA-01', en: 'Cast iron teapot, 0.8 litres. Keeps tea hot for an hour. Rinse it with water only and dry it at once, or it will rust.' },
  { sku: 'TEA-02', en: 'Double-walled glass cup, 250 ml. The outside stays cool to the touch. Safe in the dishwasher, not in the microwave.' },
  { sku: 'TEA-03', en: 'Green tea from Japan, 100 g. Steep for two minutes in water at 70 degrees. Boiling water makes it bitter.' },
  { sku: 'TEA-04', en: 'Gift box of three teas, 3 x 50 g. Order by noon and it leaves our shop the same day. Returns are free for 30 days.' },
];
export const FRENCH: Readonly<Record<string, string>> = {
  'TEA-01': "Théière en fonte d'une contenance de 0,8 litre. Garde le thé chaud pendant une heure. Rincez-la uniquement à l'eau claire et séchez-la aussitôt, sans quoi elle rouillera.",
  'TEA-02': "Tasse en verre à double paroi, 250 ml. L'extérieur reste froid au toucher. Passe au lave-vaisselle, mais pas au micro-ondes.",
  'TEA-03': "Thé vert du Japon, 100 g. Laissez infuser deux minutes dans une eau à 70 degrés. L'eau bouillante le rend amer.",
  'TEA-04': 'Coffret cadeau de trois thés, 3 x 50 g. Commandez avant midi et il quitte notre boutique le jour même. Les retours sont gratuits pendant 30 jours.',
};
export const frenchCsv = (): string => `sku,text_fr\n${PRODUCTS.map((p) => `${p.sku},"${FRENCH[p.sku]}"`).join('\n')}\n`;

const DELIVERABLE = {
  kind: 'dataset',
  format: 'text/csv',
  description: `French texts for ${PRODUCTS.length} products of an online tea shop, as a CSV with the columns sku and text_fr and one row per product. The English texts: ${PRODUCTS.map((p) => `[${p.sku}] ${p.en}`).join(' ')}`,
};
const CRITERIA = [
  { id: 'faithful', description: 'Each French text keeps every fact of its English text: amounts, times, instructions and warnings.', weight: 60, anchors: { '0': 'Facts missing or wrong', '2': 'Small slips', '4': 'Every fact kept' } },
  { id: 'natural', description: 'Each text reads as French that a shop would publish.', weight: 40, anchors: { '0': 'Unreadable', '2': 'Awkward', '4': 'Natural' } },
];
const LENGTH = /^\^\.\{1,([1-9][0-9]{0,3})\}\$$/;

export interface Contract {
  template: 'default';
  price: { token: string; amount: string };
  deliverable: J;
  checks: J[];
  rubric: J;
}
export function contractOf(d: Draft, token: string): Contract {
  return {
    template: 'default',
    price: { token, amount: d.price.toString() },
    deliverable: DELIVERABLE,
    checks: [
      { id: 'cols', type: 'csv_columns_exact', required: true, columns: ['sku', 'text_fr'] },
      { id: 'rows', type: 'row_count_range', required: true, min: PRODUCTS.length, max: PRODUCTS.length },
      { id: 'uniq', type: 'unique_key', required: true, columns: ['sku'] },
      { id: 'length', type: 'regex_match_rate_min', required: true, column: 'text_fr', pattern: `^.{1,${d.maxChars}}$`, minBps: 10000 },
      { id: 'hidden', type: 'hidden_characters_max', required: true, max: { total: 0 } },
    ],
    rubric: { passThreshold: Number(d.passMark), criteria: CRITERIA },
  };
}

export function draftOf(c: J, deliverWithinSec: unknown, token: string): Draft | string {
  const amount = c?.price?.amount;
  const mark = c?.rubric?.passThreshold;
  const pattern = (Array.isArray(c?.checks) ? c.checks : []).find((x: J) => x?.id === 'length')?.pattern;
  const chars = typeof pattern === 'string' ? LENGTH.exec(pattern)?.[1] : undefined;
  if (typeof amount !== 'string' || !/^[1-9][0-9]{0,30}$/.test(amount)) return 'the price is not a positive amount in base units';
  if (!Number.isSafeInteger(mark) || mark < 0 || mark > 400) return 'the pass mark is not a whole number from 0 to 400';
  if (chars === undefined) return 'there is no length check on the texts';
  if (!Number.isSafeInteger(deliverWithinSec) || (deliverWithinSec as number) <= 0) return 'the delivery time is not a whole number of seconds';
  const draft: Draft = { price: BigInt(amount), deliverWithinSec: BigInt(deliverWithinSec as number), passMark: BigInt(mark), maxChars: BigInt(chars) };
  const expected = contractOf(draft, token);
  for (const field of ['template', 'price', 'deliverable', 'checks', 'rubric'] as const) if (!same(c[field], expected[field])) return `${field} changed in a way nobody proposed: ${plain(JSON.stringify(c[field]), 200)}`;
  return draft;
}

export function draftOfTerms(t: J, token: string): Draft | string {
  const { deliverable, acceptance: a } = agreedBodies(t);
  const secs = (Date.parse(t?.timing?.deliverBy) - Date.parse(t?.createdAt)) / 1000;
  return draftOf({ template: 'default', price: t?.price, deliverable, checks: a?.deterministicChecks, rubric: a?.rubric }, secs, token);
}
