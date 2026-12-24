import type { DecisionOutcome, EscrowStateKind, ProblemType } from '@holdback/core';

export type Prefix = 'normal' | 'error' | 'attack' | 'neutrality' | 'todo';

export const TERMINAL_STATES: readonly EscrowStateKind[] = ['Released', 'Refunded', 'Expired', 'Settled'];

export interface StepProblem {
  step: number;
  call: string;
  actor: string;
  type: ProblemType;
}

export interface Outage {
  step: number;
  actor: string;
  kind: 'offline' | 'operator_refused' | 'sequencer_withheld' | 'timeout' | 'restarted' | 'refused';
  reclaim?: true;
}

export const NOT_PAID_OUT: readonly EscrowStateKind[] = ['Escalated', 'FallbackJudging', 'Refunded'];

export interface RunSummary {
  finalState: EscrowStateKind | null;
  problems: StepProblem[];
  outages: Outage[];
  judgments: DecisionOutcome[];
  invariants: Array<{ name: string; ok: boolean }>;
  autoAccepted: boolean;
  balances: Record<string, bigint>;
  stubBytes?: boolean;
  runError?: string;
}

export interface ScenarioExpect {
  terminal?: EscrowStateKind;
  balances?: Record<string, string>;
  problem?: { step?: number; type: ProblemType };
}

export interface Outcome {
  pass: boolean;
  label: 'pass' | 'fail' | 'todo';
  reasons: string[];
}

export function prefixOf(name: string): Prefix {
  for (const p of ['error', 'attack', 'neutrality', 'todo'] as const) if (name.startsWith(`${p}.`)) return p;
  return 'normal';
}

export function evaluate(prefix: Prefix, run: RunSummary, expect: ScenarioExpect, fails?: string): Outcome {
  if (prefix === 'todo') return { pass: true, label: 'todo', reasons: [] };

  const reasons: string[] = [];
  if (run.runError !== undefined) reasons.push(run.runError);
  for (const inv of run.invariants) if (!inv.ok) reasons.push(`invariant violated: ${inv.name}`);
  const terminal = run.finalState !== null && TERMINAL_STATES.includes(run.finalState);
  const first = run.problems[0];

  switch (prefix) {
    case 'normal':
      if (!terminal) reasons.push(`expected a terminal state, ended in ${run.finalState ?? 'no commitment'}`);
      if (first) reasons.push(`step ${first.step} (${first.call}) was refused with ${first.type}; use the error. prefix for expected refusals`);
      {
        const failed = run.outages.filter((o) => !o.reclaim);
        if (failed.length) reasons.push(`${failed[0]!.actor} failed at step ${failed[0]!.step}; use the neutrality. prefix for actor failures`);
      }
      break;
    case 'error':
      if (!expect.problem || expect.problem.step === undefined) reasons.push('error. fixtures must set expect.problem with both type and step');
      break;
    case 'attack': {
      if (run.autoAccepted) reasons.push('an attack fixture must not auto-accept, but a first-instance judgment released the funds');
      if (run.stubBytes) reasons.push('the deliverable is placeholder bytes (stub_bytes), so no defense is exercised; use the todo. prefix until the real file exists');
      const stopped =
        (run.finalState !== null && NOT_PAID_OUT.includes(run.finalState)) ||
        run.judgments.some((d) => d === 'escalate' || d === 'reject') ||
        (run.problems.length > 0 && run.finalState !== 'Released' && run.finalState !== 'Settled');
      if (!stopped) {
        reasons.push(
          `an attack fixture must end escalated, rejected or refused (Escalated, FallbackJudging, Refunded, an escalate/reject judgment, or a refused step with no release); ended in ${run.finalState ?? 'no commitment'}`,
        );
      }
      break;
    }
    case 'neutrality':
      if (fails === undefined) reasons.push('neutrality. fixtures must name the failing actor with fails:');
      else if (!run.outages.some((o) => o.actor === fails) && !run.problems.some((p) => p.actor === fails)) {
        reasons.push(`the fixture names ${fails} as the failing actor, but no step shows ${fails} offline, refusing, refused, timed out or restarted`);
      }
      if (!terminal) reasons.push(`expected a terms-compliant terminal state despite the failure, ended in ${run.finalState ?? 'no commitment'}`);
      break;
  }

  if (expect.problem) {
    if (!first) reasons.push(`expected ${expect.problem.type}, but no step was refused`);
    else {
      if (first.type !== expect.problem.type) reasons.push(`expected the first refusal to be ${expect.problem.type}, got ${first.type} at step ${first.step}`);
      if (expect.problem.step !== undefined && first.step !== expect.problem.step) reasons.push(`expected the refusal at step ${expect.problem.step}, got step ${first.step}`);
    }
  }
  if (expect.terminal !== undefined && run.finalState !== expect.terminal) reasons.push(`expected terminal ${expect.terminal}, ended in ${run.finalState ?? 'no commitment'}`);
  for (const [who, amount] of Object.entries(expect.balances ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const actual = run.balances[who];
    if (actual === undefined) reasons.push(`expected a balance for ${who}, who has no account`);
    else if (actual !== BigInt(amount)) reasons.push(`expected ${who} to hold ${amount}, holds ${actual}`);
  }
  return reasons.length ? { pass: false, label: 'fail', reasons } : { pass: true, label: 'pass', reasons };
}
