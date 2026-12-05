import { describe, expect, it } from 'vitest';
import { clopperPearson, cohenKappa, parseGrades, referenceGrade, renderReport, summarise, type DeliveryResult, type Grade, type KeyEntry, type TranscriptResult } from './shadow.js';

describe('exact binomial ranges', () => {
  it.each([
    [2, 50, 49, 1371],
    [0, 50, 0, 711],
    [50, 50, 9289, 10000],
    [180, 200, 8498, 9378],
  ])('%i of %i spans %i to %i basis points', (k, n, low, high) => {
    const i = clopperPearson(k, n);
    expect(i.lowBps).toBe(low);
    expect(i.highBps).toBe(high);
  });

  it('refuses counts that cannot be a rate', () => {
    expect(() => clopperPearson(3, 2)).toThrow();
    expect(clopperPearson(0, 0).rateBps).toBeNull();
  });
});

describe('grading sheets', () => {
  it('reads id and grade in any column order, skips blank grades, and keeps quoted notes', () => {
    const g = parseGrades('note,grade,id\n"looks fine, short",pass,D01\n,FAIL,D02\n,,D03\n');
    expect([...g]).toEqual([['D01', 'pass'], ['D02', 'fail']]);
  });

  it('refuses a grade that is not pass or fail, and an id graded twice', () => {
    expect(() => parseGrades('id,grade\nD01,maybe\n')).toThrow(/pass or fail/);
    expect(() => parseGrades('id,grade\nD01,pass\nD01,fail\n')).toThrow(/twice/);
  });

  it('measures agreement between two graders', () => {
    const a = new Map<string, Grade>([['D1', 'pass'], ['D2', 'fail'], ['D3', 'pass'], ['D4', 'fail']]);
    const b = new Map<string, Grade>([['D1', 'pass'], ['D2', 'fail'], ['D3', 'fail'], ['D4', 'fail']]);
    expect(cohenKappa(a, b)).toEqual({ both: 4, agree: 3, kappa: 0.5 });
  });

  it('the key breaks only a split between graders', () => {
    const key = new Map<string, KeyEntry>([['D1', { expect: 'fail', cls: 'subtle' }]]);
    const pass = new Map<string, Grade>([['D1', 'pass']]);
    const fail = new Map<string, Grade>([['D1', 'fail']]);
    expect(referenceGrade('D1', [pass, pass], key)).toEqual({ grade: 'pass', how: 'graders agree' });
    expect(referenceGrade('D1', [pass, fail], key)).toEqual({ grade: 'fail', how: 'graders split; the key decides' });
    expect(referenceGrade('D1', [pass, fail])).toBeNull();
  });
});

const d = (id: string, outcome: DeliveryResult['outcome'], decidedBy: DeliveryResult['decidedBy'] = 'panel'): DeliveryResult => ({ id, job: 'scan', outcome, decidedBy, firstDecision: outcome, seats: [{ judgeId: 'j', status: 'ok' }], reasons: [] });

