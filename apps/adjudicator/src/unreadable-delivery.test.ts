import { readFileSync } from 'node:fs';
import { step, type Commitment } from '@holdback/core';
import { fakeProvider, loadRegistry, type JudgeRequest, type RegistryDoc } from '@holdback/judgment';
import { keccak256 } from 'viem';
import { describe, expect, it } from 'vitest';
import { demoCsv, DOMAIN, makeCommitment, party, TestSettlement, tusd } from './_sim.js';
import { defaultPolicy, policyHashOf } from './policy.js';
import { Adjudicator } from './service.js';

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
const OTHER_SELLER = party(6);
const EXAMPLE = JSON.parse(readFileSync(new URL('../../../spec/examples/commitment.example.json', import.meta.url), 'utf8')) as Commitment;
const CHECKS_ONLY = { deterministicChecks: EXAMPLE.acceptance.deterministicChecks, rubric: { criteria: [], passThreshold: 0 } } as unknown as Commitment['acceptance'];

function bench(p: typeof A, name: string, s: TestSettlement) {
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
    provider: { complete: (r: JudgeRequest) => (calls.push(r), inner.complete(r)) },
    settlement: s,
    trustedAdjudicators: [A.address, B.address, C.address],
  });
  s.register({ ...adj.registration(), pool: {} as never, poolTermsHash: `0x${'00'.repeat(32)}`, status: 'active' });
  return { adj, calls };
}

const recipients = () => [A, B, C, BUYER].map((p) => ({ recipient: p.address, publicKey: p.enc.publicKey }));

async function twoDeals(acceptance: Commitment['acceptance'] = CHECKS_ONLY) {
  const s = new TestSettlement();
  const a = bench(A, 'bench-a', s);
  const b = bench(B, 'bench-b', s);
  bench(C, 'bench-c', s);
  const terms = (seller: typeof A) => makeCommitment({ primary: A.address, fallback: B.address, appeal: C.address, policyHash: policyHashOf(a.adj.policy), registryHash: reg.hash, buyer: BUYER, seller, acceptance });
  const bad = terms(SELLER);
  const good = terms(OTHER_SELLER);
  s.offer(bad);
  s.offer(good);
  await a.adj.runOnce();
  s.fund(bad.id);
  s.fund(good.id);
  s.at('2026-11-01T09:59:00Z');
  await s.deliver(bad.id, demoCsv(), recipients());
  await s.deliver(good.id, demoCsv(), recipients());
  const delivery = s.cases.get(bad.id)!.delivery!;
  const bytes = s.blobs.get(delivery.ciphertext.uri)!;
  s.blobs.delete(delivery.ciphertext.uri);
  s.at('2026-11-01T10:00:30Z');
  return { s, a, b, bad, good, delivery, bytes };
}

