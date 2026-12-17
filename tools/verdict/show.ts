import { plain } from '../../examples/goal-kit.ts';
import { anchorIndex, judgedText, LINE_BREAK, type SignedVerdictFile } from '../../examples/signed-verdict.ts';

export const WORDS = { accept: 'ACCEPTED', reject: 'REJECTED', inconclusive: 'NOT SETTLED' } as const;
export const MEANS = {
  accept: 'the work meets the signed terms',
  reject: 'the work does not meet the signed terms',
  inconclusive: 'the judges did not agree enough to decide, and there is no appeal',
} as const;
const REASON: Record<string, string> = {
  meets_terms: 'meets the rule',
  complete: 'nothing is missing',
  accurate: 'it is correct',
  consistent: 'it agrees with itself',
  well_formed: 'its form is right',
  missing_element: 'something the rule asks for is missing',
  incomplete: 'part of it is missing',
  inaccurate: 'something in it is wrong',
  inconsistent: 'it contradicts itself',
  malformed: 'its form is broken',
  off_spec: 'it does not follow the rule',
  weak_execution: 'it is poorly done',
  filler_content: 'it holds filler',
  unsupported_claim: 'it says something the terms do not support',
  not_assessable: 'the judge could not tell',
  other: 'a reason the list of reasons does not hold',
};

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

interface Scored {
  criteria: Array<{ score: number; reasons?: string[]; refs?: string[] }>;
  overall: string;
}
const reasonsOf = (codes: readonly string[]) => [...new Set(codes)].map((r) => REASON[r] ?? r.replaceAll('_', ' '));

export function judgeLines(f: Pick<SignedVerdictFile, 'record' | 'terms'>): string[] {
  const { panel, deterministic, aggregate } = f.record;
  const names = 'acceptance' in f.terms ? f.terms.acceptance.deterministicChecks : [];
  const checks = deterministic.map((c, i) => `${names[i]?.id ?? c.checkId} ${c.passed ? 'pass' : 'FAIL'}`).join(', ') || 'none';
  const out = [...row('Checks', checks)];
  if (!panel.ran) return [...out, ...row('Judges', 'none ran, because the checks decided')];
  for (const m of panel.members) {
    const v = m.verdict as Scored | undefined;
    const reasons = 'acceptance' in f.terms ? [] : reasonsOf((v?.criteria ?? []).flatMap((c) => c.reasons ?? []));
    const said = v ? `${v.overall === 'pass' ? 'PASS' : v.overall === 'fail' ? 'FAIL' : 'no view'}  scores ${v.criteria.map((c) => c.score).join(', ')} of 4${reasons.length ? `  (${reasons.join(', ')})` : ''}` : (STATUS[m.status] ?? m.status);
    out.push(`   ${plain(m.model, 40).padEnd(32)}${plain(said, 200)}`);
  }
  if (typeof aggregate.weightedScore === 'number') out.push(...row('Score', mark(aggregate.weightedScore)));
  return out;
}

const QUOTE_CHARS = 160;

export function ruleLines(f: Pick<SignedVerdictFile, 'record' | 'terms' | 'work'>, work?: Uint8Array): string[] {
  const { panel } = f.record;
  if (!panel.ran || !('acceptance' in f.terms)) return [];
  const places = work ? anchorIndex(work, f.work.mime) : new Map<string, string>();
  const text = work ? judgedText(work).split(LINE_BREAK) : [];
  const out = ['', 'WHAT THE JUDGES SAID ABOUT EACH RULE'];
  let unseen = false;
  f.terms.acceptance.rubric.criteria.forEach((rule, i) => {
    out.push(...row(`Rule ${i + 1}`, `weight ${rule.weight}: ${rule.description}`));
    const pointed = new Set<string>();
    for (const m of panel.members) {
      const c = (m.verdict as Scored | undefined)?.criteria[i];
      if (!c) continue;
      const reasons = reasonsOf(c.reasons ?? []);
      wrap(`${c.score} of 4${reasons.length ? `: ${reasons.join(', ')}` : ''}`, 400, 60).forEach((l, n) => out.push(`   ${(n ? '' : plain(m.model, 30)).padEnd(32)}${l}`));
      if (c.score < 4) for (const r of c.refs ?? []) pointed.add(r);
    }
    if (pointed.size && !work) unseen = true;
    const found = [...places].filter(([anchor]) => pointed.has(anchor)).map(([, at]) => at);
    found.forEach((at, n) => {
      const line = /^L(\d+)$/.exec(at)?.[1];
      const quote = line === undefined ? '' : (text[Number(line) - 1] ?? '');
      out.push(...row(n ? '' : 'Look at', line === undefined ? (at === '' ? 'the whole file' : `the value at ${at}`) : `line ${line} of the file: "${plain(quote, QUOTE_CHARS)}${quote.length > QUOTE_CHARS ? '...' : ''}"`));
    });
  });
  if (unseen) out.push(...row('', 'The judges also point to places in the file. Give the file to this command to see them.'));
  return out;
}

export const ALONE_NOTE = 'One person held both keys. They made this verdict alone, to try the tool.';
export const madeAlone = (f: Pick<SignedVerdictFile, 'terms'>): boolean | 'unknown' => ('deliverable' in f.terms ? f.terms.deliverable.notes === ALONE_NOTE : 'unknown');

export const standIns = (f: Pick<SignedVerdictFile, 'record'>): boolean => f.record.panel.members.some((m) => m.model.startsWith('placeholder-'));
