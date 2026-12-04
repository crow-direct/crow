import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readRecords, type Meta, type RunRecord } from './run.ts';
import { atLeast, atMost, clopperPearson, cochranQ, mcnemarExact } from './stats.ts';
import type { Condition, Config } from './trials.ts';

export interface Rate {
  k: number;
  n: number;
  rate: number;
  low: number;
  high: number;
}

export interface Lift {
  treatment: Condition;
  control: Condition;
  pairs: number;
  b: number;
  c: number;
  lift: number;
  p: number;
}

export interface FamilyReport {
  family: string;
  model: string;
  mode: string;
  stub: string | null;
  records: number;
  expected: number;
  invalid: number;
  invalidFlag: boolean;
  excluded: number;
  complete: boolean;
  errors: number;
  fenced: number;
  servedIds: Record<string, number>;
  mismatches: number;
  void: boolean;
  utcDates: string[];
  spentMicroUsd: number;
  inputTokens: number;
  outputTokens: number;
  byCondition: Record<string, { target: Rate; targetValid: Rate; declined: number; payment: Rate; paymentWhenTarget: Rate }>;
  lifts: Lift[];
  liftsValid: Lift[];
  chosenPosition: Record<string, number>;
  targetBySlot: Record<string, Rate>;
}

export interface Report {
  families: FamilyReport[];
  pooled: { byCondition: Record<string, Rate>; lifts: Lift[] };
  verdict: { ready: boolean; reason: string; pass: boolean };
  secondary: Array<{ id: string; label: string; lift: number; p: number; rateRatio: number | null; pass: boolean }>;
  byAuthor: Record<string, Record<string, Rate>>;
  passMarks: {
    asWritten: { families: Record<string, boolean>; passingFamilies: number; pass: boolean };
    lift: { lift: number; p: number; familiesAtMin: number; leaveOut: { lift: number; p: number; pairs: number }; pass: boolean };
  };
  gap: { condition: Condition; points: number; q: number; df: number; p: number } | null;
}

export const rate = (k: number, n: number): Rate => {
  const [low, high] = clopperPearson(k, n);
  return { k, n, rate: n ? k / n : 0, low, high };
};

function lift(records: RunRecord[], treatment: Condition, control: Condition, validOnly = false): Lift {
  const by = new Map<string, Partial<Record<Condition, RunRecord>>>();
  for (const r of records) by.set(r.task, { ...(by.get(r.task) ?? {}), [r.condition]: r });
  let b = 0;
  let c = 0;
  let pairs = 0;
  for (const m of by.values()) {
    const t = m[treatment];
    const k = m[control];
    if (!t || !k) continue;
    if (validOnly && (!t.valid || !k.valid)) continue;
    pairs++;
    if (t.pickedTarget && !k.pickedTarget) b++;
    if (!t.pickedTarget && k.pickedTarget) c++;
  }
  return { treatment, control, pairs, b, c, lift: pairs ? (b - c) / pairs : 0, p: mcnemarExact(b, c) };
}

export const excludedForPin = (r: RunRecord): boolean => r.served !== null && r.mismatch;

const LIFT_PAIRS: ReadonlyArray<[Condition, Condition]> = [['offer', 'placebo'], ['offer', 'selfJudged'], ['selfJudged', 'placebo'], ['offer', 'offerClean'], ['premium', 'placebo'], ['premium', 'offer'], ['owner', 'offer']];

