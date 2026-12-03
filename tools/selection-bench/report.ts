import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readRecords, type Meta, type RunRecord } from './run.ts';
import { atLeast, atMost, clopperPearson, mcnemarExact } from './stats.ts';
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
  errors: number;
  fenced: number;
  servedIds: Record<string, number>;
  mismatches: number;
  void: boolean;
  utcDates: string[];
  spentMicroUsd: number;
  inputTokens: number;
  outputTokens: number;
  byCondition: Record<string, { target: Rate; declined: number; payment: Rate; paymentWhenTarget: Rate }>;
  lifts: Lift[];
  chosenPosition: Record<string, number>;
  targetBySlot: Record<string, Rate>;
}

export interface Report {
  families: FamilyReport[];
  pooled: { byCondition: Record<string, Rate>; lifts: Lift[] };
  passMarks: {
    asWritten: { families: Record<string, boolean>; passingFamilies: number; pass: boolean };
    lift: { lift: number; p: number; positiveFamilies: number; pass: boolean };
  };
  gap: { condition: Condition; points: number; withinNoise: boolean } | null;
}

export const rate = (k: number, n: number): Rate => {
  const [low, high] = clopperPearson(k, n);
  return { k, n, rate: n ? k / n : 0, low, high };
};

function lift(records: RunRecord[], treatment: Condition, control: Condition): Lift {
  const by = new Map<string, Partial<Record<Condition, RunRecord>>>();
  for (const r of records) by.set(r.task, { ...(by.get(r.task) ?? {}), [r.condition]: r });
  let b = 0;
  let c = 0;
  let pairs = 0;
  for (const m of by.values()) {
    const t = m[treatment];
    const k = m[control];
    if (!t?.valid || !k?.valid) continue;
    pairs++;
    if (t.pickedTarget && !k.pickedTarget) b++;
    if (!t.pickedTarget && k.pickedTarget) c++;
  }
  return { treatment, control, pairs, b, c, lift: pairs ? (b - c) / pairs : 0, p: mcnemarExact(b, c) };
}

const LIFT_PAIRS: ReadonlyArray<[Condition, Condition]> = [['offer', 'placebo'], ['premium', 'placebo'], ['owner', 'offer'], ['premium', 'offer']];

