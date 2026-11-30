import { commitmentId, DRAND_QUICKNET_CHAIN_HASH, holdbackDomain, parseJudgment, SIM_BEACON, signTerms, verifyMessage, type Address, type AdjudicatorRegistration, type Commitment, type CommitmentTerms, type Delivery, type Judgment, type Rulebook } from '@holdback/core';
import { encodePublicKey, encryptionKeyPairFromSecretKey, open, seal, unwrapKey, wrapKeyForRecipients, type EncryptionKeyPair } from '@holdback/core/crypto';
import { fakeProvider, loadRegistry, type FakeScript, type JudgeProvider, type JudgeRequest, type RegistryDoc } from '@holdback/judgment';
import { SIM_CHAIN_ID, SIM_RULEBOOK, SimChain, sign, simCast, simClub, simGenesis, tusd, type SimActor } from '@holdback/settlement/sim';
import { readFileSync } from 'node:fs';
import { keccak256, stringToBytes } from 'viem';
import { describe, expect, it } from 'vitest';
import { fakeRelays, RELAYS_AT } from './_sim.js';
import { drandQuicknet } from './drand.js';
import { defaultPolicy, policyHashOf } from './policy.js';
import type { RandomnessSource } from './randomness.js';
import { Adjudicator } from './service.js';
import { SettlementAdapter, type SettlementReads } from './simchain-adapter.js';

const DOMAIN = holdbackDomain(SIM_CHAIN_ID);
const START = '2026-11-01T09:00:00Z';
const entry = (id: string, family: string, provider: 'anthropic' | 'openai-compatible') => ({ id, provider, family, model: `${id}-20260601`, status: 'active' as const });
const REGISTRY: RegistryDoc = {
  version: 1,
  judges: [entry('claude-a', 'claude', 'anthropic'), entry('claude-b', 'claude', 'anthropic'), entry('gpt-a', 'gpt', 'openai-compatible'), entry('gpt-b', 'gpt', 'openai-compatible'), entry('qwen-a', 'qwen', 'openai-compatible'), entry('qwen-b', 'qwen', 'openai-compatible')],
};
const registry = (() => {
  const r = loadRegistry(REGISTRY);
  if (!r.ok) throw new Error(r.error.detail);
  return r.value;
})();
const EXAMPLE = JSON.parse(readFileSync(new URL('../../../spec/examples/commitment.example.json', import.meta.url), 'utf8')) as Commitment;
const DEMO_CSV = readFileSync(new URL('../../../fixtures/data/dataset-cleaning/customers.clean.csv', import.meta.url), 'utf8');
const plus = (ts: string, s: number) => new Date(Date.parse(ts) + s * 1000).toISOString().replace('.000Z', 'Z');
const encKeys = (n: number): EncryptionKeyPair => encryptionKeyPairFromSecretKey(new Uint8Array(32).fill(n));

interface WorldOptions {
  rulebook?: Rulebook;
  drand?: RandomnessSource;
  contractSeller?: Address;
}

