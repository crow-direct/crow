import type { Hex } from 'viem';
import { canonicalJson, canonicalKeccak, commitmentId, DRAND_QUICKNET, DRAND_QUICKNET_CHAIN_HASH, holdbackDomain, verifyMessage, verifyTerms, wholeSecond, type Commitment, type DeletionRecord, type Hex32, type Signature } from '@holdback/core';
import type { RandomnessSource } from '@holdback/adjudicator';
import { LiveChain, type DeploymentFile, type EvmSettlement } from '@holdback/settlement/live';
import { EvmWorld } from '@holdback/settlement/evm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CSV, deploymentOf, ENV, estimateShim, host, type J, lc, outsideDeal, Outsider, party, PRICE, ready, RELAYER, root, serve, sleep, untilBoth } from '../test/anvil.ts';
import { MemoryStorage, PublicWorld } from './index.js';

describe.skipIf(!ready)(`one world through the drand rulebook (anvil; T-220, D49)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  let anvil: EvmWorld;
  let deployment: DeploymentFile;
  beforeAll(async () => {
    anvil = await EvmWorld.start(root, { blockTimeSec: 1, token: 'test-usdc' });
    deployment = deploymentOf(anvil);
  }, 120_000);
  afterAll(async () => {
    await anvil?.stop();
  });

  it('keeps the old deal on its rulebook, refuses an offer bound to the old hash, sends nothing at setup, and hands drand to new deals only', async () => {
    const storage = new MemoryStorage();
    const chainOf = () => new LiveChain({ deployment, rpcUrls: [anvil.rpcUrl], relayerKey: RELAYER, pollMs: 200, rebroadcastMs: 10_000, mintBatchMs: 200 });
    const errors: string[] = [];
    const onError = (e: Error) => errors.push(e.message);
    const timing = { judgeWithinSec: 60, fallbackWithinSec: 60, appealWindowSec: 0, appealDecideSec: 60 };

    const today = await PublicWorld.open({ storage, env: ENV, live: { chain: chainOf(), beacon: 'sim' }, faucetPerClient: 100, onError });
    expect((today as unknown as { live: { evm: EvmSettlement } }).live.evm.postDeliveryFirst, 'every operator world posts a delivery before a decision or an accept that would carry it (crow#1159)').toBe(true);
    const demo = await host(today);
    try {
      for (const end = Date.now() + 90_000; !today.ready() && Date.now() < end; ) await sleep(250);
      expect(today.ready()).toBe(true);
      const d = (await (await fetch(`${demo.urls[0]}/.well-known/holdback.json`)).json()) as J;
      const adjudicators = d.demo.adjudicators.map((a: J) => a.address as string) as [string, string, string];
      const [primary, fallback, appeal] = adjudicators;
      const [b, s, s2] = [party(demo.urls, deployment), party(demo.urls, deployment), party(demo.urls, deployment)];
      for (const a of [b.agent, s.agent, s2.agent]) await a.call('POST', '/v1/faucet', { address: a.address });
      const before = await s.agent.club(d.demo.clubId);
      expect(before.rulebook.randomness).toEqual({ source: 'sim' });
      const request = (seller: string) => ({
        disclosure: 'public' as const,
        template: 'checks-only',
        clubId: d.demo.clubId,
        seller,
        buyer: { address: b.agent.address, encryptionPublicKey: b.agent.encryptionPublicKey },
        adjudicators: { primary, fallback, appeal },
        price: { token: deployment.token.address.toLowerCase(), amount: PRICE },
        deliverable: { kind: 'dataset', description: 'customers.csv, one row per customer', format: 'text/csv' },
        checks: [{ id: 'rows', type: 'row_count_range', required: true, min: 3, max: 3 }],
        timing,
      });

      const old = await s.agent.offer(request(s.agent.address));
      await untilBoth(b.agent, old.id, ['AcceptedByAdjudicator'], 30_000);
      expect((await b.agent.agreeAndFund(old.terms, 40_000_000n)).escrowState).toBe('Held');
      const req = { nonce: `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')}`, ...request(s2.agent.address) };
      const stale = await s2.agent.sign(await s2.agent.call('POST', '/v1/prepare/offer', req), { kind: 'offer', request: req, registration: await s2.agent.registration(primary), rulebookHash: before.rulebookHash as Hex });

      const chain = chainOf();
      const head = await chain.publicClient.getBlockNumber({ cacheTime: 0 });
      const funding = await chain.ethBalance(chain.funding);
      const asked: number[] = [];
      const drand: RandomnessSource = { kind: 'drand-quicknet', clock: DRAND_QUICKNET, value: async (round) => (asked.push(round), null) };
      const next = await demo.deploy(() => PublicWorld.open({ storage, env: ENV, live: { chain, drand, beacon: 'drand-quicknet' }, faucetPerClient: 100, onError }));
      for (const end = Date.now() + 60_000; !next.ready() && Date.now() < end; ) await sleep(250);
      expect(next.ready()).toBe(true);
      await sleep(2500);
      let sent = 0;
      for (let n = head + 1n, end = await chain.publicClient.getBlockNumber({ cacheTime: 0 }); n <= end; n++) sent += (await chain.publicClient.getBlock({ blockNumber: n })).transactions.length;
      expect(sent).toBe(0);
      expect(await chain.ethBalance(chain.funding)).toBe(funding);

      const after = await s.agent.club('demo-club');
      expect(after.rulebook.randomness).toEqual({ source: 'drand-quicknet', chainHash: DRAND_QUICKNET_CHAIN_HASH });
      expect(after.rulebookHash).not.toBe(before.rulebookHash);
      expect(((await (await fetch(`${demo.urls[1]}/.well-known/holdback.json`)).json()) as J).demo.adjudicators.map((a: J) => a.address)).toEqual(adjudicators);

      expect(((await s.agent.call('GET', `/v1/commitments/${old.id}/terms`)) as J).rulebookHash).toBe(before.rulebookHash);
      expect(next.chain.escrowState(old.id as Hex32)?.kind).toBe('Held');
      await s.agent.deliver(old.terms, new TextEncoder().encode(CSV));
      await untilBoth(b.agent, old.id, ['Released'], 60_000);
      expect(await b.agent.openDelivery(old.id)).toBe(CSV);

      const res = await fetch(`${demo.urls[0]}${stale.path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify(stale.body) });
      const problem = (await res.json()) as J;
      expect(res.status).toBe(422);
      expect(problem.type).toBe('rulebook_unknown');
      expect(res.headers.get('link')).toMatch(/problems\/rulebook_unknown/);
      console.log(`T-220 stale offer: ${res.status} ${problem.type}: ${problem.detail}`);

      const fresh = await s.agent.offer(request(s.agent.address));
      await untilBoth(b.agent, fresh.id, ['AcceptedByAdjudicator'], 30_000);
      expect(fresh.terms.rulebookHash).toBe(after.rulebookHash);
      const evm = next.chain as EvmSettlement;
      expect(evm.escrowState(fresh.id as Hex32)?.beaconSource).toBe('drand-quicknet');
      expect(evm.escrowState(old.id as Hex32)?.beaconSource ?? 'sim').toBe('sim');
      for (const role of ['fallback', 'appeal'] as const) {
        const port = next.adjudicators[role].settlement;
        expect(port.randomness({ id: fresh.id } as Commitment)).toBe(drand);
        expect(port.randomness({ id: old.id } as Commitment)?.kind).toBe('sim');
      }
      expect(asked).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await demo.close();
    }
  }, 600_000);
});

describe.skipIf(!ready)(`the fallback woken when its round is public (anvil, a 7 s beacon margin; T-378, ADR-0032)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  const MARGIN = 7;
  let anvil: EvmWorld;
  let deployment: DeploymentFile;
  let shim: Awaited<ReturnType<typeof estimateShim>>;
  beforeAll(async () => {
    anvil = await EvmWorld.start(root, { blockTimeSec: 1, token: 'test-usdc', beaconMarginSec: MARGIN });
    deployment = { ...deploymentOf(anvil), beaconMarginSec: MARGIN };
    shim = await estimateShim(anvil.rpcUrl);
  }, 120_000);
  afterAll(async () => {
    await shim?.close();
    await anvil?.stop();
  });

  it('a silent primary: the demo fallback takes over at judgeBy and decides a 12 s fallback window after its round', async () => {
    const storage = new MemoryStorage();
    const chain = new LiveChain({ deployment, rpcUrls: [shim.url], relayerKey: RELAYER, pollMs: 200, rebroadcastMs: 10_000, mintBatchMs: 200 });
    const errors: string[] = [];
    const world = await PublicWorld.open({ storage, env: ENV, live: { chain, beacon: 'sim' }, requireLiveJudges: false, minWindowSec: 5, faucetPerClient: 100, onError: (e) => errors.push(e.message) });
    const { start } = (await storage.get<{ start: string }>('meta'))!;
    await anvil.fresh(canonicalKeccak({ sim: 'holdback/demo-cloud/v1', start }));
    const demo = await serve(world);
    try {
      for (const end = Date.now() + 90_000; !world.ready() && Date.now() < end; ) await sleep(250);
      expect(world.ready()).toBe(true);
      const evm = world.chain as EvmSettlement;
      expect(evm.beaconMarginSec).toBe(MARGIN);
      const d = (await (await fetch(`${demo.urls[0]}/.well-known/holdback.json`)).json()) as J;
      const [, fallback, appeal] = d.demo.adjudicators.map((a: J) => a.address as string);
      const silent = new Outsider(world, demo.urls, 't-378/margin-silent', { trusted: [fallback, appeal] });
      expect((await silent.register(wholeSecond(Date.now() - 120_000))).status).toBe(200);
      const deal = await outsideDeal(demo.urls, deployment, silent, { work: CSV, timing: { offerExpiresInSec: 30, fundWithinSec: 45, deliverWithinSec: 60, judgeWithinSec: 5, fallbackWithinSec: 12, appealWindowSec: 0, appealDecideSec: 60 } });
      const judgeBy = Date.parse(deal.terms.timing.judgeBy);
      const fallbackBy = Date.parse(deal.terms.timing.fallbackBy);
      const end = await untilBoth(deal.buyer, deal.id, ['Released', 'Refunded', 'Defaulted'], fallbackBy - Date.now() + 30_000).catch((e: Error) => {
        throw new Error(`${e.message}; world errors: ${errors.join(' | ') || 'none'}; events: ${evm.log().filter((x) => x.commitmentId === deal.id).map((x) => x.type).join(', ')}`);
      });
      expect(end.escrowState).toBe('Released');
      const decided = evm.log().find((e) => e.commitmentId === deal.id && e.type === 'judgment.decided')!;
      expect(lc(String(decided.actor))).toBe(lc(fallback));
      const at = Date.parse(decided.at);
      expect(at).toBeGreaterThanOrEqual(judgeBy + MARGIN * 1000);
      expect(at).toBeLessThan(fallbackBy);
      expect(errors).toEqual([]);
    } finally {
      await demo.close();
    }
  }, 300_000);
});

