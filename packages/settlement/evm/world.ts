import { spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { createPublicClient, createWalletClient, http, toHex, TransactionReceiptNotFoundError, type Abi, type Address, type Hex, type PublicClient, type TransactionReceipt, type WalletClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { spawnAnvil } from './anvil.js';
export { spawnAnvil } from './anvil.js';
import type { Abis, Deployment, EvmChain, Mined } from './chain.js';
import { assertLocalRpc, assertSafeChain } from './guard.js';
import { rawCheckCall, type CheckCall } from './signer-reads.js';

export type { Abis, Deployment } from './chain.js';

export const LOCAL_CHAIN_ID = 31337;
export const ANVIL_DEPLOYER_KEY: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const ANVIL_GENESIS_TIME = 1_700_000_000;
export const EXPIRY_MARGIN = 86_400n;

export interface Artifact {
  abi: Abi;
  bytecode: Hex;
}

export function artifact(root: string, file: string, name: string): Artifact {
  const path = join(root, 'contracts', 'out', file, `${name}.json`);
  if (!existsSync(path)) throw new Error(`no artifact ${path}: run \`forge build\` in contracts/ first`);
  const json = JSON.parse(readFileSync(path, 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
  return { abi: json.abi, bytecode: json.bytecode.object };
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

export function anvilAvailable(): boolean {
  return spawnSync('anvil', ['--version'], { encoding: 'utf8' }).status === 0;
}

const BOOT_SIM_SEED: Hex = `0x${'00'.repeat(32)}`;

const TX_GAS = 3_000_000n;

const RECEIPT_POLL_MS = 25;
const RECEIPT_TIMEOUT_MS = 10_000;
const RECEIPT_TIMEOUT_BLOCKS = 3;

class Miner {
  private last: Promise<unknown> = Promise.resolve();
  private held = 0;
  private readonly timer: ReturnType<typeof setInterval>;
  private busy = false;

  constructor(private readonly client: PublicClient, everyMs: number) {
    this.timer = setInterval(() => {
      if (this.held > 0 || this.busy) return;
      this.busy = true;
      this.last = client.request({ method: 'evm_mine' as never, params: [] as never }).catch(() => undefined).finally(() => (this.busy = false));
    }, everyMs);
  }

  async paused<T>(f: () => Promise<T>): Promise<T> {
    this.held++;
    try {
      await this.last;
      return await f();
    } finally {
      this.held--;
    }
  }

  async mine(): Promise<void> {
    await this.client.request({ method: 'evm_mine' as never, params: [] as never });
  }

  stop(): void {
    this.held++;
    clearInterval(this.timer);
  }
}

export class EvmWorld implements EvmChain {
  readonly chainId = LOCAL_CHAIN_ID;
  readonly clock = 'scenario' as const;
  readonly relayer: Address = privateKeyToAccount(ANVIL_DEPLOYER_KEY).address;
  readonly expiryMargin = EXPIRY_MARGIN;
  readonly beaconMarginSec: number;
  readonly appliesCure: boolean;
  readonly appliesCancel: boolean;
  private snapshotId: Hex | null = null;
  private miner: Miner | null = null;

  private constructor(
    readonly rpcUrl: string,
    readonly publicClient: PublicClient,
    readonly deployment: Deployment,
    readonly abis: Abis,
    readonly tokenDomain: { name: string; version: string },
    private readonly proc: ChildProcess | null,
    private readonly deployRules: (simSeed: Hex) => Promise<RulesDeployment>,
    private readonly receiptTimeoutMs: number,
    beaconMarginSec: number,
  ) {
    this.beaconMarginSec = beaconMarginSec;
    this.appliesCure = abis.rules.some((e) => 'name' in e && e.name === 'curesOf');
    this.appliesCancel = abis.rules.some((e) => 'name' in e && e.name === 'cancel');
  }

  static async start(
    root: string,
    options: { rpcUrl?: string; blockTimeSec?: number; token?: 'local-usdc' | 'test-usdc'; receiptTimeoutMs?: number; beaconMarginSec?: number; startAt?: number } = {},
  ): Promise<EvmWorld> {
    let proc: ChildProcess | null = null;
    let miner: Miner | null = null;
    let rpcUrl = options.rpcUrl;
    if (!rpcUrl) {
      const port = await freePort();
      const clock = options.blockTimeSec ? [...(options.blockTimeSec < 1 ? ['--no-mining'] : ['--block-time', String(options.blockTimeSec)]), ...(options.startAt ? ['--timestamp', String(options.startAt)] : [])] : ['--timestamp', String(ANVIL_GENESIS_TIME)];
      proc = spawnAnvil(['--chain-id', String(LOCAL_CHAIN_ID), '--host', '127.0.0.1', '--port', String(port), ...clock, '--hardfork', 'prague', '--prune-history', '100', '--silent']);
      rpcUrl = `http://127.0.0.1:${port}`;
    }
    assertLocalRpc(rpcUrl);
    const publicClient = createPublicClient({ chain: foundry, transport: http(rpcUrl), cacheTime: 0 }) as PublicClient;
    const receiptTimeoutMs = options.receiptTimeoutMs ?? Math.max(RECEIPT_TIMEOUT_MS, RECEIPT_TIMEOUT_BLOCKS * 1000 * (options.blockTimeSec ?? 0));
    try {
      await waitFor(publicClient);
      if (proc && options.blockTimeSec && options.blockTimeSec < 1) miner = new Miner(publicClient, options.blockTimeSec * 1000);
      const chainId = await publicClient.getChainId();
      assertSafeChain(chainId);
      if (chainId !== LOCAL_CHAIN_ID) throw new RangeError(`kind local expects anvil chain id ${LOCAL_CHAIN_ID}, got ${chainId}`);
      const testUsdc = options.token === 'test-usdc';
      const beaconMarginSec = options.beaconMarginSec ?? 0;
      const { base, abis, deployRules } = await deploy(root, rpcUrl, publicClient, testUsdc ? ['TestUSDC.sol', 'TestUSDC'] : ['LocalUSDC.sol', 'LocalUSDC'], receiptTimeoutMs, beaconMarginSec, miner);
      const first = async () => ({ snapshotId: (await publicClient.request({ method: 'evm_snapshot' as never, params: [] as never })) as Hex, rules: await deployRules(BOOT_SIM_SEED) });
      const { snapshotId, rules } = await (miner ? miner.paused(first) : first());
      const tokenDomain = testUsdc ? { name: 'Crow Test USDC', version: '1' } : { name: 'USD Coin', version: '1' };
      const world = new EvmWorld(rpcUrl, publicClient, { ...base, ...rules }, abis, tokenDomain, proc, deployRules, receiptTimeoutMs, beaconMarginSec);
      world.snapshotId = snapshotId;
      world.miner = miner;
      return world;
    } catch (e) {
      miner?.stop();
      proc?.kill();
      throw e;
    }
  }

  async rpc<T>(method: string, params: unknown[]): Promise<T> {
    const ask = async () => (await this.publicClient.request({ method: method as never, params: params as never })) as T;
    return this.miner && method === 'evm_revert' ? this.miner.paused(ask) : ask();
  }

  fresh(simSeed: Hex = BOOT_SIM_SEED): Promise<void> {
    const again = () => this.redeploy(simSeed);
    return this.miner ? this.miner.paused(again) : again();
  }

  private async redeploy(simSeed: Hex): Promise<void> {
    if (!this.snapshotId) throw new Error('EvmWorld has no snapshot');
    const ok = await this.rpc<boolean>('evm_revert', [this.snapshotId]);
    if (!ok) throw new Error('anvil refused evm_revert');
    this.snapshotId = await this.rpc<Hex>('evm_snapshot', []);
    const d = await this.deployRules(simSeed);
    if (d.rules !== this.deployment.rules || d.beacon !== this.deployment.beacon || d.fromBlock !== this.deployment.fromBlock) {
      throw new Error(`the rules redeployment moved: ${JSON.stringify({ ...d, fromBlock: String(d.fromBlock) })}`);
    }
  }

  wallet(key: Hex): WalletClient {
    return createWalletClient({ account: privateKeyToAccount(key), chain: foundry, transport: http(this.rpcUrl) });
  }

  senderFor(): Address {
    return this.relayer;
  }

  async simulate(tx: { from: Address; to: Address; data: Hex; overrides?: ReadonlyArray<{ address: Address; code: Hex }> }, at?: number): Promise<void> {
    if (at !== undefined) await this.rpc('evm_setNextBlockTimestamp', [at]);
    const call = { from: tx.from, to: tx.to, data: tx.data, gas: toHex(TX_GAS), gasPrice: toHex(await this.gasPrice()) };
    await this.rpc('eth_call', tx.overrides?.length ? [call, 'pending', Object.fromEntries(tx.overrides.map((o) => [o.address, { code: o.code }]))] : [call, 'pending']);
  }

  async callAt(tx: CheckCall, at: number): Promise<Hex> {
    await this.rpc('evm_setNextBlockTimestamp', [at]);
    const [call, overrides] = rawCheckCall(tx);
    return (await this.rpc('eth_call', [call, 'pending', overrides])) as Hex;
  }

  async gasPrice(): Promise<bigint> {
    return 2n * (await this.publicClient.getGasPrice());
  }

  async send(tx: { key?: Hex; to: Address; data: Hex; value?: bigint }, at?: number): Promise<Mined> {
    if (at !== undefined) await this.rpc('evm_setNextBlockTimestamp', [at]);
    const wallet = this.wallet(tx.key ?? ANVIL_DEPLOYER_KEY);
    const hash = await wallet.sendTransaction({ account: wallet.account!, chain: wallet.chain, to: tx.to, data: tx.data, gas: TX_GAS, ...(tx.value ? { value: tx.value } : {}) });
    const r = await this.receipt(hash);
    const timestamp = at ?? Number((await this.publicClient.getBlock({ blockNumber: r.blockNumber })).timestamp);
    return { hash, from: wallet.account!.address, status: r.status, gasUsed: r.gasUsed, blockNumber: r.blockNumber, timestamp, logs: r.logs };
  }

  receipt(hash: Hex): Promise<TransactionReceipt> {
    return receiptOf(this.publicClient, hash, this.receiptTimeoutMs);
  }

  async stop(): Promise<void> {
    this.miner?.stop();
    if (!this.proc) return;
    const p = this.proc;
    await new Promise<void>((resolve) => {
      p.once('exit', () => resolve());
      p.kill();
      setTimeout(resolve, 2000).unref();
    });
  }
}

async function waitFor(client: PublicClient): Promise<void> {
  for (let i = 0; i < 100; i++) {
    try {
      await client.getBlockNumber();
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error('anvil did not start within 10 s');
}

async function receiptOf(client: PublicClient, hash: Hex, timeoutMs: number): Promise<TransactionReceipt> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const r = await client.getTransactionReceipt({ hash }).catch((e: unknown) => {
      if (e instanceof TransactionReceiptNotFoundError) return null;
      throw e;
    });
    if (r) return r;
    if (Date.now() >= deadline) throw new Error(`anvil returned no receipt for ${hash} within ${timeoutMs / 1000} s: ${await unmined(client, hash)}`);
    await new Promise((resolve) => setTimeout(resolve, RECEIPT_POLL_MS));
  }
}

async function unmined(client: PublicClient, hash: Hex): Promise<string> {
  const ask = (method: string): Promise<unknown> => (client.request({ method: method as never, params: [] as never }) as Promise<unknown>).catch(() => undefined);
  const tx = await client.getTransaction({ hash }).catch(() => null);
  const state = !tx ? 'unknown to anvil' : tx.blockNumber === null ? 'pending' : `in block ${tx.blockNumber}`;
  const automine = await ask('anvil_getAutomine');
  return `the transaction is ${state}; automine ${automine === true ? 'on' : automine === false ? 'off' : 'unknown'}; txpool ${JSON.stringify((await ask('txpool_status')) ?? 'unknown')}`;
}

type RulesDeployment = Pick<Deployment, 'rules' | 'beacon' | 'fromBlock'>;

async function deploy(
  root: string,
  rpcUrl: string,
  client: PublicClient,
  tokenArtifact: [file: string, name: string],
  receiptTimeoutMs: number,
  beaconMarginSec: number,
  miner: Miner | null,
): Promise<{ base: Omit<Deployment, keyof RulesDeployment>; abis: Abis; deployRules: (simSeed: Hex) => Promise<RulesDeployment> }> {
  const wallet = createWalletClient({ account: privateKeyToAccount(ANVIL_DEPLOYER_KEY), chain: foundry, transport: http(rpcUrl) });
  const one = async (a: Artifact, args: unknown[] = [], mine?: () => Promise<void>): Promise<Address> => {
    const hash = await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode, args } as Parameters<typeof wallet.deployContract>[0]);
    await mine?.();
    const r = await receiptOf(client, hash, receiptTimeoutMs);
    if (r.status !== 'success' || !r.contractAddress) throw new Error(`deployment failed: ${hash}`);
    return r.contractAddress;
  };
  const token = artifact(root, ...tokenArtifact);
  const escrowA = artifact(root, 'AuthCaptureEscrow.sol', 'AuthCaptureEscrow');
  const c3009 = artifact(root, 'ERC3009PaymentCollector.sol', 'ERC3009PaymentCollector');
  const multicallA = artifact(root, 'LocalMulticall3.sol', 'LocalMulticall3');
  const rulesA = artifact(root, 'HoldbackRules.sol', 'HoldbackRules');
  const beaconA = artifact(root, 'SimBeacon.sol', 'SimBeacon');

  const tokenAddr = await one(token);
  const escrow = await one(escrowA);
  const multicall = await one(multicallA);
  const erc3009Collector = await one(c3009, [escrow, multicall]);
  const deployRules = async (simSeed: Hex): Promise<RulesDeployment> => {
    const mine = miner ? () => miner.mine() : undefined;
    const beacon = await one(beaconA, [simSeed], mine);
    const rules = await one(rulesA, [escrow, erc3009Collector, EXPIRY_MARGIN, beacon, tokenAddr, BigInt(beaconMarginSec)], mine);
    const fromBlock = (await client.getBlockNumber()) + 1n;
    return { rules, beacon, fromBlock };
  };
  return {
    base: { token: tokenAddr, escrow, erc3009Collector, multicall },
    abis: { rules: rulesA.abi, token: token.abi, escrow: escrowA.abi, multicall: multicallA.abi, collector: c3009.abi },
    deployRules,
  };
}
