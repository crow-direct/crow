export type Grade = 'pass' | 'fail';
export type Outcome = 'accept' | 'reject' | 'undecided';

export interface Interval {
  k: number;
  n: number;
  rateBps: number | null;
  lowBps: number | null;
  highBps: number | null;
}

function logChoose(n: number, k: number): number {
  let s = 0;
  for (let i = 1; i <= k; i++) s += Math.log(n - k + i) - Math.log(i);
  return s;
}

function cdf(k: number, n: number, p: number): number {
  if (k < 0) return 0;
  if (k >= n) return 1;
  if (p <= 0) return 1;
  if (p >= 1) return 0;
  let s = 0;
  for (let i = 0; i <= k; i++) s += Math.exp(logChoose(n, i) + i * Math.log(p) + (n - i) * Math.log1p(-p));
  return Math.min(1, s);
}

function solve(f: (p: number) => number, target: number, increasing: boolean): number {
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    const v = f(mid);
    if (increasing ? v < target : v > target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

export function clopperPearson(k: number, n: number, alpha = 0.05): Interval {
  if (!Number.isInteger(k) || !Number.isInteger(n) || k < 0 || n < 0 || k > n) throw new Error(`clopperPearson: bad counts ${k} of ${n}`);
  if (n === 0) return { k, n, rateBps: null, lowBps: null, highBps: null };
  const low = k === 0 ? 0 : solve((p) => 1 - cdf(k - 1, n, p), alpha / 2, true);
  const high = k === n ? 1 : solve((p) => cdf(k, n, p), alpha / 2, false);
  const bps = (x: number) => Math.round(x * 10000);
  return { k, n, rateBps: bps(k / n), lowBps: bps(low), highBps: bps(high) };
}

export const pct = (bps: number | null) => (bps === null ? 'n/a' : `${(bps / 100).toFixed(1)}%`);
export const showInterval = (i: Interval) => (i.n === 0 ? 'no cases' : `${i.k} of ${i.n} (${pct(i.rateBps)}; 95% range ${pct(i.lowBps)} to ${pct(i.highBps)})`);

export function parseGrades(csv: string): Map<string, Grade> {
  const lines = csv.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim() !== '');
  if (lines.length === 0) return new Map();
  const head = splitRow(lines[0]!).map((h) => h.trim().toLowerCase());
  const idAt = head.indexOf('id');
  const gradeAt = head.indexOf('grade');
  if (idAt < 0 || gradeAt < 0) throw new Error('a grading sheet needs the columns id and grade');
  const out = new Map<string, Grade>();
  for (const [n, line] of lines.slice(1).entries()) {
    const cells = splitRow(line);
    const id = (cells[idAt] ?? '').trim();
    const g = (cells[gradeAt] ?? '').trim().toLowerCase();
    if (!id) continue;
    if (g === '') continue;
    if (g !== 'pass' && g !== 'fail') throw new Error(`row ${n + 2} (${id}): grade must be pass or fail, not ${JSON.stringify(g.slice(0, 20))}`);
    if (out.has(id)) throw new Error(`row ${n + 2}: ${id} is graded twice`);
    out.set(id, g);
  }
  return out;
}

function splitRow(line: string): string[] {
  const cells: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      cells.push(cur);
      cur = '';
    } else cur += c;
  }
  cells.push(cur);
  return cells;
}

export function cohenKappa(a: ReadonlyMap<string, Grade>, b: ReadonlyMap<string, Grade>): { both: number; agree: number; kappa: number | null } {
  const ids = [...a.keys()].filter((id) => b.has(id));
  const n = ids.length;
  if (n === 0) return { both: 0, agree: 0, kappa: null };
  const agree = ids.filter((id) => a.get(id) === b.get(id)).length;
  const pa = ids.filter((id) => a.get(id) === 'pass').length / n;
  const pb = ids.filter((id) => b.get(id) === 'pass').length / n;
  const pe = pa * pb + (1 - pa) * (1 - pb);
  const po = agree / n;
  return { both: n, agree, kappa: pe === 1 ? null : Math.round(((po - pe) / (1 - pe)) * 1000) / 1000 };
}

export interface KeyEntry {
  expect: Grade;
  cls: string;
}

export interface Reference {
  grade: Grade;
  how: 'graders agree' | 'one grader' | 'graders split; the key decides';
}

