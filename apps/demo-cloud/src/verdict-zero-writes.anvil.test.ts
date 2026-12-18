import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { markedFake, markerFake } from '@holdback/adjudicator';
import { canonicalKeccak, verifySignedVerdict } from '@holdback/core';
import { sha256 } from '@holdback/core/crypto';
import { LiveChain } from '@holdback/settlement/live';
import { EvmWorld } from '@holdback/settlement/evm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { draftTerms, fileFor, judgeOf, postTerms, postWork, readVerdicts, Side, signTermsAs, waitForVerdict, sendTo, type AcceptanceSpec } from '../../../examples/signed-verdict.ts';
import { deploymentOf, ENV, ready, RELAYER, root, serve, sleep } from '../test/anvil.ts';
import { MemoryStorage, PublicWorld } from './index.js';


const SENDS = new Set(['eth_sendRawTransaction', 'eth_sendTransaction', 'eth_signTransaction', 'anvil_setStorageAt', 'anvil_setBalance', 'anvil_setCode', 'anvil_setNonce', 'hardhat_setStorageAt']);
const RUBRIC = { deterministicChecks: [{ id: 'no-hidden-text', type: 'hidden_characters_max', required: true, max: { total: 0 } }], rubric: { criteria: [{ id: 'c1', description: 'The summary names every decision.', weight: 100, anchors: { '0': 'no', '2': 'partly', '4': 'yes' } }], passThreshold: 300 } } as AcceptanceSpec;

async function counting(upstream: string): Promise<{ url: string; calls: Map<string, number>; close(): Promise<void> }> {
  const calls = new Map<string, number>();
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { method: string } | Array<{ method: string }>;
    for (const r of Array.isArray(body) ? body : [body]) calls.set(r.method, (calls.get(r.method) ?? 0) + 1);
    const answer = await fetch(upstream, { method: 'POST', headers: { 'content-type': 'application/json' }, body: Buffer.concat(chunks) });
    res.writeHead(answer.status, { 'content-type': 'application/json' });
    res.end(Buffer.from(await answer.arrayBuffer()));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    close: () => new Promise((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
  };
}

describe.skipIf(!ready)(`a signed verdict writes nothing to the chain, on anvil${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  let anvil: EvmWorld;
  beforeAll(async () => {
    anvil = await EvmWorld.start(root, { blockTimeSec: 1, token: 'test-usdc' });
  }, 120_000);
  afterAll(async () => {
    await anvil?.stop();
  });

  it('terms, work, a rejection, the same work again, reads and a stranger: no transaction, and every contract as it was', async () => {
    const deployment = deploymentOf(anvil);
    const rpc = await counting(anvil.rpcUrl);
    const chain = new LiveChain({ deployment, rpcUrls: [rpc.url], relayerKey: RELAYER, pollMs: 200, rebroadcastMs: 10_000, mintBatchMs: 200 });
    const storage = new MemoryStorage();
    const world = await PublicWorld.open({ storage, env: ENV, live: { chain }, judgeProvider: markedFake(markerFake()), minWindowSec: 5, onError: () => {} });
    const { start } = (await storage.get<{ start: string }>('meta'))!;
    await anvil.fresh(canonicalKeccak({ sim: 'holdback/demo-cloud/v1', start }));
    const demo = await serve(world);
    try {
      for (const end = Date.now() + 90_000; !world.ready() && Date.now() < end; ) await sleep(250);
      expect(world.ready()).toBe(true);
      await sleep(1500);
      const d = anvil.deployment;
      const watched = [d.escrow, d.rules, d.token, d.erc3009Collector, d.beacon, d.multicall, chain.funding, ...chain.lanes.map((l) => l.address)] as `0x${string}`[];
      const snapshot = () => Promise.all(watched.map(async (address) => {
        const p = await anvil.publicClient.getProof({ address, storageKeys: [] });
        return { address: address.toLowerCase(), storageHash: p.storageHash, codeHash: p.codeHash, nonce: p.nonce, balance: p.balance.toString() };
      }));
      const before = await snapshot();
      rpc.calls.clear();

      const send = sendTo(demo.urls[0]);
      const { judge, now } = (await judgeOf(send))!;
      const [buyer, seller] = [new Side(), new Side()];
      const terms = draftTerms({ buyer, seller, judge, now, attempts: 3, minutes: 60, deliverable: { kind: 'document', description: 'A summary', format: 'text/markdown' }, acceptance: RUBRIC });
      const accepted = await postTerms(send, judge, terms, { buyer: await signTermsAs(buyer, terms), seller: await signTermsAs(seller, terms) });
      await postTerms(send, judge, terms, accepted.post.signatures);
      const outcomes: string[] = [];
      for (const text of ['FAIL-ME: no decisions', 'We decided to ship on Friday.']) {
        const work = new TextEncoder().encode(text);
        const receipt = await postWork(send, seller, terms, accepted, work);
        const view = await waitForVerdict(send, buyer, receipt.termsId, sha256(work), { clock: () => now, everyMs: 100, forMs: 30_000 });
        const file = await fileFor(buyer, terms, accepted, view, sha256(work));
        expect(await verifySignedVerdict(file, { adjudicator: judge.adjudicator })).toEqual({ ok: true, value: true });
        outcomes.push(file.verdict.outcome);
        expect((await postWork(send, seller, terms, accepted, work)).state).toBe('decided');
      }
      await readVerdicts(send, seller, accepted.acceptance.termsId, now);
      await readVerdicts(send, new Side(), accepted.acceptance.termsId, now).catch(() => undefined);
      await sleep(1500);

      const sent = [...rpc.calls].filter(([m]) => SENDS.has(m));
      expect({ outcomes, sent }).toEqual({ outcomes: ['reject', 'accept'], sent: [] });
      expect(await snapshot()).toEqual(before);
      expect(rpc.calls.size, 'the count saw the world reading the chain while the flow ran').toBeGreaterThan(0);
    } finally {
      await demo.close();
      await rpc.close();
    }
  }, 180_000);
});
