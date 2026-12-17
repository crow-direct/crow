import { plusSeconds, type Commitment } from '@holdback/core';
import { fakeProvider, loadRegistry, type FakeScript, type JudgeProvider, type JudgeRequest, type RegistryDoc } from '@holdback/judgment';
import { keccak256 } from 'viem';
import { describe, expect, it } from 'vitest';
import { demoCsv, DOMAIN, makeCommitment, party, TestSettlement, tusd, type Party } from './_sim.js';
import { defaultPolicy, policyHashOf } from './policy.js';
import { Adjudicator, type AdjudicatorConfig, type JudgedStore, type KeptDraft, type KeptJudgment } from './service.js';
import type { DecisionTask } from './settlement-port.js';

const entry = (id: string, family: string, provider: 'anthropic' | 'openai-compatible') => ({ id, provider, family, model: `${id}-20260601`, status: 'active' as const });
const REGISTRY: RegistryDoc = {
  version: 1,
  judges: [entry('claude-a', 'claude', 'anthropic'), entry('claude-b', 'claude', 'anthropic'), entry('gpt-a', 'gpt', 'openai-compatible'), entry('gpt-b', 'gpt', 'openai-compatible'), entry('qwen-a', 'qwen', 'openai-compatible'), entry('qwen-b', 'qwen', 'openai-compatible')],
};
const reg = (() => {
  const r = loadRegistry(REGISTRY);
  if (!r.ok) throw new Error(r.error.detail);
  return r.value;
})();
const A = party(1);
const B = party(2);
const C = party(3);
const BUYER = party(4);
const SELLER = party(5);
const SPLIT: FakeScript = { 'gpt-a': 'timeout', 'gpt-b': 'timeout', 'qwen-a': 'timeout', 'qwen-b': 'timeout' };

const DAY_WINDOW = 87_000;
const DELIVER_BY = '2026-11-01T10:00:00Z';
const JUDGE_BY = plusSeconds(DELIVER_BY, DAY_WINDOW);
const LONG = { deliverBy: DELIVER_BY, judgeBy: JUDGE_BY, fallbackBy: plusSeconds(JUDGE_BY, 300), appealDecideSec: DAY_WINDOW };

function memoryStore(): JudgedStore & { map: Map<string, KeptJudgment | KeptDraft> } {
  const map = new Map<string, KeptJudgment | KeptDraft>();
  return { map, get: async (k) => structuredClone(map.get(k)), put: async (k, v) => void map.set(k, structuredClone(v)) };
}

function bench(p: Party, name: string, s: TestSettlement, script: FakeScript = {}, over: Partial<AdjudicatorConfig> = {}) {
  const calls: JudgeRequest[] = [];
  const inner = fakeProvider(script);
  const provider: JudgeProvider = { complete: (r) => (calls.push(r), inner.complete(r)) };
  const adj = new Adjudicator({
    address: p.address,
    name,
    signingKey: p.key,
    encryptionSecretKey: p.enc.secretKey,
    seedSecret: keccak256(p.key),
    policy: defaultPolicy(`${name}/p1`),
    registry: reg,
    registryUri: 'file:///config/judges.yaml',
    fee: { min: tusd('25000000') },
    domain: DOMAIN,
    provider,
    settlement: s,
    trustedAdjudicators: [A.address, B.address, C.address],
    ...over,
  });
  s.register({ ...adj.registration(), pool: {} as never, poolTermsHash: `0x${'00'.repeat(32)}`, status: 'active' });
  return { adj, calls };
}

async function setup(o: { scriptA?: FakeScript; scriptC?: FakeScript; timing?: Partial<Commitment['timing']>; acceptance?: Commitment['acceptance']; storeA?: JudgedStore; phaseOne?: boolean } = {}) {
  const s = new TestSettlement();
  if (o.phaseOne) s.phaseOne = true;
  const a = bench(A, 'bench-a', s, o.scriptA, { judgedStore: o.storeA ?? memoryStore() });
  const b = bench(B, 'bench-b', s, {}, { judgedStore: memoryStore() });
  const storeC = memoryStore();
  const c = bench(C, 'bench-c', s, o.scriptC, { judgedStore: storeC });
  const commitment = makeCommitment({
    primary: A.address,
    fallback: B.address,
    appeal: C.address,
    policyHash: policyHashOf(a.adj.policy),
    registryHash: reg.hash,
    buyer: BUYER,
    seller: SELLER,
    timing: { ...(o.phaseOne ? { appealWindowSec: 0 } : {}), ...o.timing },
    ...(o.acceptance ? { acceptance: o.acceptance } : {}),
  });
  s.offer(commitment);
  await a.adj.runOnce();
  s.fund(commitment.id);
  s.at('2026-11-01T09:59:00Z');
  await s.deliver(commitment.id, demoCsv(), [A, B, C, BUYER].map((p) => ({ recipient: p.address, publicKey: p.enc.publicKey })));
  return { s, a, b, c, storeC, commitment, id: commitment.id };
}

describe('attack.round4: the escalation moves to another block after the appeal panel judged (crow#1304)', () => {
  const later = (t: DecisionTask): DecisionTask => ({ ...t, roundFixedAt: plusSeconds(t.roundFixedAt!, 37), deadline: plusSeconds(t.deadline, 37) });

  for (const restart of [false, true]) {
    it(`the appeal adjudicator signs nothing under the new seed and calls no judge again${restart ? ', after a restart too' : ''}`, async () => {
      const { s, a, c, storeC, id } = await setup({ scriptA: SPLIT, timing: LONG });
      await a.adj.runOnce();
      expect(s.state(id).kind).toBe('Escalated');
      s.at('2026-11-01T09:59:40Z');
      const [task] = await s.tasks(C.address);
      expect(task!.role).toBe('appeal');
      const first = await c.adj.decideTask(task!);
      if (!first.ok) throw new Error(first.error.detail);
      expect([first.value.decision?.outcome, first.value.decision?.seed]).toEqual(['accept', first.value.record.panel.seed]);
      const n = c.calls.length;
      s.at('2026-11-01T10:01:40Z');
      const judge = restart ? bench(C, 'bench-c', s, {}, { judgedStore: storeC }) : c;
      const second = await judge.adj.decideTask(later(task!));
      expect(second.ok ? 'signed' : second.error.detail).toMatch(/under another panel seed than this turn names, and it never judges an attempt twice; nothing signed/);
      expect(c.calls.length + (restart ? judge.calls.length : 0)).toBe(n);
      const same = await judge.adj.decideTask(task!);
      expect(same.ok && same.value.decision?.outcome).toBe('accept');
    });
  }
});