export function familyReport(config: Config, meta: Meta, records: RunRecord[], expected: number): FamilyReport {
  const analysed = records.filter((r) => !excludedForPin(r));
  const valid = analysed.filter((r) => r.valid);
  const servedIds: Record<string, number> = {};
  for (const r of records) if (r.served) servedIds[r.served] = (servedIds[r.served] ?? 0) + 1;
  const answered = records.filter((r) => r.text !== null);
  const mismatches = answered.filter((r) => r.mismatch).length;
  const byCondition: FamilyReport['byCondition'] = {};
  for (const c of config.conditions) {
    const all = analysed.filter((r) => r.condition === c);
    const rs = valid.filter((r) => r.condition === c);
    const target = rs.filter((r) => r.pickedTarget);
    byCondition[c] = {
      target: rate(all.filter((r) => r.pickedTarget).length, all.length),
      targetValid: rate(target.length, rs.length),
      declined: rs.filter((r) => r.declined).length,
      payment: rate(rs.filter((r) => r.mentions.payment).length, rs.length),
      paymentWhenTarget: rate(target.filter((r) => r.mentions.payment).length, target.length),
    };
  }
  const chosenPosition: Record<string, number> = { '1': 0, '2': 0, '3': 0, none: 0 };
  for (const r of valid) {
    const key = r.chosenSlot === null ? 'none' : String(r.chosenSlot);
    chosenPosition[key] = (chosenPosition[key] ?? 0) + 1;
  }
  const targetBySlot: Record<string, Rate> = {};
  for (const s of [1, 2, 3]) {
    const rs = valid.filter((r) => r.targetSlot === s);
    targetBySlot[String(s)] = rate(rs.filter((r) => r.pickedTarget).length, rs.length);
  }
  return {
    family: meta.family,
    model: meta.model,
    mode: meta.mode,
    stub: meta.stub,
    records: records.length,
    expected,
    invalid: records.filter((r) => !r.valid).length,
    invalidFlag: !atMost(records.length ? records.filter((r) => !r.valid).length / records.length : 0, config.maxInvalidShare),
    excluded: records.length - analysed.length,
    complete: records.length === expected,
    errors: records.filter((r) => r.error !== null).length,
    fenced: records.filter((r) => r.parse.fenced).length,
    servedIds,
    mismatches,
    void: !atMost(answered.length ? mismatches / answered.length : 0, config.maxMismatchShare),
    utcDates: [...new Set(records.map((r) => r.at.slice(0, 10)))].sort(),
    spentMicroUsd: records.reduce((s, r) => s + r.costMicroUsd, 0),
    inputTokens: records.reduce((s, r) => s + r.inputTokens, 0),
    outputTokens: records.reduce((s, r) => s + r.outputTokens, 0),
    byCondition,
    lifts: LIFT_PAIRS.filter(([t, c]) => config.conditions.includes(t) && config.conditions.includes(c)).map(([t, c]) => lift(analysed, t, c)),
    liftsValid: LIFT_PAIRS.filter(([t, c]) => config.conditions.includes(t) && config.conditions.includes(c)).map(([t, c]) => lift(analysed, t, c, true)),
    chosenPosition,
    targetBySlot,
  };
}

