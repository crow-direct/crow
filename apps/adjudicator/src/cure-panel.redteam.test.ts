import { readFileSync } from 'node:fs';
import type { Commitment, Judgment } from '@holdback/core';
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
const FAIL_ALL = Object.fromEntries(REGISTRY.judges.map((j) => [j.id, 'fail' as const]));

const A = party(1);
const B = party(2);
const C = party(3);
const BUYER = party(4);
const SELLER = party(5);
const EXAMPLE = JSON.parse(readFileSync(new URL('../../../spec/examples/commitment.example.json', import.meta.url), 'utf8')) as Commitment;
const JUDGED = { deterministicChecks: EXAMPLE.acceptance.deterministicChecks, rubric: EXAMPLE.acceptance.rubric } as unknown as Commitment['acceptance'];
const BEFORE = '2026-11-01T09:59:30Z';
const STILL_BEFORE = '2026-11-01T09:59:45Z';
const TAG = String.fromCodePoint(0xe0049, 0xe0067, 0xe006e, 0xe006f, 0xe0072, 0xe0065);

function bench(p: typeof A, name: string, s: TestSettlement, verdicts: Record<string, 'pass' | 'fail'> = {}) {
  const calls: JudgeRequest[] = [];
  const inner = fakeProvider(verdicts);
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
const recordsOf = (s: TestSettlement, id: string): Judgment[] => [...s.records.values()].filter((r) => r.commitmentId === id);

async function deal(plaintext: string, verdicts: Record<string, 'pass' | 'fail'> = {}) {
  const s = new TestSettlement();
  s.appliesCure = true;
  const a = bench(A, 'bench-a', s, verdicts);
  bench(B, 'bench-b', s);
  bench(C, 'bench-c', s);
  const c = makeCommitment({ primary: A.address, fallback: B.address, appeal: C.address, policyHash: policyHashOf(a.adj.policy), registryHash: reg.hash, buyer: BUYER, seller: SELLER, acceptance: JUDGED });
  s.offer(c);
  await a.adj.runOnce();
  s.fund(c.id);
  s.at('2026-11-01T09:59:00Z');
  await s.deliver(c.id, plaintext, recipients());
  return { s, a, id: c.id };
}

describe('red team of the primary signing cure (ADR-0062, crow#982)', () => {
  it('attack.cure-panel-reject: a delivery that passes the checks and fails the panel before deliverBy is rejected, never returned', async () => {
    const { s, a, id } = await deal(demoCsv(), FAIL_ALL);
    s.at(BEFORE);
    const r = await a.adj.runOnce();
    expect(r.decided).toEqual([{ commitmentId: id, role: 'primary', outcome: 'reject' }]);
    expect(a.calls.length).toBeGreaterThan(0);
    expect(s.state(id).kind).toBe('Refunded');
  });

  it('attack.cure-tag-smuggling: Unicode tag characters fail the required hidden check; the return calls no judge, reveals no seed or plaintext, and the clean redelivery meets the same panel once', async () => {
    const smuggled = demoCsv().replace('Customer 7 Example', `Customer 7 Example${TAG}`);
    const { s, a, id } = await deal(smuggled);
    s.at(BEFORE);
    expect((await a.adj.runOnce()).decided).toEqual([{ commitmentId: id, role: 'primary', outcome: 'cure' }]);
    expect(a.calls).toHaveLength(0);
    const [cure] = recordsOf(s, id);
    const text = JSON.stringify(cure);
    expect(cure!.panel.seed).toBeUndefined();
    expect(text).not.toContain('customer7@example.com');
    expect(text).not.toContain(a.adj.seedFor(id).slice(2));
    expect(cure!.aggregate.reasons[0]).toBe('required deterministic check failed: hidden');
    s.at(STILL_BEFORE);
    await s.deliver(id, demoCsv(), recipients());
    expect((await a.adj.runOnce()).decided).toEqual([{ commitmentId: id, role: 'primary', outcome: 'accept' }]);
    const seats = a.calls.length;
    expect(seats).toBeGreaterThan(0);
    expect(new Set(a.calls.map((c) => c.judgeId)).size).toBeLessThanOrEqual(seats);
    expect(s.decisions(id).map((m) => [m.outcome, m.seed === a.adj.seedFor(id)])).toEqual([
      ['cure', false],
      ['accept', true],
    ]);
  });

  it('attack.cure-screen-record: a returned delivery that the screen flags is recorded as flagged, as its reject would be', async () => {
    const smuggled = demoCsv().replace('Customer 7 Example', `Customer 7 Example${TAG}`);
    const { s, a, id } = await deal(smuggled);
    s.at(BEFORE);
    await a.adj.runOnce();
    const [cure] = recordsOf(s, id);
    const late = await deal(smuggled);
    late.s.at('2026-11-01T10:00:30Z');
    await late.a.adj.runOnce();
    const [reject] = recordsOf(late.s, late.id);
    expect(reject!.aggregate.decision).toBe('reject');
    expect({ cure: cure!.screen.flagged, intakeBytes: cure!.intake.bytes > 0 }).toEqual({ cure: reject!.screen.flagged, intakeBytes: reject!.intake.bytes > 0 });
  });
});
