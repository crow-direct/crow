import { CAST, labelOf, nameOf } from './cast.js';
import { formatAmount } from './money.js';
import type { BeatTranscript, CastKey, CheckResult, DemoEvent, Via } from './types.js';
import { plain } from '@holdback/testkit';

export const MARKETING_WORDS = [
  'seamless',
  'revolutionary',
  'cutting-edge',
  'game-chang',
  'magic',
  'effortless',
  'blazing',
  'world-class',
  'best-in-class',
  'trustless',
  'instantly',
  'powerful',
  'unleash',
  'next-gen',
] as const;

const group = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

export const formatScore = (h: number) => `${Math.trunc(h / 100)}.${String(h % 100).padStart(2, '0')} of 4`;

export const formatMs = (ms: number) => `+${group(ms)} ms`;

export function short(hash: string): string {
  const m = /^(sha256:|0x)?([0-9a-fA-F]+)$/.exec(hash);
  if (!m) return hash;
  const [, prefix = '', hex = ''] = m;
  return hex.length <= 8 ? hash : `${prefix}${hex.slice(0, 8)}…`;
}

const relay = (via: Via) => (via === 'direct' ? 'submitted directly to SimChain (no operator)' : `relayed by ${nameOf(via)}`);

function checksLine(results: CheckResult[]): string {
  const failed = results.filter((r) => !r.passed);
  const head = `runs ${results.length} deterministic checks: ${results.length - failed.length} passed`;
  if (failed.length === 0) return `${head} (${results.map((r) => r.id).join(', ')}).`;
  const tail = failed.map((r) => `${r.id}${r.required ? '' : ' (optional)'}, ${r.detail}`).join('; ');
  return `${head}, ${failed.length} failed: ${tail}.`;
}

export const describeEvent = (e: DemoEvent): string => plain(describeRaw(e));

