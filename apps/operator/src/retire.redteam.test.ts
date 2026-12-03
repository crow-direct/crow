import { canonicalJson, canonicalKeccak, holdbackDomain, verifyMessage, type Address, type DeletionRecord, type Hex32, type Judgment } from '@holdback/core';
import { sha256 } from '@holdback/core/crypto';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { MapStorage, Retirement, type RetireDeps } from './retire.js';

const KEY = `0x${'42'.repeat(32)}` as const;
const OPERATOR = privateKeyToAccount(KEY).address.toLowerCase() as Address;
const DOMAIN = holdbackDomain(31337);
const ADJ = `0x${'ad'.repeat(20)}`;
const A = `0x${'11'.repeat(31)}aa` as Hex32;
const B = `0x${'11'.repeat(31)}ab` as Hex32;
const FINAL = { state: 'Refunded' as const, finalAt: '2026-12-03T10:00:00Z' };

function legacyRecord(id: Hex32, detail: string): Judgment {
  return {
    commitmentId: id, attempt: 1, deliveryHash: `0x${'22'.repeat(32)}`, adjudicator: ADJ, role: 'primary',
    intake: { plaintextHashVerified: true, mime: 'text/csv', bytes: 10, normalized: true },
    deterministic: [{ checkId: 'rows', required: true, passed: false, detail }],
    screen: { flagged: false, signals: [] },
    panel: { ran: false, policyId: 'p', policyHash: `0x${'33'.repeat(32)}`, seedSource: 'commit-reveal', members: [] },
    aggregate: { decision: 'reject', reasons: ['required check rows failed'] },
    recordHash: `0x${'44'.repeat(32)}`, decidedAt: '2026-12-03T09:00:00Z', signature: `0x${'55'.repeat(65)}`,
  } as unknown as Judgment;
}

async function rig(records: Judgment[] = [], storage = new MapStorage()) {
  const all = new Map<string, Judgment>(records.map((r) => [`${r.commitmentId}|${r.role}|${r.attempt}`, r]));
  const forgotten: Hex32[] = [];
  const deps: RetireDeps = {
    storage, now: () => Date.parse('2026-12-03T10:00:05Z'), domain: DOMAIN, operator: { address: OPERATOR, key: KEY },
    records: { of: (id) => [...all.values()].filter((r) => r.commitmentId === id), replace: async (r) => void all.set(`${r.commitmentId}|${r.role}|${r.attempt}`, r) },
    adjudicators: [{ address: ADJ, forget: (id) => (forgotten.push(id), 0) }],
    finalEvent: () => ({ seq: 7, hash: `0x${'66'.repeat(32)}` as Hex32 }),
    counted: () => undefined,
  };
  return { retirement: await Retirement.load(deps), storage, all, forgotten };
}

describe('attack.retire-wrong-deal: retiring one deal never touches another deal\'s rows', () => {
  it('two IDs that share 63 hex characters, and a key that merely contains the ID, survive the other deal\'s deletion', async () => {
    const storage = new MapStorage();
    await storage.put({
      [`jd:${ADJ}|${A}|primary|1`]: { record: 'a' },
      [`jd:${ADJ}|${B}|primary|1`]: { record: 'b' },
      [`jd:${ADJ}|${B}|primary|1|draft`]: { kind: 'draft' },
      [`jd:${ADJ.slice(0, -1)}e|${A}|primary|1`]: { record: 'other adjudicator' },
      [`jr:${A}`]: { record: 'public' },
    });
    const { retirement } = await rig([], storage);
    const rec = await retirement.retire(A, FINAL);
    expect(rec.items).toHaveLength(1);
    const left = [...(await storage.list({ prefix: '' })).keys()];
    expect(left).toContain(`jd:${ADJ}|${B}|primary|1`);
    expect(left).toContain(`jd:${ADJ}|${B}|primary|1|draft`);
    expect(left).toContain(`jd:${ADJ.slice(0, -1)}e|${A}|primary|1`);
    expect(left).not.toContain(`jd:${ADJ}|${A}|primary|1`);
    expect(retirement.has(B)).toBe(false);
  });
});