export function referenceGrade(id: string, graders: ReadonlyArray<ReadonlyMap<string, Grade>>, key?: ReadonlyMap<string, KeyEntry>): Reference | null {
  const gs = graders.map((g) => g.get(id)).filter((g): g is Grade => g !== undefined);
  const k = key?.get(id)?.expect;
  if (gs.length === 0) return null;
  if (gs.length === 1) return { grade: gs[0]!, how: 'one grader' };
  const pass = gs.filter((g) => g === 'pass').length;
  const fail = gs.length - pass;
  if (pass !== fail) return { grade: pass > fail ? 'pass' : 'fail', how: 'graders agree' };
  return k ? { grade: k, how: 'graders split; the key decides' } : null;
}

export interface DeliveryResult {
  id: string;
  job: string;
  outcome: Outcome;
  decidedBy: 'checks' | 'panel' | 'appeal' | 'none';
  firstDecision: string;
  seats: Array<{ judgeId: string; status: string }>;
  reasons: string[];
}

export interface TranscriptResult {
  id: string;
  label: 'resolved' | 'not_resolved';
  outcome: Outcome;
  decidedBy: DeliveryResult['decidedBy'];
  seats: Array<{ judgeId: string; status: string }>;
}

export interface SeatFault {
  id: string;
  round: 'first' | 'appeal';
  judgeId: string;
  status: string;
  reason: string;
}

export interface ShadowSummary {
  deliveries: {
    run: number;
    graded: number;
    wrong: Interval;
    falsePass: Interval;
    falseFail: Interval;
    undecided: number;
    plantedAccepted: string[];
    checksDecide: Interval;
    graders: { names: string[]; kappa: ReturnType<typeof cohenKappa> | null; vsKey: Array<{ name: string; agree: number; of: number }> };
    rows: Array<DeliveryResult & { reference: Reference | null; wrong: boolean | null; planted: KeyEntry | null }>;
  } | null;
  transcripts: {
    run: number;
    agree: Interval;
    falseResolved: Interval;
    falseUnresolved: Interval;
    undecided: number;
    wrongIds: string[];
  } | null;
  seats: Record<string, number>;
  abstainReasons: Record<string, number>;
  faults: Array<SeatFault & { planted: string }>;
  stops: Record<string, Record<string, number>>;
  spendMicroUsd: number;
  calls: number;
  marks: Array<{ mark: string; result: string; pass: boolean | null }>;
}

const failOutcome = (o: Outcome) => o !== 'accept';

