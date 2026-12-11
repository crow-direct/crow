import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hex } from 'viem';
import { canonicalKeccak, openJudgmentNotes, type Hex32, type Judgment } from '@holdback/core';
import { LiveChain, type DeploymentFile, type EvmSettlement } from '@holdback/settlement/live';
import { EvmWorld } from '@holdback/settlement/evm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { checkBundle, fetchBundle } from '../../../examples/evidence.ts';
import { everyRead, leaks, MARKED, scanAsStranger } from '../../../examples/private-kit.ts';
import { deploymentOf, estimateShim, host, type J, lc, party, PRICE, ready, RELAYER, root, sleep, untilBoth } from '../test/anvil.ts';
import { MemoryStorage, PublicWorld } from './index.js';

class ScanStorage extends MemoryStorage {
  async scan(markers: readonly string[]): Promise<string[]> {
    const hits: string[] = [];
    for (const [k, v] of await this.list<unknown>({ prefix: '' })) if (leaks([k, v], markers).length) hits.push(k);
    return hits;
  }
}

describe.skipIf(!ready)(`private deals on a local chain through the public world (anvil; crow#1205)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  let anvil: EvmWorld;
  let deployment: DeploymentFile;
  let shim: Awaited<ReturnType<typeof estimateShim>>;
  const storage = new ScanStorage();
  const said: string[] = [];
  let world: PublicWorld;
  let demo: Awaited<ReturnType<typeof host>>;
  let d: J;

  beforeAll(async () => {
    anvil = await EvmWorld.start(root, { blockTimeSec: 1, token: 'test-usdc' });
    deployment = deploymentOf(anvil);
    shim = await estimateShim(anvil.rpcUrl);
    for (const k of ['log', 'info', 'warn', 'error'] as const) {
      const was = console[k].bind(console);
      console[k] = (...a: unknown[]) => {
        said.push(a.map(String).join(' '));
        was(...a);
      };
    }
    const chain = new LiveChain({ deployment, rpcUrls: [shim.url], relayerKey: RELAYER, pollMs: 200, rebroadcastMs: 10_000, mintBatchMs: 200 });
    world = await PublicWorld.open({ storage, env: {}, live: { chain, beacon: 'sim' }, requireLiveJudges: false, minWindowSec: 5, faucetPerClient: 100, onError: (e) => said.push(e.message) });
    const { start } = (await storage.get<{ start: string }>('meta'))!;
    await anvil.fresh(canonicalKeccak({ sim: 'holdback/demo-cloud/v1', start }));
    demo = await host(world);
    for (const end = Date.now() + 90_000; !world.ready() && Date.now() < end; ) await sleep(250);
    expect(world.ready()).toBe(true);
    d = (await (await fetch(`${demo.urls[0]}/.well-known/holdback.json`)).json()) as J;
  }, 200_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await demo?.close();
    await shim?.close();
    await anvil?.stop();
  });

  async function offered(tag: string, timing: J, acceptance: J = {}) {
    const marked = MARKED(tag);
    const m = { ...marked, acceptance: { ...marked.acceptance, ...acceptance } };
    const [b, s] = [party(demo.urls, deployment), party(demo.urls, deployment)];
    const [buyer, seller] = [b.agent, s.agent];
    for (const a of [buyer, seller]) await a.call('POST', '/v1/faucet', { address: a.address });
    const [primary, fallback, appeal] = d.demo.adjudicators.map((a: J) => a.address as string);
    const offer = await seller.offerPrivate({
      clubId: d.demo.clubId, buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey }, adjudicators: { primary, fallback, appeal },
      price: { token: lc(deployment.token.address), amount: PRICE }, deliverable: m.deliverable, acceptance: m.acceptance, timing: { appealWindowSec: 0, appealDecideSec: 60, ...timing },
    });
    const reads = everyRead({ commitmentId: offer.id, buyer: buyer.address, seller: seller.address, adjudicator: primary, clubId: d.demo.clubId });
    const unread = async (when: string) => {
      expect((await scanAsStranger(demo.urls, reads, m.markers)).found, when).toEqual({});
      await world.flushTelemetry();
      expect(await storage.scan(m.markers), `${when}: stored rows`).toEqual([]);
      expect(leaks(said, m.markers), `${when}: logs`).toEqual([]);
    };
    return { ...m, buyer, seller, buyerKey: b.key as Hex, offer, id: offer.id as Hex32, unread, fallback };
  }
  const deleted = async (id: Hex) => {
    for (let i = 0; i < 300; i++, await sleep(200)) if ((await fetch(`${demo.urls[0]}/v1/commitments/${id}/deletion`)).status === 200) return;
    throw new Error('no deletion record');
  };

  it('offer to a judged payment: the contract settles the same ID and signature, and the node stores, serves and logs no readable text', async () => {
    const x = await offered('bb01', { judgeWithinSec: 60, fallbackWithinSec: 60 });
    await x.unread('offered');
    await untilBoth(x.buyer, x.id, ['AcceptedByAdjudicator'], 30_000);
    for (const who of [x.buyer, x.seller]) expect(await who.openTerms(x.id)).toEqual(x.offer.terms);
    expect((await x.buyer.agreeAndFund(await x.buyer.openTerms(x.id), 40_000_000n)).escrowState).toBe('Held');
    expect((await (world.chain as EvmSettlement).stage(x.id)).stage).toBe('Held');
    await x.unread('held');
    await x.seller.deliver(x.offer.terms, new TextEncoder().encode(x.work));
    await untilBoth(x.buyer, x.id, ['Released'], 60_000);
    expect((await (world.chain as EvmSettlement).stage(x.id)).stage).toBe('Released');
    const record = (await x.buyer.readPrivate(`/v1/commitments/${x.id}/judgment`, x.id)) as Judgment;
    expect(record.panel.ran).toBe(true);
    expect((await openJudgmentNotes(record, x.seller.address as Hex, x.seller.encryptionSecretKey))!.deterministic.length).toBeGreaterThan(0);
    expect(await x.buyer.openDelivery(x.id)).toBe(x.work);
    await x.unread('judged');
    await deleted(x.id);
    await x.unread('after settlement');
    expect(await storage.get(`b:${x.id}`)).toMatchObject({ state: { terms: { prunedTerms: expect.any(Object) } } });
    vi.stubEnv('HOLDBACK_DEPLOYMENT', JSON.stringify(deployment));
    const keys = { signingKey: x.buyerKey, encryptionSecretKey: Buffer.from(x.buyer.encryptionSecretKey).toString('base64url') };
    const ask = { operator: demo.urls[0], rpc: shim.url };
    await expect(fetchBundle(x.id, ask)).rejects.toThrow(/this is a private deal/);
    await expect(fetchBundle(x.id, { ...ask, ...keys, signingKey: party(demo.urls, deployment).key })).rejects.toThrow(/401/);
    const checked = await checkBundle(await fetchBundle(x.id, { ...ask, ...keys, terms: x.offer.terms }));
    expect(checked.lines.join('\n')).toContain('This is a private deal, and this file holds its contract in the clear.');
    expect(checked.ok, checked.lines.join('\n')).toBe(true);
    expect(JSON.stringify(await storage.get(`b:${x.id}`), (_k, v) => (typeof v === 'bigint' ? String(v) : v))).not.toContain('privateTerms');
  }, 240_000);

  it('neutrality.private-deal-primary-offline: with the primary silent, the fallback opens the sealed terms at its turn and the contract pays', async () => {
    const x = await offered('bb02', { offerExpiresInSec: 30, fundWithinSec: 45, deliverWithinSec: 50, judgeWithinSec: 5, fallbackWithinSec: 60 });
    await untilBoth(x.buyer, x.id, ['AcceptedByAdjudicator'], 30_000);
    expect((await x.buyer.agreeAndFund(await x.buyer.openTerms(x.id), 40_000_000n)).escrowState).toBe('Held');
    const primary = world.adjudicators.primary;
    const was = primary.runOnce;
    primary.runOnce = async () => ({ accepted: [], declined: [], triggered: [], keyed: [], decided: [], undecided: [], held: [], cured: [], refused: [], unavailable: [] });
    try {
      await x.seller.deliver(x.offer.terms, new TextEncoder().encode(x.work));
      await untilBoth(x.buyer, x.id, ['Released'], 120_000);
    } finally {
      primary.runOnce = was;
    }
    const decided = (world.chain as EvmSettlement).log().find((e) => e.commitmentId === x.id && e.type === 'judgment.decided')!;
    expect(lc(String(decided.actor))).toBe(lc(x.fallback));
    await deleted(x.id);
    await x.unread('after settlement');
  }, 240_000);

  it('a private deal returned for cure on the contract: nothing readable is served, stored or logged, and the redelivery is paid (ADR-0062, crow#982)', async () => {
    const x = await offered('bb04', { judgeWithinSec: 60, fallbackWithinSec: 60 });
    await untilBoth(x.buyer, x.id, ['AcceptedByAdjudicator'], 30_000);
    expect((await x.buyer.agreeAndFund(await x.buyer.openTerms(x.id), 40_000_000n)).escrowState).toBe('Held');
    const evm = world.chain as EvmSettlement;
    const outcomes = () => evm.log().filter((e) => e.commitmentId === x.id && e.type === 'judgment.decided').map((e) => e.payload['outcome']);
    await x.seller.deliver(x.offer.terms, new TextEncoder().encode(`${x.markers.join(' ')}\n`));
    for (const end = Date.now() + 60_000; outcomes().length === 0 && Date.now() < end; ) await sleep(250);
    expect(outcomes()).toEqual(['cure']);
    expect((await evm.stage(x.id)).stage).toBe('Held');
    await x.unread('returned for cure');
    const cure = (await x.seller.readPrivate(`/v1/commitments/${x.id}/judgment`, x.id)) as Judgment;
    expect(cure.aggregate).toMatchObject({ decision: 'cure', reasons: [expect.stringMatching(/^required deterministic check failed: check-\d+/), expect.any(String)] });
    expect((await openJudgmentNotes(cure, x.seller.address as Hex, x.seller.encryptionSecretKey))!.deterministic.length).toBeGreaterThan(0);
    await x.seller.deliver(x.offer.terms, new TextEncoder().encode(x.work));
    await untilBoth(x.buyer, x.id, ['Released'], 60_000);
    expect(outcomes()).toEqual(['cure', 'accept']);
    await deleted(x.id);
    await x.unread('after settlement');
  }, 240_000);

  it('a private deal rejected with a grace period: nothing readable shows while the price is held, and the buyer takes the work (ADR-0048, crow#982)', async () => {
    const x = await offered('bb05', { judgeWithinSec: 60, fallbackWithinSec: 60, rejectGraceSec: 600 }, { cureCap: 0 });
    await untilBoth(x.buyer, x.id, ['AcceptedByAdjudicator'], 30_000);
    expect((await x.buyer.agreeAndFund(await x.buyer.openTerms(x.id), 40_000_000n)).escrowState).toBe('Held');
    const { delivery } = await x.seller.deliverAndShare(x.offer.terms, new TextEncoder().encode(`${x.markers.join(' ')}\n`));
    await untilBoth(x.buyer, x.id, ['Rejected'], 60_000);
    await x.unread('held reject');
    expect((await fetch(`${demo.urls[0]}/v1/commitments/${x.id}/deletion`)).status).not.toBe(200);
    expect((await x.buyer.earlyAccept(await x.buyer.openTerms(x.id), delivery)).escrowState).toBe('Released');
    expect((await (world.chain as EvmSettlement).stage(x.id)).stage).toBe('Released');
    await deleted(x.id);
    await x.unread('after settlement');
  }, 240_000);

  it("a vault buyer, whose contract cannot sign a read, opens the sealed offer its seller's quote carried and checks it against the operators", async () => {
    vi.stubEnv('HOLDBACK_DEPLOYMENT', JSON.stringify(deployment));
    vi.stubEnv('HOLDBACK_ROOT', root);
    const [{ VaultBuyer }, { viem }] = await Promise.all([import('../../../vault/client/vault-buyer.ts'), import('../../../vault/client/holdback.ts')]);
    const [agent, s] = [party(demo.urls, deployment), party(demo.urls, deployment)];
    const vault = lc(`0x${'b7'.repeat(20)}`);
    const dealSecret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
    const buyer = new VaultBuyer({ v: await viem(), operators: [...demo.urls], vault, module: vault, chainId: deployment.chainId, agentKey: agent.key as Hex, dealSecret, store: mkdtempSync(join(tmpdir(), 'private-vault-')), expect: { operatorFee: 'any' }, moduleAbi: [], log: () => {} });
    for (const address of [vault, s.agent.address]) await s.agent.call('POST', '/v1/faucet', { address });
    const [primary, fallback, appeal] = d.demo.adjudicators.map((a: J) => a.address as string);
    const m = MARKED('bb03');
    const offer = await s.agent.offerPrivate({
      clubId: d.demo.clubId, buyer: { address: vault, encryptionPublicKey: await buyer.publicKey() }, adjudicators: { primary, fallback, appeal },
      price: { token: lc(deployment.token.address), amount: PRICE }, deliverable: m.deliverable, acceptance: m.acceptance, timing: { appealWindowSec: 0, appealDecideSec: 60, judgeWithinSec: 60, fallbackWithinSec: 60 },
    });
    const p = buyer.newPurchase();
    await expect(buyer.contract(offer.id as Hex)).rejects.toThrow(/its quote carried no sealed offer/);
    buyer.save({ ...p, commitmentId: offer.id as Hex, quote: { sealed: { ...offer.sealed, id: offer.id, signatures: { seller: `0x${'11'.repeat(65)}` } } } });
    const { id, signatures: _s, ...terms } = await buyer.contract(offer.id as Hex); // eslint-disable-line @typescript-eslint/no-unused-vars
    expect([id, terms]).toEqual([offer.id, offer.terms]);
    const swapped = { ...offer.sealed, price: { ...offer.sealed.price, amount: '1' } };
    buyer.save({ ...p, commitmentId: offer.id as Hex, quote: { sealed: { ...swapped, id: offer.id, signatures: { seller: '0x' } } } });
    await expect(buyer.contract(offer.id as Hex)).rejects.toThrow(/not the commitment you asked for/);
  }, 120_000);
});
