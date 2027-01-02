import type { JudgeVerdict } from '@holdback/core';
import { describe, expect, it } from 'vitest';
import { criterion } from './_helpers.js';
import { aggregate, aggregateByParameters, aggregateByScore, aggregateSilentFails, signedOutcome, type AggregateInput, type PanelVerdict } from './aggregate.js';
import * as agg3 from './kept/agg-3.js';
import * as agg4 from './kept/agg-4.js';
import { KEPT } from './kept.js';

const FULL = process.env['AUDIT_FULL'] === '1';
const RUB = { criteria: [criterion('c', 1)], passThreshold: 300 };
type Score = 0 | 2 | 3 | 4;
type S = 'silent' | 'filtered' | 'abstain' | 'abstainInj' | `${'p' | 'f'}${Score}${'' | 'i'}`;
const ALL: S[] = ['silent', 'filtered', 'abstain', 'abstainInj', 'p0', 'p2', 'p3', 'p4', 'f0', 'f2', 'f3', 'f4', 'p4i', 'f0i', 'p3i', 'f4i'];
const FIVE: S[] = FULL ? ['silent', 'filtered', 'abstain', 'p0', 'p3', 'p4', 'f0', 'f2', 'f4', 'p4i'] : ['silent', 'filtered', 'abstain', 'p4', 'f0', 'p4i'];
const WALK_MS = FULL ? 600_000 : 30_000;
const SPACE = `every pattern of ${ALL.length} states over 3 seats and of ${FIVE.length} states over 5 seats${FULL ? '' : '; AUDIT_FULL=1 walks 10 states over 5 seats'}`;
const verdictOf = (s: S): JudgeVerdict | null => {
  if (s === 'silent' || s === 'filtered') return null;
  if (s === 'abstain' || s === 'abstainInj') return { criteria: [{ id: 'c', score: 0, evidence: '' }], overall: 'abstain', injectionSuspected: s === 'abstainInj', rationale: '' };
  return { criteria: [{ id: 'c', score: Number(s[1]) as Score, evidence: '' }], overall: s[0] === 'p' ? 'pass' : 'fail', injectionSuspected: s.endsWith('i'), rationale: '' };
};
type Decision = 'accept' | 'reject' | 'escalate';
const AGGS: Array<[string, (i: AggregateInput) => { decision: Decision }, boolean]> = [
  ['agg-3', agg3.aggregate, false],
  ['agg-4', agg4.aggregate, false],
  ['agg-5 and agg-6', aggregate, false],
  ['agg-7', aggregateByScore, true],
  ['agg-8', aggregateSilentFails, true],
  ['agg-9 and agg-10', aggregateByParameters, true],
];
const SHARE = { acceptSupermajority: { numerator: 2, denominator: 3 }, rejectSupermajority: { numerator: 2, denominator: 3 } };
const FIRST = { ...SHARE, minValid: 2 };
const APPEAL = { ...SHARE, minValid: 4 };
type Role = 'first' | 'escalated';
function decide(f: (i: AggregateInput) => { decision: Decision }, fams: readonly string[], states: readonly S[], role: Role, appealFamilies = 2): Decision {
  const filtered = states.filter((s) => s === 'filtered').length;
  const verdicts: PanelVerdict[] = states.map((s, i) => ({ family: fams[i]!, verdict: verdictOf(s) }));
  return f({
    checks: [],
    rubric: RUB,
    screenFlagged: false,
    verdicts,
    thresholds: role === 'first' ? FIRST : APPEAL,
    filterAbstentions: filtered,
    escalate: Array.from({ length: filtered }, (_, k) => `judge ${k} output rejected by a filter (schema)`),
    ...(role === 'escalated' ? { appeal: 'escalated' as const, appealFamilies } : {}),
  }).decision;
}
function* tuples(n: number, states: readonly S[]): Generator<S[]> {
  const idx = new Array<number>(n).fill(0);
  for (;;) {
    yield idx.map((i) => states[i]!);
    let k = 0;
    while (k < n && ++idx[k]! === states.length) idx[k++] = 0;
    if (k === n) return;
  }
}
const votesPass = (s: S, byScore: boolean) => (s === 'silent' || s === 'filtered' || s.startsWith('abstain') ? false : byScore ? Number(s[1]) >= 3 : s[0] === 'p');
const RANK: Record<Decision, number> = { reject: 0, escalate: 1, accept: 2 };
const BETTER: Partial<Record<S, S[]>> = { f0: ['f2', 'p0', 'p4'], f2: ['f3', 'p2', 'p4'], f3: ['f4', 'p3'], f4: ['p4'], p0: ['p2', 'p4'], p2: ['p3'], p3: ['p4'] };
const PANELS: Array<[Role, string[], readonly S[]]> = [
  ['first', ['a', 'a', 'b'], ALL],
  ['first', ['a', 'b', 'c'], ALL],
  ['escalated', ['a', 'a', 'b', 'b', 'c'], FIVE],
  ['escalated', ['a', 'a', 'a', 'b', 'b'], FIVE],
];

