import { plain } from '../../examples/goal-kit.ts';
import type { SignedVerdictFile } from '../../examples/signed-verdict.ts';

export const WORDS = { accept: 'ACCEPTED', reject: 'REJECTED', inconclusive: 'NOT SETTLED' } as const;
export const MEANS = {
  accept: 'the work meets the signed terms',
  reject: 'the work does not meet the signed terms',
  inconclusive: 'the judges did not agree enough to decide, and there is no appeal',
} as const;
const REASON: Record<string, string> = { meets_terms: 'meets the terms' };

export const mark = (n: number) => `${Math.floor(n / 100)}.${String(n % 100).padStart(2, '0')} of 4`;
export const short = (address: string) => `${address.slice(0, 8)}...${address.slice(-4)}`;

export function wrap(text: string, max = 4000, width = 92): string[] {
  const out: string[] = [];
  let line = '';
  for (const word of (max === Infinity ? text : plain(text, max)).split(/\s+/).filter(Boolean)) {
    if (line && line.length + word.length + 1 > width) {
      out.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  return line ? [...out, line] : out;
}
export const row = (name: string, text: string, max?: number): string[] => wrap(text, max).map((l, i) => `   ${(i ? '' : name).padEnd(13)}${l}`);

const STATUS: Record<string, string> = { timeout: 'did not answer in time', error: 'could not be reached', abstain: 'gave no usable answer' };

export function judgeLines(f: Pick<SignedVerdictFile, 'record' | 'terms'>): string[] {
  const { panel, deterministic, aggregate } = f.record;
  const names = 'acceptance' in f.terms ? f.terms.acceptance.deterministicChecks : [];
  const checks = deterministic.map((c, i) => `${names[i]?.id ?? c.checkId} ${c.passed ? 'pass' : 'FAIL'}`).join(', ') || 'none';
  const out = [...row('Checks', checks)];
  if (!panel.ran) return [...out, ...row('Judges', 'none ran, because the checks decided')];
  for (const m of panel.members) {
    const v = m.verdict as { criteria: Array<{ score: number; reasons?: string[] }>; overall: string } | undefined;
    const reasons = [...new Set((v?.criteria ?? []).flatMap((c) => c.reasons ?? []))].map((r) => REASON[r] ?? r.replaceAll('_', ' '));
    const said = v ? `${v.overall === 'pass' ? 'PASS' : v.overall === 'fail' ? 'FAIL' : 'no view'}  scores ${v.criteria.map((c) => c.score).join(', ')} of 4${reasons.length ? `  (${reasons.join(', ')})` : ''}` : (STATUS[m.status] ?? m.status);
    out.push(`   ${plain(m.model, 40).padEnd(32)}${plain(said, 200)}`);
  }
  if (typeof aggregate.weightedScore === 'number') out.push(...row('Score', mark(aggregate.weightedScore)));
  return out;
}

export const ALONE_NOTE = 'One person held both keys. They made this verdict alone, to try the tool.';
export const madeAlone = (f: Pick<SignedVerdictFile, 'terms'>): boolean | 'unknown' => ('deliverable' in f.terms ? f.terms.deliverable.notes === ALONE_NOTE : 'unknown');

export const standIns = (f: Pick<SignedVerdictFile, 'record'>): boolean => f.record.panel.members.some((m) => m.model.startsWith('placeholder-'));