describe('attack.deletion-record-forgery: the signed deletion record binds every field', () => {
  it('verifies as issued, and fails when moved to another deal, another operator, or with items dropped or added', async () => {
    const storage = new MapStorage();
    await storage.put({ [`jd:${ADJ}|${A}|primary|1`]: { record: 'a' } });
    const { retirement } = await rig([], storage);
    const rec = await retirement.retire(A, FINAL);
    expect(await verifyMessage(DOMAIN, rec, OPERATOR)).toBe(true);
    const forged: DeletionRecord[] = [
      { ...rec, commitmentId: B },
      { ...rec, items: [] },
      { ...rec, items: [...rec.items, { kind: 'judge_text', sha256: `sha256:${'00'.repeat(32)}` }] },
      { ...rec, outsideReach: [{ provider: 'x', family: 'y', model: 'z' }] },
      { ...rec, finalEvent: { seq: 8, hash: rec.finalEvent!.hash } },
    ];
    for (const f of forged) expect(await verifyMessage(DOMAIN, f, OPERATOR)).toBe(false);
    expect(await verifyMessage(DOMAIN, rec, `0x${'99'.repeat(20)}` as Address)).toBe(false);
    expect(await retirement.retire(A, { state: 'Released', finalAt: '2027-01-01T00:00:00Z' })).toEqual(rec);
  });
});

describe('attack.deletion-hash-oracle: a published hash must not confirm a guess of deleted text', () => {
  it('RESIDUAL (ADR-0058 §4, accepted): the judge_text item of a redacted pre-change record confirms a guessed detail that was public before', async () => {
    const id = A;
    const { retirement } = await rig([legacyRecord(id, '1 rows')]);
    const rec = await retirement.retire(id, FINAL);
    const guess = (detail: string) => sha256(new TextEncoder().encode(canonicalJson({ salt: `0x${'00'.repeat(32)}`, deterministic: [{ index: 0, checkId: 'rows', detail }], screen: [], members: [] })));
    const confirmed = ['0 rows', '1 rows', '2 rows'].filter((g) => rec.items.some((i) => i.sha256 === guess(g)));
    console.info('attack.deletion-hash-oracle confirmed guesses', confirmed);
    expect(confirmed).not.toEqual([]);
  });

  it('RESIDUAL (ADR-0058 §4, accepted): a redacted pre-change record\'s kept recordHash confirms a guessed detail that was public before', async () => {
    const original = legacyRecord(A, '1 rows');
    const { recordHash: _h, signature: _s, ...body } = original; // eslint-disable-line @typescript-eslint/no-unused-vars
    const honest = { ...original, recordHash: canonicalKeccak(body) };
    const { retirement, all } = await rig([honest]);
    await retirement.retire(A, FINAL);
    const served = all.get(`${A}|primary|1`)!;
    expect(served.redacted).toBeDefined();
    const { recordHash, signature: _sig, redacted: _r, ...publicBody } = served; // eslint-disable-line @typescript-eslint/no-unused-vars
    const confirmed = ['0 rows', '1 rows', '2 rows'].filter((g) => canonicalKeccak({ ...publicBody, deterministic: [{ ...publicBody.deterministic[0]!, detail: g }] }) === recordHash);
    console.info('attack.deletion-hash-oracle recordHash confirmed', confirmed);
    expect(confirmed).not.toEqual([]);
  });
});

describe('attack.retire-poison-row: a kept row the hash cannot encode must not keep content on the rails forever', () => {
  it('a kept draft with an undefined field is still deleted, and the deletion record is written', async () => {
    const storage = new MapStorage();
    await storage.put({ [`jd:${ADJ}|${A}|primary|1|draft`]: { kind: 'draft', draft: { deterministic: [{ checkId: 'rows', detail: 'secret detail' }], aggregate: { weightedScore: undefined } } } });
    const { retirement } = await rig([], storage);
    let failed: string | null = null;
    try {
      await retirement.retire(A, FINAL);
    } catch (e) {
      failed = (e as Error).message;
    }
    const left = [...(await storage.list({ prefix: 'jd:' })).keys()];
    console.info('attack.retire-poison-row', JSON.stringify({ failed, left }));
    expect(left).toEqual([]);
    expect(retirement.has(A)).toBe(true);
  });
});
