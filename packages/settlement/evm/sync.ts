import { decodeFunctionData, encodeAbiParameters, getAddress, parseAbi, toEventSelector, toFunctionSelector, type AbiEvent, type AbiFunction, type Address, type Hex, type RpcLog } from 'viem';
import type { Hex32 } from '@holdback/core';
import type { EvmChain } from './chain.js';
import type { EvmSettlement, ObserveReport } from './evm-settlement.js';

export interface Cursor {
  block: string;
  hash: Hex;
}

export const LOG_RANGE = 50_000n;
const OVERLAP_MS = 36_000;
const SEQUENCER_OVERLAP_MS = 180_000;
const REWRITE_WINDOW_MS = 1_800_000;
const REMOVED_AFTER_MS = 60_000;
const IDLE_RANGES = 20n;
const HEAD_LEAD_MAX_MS = 1_860_000;
const HEAD_DRIFT_MAX_MS = 3_600_000;

export function overlapOf(chain: Pick<EvmChain, 'blockMs'>): bigint {
  const blockMs = chain.blockMs ?? 12_000;
  return BigInt(Math.ceil((blockMs < 2_000 ? SEQUENCER_OVERLAP_MS : OVERLAP_MS) / blockMs));
}

export interface ChainTx {
  hash: Hex;
  from: Address;
  to: Address | null;
  input: Hex;
  block: string;
  timestamp: number;
  gasUsed: string;
  logs: Array<{ address: Address; topics: Hex[]; data: Hex; logIndex: number }>;
}

export interface RulesCall {
  fn: string;
  args: readonly unknown[];
}

export interface SyncReport extends ObserveReport {
  from: string;
  to: string;
  logs: number;
  txs: number;
  rpc: number;
  more?: boolean;
  rewritten?: boolean;
  rolledBack?: number;
}

const MULTICALL3 = parseAbi([
  'function aggregate((address target, bytes callData)[] calls) payable returns (uint256 blockNumber, bytes[] returnData)',
  'function tryAggregate(bool requireSuccess, (address target, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)',
  'function blockAndAggregate((address target, bytes callData)[] calls) payable returns (uint256 blockNumber, bytes32 blockHash, (bool success, bytes returnData)[] returnData)',
  'function tryBlockAndAggregate(bool requireSuccess, (address target, bytes callData)[] calls) payable returns (uint256 blockNumber, bytes32 blockHash, (bool success, bytes returnData)[] returnData)',
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)',
  'function aggregate3Value((address target, bool allowFailure, uint256 value, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)',
]);

const lc = (a: string) => a.toLowerCase();
const CAPPED = /more than \d+ (results|logs)|query returned more than|block range|range (is )?too (large|wide|big)|too many (blocks|results|logs)|response size|limited to a \d+ range|limit exceeded|exceeds? (the )?(max|limit)/i;
const RATED = /too many requests|rate.?limit|status:?\s*(429|5\d\d)\b/i;
const MAX_HALVINGS = 16;

export async function halving<T>(start: bigint, end: bigint, range: (start: bigint, end: bigint) => Promise<T[]>, depth = 0): Promise<T[]> {
  try {
    return await range(start, end);
  } catch (e) {
    const text = `${(e as Error).message} ${String((e as { details?: unknown }).details ?? '')}`;
    if (end <= start || depth >= MAX_HALVINGS || !CAPPED.test(text) || RATED.test(text)) throw e;
    const mid = start + (end - start) / 2n;
    return [...(await halving(start, mid, range, depth + 1)), ...(await halving(mid + 1n, end, range, depth + 1))];
  }
}

