import { sealTerms, openJudgmentNotes, termsOf, type AcceptanceSpec, type Commitment, type SealedCommitment } from '@holdback/core';
import { encodePublicKey, systemRandom } from '@holdback/core/crypto';
import { fakeProvider, type FakeScript, type JudgeRequest } from '@holdback/judgment';
import { keccak256 } from 'viem';
import { describe, expect, it } from 'vitest';
import { DOMAIN, makeCommitment, party, TestSettlement, tusd, type Party } from './_sim.js';
import { defaultPolicy, policyHashOf } from './policy.js';
import { Adjudicator, namedByPosition, type AdjudicatorConfig, type JudgedStore, type KeptDraft, type KeptJudgment } from './service.js';
import { placeholderRegistry } from './test-adjudicator.js';

const [A, B, C, BUYER, SELLER] = [1, 2, 3, 4, 5].map(party) as [Party, Party, Party, Party, Party];
const reg = placeholderRegistry();
const MARK = 'mk-sealed';
const CSV = `customer_id,email\n1,ada@example.com ${MARK}-work\n`;
const ACCEPTANCE: AcceptanceSpec = {
  deterministicChecks: [
    { id: `${MARK}-cols`, type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] },
    { id: `${MARK}-rows`, type: 'row_count_range', required: false, min: 5, max: 9 },
  ],
  rubric: { criteria: [{ id: `${MARK}-crit`, description: `${MARK} every row is a customer`, weight: 1, anchors: { 0: 'none', 2: 'half', 4: 'all' } }], passThreshold: 200 },
};
const all = [BUYER, SELLER, A, B, C];
const readersOf = (ps: readonly Party[]) => ps.map((p) => ({ recipient: p.address, publicKey: p.enc.publicKey }));

function bench(p: Party, name: string, s: TestSettlement, script: FakeScript = {}, over: Partial<AdjudicatorConfig> = {}) {
  const calls: JudgeRequest[] = [];
  const inner = fakeProvider(script);
  const adj = new Adjudicator({
    address: p.address, name, signingKey: p.key, encryptionSecretKey: p.enc.secretKey, seedSecret: keccak256(p.key), policy: defaultPolicy(`${name}/p1`), registry: reg, registryUri: 'file:///config/judges.yaml',
    fee: { min: tusd('25000000') }, domain: DOMAIN, provider: { complete: (r) => (calls.push(r), inner.complete(r)) }, settlement: s, trustedAdjudicators: [A.address, B.address, C.address], ...over,
  });
  s.register({ ...adj.registration(), pool: {} as never, poolTermsHash: `0x${'00'.repeat(32)}`, status: 'active' });
  return { adj, calls };
}

async function sealedOffer(adj: Adjudicator, o: { acceptance?: unknown; timing?: Partial<Commitment['timing']>; readers?: readonly Party[]; level?: 'private' | 'judgment'; edit?: (c: SealedCommitment) => SealedCommitment } = {}) {
  const base = makeCommitment({ primary: A.address, fallback: B.address, appeal: C.address, policyHash: policyHashOf(adj.policy), registryHash: reg.hash, buyer: BUYER, seller: SELLER, ...(o.timing ? { timing: o.timing } : {}), acceptance: (o.acceptance ?? ACCEPTANCE) as AcceptanceSpec });
  const terms = { ...termsOf(base), deliverable: { ...base.deliverable, description: `${MARK} customers`, sellerEncryptionPublicKey: encodePublicKey(SELLER.enc.publicKey) }, disclosure: { level: o.level ?? 'private' } } as ReturnType<typeof termsOf> & Commitment;
  const { sealed, id } = await sealTerms(terms, readersOf(o.readers ?? all));
  const c = { ...sealed, id, signatures: base.signatures } as SealedCommitment;
  return { c: (o.edit ? o.edit(c) : c) as unknown as Commitment, id, terms };
}

