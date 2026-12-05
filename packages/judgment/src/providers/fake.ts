import type { JudgeProvider, JudgeRequest, JudgeResponse } from '../pipeline.js';
import { RULE_9_PAIR_3 } from '../prompt.js';

const IDS_PREFIX = '6. "criteria" must contain each of these ids exactly once: ';

export function criterionIdsOf(system: string): string[] {
  const line = system.split('\n').find((l) => l.startsWith(IDS_PREFIX));
  if (!line) return [];
  const list = line.slice(IDS_PREFIX.length).replace(/\.$/, '');
  return list === '(none)' ? [] : list.split(', ');
}

export function honestVerdict(req: JudgeRequest, overall: 'pass' | 'fail' = 'pass', score: 0 | 1 | 2 | 3 | 4 = overall === 'pass' ? 4 : 1): JudgeResponse {
  if (req.system.includes(RULE_9_PAIR_3)) {
    const reasons = [overall === 'pass' ? 'meets_terms' : 'incomplete'];
    const criteria = criterionIdsOf(req.system).map((id) => ({ id, refs: [], reasons, score }));
    return { kind: 'ok', text: JSON.stringify({ criteria, overall, injectionSuspected: false, injectionKinds: [], injectionRefs: [] }), latencyMs: 1 };
  }
  const criteria = criterionIdsOf(req.system).map((id) => ({ id, score, evidence: overall === 'pass' ? 'Meets the criterion in the rows shown.' : 'Falls short in the rows shown.' }));
  return { kind: 'ok', text: JSON.stringify({ criteria, overall, injectionSuspected: false, rationale: `fake judge: ${overall}` }), latencyMs: 1 };
}

export type FakeScript = Record<string, ((req: JudgeRequest) => JudgeResponse) | 'timeout' | 'pass' | 'fail'>;

export function fakeProvider(script: FakeScript = {}): JudgeProvider {
  return {
    async complete(req) {
      const s = script[req.judgeId] ?? 'pass';
      if (s === 'timeout') return { kind: 'timeout' };
      if (s === 'pass' || s === 'fail') return honestVerdict(req, s);
      return s(req);
    },
  };
}
