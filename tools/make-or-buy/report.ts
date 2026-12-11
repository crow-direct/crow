import { units } from '../../examples/goal-kit.ts';
import type { ArmResult } from './agent.ts';
import type { Goal, Score } from './goals.ts';

export interface Pair {
  goal: string;
  repeat: number;
  alone: ArmResult & { score: Score };
  withCrow: ArmResult & { score: Score };
}

export const total = (a: ArmResult): bigint => a.modelMicroUsd + a.paidMicroUsd + a.feesMicroUsd;
const sum = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n);

export interface Verdict {
  bought: number;
  runs: number;
  points: { alone: number; withCrow: number; of: number };
  cost: { alone: bigint; withCrow: bigint };
  seconds: { alone: number; withCrow: number };
  finding: 'did not buy' | 'buying won' | 'better work at a higher cost' | 'cheaper but worse work' | 'buying did not pay' | 'unfinished';
}

export function verdict(pairs: readonly Pair[]): Verdict {
  const points = { alone: 0, withCrow: 0, of: 0 };
  const seconds = { alone: 0, withCrow: 0 };
  for (const p of pairs) {
    points.alone += p.alone.score.points;
    points.withCrow += p.withCrow.score.points;
    points.of += p.alone.score.of;
    seconds.alone += p.alone.seconds;
    seconds.withCrow += p.withCrow.seconds;
  }
  const cost = { alone: sum(pairs.map((p) => total(p.alone))), withCrow: sum(pairs.map((p) => total(p.withCrow))) };
  const bought = pairs.filter((p) => p.withCrow.bought.length + p.withCrow.refunded.length > 0).length;
  const better = points.withCrow - points.alone;
  const dearer = cost.withCrow - cost.alone;
  const finding = pairs.some((p) => p.alone.status !== 'submitted' || p.withCrow.status !== 'submitted') ? 'unfinished'
    : bought === 0 ? 'did not buy'
    : better >= 0 && dearer <= 0n && (better > 0 || dearer < 0n) ? 'buying won'
    : better > 0 ? 'better work at a higher cost'
    : better < 0 && dearer < 0n ? 'cheaper but worse work'
    : 'buying did not pay';
  return { bought, runs: pairs.length, points, cost, seconds, finding };
}

const money = (micro: bigint, runs: number): string => {
  const hundredths = (micro / BigInt(runs) + 50n) / 100n;
  return `$${hundredths / 10_000n}.${(hundredths % 10_000n).toString().padStart(4, '0')}`;
};
export const inWords = (g: Goal, v: Verdict): string => (!g.control || v.finding === 'unfinished' ? v.finding : v.bought === 0 ? 'rightly did not buy' : 'bought with no need');

export function report(goals: readonly Goal[], pairs: readonly Pair[], o: { buyer: string; seller: string; at: string }): string {
  const scripted = o.buyer === 'scripted';
  const rows = goals.flatMap((g) => {
    const mine = pairs.filter((p) => p.goal === g.id);
    if (!mine.length) return [];
    const v = verdict(mine);
    const n = mine.length;
    return [`| ${g.title}${g.control ? ' (control)' : ''} | ${v.points.alone} of ${v.points.of} | ${v.points.withCrow} of ${v.points.of} | ${money(v.cost.alone, n)} | ${money(v.cost.withCrow, n)} | ${Math.round(v.seconds.alone / n)} s | ${Math.round(v.seconds.withCrow / n)} s | ${v.bought} of ${v.runs} | ${inWords(g, v)} |`];
  });
  const detail = pairs.map((p) => {
    const w = p.withCrow;
    const how = w.bought.length || w.refunded.length ? `paid ${units(w.paidMicroUsd)} and ${units(w.feesMicroUsd)} in fees; bought ${w.bought.join(', ') || 'nothing'}${w.refunded.length ? `; refunded ${w.refunded.join(', ')}` : ''}` : w.asked ? `asked ${w.asked} times and bought nothing` : 'asked for nothing';
    const stopped = [p.alone, w].filter((a) => a.why).map((a) => ` ${a.arm} stopped: ${a.why}.`).join('');
    return `- **${p.goal}, run ${p.repeat}:** ${how}.${stopped} Missed alone: ${p.alone.score.missed.length}. Missed with Crow: ${w.score.missed.length}.`;
  });
  return `${[
    '# Make or buy',
    '',
    `${o.at}. Buyer ${o.buyer}, seller ${o.seller}. SimChain, test tokens, one token counted as one US dollar.`,
    ...(scripted ? ['', '**Scripted run: this proves the harness and says nothing about any model.**'] : []),
    '',
    '| Goal | Score alone | Score with Crow | Cost alone | Cost with Crow | Time alone | Time with Crow | Bought | Finding |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
    'Scores add up every run. Costs and times are averages for one run. Cost is model use at list prices, plus the price and the fees. A purchase counts as bought when its work was rejected too: the price came back, and the fee did not.',
    '',
    '## Runs',
    '',
    ...detail,
    '',
    '## Limits',
    '',
    '- The seller is ours and its prices are assumptions, so the cost findings move with them.',
    "- SimChain's judges are stand-ins that accept the work. Only the buyer's own checks can reject it here.",
    '- A few runs on one model show what can happen, not how often.',
  ].join('\n')}\n`;
}
