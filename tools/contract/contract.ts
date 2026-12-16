import { plain, same, units, type J } from '../../examples/goal-kit.ts';
import { checkProblem } from '../../examples/negotiate-checks.ts';
import { agreedBodies } from '../../examples/verify.ts';

export const LEVEL = 'private';
export const FORMATS = ['text/csv', 'application/json', 'text/plain', 'text/markdown'] as const;
export type Format = (typeof FORMATS)[number];
export interface Clause {
  title: string;
  text: string;
}
export interface Criterion {
  judge: string;
  weight: number;
}
export interface Contract {
  work: string;
  format: Format;
  price: bigint;
  minutes: number;
  checks: J[];
  criteria: Criterion[];
  passMark: number;
  clauses: Clause[];
}

export const MOST = { work: 3900, clauses: 12, title: 80, clause: 900, together: 3700, checks: 10, criteria: 5, judge: 300 } as const;

export const CONTRACT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['work', 'format', 'price', 'deliver_within_minutes', 'checks', 'criteria', 'pass_mark', 'clauses'],
  properties: {
    work: { type: 'string', description: 'Exactly what the seller delivers: every input, the layout of the file and any rule it follows. At most 3900 characters.' },
    format: { type: 'string', enum: [...FORMATS], description: 'The one file the seller delivers. In a CSV, put quotes around any cell with a comma.' },
    price: { type: 'string', description: 'In tokens, as a decimal string such as "16.50". It is the amount held on Crow when both have signed.' },
    deliver_within_minutes: { type: 'integer', description: 'From the signature to the delivery of the file, 76 to 10080.' },
    checks: { type: 'array', maxItems: 10, items: { type: 'object' }, description: 'Automatic checks the file must pass, run before the judges. Each has an "id" and a "type": {"type":"csv_columns_exact","columns":["a","b"]}, {"type":"row_count_range","min":3,"max":3}, {"type":"unique_key","columns":["a"]}, {"type":"null_rate_max","column":"b","maxBps":0}, {"type":"regex_match_rate_min","column":"a","pattern":"^[A-Z]{3}$","minBps":10000}, {"type":"hidden_characters_max","max":{"total":0}}, {"type":"json_schema","schema":{...}}. Those with columns work on CSV only.' },
    criteria: { type: 'array', minItems: 1, maxItems: 5, items: { type: 'object', additionalProperties: false, required: ['judge', 'weight'], properties: { judge: { type: 'string', description: `What independent judges score from 0 to 4, in one sentence of at most ${MOST.judge} characters.` }, weight: { type: 'integer' } } }, description: 'The weights add up to 100. The judges see the work, these criteria and the file. They do not see the clauses.' },
    pass_mark: { type: 'integer', description: 'The weighted score the work must reach, in hundredths: 300 means 3.00 of 4.' },
    clauses: { type: 'array', maxItems: 12, items: { type: 'object', additionalProperties: false, required: ['title', 'text'], properties: { title: { type: 'string', description: `At most ${MOST.title} characters.` }, text: { type: 'string', description: `At most ${MOST.clause} characters.` } } }, description: `Anything else the two of you agree to, in at most ${MOST.clauses} clauses. All of them together hold at most ${MOST.together} characters, so write them tightly. Both sign them, and Crow does not enforce them.` },
  },
} as const;

const PRICE = /^([0-9]{1,6})(?:\.([0-9]{1,2}))?$/;
export function contractFrom(i: J): Contract | string {
  const price = PRICE.exec(typeof i?.price === 'string' ? i.price.trim() : '');
  if (!price) return 'price must be a decimal string such as "16.50"';
  if (!Array.isArray(i.checks) || !Array.isArray(i.criteria) || !Array.isArray(i.clauses)) return 'checks, criteria and clauses must be lists';
  const c: Contract = {
    work: i.work,
    format: i.format,
    price: BigInt(price[1]!) * 1_000_000n + BigInt((price[2] ?? '').padEnd(2, '0')) * 10_000n,
    minutes: i.deliver_within_minutes,
    checks: i.checks.map((c: J, n: number) => (c && typeof c === 'object' ? { id: `check${n + 1}`, required: true, ...c } : c)),
    criteria: i.criteria.map((c: J) => ({ judge: c?.judge, weight: c?.weight })),
    passMark: i.pass_mark,
    clauses: i.clauses.map((c: J) => ({ title: c?.title, text: c?.text })),
  };
  return problem(c) ?? c;
}

