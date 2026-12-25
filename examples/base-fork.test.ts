import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer as createHttpServer } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createPublicClient, http, toHex, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MemoryStorage, PublicWorld } from '@holdback/demo-cloud';
import { roundKey } from './e2e-keys.ts';
import { Round, Run } from './e2e-run.ts';
import { pick } from './e2e-scenarios.ts';
import { serveTwoOrigins } from './two-origins.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const held = vi.hoisted(() => ({ record: null as unknown }));
vi.mock('./deployments.ts', () => ({
  get SEPOLIA() {
    return held.record;
  },
}));

const root = new URL('../', import.meta.url).pathname;
const upstream = process.env['BASE_SEPOLIA_FORK_RPC'];
const ready = Boolean(upstream) && spawnSync('anvil', ['--version']).status === 0 && existsSync(join(root, 'contracts/out/HoldbackRules.sol/HoldbackRules.json'));
const SCRIPT = join(root, 'contracts/script/deploy-sepolia.sh');
const REPORT = process.env['BASE_FORK_REPORT'];

const run = (cmd: string, args: string[], env: Record<string, string> = {}) =>
  new Promise<{ code: number; out: string }>((resolve) => {
    const p = spawn(cmd, args, { cwd: root, env: { ...process.env, ...env } });
    let out = '';
    p.stdout.on('data', (d: Buffer) => (out += d.toString()));
    p.stderr.on('data', (d: Buffer) => (out += d.toString()));
    p.on('close', (code) => resolve({ code: code ?? -1, out }));
  });
