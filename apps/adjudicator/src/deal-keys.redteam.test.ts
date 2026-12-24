import { makeDealSecret, signDealKey, verifyDealKey, type AdjudicatorPolicy, type Commitment, type DealKey, type DealSecret, type Decision, type Hex32 } from '@holdback/core';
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
const SPLIT: FakeScript = { 'gpt-a': 'timeout', 'gpt-b': 'timeout', 'qwen-a': 'timeout', 'qwen-b': 'timeout' };

class KeyedSettlement extends TestSettlement {
  readonly published = new Map<Hex32, Map<string, DealKey>>();
  readonly history: DealKey[] = [];
  readonly offline = new Set<string>();
  failDealKeyReads = false;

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
    this.plant(k, k.adjudicator);
  }
  plant(k: DealKey, under: string, forId: Hex32 = k.commitmentId): void {
    const by = this.published.get(forId) ?? new Map<string, DealKey>();
    by.set(under.toLowerCase(), k);
    this.published.set(forId, by);
    this.history.push(k);
  }
  async dealKey(id: Hex32, adj: string): Promise<DealKey | null> {
    if (this.failDealKeyReads) throw new Error('deal key list unavailable');
    return this.published.get(id)?.get(adj.toLowerCase()) ?? null;
  }
}

class Vault implements DealKeyStore {
  readonly rows = new Map<Hex32, DealSecret>();
  readonly puts: DealSecret[] = [];
  failReads = 0;
  async get(id: Hex32) {
    await Promise.resolve();
    if (this.failReads > 0) {
      this.failReads--;
      throw new Error('store unavailable');
    }
    return this.rows.get(id);
  }
  async put(id: Hex32, s: DealSecret) {
    await Promise.resolve();
    this.puts.push(s);
    this.rows.set(id, s);
  }
}

function bench(p: Party, name: string, s: KeyedSettlement, script: FakeScript = {}, lastRestore?: () => string | undefined) {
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
    ...(lastRestore ? { lastRestore } : {}),
  });
  s.register({ ...adj.registration(), pool: {} as never, poolTermsHash: `0x${'00'.repeat(32)}`, status: 'active' });
  return { adj, vault };
}

async function sealingKey(s: KeyedSettlement, id: Hex32, p: Party): Promise<Uint8Array> {
  const k = await s.dealKey(id, p.address);
  return k && (await verifyDealKey(DOMAIN, k, { commitmentId: id, adjudicator: p.address })) ? decodePublicKey(k.encryptionPublicKey) : p.enc.publicKey;
}

const secretBytes = (s: DealSecret) => Uint8Array.from(Buffer.from(s.secretKey.slice(2), 'hex'));

type Bench = ReturnType<typeof bench>;
async function setup(o: { scriptA?: FakeScript; offline?: Party[]; beforeDelivery?: (x: { s: KeyedSettlement; id: Hex32 }) => Promise<void>; wrongKeyForA?: boolean; submittedAt?: string; lastRestore?: () => string | undefined; sealedThenRestored?: (x: { s: KeyedSettlement; id: Hex32; benches: Bench[] }) => Promise<void> } = {}) {
  const s = new KeyedSettlement();
  const a = bench(A, 'bench-a', s, o.scriptA, o.lastRestore);
  const b = bench(B, 'bench-b', s, {}, o.lastRestore);
  const c = bench(C, 'bench-c', s, {}, o.lastRestore);
  for (const p of o.offline ?? []) s.offline.add(p.address);
  const commitment = makeCommitment({ primary: A.address, fallback: B.address, appeal: C.address, policyHash: policyHashOf(a.adj.policy), registryHash: reg.hash, buyer: BUYER, seller: SELLER });
  s.offer(commitment);
  await a.adj.runOnce();
  s.fund(commitment.id);
  for (const x of [b, c]) await x.adj.runOnce();
  await o.beforeDelivery?.({ s, id: commitment.id });
  s.at('2026-11-01T09:59:00Z');
  const recipients = await Promise.all([A, B, C].map(async (p) => ({ recipient: p.address, publicKey: p === A && o.wrongKeyForA ? BUYER.enc.publicKey : await sealingKey(s, commitment.id, p) })));
  await o.sealedThenRestored?.({ s, id: commitment.id, benches: [a, b, c] });
  const at = o.submittedAt;
  const key = await s.deliver(commitment.id, demoCsv(), [...recipients, { recipient: BUYER.address, publicKey: BUYER.enc.publicKey }], at ? (d) => ({ ...d, submittedAt: at }) : undefined);
  return { s, a, b, c, commitment, id: commitment.id, key };
}

const signed = (s: KeyedSettlement, id: Hex32) => s.decisions(id).map((d) => [d.role, d.outcome]);
const unavailable = (r: Awaited<ReturnType<Adjudicator['runOnce']>>, id: Hex32) => r.refused.filter((x) => x.commitmentId === id).map((x) => x.problem.type);

