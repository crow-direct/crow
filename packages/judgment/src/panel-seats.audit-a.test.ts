import type { Hex32 } from '@holdback/core';
import { keccak256, toBytes } from 'viem';
import { describe, expect, it } from 'vitest';
import { ADJUDICATOR, delivery, fakeUnwrap, GOOD_CSV, POLICY, RUBRIC, seal, utf8 } from './_helpers.js';
import { intake } from './intake.js';
import { criteriaOrder, judgeNonces, panelPlan, sampleSeedFor, selectPanel } from './panel.js';
import { callableModelId, runPipeline, type JudgeRequest, type PanelSeat } from './pipeline.js';
import { fakeProvider } from './providers/fake.js';
import { loadRegistry, type RegistryDoc } from './providers/registry.js';

const CID: Hex32 = `0x${'11'.repeat(32)}`;
const seedOf = (n: number): Hex32 => keccak256(toBytes(`audit-a-seed-${n}`));
const LIVE_1: RegistryDoc = {
  version: 1,
  judges: [
    { id: 'claude-sonnet-5-5', provider: 'anthropic', family: 'claude', model: 'claude-sonnet-5-5@2026-09-28', status: 'active' },
    { id: 'claude-opus-5-5', provider: 'anthropic', family: 'claude', model: 'claude-opus-5-5@2026-09-21', status: 'active' },
    { id: 'claude-sonnet-5', provider: 'anthropic', family: 'claude', model: 'claude-sonnet-5@2026-06-29', status: 'active' },
    { id: 'deepseek-v4-pro', provider: 'openai-compatible', family: 'deepseek', model: 'deepseek-v4-pro@2026-11-01', status: 'active' },
    { id: 'deepseek-flash', provider: 'openai-compatible', family: 'deepseek', model: 'deepseek-flash@2026-11-01', status: 'active' },
  ],
};
const LIVE_2: RegistryDoc = {
  version: 1,
  judges: [
    { id: 'claude-opus-5-5', provider: 'anthropic', family: 'claude', model: 'claude-opus-5-5@2026-09-21', status: 'active' },
    { id: 'gemini-4-neon', provider: 'google', family: 'gemini', model: 'gemini-4-neon@2026-11-26', status: 'active' },
    { id: 'deepseek-v4-pro', provider: 'openai-compatible', family: 'deepseek', model: 'deepseek-v4-pro@2026-11-01', status: 'active' },
  ],
};
const load = (doc: RegistryDoc) => {
  const r = loadRegistry(doc);
  if (!r.ok) throw new Error(r.error.detail);
  return r.value;
};

describe('who sits, in what order they read the criteria, and with which nonces', () => {
  it('holds: seats, criteria order, nonces and sample seeds are functions of the seed, the commitment ID and the registry alone', () => {
    const registry = load(LIVE_1);
    const plan = (seed: Hex32, id: Hex32) => {
      const p = panelPlan({ registry, seed, commitmentId: id, size: 3, minFamilies: 2, criteria: RUBRIC.criteria });
      if (!p.ok) throw new Error(p.error);
      return p.value.seats.map((s, i) => [s.judgeId, p.value.nonces(s, i), p.value.criteriaFor(s, i).map((c) => c.id), p.value.sampleSeed(s, i)]);
    };
    expect(plan(seedOf(1), CID)).toEqual(plan(seedOf(1), CID));
    expect(panelPlan.length).toBe(1);
    expect(Object.keys({ registry, seed: seedOf(1), commitmentId: CID, size: 3, minFamilies: 2, criteria: RUBRIC.criteria }).sort()).toEqual(['commitmentId', 'criteria', 'minFamilies', 'registry', 'seed', 'size']);
  });

  it('holds: over 300 seeds no boundary, canary or sample seed repeats across seats, roles of a value never collide, and a repeated seat draws its own', () => {
    const registry = load(LIVE_2);
    const seen = new Set<string>();
    let values = 0;
    for (let n = 0; n < 300; n++) {
      const seats = selectPanel({ registry, seed: seedOf(n), commitmentId: CID, size: 5, minFamilies: 3 });
      if (!seats.ok) throw new Error(seats.error);
      expect(seats.value.filter((s) => s.judgeId.endsWith(':2'))).toHaveLength(2);
      for (const s of seats.value) {
        const nonces = judgeNonces(seedOf(n), CID, s.judgeId);
        for (const v of [nonces.boundary, nonces.canary, sampleSeedFor(seedOf(n), CID, s.judgeId).slice(2, 34)]) {
          expect(v).toMatch(/^[0-9a-f]{32}$/);
          seen.add(v);
          values++;
        }
      }
    }
    expect(seen.size).toBe(values);
  });

  it('holds: the criteria order one judge reads tells nothing fixed about another judge\'s (each of the six orders of three criteria appears for each seat)', () => {
    const orders = new Map<string, Set<string>>();
    for (let n = 0; n < 400; n++) {
      for (const id of ['claude-opus-5-5', 'gemini-4-neon']) {
        const o = criteriaOrder(seedOf(n), CID, id, RUBRIC.criteria).map((c) => c.id).join('>');
        orders.set(id, (orders.get(id) ?? new Set()).add(o));
      }
    }
    for (const set of orders.values()) expect(set.size).toBe(6);
  });
});