const rpcCall = async (url: string, method: string, params: unknown[]): Promise<J> => {
  const body = (await (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()) as J;
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
};

describe.skipIf(!ready)(`the next contract version on a local fork of Base Sepolia${ready ? '' : ' (SKIPPED: needs BASE_SEPOLIA_FORK_RPC, anvil and forge build output in contracts/out)'}`, () => {
  let anvil: ChildProcess;
  let rpc: string;
  let record: J;
  let forkBlock: bigint;
  const dir = mkdtempSync(join(tmpdir(), 'base-fork-'));
  const report: J = { steps: [], deals: [] };

  beforeAll(async () => {
    const port = await new Promise<number>((ok) => {
      const s = createServer().listen(0, '127.0.0.1', () => {
        const p = (s.address() as AddressInfo).port;
        s.close(() => ok(p));
      });
    });
    anvil = spawn('anvil', ['--fork-url', upstream!, '--hardfork', 'prague', '--prune-history', '5000', '--host', '127.0.0.1', '--port', String(port), '--block-time', '0.2', '--silent'], { stdio: 'ignore' });
    rpc = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 300 && !(await rpcCall(rpc, 'eth_chainId', []).catch(() => null)); i++) await new Promise((ok) => setTimeout(ok, 200));
    expect(Number(await rpcCall(rpc, 'eth_chainId', []))).toBe(84532);
    forkBlock = BigInt(await rpcCall(rpc, 'eth_blockNumber', []));
  }, 120_000);
  afterAll(() => {
    anvil?.kill();
    if (REPORT) writeFileSync(REPORT, `${JSON.stringify(report, null, 2)}\n`);
  });

  it("the deploy script creates three contracts on Coinbase's escrow, and --check agrees", async () => {
    const keys = join(dir, 'keys');
    mkdirSync(keys);
    writeFileSync(join(dir, 'password'), 'rehearsal\n');
    const made = await run('cast', ['wallet', 'new', keys, '--unsafe-password', 'rehearsal']);
    await rpcCall(rpc, 'anvil_setBalance', [/0x[0-9a-fA-F]{40}/.exec(made.out)![0], '0x8ac7230489e80000']);
    const file = join(dir, 'record.json');
    const env = { DEPLOY_RECORD: file, DEPLOY_FINALITY: 'latest', DEPLOY_POLL_SEC: '1' };
    const keystore = join(keys, readdirSync(keys)[0]!);
    const liar = createHttpServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', async () => {
        const call = JSON.parse(body) as J;
        if (call.method === 'eth_getCode') return res.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, result: '0x6001' }));
        res.end(await (await fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).text());
      });
    });
    const second = await new Promise<string>((ok) => liar.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${(liar.address() as AddressInfo).port}`)));
    const refused = await run('bash', [SCRIPT, rpc, keystore, join(dir, 'password')], { ...env, DEPLOY_CROSSCHECK_RPC: second });
    liar.close();
    expect(refused.code).not.toBe(0);
    expect(refused.out).toMatch(/on DEPLOY_CROSSCHECK_RPC the code at 0xf968\S+ is not Coinbase's version 1\.1\.0/);
    expect(refused.out).not.toContain('deploy-sepolia: created');
    const d = await run('bash', [SCRIPT, rpc, keystore, join(dir, 'password')], env);
    expect(d.code, d.out).toBe(0);
    expect(d.out.match(/^deploy-sepolia: created /gm)).toHaveLength(3);
    record = JSON.parse(readFileSync(file, 'utf8'));
    expect(record).toMatchObject({ chainId: 84532, escrow: '0xf96815976523E00e65Be8f34cA5e64b4f41EB19c', appliesCure: true, appliesCancel: true, beaconMarginSec: 29, expiryMarginSec: 86400, existing: { AuthCaptureEscrow: { version: '1.1.0' } } });
    expect(Object.keys(record.contracts).sort()).toEqual(['DrandQuicknetBeacon', 'HoldbackRules']);
    const table = join(dir, 'tokens.json');
    const others = JSON.parse(readFileSync(join(root, 'packages/settlement/evm/accepted-tokens.json'), 'utf8')) as J;
    delete others['84532'];
    writeFileSync(table, JSON.stringify(others));
    const unlisted = await run('bash', [SCRIPT, '--check', rpc], { ...env, ACCEPTED_TOKENS: table });
    expect(unlisted.out).toContain('has no entry for Base Sepolia');
    writeFileSync(table, JSON.stringify({ ...others, 84532: { address: record.token.address, symbol: 'tUSDC', decimals: 6 } }));
    const check = await run('bash', [SCRIPT, '--verify', rpc], { ...env, ACCEPTED_TOKENS: table, VERIFY_DRY_RUN: '1' });
    expect(check.code, check.out).toBe(0);
    expect(check.out).toContain('all 3 are exact');
    for (const [name, tx] of [['beacon', record.contracts.DrandQuicknetBeacon.tx], ['token', record.token.tx], ['rules', record.contracts.HoldbackRules.tx]]) {
      report.steps.push({ name: `create ${name}`, tx, gas: Number((await rpcCall(rpc, 'eth_getTransactionReceipt', [tx])).gasUsed) });
    }
  }, 900_000);

  it('four deals settle through both operators: paid, refunded, returned and delivered again, rejected and then accepted', async () => {
    held.record = record;
    const { ACCEPTED_TOKENS, LiveChain } = (await import(pathToFileURL(createRequire(join(root, 'apps/demo-cloud/package.json')).resolve('@holdback/settlement/live')).href)) as J;
    ACCEPTED_TOKENS['84532'] = { address: record.token.address, symbol: 'tUSDC', decimals: 6 };
    const relayerKey = generatePrivateKey();
    await rpcCall(rpc, 'anvil_setBalance', [privateKeyToAccount(relayerKey).address, '0x8ac7230489e80000']);
    const chain = new LiveChain({ deployment: record, rpcUrls: [rpc], relayerKey });
    const errors: string[] = [];
    const world = await PublicWorld.open({ storage: new MemoryStorage(), env: {}, live: { chain }, minWindowSec: 10, faucetPerClient: 100, requireLiveJudges: false, onError: (e) => errors.push(e.message) });
    const demo = await serveTwoOrigins(world, { tickMs: 1000 });
    try {
      for (const end = Date.now() + 120_000; !world.ready() && Date.now() < end; ) await new Promise((ok) => setTimeout(ok, 250));
      expect(world.ready(), errors.join('\n')).toBe(true);
      expect(await (await fetch(`${demo.urls[0]}/v1/status`)).json()).toMatchObject({ settlement: { chainId: '84532' } });
      const seed = generatePrivateKey();
      for (const role of ['buyer', 'seller'] as const) await rpcCall(rpc, 'anvil_setBalance', [privateKeyToAccount(roundKey(seed, role)).address, '0xde0b6b3a7640000']);
      const round = await Round.open({ operators: demo.urls, seed, rpcUrl: rpc, t220: true, homepage: false });
      for (const s of pick(['12', '2', '13', '14'])) {
        const r = new Run(round, s.id, s.title);
        await s.run(r);
        expect(r.checks.filter((c: J) => !c.ok), s.title).toEqual([]);
        for (const d of r.deals) {
          const txs = d.transactions.map((t) => ({ steps: t.steps.join(', '), tx: t.tx, gas: Number(t.gasUsed), block: t.block }));
          report.deals.push({ scenario: s.id, label: d.label, checks: r.checks.length, seconds: ((txs.at(-1)!.block - txs[0]!.block) * 0.2).toFixed(1), txs });
        }
      }
      expect(errors).toEqual([]);
    } finally {
      await demo.close();
    }
  }, 900_000);

  it("Base's own node runs the same transactions, read-only, under its gas rules", async () => {
    const fork = createPublicClient({ transport: http(rpc) });
    const wanted = new Set<string>([...report.steps.map((s: J) => s.tx), ...report.deals.flatMap((d: J) => d.txs.map((t: J) => t.tx))]);
    const txs: J[] = [];
    for (let b = forkBlock + 1n, head = await fork.getBlockNumber(); b <= head; b++) txs.push(...((await fork.getBlock({ blockNumber: b, includeTransactions: true })).transactions as J[]).filter((t) => t.input !== '0x').map((t) => ({ ...t, block: b })));
    const stateOverrides = Object.fromEntries([...new Set(txs.map((t) => t.from.toLowerCase()))].map((a) => [a, { balance: toHex(10n ** 20n) }]));
    const now = Math.floor(Date.now() / 1000);
    const times = await Promise.all(txs.map(async (t) => Number((await fork.getBlock({ blockNumber: t.block })).timestamp)));
    const shift = Math.max(0, now - times[0]! + 5);
    const blockStateCalls = txs.map((t, i) => ({ ...(i === 0 ? { stateOverrides } : {}), blockOverrides: { time: toHex(Math.max(times[i]! + shift, now + 5 + i)) }, calls: [{ from: t.from, ...(t.to ? { to: t.to } : {}), data: t.input }] }));
    const sim = (await rpcCall(upstream!, 'eth_simulateV1', [{ blockStateCalls, validation: false }, 'latest'])) as J[];
    report.simulated = txs.flatMap((t, i) => (wanted.has(t.hash) ? [{ tx: t.hash, status: sim[i].calls[0].status, gas: Number(sim[i].calls[0].gasUsed) }] : []));
    expect(report.simulated).toHaveLength(wanted.size);
    expect(report.simulated.filter((s: J) => s.status !== '0x1')).toEqual([]);
    const onFork = new Map<string, number>([...report.steps, ...report.deals.flatMap((d: J) => d.txs)].map((t: J) => [t.tx, t.gas]));
    for (const s of report.simulated) {
      expect(Math.abs(s.gas - onFork.get(s.tx)!) / s.gas, s.tx).toBeLessThan(0.01);
      expect(s.gas).toBeLessThan(16_777_216);
    }
    const oracle = '0x420000000000000000000000000000000000000F' as const;
    const live = createPublicClient({ transport: http(upstream!) });
    const abi = [{ type: 'function', name: 'getL1Fee', stateMutability: 'view', inputs: [{ name: 'data', type: 'bytes' }], outputs: [{ type: 'uint256' }] }] as const;
    report.dataFeesWei = [];
    for (const hash of wanted) {
      const raw = (await rpcCall(rpc, 'eth_getRawTransactionByHash', [hash]).catch(() => null)) as Hex | null;
      if (raw) report.dataFeesWei.push({ tx: hash, bytes: raw.length / 2 - 1, wei: String(await live.readContract({ address: oracle, abi, functionName: 'getL1Fee', args: [raw] })) });
    }
    expect(wanted.size).toBeGreaterThan(15);
  }, 300_000);
});
