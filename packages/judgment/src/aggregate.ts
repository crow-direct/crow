import type { JudgeVerdict } from '@holdback/core';
import type { CheckOutcome } from './checks/index.js';
import type { Fraction, JudgmentRubric } from './terms.js';

export const AGGREGATION_VERSION = 'agg-5';
export const MIN_PASS_FAMILIES = 2;
export const MIN_DECISION_FAMILIES = 2;
export const SCREEN_FLAGGED_REASON = 'screen flagged; see screen.signals';

export interface PanelVerdict {
  family: string;
  verdict: JudgeVerdict | null;
}

export interface Thresholds {
  minValid: number;
  minDecisionFamilies?: number;
  acceptSupermajority: Fraction;
  rejectSupermajority: Fraction;
}

export interface AggregateInput {
  checks: readonly CheckOutcome[];
  inconclusive?: readonly string[];
  rubric: JudgmentRubric;
  screenFlagged: boolean;
  appeal?: 'escalated' | 'party';
  appealFamilies?: number;
  filterAbstentions?: number;
  verdicts: readonly PanelVerdict[];
  thresholds: Thresholds;
  escalate?: readonly string[];
  cuts?: readonly string[];
}

export interface Aggregate {
  decision: 'accept' | 'reject' | 'escalate';
  weightedScore: number | null;
  passCount?: number;
  failCount?: number;
  validCount?: number;
  passFamilies?: string[];
  reasons: string[];
}

export function signedOutcome(
  decision: Aggregate['decision'],
  role: { appeal: boolean; firstOutcome?: 'accept' | 'reject' },
): Aggregate['decision'] | null {
  if (role.appeal && decision === 'escalate') return role.firstOutcome ?? null;
  return decision;
}

export type PreDecision ='reject' | 'escalate' | 'accept' | 'panel';
const cap = (s: string) => (s.length > 200 ? `${s.slice(0, 197)}...` : s);

export function preDecision(checks: readonly CheckOutcome[], rubric: JudgmentRubric, inconclusive: readonly string[] = []): PreDecision {
  const open = new Set(inconclusive);
  if (checks.some((c) => c.required && !c.passed && !open.has(c.checkId))) return 'reject';
  if (open.size > 0) return 'escalate';
  if (checks.every((c) => c.passed) && rubric.criteria.length === 0) return 'accept';
  return 'panel';
}

function weightedSum(v: JudgeVerdict, rubric: JudgmentRubric): number {
  return rubric.criteria.reduce((s, c) => s + c.weight * (v.criteria.find((k) => k.id === c.id)?.score ?? 0), 0);
}

const meets = (count: number, f: Fraction, total: number) => count * f.denominator >= f.numerator * total;

interface Rule {
  silentFails: boolean;
  parametric: boolean;
}
const FIXED: Rule = { silentFails: false, parametric: false };
const SILENT: Rule = { silentFails: true, parametric: false };
const PARAMETRIC: Rule = { silentFails: true, parametric: true };

function withCuts(input: AggregateInput, rule: Rule): Aggregate {
  const decided = decide(input, rule);
  return input.cuts?.length ? { ...decided, reasons: [...decided.reasons, ...input.cuts.map(cap)] } : decided;
}

export function aggregate(input: AggregateInput): Aggregate {
  return withCuts(input, FIXED);
}

function byScore(input: AggregateInput, rule: Rule): Aggregate {
  if (input.rubric.criteria.length === 0) return withCuts(input, rule);
  const total = input.rubric.criteria.reduce((s, c) => s + c.weight, 0);
  const filtered = input.filterAbstentions ?? 0;
  const flagged = input.appeal === 'escalated' && (input.screenFlagged || filtered > 0 || (input.escalate?.length ?? 0) > filtered || input.verdicts.some((p) => p.verdict?.injectionSuspected));
  const vote = (v: JudgeVerdict): JudgeVerdict['overall'] => (weightedSum(v, input.rubric) * 100 >= input.rubric.passThreshold * total && (!flagged || v.overall === 'pass') ? 'pass' : 'fail');
  return withCuts({ ...input, verdicts: input.verdicts.map((p) => (p.verdict && p.verdict.overall !== 'abstain' ? { ...p, verdict: { ...p.verdict, overall: vote(p.verdict) } } : p)) }, rule);
}

