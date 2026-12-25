import { decodeFunctionData, encodeAbiParameters, encodeFunctionData, getAddress, parseAbi, toEventSelector, toFunctionSelector, type Abi, type AbiEvent, type AbiFunction, type Address, type Hex, type PublicClient, type RpcLog } from 'viem';
import type { Hex32 } from '@holdback/core';
import type { EvmChain } from './chain.js';
import { missingBlock } from './errors.js';
import type { EvmSettlement, ObserveReport } from './evm-settlement.js';

export interface Cursor {
  block: string;
  hash: Hex;
  anchor?: { block: string; hash: Hex };
}

export interface FoundStep {
  tx: Hex;
  block: string;
  hash?: Hex;
}

export const LOG_RANGE = 50_000n;
const OVERLAP_MS = 36_000;
const REWRITE_WINDOW_MS = 1_800_000;
const REMOVED_AFTER_MS = 60_000;
const IDLE_RANGES = 20n;
const ANCHOR_HELD_MS = 600_000;
const WRONG_CHAIN_MS = 1_800_000;
const HEAD_BACK_MS = 30_000;
const CHECKS_PER_PASS = 20;
const HEAD_LEAD_MAX_MS = 1_860_000;
const HEAD_DRIFT_MAX_MS = 3_600_000;