async function world(bonds = { primary: 10_000_000_000n, fallback: 10_000_000_000n, appeal: 10_000_000_000n }, o: WorldOptions = {}) {
  const keyed = simCast('t009-e2e');
  const cast = o.contractSeller ? { ...keyed, seller: { ...keyed.seller, address: o.contractSeller } } : keyed;
  const club = simClub(cast.appeal.address, o.rulebook);
  const genesis = await simGenesis({
    cast,
    club,
    start: START,
    balances: { buyer: 10_000_000_000n, seller: 1_000_000_000n },
    bonds,
  });
  const chain = new SimChain(o.contractSeller ? { ...genesis, contracts: [{ address: o.contractSeller, kind: 'wallet', owner: keyed.seller.address }] } : genesis);
  const blobs = new Map<string, Uint8Array>();
  const records = new Map<string, Judgment>();
  const registrations = new Map<string, AdjudicatorRegistration>();
  const settlement = new SettlementAdapter({
    chain,
    store: {
      ciphertext: async (uri) => blobs.get(uri) ?? Promise.reject(new Error(`no blob ${uri}`)),
      publishRecord: async (record) => {
        const parsed = parseJudgment(record);
        if (!parsed.ok) throw new Error(parsed.error.detail);
        records.set(record.recordHash, record);
        return `mem://records/${record.recordHash}`;
      },
    },
    registration: async (a) => registrations.get(a.toLowerCase()) ?? null,
    ...(o.drand ? { drand: o.drand } : {}),
  });
  const calls: JudgeRequest[] = [];
  const judges: { script: FakeScript } = { script: {} };
  const provider: JudgeProvider = { complete: (r) => (calls.push(r), fakeProvider(judges.script).complete(r)) };
  const bench = (actor: SimActor, n: number) => {
    const enc = encKeys(n);
    const adj = new Adjudicator({
      address: actor.address,
      name: actor.name,
      signingKey: actor.key,
      encryptionSecretKey: enc.secretKey,
      seedSecret: keccak256(actor.key),
      policy: defaultPolicy(`${actor.name}/p1`),
      registry,
      registryUri: 'file:///config/judges.yaml',
      fee: { min: tusd('25000000') },
      domain: DOMAIN,
      provider,
      settlement,
      trustedAdjudicators: [cast.primary.address, cast.fallback.address, cast.appeal.address],
    });
    registrations.set(adj.address, { ...adj.registration(), pool: {} as never, poolTermsHash: `0x${'00'.repeat(32)}`, status: 'active' });
    return { adj, enc };
  };
  const primary = bench(cast.primary, 11);
  const fallback = bench(cast.fallback, 12);
  const appeal = bench(cast.appeal, 13);
  const buyerEnc = encKeys(14);

  const now = chain.now();
  const terms: CommitmentTerms = {
    schemaVersion: '0.8',
    clubId: club.id,
    rulebookHash: club.rulebookHash,
    buyer: cast.buyer.address,
    seller: cast.seller.address,
    buyerPaymentAddress: cast.buyer.address,
    sellerPayoutAddress: cast.seller.address,
    deliverable: EXAMPLE.deliverable,
    acceptance: EXAMPLE.acceptance,
    price: tusd('2000000000'),
    adjudication: {
      adjudicator: cast.primary.address,
      fallbackAdjudicator: cast.fallback.address,
      appealAdjudicator: cast.appeal.address,
      policyId: primary.adj.policy.id,
      fee: tusd('50000000'),
      registryHash: registry.hash,
      policyHash: policyHashOf(primary.adj.policy),
    },
    timing: { offerExpiresAt: plus(now, 900), fundBy: plus(now, 1800), deliverBy: plus(now, 3600), judgeBy: plus(now, 4200), fallbackBy: plus(now, 4800), appealWindowSec: 300, appealDecideSec: 300, maxSubmissions: 1 },
    settlement: { mode: 'guaranteed_on_decision', token: 'tUSD' },
    remedy: { onReject: 'full_refund' },
    disclosure: { level: 'public' },
    buyerEncryptionPublicKey: encodePublicKey(buyerEnc.publicKey),
    nonce: keccak256(stringToBytes('t009-e2e/terms')),
    createdAt: now,
  };
  const id = commitmentId(terms);
  return { cast, chain, settlement, blobs, records, calls, judges, primary, fallback, appeal, buyerEnc, terms, id };
}

const must = (r: { ok: boolean; problem?: { detail: string } }) => {
  if (!r.ok) throw new Error(r.problem?.detail);
};