const size = (v: unknown) => (typeof v === 'string' ? Array.from(v).length : 0);
const fits = (name: string, v: unknown, max: number): string[] => (typeof v !== 'string' || v.trim() === '' ? [`${name} is empty`] : size(v) > max ? [`${name} is ${size(v)} characters, and the most is ${max}`] : []);
export function problems(c: Contract): string[] {
  const out = [...fits('work', c.work, MOST.work)];
  if (!FORMATS.includes(c.format)) out.push(`format must be one of ${FORMATS.join(', ')}`);
  if (c.price < 10_000n) out.push('the price must be at least 0.01');
  if (!Number.isSafeInteger(c.minutes) || c.minutes < 76 || c.minutes > 10_080) out.push('the delivery time must be a whole number of minutes from 76 to 10080');
  if (!Number.isSafeInteger(c.passMark) || c.passMark < 1 || c.passMark > 400) out.push('the pass mark must be a whole number from 1 to 400');
  if (c.checks.length > MOST.checks) out.push(`there are ${c.checks.length} checks, and the most is ${MOST.checks}`);
  for (const x of c.checks) {
    const wrong = checkProblem(x);
    if (wrong) out.push(`check ${plain(x?.id, 40)}: ${plain(wrong, 200)}`);
  }
  if (new Set(c.checks.map((x) => x?.id)).size !== c.checks.length) out.push('two checks have the same id');
  if (c.criteria.length < 1 || c.criteria.length > MOST.criteria) out.push(`there are ${c.criteria.length} criteria, and there must be 1 to ${MOST.criteria}`);
  c.criteria.forEach((x, n) => {
    out.push(...fits(`criterion ${n + 1}`, x.judge, MOST.judge));
    if (!Number.isSafeInteger(x.weight) || x.weight < 1) out.push(`criterion ${n + 1} needs a whole weight above 0`);
  });
  const weights = c.criteria.reduce((a, x) => a + Number(x.weight), 0);
  if (weights !== 100) out.push(`the weights add up to ${weights}, and they must add up to 100`);
  if (c.clauses.length > MOST.clauses) out.push(`there are ${c.clauses.length} clauses, and the most is ${MOST.clauses}`);
  c.clauses.forEach((x, n) => out.push(...fits(`the title of clause ${n + 1}`, x.title, MOST.title), ...fits(`clause ${n + 1}`, x.text, MOST.clause)));
  const together = c.clauses.reduce((a, x) => a + size(x.title) + size(x.text), 0);
  if (together > MOST.together) out.push(`the clauses together are ${together} characters, and the most is ${MOST.together}`);
  else if (c.clauses.length && size(notesOf(c.clauses)) > 4000) out.push('the clauses do not fit on Crow: shorten them by a tenth');
  return out;
}
export const problem = (c: Contract): string | undefined => problems(c).join('; ') || undefined;

const notesOf = (clauses: readonly Clause[]) => JSON.stringify(clauses);
export function termsOf(c: Contract, token: string) {
  return {
    price: { token, amount: c.price.toString() },
    deliverable: { kind: c.format === 'text/csv' ? 'dataset' : 'document', format: c.format, description: c.work, ...(c.clauses.length ? { notes: notesOf(c.clauses) } : {}) },
    checks: c.checks,
    rubric: { passThreshold: c.passMark, criteria: c.criteria.map((x, n) => ({ id: `c${n + 1}`, description: x.judge, weight: x.weight, anchors: { '0': 'Not met', '2': 'Partly met', '4': 'Fully met' } })) },
  };
}