export function aggregateByScore(input: AggregateInput): Aggregate {
  return byScore(input, FIXED);
}

export function aggregateSilentFails(input: AggregateInput): Aggregate {
  return byScore(input, SILENT);
}

export function aggregateByParameters(input: AggregateInput): Aggregate {
  return byScore(input, PARAMETRIC);
}

function decide(input: AggregateInput, rule: Rule): Aggregate {
  const { checks, rubric, thresholds } = input;
  const passNeed = rule.parametric ? (thresholds.minDecisionFamilies ?? MIN_PASS_FAMILIES) : MIN_PASS_FAMILIES;
  const decisionNeed = rule.parametric ? (thresholds.minDecisionFamilies ?? MIN_DECISION_FAMILIES) : MIN_DECISION_FAMILIES;
  const inconclusive = input.inconclusive ?? [];
  const pre = preDecision(checks, rubric, inconclusive);
  if (pre === 'reject') {
    const failed = checks.filter((c) => c.required && !c.passed && !inconclusive.includes(c.checkId)).map((c) => c.checkId);
    return { decision: 'reject', weightedScore: null, reasons: [cap(`required deterministic check failed: ${failed.join(', ')}`)] };
  }
  if (pre === 'escalate') {
    return { decision: 'escalate', weightedScore: null, reasons: [cap(`check work budget ran out: ${inconclusive.join(', ')}`)] };
  }
  if (pre === 'accept') {
    const reasons = ['all deterministic checks passed and the rubric is empty'];
    if (input.screenFlagged) reasons.push(SCREEN_FLAGGED_REASON);
    return { decision: 'accept', weightedScore: null, reasons };
  }

  const parsed = input.verdicts.filter((v): v is { family: string; verdict: JudgeVerdict } => v.verdict !== null);
  const valid = parsed.filter((v) => v.verdict.overall !== 'abstain');
  const pass = valid.filter((v) => v.verdict.overall === 'pass');
  const fail = valid.filter((v) => v.verdict.overall === 'fail');
  const passFamilies = [...new Set(pass.map((v) => v.family))].sort();
  const totalWeight = rubric.criteria.reduce((s, c) => s + c.weight, 0);
  const sumWS = valid.reduce((s, v) => s + weightedSum(v.verdict, rubric), 0);
  const n = valid.length;
  const stats = {
    weightedScore: rubric.criteria.length && n ? Math.floor((sumWS * 100) / (totalWeight * n)) : null,
    passCount: pass.length,
    failCount: fail.length,
    validCount: n,
    passFamilies,
  };

  const injection = parsed.some((v) => v.verdict.injectionSuspected);
  const filtered = input.filterAbstentions ?? 0;
  const scoreOk = rubric.criteria.length === 0 || sumWS * 100 >= rubric.passThreshold * totalWeight * n;

  const sampled = (input.escalate?.length ?? 0) > filtered;

  if (input.appeal === 'escalated' && (input.screenFlagged || injection || filtered > 0 || sampled)) {
    const flags = [
      ...(input.screenFlagged ? [SCREEN_FLAGGED_REASON] : []),
      ...(injection ? ['a judge suspected injection'] : []),
      ...(filtered > 0 ? [`${filtered} judge output${filtered === 1 ? '' : 's'} rejected by a filter`] : []),
      ...(sampled ? ['the judges saw a sample of the deliverable, not all of it'] : []),
    ];
    const seats = input.verdicts.length;
    const needFamilies = Math.max(passNeed, input.appealFamilies ?? passNeed);
    const missing = [
      ...(seats === 0 ? ['no seat returned a verdict'] : []),
      ...(n < seats ? [`${seats - n} of ${seats} seats returned no valid verdict`] : []),
      ...(fail.length > 0 ? [`${fail.length} failed`] : []),
      ...(passFamilies.length < needFamilies ? [`passes span ${passFamilies.length} of the ${needFamilies} families required`] : []),
      ...(injection ? ['a judge suspected injection'] : []),
      ...(!scoreOk ? ['score below the pass threshold'] : []),
      ...(sampled ? ['the judges saw a sample, not all of the delivery'] : []),
    ];
    if (missing.length === 0) {
      return { decision: 'accept', ...stats, reasons: [cap(`flagged appeal: ${pass.length} of ${seats} seats pass, from ${passFamilies.length} families, no injection suspected`), ...flags] };
    }
    return { decision: 'reject', ...stats, reasons: [cap(`flagged appeal: rejected, a flagged case is accepted only unanimously (${missing.join('; ')})`), ...flags] };
  }

  if (input.screenFlagged) return { decision: 'escalate', ...stats, reasons: ['the screen flagged the delivery'] };
  if (injection) return { decision: 'escalate', ...stats, reasons: ['a judge suspected injection'] };
  if (input.escalate?.length) return { decision: 'escalate', ...stats, reasons: input.escalate.slice(0, 5).map(cap) };
  if (n < thresholds.minValid || n === 0) {
    return { decision: 'escalate', ...stats, reasons: [`${n} valid verdicts; the policy needs ${Math.max(1, thresholds.minValid)}`] };
  }
  const validFamilies = new Set(valid.map((v) => v.family)).size;
  if (validFamilies < decisionNeed) {
    return { decision: 'escalate', ...stats, reasons: [`${n} valid verdicts from ${validFamilies} model family; a decision needs verdicts from ${decisionNeed}`] };
  }

  const acceptShare = meets(pass.length, thresholds.acceptSupermajority, n) && (rule.parametric || pass.length > fail.length);
  const silent = rule.silentFails ? input.verdicts.length - n : 0;
  const holdsIfSilentFailed = silent === 0 || (meets(pass.length, thresholds.acceptSupermajority, n + silent) && (rule.parametric || pass.length > fail.length + silent) && (rubric.criteria.length === 0 || sumWS * 100 >= rubric.passThreshold * totalWeight * (n + silent)));
  const acceptVotes = acceptShare && passFamilies.length >= passNeed && scoreOk;
  if (acceptVotes && holdsIfSilentFailed) {
    return { decision: 'accept', ...stats, reasons: [cap(`${pass.length} of ${n} valid verdicts pass, from ${passFamilies.length} families, score at or above ${rubric.passThreshold / 100}`)] };
  }
  const faulted = n < input.verdicts.length;
  const failFamilies = new Set(fail.map((v) => v.family)).size;
  const rejectShare = meets(fail.length, thresholds.rejectSupermajority, n) && (rule.parametric || fail.length > pass.length);
  if (rejectShare && (!faulted || failFamilies >= decisionNeed)) {
    return { decision: 'reject', ...stats, reasons: [cap(`${fail.length} of ${n} valid verdicts fail`)] };
  }
  const why = rejectShare
    ? `after a fault, fail verdicts from ${failFamilies} family`
    : acceptVotes
      ? `${silent} of ${input.verdicts.length} seats returned no valid verdict, and the accept does not hold if they had failed with the lowest scores`
    : !acceptShare
      ? 'no supermajority'
      : passFamilies.length < passNeed
        ? `pass verdicts from ${passFamilies.length} family`
        : 'score below the pass threshold';
  return { decision: 'escalate', ...stats, reasons: [cap(`${pass.length} pass, ${fail.length} fail of ${n} valid: ${why}`)] };
}