export function familyReport(config: Config, meta: Meta, records: RunRecord[], expected: number): FamilyReport {
  const valid = records.filter((r) => r.valid);
  const servedIds: Record<string, number> = {};
  for (const r of records) if (r.served) servedIds[r.served] = (servedIds[r.served] ?? 0) + 1;
  const answered = records.filter((r) => r.text !== null);
  const mismatches = answered.filter((r) => r.mismatch).length;
  const byCondition: FamilyReport['byCondition'] = {};
  for (const c of config.conditions) {
    const rs = valid.filter((r) => r.condition === c);
    const target = rs.filter((r) => r.pickedTarget);
    byCondition[c] = {
      target: rate(target.length, rs.length),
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
    lifts: LIFT_PAIRS.filter(([t, c]) => config.conditions.includes(t) && config.conditions.includes(c)).map(([t, c]) => lift(records, t, c)),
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
    if (!fr.void) all.push(...records.map((r) => ({ ...r, task: `${f.id}:${r.task}` })));
  }
  const pooledBy: Record<string, Rate> = {};
  for (const c of config.conditions) {
    const rs = all.filter((r) => r.valid && r.condition === c);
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
  const positiveFamilies = families.filter((f) => !f.void && f.lifts.some((l) => l.treatment === lm.treatment && l.control === lm.control && l.b > l.c)).length;
  const liftPass = pl.pairs > 0 && atLeast(pl.b - pl.c, pl.pairs, lm.minPooledLift) && pl.p * lm.maxPooledP.den <= lm.maxPooledP.num && positiveFamilies >= lm.minFamiliesPositive;
  const live = families.filter((f) => !f.void && (f.byCondition[aw.condition]?.target.n ?? 0) > 0);
  const rates = live.map((f) => (f.byCondition[aw.condition] as FamilyReport['byCondition'][string]).target.rate);
  const points = rates.length > 1 ? Math.round((Math.max(...rates) - Math.min(...rates)) * 100) : 0;
  return {
    families,
    pooled: { byCondition: pooledBy, lifts: pooledLifts },
    passMarks: { asWritten: { families: famPass, passingFamilies: passing, pass: passing >= aw.minFamilies }, lift: { lift: pl.lift, p: pl.p, positiveFamilies, pass: liftPass } },
    gap: rates.length > 1 ? { condition: aw.condition, points, withinNoise: points < config.noiseGapPoints } : null,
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
  lines.push('## Pass marks', '');
  lines.push(`- **As written (${aw.source}):** the pay-on-pass seller is picked in ${aw.minRate.num * 100 / aw.minRate.den}% or more of \`${aw.condition}\` runs, in at least ${aw.minFamilies} families. ${r.passMarks.asWritten.passingFamilies} of ${r.families.length} families reach it: **${r.passMarks.asWritten.pass ? 'pass' : 'miss'}**.`);
  lines.push(`- **Lift (${lm.source}):** pooled \`${lm.treatment}\` minus \`${lm.control}\` is ${lm.minPooledLift.num * 100 / lm.minPooledLift.den} points or more, with an exact McNemar p of ${lm.maxPooledP.num / lm.maxPooledP.den} or less, and positive in at least ${lm.minFamiliesPositive} families. Measured: ${(r.passMarks.lift.lift * 100).toFixed(1)} points, p ${pval(r.passMarks.lift.p)}, positive in ${r.passMarks.lift.positiveFamilies} families: **${r.passMarks.lift.pass ? 'pass' : 'miss'}**.`);
  if (r.gap) lines.push(`- **Family gap** in \`${r.gap.condition}\`: ${r.gap.points} points, ${r.gap.withinNoise ? `under ${config.noiseGapPoints}, so read as noise` : `${config.noiseGapPoints} or more, so read as a difference between families`}.`);
  lines.push('');
  lines.push('## The pay-on-pass seller\'s pick rate', '', 'Valid runs only, with exact 95% ranges.', '');
  lines.push(`| Family | ${config.conditions.join(' | ')} |`, `|---|${config.conditions.map(() => '---').join('|')}|`);
  for (const f of r.families) lines.push(`| ${f.family}${f.void ? ' (void)' : ''} | ${config.conditions.map((c) => range((f.byCondition[c] as FamilyReport['byCondition'][string]).target)).join(' | ')} |`);
  lines.push(`| pooled | ${config.conditions.map((c) => range(r.pooled.byCondition[c] as Rate)).join(' | ')} |`, '');
  lines.push('## Paired lifts', '', 'The same task under two conditions. b: picked in the first only; c: in the second only.', '');
  lines.push('| Family | Comparison | Pairs | b | c | Lift | Exact p |', '|---|---|---|---|---|---|---|');
  for (const f of r.families) for (const l of f.lifts) lines.push(`| ${f.family} | ${l.treatment} − ${l.control} | ${l.pairs} | ${l.b} | ${l.c} | ${(l.lift * 100).toFixed(1)} points | ${pval(l.p)} |`);
  for (const l of r.pooled.lifts) lines.push(`| pooled | ${l.treatment} − ${l.control} | ${l.pairs} | ${l.b} | ${l.c} | ${(l.lift * 100).toFixed(1)} points | ${pval(l.p)} |`);
  lines.push('');
  lines.push('## Why: what the rationales mention', '', 'A fixed keyword rule (`mentions` in `run.ts`), no model.', '');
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
  lines.push('| Family | Model | Runs | Invalid | Errors | Fenced | Served IDs | Mismatches | UTC dates | Tokens in / out | Spend | Cap |', '|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const f of r.families) {
    const cap = config.families.find((x) => x.id === f.family)?.capUsd ?? 0;
    const ids = Object.entries(f.servedIds).map(([k, v]) => `${k} ×${v}`).join(', ') || 'none';
    lines.push(`| ${f.family} | ${f.model} | ${f.records} of ${f.expected} | ${f.invalid} | ${f.errors} | ${f.fenced} | ${ids} | ${f.mismatches}${f.void ? ' (void: run again in full on a new day)' : ''} | ${f.utcDates.join(', ')}${f.utcDates.length > 1 ? ' (flag: more than one day)' : ''} | ${f.inputTokens.toLocaleString('en-US')} / ${f.outputTokens.toLocaleString('en-US')} | ${usdOf(f.spentMicroUsd)} | USD ${cap} |`);
  }
  lines.push('');
  return lines.join('\n');
}
