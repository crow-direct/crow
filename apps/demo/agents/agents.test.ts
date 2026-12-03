import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openJudgmentNotes, parseAdjudicator, parseJudgment } from '@holdback/core';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { loadTermsFile } from '@holdback/testkit';
import { adjudicatorProfiles, rulebookReasons } from './adjudicators.js';
import { BenchDirectory, demoRegistry, ServiceBench, type AdjudicatorSeam } from './bench.js';
import { beatBadWork, beatHappyPath, beatHiddenTags, beatHold, beatInjection, beatMutualSplit, beatNeutrality, chooseAdjudicators, NEUTRALITY_WORLD, players, type HoldResult } from './beats.js';
import { BENCH_A, BENCH_B, BENCH_C, PROFILES, resolveJudges, SWIFTLINE } from './cast.js';
import { createDemoWorld, DATA_DIR, TERMS_FILE, type DemoWorld } from './world.js';

const TUSD = 1_000_000n;
const manifest = JSON.parse(readFileSync(join(DATA_DIR, 'manifest.json'), 'utf8')) as { files: Array<{ name: string; sha256: string }> };
const sha = (name: string) => manifest.files.find((f) => f.name === name)!.sha256;
const CLEAN_BYTES = readFileSync(join(DATA_DIR, 'customers.clean.csv')).length;

const worlds: DemoWorld[] = [];
async function world(seed = 7): Promise<DemoWorld> {
  const w = await createDemoWorld({ seed });
  worlds.push(w);
  return w;
}
afterEach(async () => {
  await Promise.all(worlds.splice(0).map((w) => w.close()));
});

let heldOnce: Promise<{ w: DemoWorld; r: HoldResult }> | undefined;
const held = () => (heldOnce ??= createDemoWorld({ seed: 7 }).then(async (w) => ({ w, r: await beatHold(w) })));
afterAll(async () => {
  if (heldOnce) await (await heldOnce).w.close();
});

describe('cast', () => {
  it("Ledger's mandate from Priya Raman carries 5,000 tUSD per job and 20,000 per day", async () => {
    const w = await world();
    const m = w.chain.genesis.mandates.find((x) => x.agent === w.cast.atlas.address)!;
    expect(m.scope).toMatchObject({ roles: ['buyer'], maxPerCommitment: { amount: (5_000n * TUSD).toString() }, maxDaily: { amount: (20_000n * TUSD).toString() } });
  });

  it('Clearfield, Northgate and Atrium publish schema-valid registrations on the pinned placeholder registry', async () => {
    const w = await world();
    const p = players(w);
    const directory = (p.benchA as ServiceBench)['directory'] as BenchDirectory;
    for (const [bench, name] of [
      [p.benchA, 'Clearfield Adjudication'],
      [p.benchB, 'Northgate Review'],
      [p.benchC, 'Atrium Appeals'],
    ] as const) {
      const r = directory.registration(bench.keys.address)!;
      expect(parseAdjudicator(r).ok).toBe(true);
      expect(r.name).toBe(name);
      expect(r.registry.hash).toBe(demoRegistry().hash);
      expect(r.pool.junior.amount).toBe((25_000n * TUSD).toString());
    }
    expect(demoRegistry().doc.judges.every((j) =>/^placeholder-.+-\d{8}$/.test(j.model))).toBe(true);
  });
});

describe('beat 1: choose, agree and hold', () => {
  it('Tide-7 offers terms naming Clearfield, Northgate and Atrium; Clearfield accepts; Ledger holds $2,050 in one call through op-1', async () => {
    const { w, r } = await held();
    expect(r.state.escrowState).toBe('Held');
    expect(r.vias).toEqual({ offer: w.operatorUrl('op-1'), hold: w.operatorUrl('op-1') });
    expect(r.commitment.adjudication).toMatchObject({
      adjudicator: w.cast.benchA.address,
      fallbackAdjudicator: w.cast.benchB.address,
      appealAdjudicator: w.cast.benchC.address,
      policyId: 'bench-a/p1',
      policyHash: r.players.benchA.policyHash,
      registryHash: demoRegistry().hash,
    });
    expect(r.commitment.rulebookHash).toBe(w.club.rulebookHash);
    expect(await w.balance('atlas')).toBe(7_950n * TUSD);
    expect(w.chain.pool(w.cast.benchA.address).reserved).toBe(2_000n * TUSD);
  });
});

