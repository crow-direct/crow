import { ContentKey, wrapKeyForRecipients } from '@holdback/core/crypto';
import { fakeProvider, loadRegistry, type FakeScript, type JudgeRequest, type RegistryDoc } from '@holdback/judgment';
import { keccak256 } from 'viem';
import { describe, expect, it } from 'vitest';
import type { Delivery, Judgment } from '@holdback/core';
import { demoCsv, DOMAIN, makeCommitment, party, TestSettlement, tusd } from './_sim.js';
import { defaultPolicy, policyHashOf } from './policy.js';
import { Adjudicator, type AdjudicatorConfig } from './service.js';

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
const SPLIT: FakeScript = { 'gpt-a': 'timeout', 'gpt-b': 'timeout', 'qwen-a': 'timeout', 'qwen-b': 'timeout' };

const A = party(1);
const B = party(2);
const C = party(3);
const BUYER = party(4);
const SELLER = party(5);

function bench(p: typeof A, name: string, s: TestSettlement, script: FakeScript = {}, over: Partial<AdjudicatorConfig> = {}) {
  const calls: JudgeRequest[] = [];
  const inner = fakeProvider(script);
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
    provider: { complete: (r: JudgeRequest) => (calls.push(r), inner.complete(r)) },
    settlement: s,
    trustedAdjudicators: [A.address, B.address, C.address],
    ...over,
  });
  s.register({ ...adj.registration(), pool: {} as never, poolTermsHash: `0x${'00'.repeat(32)}`, status: 'active' });
  return { adj, calls };
}

async function deal(scriptA: FakeScript = {}, mutate?: (d: Delivery) => Delivery) {
  const s = new TestSettlement();
  const a = bench(A, 'bench-a', s, scriptA);
  const b = bench(B, 'bench-b', s);
  const c = bench(C, 'bench-c', s);
  const commitment = makeCommitment({ primary: A.address, fallback: B.address, appeal: C.address, policyHash: policyHashOf(a.adj.policy), registryHash: reg.hash, buyer: BUYER, seller: SELLER });
  s.offer(commitment);
  await a.adj.runOnce();
  s.fund(commitment.id);
  s.at('2026-11-01T09:59:00Z');
  await s.deliver(commitment.id, demoCsv(), [A, B, C, BUYER].map((p) => ({ recipient: p.address, publicKey: p.enc.publicKey })), mutate);
  return { s, a, b, c, id: commitment.id };
}

const recordsOf = (s: TestSettlement, id: string): Judgment[] => [...s.records.values()].filter((r) => r.commitmentId === id);
const garbageFor = (who: typeof A) => wrapKeyForRecipients(ContentKey.fromBytes(new Uint8Array(32).fill(9)), [{ recipient: who.address, publicKey: BUYER.enc.publicKey }])[0]!;

describe('red team: cure notices for envelopes the seller did not seal (adjudication.md 8.4 item 1, 8.3)', () => {
  it('an escalating primary that wraps a bad key for the appeal adjudicator does not make the appeal adjudicator reject the seller', async () => {
    const { s, a, c, id } = await deal(SPLIT);
    s.at('2026-11-01T09:59:30Z');
    expect((await a.adj.runOnce()).decided).toEqual([{ commitmentId: id, role: 'primary', outcome: 'escalate' }]);
    const escalation = s.decisions(id).find((d) => d.outcome === 'escalate')!;
    escalation.encryptedKeys = [garbageFor(C)];

    s.at('2026-11-01T09:59:40Z');
    const before = await c.adj.runOnce();
    expect(before.cured).toEqual([]);
    expect(recordsOf(s, id).filter((r) => r.role === 'appeal')).toEqual([]);

    s.at('2026-11-01T10:00:30Z');
    const after = await c.adj.runOnce();
    expect(after.decided).toEqual([]);
    expect(s.state(id).kind).toBe('Escalated');
  });
});

describe('red team: an appeal adjudicator whose own envelope fails does not overturn an accept that opened the work (SimChain, bond drain)', () => {
  const brokenForC: Array<[string, () => Delivery['encryptedKeys'][number]]> = [
    ['an envelope for the appeal adjudicator that does not open (new with the cure change)', () => garbageFor(C)],
    ['an envelope for the appeal adjudicator that holds another content key (already so before the cure change)', () => wrapKeyForRecipients(ContentKey.fromBytes(new Uint8Array(32).fill(7)), [{ recipient: C.address, publicKey: C.enc.publicKey }])[0]!],
  ];
  it.each(brokenForC)('%s: the primary accepts, the buyer appeals, and the accept is not overturned', async (_name, broken) => {
    const { s, a, c, id } = await deal({}, (d) => ({ ...d, encryptedKeys: d.encryptedKeys.map((k) => (k.recipient === C.address ? broken() : k)) }));
    s.at('2026-11-01T10:00:30Z');
    expect((await a.adj.runOnce()).decided).toEqual([{ commitmentId: id, role: 'primary', outcome: 'accept' }]);
    s.at('2026-11-01T10:01:00Z');
    // SimChain only: party appeals and bonds stay in the full protocol (ADR-0031 §8).
    s.fileAppeal(id, 'wrong-outcome');
    s.at('2026-11-01T10:01:05Z');
    await c.adj.runOnce();
    const st = s.state(id);
    expect(st.kind === 'Released' && st.via.kind === 'first_instance' && st.via.appeal.kind).not.toBe('overturned');
  });
});

describe('red team: forget() drops cure state with the rest of the deal', () => {
  it('a deal retired after a cure notice leaves nothing in the adjudicator', async () => {
    const { s, a, id } = await deal({}, (d) => ({ ...d, plaintextSha256: `sha256:${'0'.repeat(64)}` as Delivery['plaintextSha256'] }));
    s.at('2026-11-01T09:59:30Z');
    expect((await a.adj.runOnce()).cured.map((x) => x.defect)).toEqual(['content_key']);
    expect(a.adj.forget(id)).toBeGreaterThan(0);
  });
});