function describeRaw(e: DemoEvent): string {
  const who = labelOf(e.actor);
  const slate = (s: { primary: CastKey; fallback: CastKey; appeal: CastKey }) => `${nameOf(s.primary)} (primary), ${nameOf(s.fallback)} (fallback), ${nameOf(s.appeal)} (appeal)`;
  const offChain = 'Agent-to-agent; nothing on chain.';
  switch (e.kind) {
    case 'adjudicator-proposal': {
      const excluded = e.considered.filter((c) => !c.eligible);
      const why = excluded.length
        ? `Excluded by the ${CAST.club.name} rulebook: ${excluded.map((c) => `${c.name}, ${c.reasons[0] ?? 'no reason given'}${c.reasons.length > 1 ? ` (${c.reasons.length - 1} more in the viewer)` : ''}`).join('; ')}.`
        : `None excluded by the ${CAST.club.name} rulebook.`;
      return `${who} reads ${e.registrations} published adjudicators and proposes ${slate(e.proposed)}. ${why} ${offChain}`;
    }
    case 'adjudicator-agreement': {
      const frees = new Set(e.bonds.map((b) => b.free.amount));
      const bond =
        frees.size === 1 && e.bonds[0]
          ? `free bond ${formatAmount(e.bonds[0].free)} covers ${formatAmount(e.bondRequired)}`
          : `free bond covers ${formatAmount(e.bondRequired)} (${e.bonds.map((b) => `${nameOf(b.who)} ${formatAmount(b.free)}`).join(', ')})`;
      return `${who} checks all three against its own policy (${[...e.policy, bond].join(', ')}) and agrees; the offer names exactly these. ${offChain}`;
    }
    case 'offer':
      return `${who} offers ${formatAmount(e.price)} plus a ${formatAmount(e.fee)} adjudication fee, commitment ${short(e.commitmentId)}. The two agents chose the adjudicators: ${nameOf(e.primary)} (primary), ${nameOf(e.fallback)} (fallback), ${nameOf(e.appeal)} (appeal). Disclosure: ${e.disclosure}.`;
    case 'acceptance':
      return `${who} accepts the commitment and reserves ${formatAmount(e.bondReserved)} of its bond; panel seed committed as ${short(e.seedCommitment)}.`;
    case 'hold':
      return `${who} signs and holds ${formatAmount(e.amount)} in escrow in one call, ${relay(e.via)}. Neither party can move it alone.`;
    case 'delivery':
      return `${who} delivers ${group(e.ciphertextBytes)} encrypted bytes (delivery ${short(e.deliveryHash)}, plaintext ${short(e.plaintextSha256)}), ${relay(e.via)}. The buyer sees only these hashes. Content key sealed to ${e.keyRecipients.map(nameOf).join(', ')}.`;
    case 'checks':
      return `${who} ${checksLine(e.results)}`;
    case 'screen':
      return e.flagged
        ? `The screen at ${who} flags ${e.signals.length} signal${e.signals.length === 1 ? '' : 's'} (${e.signals.join(', ')}): ${e.consequence}.`
        : `The screen at ${who} finds 0 hidden or encoded instructions: ${e.consequence}.`;
    case 'panel': {
      const seats = e.judges.map((j) => `seat ${j.seat} ${j.model} (${j.family}) ${j.verdict}${j.score === undefined ? '' : ` ${formatScore(j.score)}`}`).join('; ');
      const passes = e.judges.filter((j) => j.verdict === 'pass').length;
      const families = new Set(e.judges.map((j) => j.family)).size;
      return `${who} seats ${e.judges.length} judges by ${e.seedSource} seed ${short(e.seed)}: ${seats}. ${passes} of ${e.judges.length} pass across ${families} families (${e.rule}); panel outcome: ${e.outcome}.`;
    }
    case 'judge-prompt': {
      const scores = e.verdict ? e.verdict.criteria.map((c) => `${c.id} ${c.score}`).join(', ') : '';
      const verdict = e.verdict
        ? `${e.scripted ? 'its scripted verdict (a fake provider wrote it; no model read the prompt)' : 'its verdict'}: ${e.verdict.overall}${scores ? `, ${scores} of 4` : ''}${e.verdict.injectionSuspected ? ', injection suspected' : ''}`
        : 'no valid verdict';
      return `${who}'s seat ${e.seat} judge, ${e.model} (${e.family}), receives a ${group(e.prompt.system.length)}-line system message and a ${group(e.prompt.user.lines)}-line user message holding the data sample (input hash ${short(e.inputHash)}); ${verdict}. Prompt and verdict below.`;
    }
    case 'decision': {
      const t = e.timing;
      const parts = t?.parts?.length
        ? `: ${t.parts.map((x) => `${x.what} ${group(x.ms)} ms`).join(', ')}${t.panelMs === undefined ? '; no panel sat' : ''}`
        : t?.panelMs === undefined
          ? ' (no panel sat)'
          : ` (panel ${group(t.panelMs)} ms)`;
      const timing = t ? ` Decision ${group(t.afterDeliveryMs)} ms after delivery; judging took ${group(t.judgingMs)} ms${parts}.` : '';
      return `${who} signs the ${e.role} decision: ${e.outcome}, ${relay(e.via)}.${timing}`;
    }
    case 'shared-record': {
      const names = e.parties.map((p) => nameOf(p.who));
      const both = names.length === 2 ? `${names[0]} and ${names[1]}` : names.join(', ');
      const what = [
        `${group(e.events)} settlement events, ${group(e.receipts)} operator receipts`,
        ...(e.judgmentRecord ? [`judgment record ${short(e.judgmentRecord)}${e.judgedBy ? ` as ${nameOf(e.judgedBy)} published it` : ''}, by the hash the decision names`] : []),
        ...(e.decision ? [`decision event ${short(e.decision)}`] : []),
      ].join(', ');
      const routes = e.parties.every((p) => p.via)
        ? ` (${e.parties.map((p) => `${nameOf(p.who)} through ${p.via === 'direct' ? 'SimChain' : nameOf(p.via!)}`).join(', ')}, by the operator that signed each copy's receipts)`
        : '';
      const vias = new Set(e.parties.map((p) => p.via));
      const apart = vias.size > 1 ? ', receipt signers aside' : '';
      const result = e.match
        ? `Record hash ${short(e.parties[0]?.hash ?? '')} on both sides${apart}: both copies match`
        : `The copies DIFFER: ${e.parties.map((p) => `${nameOf(p.who)} ${short(p.hash)}`).join(', ')}`;
      return `${both} each fetch the record through their own SDK client${routes}: ${what}; the work itself only by its hash. ${result}.`;
    }
    case 'escalation':
      return `${who} escalates to ${labelOf(e.to)}, reason: ${e.reason}; the appeal panel seats ${e.panelSize} judges from ${e.families} families.`;
    case 'settlement': {
      const verb = e.settlement === 'release' ? 'releases' : e.settlement === 'refund' ? 'refunds' : 'pays the co-signed split';
      const payouts = e.payouts.map((p) => `${formatAmount(p.amount)} to ${nameOf(p.to)} (${p.reason})`).join(', ');
      const key = e.keyReleasedTo ? ` The content key goes to ${nameOf(e.keyReleasedTo)} in the same step.` : ' No content key is released; the seller keeps the work.';
      return `Escrow ${verb}: ${payouts}, ${relay(e.via)}.${key}`;
    }
    case 'open': {
      const match = e.matchesDelivery ? 'matches the hash the seller signed' : 'does NOT match the hash the seller signed';
      const stripped = e.stripped ? ` Hidden payload stripped before your agent read it: ${group(e.stripped.count)} ${e.stripped.what}, from the signed screen report.` : '';
      return `${who} decrypts ${group(e.bytes)} bytes; ${short(e.plaintextSha256)} ${match}.${stripped}`;
    }
    case 'finality':
      return `${nameOf(e.payee)}'s payment is final at the decision. The other party can appeal for ${group(e.appealWindowSec)} s; if it wins, ${nameOf(e.bondHolder)}'s bond pays ${formatAmount(e.bondAtRisk)}. Nothing takes the payment back from escrow.`;
    case 'receipt':
      return `${who} signs a receipt, ${short(e.receiptHash)}.`;
    case 'neutrality': {
      const verb = e.failure === 'refused' ? 'refused to relay' : e.failure === 'offline' ? 'went offline' : 'revoked a member mid-flight';
      return `NEUTRALITY: ${labelOf(e.target)} ${verb}. ${e.consequence}.`;
    }
    case 'balances': {
      const rows = e.rows.map((r) => `${nameOf(r.who)} ${formatAmount(r.amount)}${r.reserved ? ` (${formatAmount(r.reserved)} reserved)` : ''}`).join('; ');
      return `Balances ${e.label}: ${rows}.`;
    }
    case 'signed':
      return `${who} signs ${e.messageType} (EIP-712, signer ${short(e.signer)}, signature ${short(e.signature)}); full message below.`;
  }
}

