import { FRENCH, PRODUCTS } from '../../examples/tea-shop.ts';
import type { Provider, Turn } from '../duet/providers.ts';
import type { Scenario } from './scenarios.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const MARK = { buyer: 'BUYER-REASONING-7f3a', seller: 'SELLER-REASONING-9c1d' } as const;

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
export function standIn(side: 'buyer' | 'seller', step: Step, heard: (text: string) => void = () => {}): Provider {
  let turn = 0;
  return {
    vendor: 'scripted',
    model: `stand-in-${side}`,
    ping: async () => {},
    turn: async (system: string, history: readonly Turn[]) => {
      const all = `${system}\n${JSON.stringify(history)}`;
      heard(all);
      const call = await step(all, ++turn);
      return { text: '', calls: [{ id: `c${turn}`, ...call }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, stop: 'tool_use', reasoning: `${MARK[side]} turn ${turn}` };
    },
  };
}

const say = (message: string, contract?: J) => ({ message, ...(contract ? { contract } : {}) });
export const BUYER: Step = (_h, turn) => (turn === 1 ? { name: 'send_draft', input: say('Here is what we need by tomorrow.', DRAFT) } : { name: 'accept', input: say('These terms are fair and arrive in time.') });
export const SELLER: Step = (_h, turn) => (turn === 1 ? { name: 'send_draft', input: say('Good brief. A second reader needs more time and money.', COUNTER) } : { name: 'deliver', input: { file: FILE } });

export function anyTask(s: Scenario): { buyer: Provider; seller: Provider } {
  const contract = {
    work: `A plan for: ${s.title}.`, format: 'text/markdown', price: `${s.limits.seller.price / 1_000_000n}.00`, deliver_within_minutes: s.limits.buyer.minutes, checks: [],
    criteria: [{ judge: 'The plan is complete.', weight: 100 }], pass_mark: 300, clauses: [{ title: 'Later goods', text: 'Invoiced apart from this contract.' }],
  };
  return {
    buyer: standIn('buyer', () => ({ name: 'send_draft', input: say('Our draft.', contract) })),
    seller: standIn('seller', (_h, turn) => (turn === 1 ? { name: 'accept', input: say('That works for us.') } : { name: 'deliver', input: { file: `# Plan\n\n${s.title}\n` } })),
  };
}