describe('red team: per-deal adjudicator keys, early erasure (ADR-0059 §2)', () => {
  it('attack.fallback-lost-deal-key-never-rejects: the primary is offline and the fallback lost its deal secret; the fallback signs nothing and writes no record, so the turn passes to the default outcome instead of a reject blamed on the seller', async () => {
    const { s, b, id } = await setup();
    b.vault.rows.delete(id);
    s.at('2026-11-01T10:02:00Z');
    const r = await b.adj.runOnce();
    expect(s.state(id).kind).toBe('FallbackJudging');
    expect(unavailable(r, id)).toEqual(['adjudicator_unavailable']);
    expect(r.refused.find((x) => x.commitmentId === id)!.problem.detail).toMatch(/no longer holds its secret/);
    expect(signed(s, id)).toEqual([]);
    expect(s.records.size).toBe(0);
  });

  it('attack.held-secret-is-not-the-published-key: the store holds a different secret than the DealKey the seller sealed to; the primary does not reject the work as unreadable, and the fallback decides on its own key', async () => {
    const { s, a, b, id } = await setup();
    a.vault.rows.set(id, makeDealSecret());
    s.at('2026-11-01T10:00:30Z');
    const r = await a.adj.runOnce();
    expect(unavailable(r, id)).toEqual(['adjudicator_unavailable']);
    expect(r.refused.find((x) => x.commitmentId === id)!.problem.detail).toMatch(/no longer holds its secret.*turn passes/);
    expect(signed(s, id)).toEqual([]);
    expect(s.records.size).toBe(0);
    s.at('2026-11-01T10:02:00Z');
    await b.adj.runOnce();
    expect(s.state(id).kind).toBe('Released');
    expect(signed(s, id)).toEqual([['fallback', 'accept']]);
  });

  it('attack.deal-key-store-outage-is-not-a-verdict: a failing read of the key store makes the primary wait, never decide; once the store answers it judges with the same key', async () => {
    const { s, a, id } = await setup();
    a.vault.failReads = 1;
    s.at('2026-11-01T10:00:30Z');
    const first = await a.adj.runOnce();
    expect(unavailable(first, id)).toEqual(['adjudicator_unavailable']);
    expect(signed(s, id)).toEqual([]);
    expect(s.records.size).toBe(0);
    await a.adj.runOnce();
    expect(signed(s, id)).toEqual([['primary', 'accept']]);
  });

  it('attack.appeal-lost-deal-key-after-escalation: the appeal adjudicator lost the secret the escalation was wrapped to; it signs no appeal decision and writes no appeal record', async () => {
    const { s, a, c, id } = await setup({ scriptA: SPLIT });
    s.at('2026-11-01T10:00:30Z');
    await a.adj.runOnce();
    expect(s.state(id).kind).toBe('Escalated');
    c.vault.rows.delete(id);
    s.at('2026-11-01T10:00:32Z');
    const r = await c.adj.runOnce();
    expect(unavailable(r, id)).toEqual(['adjudicator_unavailable']);
    expect(s.state(id).kind).toBe('Escalated');
    expect(signed(s, id)).toEqual([['primary', 'escalate']]);
    expect([...s.records.values()].map((x) => x.role)).toEqual(['primary']);
  });

  it('attack.restore-lost-every-deal-key: the operators\' storage went back to before the deal keys, so every vault and the published list lost them, and the seller posts the same sealed delivery again; the primary and the fallback sign nothing, write no record, and say they lost the key (D148)', async () => {
    const { s, a, b, c, id } = await setup();
    for (const x of [a, b, c]) x.vault.rows.delete(id);
    s.published.delete(id);
    s.at('2026-11-01T10:00:30Z');
    const first = await a.adj.runOnce();
    expect(unavailable(first, id)).toEqual(['adjudicator_unavailable']);
    expect(first.refused.find((x) => x.commitmentId === id)!.problem.detail).toMatch(/^lost the key: .*it signs nothing: no reject and no record/);
    s.at('2026-11-01T10:02:00Z');
    const second = await b.adj.runOnce();
    expect(s.state(id).kind).toBe('FallbackJudging');
    expect(second.refused.find((x) => x.commitmentId === id)!.problem.detail).toMatch(/^lost the key: .*it signs nothing: no reject and no record/);
    expect(signed(s, id)).toEqual([]);
    expect(s.records.size).toBe(0);
  });

  it.each([
    ['backdated before the deal key', '2026-10-01T00:00:00Z'],
    ['dated in the future', '2027-06-01T00:00:00Z'],
  ])('attack.seller-chosen-time: a seller who sealed to a wrong key, with submittedAt %s, still gets the signed reject; the judge reads when the delivery reached the settlement layer, not the seller\'s field (review of crow#1367)', async (_name, submittedAt) => {
    const { s, a, id } = await setup({ wrongKeyForA: true, submittedAt });
    s.at('2026-11-01T10:00:30Z');
    const r = await a.adj.runOnce();
    expect(unavailable(r, id)).toEqual([]);
    expect(signed(s, id)).toEqual([['primary', 'reject']]);
  });

  it.each([
    ['after a restore', true, []],
    ['with no restore recorded', false, [['primary', 'reject']]],
  ])('attack.restore-remade-key: a delivery sealed to K1 is posted only after a restore lost K1 and the judge made K2; %s, the judge signs nothing and blames no one (second review of crow#1367)', async (_name, restored, expected) => {
    let restoredAt: string | undefined;
    const { s, a, id } = await setup({
      lastRestore: () => restoredAt,
      sealedThenRestored: async ({ s, id, benches }) => {
        for (const x of benches) x.vault.rows.delete(id);
        s.published.delete(id);
        s.at('2026-11-01T09:59:10Z');
        if (restored) restoredAt = s.now();
        for (const x of benches) await x.adj.runOnce();
        s.at('2026-11-01T09:59:20Z');
      },
    });
    s.at('2026-11-01T10:00:30Z');
    const r = await a.adj.runOnce();
    expect(signed(s, id)).toEqual(expected);
    if (restored) expect(r.refused.find((x) => x.commitmentId === id)!.problem.detail).toMatch(/^lost the key: .*after Crow restored its records at 2026-11-01T09:59:10.000Z, and the deal was funded before that.*it signs nothing: no reject and no record/);
  });

  it('a second pass after a published key never makes or stores another secret', async () => {
    const { s, a, b, c, id } = await setup();
    for (const x of [a, b, c]) {
      await x.adj.runOnce();
      expect(x.vault.puts.length).toBe(1);
    }
    expect(s.history.filter((k) => k.commitmentId === id).length).toBe(3);
  });
});