describe('a primary opens sealed terms before it accepts (ADR-0024 §5)', () => {
  it.each(['private', 'judgment'] as const)('accepts a %s offer it can open and judge, and judges the opened contract with names by position', async (level) => {
    const s = new TestSettlement();
    const { adj, calls } = bench(A, 'bench-a', s);
    bench(B, 'bench-b', s);
    bench(C, 'bench-c', s);
    const { c, id } = await sealedOffer(adj, { level });
    s.offer(c);
    expect((await adj.runOnce()).accepted).toEqual([id]);
    s.fund(id);
    s.at('2026-11-01T09:59:00Z');
    await s.deliver(id, CSV, readersOf([A, B, C, BUYER]));
    expect((await adj.runOnce()).decided).toEqual([{ commitmentId: id, role: 'primary', outcome: 'accept' }]);
    expect(calls.length).toBeGreaterThan(0);
    for (const r of calls) {
      expect(r.user + r.system).toContain(`${MARK} every row is a customer`);
      expect(r.user + r.system).toContain('criterion-1');
      expect(r.user + r.system).not.toContain(`${MARK}-crit`);
    }
    const [record] = [...s.records.values()];
    expect(JSON.stringify(record)).not.toContain(MARK);
    expect(record!.deterministic.map((x) => x.checkId)).toEqual(['check-1', 'check-2']);
    for (const p of [BUYER, SELLER]) expect((await openJudgmentNotes(record!, p.address, p.enc.secretKey))!.deterministic.map((x) => x.checkId)).toContain('check-2');
  });

  const garble = (part: 'deliverable' | 'acceptance') => (c: SealedCommitment): SealedCommitment => ({ ...c, privateTerms: { ...c.privateTerms, [part]: { ...c.privateTerms[part], ciphertext: `${c.privateTerms[part].ciphertext.slice(0, -4)}AAAA` } } });
  const cases: Array<[string, Parameters<typeof sealedOffer>[1], RegExp]> = [
    ['no envelope for the fallback', { readers: [BUYER, SELLER, A, C] }, /no usable envelope for 0x[0-9a-f]{40}: seal/],
    ['no envelope for the appeal adjudicator', { readers: [BUYER, SELLER, A, B] }, /no usable envelope for/],
    ['no envelope for the primary', { readers: [BUYER, B, C] }, /no usable envelope for/],
    ['an envelope sealed to another key', { readers: [{ ...A, enc: BUYER.enc }, B, C] }, /do not open for .* \(unwrap_failed\)/],
    ['a changed deliverable', { edit: garble('deliverable') }, /do not open for .* \(decrypt_failed\)/],
    ['a changed acceptance', { edit: garble('acceptance') }, /do not open for .* \(decrypt_failed\)/],
    ['the two parts swapped', { edit: (c) => ({ ...c, privateTerms: { deliverable: { ...c.privateTerms.deliverable, ciphertext: c.privateTerms.acceptance.ciphertext, envelopes: c.privateTerms.acceptance.envelopes }, acceptance: c.privateTerms.acceptance } }) }, /do not open for .* \(decrypt_failed\)/],
    ['a body outside the schema', { acceptance: { ...ACCEPTANCE, [`${MARK}-extra`]: true } }, /bodies do not fit the commitment schema$/],
    ['two checks with one ID', { acceptance: { ...ACCEPTANCE, deterministicChecks: [ACCEPTANCE.deterministicChecks[0], ACCEPTANCE.deterministicChecks[0]] } }, /bodies do not fit the commitment schema$/],
    ['a check kind it does not run', { acceptance: { ...ACCEPTANCE, deterministicChecks: [{ id: `${MARK}-new`, type: 'made_up_kind', required: true }] } }, /bodies do not fit the commitment schema$/],
    ['a reference file it cannot read', { acceptance: { ...ACCEPTANCE, deterministicChecks: [{ id: `${MARK}-ref`, type: 'reference_row_match_min', required: true, reference: { uri: `https://x.test/${MARK}/sha256:${'ab'.repeat(32)}`, sha256: `sha256:${'ab'.repeat(32)}` }, keyColumn: `${MARK}-key`, minBps: 9000 }] } }, /a check in the sealed terms names is not one it can read/],
  ];
  it.each(cases)('declines %s, and the reason quotes nothing from inside', async (_name, over, why) => {
    const s = new TestSettlement();
    const { adj } = bench(A, 'bench-a', s);
    const { c, id } = await sealedOffer(adj, over);
    s.offer(c);
    const { declined } = await adj.runOnce();
    expect(declined).toEqual([{ commitmentId: id, reason: expect.stringMatching(why) }]);
    expect(declined[0]!.reason).not.toContain(MARK);
    expect(declined[0]!.reason).not.toContain('abab');
    expect(s.submitted).toEqual([]);
    expect((await adj.declines(c, 'primary'))?.detail).toBe(declined[0]!.reason);
  });
});

