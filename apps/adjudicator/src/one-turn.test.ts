import type { Decision } from '@holdback/core';
import { honestVerdict, loadRegistry, type JudgeProvider, type RegistryDoc } from '@holdback/judgment';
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

function turning(passes: number): { provider: JudgeProvider; calls: () => number } {
  let n = 0;
  return {
    calls: () => n,
    provider: {
      complete: async (req) => {
        const mine = n++;
        await new Promise((r) => setTimeout(r, 1));
        return honestVerdict(req, mine < passes ? 'pass' : 'fail');
      },
    },
  };
}

function memory(): JudgedStore {
  const rows = new Map<string, KeptJudgment | KeptDraft>();
  return { get: async (k) => structuredClone(rows.get(k)), put: async (k, v) => void rows.set(k, structuredClone(v)) };
}

function bench(p: Party, name: string, settlement: TestSettlement, provider: JudgeProvider, over: Partial<AdjudicatorConfig> = {}): Adjudicator {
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
    settlement,
    trustedAdjudicators: [A.address, B.address, C.address],
    ...over,
  });
  settlement.register({ ...adj.registration(), pool: {} as never, poolTermsHash: `0x${'00'.repeat(32)}`, status: 'active' });
  return adj;
}

async function delivered(provider: JudgeProvider, over: Partial<AdjudicatorConfig> = {}) {
  const s = new TestSettlement();
  const a = bench(A, 'bench-a', s, provider, over);
  const pass: JudgeProvider = { complete: async (req) => honestVerdict(req, 'pass') };
  bench(B, 'bench-b', s, pass);
  bench(C, 'bench-c', s, pass);
  const commitment = makeCommitment({ primary: A.address, fallback: B.address, appeal: C.address, policyHash: policyHashOf(a.policy), registryHash: reg.hash, buyer: BUYER, seller: SELLER });
  s.offer(commitment, 'sim');
  await a.runOnce();
  s.fund(commitment.id);
  s.at('2026-11-01T09:59:00Z');
  await s.deliver(commitment.id, demoCsv(), [A, B, C, BUYER].map((p) => ({ recipient: p.address, publicKey: p.enc.publicKey })));
  s.at('2026-11-01T10:00:30Z');
  const [task] = await s.tasks(A.address);
  return { s, a, id: commitment.id, task: task! };
}

const signedOf = (rs: Array<Awaited<ReturnType<Adjudicator['decideTask']>>>): Decision[] => rs.flatMap((r) => (r.ok && r.value.decision ? [r.value.decision] : []));
const told = (ds: Decision[]) => ({ outcomes: [...new Set(ds.map((d) => d.outcome))], records: new Set(ds.map((d) => d.judgmentRecordHash)).size });

describe('one turn at a time for a commitment, role and attempt', () => {
  it.each([
    ['with no store of judged results', () => ({})],
    ['with a store of judged results', () => ({ judgedStore: memory() })],
  ])('two calls at once judge once and sign one record, %s', async (_name, over) => {
    const judges = turning(3);
    const { a, task } = await delivered(judges.provider, over());
    const ds = signedOf(await Promise.all([a.decideTask(task), a.decideTask(task)]));
    expect(ds).toHaveLength(2);
    expect({ ...told(ds), judgeCalls: judges.calls() }).toEqual({ outcomes: ['accept'], records: 1, judgeCalls: 3 });
  });

  it('two passes at once judge once and publish one record', async () => {
    const judges = turning(3);
    const { s, a, id } = await delivered(judges.provider, { judgedStore: memory() });
    const [one, two] = await Promise.all([a.runOnce(), a.runOnce()]);
    const records = [...s.records.values()].filter((r) => r.commitmentId === id && r.role === 'primary');
    expect({ judgeCalls: judges.calls(), records: records.length, decided: one.decided.length + two.decided.length }).toEqual({ judgeCalls: 3, records: 1, decided: 1 });
  });

  it('two services on one store, judging at once: the first result kept is the one both sign', async () => {
    const judgedStore = memory();
    const { s, a, task } = await delivered(turning(3).provider, { judgedStore });
    const twin = bench(A, 'bench-a', s, turning(0).provider, { judgedStore });
    const ds = signedOf(await Promise.all([a.decideTask(task), twin.decideTask(task)]));
    expect(ds).toHaveLength(2);
    expect(told(ds).records).toBe(1);
    expect(told(ds).outcomes).toHaveLength(1);
  });

  it('a turn that fails does not block the next one', async () => {
    let fail = true;
    const judgedStore = memory();
    const flaky: JudgedStore = { get: (k) => judgedStore.get(k), put: async (k, v) => (fail ? Promise.reject(new Error('store down')) : judgedStore.put(k, v)) };
    const judges = turning(3);
    const { a, task } = await delivered(judges.provider, { judgedStore: flaky });
    const first = await a.decideTask(task);
    expect(first.ok).toBe(false);
    fail = false;
    const second = await a.decideTask(task);
    expect({ ...told(signedOf([second])), judgeCalls: judges.calls() }).toEqual({ outcomes: ['accept'], records: 1, judgeCalls: 3 });
  });
});
