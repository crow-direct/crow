import type { Adjudicator, RunReport } from './service.js';

export async function turn(adj: Adjudicator): Promise<RunReport> {
  const first = await adj.runOnce();
  if (first.decided.length > 0) return first;
  await adj.filesIdle();
  return adj.runOnce();
}