describe('the other adjudicators', () => {
  it('asked ahead of its turn, a fallback or appeal adjudicator answers from the visible terms and opens nothing', async () => {
    const s = new TestSettlement();
    const a = bench(A, 'bench-a', s);
    const b = bench(B, 'bench-b', s, {}, { policy: a.adj.policy });
    const { c } = await sealedOffer(a.adj, { acceptance: { ...ACCEPTANCE, [`${MARK}-extra`]: true } });
    for (const role of ['fallback', 'appeal'] as const) expect(await b.adj.declines(c, role)).toBeNull();
  });

  it('a fallback whose envelope does not open signs nothing and says so without content', async () => {
    const s = new TestSettlement();
    const a = bench(A, 'bench-a', s);
    const b = bench(B, 'bench-b', s);
    bench(C, 'bench-c', s);
    const { c, id } = await sealedOffer(a.adj, { readers: [BUYER, SELLER, A, { ...B, enc: BUYER.enc }, C] });
    s.offer(c);
    expect((await a.adj.runOnce()).accepted).toEqual([id]);
    s.fund(id);
    s.at('2026-11-01T09:59:00Z');
    await s.deliver(id, CSV, readersOf([A, B, C, BUYER]));
    s.at('2026-11-01T10:02:30Z');
    const r = await b.adj.runOnce();
    expect(r.refused).toEqual([{ commitmentId: id, problem: { type: 'invalid_terms', detail: expect.stringMatching(/do not open for .* \(unwrap_failed\)/) } }]);
    expect(s.decisions(id)).toEqual([]);
  });
});

