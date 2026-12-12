import { toTimestamp, type DecisionOutcome, type Timestamp } from '@holdback/core';

export interface HoldTask {
  commitment: { timing: { deliverBy: Timestamp; judgeBy: Timestamp; appealDecideSec: number; rejectGraceSec?: number }; acceptance?: { rubric?: { criteria?: readonly unknown[] } } };
  role: 'primary' | 'fallback' | 'appeal';
  deadline: Timestamp;
  firstOutcome?: 'accept' | 'reject';
}

export const HOLD_MARGIN_SEC = 600;

export const HOLD_MAX_SEC = 86_400;

export function hasRubric(c: { acceptance?: { rubric?: { criteria?: readonly unknown[] } } }): boolean {
  return (c.acceptance?.rubric?.criteria?.length ?? 0) > 0;
}

const seconds = (ts: Timestamp): number => Math.floor(Date.parse(ts) / 1000);

export function holdUntil(task: HoldTask, outcome: DecisionOutcome | null, decidedAt: Timestamp): Timestamp | null {
  if (outcome !== 'reject' || !hasRubric(task.commitment)) return null;
  const t = task.commitment.timing;
  if ((t.rejectGraceSec ?? 0) > 0) return null;
  let window: number;
  let deadline = seconds(task.deadline);
  if (task.role === 'primary') {
    window = seconds(t.judgeBy) - seconds(t.deliverBy);
    deadline = Math.min(deadline, seconds(t.judgeBy));
  } else if (task.role === 'appeal' && task.firstOutcome === undefined) {
    window = t.appealDecideSec;
  } else {
    return null;
  }
  const from = seconds(decidedAt);
  if (![window, deadline, from].every(Number.isSafeInteger)) return null;
  const until = Math.min(from + Math.min(window - HOLD_MARGIN_SEC, HOLD_MAX_SEC), deadline - HOLD_MARGIN_SEC);
  return until > from ? toTimestamp(until * 1000) : null;
}
