import { canonicalJson, commitmentId, holdbackDomain, verifyMessage, verifyTerms, type DeletionRecord, type Hex32, type Signature } from '@holdback/core';
import { LiveChain, type DeploymentFile } from '@holdback/settlement/live';
import { EvmWorld } from '@holdback/settlement/evm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CSV, deploymentOf, ENV, host, lc, party, PRICE, ready, RELAYER, root, sleep, untilBoth, type J } from '../test/anvil.ts';
import { MemoryStorage, PublicWorld } from './index.js';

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
      const { id: _i, signatures: _s, ...full } = old.offer.terms;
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
    } finally {
      await demo.close();
    }
  }, 240_000);
});