describe('red team: per-deal adjudicator keys, reuse and substitution (ADR-0059 §1)', () => {
  it('attack.concurrent-passes-issue-two-deal-keys: two overlapping passes of one adjudicator store and publish one secret, never two', async () => {
    const s = new KeyedSettlement();
    const a = bench(A, 'bench-a', s);
    const b = bench(B, 'bench-b', s);
    bench(C, 'bench-c', s);
    const commitment = makeCommitment({ primary: A.address, fallback: B.address, appeal: C.address, policyHash: policyHashOf(a.adj.policy), registryHash: reg.hash, buyer: BUYER, seller: SELLER });
    s.offer(commitment);
    await a.adj.runOnce();
    await Promise.all([b.adj.runOnce(), b.adj.runOnce()]);
    const mine = s.history.filter((k) => k.commitmentId === commitment.id && k.adjudicator === B.address);
    expect(new Set(b.vault.puts.map((p) => p.publicKey)).size).toBe(1);
    expect(new Set(mine.map((k) => k.encryptionPublicKey)).size).toBe(1);
  });

  it('attack.store-serves-another-adjudicators-key-for-escalation: the key store lists, under the appeal adjudicator, a DealKey signed by the fallback for a key the attacker holds; the escalation does not wrap to it, and the appeal adjudicator decides', async () => {
    const attacker = makeDealSecret();
    const { s, a, c, id, key } = await setup({
      scriptA: SPLIT,
      offline: [C],
      beforeDelivery: async ({ s, id }) => s.plant(await signDealKey(B.key, DOMAIN, { commitmentId: id, adjudicator: B.address, encryptionPublicKey: attacker.publicKey, issuedAt: '2026-11-01T09:20:00Z' }), C.address),
    });
    s.at('2026-11-01T10:00:30Z');
    await a.adj.runOnce();
    const [esc] = s.decisions(id) as [Decision];
    expect(esc.outcome).toBe('escalate');
    const env = esc.encryptedKeys!.find((k) => k.recipient.toLowerCase() === C.address)!;
    expect(() => unwrapKey(env, secretBytes(attacker))).toThrow();
    expect(unwrapKey(env, C.enc.secretKey).exportBytes()).toEqual(key.exportBytes());
    s.at('2026-11-01T10:00:32Z');
    await c.adj.runOnce();
    expect(signed(s, id)).toEqual([['primary', 'escalate'], ['appeal', 'accept']]);
  });

  it("attack.replayed-deal-key-from-another-deal: the store lists the appeal adjudicator's genuine DealKey for another deal; the escalation ignores it", async () => {
    const other = makeDealSecret();
    const { s, a, id } = await setup({
      scriptA: SPLIT,
      offline: [C],
      beforeDelivery: async ({ s, id }) => s.plant(await signDealKey(C.key, DOMAIN, { commitmentId: `0x${'77'.repeat(32)}`, adjudicator: C.address, encryptionPublicKey: other.publicKey, issuedAt: '2026-11-01T09:20:00Z' }), C.address, id),
    });
    expect((await s.dealKey(id, C.address))!.encryptionPublicKey).toBe(other.publicKey);
    s.at('2026-11-01T10:00:30Z');
    await a.adj.runOnce();
    const [esc] = s.decisions(id) as [Decision];
    const env = esc.encryptedKeys!.find((k) => k.recipient.toLowerCase() === C.address)!;
    expect(() => unwrapKey(env, secretBytes(other))).toThrow();
    expect(unwrapKey(env, C.enc.secretKey)).toBeDefined();
  });

  it('two deals and three roles never share a deal secret, and no deal secret equals a registration secret', async () => {
    const first = await setup();
    const secrets = [first.a, first.b, first.c].map((x) => x.vault.rows.get(first.id)!.secretKey);
    const other = makeCommitment({ primary: A.address, fallback: B.address, appeal: C.address, policyHash: policyHashOf(first.a.adj.policy), registryHash: reg.hash, buyer: BUYER, seller: party(6) });
    first.s.at('2026-11-01T09:10:00Z');
    first.s.offer(other);
    await first.a.adj.runOnce();
    for (const x of [first.b, first.c]) await x.adj.runOnce();
    const all = [...secrets, ...[first.a, first.b, first.c].map((x) => x.vault.rows.get(other.id)!.secretKey)];
    expect(new Set(all).size).toBe(6);
    for (const p of [A, B, C]) expect(all).not.toContain(`0x${Buffer.from(p.enc.secretKey).toString('hex')}`);
    const delivery = first.s.cases.get(first.id)!.delivery!;
    for (const [i, p] of [A, B, C].entries()) {
      const wrong = [first.a, first.b, first.c][(i + 1) % 3]!.vault.rows.get(first.id)!;
      expect(() => unwrapKeyFor(delivery.encryptedKeys, p.address, secretBytes(wrong))).toThrow();
    }
  });
});

