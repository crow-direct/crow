import type { CodedRecordVerdict, JudgeVerdict, SealedProseVerdict } from '@holdback/core';
import type { PromptView, VerdictView } from './types.js';
import { plain } from '@holdback/testkit';

export const DATA_LINES_SHOWN = 9;

const BEGIN = /^<<<BEGIN UNTRUSTED DATA ([0-9a-f]+)>>>$/;

export function judgePromptView(system: string, user: string): PromptView {
  const lines = user.split(/\r\n|\n/);
  const begin = lines.findIndex((l) => BEGIN.test(l));
  const nonce = begin >= 0 ? BEGIN.exec(lines[begin]!)![1] : undefined;
  const end = nonce === undefined ? -1 : lines.lastIndexOf(`<<<END UNTRUSTED DATA ${nonce}>>>`);
  const headEnd = begin >= 0 ? begin + 1 + DATA_LINES_SHOWN : 30;
  const tailStart = end > 0 ? end - 1 : lines.length;
  const omitted = tailStart - headEnd;
  const [head, tail] = omitted > 0 ? [lines.slice(0, headEnd), lines.slice(tailStart)] : [lines, []];
  return {
    system: system.split(/\r\n|\n/).map(plain),
    user: { head: head.map(plain), omitted: Math.max(0, omitted), tail: tail.map(plain), lines: lines.length },
  };
}

export function verdictView(v: JudgeVerdict | CodedRecordVerdict | SealedProseVerdict): VerdictView {
  if ('format' in v && v.format === 'prose-sealed-1') {
    return { overall: v.overall, criteria: v.criteria.map((c) => ({ id: plain(c.id), score: c.score, evidence: '' })), injectionSuspected: v.injectionSuspected, rationale: '' };
  }
  if ('format' in v) {
    return {
      overall: v.overall,
      criteria: v.criteria.map((c) => ({ id: plain(c.id), score: c.score, evidence: c.reasons.join(', ') })),
      injectionSuspected: v.injectionSuspected,
      ...(v.injectionKinds.length ? { injectionEvidence: v.injectionKinds.join(', ') } : {}),
      rationale: '',
    };
  }
  return {
    overall: v.overall,
    criteria: v.criteria.map((c) => ({ id: plain(c.id), score: c.score, evidence: plain(c.evidence) })),
    injectionSuspected: v.injectionSuspected,
    ...(v.injectionEvidence === undefined ? {} : { injectionEvidence: plain(v.injectionEvidence) }),
    rationale: plain(v.rationale),
  };
}
