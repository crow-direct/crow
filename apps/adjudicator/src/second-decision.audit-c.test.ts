import { deliveryHash, messageDigest, verifyMessage, holdbackDomain, type Decision, type Hex32 } from '@holdback/core';
import { honestVerdict, loadRegistry, type JudgeProvider, type RegistryDoc } from '@holdback/judgment';
import { keccak256, recoverMessageAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import { demoCsv, DOMAIN, makeCommitment, party, TestSettlement, tusd, type Party } from './_sim.js';
import { defaultPolicy, policyHashOf } from './policy.js';
import { Adjudicator, recordHashOf, type AdjudicatorConfig, type JudgedStore, type KeptDraft, type KeptJudgment } from './service.js';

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

const memory = () => {
  const rows = new Map<string, KeptJudgment | KeptDraft>();
  const store: JudgedStore = { get: async (k) => structuredClone(rows.get(k)), put: async (k, v) => void rows.set(k, structuredClone(v)) };
  return { rows, store };
};

function bench(p: Party, name: string, settlement: TestSettlement, provider: JudgeProvider, over: Partial<AdjudicatorConfig> = {}) {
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
  return { s, a, commitment, id: commitment.id, task: task! };
}

const signedOf = (rs: Array<Awaited<ReturnType<Adjudicator['decideTask']>>>): Decision[] => rs.flatMap((r) => (r.ok && r.value.decision ? [r.value.decision] : []));
const sameTurn = (ds: Decision[]) => new Set(ds.map((d) => `${d.commitmentId}|${d.role}|${d.attempt}|${d.deliveryHash}|${d.adjudicator}`)).size === 1;

describe('audit C: a second decision for one (deal, role, attempt)', () => {
  it('holds: one service, one turn after another, signs the first outcome again and calls no judge', async () => {
    const judges = turning(3);
    const { a, task } = await delivered(judges.provider);
    const first = await a.decideTask(task);
    const second = await a.decideTask(task);
    const ds = signedOf([first, second]);
    expect(ds.map((d) => d.outcome)).toEqual(['accept', 'accept']);
    expect(judges.calls()).toBe(3);
    expect(ds[0]!.judgmentRecordHash).toBe(ds[1]!.judgmentRecordHash);
  });

  it('holds: a kept result is signed again by a restarted service, even when its judges would now say the opposite', async () => {
    const kept = memory();
    const judges = turning(3);
    const { s, task } = await delivered(judges.provider, { judgedStore: kept.store });
    const firstService = new Adjudicator({ address: A.address, name: 'bench-a', signingKey: A.key, encryptionSecretKey: A.enc.secretKey, seedSecret: keccak256(A.key), policy: defaultPolicy('bench-a/p1'), registry: reg, registryUri: 'file:///config/judges.yaml', fee: { min: tusd('25000000') }, domain: DOMAIN, provider: judges.provider, settlement: s, trustedAdjudicators: [A.address, B.address, C.address], judgedStore: kept.store });
    const first = await firstService.decideTask(task);
    const failing = turning(0);
    const restarted = new Adjudicator({ address: A.address, name: 'bench-a', signingKey: A.key, encryptionSecretKey: A.enc.secretKey, seedSecret: keccak256(A.key), policy: defaultPolicy('bench-a/p1'), registry: reg, registryUri: 'file:///config/judges.yaml', fee: { min: tusd('25000000') }, domain: DOMAIN, provider: failing.provider, settlement: s, trustedAdjudicators: [A.address, B.address, C.address], judgedStore: kept.store });
    const second = await restarted.decideTask(task);
    expect(signedOf([first, second]).map((d) => d.outcome)).toEqual(['accept', 'accept']);
    expect(failing.calls()).toBe(0);
  });

  it.fails('open VJ-8: two services that share the key and the domain, each with its own store, sign one outcome', async () => {
    const one = turning(3);
    const { s, a, task } = await delivered(one.provider, { judgedStore: memory().store });
    const other = turning(0);
    const twin = new Adjudicator({ address: A.address, name: 'bench-a', signingKey: A.key, encryptionSecretKey: A.enc.secretKey, seedSecret: keccak256(A.key), policy: defaultPolicy('bench-a/p1'), registry: reg, registryUri: 'file:///config/judges.yaml', fee: { min: tusd('25000000') }, domain: DOMAIN, provider: other.provider, settlement: s, trustedAdjudicators: [A.address, B.address, C.address], judgedStore: memory().store });
    const ds = signedOf([await a.decideTask(task), await twin.decideTask(task)]);
    expect(ds).toHaveLength(2);
    expect(sameTurn(ds)).toBe(true);
    for (const d of ds) expect(await verifyMessage(DOMAIN, d, A.address)).toBe(true);
    expect([...new Set(ds.map((d) => d.outcome))]).toHaveLength(1);
  });

  it('holds: the same two services under different contracts or chains sign digests the other deployment refuses', async () => {
    const { a, task } = await delivered(turning(3).provider);
    const r = await a.decideTask(task);
    const [d] = signedOf([r]);
    const { signature, ...unsigned } = d!;
    expect(signature).toMatch(/^0x[0-9a-f]{130}$/);
    const here = messageDigest(DOMAIN, unsigned);
    const elsewhere = [holdbackDomain(11155111), holdbackDomain(31337, `0x${'11'.repeat(20)}`), { ...DOMAIN, version: '0.9' as never }];
    for (const domain of elsewhere) {
      expect(messageDigest(domain, unsigned)).not.toBe(here);
      expect(await verifyMessage(domain, d!, A.address)).toBe(false);
    }
  });

  it('holds: the settlement state machine takes the first decision and refuses the opposite one after it', async () => {
    const one = turning(3);
    const { s, a, id, task } = await delivered(one.provider, { judgedStore: memory().store });
    const twin = new Adjudicator({ address: A.address, name: 'bench-a', signingKey: A.key, encryptionSecretKey: A.enc.secretKey, seedSecret: keccak256(A.key), policy: defaultPolicy('bench-a/p1'), registry: reg, registryUri: 'file:///config/judges.yaml', fee: { min: tusd('25000000') }, domain: DOMAIN, provider: turning(0).provider, settlement: s, trustedAdjudicators: [A.address, B.address, C.address], judgedStore: memory().store });
    const [accept, reject] = signedOf([await a.decideTask(task), await twin.decideTask(task)]);
    expect([accept!.outcome, reject!.outcome]).toEqual(['accept', 'reject']);
    expect((await s.submit(reject!)).ok).toBe(true);
    expect(s.state(id).kind).toBe('Refunded');
    const late = await s.submit(accept!);
    expect(late.ok).toBe(false);
    expect(s.state(id).kind).toBe('Refunded');
  });

  it('holds: a judged attempt is never signed for another delivery, and the record names the delivery the decision names', async () => {
    const { a, task } = await delivered(turning(3).provider);
    const r = await a.decideTask(task);
    expect(r.ok && r.value.decision?.deliveryHash).toBe(deliveryHash(task.delivery));
    expect(r.ok && r.value.record.deliveryHash).toBe(deliveryHash(task.delivery));
    expect(r.ok && r.value.decision?.judgmentRecordHash).toBe(r.ok && r.value.record.recordHash);
    const other = { ...task.delivery, submittedAt: '2026-11-01T09:59:30Z' };
    const again = await a.decideTask({ ...task, delivery: other as never });
    expect(again.ok).toBe(false);
  });

  it('holds: the decision nonce is a function of (deal, role, attempt) only, so an accept and a reject of one turn share it', async () => {
    const one = turning(3);
    const { s, a, task } = await delivered(one.provider, { judgedStore: memory().store });
    const twin = new Adjudicator({ address: A.address, name: 'bench-a', signingKey: A.key, encryptionSecretKey: A.enc.secretKey, seedSecret: keccak256(A.key), policy: defaultPolicy('bench-a/p1'), registry: reg, registryUri: 'file:///config/judges.yaml', fee: { min: tusd('25000000') }, domain: DOMAIN, provider: turning(0).provider, settlement: s, trustedAdjudicators: [A.address, B.address, C.address], judgedStore: memory().store });
    const [x, y] = signedOf([await a.decideTask(task), await twin.decideTask(task)]);
    expect(x!.nonce).toBe(y!.nonce);
    expect(x!.expiresAt).toBe(task.deadline);
    expect(x!.seed).toBe(y!.seed);
    expect((x!.commitmentId as Hex32)).toBe(y!.commitmentId);
  });

  it.fails('open VJ-10: the primary seed for one commitment ID differs between two deployments served with one seed secret', async () => {
    const s = new TestSettlement();
    const pass: JudgeProvider = { complete: async (req) => honestVerdict(req, 'pass') };
    const here = bench(A, 'bench-a', s, pass);
    const there = bench(A, 'bench-a', s, pass, { domain: holdbackDomain(31337, `0x${'11'.repeat(20)}`) });
    const elsewhere = bench(A, 'bench-a', s, pass, { domain: holdbackDomain(11155111) });
    const id = `0x${'ab'.repeat(32)}` as Hex32;
    expect(new Set([here.seedFor(id), there.seedFor(id), elsewhere.seedFor(id)]).size).toBe(3);
  });

  it('holds: the outcome signed is the record\'s decision, the decision names the record by its hash, and the record names the turn and carries the adjudicator\'s signature', async () => {
    const { a, task } = await delivered(turning(3).provider);
    const r = await a.decideTask(task);
    if (!r.ok || !r.value.decision) throw new Error('no decision');
    const { decision, record } = r.value;
    expect(decision.outcome).toBe(record.aggregate.decision);
    expect(decision.judgmentRecordHash).toBe(recordHashOf(record));
    expect([record.commitmentId, record.role, record.attempt, record.deliveryHash, record.adjudicator]).toEqual([decision.commitmentId, decision.role, decision.attempt, decision.deliveryHash, decision.adjudicator]);
    expect((await recoverMessageAddress({ message: { raw: record.recordHash }, signature: record.signature })).toLowerCase()).toBe(A.address);
    expect(record.panel.seed).toBe(decision.seed);
    expect(record.panel.policyHash).toBe(decision.policyHash);
    expect(JSON.stringify(record)).not.toContain(decision.registryHash);
    expect(recordHashOf({ ...record, recordUri: 'https://elsewhere.example/record' })).toBe(record.recordHash);
    expect(recordHashOf({ ...record, decidedAt: '2026-11-01T10:00:31Z' })).not.toBe(record.recordHash);
  });
});