describe('the kept table carries exactly the aggregation versions this file walks', () => {
  it('holds: agg-3 to agg-10, eight versions over six decision rules', () => {
    expect([...KEPT.aggregations.keys()]).toEqual(['agg-3', 'agg-4', 'agg-5', 'agg-6', 'agg-7', 'agg-8', 'agg-9', 'agg-10']);
  });
});

describe.each(AGGS)(`%s at the default numbers (2/3 shares, minValid 2 at first instance and 4 at the appeal; ${SPACE})`, (_name, f, byScore) => {
  it.each(PANELS)('holds: no accept without pass votes from two families (%s, families %j, every seat pattern)', (role, fams, states) => {
    let accepts = 0;
    for (const t of tuples(fams.length, states)) {
      if (decide(f, fams, t, role) !== 'accept') continue;
      accepts++;
      const families = new Set(t.flatMap((s, i) => (votesPass(s, byScore) ? [fams[i]!] : [])));
      expect(families.size, t.join(',')).toBeGreaterThanOrEqual(2);
    }
    expect(accepts).toBeGreaterThan(0);
  }, WALK_MS);

  it.each(PANELS)('holds: no accept while any seat suspects injection or was voided by a filter (%s, families %j)', (role, fams, states) => {
    for (const t of tuples(fams.length, states)) {
      if (!t.some((s) => s === 'filtered' || s.endsWith('i') || s === 'abstainInj')) continue;
      expect(decide(f, fams, t, role), t.join(',')).not.toBe('accept');
    }
  }, WALK_MS);

  it.each(PANELS)('holds: raising one valid seat (fail to pass, or a higher score) never lowers the decision (%s, families %j)', (role, fams, states) => {
    for (const t of tuples(fams.length, states)) {
      const d = decide(f, fams, t, role);
      for (let i = 0; i < t.length; i++) {
        for (const u of BETTER[t[i]!] ?? []) {
          const t2 = [...t];
          t2[i] = u;
          expect(RANK[decide(f, fams, t2, role)], `${t.join(',')} then seat ${i} = ${u}`).toBeGreaterThanOrEqual(RANK[d]);
        }
      }
    }
  }, WALK_MS);

  it.each(PANELS)('holds: one more seat that returns nothing never turns a reject or an escalation into an accept (%s, families %j)', (role, fams, states) => {
    for (const t of tuples(fams.length, states)) {
      if (decide(f, fams, t, role) === 'accept') continue;
      for (const fam of new Set(fams)) expect(decide(f, [...fams, fam], [...t, 'silent'], role), t.join(',')).not.toBe('accept');
    }
  }, WALK_MS);

  it.each([[['a', 'a', 'b']], [['a', 'b', 'c']]])('holds: at first instance one seat alone never turns a unanimous accept into a reject, nor a unanimous reject into an accept (families %j)', (fams) => {
    for (let i = 0; i < 3; i++) {
      const fromPass = new Set<Decision>();
      const fromFail = new Set<Decision>();
      for (const s of ALL) {
        const pass: S[] = ['p4', 'p4', 'p4'];
        const fail: S[] = ['f0', 'f0', 'f0'];
        pass[i] = s;
        fail[i] = s;
        fromPass.add(decide(f, fams, pass, 'first'));
        fromFail.add(decide(f, fams, fail, 'first'));
      }
      expect([...fromPass].sort()).toEqual(['accept', 'escalate']);
      expect([...fromFail].sort()).toEqual(['escalate', 'reject']);
    }
  });

  it('holds (design limit, D27a and D27b in judgment-and-defenses.md "The appeal decides a flagged case"): at the appeal after an escalation one seat alone turns a unanimous accept into a reject', () => {
    const fams = ['a', 'a', 'b', 'b', 'c'];
    for (let i = 0; i < 5; i++) {
      for (const veto of ['p4i', 'filtered', 'abstainInj'] as S[]) {
        const t: S[] = ['p4', 'p4', 'p4', 'p4', 'p4'];
        expect(decide(f, fams, t, 'escalated')).toBe('accept');
        t[i] = veto;
        expect(decide(f, fams, t, 'escalated')).toBe('reject');
      }
      const t: S[] = ['f0', 'f0', 'f0', 'f0', 'f0'];
      for (const s of ALL) {
        t[i] = s;
        expect(decide(f, fams, t, 'escalated')).toBe('reject');
      }
    }
  });

  it('holds (design limit, judgment-and-defenses.md "No decision rests on one model family after a judge fault"): one family holding two of three seats rejects alone when every seat answers, and never accepts alone', () => {
    const fams = ['a', 'a', 'b'];
    expect(decide(f, fams, ['f0', 'f0', 'p4'], 'first')).toBe('reject');
    for (const b of ALL) {
      const d = decide(f, fams, ['p4', 'p4', b], 'first');
      if (!votesPass(b, byScore) || b.endsWith('i')) expect(d, b).toBe('escalate');
      else expect(['accept', 'escalate'], b).toContain(d);
    }
    expect(decide(f, fams, ['p4', 'p4', 'p4'], 'first')).toBe('accept');
  });
});