async function delivered(bonds?: Parameters<typeof world>[0], o: WorldOptions = {}) {
  const w = await world(bonds, o);
  const { cast, chain, terms, id } = w;
    must(await chain.submit({ kind: 'offer', commitment: { ...terms, id, signatures: { seller: await signTerms(cast.seller.key, DOMAIN, terms) } } }));

    const accepted = await w.primary.adj.runOnce();
    expect(accepted.accepted).toEqual([id]);
    expect(chain.escrowState(id)?.kind).toBe('AcceptedByAdjudicator');

    const total = (BigInt(terms.price.amount) + BigInt(terms.adjudication.fee.amount)).toString();
    const agree = await sign(cast.buyer, { type: 'Agree', commitmentId: id, buyer: cast.buyer.address, nonce: keccak256(stringToBytes('agree')), expiresAt: terms.timing.offerExpiresAt } as const);
    const funding = await sign(cast.buyer, {
      type: 'FundingAuthorization',
      scheme: 'erc3009',
      commitmentId: id,
      from: cast.buyer.address,
      value: total,
      token: 'tUSD',
      validAfter: terms.createdAt,
      validBefore: terms.timing.fundBy,
      nonce: keccak256(stringToBytes('fund')),
      expiresAt: terms.timing.fundBy,
    } as const);
    must(await chain.submit({ kind: 'agree_and_fund', agree, funding }));
    expect(chain.escrowState(id)?.kind).toBe('Held');

    chain.advance(600);
    const sealed = await seal(new TextEncoder().encode(DEMO_CSV));
    const uri = `mem://ciphertext/${sealed.ciphertextSha256}`;
    w.blobs.set(uri, sealed.ciphertext);
    const recipients = [
      { recipient: cast.primary.address, publicKey: w.primary.enc.publicKey },
      { recipient: cast.fallback.address, publicKey: w.fallback.enc.publicKey },
      { recipient: cast.appeal.address, publicKey: w.appeal.enc.publicKey },
      { recipient: cast.buyer.address, publicKey: w.buyerEnc.publicKey },
    ];
    const body: Omit<Delivery, 'signature'> = {
      commitmentId: id,
      attempt: 1,
      ciphertext: { uri, sha256: sealed.ciphertextSha256, bytes: sealed.ciphertext.length, cipher: 'aes-256-gcm' },
      plaintextSha256: sealed.plaintextSha256,
      plaintextMime: 'text/csv',
      encryptedKeys: wrapKeyForRecipients(sealed.key, recipients),
      submittedAt: chain.now(),
    };
    const { signature } = await sign(cast.seller, { ...body, type: 'Delivery' as const });
    must(await chain.submit({ kind: 'deliver', delivery: { ...body, signature } }));
    expect(await chain.keysFor(id, cast.primary.address as Address)).toHaveLength(1);
    expect(await chain.keysFor(id, cast.fallback.address as Address)).toHaveLength(0);
    return { ...w, sealed };
}

async function expectReleased(w: Awaited<ReturnType<typeof delivered>>, sellerBefore: bigint) {
  const { chain, cast, terms, id, sealed } = w;
  const state = chain.escrowState(id)!;
  expect(state.kind).toBe('Released');
  expect((await chain.state(id))?.escrowState).toBe('Released');
  const sellerAfter = BigInt((await chain.balances([cast.seller.address]))[cast.seller.address]!.amount);
  expect(sellerAfter - sellerBefore).toBe(BigInt(terms.price.amount));
  const decision = state.kind === 'Released' && state.via.kind === 'first_instance' ? state.via.decision : null;
  expect(decision && w.records.get(decision.judgmentRecordHash)?.aggregate.decision).toBe('accept');
  const [buyerEnvelope] = await chain.keysFor(id, cast.buyer.address as Address);
  expect(buyerEnvelope).toBeDefined();
  const plaintext = await open(sealed.ciphertext, unwrapKey(buyerEnvelope!, w.buyerEnc.secretKey), sealed.plaintextSha256);
  expect(new TextDecoder().decode(plaintext)).toBe(DEMO_CSV);
  return decision!;
}

const sellerBalance = async (w: Awaited<ReturnType<typeof world>>) => BigInt((await w.chain.balances([w.cast.seller.address]))[w.cast.seller.address]!.amount);