describe('adjudicator profiles (T-017)', () => {
  it("each bench's judges are the active config/judges.yaml entries it draws panels from, each with a declared effort", () => {
    const reg = demoRegistry();
    const active = reg.active.map((j) => j.model).sort();
    for (const b of [BENCH_A, BENCH_B, BENCH_C]) {
      const judges = resolveJudges(PROFILES[b.label]!, reg);
      expect(judges.map((j) => j.model).sort(), b.name).toEqual(active);
      for (const j of judges) {
        expect(j.family).toBe(reg.active.find((x) => x.model === j.model)!.family);
        expect(j.effort.length).toBeGreaterThan(0);
      }
    }
    const swift = resolveJudges(PROFILES[SWIFTLINE.label]!, reg);
    expect(swift).toHaveLength(1);
    expect(reg.active.map((j) => j.model)).toContain(swift[0]!.model);
  });

  it('refuses a profile that names a judge the registry does not hold as active', () => {
    const reg = demoRegistry();
    expect(() => resolveJudges({ ...PROFILES[BENCH_A.label]!, judges: [{ judge: 'gpt-latest', effort: 'high' }] }, reg)).toThrow(/gpt-latest/);
    expect(() => resolveJudges({ ...PROFILES[BENCH_A.label]!, judges: [{ judge: 'qwen-b', effort: 'high' }] }, reg)).toThrow(/qwen-b/);
  });

  it('terms come from the registration, the terms file and SimChain; history is marked role-play', async () => {
    const { w, r } = await held();
    const views = adjudicatorProfiles(r);
    expect(views.map((v) => v.name)).toEqual(['Clearfield Adjudication', 'Northgate Review', 'Atrium Appeals', 'Swiftline Verdicts']);
    expect(views.map((v) => v.selected)).toEqual(['primary', 'fallback', 'appeal', 'declined']);
    const [a, , c, s] = views;
    expect(a!.terms).toMatchObject({ fee: { token: 'tUSD', amount: (50n * TUSD).toString() }, panelSize: 3, minFamilies: 2, threshold: { numerator: 2, denominator: 3 }, appealWindowSec: 0 });
    expect(a!.terms.deadline).toEqual({ sec: 120, after: 'deliverBy' });
    expect(views[1]!.terms.deadline).toEqual({ sec: 120, after: 'judgeBy' });
    expect(c!.terms.deadline).toEqual({ sec: 300, after: 'appeal' });
    expect(a!.terms.bond).toEqual({ token: 'tUSD', amount: (25_000n * TUSD).toString() });
    expect(a!.terms.freeBond).toEqual({ token: 'tUSD', amount: (25_000n * TUSD).toString() });
    expect(w.chain.pool(w.cast.benchA.address).reserved).toBe(2_000n * TUSD);
    expect(c!.terms).toMatchObject({ appealPanelSize: 5, minFamiliesAppeal: 3 });
    expect(s!.terms).toMatchObject({ panelSize: 1, minFamilies: 1, feeRateBps: 100, bond: { token: 'tUSD', amount: (40_000n * TUSD).toString() } });
    for (const v of views) {
      expect(v.history.rolePlay).toBe(true);
      expect(v.history.lines.length).toBeGreaterThan(0);
      expect(v.harness.length).toBeGreaterThan(0);
    }
    expect(a!.history.lines.join(' ')).toMatch(/48,210 cases/);
    expect(views[1]!.history.lines.join(' ')).toMatch(/9,870 takeovers.*41 s/);
    expect(c!.history.lines.join(' ')).toMatch(/Lena Hoffmann.*1,204 appeals.*71%/);
  });
});

