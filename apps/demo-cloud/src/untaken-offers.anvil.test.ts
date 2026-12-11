import { LiveChain, type DeploymentFile } from '@holdback/settlement/live';
import { EvmWorld } from '@holdback/settlement/evm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { everyRead, leaks, MARKED, scanAsStranger } from '../../../examples/private-kit.ts';
import { deploymentOf, estimateShim, host, type J, lc, party, PRICE, ready, RELAYER, root, sleep, untilBoth } from '../test/anvil.ts';
import { MemoryStorage, PublicWorld } from './index.js';

const GRACE_MS = 60_000;

describe.skipIf(!ready)(`an offer nobody takes loses its readable terms at expiry (anvil; ADR-0058, crow#1205)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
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

  it('a public and a private offer the primary accepted, and the public offer that replaced the first: each is gone from every read and every row once it expires, with no caller', async () => {
    const storage = new MemoryStorage();
    const world = await PublicWorld.open({ storage, env: {}, live: { chain: new LiveChain({ deployment, rpcUrls: [shim.url], relayerKey: RELAYER, pollMs: 200, rebroadcastMs: 10_000, mintBatchMs: 200 }), beacon: 'sim' }, requireLiveJudges: false, minWindowSec: 5 });
    const demo = await host(world);
    try {
      for (const end = Date.now() + 90_000; !world.ready() && Date.now() < end; ) await sleep(250);
      const d = (await (await fetch(`${demo.urls[0]}/.well-known/holdback.json`)).json()) as J;
      const [primary, fallback, appeal] = d.demo.adjudicators.map((a: J) => a.address as string);
      const [buyer, seller] = [party(demo.urls, deployment).agent, party(demo.urls, deployment).agent];
      for (const a of [buyer, seller]) await a.call('POST', '/v1/faucet', { address: a.address });
      const offer = async (tag: string, disclosure: string) => {
        const m = MARKED(tag);
        const made = await seller.offer({
          disclosure, template: 'default', clubId: d.demo.clubId, seller: seller.address, buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey }, adjudicators: { primary, fallback, appeal },
          price: { token: lc(deployment.token.address), amount: PRICE }, deliverable: m.deliverable, checks: m.acceptance.deterministicChecks, rubric: m.acceptance.rubric,
          timing: { offerExpiresInSec: 25, fundWithinSec: 40, deliverWithinSec: 60, judgeWithinSec: 5, fallbackWithinSec: 5, appealWindowSec: 0, appealDecideSec: 5 },
        });
        const reads = everyRead({ commitmentId: made.id, buyer: buyer.address, seller: seller.address, adjudicator: primary, clubId: d.demo.clubId });
        return { ...made, markers: m.markers, reads, expiresAt: Date.parse(made.terms.timing.offerExpiresAt) };
      };
      const replaced = await offer('cc01', 'public');
      const replacing = await offer('cc02', 'public');
      const hidden = await offer('cc03', 'private');
      const all = [replaced, replacing, hidden];
      for (const x of all) await untilBoth(buyer, x.id, ['AcceptedByAdjudicator'], 30_000);
      const rows = async (markers: readonly string[]) => [...(await storage.list<unknown>({ prefix: '' }))].filter(([, v]) => leaks(v, markers).length).map(([k]) => k);
      expect(Object.keys((await scanAsStranger(demo.urls, replaced.reads, replaced.markers)).found).sort()).toEqual(demo.urls.map((u) => `${u}/v1/commitments/${replaced.id}/terms`).sort());
      expect((await scanAsStranger(demo.urls, hidden.reads, hidden.markers)).found).toEqual({});
      expect(await rows(hidden.markers)).toEqual([]);

      for (const x of all) {
        await untilBoth(buyer, x.id, ['Expired'], 120_000);
        for (let i = 0; i < 100 && (await fetch(`${demo.urls[0]}/v1/commitments/${x.id}/deletion`)).status !== 200; i++) await sleep(200);
        expect(Date.now()).toBeLessThan(x.expiresAt + GRACE_MS + 30_000);
        expect((await scanAsStranger(demo.urls, x.reads, x.markers)).found).toEqual({});
        const served = (await (await fetch(`${demo.urls[0]}/v1/commitments/${x.id}/terms`)).json()) as J;
        expect([served.deliverable, served.acceptance, served.privateTerms]).toEqual([undefined, undefined, undefined]);
      }
      await world.flushTelemetry();
      for (const x of all) expect(await rows(x.markers)).toEqual([]);
    } finally {
      await demo.close();
    }
  }, 300_000);
});