describe('the adjudicator service on the real SimChain (T-006)', () => {
  it("accepts, judges T-012's customers.clean.csv from a seeded sample, and releases the money to the seller and the key to the buyer", async () => {
    const w = await delivered();
    const { chain, id } = w;
    chain.advance(30);
    expect((await w.fallback.adj.runOnce()).decided).toEqual([]);
    const sellerBefore = await sellerBalance(w);
    const report = await w.primary.adj.runOnce();
    expect(report.refused).toEqual([]);
    expect(report.decided).toEqual([{ commitmentId: id, role: 'primary', outcome: 'accept' }]);
    expect(w.calls).toHaveLength(3);
    expect(w.calls.every((c) => /drawn at random/.test(c.user) && c.user.length < 130_000)).toBe(true);
    const decision = await expectReleased(w, sellerBefore);
    expect(decision.role).toBe('primary');

    const again = await w.primary.adj.runOnce();
    expect(again.decided).toEqual([]);
    expect(w.calls).toHaveLength(3);
  });

  it("T-549: a contract seller's delivery is checked by the settlement layer's contract-signer rule, judged and paid to its address", async () => {
    const wallet: Address = '0x00000000000000000000000000000000000c0de1';
    const w = await delivered(undefined, { contractSeller: wallet });
    const { chain, id } = w;
    const task = (await w.settlement.tasks(w.cast.primary.address)).find((t) => t.commitment.id === id)!;
    expect(await verifyMessage(DOMAIN, { ...task.delivery, type: 'Delivery' }, wallet)).toBe(false);
    expect(await verifyMessage(DOMAIN, { ...task.delivery, type: 'Delivery' }, wallet, w.settlement.signerCheck())).toBe(true);
    const sellerBefore = await sellerBalance(w);
    const report = await w.primary.adj.runOnce();
    expect(report.refused).toEqual([]);
    expect(report.decided).toEqual([{ commitmentId: id, role: 'primary', outcome: 'accept' }]);
    await expectReleased(w, sellerBefore);
    expect(chain.escrowState(id)?.kind).toBe('Released');
  });

  it('attack.take-with-bad-buyer-key: the primary declines an offer whose buyer encryption key does not decode, before any work', async () => {
    const w = await world();
    const { cast, chain } = w;
    for (const [i, key] of ['bm90LWEta2V5', 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'].entries()) {
      const bad = { ...w.terms, buyerEncryptionPublicKey: key, nonce: keccak256(stringToBytes(`bad-buyer-key-${i}`)) };
      const badId = commitmentId(bad);
      must(await chain.submit({ kind: 'offer', commitment: { ...bad, id: badId, signatures: { seller: await signTerms(cast.seller.key, DOMAIN, bad) } } }));
      const r = await w.primary.adj.runOnce();
      expect(r.accepted).not.toContain(badId);
      expect(r.declined.find((d) => d.commitmentId === badId)?.reason).toMatch(/buyer's encryption key .* does not decode/);
      expect(chain.escrowState(badId)?.kind).toBe('Offered');
    }
    expect(w.calls).toHaveLength(0);
  });

  it('a silent primary: the fallback triggers the takeover at judgeBy, opens only its released key, seeds from the beacon and settles', async () => {
    const w = await delivered();
    const { chain, cast, terms, id } = w;
    chain.advance(30);
    expect(await w.fallback.adj.runOnce()).toMatchObject({ triggered: [], decided: [] });
    chain.advanceTo(terms.timing.judgeBy);
    const sellerBefore = await sellerBalance(w);
    const report = await w.fallback.adj.runOnce();
    expect(report.triggered).toEqual([id]);
    expect(report.refused).toEqual([]);
    expect(report.decided).toEqual([{ commitmentId: id, role: 'fallback', outcome: 'accept' }]);
    expect(await chain.keysFor(id, cast.fallback.address as Address)).toHaveLength(1);
    const decision = await expectReleased(w, sellerBefore);
    expect(decision.role).toBe('fallback');
    expect(decision.beacon?.round).toBe(Date.parse(terms.timing.judgeBy) / 1000);
    expect((await w.primary.adj.runOnce()).decided).toEqual([]);
  });

  it("a fallback bonded at exactly the price: the bond SimChain reserved at takeover counts once toward the fallback's cover", async () => {
    const price = 2_000_000_000n;
    const w = await delivered({ primary: 10_000_000_000n, fallback: price, appeal: 10_000_000_000n });
    const { chain, cast, terms, id } = w;
    const c = { ...terms, id, signatures: { seller: '0x' } } as Commitment;
    chain.advanceTo(terms.timing.judgeBy);
    expect(await w.settlement.bondCover(cast.fallback.address, c)).toBe(price);
    must(await chain.trigger(id, 'fallback'));
    expect(chain.pool(cast.fallback.address as Address).reserved).toBe(price);
    expect(await w.settlement.bondCover(cast.fallback.address, c)).toBe(price);
    expect(await w.settlement.bondCover(cast.fallback.address, { ...c, id: `0x${'12'.repeat(32)}` })).toBe(0n);
    const report = await w.fallback.adj.runOnce();
    expect(report.refused).toEqual([]);
    expect(report.decided).toEqual([{ commitmentId: id, role: 'fallback', outcome: 'accept' }]);
  });

  it('a seller appeal that overturns a reject: the appeal pays the seller from the bond, and no key reaches the refunded buyer', async () => {
    const w = await delivered();
    const { chain, cast, terms, id } = w;
    w.judges.script = Object.fromEntries(REGISTRY.judges.map((j) => [j.id, 'fail' as const]));
    chain.advance(30);
    expect((await w.primary.adj.runOnce()).decided).toEqual([{ commitmentId: id, role: 'primary', outcome: 'reject' }]);
    chain.advance(10);
    // SimChain only: party appeals and bonds stay in the full protocol (ADR-0031 §8).
    const body = { commitmentId: id, appellant: 'seller' as const, appellantAddress: cast.seller.address, grounds: 'wrong-outcome', bond: tusd('100000000'), filedAt: chain.now() };
    const { signature } = await sign(cast.seller, { ...body, type: 'Appeal' as const });
    must(await chain.submit({ kind: 'appeal', appeal: { ...body, signature } }));
    w.judges.script = {};
    chain.advance(5);
    expect((await w.settlement.tasks(cast.appeal.address)).map((t) => [t.firstOutcome, t.firstDecider?.toLowerCase()])).toEqual([['reject', cast.primary.address.toLowerCase()]]);
    const sellerBefore = await sellerBalance(w);
    expect((await w.appeal.adj.runOnce()).decided).toEqual([{ commitmentId: id, role: 'appeal', outcome: 'accept' }]);
    const s = chain.escrowState(id)!;
    expect(s.kind === 'Refunded' && s.via.kind === 'first_instance' && s.via.appeal.kind).toBe('overturned');
    expect(s.kind === 'Refunded' && s.via.kind === 'first_instance' && s.via.appeal.kind === 'overturned' && s.via.appeal.decision.keyForBuyer).toBeUndefined();
    expect(await chain.keysFor(id, cast.buyer.address as Address)).toEqual([]);
    expect((await sellerBalance(w)) - sellerBefore).toBe(BigInt(terms.price.amount) + 100_000_000n);
  });

  it('the accept after an escalation carries the key, and the buyer opens the work', async () => {
    const w = await delivered();
    const { chain, id } = w;
    w.judges.script = { 'gpt-a': 'timeout', 'gpt-b': 'timeout', 'qwen-a': 'timeout', 'qwen-b': 'timeout' };
    chain.advance(30);
    expect((await w.primary.adj.runOnce()).decided).toEqual([{ commitmentId: id, role: 'primary', outcome: 'escalate' }]);
    w.judges.script = {};
    chain.advance(5);
    expect((await w.settlement.tasks(w.cast.appeal.address)).map((t) => [t.firstOutcome, t.firstDecider])).toEqual([[undefined, w.cast.primary.address]]);
    const sellerBefore = await sellerBalance(w);
    expect((await w.appeal.adj.runOnce()).decided).toEqual([{ commitmentId: id, role: 'appeal', outcome: 'accept' }]);
    expect(chain.escrowState(id)?.kind).toBe('Released');
    const [envelope] = await chain.keysFor(id, w.cast.buyer.address as Address);
    expect(await open(w.sealed.ciphertext, unwrapKey(envelope!, w.buyerEnc.secretKey), w.sealed.plaintextSha256)).toEqual(new TextEncoder().encode(DEMO_CSV));
    expect((await sellerBalance(w)) - sellerBefore).toBe(BigInt(w.terms.price.amount));
  });

  it('after the fallback escalates, the appeal task names the fallback as its first decider', async () => {
    const w = await delivered();
    const { chain, cast, terms, id } = w;
    w.judges.script = { 'gpt-a': 'timeout', 'gpt-b': 'timeout', 'qwen-a': 'timeout', 'qwen-b': 'timeout' };
    chain.advanceTo(terms.timing.judgeBy);
    expect((await w.fallback.adj.runOnce()).decided).toEqual([{ commitmentId: id, role: 'fallback', outcome: 'escalate' }]);
    chain.advance(5);
    expect((await w.settlement.tasks(cast.appeal.address)).map((t) => [t.role, t.firstDecider?.toLowerCase()])).toEqual([['appeal', cast.fallback.address.toLowerCase()]]);
  });

  it('does not trigger a takeover once fallbackBy has passed', async () => {
    const w = await delivered();
    w.chain.advanceTo(w.terms.timing.fallbackBy);
    expect(await w.fallback.adj.runOnce()).toMatchObject({ triggered: [], refused: [], decided: [] });
  });

  it("expires the appeal of its own decision once appealBy passes, which releases SimChain's reservation", async () => {
    const w = await delivered();
    const { chain, cast, terms, id } = w;
    chain.advanceTo(terms.timing.judgeBy);
    expect((await w.fallback.adj.runOnce()).decided.map((d) => d.role)).toEqual(['fallback']);
    expect(chain.pool(cast.fallback.address as Address).reserved).toBe(2_000_000_000n);
    chain.advance(299);
    expect(await w.settlement.appealExpiriesDue(cast.fallback.address)).toEqual([]);
    expect((await w.fallback.adj.runOnce()).expired).toEqual([]);
    chain.advance(1);
    expect(await w.settlement.appealExpiriesDue(cast.fallback.address)).toEqual([id]);
    expect((await w.primary.adj.runOnce()).expired).toEqual([]);
    expect((await w.fallback.adj.runOnce()).expired).toEqual([id]);
    expect(chain.pool(cast.fallback.address as Address).reserved).toBe(0n);
  });

  it('a fallback drained only at the takeover decides once its bond is free again', async () => {
    const w = await delivered({ primary: 10_000_000_000n, fallback: 2_000_000_000n, appeal: 10_000_000_000n });
    const { chain, cast, terms, id } = w;
    const judgeBy = terms.timing.judgeBy;
    const drain: CommitmentTerms = {
      ...terms,
      adjudication: { ...terms.adjudication, adjudicator: cast.fallback.address, fallbackAdjudicator: cast.primary.address, policyId: w.fallback.adj.policy.id, policyHash: policyHashOf(w.fallback.adj.policy) },
      timing: { ...terms.timing, offerExpiresAt: plus(judgeBy, 60), fundBy: plus(judgeBy, 120), deliverBy: plus(judgeBy, 3600), judgeBy: plus(judgeBy, 4200), fallbackBy: plus(judgeBy, 4800) },
      nonce: keccak256(stringToBytes('t211/drain')),
      createdAt: chain.now(),
    };
    const drainId = commitmentId(drain);
    must(await chain.submit({ kind: 'offer', commitment: { ...drain, id: drainId, signatures: { seller: await signTerms(cast.seller.key, DOMAIN, drain) } } }));
    expect((await w.fallback.adj.runOnce()).accepted).toEqual([drainId]);
    chain.advanceTo(judgeBy);
    must(await chain.trigger(id, 'fallback'));
    chain.advanceTo(drain.timing.offerExpiresAt);
    // SimChain only: this test drives the adapter on SimChain, whose operators' clock expires the unfunded offer.
    must(await chain.trigger(drainId, 'expire_offer'));
    const sellerBefore = await sellerBalance(w);
    expect((await w.fallback.adj.runOnce()).decided).toEqual([{ commitmentId: id, role: 'fallback', outcome: 'accept' }]);
    expect((await sellerBalance(w)) - sellerBefore).toBe(BigInt(terms.price.amount));
  });

  it('lists an open appeal of its own decision as due only once appealDecideBy passes', async () => {
    const w = await delivered();
    const { chain, cast, id } = w;
    chain.advance(30);
    expect((await w.primary.adj.runOnce()).decided.map((d) => d.outcome)).toEqual(['accept']);
    chain.advance(10);
    // SimChain only: party appeals and bonds stay in the full protocol (ADR-0031 §8).
    const body = { commitmentId: id, appellant: 'buyer' as const, appellantAddress: cast.buyer.address, grounds: 'wrong-outcome', bond: tusd('100000000'), filedAt: chain.now() };
    const { signature } = await sign(cast.buyer, { ...body, type: 'Appeal' as const });
    must(await chain.submit({ kind: 'appeal', appeal: { ...body, signature } }));
    const s = chain.escrowState(id)!;
    const decideBy = s.kind === 'Released' && s.via.kind === 'first_instance' && s.via.appeal.kind === 'open' ? s.via.appeal.appealDecideBy : '';
    chain.advanceTo(plus(decideBy, -1));
    expect(await w.settlement.appealExpiriesDue(cast.primary.address)).toEqual([]);
    chain.advanceTo(decideBy);
    expect(await w.settlement.appealExpiriesDue(cast.primary.address)).toEqual([id]);
    expect((await w.primary.adj.runOnce()).expired).toEqual([id]);
  });

  it('SimChain keeps sim only: a club naming drand-quicknet reads drand rounds, and SimChain refuses the decision it cannot verify', async () => {
    const net = fakeRelays();
    const rulebook: Rulebook = { ...SIM_RULEBOOK, randomness: { source: 'drand-quicknet', chainHash: DRAND_QUICKNET_CHAIN_HASH } };
    const w = await delivered(undefined, { rulebook, drand: drandQuicknet({ fetch: net.fetch, now: () => RELAYS_AT }) });
    const { chain, terms, id } = w;
    expect(chain.escrowState(id)?.beaconSource).toBe('drand-quicknet');
    chain.advanceTo(terms.timing.judgeBy);
    const report = await w.fallback.adj.runOnce();
    expect(report.triggered).toEqual([id]);
    expect(report.decided).toEqual([]);
    expect(report.refused).toEqual([{ commitmentId: id, problem: expect.objectContaining({ type: 'seed_mismatch', detail: expect.stringContaining('the signed beacon differs from the settlement layer beacon') }) }]);
    expect(net.requests).toEqual(['https://api2.drand.sh/52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971/public/33574812']);
    chain.advanceTo(terms.timing.fallbackBy);
    must(await chain.trigger(id, 'default'));
    expect(chain.escrowState(id)?.kind).toBe('Defaulted');
  });

  describe("the beacon the commitment's rulebook names (T-217)", () => {
    const c = { id: `0x${'12'.repeat(32)}` } as Commitment;
    const published = `0x${'0b'.repeat(32)}` as const;
    const reads = (state: unknown) => ({ escrowState: () => state, beacon: (round: number) => (round <= 5 ? published : null) }) as unknown as SettlementReads;
    const over = (chain: SettlementReads, drand?: RandomnessSource) => new SettlementAdapter({ chain, store: { ciphertext: async () => new Uint8Array(), publishRecord: async () => '' }, registration: async () => null, ...(drand ? { drand } : {}) });
    const drand = drandQuicknet({ fetch: fakeRelays().fetch });

    it.each([
      ['a sim commitment', { kind: 'FallbackJudging', beaconSource: 'sim' }],
      ['a commitment saved before the source was kept', { kind: 'FallbackJudging' }],
    ])("reads the settlement's sim beacon for %s", async (_name, state) => {
      const r = over(reads(state), drand).randomness(c);
      expect(r?.kind).toBe('sim');
      expect(r?.clock).toBe(SIM_BEACON);
      expect(await r?.value(5)).toEqual({ value: published });
      expect(await r?.value(6)).toBeNull();
    });

    it('hands a drand-quicknet commitment the drand source, and nothing in its place when none is configured', () => {
      expect(over(reads({ kind: 'FallbackJudging', beaconSource: 'drand-quicknet' }), drand).randomness(c)).toBe(drand);
      expect(over(reads({ kind: 'FallbackJudging', beaconSource: 'drand-quicknet' })).randomness(c)).toBeNull();
      expect(over(reads({ kind: 'FallbackJudging', beaconSource: 'prevrandao' }), drand).randomness(c)).toBeNull();
      expect(over(reads(null), drand).randomness(c)).toBeNull();
    });

    it('refuses a drand option that is another source', () => {
      expect(() => over(reads(null), { kind: 'sim', clock: SIM_BEACON, value: async () => null })).toThrow(/drand-quicknet/);
    });
  });

  describe("on SimChain: the free bond plus the deal's own reservations, counted once", () => {
    const F = `0x${'f1'.repeat(20)}` as Address;
    it.each([
      ['before the takeover', 'Delivered', 0n, 9_000_000_000n],
      ['after the takeover reserved half the price', 'FallbackJudging', 1_000_000_000n, 9_000_000_000n],
      ['after the takeover reserved the price', 'FallbackJudging', 2_000_000_000n, 9_000_000_000n],
    ] as const)('%s', async (_name, kind, held, cover) => {
      const { terms, id } = await world();
      const c = { ...terms, id, signatures: { seller: '0x' } } as Commitment;
      const sim = {
        pool: () => ({ junior: 10_000_000_000n, senior: 0n, reserved: 1_000_000_000n + held }),
        reservations: () => [{ commitmentId: `0x${'12'.repeat(32)}`, adjudicator: F, amount: 1_000_000_000n }, ...(held ? [{ commitmentId: id, adjudicator: F, amount: held }] : [])],
        escrowState: () => ({ kind }),
      } as unknown as SettlementReads;
      const adapter = new SettlementAdapter({ chain: sim, store: { ciphertext: async () => new Uint8Array(), publishRecord: async () => '' }, registration: async () => null });
      expect(await adapter.bondCover(F, c)).toBe(cover);
    });
  });

  describe('phase one on a chain settlement, the full protocol on SimChain', () => {
    const port = (kind: string) => new SettlementAdapter({ chain: { kind, escrowState: () => null } as unknown as SettlementReads, store: { ciphertext: async () => new Uint8Array(), publishRecord: async () => '' }, registration: async () => null });
    it('is phase one on kind local and testnet, and not on sim', () => {
      expect([port('local').phaseOne, port('testnet').phaseOne, port('sim').phaseOne]).toEqual([true, true, false]);
    });
    it('expires no appeal on a chain settlement', async () => {
      expect(await port('local').appealExpiriesDue(`0x${'a1'.repeat(32)}`)).toEqual([]);
    });
  });
});