describe('a seat that answers pass can lower the decision below what its silence gives', () => {
  const fams = ['a', 'a', 'b'];
  it('holds for agg-3: two fails from one family reject whether the third seat is silent or passes', () => {
    expect(decide(agg3.aggregate, fams, ['f0', 'f0', 'silent'], 'first')).toBe('reject');
    expect(decide(agg3.aggregate, fams, ['f0', 'f0', 'p4'], 'first')).toBe('reject');
  });
  it.fails.each(AGGS.slice(1))('open VJ-13: %s: a third seat that changes from no answer to a pass never lowers the decision', (_n, f) => {
    const silent = decide(f, fams, ['f0', 'f0', 'silent'], 'first');
    const passes = decide(f, fams, ['f0', 'f0', 'p4'], 'first');
    expect([silent, passes]).toEqual(['escalate', 'reject']);
    expect(RANK[passes]).toBeGreaterThanOrEqual(RANK[silent]);
  });
});

describe('the appeal reads the same accept share as the first instance', () => {
  it('holds: under the default policy numbers (one 2/3 share for both roles) three passes of four valid seats accept at an unflagged appeal up to agg-7; agg-8 counts the silent seat as a fail and escalates', () => {
    const fams = ['a', 'a', 'b', 'b', 'c'];
    expect(decide(agg3.aggregate, fams, ['p4', 'p4', 'p4', 'f4', 'silent'], 'escalated')).toBe('accept');
    expect(decide(agg4.aggregate, fams, ['p4', 'p4', 'p4', 'f4', 'silent'], 'escalated')).toBe('accept');
    expect(decide(aggregate, fams, ['p4', 'p4', 'p4', 'f4', 'silent'], 'escalated')).toBe('accept');
    expect(decide(aggregateByScore, fams, ['p4', 'p4', 'p4', 'f0', 'silent'], 'escalated')).toBe('accept');
    expect(decide(aggregateSilentFails, fams, ['p4', 'p4', 'p4', 'f0', 'silent'], 'escalated')).toBe('escalate');
    expect(decide(aggregateByParameters, fams, ['p4', 'p4', 'p4', 'f0', 'silent'], 'escalated')).toBe('escalate');
  });
  it('holds: an appeal that escalates signs no decision after an escalation, so the default outcome (a refund) applies', () => {
    for (const impl of KEPT.aggregations.values()) expect(impl.signedOutcome('escalate', { appeal: true })).toBeNull();
    expect(signedOutcome('escalate', { appeal: false })).toBe('escalate');
  });
});

describe('the rule the default binds (agg-10) beside agg-7 and agg-8 at the default numbers', () => {
  it.each(PANELS)('holds: agg-9 and agg-10 decide every seat pattern as agg-8 does, and differ from agg-7 only where agg-7 accepts beside a seat with no valid verdict, where they escalate (%s, families %j)', (role, fams, states) => {
    let moved = 0;
    for (const t of tuples(fams.length, states)) {
      const ten = decide(aggregateByParameters, fams, t, role);
      expect(ten, t.join(',')).toBe(decide(aggregateSilentFails, fams, t, role));
      const seven = decide(aggregateByScore, fams, t, role);
      if (ten === seven) continue;
      moved++;
      expect([seven, ten], t.join(',')).toEqual(['accept', 'escalate']);
      expect(t.some((s) => s === 'silent' || s === 'abstain'), t.join(',')).toBe(true);
    }
    expect(moved).toBeGreaterThan(0);
  }, WALK_MS);
});

describe('arithmetic at the largest terms the rubric allows', () => {
  it('holds: 12 criteria of weight 10000 at threshold 400 over 1000 seats stay exact integers', () => {
    const criteria = Array.from({ length: 12 }, (_, k) => criterion(`c${k}`, 10_000));
    const seat = (score: 0 | 4, last: 0 | 3 | 4): PanelVerdict => ({ family: score === 4 ? 'a' : 'b', verdict: { criteria: criteria.map((c, k) => ({ id: c.id, score: k === 11 ? last : score, evidence: '' })), overall: 'pass', injectionSuspected: false, rationale: '' } });
    const thresholds = { ...SHARE, minValid: 2 };
    const all4 = Array.from({ length: 1000 }, (_, k) => ({ ...seat(4, 4), family: k % 2 ? 'a' : 'b' }));
    const oneShort = [...all4.slice(1), { ...seat(4, 3), family: 'b' }];
    for (const [, f] of AGGS) {
      const top = f({ checks: [], rubric: { criteria, passThreshold: 400 }, screenFlagged: false, verdicts: all4, thresholds });
      const short = f({ checks: [], rubric: { criteria, passThreshold: 400 }, screenFlagged: false, verdicts: oneShort, thresholds });
      expect(top.decision).toBe('accept');
      expect(short.decision).not.toBe('accept');
    }
    const sum = 1000 * 12 * 10_000 * 4 * 100;
    expect(Number.isSafeInteger(sum)).toBe(true);
    expect(Number.isSafeInteger(400 * 12 * 10_000 * 1000)).toBe(true);
  });
});