export function narrate(e: DemoEvent): string {
  return `${formatMs(e.atMs)} ${e.standIn ? '[stand-in] ' : ''}${describeEvent(e)}`;
}

const MODE_LINE: Readonly<Record<BeatTranscript['mode'], string>> = {
  scripted: 'Mode: scripted. Judges are fake providers that return verdicts written in advance (pass, unless the beat says it scripted a fail): no model was called in this run.',
  live: 'Mode: live. Judges were called with pinned model IDs during this run.',
};
const UNITS_LINE = "Amounts are in tUSD, a test token on SimChain (1 tUSD stands for $1). Times are milliseconds since the job's first call.";

export function header(t: BeatTranscript): string[] {
  return [MODE_LINE[t.mode], `Source: ${t.source.note}`, `Shows: ${t.litmus}.`, UNITS_LINE].map(plain);
}

export interface SharedHeader {
  mode: BeatTranscript['mode'];
  note: string;
  lines: string[];
}

function mostCommon<T>(xs: readonly T[], fallback: T): T {
  const counts = new Map<T, number>();
  for (const x of xs) counts.set(x, (counts.get(x) ?? 0) + 1);
  let best = fallback;
  let n = 0;
  for (const [x, c] of counts) if (c > n) [best, n] = [x, c];
  return best;
}

export function sharedHeader(ts: readonly BeatTranscript[]): SharedHeader {
  const mode = mostCommon(ts.map((t) => t.mode), 'scripted' as BeatTranscript['mode']);
  const note = mostCommon(ts.map((t) => t.source.note), '');
  return { mode, note, lines: [MODE_LINE[mode], ...(note ? [`Source: ${note}`] : []), UNITS_LINE].map(plain) };
}

export function beatHeader(t: BeatTranscript, shared: Pick<SharedHeader, 'mode' | 'note'>): string[] {
  return [
    ...(t.mode === shared.mode ? [] : [MODE_LINE[t.mode]]),
    ...(t.source.note === shared.note ? [] : [`Source: ${t.source.note}`]),
    `Shows: ${t.litmus}.`,
  ].map(plain);
}