export function rulesCalls(chain: Pick<EvmChain, 'deployment' | 'abis'>, tx: Pick<ChainTx, 'to' | 'input'>): RulesCall[] | null {
  const { rules, multicall, token } = chain.deployment;
  if (!tx.to) return null;
  if (lc(tx.to) === lc(rules)) {
    const call = decodeRules(chain, tx.input);
    return call ? [call] : null;
  }
  if (lc(tx.to) !== lc(multicall)) return null;
  try {
    const d = decodeFunctionData({ abi: MULTICALL3, data: tx.input });
    const args = d.args as readonly unknown[];
    const tolerant = d.functionName === 'tryAggregate' || d.functionName === 'tryBlockAndAggregate';
    if (tolerant && args[0] !== true) return null;
    const inner = (tolerant ? args[1] : args[0]) as ReadonlyArray<{ target: Address; callData: Hex; allowFailure?: boolean }>;
    const calls: RulesCall[] = [];
    for (const c of inner) {
      if (c.allowFailure) return null;
      if (lc(c.target) === lc(token)) continue;
      if (lc(c.target) !== lc(rules)) return null;
      const call = decodeRules(chain, c.callData);
      if (!call) return null;
      calls.push(call);
    }
    return calls;
  } catch {
    return null;
  }
}

export function feeLegs(chain: Pick<EvmChain, 'deployment' | 'abis'>, tx: Pick<ChainTx, 'to' | 'input'>): Array<{ from: Address; to: Address; value: bigint; nonce: Hex }> {
  if (!tx.to || lc(tx.to) !== lc(chain.deployment.multicall) || !rulesCalls(chain, tx)) return [];
  try {
    const d = decodeFunctionData({ abi: MULTICALL3, data: tx.input });
    const args = d.args as readonly unknown[];
    const inner = (d.functionName === 'tryAggregate' || d.functionName === 'tryBlockAndAggregate' ? args[1] : args[0]) as ReadonlyArray<{ target: Address; callData: Hex }>;
    const out: Array<{ from: Address; to: Address; value: bigint; nonce: Hex }> = [];
    for (const c of inner) {
      if (lc(c.target) !== lc(chain.deployment.token)) continue;
      const t = decodeFunctionData({ abi: chain.abis.token, data: c.callData });
      if (t.functionName !== 'transferWithAuthorization') continue;
      const [from, to, value, , , nonce] = t.args as readonly [Address, Address, bigint, bigint, bigint, Hex];
      out.push({ from, to, value, nonce });
    }
    return out;
  } catch {
    return [];
  }
}

function decodeRules(chain: Pick<EvmChain, 'abis'>, data: Hex): RulesCall | null {
  try {
    const d = decodeFunctionData({ abi: chain.abis.rules, data });
    return { fn: d.functionName, args: d.args ?? [] };
  } catch {
    return null;
  }
}

const STEPS = ['agreeAndFund', 'deliver', 'decide', 'earlyAccept', 'mutualSettle'];

const EMBEDDED_WINDOW_HEX = 2 * 16_384;
const EMBEDDED_MAX = 1_024;

export function embeddedCalls(chain: Pick<EvmChain, 'abis'>, input: Hex, terms: unknown): RulesCall[] {
  const steps = chain.abis.rules.filter((x): x is AbiFunction => x.type === 'function' && STEPS.includes(x.name));
  const selectors = new Set(steps.map((f) => toFunctionSelector(f).slice(2)));
  const needle = encodeAbiParameters([steps[0]!.inputs[0]!], [terms]).slice(2).toLowerCase();
  const hex = input.slice(2).toLowerCase();
  const out: RulesCall[] = [];
  for (let at = hex.indexOf(needle); at !== -1 && out.length < EMBEDDED_MAX; at = hex.indexOf(needle, at + 2)) {
    if (at < 8 || at % 2 !== 0 || !selectors.has(hex.slice(at - 8, at))) continue;
    const call = decodeRules(chain, `0x${hex.slice(at - 8, at - 8 + EMBEDDED_WINDOW_HEX)}`);
    if (call) out.push(call);
  }
  return out;
}