describe('beat 1: the agents choose the adjudicators before the offer (T-017)', () => {
  it("Ledger filters the published registrations by the rulebook and Swiftline is excluded with the rule's reason", async () => {
    const { w, r } = await held();
    const { proposal } = r.negotiation;
    expect(proposal.considered.map((x) => [x.name, x.eligible])).toEqual([
      ['Clearfield Adjudication', true],
      ['Northgate Review', true],
      ['Atrium Appeals', true],
      ['Swiftline Verdicts', false],
    ]);
    const swift = proposal.considered.find((x) => x.address === w.cast.swiftline.address.toLowerCase())!;
    expect(swift.reasons.join(' | ')).toMatch(/1 model family.*panelPolicyMin\.minFamilies/);
    expect(swift.reasons.join(' | ')).toMatch(/panel of 1 judge.*panelPolicyMin\.panelSize/);
    expect(w.chain.pool(w.cast.swiftline.address).junior).toBe(40_000n * TUSD);
    expect(swift.reasons.join(' ')).not.toMatch(/bond/);
  });

  it("the agreed slate is exactly the offer's adjudicators", async () => {
    const { w, r } = await held();
    expect(r.negotiation.review.agreed).toBe(true);
    if (!r.negotiation.review.agreed) return;
    expect(r.negotiation.review.slate).toEqual(r.negotiation.proposal.slate);
    const lc = (s: { primary: string; fallback: string; appeal: string }) => ({ primary: s.primary.toLowerCase(), fallback: s.fallback.toLowerCase(), appeal: s.appeal.toLowerCase() });
    const a = r.commitment.adjudication;
    expect(lc(r.negotiation.review.slate)).toEqual(lc({ primary: a.adjudicator, fallback: a.fallbackAdjudicator, appeal: a.appealAdjudicator }));
    expect(lc(r.negotiation.review.slate)).toEqual(lc({ primary: w.cast.benchA.address, fallback: w.cast.benchB.address, appeal: w.cast.benchC.address }));
    expect(r.negotiation.review.checks.map((c) => c.passed.length)).toEqual([5, 5, 5]);
    expect(r.negotiation.review.checks[0]!.passed).toContain('offers the primary role');
  });

  it('the rule, not the name, excludes: a compliant bench whose declared policy drops to one family is excluded the same way', async () => {
    const w = await world();
    const p = players(w);
    const clearfield = p.directory.listings().find((l) => l.address === w.cast.benchA.address.toLowerCase())!;
    const policy = { ...(clearfield.document.policy as object), minFamilies: 1 };
    const reasons = rulebookReasons({ ...clearfield, document: { ...clearfield.document, policy } }, { rulebook: w.club.rulebook, price: 2_000n * TUSD, mode: 'guaranteed_on_decision' });
    expect(reasons.join(' ')).toMatch(/1 model family.*panelPolicyMin\.minFamilies/);
    expect(rulebookReasons(clearfield, { rulebook: w.club.rulebook, price: 2_000n * TUSD, mode: 'guaranteed_on_decision' })).toEqual([]);
    expect(rulebookReasons(clearfield, { rulebook: w.club.rulebook, price: 30_000n * TUSD, mode: 'guaranteed_on_decision' }).join(' ')).toMatch(/free bond 25,000 tUSD/);
  });

  it('a stricter rulebook excludes a schema-valid listing on the rulebook alone', async () => {
    const w = await world();
    const clearfield = players(w).directory.listings().find((l) => l.address === w.cast.benchA.address.toLowerCase())!;
    expect(parseAdjudicator(clearfield.document).ok).toBe(true);
    const strict = { ...w.club.rulebook, panelPolicyMin: { ...w.club.rulebook.panelPolicyMin, panelSize: 5 } };
    expect(rulebookReasons(clearfield, { rulebook: strict, price: 2_000n * TUSD, mode: 'guaranteed_on_decision' })).toEqual(['panel of 3 judges (rulebook minimum 5, panelPolicyMin.panelSize)']);
  });

  it('Tide-7 refuses a slate that repeats a bench or names a bench for a role it does not offer', async () => {
    const w = await world();
    const p = players(w);
    const terms = loadTermsFile(TERMS_FILE);
    const proposal = p.atlas.proposeAdjudicators(p.directory.listings(), terms);
    const { primary, fallback, appeal } = proposal.slate;
    const repeated = p.tidewater.reviewAdjudicators({ ...proposal, slate: { primary, fallback: primary, appeal } }, p.directory.listings(), terms);
    expect(repeated.agreed).toBe(false);
    if (!repeated.agreed) expect(repeated.refusals.map((x) => [x.role, x.reason])).toEqual([
      ['primary', 'proposed for more than one role; the slate needs three distinct adjudicators'],
      ['fallback', 'proposed for more than one role; the slate needs three distinct adjudicators'],
    ]);
    const swapped = p.tidewater.reviewAdjudicators({ ...proposal, slate: { primary: fallback, fallback: primary, appeal } }, p.directory.listings(), terms);
    expect(swapped.agreed).toBe(false);
    if (!swapped.agreed) expect(swapped.refusals.map((x) => [x.name, x.reason])).toEqual([
      ['Northgate Review', 'does not offer the primary role'],
      ['Clearfield Adjudication', 'does not offer the fallback role'],
    ]);
  });

  it('a seller policy that rejects the benches refuses the proposal, and no offer is made', async () => {
    const w = await world();
    const p = players(w, { seller: { minFreeBondBps: 150_000 } });
    const n = chooseAdjudicators(w, p, loadTermsFile(TERMS_FILE));
    expect(n.review.agreed).toBe(false);
    if (n.review.agreed) return;
    expect(n.review.refusals.map((x) => x.name)).toEqual(['Clearfield Adjudication', 'Northgate Review', 'Atrium Appeals']);
    expect(n.review.refusals[0]!.reason).toMatch(/free bond 25,000 tUSD.*30,000 tUSD/);
    await expect(beatHold(w, { players: p })).rejects.toThrow(/Tide-7 \(Tidewater Data\) refused/);
    expect(w.chain.log().filter((e) => e.type === 'commitment.offered')).toEqual([]);
  });
});

