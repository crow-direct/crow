import { COMPANIES, FAULTS, lineOf, QUESTIONS, schedule, toCsv } from './goals.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface Offer {
  id: string;
  sells: string;
  needs: string;
  format: 'text/csv' | 'application/json';
  kind: 'dataset' | 'document';
  columns: string;
  list: bigint;
  floor: bigint;
  minMinutes: number;
  maxPassMark: number;
  checks: J[];
  stock?: string;
  prepared: string;
}

const findings = JSON.stringify(FAULTS.map((f) => ({ line: lineOf(f), criterion: f.criteria[0], fault: f.fault, fix: f.fix })));
const cols = (...columns: string[]) => ({ id: 'cols', type: 'csv_columns_exact', required: true, columns });
const unique = (column: string) => ({ id: 'unique', type: 'unique_key', required: true, columns: [column] });

export const OFFERS: readonly Offer[] = [
  {
    id: 'spanish',
    sells: 'English to US Spanish translation for public services',
    needs: 'the English texts, each with an ID',
    format: 'text/csv', kind: 'dataset', columns: 'id,es',
    list: 1_500_000n, floor: 1_000_000n, minMinutes: 60, maxPassMark: 340,
    checks: [cols('id', 'es'), unique('id')],
    prepared: toCsv([['id', 'es'], ...QUESTIONS.map((q) => [q.id, q.es])]),
  },
  {
    id: 'earnings-consensus',
    sells: "analysts' consensus for next year's earnings per share, by ticker, for the 16 companies this vendor covers",
    needs: 'nothing: it is a ready data file with every covered company',
    format: 'text/csv', kind: 'dataset', columns: 'ticker,eps_next',
    list: 1_200_000n, floor: 800_000n, minMinutes: 31, maxPassMark: 340,
    checks: [cols('ticker', 'eps_next'), unique('ticker')],
    stock: toCsv([['ticker', 'eps_next'], ...COMPANIES.map((c) => [c.ticker, c.eps])]),
    prepared: '',
  },
  {
    id: 'accessibility-review',
    sells: 'an independent WCAG 2.1 AA review of one web component',
    needs: 'the source code, with line numbers',
    format: 'application/json', kind: 'document', columns: 'a JSON array of {line, criterion, fault, fix}',
    list: 2_000_000n, floor: 1_200_000n, minMinutes: 60, maxPassMark: 340,
    checks: [{ id: 'shape', type: 'json_schema', required: true, schema: { type: 'array', items: { type: 'object', required: ['line', 'criterion', 'fault', 'fix'] } } }],
    prepared: findings,
  },
  {
    id: 'bookkeeping',
    sells: 'prepaid expense schedules and small reconciliations',
    needs: 'the invoices',
    format: 'text/csv', kind: 'dataset', columns: 'invoice,monthly,expensed_to_april,balance_april',
    list: 1_000_000n, floor: 600_000n, minMinutes: 31, maxPassMark: 340,
    checks: [cols('invoice', 'monthly', 'expensed_to_april', 'balance_april'), unique('invoice')],
    prepared: toCsv([['invoice', 'monthly', 'expensed_to_april', 'balance_april'], ...schedule.map((s) => [s.id, String(s.monthly), String(s.used), String(s.left)])]),
  },
];

export const offerOf = (id: unknown): Offer | undefined => OFFERS.find((o) => o.id === id);