describe('red team: per-deal adjudicator keys, neutrality (ADR-0059, litmus 1)', () => {
  it('neutrality.appeal-adjudicator-withholds-deal-key: the appeal adjudicator never publishes a key; the escalation wraps to its registration key and it still decides', async () => {
    const { s, a, c, id, key } = await setup({ scriptA: SPLIT, offline: [C] });
    expect(await s.dealKey(id, C.address)).toBeNull();
    s.at('2026-11-01T10:00:30Z');
    await a.adj.runOnce();
    const [esc] = s.decisions(id) as [Decision];
    expect(unwrapKey(esc.encryptedKeys!.find((k) => k.recipient.toLowerCase() === C.address)!, C.enc.secretKey).exportBytes()).toEqual(key.exportBytes());
    s.at('2026-11-01T10:00:32Z');
    await c.adj.runOnce();
    expect(s.state(id).kind).toBe('Released');
    expect(signed(s, id)).toEqual([['primary', 'escalate'], ['appeal', 'accept']]);
  });

  it('neutrality.primary-erases-every-key-fallback-still-decides: the primary loses its deal secret and goes silent; the fallback opens its own envelope with its own key and the deal settles', async () => {
    const { s, a, b, id } = await setup();
    a.vault.rows.clear();
    s.at('2026-11-01T10:02:00Z');
    await b.adj.runOnce();
    expect(s.state(id).kind).toBe('Released');
    expect(signed(s, id)).toEqual([['fallback', 'accept']]);
  });

  it("neutrality.deal-key-list-outage-stops-first-instance-judging: the list of published DealKeys stops answering after the delivery; the primary still judges a clear accept, wrapping any escalation to the appeal adjudicator's registration key", async () => {
    const { s, a, id } = await setup();
    s.failDealKeyReads = true;
    s.at('2026-11-01T10:00:30Z');
    await a.adj.runOnce();
    expect(signed(s, id)).toEqual([['primary', 'accept']]);
  });

  it("neutrality.deal-key-list-outage-escalates-to-the-registration-key: with the list of published DealKeys down, an escalation wraps the content key to the appeal adjudicator's registration key, which it opens", async () => {
    const { s, a, id, key } = await setup({ scriptA: SPLIT });
    s.failDealKeyReads = true;
    s.at('2026-11-01T10:00:30Z');
    await a.adj.runOnce();
    expect(s.state(id).kind).toBe('Escalated');
    const esc = s.decisions(id)[0]!;
    expect(unwrapKeyFor(esc.encryptedKeys!, C.address, C.enc.secretKey).exportBytes()).toEqual(key.exportBytes());
  });
});