export function idsOf(chain: Pick<EvmChain, 'deployment'>, logs: ReadonlyArray<{ address: string; topics: readonly Hex[] }>): Hex32[] {
  const rules = lc(chain.deployment.rules);
  const ids: Hex32[] = [];
  for (const l of logs) {
    const id = l.topics[1];
    if (lc(l.address) === rules && id && !ids.includes(id as Hex32)) ids.push(id as Hex32);
  }
  return ids;
}

class Reader {
  rpc = 0;
  private readonly times = new Map<bigint, { timestamp: number; hash: Hex }>();
  private readonly opening: Hex;
  constructor(private readonly chain: EvmChain) {
    this.opening = toEventSelector(chain.abis.rules.find((x): x is AbiEvent => x.type === 'event' && x.name === 'JobCreated')!);
  }

  head(): Promise<bigint> {
    this.rpc++;
    return this.chain.publicClient.getBlockNumber({ cacheTime: 0 });
  }

  async block(n: bigint): Promise<{ timestamp: number; hash: Hex }> {
    const hit = this.times.get(n);
    if (hit) return hit;
    this.rpc++;
    const b = await this.chain.publicClient.getBlock({ blockNumber: n });
    const out = { timestamp: Number(b.timestamp), hash: b.hash! };
    this.times.set(n, out);
    return out;
  }

  async logs(from: bigint, to: bigint, id?: Hex32, after = from - 1n): Promise<{ count: number; opened: boolean; txs: Array<{ hash: Hex; block: bigint; ids: Hex32[] }> }> {
    let opened = false;
    const byTx = new Map<Hex, { order: [bigint, number]; logs: Array<{ address: Address; topics: Hex[] }> }>();
    let count = 0;
    for (let start = from; start <= to; start += LOG_RANGE) {
      const end = start + LOG_RANGE - 1n < to ? start + LOG_RANGE - 1n : to;
      const logs = await halving(start, end, (a, b) => this.range(a, b, id));
      for (const l of logs) {
        if (l.removed) continue;
        if (BigInt(l.blockNumber!) > after) count++;
        if (l.topics[0] === this.opening) opened = true;
        const hash = l.transactionHash as Hex;
        const entry = byTx.get(hash) ?? { order: [BigInt(l.blockNumber!), Number(l.transactionIndex)], logs: [] };
        entry.logs.push({ address: getAddress(l.address), topics: l.topics as Hex[] });
        byTx.set(hash, entry);
      }
    }
    const txs = [...byTx.entries()]
      .sort(([, a], [, b]) => (a.order[0] === b.order[0] ? a.order[1] - b.order[1] : a.order[0] < b.order[0] ? -1 : 1))
      .map(([hash, e]) => ({ hash, block: e.order[0], ids: idsOf(this.chain, e.logs) }));
    return { count, opened, txs };
  }

  private range(start: bigint, end: bigint, id?: Hex32): Promise<RpcLog[]> {
    this.rpc++;
    return this.chain.publicClient.request({
      method: 'eth_getLogs',
      params: [{ address: this.chain.deployment.rules, fromBlock: `0x${start.toString(16)}`, toBlock: `0x${end.toString(16)}`, ...(id ? { topics: [null, id] } : {}) }],
    });
  }

  async tx(hash: Hex): Promise<ChainTx> {
    this.rpc += 2;
    const [tx, receipt] = await Promise.all([this.chain.publicClient.getTransaction({ hash }), this.chain.publicClient.getTransactionReceipt({ hash })]);
    const { timestamp } = await this.block(receipt.blockNumber);
    return {
      hash,
      from: getAddress(tx.from),
      to: tx.to ? getAddress(tx.to) : null,
      input: tx.input,
      block: receipt.blockNumber.toString(),
      timestamp,
      gasUsed: receipt.gasUsed.toString(),
      logs: receipt.logs.map((l) => ({ address: getAddress(l.address), topics: [...l.topics] as Hex[], data: l.data, logIndex: Number(l.logIndex) })),
    };
  }