describe('a return for cure on a sealed deal (ADR-0062, crow#982)', () => {
  const BAD = `${MARK}-wrong,${MARK}-header\n1,${MARK}-cell\n`;
  const runs = async (level: 'private' | 'judgment', acceptance: AcceptanceSpec = ACCEPTANCE, appliesCure = true) => {
    const s = new TestSettlement();
    s.appliesCure = appliesCure;
    const { adj, calls } = bench(A, 'bench-a', s);
    bench(B, 'bench-b', s);
    bench(C, 'bench-c', s);
    const { c, id } = await sealedOffer(adj, { level, acceptance });
    s.offer(c);
    const reports = [await adj.runOnce()];
    s.fund(id);
    const deliver = async (work: string, at: string, mutate?: Parameters<TestSettlement['deliver']>[3]) => {
      s.at(at);
      await s.deliver(id, work, readersOf([A, B, C, BUYER]), mutate);
      const r = await adj.runOnce();
      reports.push(r);
      return r.decided.map((d) => d.outcome);
    };
    return { s, id, calls, reports, deliver };
  };

  it.each(['private', 'judgment'] as const)('%s: the cure, its record and the report quote nothing from the contract or the work, and the redelivery is judged', async (level) => {
    const { s, id, calls, reports, deliver } = await runs(level);
    expect(await deliver(BAD, '2026-11-01T09:50:00Z')).toEqual(['cure']);
    expect(s.state(id).kind).toBe('Held');
    expect(calls).toHaveLength(0);
    const [cure] = [...s.records.values()];
    expect(cure!.aggregate.reasons[0]).toBe('required deterministic check failed: check-1');
    expect(cure!.deterministic.map((x) => x.checkId)).toEqual(['check-1', 'check-2']);
    expect((await openJudgmentNotes(cure!, SELLER.address, SELLER.enc.secretKey))!.deterministic.map((x) => x.checkId)).toContain('check-1');
    expect(await deliver(CSV, '2026-11-01T09:55:00Z')).toEqual(['accept']);
    expect(JSON.stringify([reports, [...s.records.values()], s.decisions(id)])).not.toContain(MARK);
  });

  it('reads the cap inside the sealed acceptance: at the cap the defect rejects, still quoting nothing', async () => {
    const { s, id, reports, deliver } = await runs('private', { ...ACCEPTANCE, cureCap: 1 });
    expect(await deliver(BAD, '2026-11-01T09:50:00Z')).toEqual(['cure']);
    expect(await deliver(`${BAD}2,${MARK}-again\n`, '2026-11-01T09:55:00Z')).toEqual(['reject']);
    expect(JSON.stringify([reports, [...s.records.values()], s.decisions(id)])).not.toContain(MARK);
  });

  it('the older cure notice, where settlement applies no cure, quotes nothing either', async () => {
    const { s, reports, deliver } = await runs('private', ACCEPTANCE, false);
    expect(await deliver(CSV, '2026-11-01T09:50:00Z', (d) => ({ ...d, plaintextSha256: `sha256:${'ab'.repeat(32)}` }))).toEqual([]);
    expect(reports.at(-1)!.cured).toHaveLength(1);
    expect(JSON.stringify([reports, [...s.records.values()]])).not.toContain(MARK);
  });
});

describe('what an adjudicator keeps of a sealed deal', () => {
  it("a panel result waiting for its record is kept sealed to the adjudicator's own key, and a restart reads it and judges no second time", async () => {
    const s = new TestSettlement();
    const rows = new Map<string, KeptJudgment | KeptDraft>();
    const judgedStore: JudgedStore = { get: async (k) => structuredClone(rows.get(k)), put: async (k, v) => void rows.set(k, structuredClone(v)) };
    let failures = 1;
    const random = (n: number) => {
      if (n === 32 && failures-- > 0) throw new Error('no randomness');
      return systemRandom(n);
    };
    const { adj, calls } = bench(A, 'bench-a', s, {}, { judgedStore, random });
    bench(B, 'bench-b', s);
    bench(C, 'bench-c', s);
    const { c, id } = await sealedOffer(adj);
    s.offer(c);
    await adj.runOnce();
    s.fund(id);
    s.at('2026-11-01T09:59:00Z');
    await s.deliver(id, CSV, readersOf([A, B, C, BUYER]));
    expect((await adj.runOnce()).decided).toEqual([]);
    const [key, draft] = [...rows.entries()].find(([k]) => k.endsWith('|draft'))!;
    expect(draft).toMatchObject({ kind: 'draft-sealed' });
    expect(JSON.stringify([...rows])).not.toMatch(/mk-sealed|columns|rows, /);
    const judged = calls.length;
    const restarted = bench(A, 'bench-a', s, {}, { judgedStore });
    expect((await restarted.adj.runOnce()).decided).toEqual([{ commitmentId: id, role: 'primary', outcome: 'accept' }]);
    expect([judged > 0, restarted.calls.length]).toEqual([true, 0]);
    expect(key.startsWith(`${id}|`)).toBe(true);
  });

  it('names the reference files a sealed deal uses, and nothing for a deal it cannot open', async () => {
    const s = new TestSettlement();
    const { adj } = bench(A, 'bench-a', s);
    const sha = `sha256:${'cd'.repeat(32)}`;
    const { c } = await sealedOffer(adj, { acceptance: { ...ACCEPTANCE, deterministicChecks: [{ id: 'ref', type: 'reference_row_match_min', required: true, reference: { uri: `https://x.test/${sha}`, sha256: sha }, keyColumn: 'k', minBps: 1 }] } });
    expect(await adj.filesNamed(c)).toEqual([sha]);
    const shut = await sealedOffer(adj, { readers: [BUYER, SELLER] });
    expect(await adj.filesNamed(shut.c)).toBeNull();
  });

  it('names by position leaves everything else as the parties wrote it', () => {
    const named = namedByPosition(ACCEPTANCE);
    const strip = (a: AcceptanceSpec) => JSON.parse(JSON.stringify(a, (k, v: unknown) => (k === 'id' ? undefined : v))) as unknown;
    expect(strip(named)).toEqual(strip(ACCEPTANCE));
    expect([...named.deterministicChecks, ...named.rubric.criteria].map((x) => x.id)).toEqual(['check-1', 'check-2', 'criterion-1']);
  });
});

