import { fakeProvider, loadRegistry, type FakeScript, type JudgeProvider, type JudgeRequest, type RegistryDoc } from '@holdback/judgment';
import { keccak256 } from 'viem';
import { describe, expect, it } from 'vitest';
import { demoCsv, DOMAIN, makeCommitment, party, TestSettlement, tusd, type Party } from './_sim.js';
import { defaultPolicy, policyHashOf } from './policy.js';
import { Adjudicator, type AdjudicatorConfig, type JudgedStore, type KeptDraft, type KeptJudgment } from './service.js';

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
const [A, B, C, BUYER, SELLER] = [party(1), party(2), party(3), party(4), party(5)];

function memoryStore(): JudgedStore & { map: Map<string, KeptJudgment | KeptDraft>; puts: string[] } {
  const map = new Map<string, KeptJudgment | KeptDraft>();
  const puts: string[] = [];
  return { map, puts, get: async (k) => structuredClone(map.get(k)), put: async (k, v) => void (puts.push(k), map.set(k, structuredClone(v))) };
}

function bench(p: Party, name: string, s: TestSettlement, o: { script?: FakeScript; over?: Partial<AdjudicatorConfig> } = {}) {
  const calls: JudgeRequest[] = [];
  const inner = fakeProvider(o.script ?? {});
  const provider: JudgeProvider = { complete: async (r) => (calls.push(r), inner.complete(r)) };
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
    ...o.over,
  });
  s.register({ ...adj.registration(), pool: {} as never, poolTermsHash: `0x${'00'.repeat(32)}`, status: 'active' });
  return { adj, calls };
}

async function setup(o: { script?: FakeScript; store?: JudgedStore } = {}) {
  const s = new TestSettlement();
  const store = o.store ?? memoryStore();
  const a = bench(A, 'bench-a', s, { ...(o.script ? { script: o.script } : {}), over: { judgedStore: store } });
  bench(B, 'bench-b', s, { over: { judgedStore: memoryStore() } });
  bench(C, 'bench-c', s, { over: { judgedStore: memoryStore() } });
  const commitment = makeCommitment({ primary: A.address, fallback: B.address, appeal: C.address, policyHash: policyHashOf(a.adj.policy), registryHash: reg.hash, buyer: BUYER, seller: SELLER });
  s.offer(commitment);
  await a.adj.runOnce();
  s.fund(commitment.id);
  s.at('2026-11-01T09:59:00Z');
  await s.deliver(commitment.id, demoCsv(), [A, B, C, BUYER].map((p) => ({ recipient: p.address, publicKey: p.enc.publicKey })));
  return { s, a, commitment, id: commitment.id, size: a.adj.policy.panelSize };
}

describe('audit D: passes of one adjudicator, one after another', () => {
  it('holds: passes one after another judge once, whatever fails in between', async () => {
    const w = await setup();
    w.s.failNextPublishes = 1;
    w.s.failNextDecisions = 1;
    const reports = [];
    for (let i = 0; i < 4; i++) reports.push(await w.a.adj.runOnce());
    expect(w.a.calls).toHaveLength(w.size);
    expect(reports.flatMap((r) => r.decided)).toHaveLength(1);
    expect(new Set(w.s.decisions(w.id).map((d) => d.judgmentRecordHash)).size).toBe(1);
  });

  it('holds: a kept result that landed while its write reported a failure is the one a restarted adjudicator signs, with no judge called', async () => {
    const inner = memoryStore();
    let fail = 1;
    const store: JudgedStore = { get: inner.get, put: async (k, v) => { await inner.put(k, v); if (fail-- > 0) throw new Error('disk'); } };
    const w = await setup({ store });
    const first = await w.a.adj.runOnce();
    expect(first.decided).toEqual([]);
    expect(first.refused.map((x) => x.problem.detail).join(' ')).toMatch(/could not be kept .* retrying without re-judging/);
    const restarted = bench(A, 'bench-a', w.s, { over: { judgedStore: store } });
    const second = await restarted.adj.runOnce();
    expect([w.a.calls.length, restarted.calls.length, second.decided.length]).toEqual([w.size, 0, 1]);
    const kept = [...inner.map.values()].find((v) => 'record' in v) as KeptJudgment;
    expect(w.s.decisions(w.id)[0]!.judgmentRecordHash).toBe(kept.record.recordHash);
  });
});
