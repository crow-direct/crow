import { verifyDealKey, type AdjudicatorPolicy, type Commitment, type DealKey, type DealSecret, type Decision, type Hex32 } from '@holdback/core';
import { decodePublicKey, unwrapKey, unwrapKeyFor } from '@holdback/core/crypto';
import { fakeProvider, loadRegistry, type FakeScript, type LoadedRegistry, type RegistryDoc } from '@holdback/judgment';
import { keccak256 } from 'viem';
import { describe, expect, it } from 'vitest';
import { demoCsv, DOMAIN, makeCommitment, party, TestSettlement, tusd, type Party } from './_sim.js';
import { defaultPolicy, policyHashOf } from './policy.js';
import { Adjudicator, type DealKeyStore } from './service.js';

const entry = (id: string, family: string, provider: 'anthropic' | 'openai-compatible') => ({ id, provider, family, model: `${id}-20260601`, status: 'active' as const });
const REGISTRY: RegistryDoc = {
  version: 1,
  judges: [entry('claude-a', 'claude', 'anthropic'), entry('claude-b', 'claude', 'anthropic'), entry('gpt-a', 'gpt', 'openai-compatible'), entry('gpt-b', 'gpt', 'openai-compatible'), entry('qwen-a', 'qwen', 'openai-compatible'), entry('qwen-b', 'qwen', 'openai-compatible')],
};
const reg: LoadedRegistry = (() => {
  const r = loadRegistry(REGISTRY);
  if (!r.ok) throw new Error(r.error.detail);
  return r.value;
})();

const A = party(1);
const B = party(2);
const C = party(3);
const BUYER = party(4);
const SELLER = party(5);
const KEYED = new Set(['AcceptedByAdjudicator', 'Agreed', 'Held']);

class KeyedSettlement extends TestSettlement {
  readonly published = new Map<Hex32, Map<string, DealKey>>();
  readonly offline = new Set<string>();

  async dealKeysDue(adj: Hex32): Promise<Commitment[]> {
    const me = adj.toLowerCase();
    return [...this.cases.values()]
      .filter((c) => KEYED.has(c.state.kind))
      .filter((c) => [c.commitment.adjudication.adjudicator, c.commitment.adjudication.fallbackAdjudicator, c.commitment.adjudication.appealAdjudicator].some((x) => x.toLowerCase() === me))
      .filter((c) => !this.published.get(c.commitment.id)?.has(me))
      .map((c) => c.commitment);
  }
  async publishDealKey(k: DealKey): Promise<void> {
    if (this.offline.has(k.adjudicator.toLowerCase())) throw new Error('offline');
    const by = this.published.get(k.commitmentId) ?? new Map<string, DealKey>();
    by.set(k.adjudicator.toLowerCase(), k);
    this.published.set(k.commitmentId, by);
  }
  async dealKey(id: Hex32, adj: string): Promise<DealKey | null> {
    return this.published.get(id)?.get(adj.toLowerCase()) ?? null;
  }
}

class Vault implements DealKeyStore {
  readonly rows = new Map<Hex32, DealSecret>();
  async get(id: Hex32) {
    return this.rows.get(id);
  }
  async put(id: Hex32, s: DealSecret) {
    this.rows.set(id, s);
  }
}

function bench(p: Party, name: string, s: KeyedSettlement, script: FakeScript = {}) {
  const vault = new Vault();
  const adj = new Adjudicator({
    address: p.address,
    name,
    signingKey: p.key,
    encryptionSecretKey: p.enc.secretKey,
    seedSecret: keccak256(p.key),
    policy: defaultPolicy(`${name}/p1`) as AdjudicatorPolicy,
    registry: reg,
    registryUri: 'file:///config/judges.yaml',
    fee: { min: tusd('25000000') },
    domain: DOMAIN,
    provider: fakeProvider(script),
    settlement: s,
    trustedAdjudicators: [A.address, B.address, C.address],
    dealKeys: vault,
  });
  s.register({ ...adj.registration(), pool: {} as never, poolTermsHash: `0x${'00'.repeat(32)}`, status: 'active' });
  return { adj, vault };
}

