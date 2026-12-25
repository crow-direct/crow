import type { ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { privateKeyToAccount } from 'viem/accounts';
import { createPublicClient, http, toHex, type Hex } from 'viem';
import { wholeSecond } from '@holdback/core';
import { GAS_CAP, LiveChain, type DeploymentFile } from '@holdback/settlement/live';
import { anvilAvailable, spawnAnvil } from '@holdback/settlement/evm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CSV, ENV, Outsider, outsideDeal, RELAYER, root, runTry, serve, sleep, untilBoth, type J } from '../test/anvil.ts';
import { MemoryStorage, PublicWorld } from './index.js';

const forkRpc = process.env['BASE_SEPOLIA_FORK_RPC'];
const deploymentFile = `${root}contracts/deployments/base-sepolia.json`;
const DOCS = ['llms.txt', 'ref/http.txt', 'ref/signing.txt', 'ref/http-seller.txt', 'ref/http-buyer.txt'];

async function publicFilesPinnedTo(record: DeploymentFile): Promise<string> {
  const dir = `${mkdtempSync(join(tmpdir(), 'walkthrough-'))}/`;
  const live = JSON.parse(readFileSync(`${root}contracts/deployments/sepolia.json`, 'utf8')) as DeploymentFile;
  const { regenerateDeployments } = (await import(`${root}scripts/record-copies.mjs`)) as J;
  mkdirSync(`${dir}examples`);
  mkdirSync(`${dir}site/ref`, { recursive: true });
  for (const f of readdirSync(`${root}examples`)) if (f === 'package.json' || (f.endsWith('.ts') && !f.endsWith('.test.ts'))) copyFileSync(`${root}examples/${f}`, `${dir}examples/${f}`);
  symlinkSync(`${root}examples/node_modules`, `${dir}examples/node_modules`);
  writeFileSync(`${dir}examples/deployments.ts`, regenerateDeployments(readFileSync(`${root}examples/deployments.ts`, 'utf8'), record));
  copyFileSync(`${root}site/walkthrough.mjs`, `${dir}site/walkthrough.mjs`);
  const pins = [[live.rules, record.rules], [live.token.address, record.token.address], [live.escrow, record.escrow], [live.erc3009Collector, record.erc3009Collector]] as const;
  for (const f of DOCS) {
    const text = pins.reduce((t, [from, to]) => t.replaceAll(new RegExp(from, 'gi'), to.toLowerCase()), readFileSync(`${root}site/${f}`, 'utf8'));
    writeFileSync(`${dir}site/${f}`, text.replaceAll(`"chainId": ${live.chainId}`, `"chainId": ${record.chainId}`));
  }
  return dir;
}

const forkReady = anvilAvailable() && !!forkRpc && existsSync(deploymentFile);

describe.skipIf(!forkReady)(`the public world on a Base Sepolia fork${forkReady ? '' : ' (SKIPPED: needs BASE_SEPOLIA_FORK_RPC and contracts/deployments/base-sepolia.json)'}`, () => {
  let anvil: ChildProcess;
  let rpc: string;
  let forkBlock: bigint;
  const deployment = forkReady ? (JSON.parse(readFileSync(deploymentFile, 'utf8')) as DeploymentFile) : (undefined as never);
  beforeAll(async () => {
    const port = await new Promise<number>((resolve) => {
      const s = createNetServer().listen(0, '127.0.0.1', () => {
        const p = (s.address() as AddressInfo).port;
        s.close(() => resolve(p));
      });
    });
    const remote = (await (await fetch(forkRpc!, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }) })).json()) as { result?: string };
    if (typeof remote.result !== 'string') throw new Error('BASE_SEPOLIA_FORK_RPC answered no block number');
    const pin = String(BigInt(remote.result) - 50n);
    anvil = spawnAnvil(['--fork-url', forkRpc!, '--fork-block-number', pin, '--hardfork', 'prague', '--prune-history', '100', '--host', '127.0.0.1', '--port', String(port), '--block-time', '0.2', '--silent']);
    rpc = `http://127.0.0.1:${port}`;
    const call = (method: string, params: unknown[]) => fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }).then((r) => r.json() as Promise<{ result?: unknown }>);
    for (let i = 0; i < 300 && !(await call('eth_chainId', []).catch(() => ({}))).result; i++) await new Promise((r) => setTimeout(r, 200));
    const head = await call('eth_blockNumber', []).catch(() => ({ result: undefined }));
    if (typeof head.result !== 'string') throw new Error(`anvil did not fork ${forkRpc} within 60 s`);
    forkBlock = BigInt(head.result);
    await call('anvil_setBalance', [privateKeyToAccount(RELAYER).address, '0x8ac7230489e80000']);
  }, 90_000);
  afterAll(() => {
    anvil?.kill();
  });

  it('runs try.ts, then site/walkthrough.mjs following llms.txt literally with the pins moved to this record, to Released on the deployed contracts', async () => {
    const chain = new LiveChain({ deployment, rpcUrls: [rpc], relayerKey: RELAYER, pollMs: 300, rebroadcastMs: 20_000, mintBatchMs: 300 });
    await chain.verify();
    const world = await PublicWorld.open({ storage: new MemoryStorage(), env: ENV, live: { chain } });
    const demo = await serve(world);
    const files = await publicFilesPinnedTo(deployment);
    try {
      for (const end = Date.now() + 120_000; !world.ready() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 500));
      expect(world.ready()).toBe(true);
      const run = await runTry({ HOLDBACK_OPERATORS: demo.urls.join(',') }, 'examples/try.ts', files);
      console.log(`examples/try.ts (exit ${run.code}):\n${run.out}`);
      expect(run.out).toMatch(/^done\s+commitment 0x[0-9a-f]{64} Released$/m);
      expect(run.out.split('\n').filter((l) => l.startsWith('chain')).map((l) => l.split(/\s+/)[1])).toEqual(['funded', 'delivered', 'decided']);
      const walk = await runTry({ OP1: demo.urls[0], OP2: demo.urls[1] }, 'site/walkthrough.mjs', files);
      console.log(`site/walkthrough.mjs (exit ${walk.code}):\n${walk.out}`);
      expect(walk.out).toMatch(/^walkthrough PASS/m);
      expect(walk.code).toBe(0);
    } finally {
      rmSync(files, { recursive: true, force: true });
      await demo.close();
    }

    const fork = createPublicClient({ transport: http(rpc) });
    const txs: { from: Hex; to: Hex; input: Hex; value: bigint }[] = [];
    for (let b = forkBlock + 1n, latest = await fork.getBlockNumber(); b <= latest; b++) txs.push(...(await fork.getBlock({ blockNumber: b, includeTransactions: true })).transactions.map((t) => ({ from: t.from, to: t.to!, input: t.input, value: t.value })));
    const stateOverrides = Object.fromEntries([...new Set(txs.map((t) => t.from.toLowerCase()))].map((a) => [a, { balance: toHex(10n ** 20n) }]));
    const now = Math.floor(Date.now() / 1000);
    const blockStateCalls = txs.map((t, i) => ({ ...(i === 0 ? { stateOverrides } : {}), blockOverrides: { time: toHex(now + 12 * (i + 1)) }, calls: [{ from: t.from, to: t.to, data: t.input, value: toHex(t.value) }] }));
    const sim = (await (await fetch(forkRpc!, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_simulateV1', params: [{ blockStateCalls, validation: false }, 'latest'] }) })).json()) as { result?: { calls: { status: string; gasUsed: string }[] }[]; error?: unknown };
    if (!sim.result) throw new Error(`eth_simulateV1 on BASE_SEPOLIA_FORK_RPC answered no result: ${JSON.stringify(sim.error ?? sim)}`);
    const gas = sim.result.map((b) => b.calls[0]!);
    expect(gas.map((c) => c.status)).toEqual(txs.map(() => '0x1'));
    for (const c of gas) expect((BigInt(c.gasUsed) * 5n) / 4n).toBeLessThanOrEqual(GAS_CAP);
    console.log(`Base Sepolia gas per transaction (eth_simulateV1): ${gas.map((c) => BigInt(c.gasUsed)).join(', ')}`);
  }, 600_000);

  it('an outside adjudicator registers, accepts and decides one deal as primary on the deployed contracts (T-221)', async () => {
    const chain = new LiveChain({ deployment, rpcUrls: [rpc], relayerKey: RELAYER, pollMs: 300, rebroadcastMs: 20_000, mintBatchMs: 300 });
    await chain.verify();
    const world = await PublicWorld.open({ storage: new MemoryStorage(), env: ENV, live: { chain }, faucetPerClient: 100 });
    const demo = await serve(world);
    try {
      for (const end = Date.now() + 120_000; !world.ready() && Date.now() < end; ) await sleep(500);
      expect(world.ready()).toBe(true);
      const d = (await (await fetch(`${demo.urls[0]}/.well-known/holdback.json`)).json()) as J;
      const [, fallback, appeal] = d.demo.adjudicators.map((a: J) => a.address as string);
      const outsider = new Outsider(world, demo.urls, 't-221/fork-outsider', { trusted: [fallback, appeal] });
      expect((await outsider.register(wholeSecond(Date.now() - 60_000))).status).toBe(200);
      const deal = await outsideDeal(demo.urls, deployment, outsider, { work: CSV, timing: { judgeWithinSec: 120, fallbackWithinSec: 120, appealWindowSec: 0, appealDecideSec: 120 } });
      expect((await outsider.runOnce()).decided).toEqual([{ commitmentId: deal.id, role: 'primary', outcome: 'accept' }]);
      await untilBoth(deal.buyer, deal.id, ['Released'], 120_000);
      expect(await deal.buyer.openDelivery(deal.id)).toBe(CSV);
    } finally {
      await demo.close();
    }
  }, 600_000);
});
