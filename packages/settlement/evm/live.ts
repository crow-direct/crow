import {
  BlockNotFoundError,
  concat,
  createPublicClient,
  encodeFunctionData,
  fallback,
  getAddress,
  hexToBigInt,
  http,
  keccak256,
  parseGwei,
  parseTransaction,
  stringToHex,
  TransactionReceiptNotFoundError,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { holdbackDomain, TEST_CHAINS, type HoldbackDomain } from '@holdback/core';
import abisJson from './abis.json' with { type: 'json' };
import acceptedTokensJson from './accepted-tokens.json' with { type: 'json' };
import { NotMined, RelayRefused, type Abis, type Deployment, type EvmChain, type FinalBlock, type LaneRow, type Mined, type RelayNote, type SentTx } from './chain.js';
import { missingBlock, revertData } from './errors.js';
import { assertSafeChain } from './guard.js';

export interface DeploymentFile {
  chainId: number;
  commit?: string;
  fromBlock: number | string;
  token: { address: string; name: string; version: string; symbol: string; decimals: number };
  escrow: string;
  erc3009Collector: string;
  permit2Collector?: string;
  multicall: string;
  rules: string;
  bonds?: string;
  beacon: string;
  expiryMarginSec?: number;
  beaconMarginSec?: number;
  appliesCure?: boolean;
  appliesCancel?: boolean;
}

type AbiParam = { type: string; components?: readonly AbiParam[] };
function zeroOf(p: AbiParam): unknown {
  const fixed = /^(.*)\[(\d*)\]$/.exec(p.type);
  if (fixed) return fixed[2] === '' ? [] : Array.from({ length: Number(fixed[2]) }, () => zeroOf({ ...p, type: fixed[1]! }));
  if (p.type === 'tuple') return Object.fromEntries((p.components ?? []).map((c) => [(c as { name?: string }).name ?? '', zeroOf(c)]));
  if (p.type === 'bool') return false;
  if (p.type === 'address') return `0x${'00'.repeat(20)}`;
  if (p.type === 'string') return '';
  if (p.type === 'bytes') return '0x';
  const n = /^bytes(\d+)$/.exec(p.type);
  if (n) return `0x${'00'.repeat(Number(n[1]))}`;
  return 0n;
}

export async function cancelDispatches(client: Pick<PublicClient, 'call'>, rules: Address, abi: Abis['rules']): Promise<boolean> {
  const fn = abi.find((e) => e.type === 'function' && 'name' in e && e.name === 'cancel') as { inputs: readonly AbiParam[] } | undefined;
  if (!fn) return false;
  const data = encodeFunctionData({ abi, functionName: 'cancel', args: fn.inputs.map(zeroOf) } as Parameters<typeof encodeFunctionData>[0]);
  try {
    // eslint-disable-next-line no-restricted-syntax -- read before any write: whether the deployed contract has cancel is fixed at deployment.
    await client.call({ to: rules, data });
    return true;
  } catch (e) {
    const out = revertData(e);
    return out !== undefined && out.length >= 10;
  }
}

export function domainMismatch(onChain: { name: string; version: string }, want: Pick<HoldbackDomain, 'name' | 'version'>): string | null {
  if (onChain.name === want.name && onChain.version === want.version) return null;
  return `the rules contract signs under EIP-712 domain "${onChain.name}" ${onChain.version}, this build under "${want.name}" ${want.version}: every message would revert BadSignature. Deploy the ${want.version} contracts and update the deployment file (contracts/deployments/<network>.json, ADR-0029 §8) before starting this build`;
}

export interface AcceptedToken {
  address: string;
  symbol: string;
  decimals: number;
}

export const ACCEPTED_TOKENS: Readonly<Record<string, AcceptedToken>> = Object.fromEntries(
  Object.entries(acceptedTokensJson as Record<string, unknown>).filter((e): e is [string, AcceptedToken] => /^\d+$/.test(e[0])),
);

export function tokenMismatch(chainId: number, file: string, onChain: string, table: Readonly<Record<string, AcceptedToken>> = ACCEPTED_TOKENS): string | null {
  const entry = table[String(chainId)];
  if (!entry && TEST_CHAINS[chainId]) return `Crow's operators accept no token on chain ${chainId}: packages/settlement/evm/accepted-tokens.json has no entry for it`;
  if (entry && !/^0x[0-9a-fA-F]{40}$/.test(String(entry.address))) return `the accepted-token table's entry for chain ${chainId} names no address (packages/settlement/evm/accepted-tokens.json)`;
  if (entry && lc(entry.address) !== lc(file)) return `the deployment file's token is ${file}, but Crow's operators accept ${entry.address} (${entry.symbol}) on chain ${chainId} (packages/settlement/evm/accepted-tokens.json)`;
  if (lc(onChain) !== lc(file)) return `the rules contract's TOKEN() is ${onChain}, the deployment file says ${file}`;
  return null;
}

export const LIVE_ABIS = abisJson as unknown as Abis;

export const LIVE_CHAIN_IDS: ReadonlySet<number> = new Set([...Object.keys(TEST_CHAINS).map(Number), 31337]);

export const SEPOLIA_PUBLIC_RPCS: readonly string[] = ['https://ethereum-sepolia-rpc.publicnode.com', 'https://sepolia.gateway.tenderly.co'];

export const BASE_SEPOLIA_PUBLIC_RPCS: readonly string[] = ['https://base-sepolia-rpc.publicnode.com', 'https://base-sepolia.gateway.tenderly.co'];

export const DEAL_LANES = 3;
export const FUNDING_LANE = 'funding';

export function deploymentOf(f: DeploymentFile): Deployment {
  return {
    token: getAddress(f.token.address),
    escrow: getAddress(f.escrow),
    erc3009Collector: getAddress(f.erc3009Collector),
    multicall: getAddress(f.multicall),
    rules: getAddress(f.rules),
    beacon: getAddress(f.beacon),
    fromBlock: BigInt(f.fromBlock),
  };
}

export interface LiveChainOptions {
  deployment: DeploymentFile;
  rpcUrls: readonly string[];
  relayerKey: Hex;
  maxFeeGwei?: number;
  blockMs?: number;
  ownClock?: boolean;
  pollMs?: number;
  rebroadcastMs?: number;
  receiptTimeoutMs?: number;
  mintBatchMs?: number;
}

const lc = (a: string) => a.toLowerCase();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function within<T>(p: Promise<T>, ms: number | undefined): Promise<T | undefined> {
  if (ms === undefined) return p;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const end = new Promise<undefined>((ok) => { timer = setTimeout(() => ok(undefined), ms); });
  return Promise.race([p, end]).finally(() => clearTimeout(timer));
}
const LOCAL = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/;
const GWEI = 1_000_000_000n;
const MIN_TIP = GWEI / 10n;
const MAX_TIP = 2n * GWEI;
export const GAS_CAP = 3_000_000n;
const MINT_BATCH_MAX = 6;
const TOP_UP_WAIT_MS = 20_000;
const TOP_UP_TRIES = 3;
const PLACE_WAIT_MS = 3_000;
const PLACE_TRIES = 8;
const PINNED_WAITS = [1, 2, 4, 8];
const CLOCK_SLACK_MS = 5_000;
const CLOCK_LEAD_MAX_MS = 1_860_000;
const CLOCK_STALE_MS = 30_000;
const CLOCK_RUN_ON_MS = 90_000;
const FINAL_DEPTH: Readonly<Record<number, bigint>> = { 84532: 3_000n };
const FINAL_DEPTH_LOCAL = 32n;
const FINAL_CACHE_MS = 1_000;

interface Pace {
  pollMs: number;
  patienceMs: number;
  readWaits: readonly number[];
  blockWaits: readonly number[];
  rebroadcastMs: number;
  feeCacheMs: number;
  headCacheMs: number;
  minTip: bigint;
}

export function paceOf(blockMs: number, pollMs?: number): Pace {
  if (blockMs >= 2_000) {
    const poll = pollMs ?? 2_000;
    return { pollMs: poll, patienceMs: 5 * poll, readWaits: PINNED_WAITS.map((q) => (q * poll) / 4), blockWaits: [poll, poll, poll, poll], rebroadcastMs: 36_000, feeCacheMs: 12_000, headCacheMs: 1_000, minTip: MIN_TIP };
  }
  const waits = [100, 200, 400, 800, 1_200, 1_600, 3_200];
  return { pollMs: pollMs ?? Math.max(250, blockMs), patienceMs: 10_000, readWaits: waits, blockWaits: waits, rebroadcastMs: 6_000, feeCacheMs: 2_000, headCacheMs: blockMs, minTip: GWEI / 1_000n };
}

export function laneKey(relayerKey: Hex, i: number): Hex {
  return keccak256(concat([relayerKey, stringToHex(`holdback/relayer-lane/${i}`)]));
}

export function laneOf(commitmentId: string, lanes = DEAL_LANES): number {
  return /^0x[0-9a-fA-F]{64}$/.test(commitmentId) ? Number(hexToBigInt(commitmentId as Hex) % BigInt(lanes)) : 0;
}

export interface LaneStore {
  load(): Promise<LaneRow[]>;
  write(row: LaneRow): Promise<void>;
  remove(rows: readonly LaneRow[]): Promise<void>;
}

interface Flight {
  from: Address;
  nonce: number;
  to: Address;
  data: Hex;
  value: bigint;
  gas: bigint;
  fee: { max: bigint; tip: bigint };
  raw: Hex;
  hashes: Hex[];
  start: number;
  checkpoint: number;
  deadline: number;
  mined?: boolean;
  passed?: boolean;
  row: LaneRow | null;
}

class PlaceTaken extends NotMined {}

const sentOf = (f: Flight): SentTx => ({ nonce: f.nonce, gas: f.gas.toString(), max: f.fee.max.toString(), tip: f.fee.tip.toString(), hashes: [...f.hashes] });

const rowId = (r: Pick<LaneRow, 'from' | 'nonce'>) => `${r.from.toLowerCase()}:${r.nonce}`;

export const askAgain = (e: unknown): boolean => missingBlock(e) || (revertData(e) === undefined && !/revert|gas floor exceeds/i.test(String((e as Error | undefined)?.message ?? e)));

const REFUSED = /nonce too low|nonce has already been used|underpriced|intrinsic gas too low|invalid sender|exceeds block gas limit|fee cap less than block base fee|max fee per gas less than block base fee/i;
const refused = (e: unknown): boolean => e instanceof RelayRefused || REFUSED.test(String((e as Error | undefined)?.message ?? e));

export class LiveChain implements EvmChain {
  readonly clock = 'wall' as const;
  readonly blockMs: number;
  readonly ownClock: boolean;
  private head: { block: bigint; chainMs: number; readAt: number } | null = null;
  readonly chainId: number;
  readonly deployment: Deployment;
  readonly abis: Abis = LIVE_ABIS;
  readonly publicClient: PublicClient;
  readonly nodes: readonly PublicClient[];
  readonly token: DeploymentFile['token'];
  readonly tokenDomain: { name: string; version: string };
  readonly expiryMargin: bigint;
  readonly beaconMarginSec: number;
  readonly appliesCure: boolean;
  readonly appliesCancel: boolean;
  private readonly low = new Set<Address>();
  private laneGas: { floor: bigint; topUp: bigint } | undefined;
  readonly lanes: readonly PrivateKeyAccount[];
  private readonly keys: readonly Hex[];
  private readonly maxFee: bigint;
  private readonly pace: Pace;
  private readonly rebroadcastMs: number;
  private readonly orphanMs: number;
  private readonly timeoutMs: number;
  private readonly mintBatchMs: number;
  private readonly nonces = new Map<string, number>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly fills = new Map<string, Promise<Mined>>();
  private readonly estimates = new Map<string, bigint>();
  private verified: Promise<void> | undefined;
  private fees: { at: number; base: bigint; tip: bigint } | null = null;
  private readonly blockTimes = new Map<bigint, number>();
  private mints: Array<{ to: Address; amount: bigint; resolve: (m: Mined) => void; reject: (e: unknown) => void }> = [];
  private store: LaneStore | null = null;
  private readonly rows = new Map<string, LaneRow>();
  private readonly orphans = new Map<string, LaneRow>();
  private readonly resolved = new Map<string, Mined>();
  private seenBlock = 0n;
  private final: { at: number; block: Promise<FinalBlock | null> } | null = null;

  constructor(o: LiveChainOptions) {
    const id = o.deployment.chainId;
    assertSafeChain(id);
    if (!LIVE_CHAIN_IDS.has(id)) throw new RangeError(`a live settlement runs on a test network only (${Object.entries(TEST_CHAINS).map(([n, c]) => `${c.name} ${n}`).join(', ')}), not chain id ${id} (hard rule: no real money)`);
    if (o.rpcUrls.length === 0) throw new RangeError('a live chain needs at least one JSON-RPC URL');
    for (const u of o.rpcUrls) if (!u.startsWith('https://') && !LOCAL.test(u)) throw new RangeError('an RPC URL is neither https nor a local node');
    this.chainId = id;
    this.deployment = deploymentOf(o.deployment);
    this.token = o.deployment.token;
    this.tokenDomain = { name: o.deployment.token.name, version: o.deployment.token.version };
    this.expiryMargin = BigInt(o.deployment.expiryMarginSec ?? 86_400);
    const beaconMargin: unknown = o.deployment.beaconMarginSec ?? 0;
    if (typeof beaconMargin !== 'number' || !Number.isSafeInteger(beaconMargin) || beaconMargin < 0) {
      throw new RangeError(`the deployment file's beaconMarginSec must be whole non-negative seconds, got ${JSON.stringify(beaconMargin)}`);
    }
    this.beaconMarginSec = beaconMargin;
    if (o.deployment.appliesCure !== undefined && typeof o.deployment.appliesCure !== 'boolean') throw new RangeError(`the deployment file's appliesCure must be true or false, got ${JSON.stringify(o.deployment.appliesCure)}`);
    this.appliesCure = o.deployment.appliesCure ?? false;
    if (o.deployment.appliesCancel !== undefined && typeof o.deployment.appliesCancel !== 'boolean') throw new RangeError(`the deployment file's appliesCancel must be true or false, got ${JSON.stringify(o.deployment.appliesCancel)}`);
    this.appliesCancel = o.deployment.appliesCancel ?? false;
    if (this.appliesCancel && !LIVE_ABIS.rules.some((e) => 'name' in e && e.name === 'cancel')) throw new RangeError("the deployment file says appliesCancel true, but this node's rules ABI has no cancel");
    this.keys = [o.relayerKey, ...Array.from({ length: DEAL_LANES }, (_, i) => laneKey(o.relayerKey, i + 1))];
    this.lanes = this.keys.map((k) => privateKeyToAccount(k));
    this.maxFee = parseGwei(String(o.maxFeeGwei ?? 20));
    this.blockMs = o.blockMs ?? TEST_CHAINS[id]?.blockMs ?? 12_000;
    this.ownClock = o.ownClock ?? TEST_CHAINS[id]?.ownClock ?? false;
    this.pace = paceOf(this.blockMs, o.pollMs);
    this.rebroadcastMs = o.rebroadcastMs ?? this.pace.rebroadcastMs;
    this.orphanMs = o.rebroadcastMs ?? 36_000;
    this.timeoutMs = o.receiptTimeoutMs ?? 180_000;
    this.mintBatchMs = o.mintBatchMs ?? 1000;
    const urls = o.rpcUrls.map((u) => http(u, { batch: { wait: 10 }, retryCount: 1, timeout: 8_000 }));
    this.publicClient = createPublicClient({ transport: fallback(urls, { rank: false, retryCount: 2, retryDelay: 150 }), cacheTime: this.pace.headCacheMs }) as PublicClient;
    this.nodes = urls.length < 2 ? [] : urls.map((transport) => createPublicClient({ transport, cacheTime: 0 }) as PublicClient);
  }

  secretsForTest(): readonly Hex[] {
    return this.keys;
  }

  get funding(): Address {
    return this.lanes[0]!.address;
  }

  private account(lane: string | undefined): PrivateKeyAccount {
    return lane === undefined || lane === FUNDING_LANE ? this.lanes[0]! : this.lanes[1 + laneOf(lane)]!;
  }

  senderFor(lane: string): Address {
    return this.account(lane).address;
  }

  verify(): Promise<void> {
    this.verified ??= this.check().catch((e: unknown) => {
      this.verified = undefined;
      throw e;
    });
    return this.verified;
  }

  private async check(): Promise<void> {
    const id = await this.publicClient.getChainId();
    if (id !== this.chainId) throw new RangeError(`the RPC serves chain id ${id}, not the deployment's ${this.chainId}`);
    const code = await this.publicClient.getCode({ address: this.deployment.rules });
    if (!code || code === '0x') throw new RangeError(`no contract at the rules address ${this.deployment.rules} on chain ${id}`);
    // eslint-disable-next-line no-restricted-syntax -- T-232: read before any write, and the domain is fixed at deployment (no admin keys, no upgrade proxy).
    const [, name, version] = (await this.publicClient.readContract({ address: this.deployment.rules, abi: this.abis.rules, functionName: 'eip712Domain' })) as readonly [Hex, string, string, bigint, Address, Hex, readonly bigint[]];
    const mismatch = domainMismatch({ name, version }, holdbackDomain(id, this.deployment.rules));
    if (mismatch) throw new RangeError(`${mismatch} (rules contract ${this.deployment.rules} on chain ${id})`);
    // eslint-disable-next-line no-restricted-syntax -- read before any write, and TOKEN is a constant of the deployed contract.
    const token = (await this.publicClient.readContract({ address: this.deployment.rules, abi: this.abis.rules, functionName: 'TOKEN' })) as Address;
    const wrongToken = tokenMismatch(id, this.deployment.token, token);
    if (wrongToken) throw new RangeError(`${wrongToken} (rules contract ${this.deployment.rules} on chain ${id})`);
    const tokenCode = await this.publicClient.getCode({ address: this.deployment.token });
    if (!tokenCode || tokenCode === '0x') throw new RangeError(`no contract at the token address ${this.deployment.token} on chain ${id}: no deal could fund`);
    // eslint-disable-next-line no-restricted-syntax -- T-232: read before any write, and EXPIRY_MARGIN is a constant of the deployed contract.
    const margin = (await this.publicClient.readContract({ address: this.deployment.rules, abi: this.abis.rules, functionName: 'EXPIRY_MARGIN' })) as bigint;
    if (BigInt(margin) !== this.expiryMargin) throw new RangeError(`the rules contract's EXPIRY_MARGIN is ${margin}, the deployment file says ${this.expiryMargin}`);
    // eslint-disable-next-line no-restricted-syntax -- read before any write, and BEACON_MARGIN is a constant of the deployed contract.
    const beaconMargin = (await this.publicClient.readContract({ address: this.deployment.rules, abi: this.abis.rules, functionName: 'BEACON_MARGIN' })) as bigint;
    if (BigInt(beaconMargin) !== BigInt(this.beaconMarginSec)) throw new RangeError(`the rules contract's BEACON_MARGIN is ${beaconMargin}, the deployment file says ${this.beaconMarginSec}`);
    // eslint-disable-next-line no-restricted-syntax -- read before any write: whether the deployed contract applies cure is fixed at deployment.
    const cures = await this.publicClient.readContract({ address: this.deployment.rules, abi: this.abis.rules, functionName: 'curesOf', args: [`0x${'00'.repeat(32)}`] })
      .then(
        () => true,
        () => false,
      );
    if (cures !== this.appliesCure) throw new RangeError(`the rules contract ${cures ? 'applies' : 'does not apply'} cure, and the deployment file says appliesCure ${String(this.appliesCure)}: every cure would split this node's book from the chain (crow#982)`);
    const cancels = await cancelDispatches(this.publicClient, this.deployment.rules, this.abis.rules);
    if (cancels !== this.appliesCancel) throw new RangeError(`the rules contract ${cancels ? 'applies' : 'does not apply'} the seller's cancel, and the deployment file says appliesCancel ${String(this.appliesCancel)}: ${cancels ? "every cancel would split this node's book from the chain" : 'every cancel this node relays would revert'} (crow#1159)`);
  }

  async readClock(now: () => number = Date.now): Promise<void> {
    if (!this.ownClock) return;
    const b = await this.publicClient.getBlock({ blockNumber: await this.publicClient.getBlockNumber({ cacheTime: 0 }) });
    const readAt = now();
    const chainMs = Number(b.timestamp) * 1000;
    if (chainMs - readAt > CLOCK_LEAD_MAX_MS) throw new Error(`a node answers block ${b.number} with a time ${Math.round((chainMs - readAt) / 1000)} s ahead of real time, more than a sequencer may stamp; the reading is not used`);
    const held = this.head;
    if (held && b.number < held.block && readAt - held.readAt < CLOCK_STALE_MS) return;
    this.head = { block: b.number, chainMs, readAt };
    if (held && b.number < held.block) throw new Error(`the newest block is ${b.number}, below block ${held.block} read ${Math.round((readAt - held.readAt) / 1000)} s ago: one of the two nodes was wrong, or the chain was rewritten. The clock follows the newer reading`);
  }

  clockReadAt(): number | null {
    return this.ownClock ? (this.head?.readAt ?? -Infinity) : null;
  }

  clockSkewMs(): number {
    if (!this.head) return 0;
    const skew = this.head.chainMs - this.head.readAt;
    return Math.abs(skew) <= CLOCK_SLACK_MS ? 0 : skew;
  }

  time(wall: number): number {
    if (!this.head) return wall;
    const skew = this.clockSkewMs();
    return Math.min(wall + skew, this.head.chainMs + (skew === 0 ? CLOCK_RUN_ON_MS : CLOCK_SLACK_MS));
  }

  floor(): bigint {
    return this.seenBlock;
  }

  saw(block: bigint): void {
    if (block > this.seenBlock) this.seenBlock = block;
  }

  finalBlock(): Promise<FinalBlock | null> {
    if (!this.final || Date.now() - this.final.at >= FINAL_CACHE_MS) {
      const block = this.readFinal();
      this.final = { at: Date.now(), block };
      block.catch(() => (this.final = null));
    }
    return this.final.block;
  }

  private async readFinal(): Promise<FinalBlock | null> {
    const nodes = this.nodes.length ? this.nodes : [this.publicClient];
    const said = await Promise.all(nodes.map(async (n) => [await n.getBlock({ blockTag: 'finalized' }), await n.getBlockNumber({ cacheTime: 0 })] as const));
    const [lowest] = said.map(([b]) => b).sort((a, b) => (a.number! < b.number! ? -1 : 1));
    const depth = FINAL_DEPTH[this.chainId] ?? FINAL_DEPTH_LOCAL;
    const number = lowest!.number!;
    if (said.some(([, head]) => head < number + depth)) return null;
    const same = await Promise.all(nodes.map((n) => n.getBlock({ blockNumber: number })));
    if (same.some((b) => b.hash !== lowest!.hash)) return null;
    return { number, hash: lowest!.hash!, timestamp: Number(lowest!.timestamp) };
  }

  rewritten(head?: bigint): void {
    if (head !== undefined) this.seenBlock = head;
    this.final = null;
    this.nonces.clear();
    this.blockTimes.clear();
    this.estimates.clear();
  }

  async newest(head: 'now' | 'cached' = 'now'): Promise<bigint> {
    const latest = await this.publicClient.getBlockNumber(head === 'now' ? { cacheTime: 0 } : {});
    return latest > this.seenBlock ? latest : this.seenBlock;
  }

  async pinned<T>(read: (block: bigint) => Promise<T>, again: (e: unknown) => boolean = askAgain, head: 'now' | 'cached' = 'cached'): Promise<T> {
    const deadline = Date.now() + this.pace.patienceMs;
    for (let tries = 0; ; tries++) {
      try {
        return await read(await this.newest(head));
      } catch (e) {
        const ms = this.pace.readWaits[tries] ?? Infinity;
        if (!again(e) || Date.now() + ms > deadline) throw e;
        await sleep(ms);
      }
    }
  }

  async simulate(tx: { from: Address; to: Address; data: Hex; overrides?: ReadonlyArray<{ address: Address; code: Hex }> }): Promise<void> {
    const fee = await this.feesNow().catch((e: unknown) => {
      if (e instanceof RelayRefused) throw e;
      return null;
    });
    const estimate = (blockNumber: bigint) =>
      this.publicClient.estimateGas({ account: tx.from, to: tx.to, data: tx.data, blockNumber, ...(fee ? { maxFeePerGas: fee.max, maxPriorityFeePerGas: fee.tip } : {}), ...(tx.overrides?.length ? { stateOverride: tx.overrides.map((o) => ({ address: o.address, code: o.code })) } : {}) });
    let gas: bigint;
    try {
      gas = await this.pinned(estimate, (e) => askAgain(e) && !/insufficient funds/i.test(String((e as Error | undefined)?.message ?? e)), 'now');
    } catch (e) {
      if (/insufficient funds/i.test(String((e as Error | undefined)?.message ?? e))) throw new RelayRefused(`relayer ${tx.from} has too little test ETH for this transaction's gas`);
      throw e;
    }
    if (tx.overrides?.length) return;
    if (this.estimates.size > 256) this.estimates.clear();
    this.estimates.set(`${lc(tx.from)}|${lc(tx.to)}|${tx.data}`, gas);
  }

  send(tx: { key?: Hex; lane?: string; to: Address; data: Hex; value?: bigint; note?: RelayNote; gasCap?: bigint; gasMarginPct?: number; onBroadcast?: () => void; waitMs?: number; prior?: SentTx }): Promise<Mined> {
    const account = tx.key ? privateKeyToAccount(tx.key) : this.account(tx.lane);
    const lane = tx.key || tx.lane === undefined || tx.lane === FUNDING_LANE ? null : 1 + laneOf(tx.lane);
    return this.serialized(account.address, async () => {
      for (const r of this.inFlight()) if (lc(r.from) === lc(account.address)) await this.resolve(r);
      return this.sendNow(account, tx.to, tx.data, tx.value ?? 0n, lane, tx.note, tx.gasCap ?? GAS_CAP, tx.gasMarginPct ?? 25, tx.onBroadcast, tx.waitMs, tx.prior);
    });
  }

  async attach(store: LaneStore): Promise<void> {
    this.store = store;
    for (const r of await store.load()) {
      this.rows.set(rowId(r), r);
      this.orphans.set(rowId(r), r);
    }
  }

  inFlight(): readonly LaneRow[] {
    return [...this.orphans.values()].sort((a, b) => a.nonce - b.nonce);
  }

  openRows(): readonly LaneRow[] {
    return [...this.rows.values()].sort((a, b) => a.nonce - b.nonce);
  }

  rowOf(hash: string): LaneRow | undefined {
    const h = lc(hash);
    for (const r of this.rows.values()) if (r.hashes.some((x) => lc(x) === h)) return r;
    return undefined;
  }

  resume(row: LaneRow): Promise<Mined | null> {
    return this.serialized(row.from, () => this.resolve(row));
  }

  async release(hashes: readonly string[]): Promise<void> {
    if (!this.store || hashes.length === 0) return;
    const set = new Set(hashes.map(lc));
    const done = [...this.rows.values()].filter((r) => r.hashes.some((h) => set.has(lc(h))));
    if (done.length === 0) return;
    await this.store.remove(done).catch(() => undefined);
    for (const r of done) this.forget(r);
  }

  private forget(r: LaneRow): void {
    const id = rowId(r);
    this.rows.delete(id);
    this.orphans.delete(id);
    this.resolved.delete(id);
  }

  private async drop(r: LaneRow): Promise<void> {
    await this.store?.remove([r]).catch(() => undefined);
    this.forget(r);
  }

  private async resolve(row: LaneRow): Promise<Mined | null> {
    const id = rowId(row);
    const hit = this.resolved.get(id);
    if (hit) return hit;
    if (!this.rows.has(id)) return null;
    await this.verify();
    const t = parseTransaction(row.raw);
    const now = Date.now();
    const f: Flight = {
      from: getAddress(row.from),
      nonce: row.nonce,
      to: getAddress(t.to!),
      data: t.data ?? '0x',
      value: t.value ?? 0n,
      gas: t.gas!,
      fee: { max: t.maxFeePerGas!, tip: t.maxPriorityFeePerGas! },
      raw: row.raw,
      hashes: [...row.hashes],
      start: now,
      checkpoint: 0,
      deadline: Math.max(row.sentAt + this.timeoutMs, now + this.orphanMs),
      row,
    };
    try {
      const mined = await this.fly(f, this.lanes.find((a) => lc(a.address) === lc(row.from)));
      this.resolved.set(id, mined);
      return mined;
    } catch (e) {
      if (!(e instanceof NotMined)) throw e;
      this.nonces.delete(lc(row.from));
      await this.drop(row);
      return null;
    }
  }

  mint(to: Address, amount: bigint): Promise<Mined> {
    return new Promise((resolve, reject) => {
      this.mints.push({ to: getAddress(to), amount, resolve, reject });
      if (this.mints.length === 1) setTimeout(() => void this.flushMints(), this.mintBatchMs);
    });
  }

  async ethBalance(a: Address): Promise<bigint> {
    return this.pinned((blockNumber) => this.publicClient.getBalance({ address: a, blockNumber }));
  }

  async topUpLanes(floor: bigint, topUp: bigint, waitMs = TOP_UP_WAIT_MS): Promise<Hex[]> {
    const late: Address[] = [];
    const started: Array<{ lane: Address; filled: Promise<Mined> }> = [];
    for (const { address: lane } of this.lanes.slice(1)) {
      const filling = this.fills.has(lc(lane));
      if ((await this.ethBalance(lane)) >= floor) {
        this.low.delete(lane);
        continue;
      }
      this.low.add(lane);
      if (filling || this.fills.has(lc(lane))) late.push(lane);
      else started.push({ lane, filled: this.fill(lane, topUp) });
    }
    const mined = await within(Promise.all(started.map((x) => x.filled)), waitMs);
    if (!mined) late.push(...started.map((x) => x.lane).filter((x) => this.fills.has(lc(x))));
    if (late.length) throw new NotMined(`the top-up of relayer ${late.join(', ')} has not landed yet; it is still followed, and no second one is sent meanwhile`);
    return (mined ?? (await Promise.all(started.map((x) => x.filled)))).map((m) => m.hash);
  }

  private fill(lane: Address, value: bigint): Promise<Mined> {
    const key = lc(lane);
    const open = this.fills.get(key);
    if (open) return open;
    const filled = this.send({ lane: FUNDING_LANE, to: lane, data: '0x', value });
    this.fills.set(key, filled);
    const end = () => void this.fills.delete(key);
    filled.then(end, end);
    filled.then((m) => void (m.status === 'success' && this.low.delete(lane)), () => undefined);
    return filled;
  }

  lowLanes(): Address[] {
    return [...this.low];
  }

  keepLanes(floor: bigint, topUp: bigint): void {
    this.laneGas = { floor, topUp };
  }

  private async coverLane(lane: Address, cost: bigint, waitMs?: number): Promise<void> {
    const { topUp } = this.laneGas!;
    const until = waitMs === undefined ? undefined : Date.now() + waitMs;
    for (let tries = 0; ; tries++) {
      const open = this.fills.get(lc(lane));
      const held = await this.ethBalance(lane);
      if (held >= cost) return;
      if (tries >= TOP_UP_TRIES) throw new RelayRefused(`relayer ${lane} holds ${held} wei after ${tries} top-ups, and this transaction may need ${cost} wei`);
      try {
        if (await within(open ?? this.fill(lane, cost - held + topUp), until && Math.max(0, until - Date.now()))) continue;
      } catch (e) {
        if (e instanceof NotMined) throw new NotMined(`the top-up of relayer ${lane}: ${e.message}`);
        if (!(e instanceof RelayRefused) && /insufficient funds|total cost|exceeds the balance/i.test(String((e as Error | undefined)?.message ?? e))) {
          throw new RelayRefused(`the funding lane ${this.lanes[0]!.address} has too little test ETH to fill relayer ${lane} for this transaction's gas`);
        }
        throw e;
      }
      throw new NotMined(`the top-up of relayer ${lane} has not landed within ${Math.round(waitMs! / 1000)} s; it is still followed, and no second one is sent meanwhile`);
    }
  }

  private async flushMints(): Promise<void> {
    const batch = this.mints.splice(0, MINT_BATCH_MAX);
    if (batch.length === 0) return;
    if (this.mints.length > 0) setTimeout(() => void this.flushMints(), 0);
    try {
      const { token, multicall } = this.deployment;
      const call = (b: (typeof batch)[number]) => encodeFunctionData({ abi: this.abis.token, functionName: 'mint', args: [b.to, b.amount] });
      const mined =
        batch.length === 1
          ? await this.send({ lane: FUNDING_LANE, to: token, data: call(batch[0]!) })
          : await this.send({
              lane: FUNDING_LANE,
              to: multicall,
              data: encodeFunctionData({ abi: this.abis.multicall, functionName: 'aggregate3', args: [batch.map((b) => ({ target: token, allowFailure: false, callData: call(b) }))] }),
            });
      if (mined.status !== 'success') throw new Error(`the faucet's mint reverted: ${mined.hash}`);
      for (const b of batch) b.resolve(mined);
    } catch (e) {
      for (const b of batch) b.reject(e);
    }
  }

  private serialized<T>(from: Address, f: () => Promise<T>): Promise<T> {
    const key = lc(from);
    const prev = this.queues.get(key) ?? Promise.resolve();
    const next = prev.then(f, f);
    const settled = next.catch(() => undefined);
    this.queues.set(key, settled);
    void settled.then(() => {
      if (this.queues.get(key) === settled) this.queues.delete(key);
    });
    return next;
  }

  private async sendNow(account: PrivateKeyAccount, to: Address, data: Hex, value: bigint, lane: number | null, note: RelayNote | undefined, cap: bigint, marginPct: number, onBroadcast?: () => void, waitMs?: number, prior?: SentTx): Promise<Mined> {
    await this.verify();
    const from = account.address;
    const k = `${lc(from)}|${lc(to)}|${data}`;
    const again = prior && (await this.stillOpen(from, prior)) ? prior : undefined;
    const estimate = this.estimates.get(k) ?? (again ? BigInt(again.gas) : await this.pinned((blockNumber) => this.publicClient.estimateGas({ account: from, to, data, value, blockNumber }), askAgain, 'now'));
    this.estimates.delete(k);
    const gas = again ? BigInt(again.gas) : (estimate * (100n + BigInt(marginPct))) / 100n;
    if (gas > cap) throw new RelayRefused(`the call needs about ${estimate} gas, above this node's cap of ${cap} gas`);
    let place = { nonce: again?.nonce ?? this.nonces.get(lc(from)), fee: again ? this.raised(again, await this.feesNow()) : await this.feesNow() };
    for (let tries = 0; ; tries++) {
      const nonce = place.nonce ?? (await this.openPlace(from));
      const { fee } = place;
      if (lane !== null && this.laneGas) await this.coverLane(from, gas * fee.max + value, waitMs ?? (this.ownsPlaces(from) ? TOP_UP_WAIT_MS : undefined));
      const f: Flight = { from, nonce, to, data, value, gas, fee, raw: '0x', hashes: [...(again?.hashes ?? [])], start: 0, checkpoint: 0, deadline: 0, row: null };
      f.raw = await this.sign(account, f, fee);
      if (lane !== null && this.store) {
        const row: LaneRow = { lane, from, nonce, hashes: [keccak256(f.raw)], raw: f.raw, sentAt: Date.now(), ...(note ? { note } : {}) };
        await this.store.write(row);
        this.rows.set(rowId(row), row);
        f.row = row;
      }
      onBroadcast?.();
      try {
        const hash = await this.broadcast(f.raw, from);
        if (!f.hashes.includes(hash)) f.hashes.push(hash);
      } catch (e) {
        const next = tries < PLACE_TRIES ? await this.otherPlace(e, f, again !== undefined, tries > 0) : null;
        if (next === 'landed') f.hashes.push(keccak256(f.raw));
        else {
          if (f.row && (next || refused(e))) await this.drop(f.row);
          else if (waitMs !== undefined && !next) {
            if (f.row) await this.drop(f.row);
            throw new NotMined(`whether the node took a transaction from ${from} (nonce ${nonce}) is not known: ${(e as Error).message}`, sentOf({ ...f, hashes: [...f.hashes, keccak256(f.raw)] }));
          }
          else if (f.row) this.orphans.set(rowId(f.row), f.row);
          if (!next) throw e;
          place = next;
          continue;
        }
      }
      f.start = f.checkpoint = Date.now();
      f.deadline = f.start + Math.min(waitMs ?? this.timeoutMs, this.timeoutMs);
      try {
        const mined = await this.fly(f, account, this.ownsPlaces(from));
        if (again) this.nonces.delete(lc(from));
        return mined;
      } catch (e) {
        if (!f.mined) this.nonces.delete(lc(from));
        if (f.row && (e instanceof NotMined || waitMs !== undefined)) await this.drop(f.row);
        else if (f.row) this.orphans.set(rowId(f.row), f.row);
        if (e instanceof PlaceTaken && waitMs === undefined && tries < PLACE_TRIES) {
          place = { nonce: undefined, fee: await this.feesNow() };
          continue;
        }
        throw waitMs === undefined || e instanceof NotMined ? e : new NotMined(`a transaction from ${from} (nonce ${nonce}) could not be followed: ${(e as Error).message}`, sentOf(f));
      }
    }
  }

  private ownsPlaces(from: Address): boolean {
    return this.blockMs < 2_000 && this.lanes.some((a) => a.address === from);
  }

  private async openPlace(from: Address, behind = 0): Promise<number> {
    const until = Date.now() + PLACE_WAIT_MS;
    for (;;) {
      const next = await this.nextNonce(from);
      if (!this.ownsPlaces(from)) return next;
      const mined = await this.minedCount(from);
      if (mined >= Math.max(next, behind) || Date.now() >= until) return mined;
      await sleep(this.pace.pollMs);
    }
  }

  private async otherPlace(e: unknown, f: Flight, again: boolean, waited: boolean): Promise<{ nonce: number; fee: Flight['fee'] } | 'landed' | null> {
    const text = String((e as Error | undefined)?.message ?? e);
    if (!this.ownsPlaces(f.from)) return null;
    if (/underpriced/i.test(text)) {
      const nonce = again || waited ? f.nonce : await this.openPlace(f.from, f.nonce + 1);
      if (nonce !== f.nonce) return { nonce, fee: f.fee };
      return f.fee.max < this.maxFee ? { nonce, fee: this.higher(f.fee) } : null;
    }
    if (again || !/nonce too low|nonce has already been used/i.test(text)) return null;
    if (await this.tookIt(keccak256(f.raw))) return 'landed';
    const nonce = await this.openPlace(f.from);
    return nonce > f.nonce ? { nonce, fee: f.fee } : null;
  }

  private async tookIt(hash: Hex): Promise<boolean> {
    const nodes = this.nodes.length ? this.nodes : [this.publicClient];
    for (let tries = 0; tries < 3; tries++) {
      if (tries) await sleep(this.pace.pollMs);
      const said = await Promise.all(nodes.map((n) => n.getTransactionReceipt({ hash }).then(() => true, () => false)));
      if (said.includes(true)) return true;
    }
    return false;
  }

  private higher(fee: Flight['fee']): Flight['fee'] {
    const max = (fee.max * 5n) / 4n > this.maxFee ? this.maxFee : (fee.max * 5n) / 4n;
    return { max, tip: (fee.tip * 5n) / 4n > max ? max : (fee.tip * 5n) / 4n };
  }

  private async stillOpen(from: Address, p: SentTx): Promise<boolean> {
    const mined = await this.minedCount(from);
    if (mined <= p.nonce) return (await this.nextNonce(from)) >= p.nonce;
    const receipts = await Promise.all(p.hashes.map((hash) => this.publicClient.getTransactionReceipt({ hash }).then(() => true, (e: unknown) => (e instanceof TransactionReceiptNotFoundError ? false : Promise.reject(e)))));
    return receipts.includes(true);
  }

  private raised(p: SentTx, now: { max: bigint; tip: bigint }): { max: bigint; tip: bigint } {
    const was = { max: BigInt(p.max), tip: BigInt(p.tip) };
    const up = (a: bigint, b: bigint) => (a > (b * 5n) / 4n ? a : (b * 5n) / 4n);
    const next = { max: up(now.max, was.max), tip: up(now.tip, was.tip) };
    return now.max > was.max && next.max <= this.maxFee ? next : was;
  }

  private async nextNonce(from: Address): Promise<number> {
    // eslint-disable-next-line no-restricted-syntax -- T-232: the pending count has no block; the pinned mined count below is its floor.
    const pending = await this.pinned(() => this.publicClient.getTransactionCount({ address: from, blockTag: 'pending' }));
    const mined = await this.minedCount(from);
    return pending > mined ? pending : mined;
  }

  private minedCount(from: Address): Promise<number> {
    return this.pinned((blockNumber) => this.publicClient.getTransactionCount({ address: from, blockNumber }));
  }

  private sign(account: PrivateKeyAccount, f: Pick<Flight, 'to' | 'data' | 'value' | 'gas' | 'nonce'>, fee: { max: bigint; tip: bigint }): Promise<Hex> {
    return account.signTransaction({ chainId: this.chainId, type: 'eip1559', to: f.to, data: f.data, value: f.value, gas: f.gas, nonce: f.nonce, maxFeePerGas: fee.max, maxPriorityFeePerGas: fee.tip });
  }

  private async fly(f: Flight, account: PrivateKeyAccount | undefined, watched = false): Promise<Mined> {
    let failingSince: number | undefined;
    for (;;) {
      let failed: { error: unknown } | undefined;
      for (const hash of f.hashes) {
        const r = await this.publicClient.getTransactionReceipt({ hash }).catch((e: unknown) => {
          if (!(e instanceof TransactionReceiptNotFoundError)) failed = { error: e };
          return null;
        });
        if (r) {
          this.nonces.set(lc(f.from), f.nonce + 1);
          f.mined = true;
          const timestamp = await this.blockTime(r.blockNumber);
          this.saw(r.blockNumber);
          return { hash, from: f.from, status: r.status, gasUsed: r.gasUsed, blockNumber: r.blockNumber, timestamp, logs: r.logs };
        }
      }
      const now = Date.now();
      if (!failed) failingSince = undefined;
      else if (now - (failingSince ??= now) >= this.pace.patienceMs || now > f.deadline) throw failed.error;
      if (now > f.deadline) throw new NotMined(`a transaction from ${f.from} (nonce ${f.nonce}) was not mined within ${Math.round((f.deadline - f.start) / 1000)} s: ${f.hashes.join(', ')}`, sentOf(f));
      if (now - f.checkpoint > this.rebroadcastMs) {
        f.checkpoint = now;
        const passed = watched && !failed && (await this.minedCount(f.from).catch(() => 0)) > f.nonce;
        if (passed && f.passed) throw new PlaceTaken(`another transaction took the place of one from ${f.from} (nonce ${f.nonce}): ${f.hashes.join(', ')}`, sentOf(f));
        f.passed = passed;
        const dearer = watched && (await this.feesNow().then((x) => x.max > f.fee.max, () => false));
        if (account && (dearer || (f.hashes.length < 2 && now - f.start > 2 * this.rebroadcastMs)) && f.fee.max < this.maxFee) await this.bump(account, f, dearer);
        else await this.broadcast(f.raw, f.from).catch(() => undefined);
      }
      await sleep(this.pace.pollMs);
    }
  }

  private async bump(account: PrivateKeyAccount, f: Flight, dearer: boolean): Promise<void> {
    const up = this.higher(f.fee);
    const now = dearer ? await this.feesNow() : up;
    f.fee = { max: now.max > up.max ? now.max : up.max, tip: now.tip > up.tip ? now.tip : up.tip };
    const replacement = await this.sign(account, f, f.fee);
    if (f.row && this.store) {
      const next: LaneRow = { ...f.row, hashes: [...f.row.hashes, keccak256(replacement)], raw: replacement };
      if (!(await this.store.write(next).then(() => true, () => false))) return;
      Object.assign(f.row, next);
    }
    const hash = await this.broadcast(replacement, f.from).catch(() => null);
    if (hash) {
      f.raw = replacement;
      f.hashes.push(hash);
    }
  }

  private async broadcast(raw: Hex, from: Address): Promise<Hex> {
    try {
      return await this.publicClient.sendRawTransaction({ serializedTransaction: raw });
    } catch (e) {
      const text = String((e as Error).message);
      if (/already (known|imported)/i.test(text)) return keccak256(raw);
      this.nonces.delete(lc(from));
      if (/insufficient funds/i.test(text)) throw new RelayRefused(`relayer ${from} has too little test ETH for this transaction's gas`);
      throw e;
    }
  }

  async gasPrice(): Promise<bigint> {
    try {
      return (await this.feesNow()).max;
    } catch (e) {
      if (e instanceof RelayRefused) return this.maxFee;
      throw e;
    }
  }

  private async feesNow(): Promise<{ max: bigint; tip: bigint }> {
    const { minTip } = this.pace;
    if (!this.fees || Date.now() - this.fees.at > this.pace.feeCacheMs) {
      const h = await this.pinned(() => this.publicClient.getFeeHistory({ blockCount: 20, rewardPercentiles: [50] }));
      const tips = (h.reward ?? []).map((r) => r[0] ?? 0n).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const median = tips.length ? tips[Math.floor(tips.length / 2)]! : minTip;
      const tip = median < minTip ? minTip : median > MAX_TIP ? MAX_TIP : median;
      this.fees = { at: Date.now(), base: h.baseFeePerGas.at(-1) ?? 0n, tip };
    }
    const { base, tip } = this.fees;
    if (base + tip > this.maxFee) throw new RelayRefused(`test-network gas is ${base + tip} wei per gas, above this node's cap of ${this.maxFee}; try again later`);
    const want = base * 2n + tip;
    return { max: want > this.maxFee ? this.maxFee : want, tip };
  }

  private async blockTime(n: bigint): Promise<number> {
    const hit = this.blockTimes.get(n);
    if (hit !== undefined) return hit;
    let block: { timestamp: bigint } | undefined;
    const until = Date.now() + this.pace.patienceMs;
    for (let tries = 0; !block; tries++) {
      block = await this.publicClient.getBlock({ blockNumber: n }).catch(async (e: unknown) => {
        const ms = this.pace.blockWaits[tries];
        if (ms === undefined || (!(e instanceof BlockNotFoundError) && Date.now() >= until)) throw e;
        await sleep(ms);
        return undefined;
      });
    }
    const t = Number(block.timestamp);
    if (this.blockTimes.size > 256) this.blockTimes.clear();
    this.blockTimes.set(n, t);
    return t;
  }
}