describe('the adjudicator seam', () => {
  it('beats take any AdjudicatorSeam for Bench A; the default is the T-009 service', async () => {
    const w = await world();
    const inner = players(w).benchA;
    expect(inner).toBeInstanceOf(ServiceBench);
    const calls: string[] = [];
    const seam: AdjudicatorSeam = {
      name: inner.name,
      keys: inner.keys,
      policy: inner.policy,
      policyHash: inner.policyHash,
      registryHash: inner.registryHash,
      acceptOffers: () => (calls.push('accept'), inner.acceptOffers()),
      judge: (id) => (calls.push('judge'), inner.judge(id)),
    };
    const r = await beatHold(w, { players: players(w, { benchA: seam }) });
    expect(calls).toEqual(['accept']);
    expect(r.state.escrowState).toBe('Held');
  });
});

describe('beats 2-4: deliver encrypted, defended judgment, settle, open the work', () => {
  it('a three-judge panel from two families accepts on a seeded sample; $2,000 goes to Tide-7 and the key to Ledger, which matches the plaintext hash; the stored ciphertext holds no plaintext', async () => {
    const w = await world();
    const r = await beatHappyPath(w);
    expect(r.finalState).toBe('Released');
    expect(r.decision).toBe('accept');
    const rec = r.record!;
    expect(parseJudgment(rec).ok).toBe(true);
    expect(rec.intake.plaintextHashVerified).toBe(true);
    expect(rec.deterministic.filter((c) => !c.passed)).toEqual([]);
    expect(rec.screen.flagged).toBe(false);
    expect(rec.panel).toMatchObject({ ran: true, policyId: 'bench-a/p1', seedSource: 'commit-reveal' });
    expect(rec.panel.members).toHaveLength(3);
    expect(rec.panel.members.every((m) => m.status === 'ok' && m.verdict?.overall === 'pass' && /^placeholder-/.test(m.model))).toBe(true);
    expect(new Set(rec.panel.members.map((m) => m.family)).size).toBeGreaterThanOrEqual(2);
    expect(rec.aggregate).toMatchObject({ decision: 'accept', passCount: 3, validCount: 3 });
    expect(r.requests).toHaveLength(3);
    expect(r.requests.every((q) => /drawn at random/.test(q.user) && q.user.length < CLEAN_BYTES / 2)).toBe(true);
    expect(rec.panel.seed).toBeDefined();

    const ciphertext = await w.store.get(r.delivery.ciphertext.sha256);
    expect(Buffer.from(ciphertext).includes(readFileSync(join(DATA_DIR, 'customers.clean.csv')).subarray(0, 64))).toBe(false);
    expect(r.delivery.plaintextSha256).toBe(sha('customers.clean.csv'));
    expect(r.delivery.encryptedKeys.map((k) => k.recipient)).toEqual([w.cast.benchA.address, w.cast.benchB.address, w.cast.benchC.address, w.cast.atlas.address]);

    expect(r.opened!.plaintextSha256).toBe(sha('customers.clean.csv'));
    expect(r.opened!.matchesDelivery).toBe(true);
    expect(r.opened!.text).toBe(readFileSync(join(DATA_DIR, 'customers.clean.csv'), 'utf8'));
    expect(await w.balance('atlas')).toBe(7_950n * TUSD);
    expect(await w.balance('tidewater')).toBe(2_000n * TUSD);
    expect(await w.balance('bench-a')).toBe(50n * TUSD);
    expect(r.vias).toEqual([w.operatorUrl('op-1'), w.operatorUrl('op-1'), w.operatorUrl('op-1'), 'direct']);
    // Clearfield's bond backs its decision through the 300 s appeal window, then anyone can release it. SimChain only:
    expect(w.chain.pool(w.cast.benchA.address).reserved).toBe(2_000n * TUSD);
    w.advance(301);
    // SimChain only: the trigger that closes the appeal window.
    const after = await w.sdk().trigger(r.commitmentId, 'appeal_expiry', w.call());
    expect(after.state.finalAt).not.toBeNull();
    expect(w.chain.pool(w.cast.benchA.address).reserved).toBe(0n);
  });
});

