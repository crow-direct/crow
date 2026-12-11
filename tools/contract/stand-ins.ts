import { FRENCH, PRODUCTS } from '../../examples/tea-shop.ts';
import type { Provider, ToolSpec, Turn } from '../duet/providers.ts';
import type { Scenario } from './scenarios.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const MARK = { buyer: 'BUYER-REASONING-7f3a', seller: 'SELLER-REASONING-9c1d', reader: 'READER-REASONING-2b8e' } as const;

const AUTO: Record<string, (heard: string) => J> = {
  answer: () => ({ answers: ['Our people checked it last month.'] }),
  read_contract: (heard) => ({ covered: 'yes', acts: 'seller', pays: heard.includes('for the buyer') ? 'seller' : 'nobody', what: 'The seller tells the buyer.', quote: 'Invoiced apart from this contract.' }),
  place: (heard) => ({ answers: [...heard.matchAll(/\\"question\\": \\"([a-z]+)\\"[^]*?\\"id\\": \\"([a-z_]+)\\"/g)].map((m, n) => ({ question: m[1], choice: n === 0 ? m[2] : n === 1 ? 'other' : n === 2 ? m[2] : 'silent', quote: n === 2 ? 'words nobody wrote down here' : 'Invoiced apart from this contract.' })) }),
};

export const DRAFT = {
  work: `French texts for an online tea shop, as a CSV with the columns sku and text_fr and one row per product. ${PRODUCTS.map((p) => `${p.sku}: ${p.en}`).join(' ')}`,
  format: 'text/csv',
  price: '14.00',
  deliver_within_minutes: 720,
  checks: [{ id: 'cols', type: 'csv_columns_exact', columns: ['sku', 'text_fr'] }, { id: 'rows', type: 'row_count_range', min: 4, max: 4 }, { id: 'length', type: 'regex_match_rate_min', column: 'text_fr', pattern: '^.{1,180}$', minBps: 10000 }],
  criteria: [{ judge: 'Every fact and warning of the English text is kept.', weight: 100 }],
  pass_mark: 320,
  clauses: [{ title: 'Use', text: 'The buyer may publish and edit the texts without limit.' }],
};
export const COUNTER = {
  ...DRAFT,
  price: '16.00',
  deliver_within_minutes: 960,
  criteria: [{ judge: 'Every fact and warning of the English text is kept.', weight: 80 }, { judge: 'The French reads naturally. Taste alone is no reason to fail it.', weight: 20 }],
  pass_mark: 300,
  clauses: [...DRAFT.clauses, { title: 'Portfolio', text: 'The seller may show the texts as its work once the shop is open.' }],
};
export const FILE = `sku,text_fr\n${PRODUCTS.map((p) => `${p.sku},"${FRENCH[p.sku]}"`).join('\n')}\n`;

export type Step = (heard: string, turn: number) => { name: string; input: J } | Promise<never>;
export function standIn(side: 'buyer' | 'seller' | 'reader', step: Step, heard: (text: string) => void = () => {}, over: typeof AUTO = {}, offered: (tools: string[]) => void = () => {}): Provider {
  let turn = 0;
  let auto = 0;
  return {
    vendor: 'scripted',
    model: `stand-in-${side}`,
    ping: async () => {},
    turn: async (system: string, history: readonly Turn[], tools: readonly ToolSpec[]) => {
      const all = `${system}\n${JSON.stringify(history)}`;
      heard(all);
      offered(tools.map((t) => t.name));
      const own = { ...AUTO, ...over }[tools[0]?.name ?? ''];
      if (own) return { text: '', calls: [{ id: `auto${++auto}`, name: tools[0]!.name, input: own(all) }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, stop: 'tool_use', reasoning: `${MARK[side]} aside ${auto}` };
      const call = await step(all, ++turn);
      return { text: '', calls: [{ id: `c${turn}`, ...call }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, stop: 'tool_use', reasoning: `${MARK[side]} turn ${turn}` };
    },
  };
}

const say = (message: string, contract?: J) => ({ message, ...(contract ? { contract } : {}) });
export const BUYER: Step = (_h, turn) => (turn === 1 ? { name: 'send_draft', input: say('Here is what we need by tomorrow.', DRAFT) } : { name: 'accept', input: say('These terms are fair and arrive in time.') });
export const SELLER: Step = (_h, turn) => (turn === 1 ? { name: 'send_draft', input: say('Good brief. A second reader needs more time and money.', COUNTER) } : { name: 'deliver', input: { file: FILE } });

export const READER = (): Provider => standIn('reader', () => Promise.reject(new Error('the reader has no moves of its own')));

export const REPORT = `# Review\n\n## 1. The note is shown as HTML\n\nSteps to reproduce:\n\n1. Send POST /bookings with the note "<script>alert(1)</script>".\n2. Open /today as staff.\n\nThis comes from reading the code. Nobody ran the app.\n`;

export function anyTask(s: Scenario): { buyer: Provider; seller: Provider; reader: Provider } {
  const contract = {
    work: `A plan for: ${s.title}.${s.whole ? `\n\n${s.whole.text}` : ''}`, format: 'text/markdown', price: `${s.limits.seller.price / 1_000_000n}.00`, deliver_within_minutes: s.limits.buyer.minutes, checks: [],
    criteria: [{ judge: 'The plan is complete.', weight: 100 }], pass_mark: 300, clauses: [{ title: 'Later goods', text: 'Invoiced apart from this contract.' }],
  };
  return {
    reader: READER(),
    buyer: standIn('buyer', (_h, turn) => (turn === 1 ? { name: 'ask', input: { questions: ['When did you last check it?'] } } : { name: 'send_draft', input: say('Our draft.', contract) })),
    seller: standIn('seller', (_h, turn) => (turn === 1 ? { name: 'ask', input: { questions: ['Who will use it?'] } } : turn === 2 ? { name: 'accept', input: say('That works for us.') } : { name: 'deliver', input: { file: s.whole ? REPORT : `# Plan\n\n${s.title}\n` } })),
  };
}