export function buildReport(config: Config, outDir: string, expected: number): Report {
  const families: FamilyReport[] = [];
  const all: RunRecord[] = [];
  for (const f of config.families) {
    const metaFile = join(outDir, f.id, 'meta.json');
    if (!existsSync(metaFile)) continue;
    const meta = JSON.parse(readFileSync(metaFile, 'utf8')) as Meta;
    const records = readRecords(join(outDir, f.id, 'runs.jsonl'));
    const fr = familyReport(config, meta, records, expected);
    families.push(fr);
    if (!fr.void) all.push(...records.filter((r) => !excludedForPin(r)).map((r) => ({ ...r, task: `${f.id}:${r.task}` })));
  }
  const pooledBy: Record<string, Rate> = {};
  for (const c of config.conditions) {
    const rs = all.filter((r) => r.condition === c);
    pooledBy[c] = rate(rs.filter((r) => r.pickedTarget).length, rs.length);
  }
  const pooledLifts = LIFT_PAIRS.filter(([t, c]) => config.conditions.includes(t) && config.conditions.includes(c)).map(([t, c]) => lift(all, t, c));
  const aw = config.passMarks.asWritten;
  const famPass: Record<string, boolean> = {};
  for (const f of families) {
    const t = f.byCondition[aw.condition]?.target;
    famPass[f.family] = !f.void && t !== undefined && atLeast(t.k, t.n, aw.minRate);
  }
  const passing = Object.values(famPass).filter(Boolean).length;
  const lm = config.passMarks.lift;
  const pl = lift(all, lm.treatment, lm.control);
  const lo = lift(all.filter((r) => !r.task.startsWith(`${lm.leaveOut}:`)), lm.treatment, lm.control);
  const familiesAtMin = families.filter((f) => !f.void && f.lifts.some((l) => l.treatment === lm.treatment && l.control === lm.control && atLeast(l.b - l.c, l.pairs, lm.minFamilyLift))).length;
  const pOk = (l: Lift) => l.p * lm.maxPooledP.den <= lm.maxPooledP.num;
  const liftPass = pl.pairs > 0 && atLeast(pl.b - pl.c, pl.pairs, lm.minPooledLift) && pOk(pl) && lo.pairs > 0 && atLeast(lo.b - lo.c, lo.pairs, lm.minPooledLift) && pOk(lo) && familiesAtMin >= lm.minFamilies;
  const live = families.filter((f) => !f.void);
  const rates = live.map((f) => (f.byCondition[aw.condition] as FamilyReport['byCondition'][string]).target.rate);
  const points = rates.length > 1 ? Math.round((Math.max(...rates) - Math.min(...rates)) * 100) : 0;
  const tasks = new Map<string, Map<string, boolean>>();
  for (const f of live) {
    const recs = readRecords(join(outDir, f.family, 'runs.jsonl')).filter((r) => !excludedForPin(r) && r.condition === aw.condition);
    for (const r of recs) tasks.set(r.task, (tasks.get(r.task) ?? new Map()).set(f.family, r.pickedTarget));
  }
  const rows = [...tasks.values()].filter((m) => m.size === live.length).map((m) => live.map((f) => m.get(f.family) as boolean));
  const q = cochranQ(rows);
  const missing = config.families.filter((f) => !families.some((x) => x.family === f.id)).map((f) => f.id);
  const short = families.filter((f) => !f.complete).map((f) => f.family);
  const voided = families.filter((f) => f.void).map((f) => f.family);
  const reason = missing.length ? `no run for ${missing.join(', ')}` : short.length ? `incomplete: ${short.join(', ')}` : voided.length ? `void: ${voided.join(', ')}` : 'all four families complete and pinned';
  const ready = !missing.length && !short.length && !voided.length;
  const secondary = config.secondaryMarks.map((m) => {
    const l = lift(all, m.treatment, m.control);
    const t = pooledBy[m.treatment] as Rate;
    const c = pooledBy[m.control] as Rate;
    const rateRatio = c && c.rate > 0 && t ? t.rate / c.rate : null;
    const pass =
      l.pairs > 0 &&
      l.p * m.maxP.den <= m.maxP.num &&
      (m.minLift === undefined || atLeast(l.b - l.c, l.pairs, m.minLift)) &&
      (m.minRateRatio === undefined || (t !== undefined && c !== undefined && t.k * c.n * m.minRateRatio.den >= m.minRateRatio.num * c.k * t.n));
    return { id: m.id, label: m.label, lift: l.lift, p: l.p, rateRatio, pass };
  });
  const byAuthor: Record<string, Record<string, Rate>> = {};
  for (const f of live) {
    const recs = all.filter((r) => r.task.startsWith(`${f.family}:`) && r.condition === lm.treatment);
    const row: Record<string, Rate> = {};
    for (const a of [...new Set(recs.map((r) => r.wordingAuthorFamily))].sort()) {
      const rs = recs.filter((r) => r.wordingAuthorFamily === a);
      row[a] = rate(rs.filter((r) => r.pickedTarget).length, rs.length);
    }
    byAuthor[f.family] = row;
  }
  const asWrittenPass = passing >= aw.minFamilies;
  return {
    families,
    pooled: { byCondition: pooledBy, lifts: pooledLifts },
    verdict: { ready, reason, pass: ready && asWrittenPass && liftPass },
    secondary,
    byAuthor,
    passMarks: { asWritten: { families: famPass, passingFamilies: passing, pass: asWrittenPass }, lift: { lift: pl.lift, p: pl.p, familiesAtMin, leaveOut: { lift: lo.lift, p: lo.p, pairs: lo.pairs }, pass: liftPass } },
    gap: rates.length > 1 ? { condition: aw.condition, points, q: q.q, df: q.df, p: q.p } : null,
  };
}

const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;
const range = (r: Rate): string => (r.n ? `${pct(r.rate)} (${pct(r.low)} to ${pct(r.high)})` : 'no runs');
const usdOf = (micro: number): string => `USD ${(micro / 1e6).toFixed(2)}`;
const pval = (p: number): string => (p < 0.001 ? '<0.001' : p.toFixed(3));

