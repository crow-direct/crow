import { fakeProvider, loadRegistry, type JudgeRequest, type RegistryDoc } from '@holdback/judgment';
import { keccak256 } from 'viem';
import { describe, expect, it } from 'vitest';
import type { Delivery, Judgment } from '@holdback/core';
import { demoCsv, DOMAIN, makeCommitment, party, TestSettlement, tusd, type Party } from './_sim.js';
import { defaultPolicy, policyHashOf } from './policy.js';
import { Adjudicator, type JudgedStore, type KeptDraft, type KeptJudgment } from './service.js';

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
const BEFORE = '2026-11-01T09:59:30Z';
const STILL_BEFORE = '2026-11-01T09:59:45Z';
const AFTER = '2026-11-01T10:00:30Z';

function memoryStore(): JudgedStore & { map: Map<string, KeptJudgment | KeptDraft> } {
  const map = new Map<string, KeptJudgment | KeptDraft>();
  return { map, get: async (k) => structuredClone(map.get(k)), put: async (k, v) => void map.set(k, structuredClone(v)) };
}

function bench(p: Party, name: string, s: TestSettlement, judgedStore: JudgedStore) {
  const calls: JudgeRequest[] = [];
  const inner = fakeProvider({});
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
    provider: { complete: async (r: JudgeRequest) => (calls.push(r), inner.complete(r)) },
    settlement: s,
    trustedAdjudicators: [A.address, B.address, C.address],
    judgedStore,
  });
  s.register({ ...adj.registration(), pool: {} as never, poolTermsHash: `0x${'00'.repeat(32)}`, status: 'active' });
  return { adj, calls };
}

async function broken() {
  const s = new TestSettlement();
  const store = memoryStore();
  const published: Judgment[] = [];
  const publish = s.publishRecord.bind(s);
  s.publishRecord = async (r) => {
    const uri = await publish(r);
    published.push(r);
    return uri;
  };
  const a = bench(A, 'bench-a', s, store);
  bench(B, 'bench-b', s, memoryStore());
  bench(C, 'bench-c', s, memoryStore());
  const commitment = makeCommitment({ primary: A.address, fallback: B.address, appeal: C.address, policyHash: policyHashOf(a.adj.policy), registryHash: reg.hash, buyer: BUYER, seller: SELLER });
  s.offer(commitment);
  await a.adj.runOnce();
  s.fund(commitment.id);
  s.at('2026-11-01T09:59:00Z');
  await s.deliver(commitment.id, demoCsv(), [A, B, C, BUYER].map((p) => ({ recipient: p.address, publicKey: p.enc.publicKey })), (d) => ({ ...d, plaintextSha256: `sha256:${'0'.repeat(64)}` as Delivery['plaintextSha256'] }));
  const notices = () => published.filter((r) => r.commitmentId === commitment.id && r.role === 'primary' && r.attempt === 1 && r.aggregate.decision === 'cure');
  return { s, a, store, id: commitment.id, published, notices, restart: () => bench(A, 'bench-a', s, store) };
}

describe('audit D: a cure notice and a restart of the service (adjudication.md 8.4)', () => {
  it('holds: one adjudicator asked twice about the same defect publishes one cure notice and signs nothing', async () => {
    const w = await broken();
    w.s.at(BEFORE);
    const first = await w.a.adj.runOnce();
    w.s.at(STILL_BEFORE);
    const again = await w.a.adj.runOnce();
    expect([first.cured.map((x) => x.defect), again.cured.map((x) => x.defect)]).toEqual([['content_key'], ['content_key']]);
    expect(w.notices()).toHaveLength(1);
    expect([w.s.decisions(w.id), w.a.calls]).toEqual([[], []]);
  });

  it('holds: a restarted service signs no decision from a cure notice, and after deliverBy it signs one reject', async () => {
    const w = await broken();
    w.s.at(BEFORE);
    await w.a.adj.runOnce();
    const restarted = w.restart();
    w.s.at(STILL_BEFORE);
    const again = await restarted.adj.runOnce();
    expect([again.cured.map((x) => x.defect), again.decided, w.s.decisions(w.id)]).toEqual([['content_key'], [], []]);
    w.s.at(AFTER);
    const late = await w.restart().adj.runOnce();
    expect(late.decided).toEqual([{ commitmentId: w.id, role: 'primary', outcome: 'reject' }]);
    expect(w.s.decisions(w.id)).toHaveLength(1);
    expect(w.published.filter((r) => r.aggregate.decision === 'reject')).toHaveLength(1);
  });

  it.fails('open VJ-22: a cure notice is in the store before it is published, so a restarted service publishes no second record for the attempt', async () => {
    const w = await broken();
    w.s.at(BEFORE);
    await w.a.adj.runOnce();
    w.s.at(STILL_BEFORE);
    await w.restart().adj.runOnce();
    expect(new Set(w.notices().map((r) => r.recordHash)).size).toBe(1);
  });
});