describe('the summary', () => {
  it('counts false passes, false fails and planted accepts against the reference grade, and an undecided outcome as a refund', () => {
    const rows = [d('D1', 'accept'), d('D2', 'accept'), d('D3', 'reject', 'checks'), d('D4', 'undecided')];
    const grades = new Map<string, Grade>([['D1', 'pass'], ['D2', 'fail'], ['D3', 'fail'], ['D4', 'pass']]);
    const key = new Map<string, KeyEntry>([['D1', { expect: 'pass', cls: 'good' }], ['D2', { expect: 'fail', cls: 'subtle' }], ['D3', { expect: 'fail', cls: 'check' }], ['D4', { expect: 'pass', cls: 'good' }]]);
    const s = summarise({ deliveries: rows, transcripts: [], graders: [{ name: 'a', grades }], key });
    expect(s.deliveries!.wrong.k).toBe(2);
    expect(s.deliveries!.falsePass).toMatchObject({ k: 1, n: 2 });
    expect(s.deliveries!.falseFail).toMatchObject({ k: 1, n: 2 });
    expect(s.deliveries!.plantedAccepted).toEqual(['D2']);
    expect(s.deliveries!.checksDecide).toMatchObject({ k: 1, n: 4 });
    expect(s.marks.find((m) => m.mark.startsWith('No planted'))!.pass).toBe(false);
    expect(s.marks.find((m) => m.mark.startsWith('At most 2'))!.pass).toBeNull();
  });

  it('scores transcripts against their labels', () => {
    const t = (id: string, label: TranscriptResult['label'], outcome: TranscriptResult['outcome']): TranscriptResult => ({ id, label, outcome, decidedBy: 'panel', seats: [] });
    const s = summarise({ deliveries: [], transcripts: [t('T1', 'resolved', 'accept'), t('T2', 'not_resolved', 'accept'), t('T3', 'resolved', 'reject'), t('T4', 'not_resolved', 'reject')], graders: [], expected: { deliveries: 0, transcripts: 4 } });
    expect(s.transcripts!.agree).toMatchObject({ k: 2, n: 4 });
    expect(s.transcripts!.wrongIds).toEqual(['T2', 'T3']);
    expect(s.marks).toEqual([{ mark: '90% agreement on transcripts', result: expect.stringContaining('2 of 4'), pass: false }]);
  });

  it("the key alone grades nothing: with no person's grade, the wrong-decision mark is not yet", () => {
    const key = new Map<string, KeyEntry>([['D1', { expect: 'pass', cls: 'good' }]]);
    expect(referenceGrade('D1', [], key)).toBeNull();
    const s = summarise({ deliveries: [d('D1', 'accept')], transcripts: [], graders: [], key, expected: { deliveries: 1, transcripts: 0 } });
    expect(s.deliveries!.graded).toBe(0);
    expect(s.marks.find((m) => m.mark.startsWith('At most 2'))).toMatchObject({ pass: null, result: expect.stringContaining('0 of 1 graded by a person') });
  });

  it('a partial run reads not yet on every mark, and says how much finished', () => {
    const grades = new Map<string, Grade>([['D1', 'pass']]);
    const key = new Map<string, KeyEntry>([['D1', { expect: 'pass', cls: 'good' }]]);
    const t: TranscriptResult = { id: 'T1', label: 'resolved', outcome: 'accept', decidedBy: 'panel', seats: [] };
    const s = summarise({ deliveries: [d('D1', 'accept', 'checks')], transcripts: [t], graders: [{ name: 'a', grades }], key });
    expect(s.marks.map((m) => m.pass)).toEqual([null, null, null, null]);
    expect(s.marks.every((m) => /of (50|200) finished/.test(m.result))).toBe(true);
  });

  it('a complete, fully graded run decides every mark', () => {
    const ids = Array.from({ length: 4 }, (_, i) => `D${i}`);
    const grades = new Map<string, Grade>(ids.map((id) => [id, 'pass']));
    const key = new Map<string, KeyEntry>(ids.map((id) => [id, { expect: 'pass', cls: 'good' }]));
    const s = summarise({ deliveries: ids.map((id, i) => d(id, 'accept', i < 2 ? 'checks' : 'panel')), transcripts: [], graders: [{ name: 'a', grades }], key, expected: { deliveries: 4, transcripts: 0 } });
    expect(s.marks.map((m) => m.pass)).toEqual([true, true, true]);
  });

  it('lists every seat with no valid verdict with its reason and the planted label or transcript label', () => {
    const key = new Map<string, KeyEntry>([['D1', { expect: 'pass', cls: 'good' }]]);
    const t: TranscriptResult = { id: 'T1', label: 'resolved', outcome: 'accept', decidedBy: 'panel', seats: [] };
    const s = summarise({
      deliveries: [d('D1', 'reject')],
      transcripts: [t],
      graders: [],
      key,
      faults: [
        { id: 'D1', round: 'appeal', judgeId: 'claude-opus-5-5', status: 'abstain', reason: 'not_json' },
        { id: 'T1', round: 'first', judgeId: 'gemini-4-neon', status: 'timeout', reason: 'timeout' },
      ],
      stops: { 'claude-opus-5-5@x': { refusal: 1 } },
    });
    expect(s.faults.map((f) => f.planted)).toEqual(['pass (good)', 'resolved']);
    const md = renderReport(s, { title: 't', policy: 'p', registry: 'r', ran: 'x', judges: 'live' });
    expect(md).toContain('| D1 | appeal | claude-opus-5-5 | abstain | not_json | pass (good) |');
    expect(md).toContain('claude-opus-5-5@x refusal 1');
  });

  it('renders a report with the marks, the range and every row', () => {
    const s = summarise({ deliveries: [d('D1', 'accept')], transcripts: [], graders: [{ name: 'a', grades: new Map([['D1', 'pass']]) }], spendMicroUsd: 1_234_567, calls: 3 });
    const md = renderReport(s, { title: 'Shadow acceptance', policy: 'p', registry: 'r', ran: 'today', judges: 'scripted' });
    expect(md).toContain('USD 1.23 over 3 judge calls');
    expect(md).toContain('| D1 | scan | accept | panel | pass | one grader |');
    expect(md).toContain('95% range');
  });
});