async function sealingKey(s: KeyedSettlement, id: Hex32, p: Party): Promise<Uint8Array> {
  const k = await s.dealKey(id, p.address);
  return k && (await verifyDealKey(DOMAIN, k, { commitmentId: id, adjudicator: p.address })) ? decodePublicKey(k.encryptionPublicKey) : p.enc.publicKey;
}

async function setup(o: { scriptA?: FakeScript; offline?: Party[] } = {}) {
  const s = new KeyedSettlement();
  const a = bench(A, 'bench-a', s, o.scriptA);
  const b = bench(B, 'bench-b', s);
  const c = bench(C, 'bench-c', s);
  for (const p of o.offline ?? []) s.offline.add(p.address);
  const commitment = makeCommitment({ primary: A.address, fallback: B.address, appeal: C.address, policyHash: policyHashOf(a.adj.policy), registryHash: reg.hash, buyer: BUYER, seller: SELLER });
  s.offer(commitment);
  await a.adj.runOnce();
  s.fund(commitment.id);
  for (const x of [b, c]) await x.adj.runOnce();
  s.at('2026-11-01T09:59:00Z');
  const recipients = await Promise.all([A, B, C].map(async (p) => ({ recipient: p.address, publicKey: await sealingKey(s, commitment.id, p) })));
  const key = await s.deliver(commitment.id, demoCsv(), [...recipients, { recipient: BUYER.address, publicKey: BUYER.enc.publicKey }]);
  return { s, a, b, c, commitment, id: commitment.id, key };
}