const TERMS_CANARY = 'termscanary7f3a9q';

class ScanStorage extends MemoryStorage {
  async scan(needle: string, prefixes: readonly string[]): Promise<string[]> {
    const hits: string[] = [];
    for (const p of prefixes) for (const [k, v] of await this.list<unknown>({ prefix: p })) if (JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)).includes(needle)) hits.push(k);
    return hits;
  }
}

describe.skipIf(!ready)(`the terms body leaves the rails at the final state (anvil; ADR-0058 H)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  let anvil: EvmWorld;
  let deployment: DeploymentFile;
  beforeAll(async () => {
    anvil = await EvmWorld.start(root, { blockTimeSec: 1, token: 'test-usdc' });
    deployment = deploymentOf(anvil);
  }, 120_000);
  afterAll(async () => {
    await anvil?.stop();
  });

  it('events carry hashed terms from the start; a final deal keeps no body in its book; an event written before the change is rewritten once', async () => {
    const storage = new ScanStorage();
    const chain = new LiveChain({ deployment, rpcUrls: [anvil.rpcUrl], relayerKey: RELAYER, pollMs: 200, rebroadcastMs: 10_000, mintBatchMs: 200 });
    const world = await PublicWorld.open({ storage, env: ENV, live: { chain, beacon: 'sim' }, faucetPerClient: 100 });
    const demo = await host(world);
    try {
      for (const end = Date.now() + 90_000; !world.ready() && Date.now() < end; ) await sleep(250);
      expect(world.ready()).toBe(true);
      const d = (await (await fetch(`${demo.urls[0]}/.well-known/holdback.json`)).json()) as J;
      const [primary, fallback, appeal] = d.demo.adjudicators.map((a: J) => a.address as string);
      const deal = async (label: string) => {
        const [b, s] = [party(demo.urls, deployment), party(demo.urls, deployment)];
        for (const a of [b.agent, s.agent]) await a.call('POST', '/v1/faucet', { address: a.address });
        const offer = await s.agent.offer({
          disclosure: 'public',
          template: 'checks-only',
          clubId: d.demo.clubId,
          seller: s.agent.address,
          buyer: { address: b.agent.address, encryptionPublicKey: b.agent.encryptionPublicKey },
          adjudicators: { primary, fallback, appeal },
          price: { token: lc(deployment.token.address), amount: PRICE },
          deliverable: { kind: 'dataset', description: `${label} ${TERMS_CANARY}`, format: 'text/csv' },
          checks: [{ id: 'rows', type: 'row_count_range', required: true, min: 3, max: 3 }],
          timing: { judgeWithinSec: 60, fallbackWithinSec: 60, appealWindowSec: 0, appealDecideSec: 60 },
        });
        await untilBoth(b.agent, offer.id, ['AcceptedByAdjudicator'], 30_000);
        return { b, s, offer, id: offer.id as Hex32 };
      };

      const fresh = await deal('fresh');
      const offered = (await fresh.b.agent.call('GET', `/v1/commitments/${fresh.id}/events`)) as J;
      const event = offered.items.find((e: J) => e.type === 'commitment.offered');
      expect(event.payload.terms.prunedTerms).toEqual({ deliverableHash: expect.any(String), acceptanceHash: expect.any(String) });
      expect(canonicalJson(event.payload)).not.toContain(TERMS_CANARY);
      expect(commitmentId(event.payload.terms)).toBe(fresh.id);
      const before = (await fresh.b.agent.call('GET', `/v1/commitments/${fresh.id}/terms`)) as J;
      expect(before.deliverable.description).toContain(TERMS_CANARY);

      const old = await deal('legacy');
      const legacyEvent = world.chain.log().find((e) => e.commitmentId === old.id && e.type === 'commitment.offered')!;
      const { id: _i, signatures: _s, ...full } = old.offer.terms; // eslint-disable-line @typescript-eslint/no-unused-vars
      legacyEvent.payload = { ...legacyEvent.payload, terms: full };

      for (const x of [fresh, old]) {
        expect((await x.b.agent.agreeAndFund(x.offer.terms, 40_000_000n)).escrowState).toBe('Held');
        await x.s.agent.deliver(x.offer.terms, new TextEncoder().encode(CSV));
        await untilBoth(x.b.agent, x.id, ['Released'], 60_000);
      }
      const records: DeletionRecord[] = [];
      for (const x of [fresh, old]) {
        for (let i = 0; i < 100 && (await fetch(`${demo.urls[0]}/v1/commitments/${x.id}/deletion`)).status !== 200; i++) await sleep(200);
        records.push((await x.b.agent.call('GET', `/v1/commitments/${x.id}/deletion`)) as DeletionRecord);
      }
      const domain = holdbackDomain(String(deployment.chainId), deployment.rules as `0x${string}`);
      for (const r of records) {
        expect(r.items.map((i) => i.kind)).toContain('terms_body');
        expect(await verifyMessage(domain, r, r.operator)).toBe(true);
      }

      for (const x of [fresh, old]) {
        const served = (await x.b.agent.call('GET', `/v1/commitments/${x.id}/terms`)) as J;
        expect(served.deliverable).toBeUndefined();
        expect(served.acceptance).toBeUndefined();
        const { id, signatures, ...rest } = served;
        expect(id).toBe(x.id);
        expect(commitmentId(rest)).toBe(x.id);
        expect(await verifyTerms(domain, rest, signatures.seller as Signature, x.s.agent.address as `0x${string}`)).toBe(true);
      }
      const rewritten = ((await old.b.agent.call('GET', `/v1/commitments/${old.id}/events`)) as J).items.find((e: J) => e.type === 'commitment.offered');
      expect(rewritten.payload.termsPruned).toBe(true);
      expect(canonicalJson(rewritten.payload)).not.toContain(TERMS_CANARY);
      await world.flushTelemetry();
      expect(await storage.scan(TERMS_CANARY, ['b:', 'e:'])).toEqual([]);

      const row = (await storage.get<J>(`b:${fresh.id}`))!;
      const { prunedTerms: _p, ...kept } = row.state.terms; // eslint-disable-line @typescript-eslint/no-unused-vars
      const { id: _fi, signatures: _fs, ...freshFull } = fresh.offer.terms; // eslint-disable-line @typescript-eslint/no-unused-vars
      await storage.put({ [`b:${fresh.id}`]: { ...row, state: { ...row.state, terms: { ...kept, deliverable: freshFull.deliverable, acceptance: freshFull.acceptance } } } });
      expect(await storage.scan(TERMS_CANARY, ['b:'])).toEqual([`b:${fresh.id}`]);
      const reopened = await demo.deploy(() => PublicWorld.open({ storage, env: ENV, live: { chain: new LiveChain({ deployment, rpcUrls: [anvil.rpcUrl], relayerKey: RELAYER, pollMs: 200, rebroadcastMs: 10_000, mintBatchMs: 200 }), beacon: 'sim' }, faucetPerClient: 100 }));
      for (let i = 0; i < 100 && (await storage.scan(TERMS_CANARY, ['b:'])).length; i++) await sleep(200);
      expect(await storage.scan(TERMS_CANARY, ['b:', 'e:'])).toEqual([]);
      expect((await fresh.b.agent.call('GET', `/v1/commitments/${fresh.id}/deletion`)) as J).toEqual(records[0]);
      expect(reopened.broken).toBe(false);
    } finally {
      await demo.close();
    }
  }, 240_000);
});