describe('a delivery whose ciphertext no store returns (T-347)', () => {
  it('does not stop the pass: the other deal in the same pass is judged and settles', async () => {
    const { s, a, bad, good } = await twoDeals();
    const report = await a.adj.runOnce();
    expect(report.decided).toEqual([{ commitmentId: good.id, role: 'primary', outcome: 'accept' }]);
    expect(s.state(good.id).kind).toBe('Released');
    expect(report.refused.map((r) => r.commitmentId)).toEqual([bad.id]);
  });

  it('is not judged: no judge is called, nothing is published or signed, and the deal stays Delivered', async () => {
    const { s, a, bad, good } = await twoDeals(EXAMPLE.acceptance);
    await a.adj.runOnce();
    expect(s.decisions(bad.id)).toEqual([]);
    expect([...s.records.values()].map((r) => r.commitmentId)).toEqual([good.id]);
    expect(s.state(bad.id).kind).toBe('Delivered');
    const panel = a.calls.length;
    expect(panel).toBeGreaterThan(0);
    await a.adj.runOnce();
    expect(a.calls).toHaveLength(panel);
  });

  it("names the missing ciphertext in the pass's report: its URI and SHA-256, and that it was not judged", async () => {
    const { a, bad, delivery } = await twoDeals();
    const report = await a.adj.runOnce();
    const refusal = report.refused.find((r) => r.commitmentId === bad.id);
    expect(refusal?.problem.type).toBe('adjudicator_unavailable');
    expect(refusal?.problem.detail).toContain(delivery.ciphertext.uri);
    expect(refusal?.problem.detail).toContain(delivery.ciphertext.sha256);
    expect(refusal?.problem.detail).toMatch(/not judged, retrying/);
  });

  it('a ciphertext that arrives before judgeBy is judged normally on the next pass', async () => {
    const { s, a, bad, delivery, bytes } = await twoDeals();
    await a.adj.runOnce();
    expect(s.state(bad.id).kind).toBe('Delivered');
    s.blobs.set(delivery.ciphertext.uri, bytes);
    s.at('2026-11-01T10:01:30Z');
    const report = await a.adj.runOnce();
    expect(report.decided).toEqual([{ commitmentId: bad.id, role: 'primary', outcome: 'accept' }]);
    expect(s.state(bad.id).kind).toBe('Released');
  });

  it('never arrives: the fallback does not judge either, and the default outcome applies at fallbackBy', async () => {
    const { s, a, b, bad } = await twoDeals(EXAMPLE.acceptance);
    await a.adj.runOnce();
    s.at(bad.timing.judgeBy);
    if (s.state(bad.id).kind === 'Delivered') expect((await s.triggerFallback(bad.id)).ok).toBe(true);
    const turn = await b.adj.runOnce();
    expect(turn.decided).toEqual([]);
    expect(turn.refused).toEqual([{ commitmentId: bad.id, problem: { type: 'adjudicator_unavailable', detail: expect.stringMatching(/ciphertext .* not judged, retrying/) } }]);
    expect(b.calls).toHaveLength(0);
    expect(s.decisions(bad.id)).toEqual([]);
    expect([...s.records.values()].some((r) => r.commitmentId === bad.id)).toBe(false);
    s.at(bad.timing.fallbackBy);
    const kept = s.cases.get(bad.id)!;
    for (const e of [{ type: 'trigger_default' as const, at: s.now() }, { type: 'apply_default_outcome' as const, at: s.now() }]) {
      const r = step(kept.state, e);
      if (!r.ok) throw new Error(r.error.detail);
      kept.state = r.value;
    }
    expect(s.state(bad.id)).toMatchObject({ via: { kind: 'default_outcome' } });
    expect(s.decisions(bad.id)).toEqual([]);
  });

  it('a throw after the panel ran (a relay that fails) costs only that deal, and the retry asks no judge again', async () => {
    const { s, a, bad, good, delivery, bytes } = await twoDeals(EXAMPLE.acceptance);
    s.blobs.set(delivery.ciphertext.uri, bytes);
    const inner = s.submit.bind(s);
    let down = true;
    s.submit = async (m) => {
      if (down && m.type === 'Decision' && m.commitmentId === bad.id) {
        down = false;
        throw new Error('relay unreachable');
      }
      return inner(m);
    };
    const first = await a.adj.runOnce();
    expect(first.refused).toEqual([{ commitmentId: bad.id, problem: { type: 'adjudicator_unavailable', detail: 'the primary turn threw (Error); retrying on the next pass' } }]);
    expect(s.state(good.id).kind).toBe('Released');
    const asked = a.calls.length;
    const second = await a.adj.runOnce();
    expect(second.decided).toEqual([{ commitmentId: bad.id, role: 'primary', outcome: 'accept' }]);
    expect(a.calls).toHaveLength(asked);
  });

  it('names neither the store error nor a malformed hash: the detail is bounded and carries no keyed URL', async () => {
    const { s, a, bad, delivery } = await twoDeals();
    s.ciphertext = async () => {
      throw new Error('HTTP request failed. URL: https://rpc.example/v2/SECRETKEY');
    };
    const report = await a.adj.runOnce();
    const detail = report.refused.find((r) => r.commitmentId === bad.id)?.problem.detail ?? '';
    expect(detail).toContain(delivery.ciphertext.sha256);
    expect(detail).not.toContain('SECRETKEY');
  });

  it('an acceptance that throws is refused and retried, never reported as a decline (red team M1)', async () => {
    const s = new TestSettlement();
    const a = bench(A, 'bench-a', s);
    bench(B, 'bench-b', s);
    bench(C, 'bench-c', s);
    const c = makeCommitment({ primary: A.address, fallback: B.address, appeal: C.address, policyHash: policyHashOf(a.adj.policy), registryHash: reg.hash, buyer: BUYER, seller: SELLER, acceptance: CHECKS_ONLY });
    s.offer(c);
    const inner = s.submit.bind(s);
    let down = true;
    s.submit = async (m) => {
      if (down && m.type === 'AdjudicatorAcceptance') {
        down = false;
        throw new Error('HTTP request failed. URL: https://rpc.example/v2/SECRETKEY');
      }
      return inner(m);
    };
    const first = await a.adj.runOnce();
    expect(first.declined).toEqual([]);
    expect(first.refused).toEqual([{ commitmentId: c.id, problem: { type: 'adjudicator_unavailable', detail: 'the acceptance threw (Error); retrying on the next pass' } }]);
    expect((await a.adj.runOnce()).accepted).toEqual([c.id]);
  });

  it('a store that returns other bytes under the URI after deliverBy is a defect: it rejects without a judge, and the pass goes on (adjudication.md 8.4)', async () => {
    const { s, a, bad, good, delivery, bytes } = await twoDeals();
    s.blobs.set(delivery.ciphertext.uri, bytes.map((x, i) => (i === 40 ? x ^ 1 : x)));
    const report = await a.adj.runOnce();
    expect(report.decided).toEqual([
      { commitmentId: bad.id, role: 'primary', outcome: 'reject' },
      { commitmentId: good.id, role: 'primary', outcome: 'accept' },
    ]);
    expect(s.state(bad.id).kind).toBe('Refunded');
    expect(s.state(good.id).kind).toBe('Released');
  });
});
