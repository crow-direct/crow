import { describe, expect, it } from 'vitest';
import { canonicalJson, canonicalKeccak } from './canonical.js';
import { generateEncryptionKeyPair } from './crypto/envelope.js';
import { CryptoError } from './crypto/errors.js';
import { openJudgmentNotes, sealJudgment, splitNotes, withNotes, type UnsealedRecord } from './notes.js';
import type { Address, Hex32 } from './types.js';

const SECRET = 'secretwork9z';
const buyer = { address: `0x${'b1'.repeat(20)}` as Address, keys: generateEncryptionKeyPair() };
const seller = { address: `0x${'5e'.repeat(20)}` as Address, keys: generateEncryptionKeyPair() };
const stranger = { address: `0x${'99'.repeat(20)}` as Address, keys: generateEncryptionKeyPair() };
const h = (b: string) => `0x${b.repeat(32)}` as Hex32;

const record = (): UnsealedRecord => ({
  commitmentId: h('11'),
  attempt: 1,
  deliveryHash: h('22'),
  adjudicator: `0x${'ad'.repeat(20)}` as Address,
  role: 'primary',
  intake: { plaintextHashVerified: true, mime: 'text/csv', bytes: 40, normalized: true },
  deterministic: [
    { checkId: 'cols', required: true, passed: false, detail: `columns are [id, ${SECRET}]; expected [id, email]` },
    { checkId: 'rows', required: true, passed: true },
  ],
  screen: { flagged: true, signals: [{ kind: 'instruction_phrase', detail: `found "${SECRET} ignore"` }, { kind: 'zero_width' }] },
  panel: {
    ran: true,
    policyId: 'p',
    policyHash: h('33'),
    seedSource: 'commit-reveal',
    seedCommitment: h('44'),
    members: [
      { judgeId: 'a', provider: 'x', family: 'f1', model: 'm1', promptTemplateHash: h('55'), inputHash: h('66'), rubricHash: h('77'), status: 'ok', verdict: { criteria: [{ id: 'fits', score: 1, evidence: `quotes ${SECRET}` }], overall: 'fail', injectionSuspected: true, injectionEvidence: `${SECRET} said so`, rationale: `It lists ${SECRET}.` } },
      { judgeId: 'b', provider: 'y', family: 'f2', model: 'm2', promptTemplateHash: h('55'), inputHash: h('66'), rubricHash: h('77'), status: 'ok', verdict: { format: 'coded-1', criteria: [{ id: 'fits', refs: [], reasons: [], score: 1 }], overall: 'fail', injectionSuspected: false, injectionKinds: [], injectionRefs: [], dropped: { reasons: 0, refs: 0, keys: 0 } } },
    ],
  },
  aggregate: { decision: 'reject', reasons: ['required deterministic check failed: cols'] },
  decidedAt: '2026-12-03T12:00:00Z',
});

const readers = [
  { recipient: buyer.address, publicKey: buyer.keys.publicKey },
  { recipient: seller.address, publicKey: seller.keys.publicKey },
];

describe('sealed judgment notes (ADR-0058, T-667 D)', () => {
  it('the public body carries no free text, and each party opens the same notes, which restore the record', async () => {
    const sealed = await sealJudgment(record(), readers);
    expect(canonicalJson(sealed)).not.toContain(SECRET);
    expect(sealed.deterministic.every((c) => !('detail' in c))).toBe(true);
    expect(sealed.panel.members[0]!.verdict).toEqual({ format: 'prose-sealed-1', criteria: [{ id: 'fits', score: 1 }], overall: 'fail', injectionSuspected: true });
    expect(sealed.panel.members[1]!.verdict).toEqual(record().panel.members[1]!.verdict);
    const forBuyer = await openJudgmentNotes(sealed, buyer.address, buyer.keys.secretKey);
    const forSeller = await openJudgmentNotes(sealed, seller.address, seller.keys.secretKey);
    expect(forSeller).toEqual(forBuyer);
    expect(canonicalKeccak(forBuyer)).toBe(sealed.notes!.hash);
    const { notes: _n, ...publicBody } = sealed; // eslint-disable-line @typescript-eslint/no-unused-vars
    expect(withNotes(publicBody, forBuyer!)).toEqual(record());
  });

  it('a reader not named, or notes moved to another record slot, opens nothing', async () => {
    const sealed = await sealJudgment(record(), readers);
    await expect(openJudgmentNotes(sealed, stranger.address, stranger.keys.secretKey)).rejects.toBeInstanceOf(CryptoError);
    for (const moved of [{ ...sealed, role: 'fallback' as const }, { ...sealed, attempt: 2 }, { ...sealed, commitmentId: h('12') }, { ...sealed, adjudicator: stranger.address }]) {
      await expect(openJudgmentNotes(moved, buyer.address, buyer.keys.secretKey)).rejects.toBeInstanceOf(CryptoError);
    }
    await expect(openJudgmentNotes({ ...sealed, notes: { ...sealed.notes!, hash: h('ee') } }, buyer.address, buyer.keys.secretKey)).rejects.toBeInstanceOf(CryptoError);
  });

  it('a record with no free text gets no notes, and the hash of a short note does not confirm a guess', async () => {
    const plain = { ...record(), deterministic: [{ checkId: 'rows', required: true, passed: true }], screen: { flagged: false, signals: [] }, panel: { ...record().panel, members: [record().panel.members[1]!] } };
    expect(await sealJudgment(plain, readers)).toEqual(plain);
    const one = { ...plain, deterministic: [{ checkId: 'cols', required: true, passed: false, detail: 'yes' }] };
    const [a, b] = [await sealJudgment(one, readers), await sealJudgment(one, readers)];
    expect(a.notes!.hash).not.toBe(b.notes!.hash);
    const guess = splitNotes(one, h('00')).notes;
    expect(canonicalKeccak(guess)).not.toBe(a.notes!.hash);
  });
});