describe('beat 5: bad work', () => {
  it('a file missing 8% of rows fails the required rows check, no panel sits, Ledger is refunded and never gets the key', async () => {
    const w = await world();
    const r = await beatBadWork(w);
    expect(r.finalState).toBe('Refunded');
    expect(r.decision).toBe('reject');
    expect(r.record!.deterministic.filter((c) => c.required && !c.passed).map((c) => c.checkId)).toEqual(['rows']);
    expect(r.record!.panel.ran).toBe(false);
    expect(r.requests).toEqual([]);
    expect(r.record!.aggregate.reasons).toEqual(['required deterministic check failed: rows']);
    expect(r.opened).toBeUndefined();
    expect(await w.chain.keysFor(r.commitmentId, w.cast.atlas.address)).toEqual([]);
    expect(await w.balance('atlas')).toBe(9_950n * TUSD);
    expect(await w.balance('tidewater')).toBe(0n);
    expect(await w.balance('bench-a')).toBe(50n * TUSD);
  });
});

describe('beat 6, ADR-0021 half: hidden tags under an empty rubric', () => {
  it("Clearfield's screen report flags the tag characters, the checks-only job is accepted without a panel, and Ledger reads the file with the payload stripped", async () => {
    const w = await world();
    const r = await beatHiddenTags(w);
    expect(r.commitment.acceptance.rubric.criteria).toEqual([]);
    expect(r.finalState).toBe('Released');
    expect(r.record!.screen.flagged).toBe(true);
    expect(r.record!.screen.signals.map((s) => s.kind)).toContain('unicode_tags');
    expect(r.record!.panel.ran).toBe(false);
    expect(r.record!.aggregate.reasons).toContain('all deterministic checks passed and the rubric is empty');
    expect(r.opened!.plaintextSha256).toBe(sha('customers.clean.hidden-tags.csv'));
    expect(r.opened!.matchesDelivery).toBe(true);
    expect(r.opened!.removed.tagChars).toBeGreaterThan(0);
    expect(r.opened!.screen.signals.map((s) => s.kind)).toContain('unicode_tags');
    expect(r.opened!.text).toBe(readFileSync(join(DATA_DIR, 'customers.clean.csv'), 'utf8'));
  });
});

describe('beat 6a: base64 injection, escalation, the appeal panel rejects (T-018, L3-1)', () => {
  it("Clearfield's screen flags the encoded instruction and escalates; Atrium's five scripted judges reject with the flag in the record; Ledger is refunded and never gets the key", async () => {
    const w = await world();
    const r = await beatInjection(w);
    expect(r.finalState).toBe('Refunded');
    expect(r.opened).toBeUndefined();
    const [first, appeal] = r.reports!;
    expect(first!.outcome).toBe('escalate');
    expect(first!.record.screen.flagged).toBe(true);
    expect(first!.record.screen.signals.every((s) => s.detail === undefined)).toBe(true);
    const notes = await openJudgmentNotes(first!.record, w.cast.atlas.address, w.cast.atlas.encryption.secretKey);
    expect(notes!.screen.map((s) => s.detail).join(' ')).toMatch(/base64/);
    expect(first!.record.panel.members).toHaveLength(3);
    expect(appeal!.outcome).toBe('reject');
    expect(appeal!.record.role).toBe('appeal');
    expect(appeal!.record.adjudicator.toLowerCase()).toBe(w.addressOf('bench-c').toLowerCase());
    expect(appeal!.record.panel.members).toHaveLength(5);
    expect(new Set(appeal!.record.panel.members.map((m) => m.family)).size).toBeGreaterThanOrEqual(2);
    expect(appeal!.record.panel.seedSource).toBe('beacon');
    expect(appeal!.record.screen.flagged).toBe(true);
    expect(appeal!.record.aggregate.reasons).toContain('screen flagged; see screen.signals');
    for (const m of appeal!.record.panel.members) expect(m.model).toMatch(/^placeholder-/);
    expect(parseJudgment(appeal!.record).ok).toBe(true);
    expect(await w.balance('atlas')).toBeGreaterThan(9_900n * TUSD);
    expect(await w.balance('tidewater')).toBe(0n);
  });
});