export function overlapOf(chain: Pick<EvmChain, 'blockMs'>): bigint {
  return BigInt(Math.ceil(OVERLAP_MS / (chain.blockMs ?? 12_000)));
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
  cut?: true;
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
  refused?: string;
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

type RpcFault = { message?: unknown; details?: unknown; data?: unknown; cause?: unknown };

function said(e: unknown): string {
  const parts: string[] = [];
  for (let x = e as RpcFault | undefined, depth = 0; x && depth < 4; x = x.cause as RpcFault | undefined, depth++) {
    for (const v of [x.message, x.details, x.data]) if (typeof v === 'string') parts.push(v);
  }
  return parts.join(' ');
}

export async function halving<T>(start: bigint, end: bigint, range: (start: bigint, end: bigint) => Promise<T[]>, depth = 0): Promise<T[]> {
  try {
    return await range(start, end);
  } catch (e) {
    const text = said(e);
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

export function plainCall(chain: Pick<EvmChain, 'deployment' | 'abis'>, to: Address, data: Hex): Hex {
  const { rules, multicall, token } = chain.deployment;
  const again = (abi: Abi, x: Hex): Hex => {
    const d = decodeFunctionData({ abi, data: x });
    return encodeFunctionData({ abi, functionName: d.functionName, args: d.args });
  };
  try {
    if (lc(to) === lc(rules)) return again(chain.abis.rules, data);
    if (lc(to) !== lc(multicall)) return data;
    const { functionName, args } = decodeFunctionData({ abi: MULTICALL3, data });
    const plain = <T extends { target: Address; callData: Hex }>(calls: readonly T[]): T[] =>
      calls.map((c) => ({ ...c, callData: lc(c.target) === lc(rules) ? again(chain.abis.rules, c.callData) : lc(c.target) === lc(token) ? again(chain.abis.token, c.callData) : c.callData }));
    const inner = args.map((x) => (Array.isArray(x) ? plain(x as Array<{ target: Address; callData: Hex }>) : x));
    return encodeFunctionData({ abi: MULTICALL3 as Abi, functionName, args: inner });
  } catch {
    return data;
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

interface LoggedTx {
  hash: Hex;
  block: bigint;
  blockHash: Hex | null;
  ids: Hex32[];
}

const found = (t: LoggedTx): FoundStep => ({ tx: t.hash, block: t.block.toString(), ...(t.blockHash ? { hash: t.blockHash } : {}) });
const windowOf = (chain: Pick<EvmChain, 'blockMs'>): bigint => BigInt(Math.ceil(REWRITE_WINDOW_MS / (chain.blockMs ?? 12_000)));

class Reader {
  rpc = 0;
  private readonly times = new Map<bigint, { timestamp: number; hash: Hex }>();
  private readonly opening: Hex;
  constructor(
    private readonly chain: EvmChain,
    private readonly client: PublicClient = chain.publicClient,
  ) {
    this.opening = toEventSelector(chain.abis.rules.find((x): x is AbiEvent => x.type === 'event' && x.name === 'JobCreated')!);
  }

  head(): Promise<bigint> {
    this.rpc++;
    return this.client.getBlockNumber({ cacheTime: 0 });
  }

  async block(n: bigint): Promise<{ timestamp: number; hash: Hex }> {
    const hit = this.times.get(n);
    if (hit) return hit;
    this.rpc++;
    const get = () => this.client.getBlock({ blockNumber: n });
    const b = await (this.chain.pinned && (this.chain.blockMs ?? 12_000) < 2_000 ? this.chain.pinned(get, missingBlock) : get());
    const out = { timestamp: Number(b.timestamp), hash: b.hash! };
    this.times.set(n, out);
    return out;
  }

  async logs(from: bigint, to: bigint, id?: Hex32, after = from - 1n): Promise<{ count: number; opened: boolean; txs: LoggedTx[] }> {
    let opened = false;
    const byTx = new Map<Hex, { order: [bigint, number]; blockHash: Hex | null; logs: Array<{ address: Address; topics: Hex[] }> }>();
    let count = 0;
    for (let start = from; start <= to; start += LOG_RANGE) {
      const end = start + LOG_RANGE - 1n < to ? start + LOG_RANGE - 1n : to;
      const logs = await halving(start, end, (a, b) => this.range(a, b, id));
      for (const l of logs) {
        if (l.removed) continue;
        if (BigInt(l.blockNumber!) > after) count++;
        if (l.topics[0] === this.opening) opened = true;
        const hash = l.transactionHash as Hex;
        const entry = byTx.get(hash) ?? { order: [BigInt(l.blockNumber!), Number(l.transactionIndex)], blockHash: l.blockHash ?? null, logs: [] };
        entry.logs.push({ address: getAddress(l.address), topics: l.topics as Hex[] });
        byTx.set(hash, entry);
      }
    }
    const txs = [...byTx.entries()]
      .sort(([, a], [, b]) => (a.order[0] === b.order[0] ? a.order[1] - b.order[1] : a.order[0] < b.order[0] ? -1 : 1))
      .map(([hash, e]) => ({ hash, block: e.order[0], blockHash: e.blockHash, ids: idsOf(this.chain, e.logs) }));
    return { count, opened, txs };
  }

  private range(start: bigint, end: bigint, id?: Hex32): Promise<RpcLog[]> {
    this.rpc++;
    return this.client.request({
      method: 'eth_getLogs',
      params: [{ address: this.chain.deployment.rules, fromBlock: `0x${start.toString(16)}`, toBlock: `0x${end.toString(16)}`, ...(id ? { topics: [null, id] } : {}) }],
    });
  }

  async tx(hash: Hex): Promise<ChainTx> {
    this.rpc += 2;
    const [tx, receipt] = await Promise.all([this.client.getTransaction({ hash }), this.client.getTransactionReceipt({ hash })]);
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

export interface DealHistory {
  head: bigint;
  steps: FoundStep[];
}

export async function dealHistory(chain: EvmChain, id: Hex32, from: bigint, client: PublicClient = chain.publicClient): Promise<DealHistory> {
  const read = new Reader(chain, client);
  const head = await read.head();
  const { fromBlock } = chain.deployment;
  const start = from - windowOf(chain);
  const { txs } = await read.logs(start > fromBlock ? start : fromBlock, head, id);
  return { head, steps: txs.map(found) };
}

export async function stepTxs(chain: EvmChain, steps: readonly FoundStep[]): Promise<ChainTx[]> {
  const read = new Reader(chain);
  const out: ChainTx[] = [];
  for (const x of steps) out.push(await read.tx(x.tx));
  return out;
}

export class ChainSync {
  private stored: Cursor | null;
  private candidate: { block: bigint; hash: Hex; at: number } | undefined;
  private wrongSince: number | undefined;
  private lowSince: number | undefined;
  private turn = 0;
  private readonly suspects = new Map<Hex32, number>();
  private readAt: { block: string; at: number } | undefined;
  private storedAt: number | undefined;

  constructor(
    private readonly evm: EvmSettlement,
    cursor: (Cursor & { at?: number }) | null = null,
    private readonly resent?: (id: Hex32) => boolean,
  ) {
    if (cursor) {
      const { at, ...rest } = cursor;
      this.stored = rest;
      this.storedAt = at;
      evm.world.saw?.(BigInt(cursor.block));
    } else this.stored = null;
  }

  get cursor(): Cursor | null {
    return this.stored;
  }

  timeOf(c: Cursor | null): number | undefined {
    if (!c) return undefined;
    if (this.readAt?.block === c.block) return this.readAt.at;
    return this.stored?.block === c.block ? this.storedAt : undefined;
  }

  async read(): Promise<{ cursor: Cursor; report: SyncReport } | null> {
    const chain = this.evm.world;
    this.readAt = undefined;
    if ((chain.blockMs ?? 12_000) < 2_000) return this.readSequenced();
    const read = new Reader(chain);
    const mark = this.evm.eventCount();
    const head = await read.head();
    const last = this.stored ? BigInt(this.stored.block) : chain.deployment.fromBlock - 1n;
    if (last >= head) return null;
    const floor = chain.floor?.() ?? 0n;
    if (head < floor) throw new Error(`the RPC node's latest block ${head} trails block ${floor}, which this node has already read the state at; the pass reads nothing until a node has it`);
    const overlap = overlapOf(chain);
    const from = last + 1n - overlap > chain.deployment.fromBlock ? last + 1n - overlap : chain.deployment.fromBlock;
    const { count, txs } = await read.logs(from, head, undefined, last);
    const fetched: ChainTx[] = [];
    const touched = new Set<Hex32>();
    for (const t of txs) {
      const want = t.ids.filter((id) => this.evm.follows(id) && !this.evm.applied(id, t.hash));
      if (want.length === 0) continue;
      for (const id of want) touched.add(id);
      fetched.push(await read.tx(t.hash));
    }
    const stages = await read.stages(this.evm, touched, head);
    const { hash, timestamp } = await read.block(head);
    this.readAt = { block: head.toString(), at: timestamp };
    chain.saw?.(head);
    const observed = await this.evm.observe(fetched, stages, mark);
    const unknown = new Set(txs.filter((t) => t.block > last).flatMap((t) => t.ids.filter((id) => !this.evm.follows(id))));
    return {
      cursor: { block: head.toString(), hash },
      report: { ...observed, unknown: unknown.size, from: from.toString(), to: head.toString(), logs: count, txs: txs.length, rpc: read.rpc },
    };
  }

  private async readSequenced(): Promise<{ cursor: Cursor; report: SyncReport } | null> {
    const chain = this.evm.world;
    const read = new Reader(chain);
    const mark = this.evm.eventCount();
    const now = Date.parse(this.evm.now());
    const { fromBlock } = chain.deployment;
    const floorAt = (n: bigint) => (n > fromBlock ? n : fromBlock);
    const head = await read.head();
    const last = this.stored ? BigInt(this.stored.block) : fromBlock - 1n;
    const floor = chain.floor?.() ?? 0n;
    if (head < last || head < floor) {
      this.lowSince ??= now;
      if (now - this.lowSince < HEAD_BACK_MS) return null;
      chain.rewritten?.(head);
    } else this.lowSince = undefined;
    if (head === last) return null;
    const known = head > last ? last : head;
    if (this.stored && head > last) await this.checkHead(read, last, head, chain.blockMs!);
    const rewritten = this.stored !== null && (head < last || (await read.block(last)).hash !== this.stored.hash);
    if (rewritten) chain.rewritten?.();

    let anchor = this.stored?.anchor;
    if (anchor && (await read.block(BigInt(anchor.block))).hash !== anchor.hash) {
      this.wrongSince ??= now;
      const refused = `the node holds another block ${anchor.block} than the one Ethereum made final there (${anchor.hash}), so it follows another chain: this pass changes nothing`;
      if (now - this.wrongSince < WRONG_CHAIN_MS) return { cursor: this.stored!, report: { applied: 0, seen: 0, behind: 0, retry: 0, unknown: 0, from: anchor.block, to: anchor.block, logs: 0, txs: 0, rpc: read.rpc, refused } };
      anchor = undefined;
      this.candidate = undefined;
    }
    this.wrongSince = undefined;

    const window = windowOf(chain);
    const oldest = anchor ? undefined : this.evm.oldestStep?.();
    const recent = known + 1n - window;
    const from = floorAt(anchor ? BigInt(anchor.block) + 1n : oldest !== undefined && oldest < recent ? oldest : recent);
    const step = from + IDLE_RANGES * LOG_RANGE - 1n;
    let to = step < head ? step : head;
    let part = await read.logs(from, to, undefined, last);
    const extended = (txs: readonly LoggedTx[]) => txs.filter((t) => t.ids.some((id) => this.evm.follows(id) && !this.evm.applied(id, t.hash)));
    if (to < head && extended(part.txs).length) {
      const rest = await read.logs(to + 1n, head, undefined, last);
      part = { count: part.count + rest.count, opened: rest.opened, txs: [...part.txs, ...rest.txs] };
      to = head;
    }
    const steps = new Map<Hex32, FoundStep[]>(this.evm.dealsIn(from, to).map((id) => [id, []]));
    for (const t of part.txs) for (const id of t.ids) if (this.evm.follows(id)) steps.set(id, [...(steps.get(id) ?? []), found(t)]);
    const changed = new Set(this.suspects.keys());
    for (const [id, list] of steps) if (!this.evm.agrees(id, list, from, to)) changed.add(id);
    const unknown = new Set(part.txs.filter((t) => t.block > last).flatMap((t) => t.ids.filter((id) => !this.evm.follows(id)))).size;
    const more = to < head;

    const fetched: ChainTx[] = [];
    const touched = new Set<Hex32>();
    for (const t of extended(part.txs)) {
      const want = t.ids.filter((id) => !changed.has(id) && this.evm.follows(id) && !this.evm.applied(id, t.hash));
      if (want.length === 0) continue;
      for (const id of want) touched.add(id);
      fetched.push(await read.tx(t.hash));
    }
    const stages = await read.stages(this.evm, touched, head);
    const { hash, timestamp } = await read.block(to);
    this.readAt = { block: to.toString(), at: timestamp };
    if (!more) chain.saw?.(head);
    const observed = more ? { applied: 0, seen: 0, behind: 0, retry: 0, unknown: 0 } : await this.evm.observe(fetched, stages, mark);
    const rolledBack = await this.settleChanged(changed, from, now);
    if (!more && anchor) await this.evm.moveBases?.(BigInt(anchor.block), new Set([...changed, ...this.suspects.keys()]));
    const next = more ? await this.blockAt(read, floorAt(to - window)) : anchor && (this.suspects.size || changed.size > CHECKS_PER_PASS) ? anchor : await this.nextAnchor(read, anchor, last, head, now);
    return {
      cursor: { block: to.toString(), hash, ...(next ? { anchor: next } : {}) },
      report: { ...observed, unknown, from: from.toString(), to: to.toString(), logs: part.count, txs: part.txs.length, rpc: read.rpc, ...(more ? { more } : {}), ...(rewritten ? { rewritten } : {}), ...(rolledBack ? { rolledBack } : {}) },
    };
  }

  private async blockAt(read: Reader, n: bigint): Promise<{ block: string; hash: Hex }> {
    return { block: n.toString(), hash: (await read.block(n)).hash };
  }

  private async nextAnchor(read: Reader, anchor: Cursor['anchor'], last: bigint, head: bigint, now: number): Promise<Cursor['anchor']> {
    const c = this.candidate;
    const due = !c || now - c.at >= ANCHOR_HELD_MS;
    if (!due && anchor) return anchor;
    const kept = c && due && c.block <= head && (await read.block(c.block)).hash === c.hash ? { block: c.block.toString(), hash: c.hash } : undefined;
    const final = await this.evm.world.finalBlock?.().catch(() => null);
    if (final) this.candidate = { block: final.number, hash: final.hash, at: now };
    return kept ?? anchor ?? (final && final.number <= last ? { block: final.number.toString(), hash: final.hash } : undefined);
  }

  private async settleChanged(ids: ReadonlySet<Hex32>, from: bigint, now: number): Promise<number> {
    let rolledBack = 0;
    const all = [...ids];
    const start = all.length > CHECKS_PER_PASS ? this.turn % all.length : 0;
    this.turn = start + CHECKS_PER_PASS;
    for (const id of [...all.slice(start), ...all.slice(0, start)].slice(0, CHECKS_PER_PASS)) {
      const since = this.suspects.get(id);
      const waited = since === undefined ? 0 : now - since;
      const r = await this.evm.reconcile(id, from, waited >= REMOVED_AFTER_MS && (waited >= WRONG_CHAIN_MS || (this.resent?.(id) ?? true)) ? { skipSilent: waited >= WRONG_CHAIN_MS } : null);
      if (r !== 'missing') this.suspects.delete(id);
      else if (since === undefined) {
        this.suspects.set(id, now);
        this.evm.world.rewritten?.();
      }
      if (r === 'rolled back') rolledBack++;
    }
    return rolledBack;
  }

  private async checkHead(read: Reader, last: bigint, head: bigint, blockMs: number): Promise<void> {
    const [a, b] = [await read.block(last), await read.block(head)];
    const lead = b.timestamp * 1000 - Date.parse(this.evm.now());
    const drift = Number(head - last) * blockMs - (b.timestamp - a.timestamp) * 1000;
    if (lead <= HEAD_LEAD_MAX_MS && drift <= HEAD_DRIFT_MAX_MS) return;
    throw new Error(`a node answers newest block ${head}, ${lead > HEAD_LEAD_MAX_MS ? `${Math.round(lead / 1000)} s ahead of the time` : `${head - last} blocks on while its time moved ${b.timestamp - a.timestamp} s`}: this pass reads nothing and keeps its place at block ${last}`);
  }

  missing(minAgeMs: number): Hex32[] {
    if (!this.suspects.size) return [];
    const now = Date.parse(this.evm.now());
    return [...this.suspects].filter(([, since]) => now - since >= minAgeMs).map(([id]) => id);
  }

  suspected(withinMs = Infinity): number {
    const now = Date.parse(this.evm.now());
    return [...this.suspects.values()].filter((since) => now - since < withinMs).length;
  }

  commit(c: Cursor): void {
    this.storedAt = this.timeOf(c);
    this.stored = c;
  }

  async pass(): Promise<SyncReport | null> {
    const r = await this.read();
    if (!r) return null;
    this.commit(r.cursor);
    return r.report;
  }
}
