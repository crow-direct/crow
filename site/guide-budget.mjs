import { FIRST_DEAL_BUDGET } from './guides.mjs';

export const GUIDE_BUDGET_SCHEMA = 'crow.guide-budget/1';
export const GUIDE_BUDGET_FILE = 'guide-budget.json';

export function guideBudget(measured, { generatedAt, commit, budget = FIRST_DEAL_BUDGET }) {
  return {
    schema: GUIDE_BUDGET_SCHEMA,
    generatedAt: generatedAt.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    commit: typeof commit === 'string' && /^[0-9a-f]{40}$/.test(commit) ? commit : null,
    budget: { tokens: budget.tokens, model: budget.model },
    paths: measured.map((m) => ({
      role: m.role,
      files: [...m.files],
      bytes: m.bytes,
      tokens: m.tokens,
      estimate: m.estimate,
      counted: m.counted,
      method: m.counted === null ? 'estimate' : 'count_tokens',
      budgetBps: Math.floor((m.tokens * 10_000) / budget.tokens),
    })),
  };
}