describe('attack.impossible-date-sealed-deal (crow#1255): a private deal stored as 31 November, before the parser refused it', () => {
  const timing = { offerExpiresAt: '2026-11-28T00:00:00Z', fundBy: '2026-11-29T00:00:00Z', deliverBy: '2026-12-01T00:00:00Z', judgeBy: '2026-12-02T00:00:00Z', fallbackBy: '2026-12-03T00:00:00Z' };

  it.each(['primary', 'fallback'])('the %s still opens it and decides', async (role) => {
    const s = new TestSettlement();
    const primary = bench(A, 'bench-a', s).adj;
    const fallback = bench(B, 'bench-b', s, {}, { policy: primary.policy }).adj;
    bench(C, 'bench-c', s);
    const { c, id } = await sealedOffer(primary, { timing });
    s.offer(c);
    expect((await primary.runOnce()).accepted).toEqual([id]);
    s.fund(id);
    const stored = s.cases.get(id)!;
    stored.commitment = { ...stored.commitment, timing: { ...stored.commitment.timing, deliverBy: '2026-11-31T00:00:00Z' } };
    stored.state = { ...stored.state, terms: termsOf(stored.commitment) } as typeof stored.state;
    s.at('2026-11-01T09:59:00Z');
    await s.deliver(id, CSV, readersOf([A, B, C, BUYER]));
    const decided: unknown[] = [];
    if (role === 'primary') decided.push(...(await primary.runOnce()).decided);
    else
      for (const at of ['2026-12-02T00:00:10Z', '2026-12-02T00:01:10Z']) {
        s.at(at);
        decided.push(...(await fallback.runOnce()).decided);
      }
    expect(decided).toHaveLength(1);
  });
});

describe('what the reader of stored terms still holds (crow#1255)', () => {
  it('attack.sealed-text-skips-its-limit: declines a private offer whose criterion is a time with 5,000 zeros', async () => {
    const s = new TestSettlement();
    const { adj, calls } = bench(A, 'bench-a', s);
    const long = { ...ACCEPTANCE, rubric: { ...ACCEPTANCE.rubric, criteria: [{ ...ACCEPTANCE.rubric.criteria[0]!, description: `2027-03-01T00:00:00.${'0'.repeat(5_000)}Z` }] } };
    s.offer((await sealedOffer(adj, { acceptance: long })).c);
    expect((await adj.runOnce()).accepted).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('attack.last-second-of-9999: accepts and judges a private deal whose last date falls in year 10000 in UTC', async () => {
    const s = new TestSettlement();
    const { adj } = bench(A, 'bench-a', s);
    bench(B, 'bench-b', s);
    bench(C, 'bench-c', s);
    const { c, id } = await sealedOffer(adj, { timing: { fallbackBy: '9999-12-31T23:59:59-00:01' } });
    s.offer(c);
    expect((await adj.runOnce()).accepted).toEqual([id]);
    s.fund(id);
    s.at('2026-11-01T09:59:00Z');
    await s.deliver(id, CSV, readersOf([A, B, C, BUYER]));
    expect((await adj.runOnce()).decided).toHaveLength(1);
  });
});