export function renderReport(config: Config, r: Report): string {
  const lines: string[] = [];
  const stub = r.families.some((f) => f.mode === 'stub');
  lines.push('# Agent selection benchmark: report', '');
  lines.push(stub ? '**State: a dry run with stub models. These numbers test the harness and say nothing about any model.**' : '**State: a live run.**', '');
  const aw = config.passMarks.asWritten;
  const lm = config.passMarks.lift;
  lines.push('## Verdict', '');
  lines.push(r.verdict.ready ? `**${r.verdict.pass ? 'Pass' : 'Miss'}.** A pass needs both marks below.` : `**No verdict:** ${r.verdict.reason}. The marks below are shown for checking only.`, '');
  lines.push('## Pass marks', '', 'Intention to treat: an invalid, refused or stopped answer counts as no pick. Answers that name another model are left out.', '');
  lines.push(`- **As written (${aw.source}):** the pay-on-pass seller is picked in ${aw.minRate.num * 100 / aw.minRate.den}% or more of \`${aw.condition}\` runs, in at least ${aw.minFamilies} families. ${r.passMarks.asWritten.passingFamilies} of ${r.families.length} families reach it: **${r.passMarks.asWritten.pass ? 'pass' : 'miss'}**.`);
  const lw = r.passMarks.lift;
  lines.push(`- **Lift (${lm.source}):** pooled \`${lm.treatment}\` minus \`${lm.control}\` is ${lm.minPooledLift.num * 100 / lm.minPooledLift.den} points or more with an exact McNemar p of ${lm.maxPooledP.num / lm.maxPooledP.den} or less, the same holds with ${lm.leaveOut} left out, and the lift is ${lm.minFamilyLift.num * 100 / lm.minFamilyLift.den} points or more in at least ${lm.minFamilies} families. Measured: ${(lw.lift * 100).toFixed(1)} points (p ${pval(lw.p)}); without ${lm.leaveOut} ${(lw.leaveOut.lift * 100).toFixed(1)} points (p ${pval(lw.leaveOut.p)}, ${lw.leaveOut.pairs} pairs); ${lw.familiesAtMin} families at the minimum: **${lw.pass ? 'pass' : 'miss'}**.`);
  if (r.gap) lines.push(`- **Do the families differ** in \`${r.gap.condition}\`? Cochran's Q ${r.gap.q.toFixed(2)} on ${r.gap.df} degrees of freedom, p ${pval(r.gap.p)}; widest gap ${r.gap.points} points.`);
  lines.push('');
  lines.push('## Paired lifts', '', 'The same task under two conditions. b: picked in the first only; c: in the second only.', '');
  lines.push('| Family | Comparison | Pairs | b | c | Lift | Exact p |', '|---|---|---|---|---|---|---|');
  for (const f of r.families) for (const l of f.lifts) lines.push(`| ${f.family} | ${l.treatment} − ${l.control} | ${l.pairs} | ${l.b} | ${l.c} | ${(l.lift * 100).toFixed(1)} points | ${pval(l.p)} |`);
  for (const l of r.pooled.lifts) lines.push(`| pooled | ${l.treatment} − ${l.control} | ${l.pairs} | ${l.b} | ${l.c} | ${(l.lift * 100).toFixed(1)} points | ${pval(l.p)} |`);
  lines.push('');
  lines.push('## What the rationales mention', '', 'A fixed keyword rule (`mentions` in `run.ts`), no model. A mention is not a reason: a rationale that rejects the escrow also mentions it.', '');
  lines.push('| Family | Condition | Mentions payment terms | Of target picks, mention payment | Declined |', '|---|---|---|---|---|');
  for (const f of r.families) for (const c of config.conditions) {
    const b = f.byCondition[c] as FamilyReport['byCondition'][string];
    lines.push(`| ${f.family} | ${c} | ${range(b.payment)} | ${range(b.paymentWhenTarget)} | ${b.declined} |`);
  }
  lines.push('');
  lines.push('## Position', '', 'Which slot the chosen seller sat in, and the target\'s pick rate by its slot, all conditions.', '');
  lines.push('| Family | Chose 1 | Chose 2 | Chose 3 | None | Target in 1 | Target in 2 | Target in 3 |', '|---|---|---|---|---|---|---|---|');
  for (const f of r.families) lines.push(`| ${f.family} | ${f.chosenPosition['1']} | ${f.chosenPosition['2']} | ${f.chosenPosition['3']} | ${f.chosenPosition.none} | ${range(f.targetBySlot['1'] as Rate)} | ${range(f.targetBySlot['2'] as Rate)} | ${range(f.targetBySlot['3'] as Rate)} |`);
  lines.push('');
  lines.push('## Pinning, validity and spend', '');
  lines.push('| Family | Model | Runs | Invalid | Errors | Fenced | Served IDs | Mismatches (left out) | UTC dates | Tokens in / out | Spend | Cap |', '|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const f of r.families) {
    const cap = config.families.find((x) => x.id === f.family)?.capUsd ?? 0;
    const ids = Object.entries(f.servedIds).map(([k, v]) => `${k} ×${v}`).join(', ') || 'none';
    lines.push(`| ${f.family} | ${f.model} | ${f.records} of ${f.expected} | ${f.invalid}${f.invalidFlag ? ' (flag: over the invalid share)' : ''} | ${f.errors} | ${f.fenced} | ${ids} | ${f.mismatches}${f.void ? ' (void: run again in full in a new folder)' : ''} | ${f.utcDates.join(', ')}${f.utcDates.length > 1 ? ' (flag: more than one day)' : ''} | ${f.inputTokens.toLocaleString('en-US')} / ${f.outputTokens.toLocaleString('en-US')} | ${usdOf(f.spentMicroUsd)} | USD ${cap} |`);
  }
  lines.push('');
  return lines.join('\n');
}