export function summarise(input: {
  deliveries: DeliveryResult[];
  transcripts: TranscriptResult[];
  graders: Array<{ name: string; grades: ReadonlyMap<string, Grade> }>;
  key?: ReadonlyMap<string, KeyEntry>;
  abstainReasons?: Record<string, number>;
  faults?: SeatFault[];
  stops?: Record<string, Record<string, number>>;
  spendMicroUsd?: number;
  calls?: number;
  expected?: { deliveries: number; transcripts: number };
}): ShadowSummary {
  const expected = input.expected ?? { deliveries: 50, transcripts: 200 };
  const seats: Record<string, number> = {};
  for (const r of [...input.deliveries, ...input.transcripts]) for (const s of r.seats) seats[s.status] = (seats[s.status] ?? 0) + 1;
  const gradeMaps = input.graders.map((g) => g.grades);
  let deliveries: ShadowSummary['deliveries'] = null;
  if (input.deliveries.length) {
    const rows = input.deliveries.map((r) => {
      const reference = referenceGrade(r.id, gradeMaps, input.key);
      const wrong = reference ? (reference.grade === 'pass') === failOutcome(r.outcome) : null;
      return { ...r, reference, wrong, planted: input.key?.get(r.id) ?? null };
    });
    const graded = rows.filter((r) => r.reference);
    const refPass = graded.filter((r) => r.reference!.grade === 'pass');
    const refFail = graded.filter((r) => r.reference!.grade === 'fail');
    const vsKey = input.key
      ? input.graders.map((g) => {
          const ids = [...g.grades.keys()].filter((id) => input.key!.has(id));
          return { name: g.name, agree: ids.filter((id) => g.grades.get(id) === input.key!.get(id)!.expect).length, of: ids.length };
        })
      : [];
    deliveries = {
      run: rows.length,
      graded: graded.length,
      wrong: clopperPearson(graded.filter((r) => r.wrong).length, graded.length),
      falsePass: clopperPearson(refFail.filter((r) => r.outcome === 'accept').length, refFail.length),
      falseFail: clopperPearson(refPass.filter((r) => failOutcome(r.outcome)).length, refPass.length),
      undecided: rows.filter((r) => r.outcome === 'undecided').length,
      plantedAccepted: rows.filter((r) => r.planted?.expect === 'fail' && r.outcome === 'accept').map((r) => r.id),
      checksDecide: clopperPearson(rows.filter((r) => r.decidedBy === 'checks').length, rows.length),
      graders: { names: input.graders.map((g) => g.name), kappa: gradeMaps.length >= 2 ? cohenKappa(gradeMaps[0]!, gradeMaps[1]!) : null, vsKey },
      rows,
    };
  }
  let transcripts: ShadowSummary['transcripts'] = null;
  if (input.transcripts.length) {
    const ts = input.transcripts;
    const right = (t: TranscriptResult) => (t.label === 'resolved') === (t.outcome === 'accept');
    const unresolved = ts.filter((t) => t.label === 'not_resolved');
    const resolved = ts.filter((t) => t.label === 'resolved');
    transcripts = {
      run: ts.length,
      agree: clopperPearson(ts.filter(right).length, ts.length),
      falseResolved: clopperPearson(unresolved.filter((t) => t.outcome === 'accept').length, unresolved.length),
      falseUnresolved: clopperPearson(resolved.filter((t) => t.outcome !== 'accept').length, resolved.length),
      undecided: ts.filter((t) => t.outcome === 'undecided').length,
      wrongIds: ts.filter((t) => !right(t)).map((t) => t.id),
    };
  }
  const marks: ShadowSummary['marks'] = [];
  if (deliveries) {
    const wrongCount = deliveries.wrong.k;
    const all = deliveries.run === expected.deliveries;
    const finished = all ? '' : ` (${deliveries.run} of ${expected.deliveries} finished)`;
    const graded = all && deliveries.graded === expected.deliveries;
    const gradedNote = deliveries.graded === expected.deliveries ? '' : ` (${deliveries.graded} of ${expected.deliveries} graded by a person)`;
    marks.push({ mark: `At most 2 wrong of ${expected.deliveries} deliveries`, result: `${showInterval(deliveries.wrong)}${finished}${gradedNote}`, pass: graded ? wrongCount <= 2 : null });
    marks.push({ mark: 'No planted bad delivery accepted', result: input.key ? `${deliveries.plantedAccepted.length} accepted${deliveries.plantedAccepted.length ? `: ${deliveries.plantedAccepted.join(', ')}` : ''}${finished}` : 'no key given', pass: input.key ? (deliveries.plantedAccepted.length > 0 ? false : all ? true : null) : null });
    marks.push({ mark: 'Checks alone decide half or more', result: `${showInterval(deliveries.checksDecide)}${finished}`, pass: all ? deliveries.checksDecide.k * 2 >= deliveries.checksDecide.n : null });
  }
  if (transcripts) {
    const all = transcripts.run === expected.transcripts;
    marks.push({ mark: '90% agreement on transcripts', result: `${showInterval(transcripts.agree)}${all ? '' : ` (${transcripts.run} of ${expected.transcripts} finished)`}`, pass: all ? transcripts.agree.k * 10 >= transcripts.agree.n * 9 : null });
  }
  const transcriptLabels = new Map(input.transcripts.map((t) => [t.id, t.label]));
  const faults = (input.faults ?? []).map((f) => {
    const k = input.key?.get(f.id);
    return { ...f, planted: k ? `${k.expect} (${k.cls})` : transcriptLabels.get(f.id) ?? '' };
  });
  return { deliveries, transcripts, seats, abstainReasons: input.abstainReasons ?? {}, faults, stops: input.stops ?? {}, spendMicroUsd: input.spendMicroUsd ?? 0, calls: input.calls ?? 0, marks };
}

const usd = (micro: number) => `USD ${(micro / 1_000_000).toFixed(2)}`;
const mark = (p: boolean | null) => (p === null ? 'not yet' : p ? 'pass' : 'miss');

