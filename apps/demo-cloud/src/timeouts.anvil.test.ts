import { encodeFunctionData, type Hex } from 'viem';
import { foundry } from 'viem/chains';
import { deliveryView, LiveChain, termsView, type DeploymentFile, type EvmSettlement } from '@holdback/settlement/live';
import { EvmWorld } from '@holdback/settlement/evm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DeletionRecord } from '@holdback/core';
import { CSV, deploymentOf, ENV, estimateShim, lc, Outsider, party, PRICE, ready, RELAYER, root, serve, sleep, untilBoth, type J } from '../test/anvil.ts';
import { MemoryStorage, PublicWorld } from './index.js';

const DATASET = { kind: 'dataset', description: 'customers.csv, one row per customer', format: 'text/csv' };
const CHECKS = [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] }];

describe.skipIf(!ready)(`the operators send due timeouts on their own in the public world (anvil; T-231)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  let anvil: EvmWorld;
  let deployment: DeploymentFile;
  let shim: Awaited<ReturnType<typeof estimateShim>>;
  beforeAll(async () => {
    anvil = await EvmWorld.start(root, { blockTimeSec: 1, token: 'test-usdc' });
    deployment = deploymentOf(anvil);
    shim = await estimateShim(anvil.rpcUrl);
  }, 120_000);
  afterAll(async () => {
    await shim?.close();
    await anvil?.stop();
  });

  it('an accepted offer nobody funds expires, and a funded deal nobody delivers is reclaimed, with no caller', async () => {
    const storage = new MemoryStorage();
    const chain = new LiveChain({ deployment, rpcUrls: [shim.url], relayerKey: RELAYER, pollMs: 200, rebroadcastMs: 10_000, mintBatchMs: 200 });
    const errors: string[] = [];
    const world = await PublicWorld.open({ storage, env: ENV, live: { chain }, minWindowSec: 5, onError: (e) => errors.push(e.message) });
    const demo = await serve(world);
    try {
      for (const end = Date.now() + 90_000; !world.ready() && Date.now() < end; ) await sleep(250);
      expect(world.ready()).toBe(true);
      const d = (await (await fetch(`${demo.urls[0]}/.well-known/holdback.json`)).json()) as J;
      const [buyer, seller] = [party(demo.urls, deployment), party(demo.urls, deployment)];
      for (const a of [buyer.agent, seller.agent]) await a.call('POST', '/v1/faucet', { address: a.address });
      const usdc = lc(deployment.token.address);
      const role = (r: string) => d.demo.adjudicators.find((a: J) => a.role === r).address as string;
      const terms = (timing: Record<string, number>) => ({
        adjudicators: { primary: role('primary'), fallback: role('fallback'), appeal: role('appeal') },
        template: 'checks-only',
        clubId: d.demo.clubId,
        seller: seller.agent.address,
        buyer: { address: buyer.agent.address, encryptionPublicKey: buyer.agent.encryptionPublicKey },
        price: { token: usdc, amount: PRICE },
        deliverable: DATASET,
        checks: CHECKS,
        timing: { judgeWithinSec: 5, fallbackWithinSec: 5, appealWindowSec: 0, appealDecideSec: 5, ...timing },
      });
      const unfunded = await seller.agent.offer(terms({ offerExpiresInSec: 20, fundWithinSec: 30, deliverWithinSec: 40 }));
      await untilBoth(buyer.agent, unfunded.id, ['AcceptedByAdjudicator'], 30_000);
      const undelivered = await seller.agent.offer(terms({ offerExpiresInSec: 30, fundWithinSec: 40, deliverWithinSec: 45 }));
      await untilBoth(buyer.agent, undelivered.id, ['AcceptedByAdjudicator'], 30_000);
      expect((await buyer.agent.agreeAndFund(undelivered.terms, 40_000_000n)).escrowState).toBe('Held');
      const evm = world.chain as EvmSettlement;
      const held = await evm.heldFor(undelivered.id as Hex);
      const before = await evm.tokenBalance(buyer.agent.address, true);

      await untilBoth(buyer.agent, unfunded.id, ['Expired'], 150_000);
      await untilBoth(buyer.agent, undelivered.id, ['Refunded'], 150_000);
      const at = (id: string) => Date.parse(evm.log().filter((e) => e.commitmentId === id).at(-1)!.at);
      expect(at(unfunded.id)).toBeGreaterThanOrEqual(Date.parse(unfunded.terms.timing.offerExpiresAt) + 60_000);
      expect(at(undelivered.id)).toBeGreaterThanOrEqual(Date.parse(undelivered.terms.timing.deliverBy) + 60_000);
      expect((await evm.stage(unfunded.id as Hex)).stage).toBe('None');
      expect((await evm.stage(undelivered.id as Hex)).stage).toBe('Refunded');
      expect(await evm.tokenBalance(buyer.agent.address, true)).toBe(before + held);
      const last = (id: string) => evm.log().filter((e) => e.commitmentId === id).at(-1)!;
      expect(last(unfunded.id)).toMatchObject({ type: 'offer.expired', submittedVia: 'demo-op-1' });
      expect(last(undelivered.id)).toMatchObject({ type: 'settlement.reclaimed', submittedVia: 'demo-op-1' });
      expect(evm.transactions().filter((t) => t.commitmentId === unfunded.id)).toEqual([]);
      const tx = evm.transactions().filter((t) => t.commitmentId === undelivered.id).at(-1)!;
      expect([lc(tx.from), tx.via]).toEqual([lc(evm.world.senderFor(undelivered.id as Hex)), 'demo-op-1']);
      for (const a of [buyer.agent, seller.agent]) expect(await evm.world.publicClient.getTransactionCount({ address: a.address as Hex })).toBe(0);
      const day = new Date().toISOString().slice(0, 10);
      expect(await storage.get(`ot:${day}`)).toEqual({ sent: 1, offers: 0 });
      expect(world.telemetry.usage()).toMatchObject({ timeouts: { reclaim: 1 } });
      expect(world.telemetry.usage().timeouts?.['expire_offer'] ?? 0).toBe(0);
      for (let i = 0; i < 20 && (world.lastTimeouts()?.sent.length ?? 0) > 0; i++) await sleep(250);
      expect(world.lastTimeouts()).toMatchObject({ sent: [], refused: [] });
      expect(errors).toEqual([]);
    } finally {
      await demo.close();
    }
  }, 300_000);

  it('neutrality.unaccepted-offer-expires: an offer its primary never answers expires with no caller and no transaction, the rails delete its terms, and a deal beside it still settles (T-669)', async () => {
    const storage = new MemoryStorage();
    const chain = new LiveChain({ deployment, rpcUrls: [shim.url], relayerKey: RELAYER, pollMs: 200, rebroadcastMs: 10_000, mintBatchMs: 200 });
    const errors: string[] = [];
    const world = await PublicWorld.open({ storage, env: ENV, live: { chain }, minWindowSec: 5, faucetPerClient: 100, onError: (e) => errors.push(e.message) });
    const demo = await serve(world);
    try {
      for (const end = Date.now() + 90_000; !world.ready() && Date.now() < end; ) await sleep(250);
      expect(world.ready()).toBe(true);
      const evm = world.chain as EvmSettlement;
      const d = (await (await fetch(`${demo.urls[0]}/.well-known/holdback.json`)).json()) as J;
      const role = (r: string) => d.demo.adjudicators.find((a: J) => a.role === r).address as string;
      const silent = new Outsider(world, demo.urls, 't-669/silent-primary', { trusted: [role('fallback'), role('appeal')] });
      expect((await silent.register(new Date(Date.now() - 120_000).toISOString().replace(/\.\d{3}Z$/, 'Z'))).status).toBe(200);
      const [buyer, seller] = [party(demo.urls, deployment), party(demo.urls, deployment)];
      for (const a of [buyer.agent, seller.agent]) await a.call('POST', '/v1/faucet', { address: a.address });
      const usdc = lc(deployment.token.address);
      const terms = (primary: string, timing: Record<string, number>) => ({
        adjudicators: { primary, fallback: role('fallback'), appeal: role('appeal') },
        template: 'checks-only',
        clubId: d.demo.clubId,
        seller: seller.agent.address,
        buyer: { address: buyer.agent.address, encryptionPublicKey: buyer.agent.encryptionPublicKey },
        price: { token: usdc, amount: PRICE },
        deliverable: DATASET,
        checks: CHECKS,
        timing: { judgeWithinSec: 20, fallbackWithinSec: 20, appealWindowSec: 0, appealDecideSec: 5, ...timing },
      });
      const unanswered = await seller.agent.offer(terms(silent.address, { offerExpiresInSec: 15, fundWithinSec: 30, deliverWithinSec: 45 }));
      const healthy = await seller.agent.offer(terms(role('primary'), { offerExpiresInSec: 30, fundWithinSec: 45, deliverWithinSec: 60 }));
      await untilBoth(buyer.agent, healthy.id, ['AcceptedByAdjudicator'], 30_000);
      expect((await buyer.agent.agreeAndFund(healthy.terms, 40_000_000n)).escrowState).toBe('Held');
      await untilBoth(seller.agent, healthy.id, ['Held'], 60_000);
      await seller.agent.deliver(healthy.terms, new TextEncoder().encode(CSV));

      await untilBoth(buyer.agent, unanswered.id, ['Expired'], 150_000);
      await untilBoth(buyer.agent, healthy.id, ['Released'], 150_000);
      const last = evm.log().filter((e) => e.commitmentId === unanswered.id).at(-1)!;
      expect(last).toMatchObject({ type: 'offer.expired', submittedVia: 'demo-op-1', payload: { from: 'Offered' } });
      expect(Date.parse(last.at)).toBeGreaterThanOrEqual(Date.parse(unanswered.terms.timing.offerExpiresAt));
      expect(evm.transactions().filter((t) => t.commitmentId === unanswered.id)).toEqual([]);

      const deletion = async (id: string): Promise<DeletionRecord> => {
        for (const end = Date.now() + 60_000; Date.now() < end; await sleep(250)) {
          const r = await fetch(`${demo.urls[0]}/v1/commitments/${id}/deletion`);
          if (r.status === 200) return (await r.json()) as DeletionRecord;
        }
        throw new Error(`no deletion record for ${id}`);
      };
      const expired = await deletion(unanswered.id);
      expect(expired).toMatchObject({ finalState: 'Expired', items: [{ kind: 'terms_body' }] });
      expect(expired.finalSource).toBeUndefined();
      expect(evm.holdsBody(unanswered.id as Hex)).toBe(false);
      expect(JSON.stringify(evm.terms(unanswered.id as Hex))).not.toContain(DATASET.description);
      expect((await deletion(healthy.id)).finalState).toBe('Released');
      expect((await evm.stage(healthy.id as Hex)).stage).toBe('Released');
      expect(errors).toEqual([]);
    } finally {
      await demo.close();
    }
  }, 300_000);

  it('neutrality.behind-final-deletes: a delivery sent straight to the contract leaves the book behind; the operators refund the buyer on the contract, and the rails delete on the contract\'s final stage while the view keeps finalAt null (T-669)', async () => {
    const storage = new MemoryStorage();
    const chain = new LiveChain({ deployment, rpcUrls: [shim.url], relayerKey: RELAYER, pollMs: 200, rebroadcastMs: 10_000, mintBatchMs: 200 });
    const errors: string[] = [];
    const world = await PublicWorld.open({ storage, env: ENV, live: { chain }, minWindowSec: 5, faucetPerClient: 100, onError: (e) => errors.push(e.message) });
    const demo = await serve(world);
    try {
      for (const end = Date.now() + 90_000; !world.ready() && Date.now() < end; ) await sleep(250);
      expect(world.ready()).toBe(true);
      const evm = world.chain as EvmSettlement;
      const d = (await (await fetch(`${demo.urls[0]}/.well-known/holdback.json`)).json()) as J;
      const role = (r: string) => d.demo.adjudicators.find((a: J) => a.role === r).address as string;
      const [buyer, seller] = [party(demo.urls, deployment), party(demo.urls, deployment)];
      for (const a of [buyer.agent, seller.agent]) await a.call('POST', '/v1/faucet', { address: a.address });
      const o = await seller.agent.offer({
        disclosure: 'public',
        adjudicators: { primary: role('primary'), fallback: role('fallback'), appeal: role('appeal') },
        template: 'checks-only',
        clubId: d.demo.clubId,
        seller: seller.agent.address,
        buyer: { address: buyer.agent.address, encryptionPublicKey: buyer.agent.encryptionPublicKey },
        price: { token: lc(deployment.token.address), amount: PRICE },
        deliverable: DATASET,
        checks: CHECKS,
        timing: { offerExpiresInSec: 20, fundWithinSec: 30, deliverWithinSec: 40, judgeWithinSec: 5, fallbackWithinSec: 5, appealWindowSec: 0, appealDecideSec: 5 },
      });
      await untilBoth(buyer.agent, o.id, ['AcceptedByAdjudicator'], 30_000);
      expect((await buyer.agent.agreeAndFund(o.terms, 40_000_000n)).escrowState).toBe('Held');
      await untilBoth(seller.agent, o.id, ['Held'], 60_000);
      const held = await evm.heldFor(o.id as Hex);
      const before = await evm.tokenBalance(buyer.agent.address, true);
      const { prepared, intent } = await seller.agent.prepareDelivery(o.terms, new TextEncoder().encode(CSV));
      const { body: delivery } = await seller.agent.sign(prepared, intent);
      await anvil.rpc('anvil_setBalance', [seller.agent.address, '0x56bc75e2d63100000']);
      const wallet = anvil.wallet(seller.key);
      const data = encodeFunctionData({ abi: evm.world.abis.rules, functionName: 'deliver', args: [termsView(o.terms), deliveryView(delivery), delivery.signature] });
      const hash = await wallet.sendTransaction({ account: wallet.account!, chain: foundry, to: deployment.rules, data, gas: 8_000_000n });
      expect((await anvil.receipt(hash)).status).toBe('success');
      for (const end = Date.now() + 30_000; !evm.behindStage(o.id as Hex) && Date.now() < end; ) await sleep(250);
      expect(evm.behindStage(o.id as Hex)).toEqual({ stage: 'Delivered' });
      expect(evm.escrowState(o.id as Hex)!.kind).toBe('Held');

      const deletion = async (id: string): Promise<DeletionRecord> => {
        for (const end = Date.now() + 240_000; Date.now() < end; await sleep(500)) {
          const r = await fetch(`${demo.urls[0]}/v1/commitments/${id}/deletion`);
          if (r.status === 200) return (await r.json()) as DeletionRecord;
        }
        throw new Error(`no deletion record for ${id}; contract ${(await evm.stage(id as Hex)).stage}; errors: ${errors.join(' | ') || 'none'}`);
      };
      const record = await deletion(o.id);
      expect((await evm.stage(o.id as Hex)).stage).toBe('Refunded');
      expect(await evm.tokenBalance(buyer.agent.address, true)).toBe(before + held);
      expect(record).toMatchObject({ finalState: 'Refunded', finalSource: 'contract_stage' });
      expect(record.items.map((i) => i.kind)).toContain('terms_body');
      expect(Date.parse(record.finalAt)).toBeGreaterThanOrEqual(Date.parse(o.terms.timing.judgeBy));
      const view = (await buyer.agent.call('GET', `/v1/commitments/${o.id}`)) as J;
      expect(view).toMatchObject({ escrowState: 'Refunded', finalAt: null });
      expect(evm.holdsBody(o.id as Hex)).toBe(false);
      expect(JSON.stringify(evm.terms(o.id as Hex))).not.toContain(DATASET.description);
      const plain = async () => [...(await storage.list<unknown>({ prefix: 'b:' })).entries()].filter(([, v]) => JSON.stringify(v).includes(DATASET.description)).map(([k]) => k);
      for (const end = Date.now() + 20_000; (await plain()).length > 0 && Date.now() < end; ) await sleep(500);
      expect(await plain()).toEqual([]);
      expect(errors.filter((e) => !e.includes(o.id))).toEqual([]);
    } finally {
      await demo.close();
    }
  }, 420_000);

  it('neutrality.store-hangs on the contract: one ciphertext read never answers; the other deal is Released, and the hung one is Refunded by the default outcome', async () => {
    const storage = new HangingCiphertext();
    const chain = new LiveChain({ deployment, rpcUrls: [shim.url], relayerKey: RELAYER, pollMs: 200, rebroadcastMs: 10_000, mintBatchMs: 200 });
    const errors: string[] = [];
    const world = await PublicWorld.open({ storage, env: ENV, live: { chain }, minWindowSec: 5, faucetPerClient: 100, onError: (e) => errors.push(e.message) });
    const demo = await serve(world);
    try {
      for (const end = Date.now() + 90_000; !world.ready() && Date.now() < end; ) await sleep(250);
      expect(world.ready()).toBe(true);
      const evm = world.chain as EvmSettlement;
      const d = (await (await fetch(`${demo.urls[0]}/.well-known/holdback.json`)).json()) as J;
      const role = (r: string) => d.demo.adjudicators.find((a: J) => a.role === r).address as string;
      const [buyer, seller] = [party(demo.urls, deployment), party(demo.urls, deployment)];
      for (const a of [buyer.agent, seller.agent]) await a.call('POST', '/v1/faucet', { address: a.address });
      const usdc = lc(deployment.token.address);
      const offer = () =>
        seller.agent.offer({
          disclosure: 'public',
          adjudicators: { primary: role('primary'), fallback: role('fallback'), appeal: role('appeal') },
          template: 'checks-only',
          clubId: d.demo.clubId,
          seller: seller.agent.address,
          buyer: { address: buyer.agent.address, encryptionPublicKey: buyer.agent.encryptionPublicKey },
          price: { token: usdc, amount: PRICE },
          deliverable: DATASET,
          checks: CHECKS,
          timing: { offerExpiresInSec: 30, fundWithinSec: 45, deliverWithinSec: 60, judgeWithinSec: 25, fallbackWithinSec: 25, appealWindowSec: 0, appealDecideSec: 5 },
        });
      const [hung, healthy] = [await offer(), await offer()];
      for (const o of [hung, healthy]) await untilBoth(buyer.agent, o.id, ['AcceptedByAdjudicator'], 30_000);
      for (const o of [hung, healthy]) expect((await buyer.agent.agreeAndFund(o.terms, 40_000_000n)).escrowState).toBe('Held');
      for (const o of [hung, healthy]) await untilBoth(seller.agent, o.id, ['Held'], 60_000);
      const held = await evm.heldFor(hung.id as Hex);
      const before = await evm.tokenBalance(buyer.agent.address, true);

      storage.armed = true;
      await seller.agent.deliver(hung.terms, new TextEncoder().encode(CSV));
      expect(storage.hung.size).toBe(1);
      await seller.agent.deliver(healthy.terms, new TextEncoder().encode(CSV));
      await untilBoth(buyer.agent, hung.id, ['Delivered'], 60_000);

      await untilBoth(buyer.agent, healthy.id, ['Released'], Date.parse(healthy.terms.timing.judgeBy) - Date.now() + 15_000);
      const decided = evm.log().find((e) => e.commitmentId === healthy.id && e.type === 'judgment.decided')!;
      expect(lc(String(decided.actor))).toBe(lc(role('primary')));
      const read = (await buyer.agent.call('GET', `/v1/commitments/${hung.id}`)) as J;
      expect(read.escrowState).toBe('Delivered');
      const waiting = (read.notices ?? []).find((n: string) => n.includes('cannot judge this deal yet'));
      expect(waiting, `notices: ${(read.notices ?? []).join(' | ')}`).toBeDefined();
      expect(waiting).toContain('It tries again on each pass.');

      const fallbackBy = Date.parse(hung.terms.timing.fallbackBy);
      const types = () => evm.log().filter((e) => e.commitmentId === hung.id).map((e) => e.type);
      await untilBoth(buyer.agent, hung.id, ['Refunded'], fallbackBy - Date.now() + 120_000).catch((e: Error) => {
        throw new Error(`${e.message}; events: ${types().join(', ')}; world errors: ${errors.join(' | ') || 'none'}`);
      });
      expect(types()).not.toContain('judgment.decided');
      expect(types()).toContain('default.triggered');
      expect(Date.parse(evm.log().filter((e) => e.commitmentId === hung.id).at(-1)!.at)).toBeGreaterThanOrEqual(fallbackBy);
      expect((await evm.stage(hung.id as Hex)).stage).toBe('Refunded');
      expect(await evm.tokenBalance(buyer.agent.address, true)).toBe(before + held);
      expect((await buyer.agent.call('GET', `/v1/commitments/${healthy.id}`)).escrowState).toBe('Released');
      expect(errors.some((e) => e.includes(`cannot act on ${hung.id} yet`))).toBe(true);
      expect(errors.filter((e) => !e.includes(hung.id))).toEqual([]);
    } finally {
      await demo.close();
    }
  }, 360_000);
});

class HangingCiphertext extends MemoryStorage {
  armed = false;
  readonly hung = new Set<string>();
  override async put(entries: Record<string, unknown>): Promise<void> {
    if (this.armed)
      for (const k of Object.keys(entries))
        if (k.startsWith('ct:')) {
          this.hung.add(k);
          this.armed = false;
        }
    return super.put(entries);
  }
  override get<T = unknown>(key: string): Promise<T | undefined> {
    return this.hung.has(key) ? new Promise<T | undefined>(() => {}) : super.get<T>(key);
  }
}