describe('per-deal adjudicator keys (ADR-0059, T-675)', () => {
  it('each adjudicator issues one signed key per deal after the primary accepts, different from its registration key and from its key for any other deal', async () => {
    const { s, a, id } = await setup();
    const keys = await Promise.all([A, B, C].map((p) => s.dealKey(id, p.address)));
    for (const [i, p] of [A, B, C].entries()) {
      expect(await verifyDealKey(DOMAIN, keys[i], { commitmentId: id, adjudicator: p.address })).toBe(true);
      expect(decodePublicKey(keys[i]!.encryptionPublicKey)).not.toEqual(p.enc.publicKey);
    }
    expect(new Set(keys.map((k) => k!.encryptionPublicKey)).size).toBe(3);
    const before = keys[0]!.encryptionPublicKey;
    await a.adj.runOnce();
    expect((await s.dealKey(id, A.address))!.encryptionPublicKey).toBe(before);
    expect(a.vault.rows.size).toBe(1);

    const other = makeCommitment({ primary: A.address, fallback: B.address, appeal: C.address, policyHash: policyHashOf(a.adj.policy), registryHash: reg.hash, buyer: BUYER, seller: party(6) });
    s.at('2026-11-01T09:10:00Z');
    s.offer(other);
    await a.adj.runOnce();
    expect((await s.dealKey(other.id, A.address))!.encryptionPublicKey).not.toBe(before);
  });

  it('issues nothing for an offer the primary has not accepted', async () => {
    const s = new KeyedSettlement();
    const b = bench(B, 'bench-b', s);
    const c = makeCommitment({ primary: A.address, fallback: B.address, appeal: C.address, policyHash: policyHashOf(b.adj.policy), registryHash: reg.hash, buyer: BUYER, seller: SELLER });
    s.offer(c);
    const report = await b.adj.runOnce();
    expect(report.keyed).toEqual([]);
    expect(await s.dealKey(c.id, B.address)).toBeNull();
  });

  it('the primary opens the delivery with its deal key and decides; no registration key opens any adjudicator envelope', async () => {
    const { s, a, id, key } = await setup();
    const delivery = s.cases.get(id)!.delivery!;
    for (const p of [A, B, C]) expect(() => unwrapKeyFor(delivery.encryptedKeys, p.address, p.enc.secretKey)).toThrow();
    const secret = a.vault.rows.get(id)!;
    expect(unwrapKeyFor(delivery.encryptedKeys, A.address, Uint8Array.from(Buffer.from(secret.secretKey.slice(2), 'hex'))).exportBytes()).toEqual(key.exportBytes());
    s.at('2026-11-01T10:00:30Z');
    await a.adj.runOnce();
    expect(s.state(id).kind).toBe('Released');
    expect(s.decisions(id).map((d) => d.role)).toEqual(['primary']);
  });

  it('neutrality.fallback-judges-with-its-own-deal-key: the primary goes offline after the delivery, and the fallback opens its own envelope with its own key and decides', async () => {
    const { s, b, id } = await setup();
    s.at('2026-11-01T10:02:00Z');
    await b.adj.runOnce();
    expect(s.state(id).kind).toBe('Released');
    const [d] = s.decisions(id) as [Decision];
    expect(d.role).toBe('fallback');
    expect(d.adjudicator).toBe(B.address);
  });

  it('neutrality.adjudicator-withholds-deal-key: the fallback never publishes a key, the seller seals to its registration key, and the deal still settles through it', async () => {
    const { s, b, id } = await setup({ offline: [B] });
    expect(await s.dealKey(id, B.address)).toBeNull();
    expect(unwrapKeyFor(s.cases.get(id)!.delivery!.encryptedKeys, B.address, B.enc.secretKey)).toBeDefined();
    s.at('2026-11-01T10:02:00Z');
    await b.adj.runOnce();
    expect(s.state(id).kind).toBe('Released');
    expect(s.decisions(id).map((d) => d.role)).toEqual(['fallback']);
  });

  it('a primary that lost its deal key does not judge or write a record, and the fallback decides the deal', async () => {
    const { s, a, b, id } = await setup();
    a.vault.rows.delete(id);
    s.at('2026-11-01T10:00:30Z');
    const report = await a.adj.runOnce();
    expect(report.refused.map((r) => [r.commitmentId, r.problem.type, r.problem.detail])).toEqual([[id, 'adjudicator_unavailable', expect.stringMatching(/no longer holds its secret.*turn passes/)]]);
    expect(s.decisions(id)).toEqual([]);
    expect(s.records.size).toBe(0);
    expect(s.state(id).kind).toBe('Delivered');
    s.at('2026-11-01T10:02:00Z');
    await b.adj.runOnce();
    expect(s.state(id).kind).toBe('Released');
  });

  it('an escalation wraps the content key to the appeal adjudicator\'s deal key, which the appeal adjudicator opens', async () => {
    const split: FakeScript = { 'gpt-a': 'timeout', 'gpt-b': 'timeout', 'qwen-a': 'timeout', 'qwen-b': 'timeout' };
    const { s, a, c, id, key } = await setup({ scriptA: split });
    s.at('2026-11-01T10:00:30Z');
    await a.adj.runOnce();
    expect(s.state(id).kind).toBe('Escalated');
    const [esc] = s.decisions(id) as [Decision];
    expect(() => unwrapKeyFor(esc.encryptedKeys!, C.address, C.enc.secretKey)).toThrow();
    const secret = Uint8Array.from(Buffer.from(c.vault.rows.get(id)!.secretKey.slice(2), 'hex'));
    expect(unwrapKey(esc.encryptedKeys!.find((k) => k.recipient.toLowerCase() === C.address)!, secret).exportBytes()).toEqual(key.exportBytes());
    s.at('2026-11-01T10:00:32Z');
    await c.adj.runOnce();
    expect(s.state(id).kind).toBe('Released');
    expect(s.decisions(id).map((d) => d.role)).toEqual(['primary', 'appeal']);
  });
});