  async stages(evm: EvmSettlement, ids: Iterable<Hex32>, at: bigint): Promise<Map<Hex32, { stage: string }>> {
    const out = new Map<Hex32, { stage: string }>();
    for (const id of ids) {
      this.rpc++;
      out.set(id, await evm.stage(id, at));
    }
    return out;
  }
}

export async function commitmentTxs(evm: EvmSettlement, id: Hex32, atLeast?: bigint): Promise<{ txs: ChainTx[]; stages: Map<Hex32, { stage: string }> }> {
  const read = new Reader(evm.world);
  const head = await read.head();
  if (atLeast !== undefined && head < atLeast) throw new Error(`the RPC node's latest block ${head} trails block ${atLeast}`);
  const stages = await read.stages(evm, [id], head);
  if (stages.get(id)?.stage === 'None') return { txs: [], stages };
  const { fromBlock } = evm.world.deployment;
  const txs: Array<{ hash: Hex }> = [];
  for (let end = head, opened = false; !opened && end >= fromBlock; end -= LOG_RANGE) {
    const start = end - LOG_RANGE + 1n > fromBlock ? end - LOG_RANGE + 1n : fromBlock;
    const part = await read.logs(start, end, id);
    txs.unshift(...part.txs);
    opened = part.opened;
  }
  const out: ChainTx[] = [];
  for (const t of txs) if (!evm.applied(id, t.hash)) out.push(await read.tx(t.hash));
  return { txs: out, stages };
}

export class ChainSync {
  private stored: Cursor | null;
  private recheckFrom: bigint | null | undefined;
  private readonly suspects = new Map<Hex32, number>();

  constructor(
    private readonly evm: EvmSettlement,
    cursor: Cursor | null = null,
  ) {
    this.stored = cursor;
    if (cursor) evm.world.saw?.(BigInt(cursor.block));
  }

  get cursor(): Cursor | null {
    return this.stored;
  }

  async read(): Promise<{ cursor: Cursor; report: SyncReport } | null> {
    const chain = this.evm.world;
    const read = new Reader(chain);
    const mark = this.evm.eventCount();
    const head = await read.head();
    const last = this.stored ? BigInt(this.stored.block) : chain.deployment.fromBlock - 1n;
    if (last >= head) return null;
    const floor = chain.floor?.() ?? 0n;
    if (head < floor) throw new Error(`the RPC node's latest block ${head} trails block ${floor}, which this node has already read the state at; the pass reads nothing until a node has it`);
    const overlap = overlapOf(chain);
    const sequenced = (chain.blockMs ?? 12_000) < 2_000;
    const window = BigInt(Math.ceil(REWRITE_WINDOW_MS / (chain.blockMs ?? 12_000)));
    const floorAt = (n: bigint) => (n > chain.deployment.fromBlock ? n : chain.deployment.fromBlock);
    const rewritten = sequenced && this.stored !== null && (await read.block(last)).hash !== this.stored.hash;
    if (sequenced && this.stored !== null) await this.checkHead(read, last, head, chain.blockMs!);
    if (rewritten) chain.rewritten?.();
    if (sequenced && this.stored !== null && (rewritten || this.recheckFrom === undefined)) this.recheckFrom = [this.recheckFrom ?? last, floorAt(last - window)].reduce((a, b) => (a < b ? a : b));
    const from = floorAt(last + 1n - (rewritten ? window : overlap));
    const relevant = (t: { hash: Hex; ids: Hex32[] }) => t.ids.some((id) => this.evm.follows(id) && !this.evm.applied(id, t.hash));
    const step = from + IDLE_RANGES * LOG_RANGE - 1n;
    let part = step < head ? await read.logs(from, step, undefined, last) : null;
    if (part && !part.txs.some(relevant)) {
      const unknown = new Set(part.txs.filter((t) => t.block > last).flatMap((t) => t.ids.filter((id) => !this.evm.follows(id))));
      return {
        cursor: { block: step.toString(), hash: (await read.block(step)).hash },
        report: { applied: 0, seen: 0, behind: 0, retry: 0, unknown: unknown.size, from: from.toString(), to: step.toString(), logs: part.count, txs: part.txs.length, rpc: read.rpc, more: true, ...(rewritten ? { rewritten } : {}) },
      };
    }
    if (part) {
      const rest = await read.logs(step + 1n, head, undefined, last);
      part = { count: part.count + rest.count, opened: rest.opened, txs: [...part.txs, ...rest.txs] };
    }
    const { count, txs } = part ?? (await read.logs(from, head, undefined, last));
    const fetched: ChainTx[] = [];
    const touched = new Set<Hex32>();
    for (const t of txs) {
      const want = t.ids.filter((id) => this.evm.follows(id) && !this.evm.applied(id, t.hash));
      if (want.length === 0) continue;
      for (const id of want) touched.add(id);
      fetched.push(await read.tx(t.hash));
    }
    const recent = sequenced ? this.evm.dealsIn(this.recheckFrom ?? last + 1n, head) : [];
    const checked = new Set([...recent, ...this.suspects.keys()].filter((id) => !touched.has(id)));
    const stages = await read.stages(this.evm, [...touched, ...checked], head);
    const held = new Map([...checked].map((id) => [id, stages.get(id)!.stage] as const));
    for (const id of checked) stages.delete(id);
    const { hash } = await read.block(head);
    chain.saw?.(head);
    const observed = await this.evm.observe(fetched, stages, mark);
    this.recheckFrom = null;
    const rolledBack = await this.settleSuspects(held);
    const unknown = new Set(txs.filter((t) => t.block > last).flatMap((t) => t.ids.filter((id) => !this.evm.follows(id))));
    return {
      cursor: { block: head.toString(), hash },
      report: { ...observed, unknown: unknown.size, from: from.toString(), to: head.toString(), logs: count, txs: txs.length, rpc: read.rpc, ...(rewritten ? { rewritten } : {}), ...(rolledBack ? { rolledBack } : {}) },
    };
  }