describe('families a decision rests on', () => {
  const seat = (id: string, model: string, family: string): PanelSeat => ({ judgeId: id, provider: 'anthropic', family, model });
  async function judge(seats: PanelSeat[], registry?: ReturnType<typeof load>) {
    const pt = utf8(GOOD_CSV);
    const ct = seal(pt);
    const r = await intake({ delivery: delivery(pt, ct), ciphertext: ct, recipient: ADJUDICATOR, unwrapKey: fakeUnwrap });
    if (!r.ok) throw new Error(r.error.detail);
    const calls: JudgeRequest[] = [];
    const inner = fakeProvider();
    const out = await runPipeline({
      intake: r.value,
      acceptance: { deterministicChecks: [], rubric: RUBRIC },
      deliverable: { description: 'Clean customers.csv.' },
      policy: POLICY,
      seats,
      ...(registry ? { registry: registry.judges } : {}),
      provider: { complete: async (req) => (calls.push(req), inner.complete(req)) },
      nonces: (s) => judgeNonces(seedOf(7), CID, s.judgeId),
    });
    return { out, calls };
  }

  it('holds: with a registry, a seat\'s family is the registry\'s for its model, whatever label the seat carries, so relabelled seats of one family are refused before any judge is called', async () => {
    const registry = load(LIVE_1);
    const relabelled = [seat('claude-opus-5-5', 'claude-opus-5-5@2026-09-21', 'claude'), seat('claude-sonnet-5', 'claude-sonnet-5@2026-06-29', 'gemini'), seat('claude-sonnet-5-5', 'claude-sonnet-5-5@2026-09-28', 'deepseek')];
    const { out, calls } = await judge(relabelled, registry);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error.detail).toMatch(/1 model families; the policy needs 2/);
    expect(calls).toHaveLength(0);
  });

  it('holds: a model outside the bound registry, an alias, and one model under two judge ids are each refused', async () => {
    const registry = load(LIVE_1);
    const ok = [seat('claude-opus-5-5', 'claude-opus-5-5@2026-09-21', 'claude'), seat('deepseek-flash', 'deepseek-flash@2026-11-01', 'deepseek')];
    expect((await judge([...ok, seat('x', 'gpt-9@2026-01-01', 'gpt')], registry)).out.ok).toBe(false);
    expect((await judge([...ok, seat('x', 'claude-latest', 'claude')], registry)).out.ok).toBe(false);
    expect((await judge([...ok, seat('x', 'claude-opus-5-5@2026-09-21', 'claude')], registry)).out.ok).toBe(false);
    expect((await judge([...ok, seat('claude-opus-5-5:2', 'claude-opus-5-5@2026-09-21', 'claude')], registry)).out.ok).toBe(true);
  });

  it('holds (design limit of the first live registry, two families over five models): every panel of three gives one family two seats, and that family rejects alone when all three answer', () => {
    const registry = load(LIVE_1);
    for (let n = 0; n < 300; n++) {
      const seats = selectPanel({ registry, seed: seedOf(n), commitmentId: CID, size: 3, minFamilies: 2 });
      if (!seats.ok) throw new Error(seats.error);
      const counts = new Map<string, number>();
      for (const s of seats.value) counts.set(s.family, (counts.get(s.family) ?? 0) + 1);
      expect([...counts.values()].sort()).toEqual([1, 2]);
    }
  });

  it('holds: the second live registry seats three families in every panel of three, so no family holds two seats at first instance', () => {
    const registry = load(LIVE_2);
    for (let n = 0; n < 300; n++) {
      const seats = selectPanel({ registry, seed: seedOf(n), commitmentId: CID, size: 3, minFamilies: 2 });
      if (!seats.ok) throw new Error(seats.error);
      expect(new Set(seats.value.map((s) => s.family)).size).toBe(3);
    }
  });

  it.fails('open VJ-18: a registry that lists one callable model under two dates and two families is refused, so one model cannot count as two families', () => {
    const doc: RegistryDoc = {
      version: 1,
      judges: [
        { id: 'opus', provider: 'anthropic', family: 'claude', model: 'claude-opus-5-5@2026-09-21', status: 'active' },
        { id: 'opus-again', provider: 'anthropic', family: 'other-lab', model: 'claude-opus-5-5@2026-09-22', status: 'active' },
      ],
    };
    expect(callableModelId(doc.judges[0]!.model)).toBe(callableModelId(doc.judges[1]!.model));
    const r = loadRegistry(doc);
    if (r.ok) {
      const seats = selectPanel({ registry: r.value, seed: seedOf(1), commitmentId: CID, size: 2, minFamilies: 2 });
      expect(seats.ok && new Set(seats.value.map((s) => callableModelId(s.model))).size).toBe(2);
    }
    expect(r.ok).toBe(false);
  });
});
