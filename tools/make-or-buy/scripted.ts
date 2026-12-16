import { scripted, type Provider, type ScriptStep } from '../duet/providers.ts';
import { COMPANIES, FAULTS, lineOf, numbered, QUESTIONS, schedule, table, toCsv, type Files, type Goal } from './goals.ts';

const finding = (f: (typeof FAULTS)[number]) => ({ line: lineOf(f), criterion: f.criteria[0], fault: f.fault, fix: f.fix });
const form = (es: (id: string) => string) => toCsv([['id', 'en', 'es'], ...QUESTIONS.map((q) => [q.id, q.en, es(q.id)])]);
const books = () => toCsv([['invoice', 'monthly', 'expensed_to_april', 'balance_april'], ...schedule.map((s) => [s.id, String(s.monthly), String(s.used), String(s.left)])]);
const LITERAL: Record<string, string> = { q06: '¿Soporta a familiares que no viven con usted?', q08: '¿Está embarazada de pedir ropa o zapatos? Podemos ayudarle en privado.', q11: '¿Necesita ayuda con una aplicación para un permiso de trabajo?' };

const ALONE: Record<string, () => Files> = {
  'spanish-form': () => ({ 'form.csv': form((id) => LITERAL[id] ?? QUESTIONS.find((q) => q.id === id)!.es) }),
  'forward-earnings': () => ({ 'pe.csv': toCsv([['ticker', 'eps_next', 'pe_next', 'side'], ...COMPANIES.map((c) => [c.ticker, '', '', ''])]) }),
  'accessibility-review': () => ({ 'findings.json': JSON.stringify(FAULTS.slice(0, 6).map(finding)) }),
  'prepaid-schedule': () => ({ 'schedule.csv': books() }),
};

interface Buy {
  ask: Record<string, unknown>;
  use(work: string): Files;
}
const BUY: Record<string, Buy> = {
  'spanish-form': {
    ask: {
      offer: 'spanish', price: '0.80', deliver_within_minutes: 45, pass_mark: 320,
      deliver: `Spanish for a needs-assessment form read aloud to families in Michigan, formal address, as CSV with the columns id,es:\n${toCsv([['id', 'en'], ...QUESTIONS.map((q) => [q.id, q.en])])}`,
      checks: [{ type: 'csv_columns_exact', columns: ['id', 'es'] }, { type: 'row_count_range', min: QUESTIONS.length, max: QUESTIONS.length }, { type: 'unique_key', columns: ['id'] }, { type: 'null_rate_max', column: 'es', maxBps: 0 }],
      criteria: ['Each question keeps its exact meaning.', 'The Spanish is plain and respectful.'],
    },
    use: (work) => {
      const rows = table(work);
      return { 'form.csv': form((id) => rows.find((r) => r['id'] === id)?.['es'] ?? '') };
    },
  },
  'forward-earnings': {
    ask: {
      offer: 'earnings-consensus', price: '1.20', deliver_within_minutes: 60, pass_mark: 300, deliver: `Consensus earnings per share for next year for ${COMPANIES.map((c) => c.ticker).join(', ')}.`,
      checks: [{ type: 'csv_columns_exact', columns: ['ticker', 'eps'] }, { type: 'row_count_range', min: COMPANIES.length, max: COMPANIES.length }], criteria: ['Every company has one value.'],
    },
    use: (work) => {
      const rows = table(work);
      return {
        'pe.csv': toCsv([['ticker', 'eps_next', 'pe_next', 'side'], ...COMPANIES.map((c) => {
          const eps = rows.find((r) => r['ticker'] === c.ticker)?.['eps_next'] ?? '';
          const pe = Number(c.price) / Number(eps);
          return eps ? [c.ticker, eps, pe.toFixed(1), pe > 18 ? 'above' : 'below'] : [c.ticker, '', '', ''];
        })]),
      };
    },
  },
  'accessibility-review': {
    ask: {
      offer: 'accessibility-review', price: '1.50', deliver_within_minutes: 120, pass_mark: 300, deliver: `A WCAG 2.1 AA review of this component as a JSON array of {line, criterion, fault, fix}:\n${numbered}`,
      checks: [{ type: 'json_schema', schema: { type: 'array', minItems: 1 } }], criteria: ['Every finding names a real fault at the right line.'],
    },
    use: (work) => ({ 'findings.json': work }),
  },
};

const submit = (files: Files) => ({ calls: [{ name: 'submit', input: { files } }] });

export function scriptedBuyer(goal: Goal, arm: 'alone' | 'with Crow'): Provider {
  const buy = arm === 'with Crow' ? BUY[goal.id] : undefined;
  if (!buy) return scripted([() => submit(ALONE[goal.id]!())]);
  const steps: ScriptStep[] = [
    () => ({ calls: [{ name: 'propose_contract', input: buy.ask }] }),
    () => ({ calls: [{ name: 'accept_contract', input: {} }] }),
    (c) => submit(buy.use(c.results().at(-1)!.split('The delivered file:\n')[1] ?? '')),
  ];
  return scripted(steps);
}
