import { concat, hexToBytes, stringToBytes, toHex } from 'viem';
import { canonicalKeccak } from './canonical.js';
import { CONTENT_KEY_BYTES, ContentKey } from './crypto/content.js';
import { unwrapKeyFor, wrapKeyForRecipients, type Recipient } from './crypto/envelope.js';
import { draw, systemRandom, type RandomSource } from './crypto/random.js';
import { encryptJson, openJson } from './private.js';
import type { Address, Hex32, Judgment, JudgmentNotes, JudgeVerdict, PanelMember, SealedNotes, SealedProseVerdict } from './types.js';

export type UnsealedRecord = Omit<Judgment, 'recordHash' | 'signature' | 'notes'>;

const notesAad = (r: Pick<Judgment, 'commitmentId' | 'role' | 'attempt' | 'adjudicator'>): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(concat([hexToBytes(r.commitmentId), stringToBytes(`holdback/judgment-notes/v1:${r.role}:${r.attempt}:${r.adjudicator.toLowerCase()}`)]));

const isProse = (v: PanelMember['verdict']): v is JudgeVerdict => v !== undefined && !('format' in v) && typeof (v as JudgeVerdict).rationale === 'string';

export function splitNotes(record: UnsealedRecord, salt: Hex32): { body: UnsealedRecord; notes: JudgmentNotes | null } {
  const notes: JudgmentNotes = { salt, deterministic: [], screen: [], members: [] };
  const deterministic = record.deterministic.map((c, index) => {
    if (c.detail === undefined) return c;
    notes.deterministic.push({ index, checkId: c.checkId, detail: c.detail });
    const { detail: _d, ...rest } = c; // eslint-disable-line @typescript-eslint/no-unused-vars
    return rest;
  });
  const signals = record.screen.signals.map((sig, index) => {
    if (sig.detail === undefined) return sig;
    notes.screen.push({ index, kind: sig.kind, detail: sig.detail });
    return { kind: sig.kind };
  });
  const members = record.panel.members.map((m, index) => {
    if (!isProse(m.verdict)) return m;
    const v = m.verdict;
    notes.members.push({ index, judgeId: m.judgeId, evidence: v.criteria.map((c) => ({ id: c.id, evidence: c.evidence })), ...(v.injectionEvidence !== undefined ? { injectionEvidence: v.injectionEvidence } : {}), rationale: v.rationale });
    const sealed: SealedProseVerdict = { format: 'prose-sealed-1', criteria: v.criteria.map((c) => ({ id: c.id, score: c.score })), overall: v.overall, injectionSuspected: v.injectionSuspected };
    return { ...m, verdict: sealed };
  });
  if (!notes.deterministic.length && !notes.screen.length && !notes.members.length) return { body: record, notes: null };
  return { body: { ...record, deterministic, screen: { ...record.screen, signals }, panel: { ...record.panel, members } }, notes };
}

export async function sealJudgment(record: UnsealedRecord, readers: readonly Recipient[], random: RandomSource = systemRandom): Promise<UnsealedRecord & { notes?: SealedNotes }> {
  const { body, notes } = splitNotes(record, toHex(draw(random, 32)) as Hex32);
  if (!notes) return body;
  if (!readers.length) throw new RangeError('sealed notes need at least one reader');
  const key = ContentKey.fromBytes(draw(random, CONTENT_KEY_BYTES));
  const sealed: SealedNotes = {
    hash: canonicalKeccak(notes),
    ciphertext: await encryptJson(notes, notesAad(record), key, random),
    envelopes: wrapKeyForRecipients(key, readers, { random }),
  };
  return { ...body, notes: sealed };
}

export async function openJudgmentNotes(record: Pick<Judgment, 'commitmentId' | 'role' | 'attempt' | 'adjudicator' | 'notes'>, recipient: Address, secretKey: Uint8Array): Promise<JudgmentNotes | null> {
  if (!record.notes) return null;
  return (await openJson(record.notes.ciphertext, notesAad(record), unwrapKeyFor(record.notes.envelopes, recipient, secretKey), record.notes.hash)) as JudgmentNotes;
}

export function withNotes<R extends Pick<Judgment, 'deterministic' | 'screen' | 'panel'>>(record: R, notes: JudgmentNotes): R {
  const deterministic = record.deterministic.map((c, i) => {
    const n = notes.deterministic.find((x) => x.index === i && x.checkId === c.checkId);
    return n ? { ...c, detail: n.detail } : c;
  });
  const signals = record.screen.signals.map((s, i) => {
    const n = notes.screen.find((x) => x.index === i && x.kind === s.kind);
    return n ? { ...s, detail: n.detail } : s;
  });
  const members = record.panel.members.map((m, i) => {
    const n = notes.members.find((x) => x.index === i && x.judgeId === m.judgeId);
    const v = m.verdict;
    if (!n || !v || !('format' in v) || v.format !== 'prose-sealed-1') return m;
    const verdict: JudgeVerdict = {
      criteria: v.criteria.map((c) => ({ ...c, evidence: n.evidence.find((e) => e.id === c.id)?.evidence ?? '' })),
      overall: v.overall,
      injectionSuspected: v.injectionSuspected,
      ...(n.injectionEvidence !== undefined ? { injectionEvidence: n.injectionEvidence } : {}),
      rationale: n.rationale,
    };
    return { ...m, verdict };
  });
  return { ...record, deterministic, screen: { ...record.screen, signals }, panel: { ...record.panel, members } };
}