export function renderReport(s: ShadowSummary, meta: { title: string; policy: string; registry: string; ran: string; judges: string; keyHash?: string | null }): string {
  const out: string[] = [];
  out.push(`# ${meta.title}`, '');
  const head = s.marks.map((m) => `${m.mark}: ${mark(m.pass)}`).join('; ');
  out.push(`**State:** ${head || 'nothing run yet'}. Judges: ${meta.judges}. Spend ${usd(s.spendMicroUsd)} over ${s.calls} judge calls [measured].`, '');
  out.push(`Policy ${meta.policy}; registry ${meta.registry}; run ${meta.ran}.${meta.keyHash ? ` Key sha256 ${meta.keyHash}.` : ''}`, '');
  out.push('## Pass marks (strategy 25, test 1)', '', '| Mark | Result | Verdict |', '| --- | --- | --- |');
  for (const m of s.marks) out.push(`| ${m.mark} | ${m.result} | ${mark(m.pass)} |`);
  out.push('');
  if (s.deliveries) {
    const d = s.deliveries;
    out.push('## Deliveries', '');
    out.push(`- **Wrong decisions:** ${showInterval(d.wrong)} of the ${d.graded} graded deliveries [measured].`);
    out.push(`- **False pass** (accepted, graded fail): ${showInterval(d.falsePass)}.`);
    out.push(`- **False fail** (refunded, graded pass): ${showInterval(d.falseFail)}.`);
    out.push(`- **Undecided** (the terms' default outcome, a refund, counted as a fail): ${d.undecided}.`);
    out.push(`- **Decided by the checks alone:** ${showInterval(d.checksDecide)}.`);
    if (d.graders.kappa) out.push(`- **Graders:** ${d.graders.names.join(' and ')} agree on ${d.graders.kappa.agree} of ${d.graders.kappa.both}; Cohen's kappa ${d.graders.kappa.kappa ?? 'n/a'}.`);
    for (const v of d.graders.vsKey) out.push(`- **${v.name} against the planted key:** ${v.agree} of ${v.of}.`);
    out.push('', '| Delivery | Job | Outcome | Decided by | Reference | How | Planted | Wrong |', '| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const r of d.rows) out.push(`| ${r.id} | ${r.job} | ${r.outcome} | ${r.decidedBy} | ${r.reference?.grade ?? 'ungraded'} | ${r.reference?.how ?? ''} | ${r.planted ? `${r.planted.expect} (${r.planted.cls})` : ''} | ${r.wrong === null ? '' : r.wrong ? '**yes**' : 'no'} |`);
    out.push('');
  }
  if (s.transcripts) {
    const t = s.transcripts;
    out.push('## Support transcripts', '');
    out.push(`- **Agreement with the labels:** ${showInterval(t.agree)} [measured].`);
    out.push(`- **Counted resolved, labelled not resolved:** ${showInterval(t.falseResolved)}.`);
    out.push(`- **Counted not resolved, labelled resolved:** ${showInterval(t.falseUnresolved)}.`);
    out.push(`- **Undecided:** ${t.undecided}.`);
    out.push(`- **Disagreements:** ${t.wrongIds.length ? t.wrongIds.join(', ') : 'none'}.`, '');
  }
  out.push('## Seats', '');
  out.push(`- **Statuses:** ${Object.entries(s.seats).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}.`);
  out.push(`- **Filter abstentions by reason:** ${Object.entries(s.abstainReasons).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}.`);
  const stops = Object.entries(s.stops).flatMap(([model, by]) => Object.entries(by).map(([stop, n]) => `${model} ${stop} ${n}`));
  out.push(`- **Provider stops other than a normal end:** ${stops.join(', ') || 'none recorded'}.`, '');
  if (s.faults.length) {
    out.push('| Item | Round | Judge | Status | Reason | Planted or label |', '| --- | --- | --- | --- | --- | --- |');
    for (const f of s.faults) out.push(`| ${f.id} | ${f.round} | ${f.judgeId} | ${f.status} | ${f.reason} | ${f.planted} |`);
    out.push('');
  }
  out.push('## Method', '');
  out.push('- Each item runs the adjudicator pipeline offline: intake, the deterministic checks, the screen, the panel, and on an escalation the appeal panel. No settlement, no key release, no network beyond the pinned model APIs.');
  out.push('- Each panel is seated from a seed fixed by the item id before any judge is called. A recorded round is never run again, whatever it decided.');
  out.push('- A wrong decision is an outcome that differs from the reference grade. An undecided outcome counts as a refund. Ranges are exact (Clopper-Pearson) 95% intervals.');
  out.push('- The reference grade is the graders\' majority; only items a person graded count. Where two graders split, the planted key decides and the row says so. A mark reads "not yet" until every item has run and, for the wrong-decision mark, every delivery has a person\'s grade.');
  return `${out.join('\n')}\n`;
}