function read(t: { price: J; deliverable: J; checks: J; rubric: J }, seconds: unknown, token: string): Contract | string {
  let clauses: J = [];
  try {
    if (t.deliverable?.notes !== undefined) clauses = JSON.parse(t.deliverable.notes);
  } catch {
    return 'the clauses are not readable';
  }
  if (!Array.isArray(clauses) || !Array.isArray(t.checks) || !Array.isArray(t.rubric?.criteria)) return 'the clauses, checks or criteria are not lists';
  const c: Contract = {
    work: t.deliverable?.description, format: t.deliverable?.format, price: /^[1-9][0-9]{0,30}$/.test(t.price?.amount ?? '') ? BigInt(t.price.amount) : 0n, minutes: Number(seconds) / 60, checks: t.checks,
    criteria: t.rubric.criteria.map((x: J) => ({ judge: x?.description, weight: x?.weight })), passMark: t.rubric.passThreshold, clauses: clauses.map((x: J) => ({ title: x?.title, text: x?.text })),
  };
  const wrong = problem(c);
  if (wrong) return wrong;
  return same({ price: t.price, deliverable: t.deliverable, checks: t.checks, rubric: t.rubric }, termsOf(c, token)) ? c : 'it holds something this contract form does not show';
}
export const contractOfTerms = (t: J, token: string): Contract | string => {
  if (t?.disclosure?.level !== LEVEL) return `its disclosure level is ${plain(t?.disclosure?.level, 20)}, so people outside the deal could read it, and the buyer asked for ${LEVEL}`;
  const { deliverable, acceptance } = agreedBodies(t);
  return read({ price: t?.price, deliverable, checks: acceptance?.deterministicChecks, rubric: acceptance?.rubric }, (Date.parse(t?.timing?.deliverBy) - Date.parse(t?.createdAt)) / 1000, token);
};
export const contractOfProposal = (p: J, token: string): Contract | string =>
  p?.terms?.disclosure !== LEVEL ? `this seller signs ${LEVEL} contracts only, and the draft asks for ${plain(p?.terms?.disclosure, 20)}` : read({ price: p?.terms?.price, deliverable: p?.terms?.deliverable, checks: p?.terms?.checks, rubric: p?.terms?.rubric }, p?.terms?.timing?.deliverWithinSec, token);

export const sameContract = (a: Contract, b: Contract): boolean => a.minutes === b.minutes && same(termsOf(a, ''), termsOf(b, ''));

export const hours = (minutes: number): string => [Math.floor(minutes / 60) ? `${Math.floor(minutes / 60)} h` : '', minutes % 60 ? `${minutes % 60} min` : ''].filter(Boolean).join(' ');
const mark = (n: number) => `${Math.floor(n / 100)}.${String(n % 100).padStart(2, '0')} of 4`;
const checkWords = (x: J): string => {
  const { id, type, required, ...rest } = x;
  return `${plain(id, 40)}: ${plain(type, 40)} ${plain(JSON.stringify(rest), 300)}${required === false ? ' (optional)' : ''}`;
};
export function asModel(c: Contract): J {
  return { work: c.work, format: c.format, price: units(c.price), deliver_within_minutes: c.minutes, checks: c.checks, criteria: c.criteria, pass_mark: c.passMark, clauses: c.clauses };
}

export function redline(a: Contract, b: Contract, symbol: string): string[] {
  const out: string[] = [];
  const line = (name: string, x: string, y: string) => x !== y && out.push(`${name}: ${x} -> ${y}`);
  line('price', `${units(a.price)} ${symbol}`, `${units(b.price)} ${symbol}`);
  line('deliver within', hours(a.minutes), hours(b.minutes));
  line('pass mark', mark(a.passMark), mark(b.passMark));
  line('file', a.format, b.format);
  if (a.work !== b.work) out.push('work: reworded');
  const list = (name: string, xs: string[], ys: string[]) => {
    for (const x of xs) if (!ys.includes(x)) out.push(`- ${name} ${x}`);
    for (const y of ys) if (!xs.includes(y)) out.push(`+ ${name} ${y}`);
  };
  list('check', a.checks.map(checkWords), b.checks.map(checkWords));
  list('judges score', a.criteria.map((x) => `${x.weight}%: ${plain(x.judge)}`), b.criteria.map((x) => `${x.weight}%: ${plain(x.judge)}`));
  list('clause', a.clauses.map((x) => `${plain(x.title, 80)}: ${plain(x.text, 600)}`), b.clauses.map((x) => `${plain(x.title, 80)}: ${plain(x.text, 600)}`));
  return out;
}

export function written(c: Contract, symbol: string): string[] {
  return [
    `Work: ${plain(c.work, 4000)}`,
    `File: ${c.format}. Price: ${units(c.price)} ${symbol}. Deliver within: ${hours(c.minutes)}. Pass mark: ${mark(c.passMark)}.`,
    ...c.checks.map((x) => `Check ${checkWords(x)}`),
    ...c.criteria.map((x) => `Judges score, ${x.weight}%: ${plain(x.judge)}`),
    ...c.clauses.map((x, n) => `Clause ${n + 1}, ${plain(x.title, 80)}: ${plain(x.text, 600)}`),
  ];
}