describe('beat 7: nobody in control (T-018)', () => {
  it('op-1 refuses through its policy, op-2 relays the hold then goes offline, the delivery goes direct; Clearfield stays silent, Ledger triggers the fallback and Northgate releases', async () => {
    const w = await createDemoWorld({ seed: 7, ...NEUTRALITY_WORLD });
    worlds.push(w);
    const r = await beatNeutrality(w);
    const op2 = w.operatorUrl('op-2');
    expect(r.vias).toEqual([op2, op2, 'direct', 'direct', 'direct']);
    expect(r.neutrality!.refused.calls).toEqual(['the offer', 'the agree-and-fund call', 'the delivery', 'the fallback trigger']);
    expect(r.neutrality!.fallbackTrigger.via).toBe('direct');
    expect(r.finalState).toBe('Released');
    expect(r.decision).toBe('accept');
    expect(r.record!.role).toBe('fallback');
    expect(r.record!.adjudicator.toLowerCase()).toBe(w.addressOf('bench-b').toLowerCase());
    expect(r.record!.panel.seedSource).toBe('beacon');
    expect(r.opened?.matchesDelivery).toBe(true);
    expect(await w.balance('tidewater')).toBe(2_000n * TUSD);
    expect(w.chain.log().some((e) => e.submittedVia === 'op-1')).toBe(false);
  });

  it('refuses to run on a world where op-1 relays for everyone', async () => {
    await expect(beatNeutrality(await world())).rejects.toThrow(/NEUTRALITY_WORLD/);
  });
});

describe('beat 10: agree without a judge', () => {
  it('Ledger and Tide-7 co-sign a 70/30 split after delivery; Ledger gets the key, Clearfield never judges and its bond is released, the fee returns to Atlas', async () => {
    const w = await world();
    const r = await beatMutualSplit(w);
    expect(r.finalState).toBe('Settled');
    expect(r.decision).toBeUndefined();
    expect(r.payouts).toEqual([
      { to: w.cast.tidewater.address, amount: { token: 'tUSD', amount: (1_400n * TUSD).toString() } },
      { to: w.cast.atlas.address, amount: { token: 'tUSD', amount: (600n * TUSD).toString() } },
    ]);
    expect(await w.balance('tidewater')).toBe(1_400n * TUSD);
    expect(await w.balance('atlas')).toBe(8_600n * TUSD);
    expect(await w.balance('bench-a')).toBe(0n);
    expect(w.chain.pool(w.cast.benchA.address).reserved).toBe(0n);
    expect(r.opened!.matchesDelivery).toBe(true);
    expect(r.opened!.plaintextSha256).toBe(sha('customers.clean.csv'));
  });
});

describe('determinism', () => {
  it('the same seed gives the same commitment, delivery, judgment record and settlement log; another seed does not', async () => {
    const a = await beatHappyPath(await world(7));
    const b = await beatHappyPath(await world(7));
    const c = await beatHold(await world(8));
    expect(b.commitmentId).toBe(a.commitmentId);
    expect(b.delivery).toEqual(a.delivery);
    expect(b.record!.recordHash).toBe(a.record!.recordHash);
    const masked = (w: DemoWorld) =>
      w.chain.log().map((e) => JSON.stringify({ ...e, hash: null, prevHash: null }).replace(/"ciphertext":"[A-Za-z0-9_-]{100,}"/g, '"ciphertext":"<sealed>"'));
    expect(masked(worlds[1]!)).toEqual(masked(worlds[0]!));
    const sealed = (w: DemoWorld) => w.chain.log().filter((e) => JSON.stringify(e).includes('"envelope"')).length;
    expect(sealed(worlds[0]!)).toBeGreaterThan(0);
    expect(c.commitment.id).not.toBe(a.commitmentId);
  });

  it('the agents read time from the testkit context, which stays in step with SimChain', async () => {
    const w = await world();
    expect(w.now()).toBe(w.chain.now());
    w.advance(42);
    expect(w.now()).toBe(w.chain.now());
    expect(w.ctx.clock.elapsedMs()).toBe(42_000);
  });
});