  private async checkHead(read: Reader, last: bigint, head: bigint, blockMs: number): Promise<void> {
    const [a, b] = [await read.block(last), await read.block(head)];
    const lead = b.timestamp * 1000 - Date.parse(this.evm.now());
    const drift = Number(head - last) * blockMs - (b.timestamp - a.timestamp) * 1000;
    if (lead <= HEAD_LEAD_MAX_MS && drift <= HEAD_DRIFT_MAX_MS) return;
    throw new Error(`a node answers newest block ${head}, ${lead > HEAD_LEAD_MAX_MS ? `${Math.round(lead / 1000)} s ahead of the time` : `${head - last} blocks on while its time moved ${b.timestamp - a.timestamp} s`}: this pass reads nothing and keeps its place at block ${last}`);
  }

  private async settleSuspects(held: ReadonlyMap<Hex32, string>): Promise<number> {
    const now = held.size ? Date.parse(this.evm.now()) : 0;
    let rolledBack = 0;
    for (const [id, stage] of held) {
      const since = this.suspects.get(id);
      if (await this.evm.agrees(id, stage)) this.suspects.delete(id);
      else if (since === undefined) {
        this.suspects.set(id, now);
        this.evm.world.rewritten?.();
      }
      else if (now - since >= REMOVED_AFTER_MS && (await this.evm.rollBack(id, stage))) {
        this.suspects.delete(id);
        rolledBack++;
      }
    }
    return rolledBack;
  }

  missing(minAgeMs: number): Hex32[] {
    if (!this.suspects.size) return [];
    const now = Date.parse(this.evm.now());
    return [...this.suspects].filter(([, since]) => now - since >= minAgeMs).map(([id]) => id);
  }

  suspected(): number {
    return this.suspects.size;
  }

  commit(c: Cursor): void {
    this.stored = c;
  }

  async pass(): Promise<SyncReport | null> {
    const r = await this.read();
    if (!r) return null;
    this.commit(r.cursor);
    return r.report;
  }
}
