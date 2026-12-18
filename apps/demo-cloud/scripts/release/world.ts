import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { honestVerdict, type JudgeProvider } from '@holdback/judgment';
import { EvmWorld } from '@holdback/settlement/evm';
import { LiveChain, type DeploymentFile } from '@holdback/settlement/live';
import { toHex } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { MemoryStorage, PublicWorld } from '../../dist/index.js';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
export const root = fileURLToPath(new URL('../../../../', import.meta.url));
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const chainReady = () => existsSync(`${root}contracts/out/HoldbackRules.sol/HoldbackRules.json`);
const RELAYER = toHex(mnemonicToAccount('test test test test test test test test test test test junk', { addressIndex: 1 }).getHdKey().privateKey!);

export type FeeEnv = Record<string, string>;
const NOT_LOCAL = ['OPERATOR_URLS', 'NODE_INDEX', 'SETTLEMENT', 'MIN_WINDOW_SEC', 'FILES_SELLERS'];
export function deployedEnv(): FeeEnv {
  const text = readFileSync(`${root}apps/demo-cloud/wrangler.op1.jsonc`, 'utf8').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  const vars = (JSON.parse(text) as { vars?: Record<string, string> }).vars ?? {};
  return Object.fromEntries(Object.entries(vars).filter(([k]) => !NOT_LOCAL.includes(k)));
}
export const LIFTED_CAPS: FeeEnv = { VERDICT_WORK_PER_CLIENT_PER_DAY: '100000', VERDICTS_PER_CLIENT_PER_DAY: '100000', REQUESTS_PER_CLIENT_PER_DAY: '100000', FUNDED_DEALS_PER_CLIENT_PER_DAY: '100000', JUDGED_DEALS_PER_PAIR_PER_DAY: '100000' };
export const FEE_ON: FeeEnv = { OPERATOR_FEE_BPS: '100', OPERATOR_FEE_MIN: '10000', OPERATOR_FEE_GAS: '4700000' };

export type Judges = 'pass' | 'fail' | 'abstain' | 'down';

export interface Build {
  name: string;
  PublicWorld: J;
  LiveChain: J;
}

export async function buildAt(dir: string): Promise<Build> {
  const dist = join(dir, 'apps/demo-cloud/dist/index.js');
  if (!existsSync(dist)) throw new Error(`${dist} is missing: build that checkout first (pnpm install && pnpm exec tsc -b apps/demo-cloud)`);
  const live = await import(pathToFileURL(createRequire(join(dir, 'apps/demo-cloud/package.json')).resolve('@holdback/settlement/live')).href);
  const demo = await import(pathToFileURL(dist).href);
  return { name: dir, PublicWorld: demo.PublicWorld, LiveChain: live.LiveChain };
}

export class History extends MemoryStorage {
  async copy(): Promise<History> {
    const c = new History();
    const rows = [...(await this.list({ prefix: '' }))];
    for (let i = 0; i < rows.length; i += 100) await c.put(Object.fromEntries(rows.slice(i, i + 100)));
    return c;
  }
}

export interface RpcFaults {
  delayMs?: number;
  maxLogRange?: number;
  lagBlocks?: number;
  prunedBelow?: number;
  refuseSends?: boolean;
  down?: boolean;
}

interface Rpc {
  id: number;
  jsonrpc?: string;
  method: string;
  params?: unknown[];
}

export class RpcNode {
  calls = 0;
  refused = 0;
  private server!: Server;
  url = '';

  private readonly upstream: string;
  faults: RpcFaults;

  constructor(upstream: string, faults: RpcFaults = {}) {
    this.upstream = upstream;
    this.faults = faults;
  }

  private async forward(body: unknown): Promise<J> {
    return (await fetch(this.upstream, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
  }

  private async head(): Promise<number> {
    return Number((await this.forward({ jsonrpc: '2.0', id: 0, method: 'eth_blockNumber' })).result);
  }

  private async one(r: Rpc): Promise<J> {
    this.calls++;
    const f = this.faults;
    if (f.down) {
      this.refused++;
      return { jsonrpc: '2.0', id: r.id, error: { code: -32603, message: 'the rehearsal took this node down' } };
    }
    if (f.refuseSends && (r.method === 'eth_sendRawTransaction' || r.method === 'eth_sendTransaction')) {
      this.refused++;
      return { jsonrpc: '2.0', id: r.id, error: { code: -32603, message: 'the rehearsal stalled the relay: no transaction is accepted' } };
    }
    if (f.delayMs) await sleep(f.delayMs);
    const lag = f.lagBlocks ?? 0;
    const seen = lag ? Math.max(0, (await this.head()) - lag) : null;
    const tag = (v: unknown) => (seen !== null && (v === 'latest' || v === 'pending' || v === 'safe') ? toHex(seen) : v);
    if (r.method === 'eth_blockNumber' && seen !== null) return { jsonrpc: '2.0', id: r.id, result: toHex(seen) };
    if (r.method === 'eth_getBlockByNumber' && seen !== null) {
      const n = tag(r.params?.[0]);
      if (typeof n === 'string' && n.startsWith('0x') && Number(n) > seen) return { jsonrpc: '2.0', id: r.id, result: null };
      return this.forward({ ...r, params: [n, r.params?.[1] ?? false] });
    }
    if (r.method === 'eth_getLogs') {
      const q = { ...(r.params?.[0] as J) };
      if (seen !== null) {
        q.toBlock = tag(q.toBlock ?? 'latest');
        if (q.toBlock.startsWith('0x') && Number(q.toBlock) > seen) q.toBlock = toHex(seen);
        if (typeof q.fromBlock === 'string' && q.fromBlock.startsWith('0x') && Number(q.fromBlock) > seen) return { jsonrpc: '2.0', id: r.id, result: [] };
      }
      if (f.prunedBelow && !q.blockHash) {
        const bottom = q.fromBlock && q.fromBlock.startsWith('0x') ? Number(q.fromBlock) : 0;
        if (bottom < (await this.head()) - f.prunedBelow) {
          this.refused++;
          return { jsonrpc: '2.0', id: r.id, error: { code: 4444, message: 'pruned history unavailable' } };
        }
      }
      if (f.maxLogRange && !q.blockHash) {
        const top = q.toBlock && q.toBlock.startsWith('0x') ? Number(q.toBlock) : await this.head();
        const bottom = q.fromBlock && q.fromBlock.startsWith('0x') ? Number(q.fromBlock) : 0;
        if (top - bottom + 1 > f.maxLogRange) {
          this.refused++;
          return { jsonrpc: '2.0', id: r.id, error: { code: -32602, message: 'invalid params', data: `Block range too large: maximum ${f.maxLogRange} blocks without an access key.` } };
        }
      }
      return this.forward({ ...r, params: [q] });
    }
    if ((r.method === 'eth_getTransactionReceipt' || r.method === 'eth_getTransactionByHash') && seen !== null) {
      const answer = await this.forward(r);
      if (answer.result?.blockNumber && Number(answer.result.blockNumber) > seen) return { jsonrpc: '2.0', id: r.id, result: r.method === 'eth_getTransactionReceipt' ? null : { ...answer.result, blockNumber: null, blockHash: null, transactionIndex: null } };
      return answer;
    }
    if (seen !== null && ['eth_call', 'eth_getBalance', 'eth_getTransactionCount', 'eth_getCode'].includes(r.method) && r.params) {
      const p = [...r.params];
      const i = r.method === 'eth_call' ? 1 : p.length - 1;
      if (r.method !== 'eth_getTransactionCount' || p[i] !== 'pending') p[i] = tag(p[i] ?? 'latest');
      return this.forward({ ...r, params: p });
    }
    const answer = await this.forward(r);
    if (r.method !== 'eth_estimateGas' || !/gas floor exceeds the gas limit/.test(answer.error?.message ?? '')) return answer;
    const call = await this.forward({ ...r, method: 'eth_call', params: [r.params?.[0], r.params?.[1] ?? 'latest'] });
    return call.error ? { jsonrpc: '2.0', id: r.id, error: call.error } : { jsonrpc: '2.0', id: r.id, result: '0xf4240' };
  }

  async start(): Promise<this> {
    this.server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Rpc | Rpc[];
        const out = Array.isArray(body) ? await Promise.all(body.map((b) => this.one(b))) : await this.one(body);
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
      } catch (e) {
        res.writeHead(502, { 'content-type': 'text/plain' }).end(String((e as Error).message));
      }
    });
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      this.server.closeAllConnections();
      this.server.close(() => resolve());
    });
  }
}

export interface Seen {
  at: number;
  method: string;
  path: string;
  status: number | 'dropped';
  node: number;
}

export interface WorldOptions {
  blockTimeSec?: number;
  fee?: FeeEnv;
  rpc?: RpcFaults;
  twoNodes?: boolean;
  minWindowSec?: number;
  verdict?: Judges;
  sellerTiming?: Record<string, number>;
  badWork?: boolean;
  badFirst?: number;
  stuckJob?: boolean;
  rubric?: boolean;
  sellerConfig?: Record<string, unknown>;
  base?: boolean;
}

export class LocalWorld {
  readonly errors: string[] = [];
  readonly seen: Seen[] = [];
  private drops: Array<{ match: (method: string, path: string, node: number) => boolean; hit: () => void }> = [];
  private paused = false;
  private pass: Promise<void> = Promise.resolve();
  private ticking = true;
  private loop: Promise<void> = Promise.resolve();
  private server!: Server;
  urls: [string, string] = ['', ''];
  world!: PublicWorld;
  storage = new History();
  verdict: Judges;
  slowMs = 0;
  offline = false;
  rewrite: ((method: string, path: string, body: string, node: number) => string | undefined) | null = null;
  readonly writes: Array<{ method: string; path: string; headers: Record<string, string>; body: string; status: number }> = [];
  aheadMs = 0;
  readonly deployment: DeploymentFile;
  readonly rpcNodes: RpcNode[];

  readonly anvil: EvmWorld;
  private readonly o: WorldOptions;

  private constructor(anvil: EvmWorld, nodes: RpcNode[], o: WorldOptions) {
    this.anvil = anvil;
    this.o = o;
    const d = anvil.deployment;
    this.deployment = { chainId: anvil.chainId, fromBlock: Number(d.fromBlock), token: { address: d.token, name: anvil.tokenDomain.name, version: anvil.tokenDomain.version, symbol: 'tUSDC', decimals: 6 }, escrow: d.escrow, erc3009Collector: d.erc3009Collector, multicall: d.multicall, rules: d.rules, beacon: d.beacon, expiryMarginSec: Number(anvil.expiryMargin) } as DeploymentFile;
    this.rpcNodes = nodes;
    this.verdict = o.verdict ?? 'pass';
  }

  static async start(o: WorldOptions = {}): Promise<LocalWorld> {
    const anvil = await EvmWorld.start(root, { blockTimeSec: o.base ? 0.2 : (o.blockTimeSec ?? 1), token: 'test-usdc' });
    const nodes = [await new RpcNode(anvil.rpcUrl, o.rpc ?? {}).start()];
    if (o.twoNodes) nodes.push(await new RpcNode(anvil.rpcUrl).start());
    const w = new LocalWorld(anvil, nodes, o);
    await w.serve();
    await w.open(w.storage);
    await w.ready();
    return w;
  }

  get rpcUrl(): string {
    return this.anvil.rpcUrl;
  }

  deploymentJson(): string {
    return JSON.stringify(this.deployment);
  }

  private judge(): JudgeProvider {
    return {
      complete: async (req) => {
        if (this.slowMs) await sleep(this.slowMs);
        if (this.verdict === 'down') return { kind: 'error', transport: true, detail: 'the rehearsal took the judge models offline' };
        if (this.verdict === 'abstain') return { kind: 'ok', text: 'I cannot judge this.', latencyMs: 1 };
        return honestVerdict(req, this.verdict);
      },
    };
  }

  build: Build | null = null;

  private async open(storage: History): Promise<void> {
    const Chain = this.build?.LiveChain ?? LiveChain;
    const World = this.build?.PublicWorld ?? PublicWorld;
    const chain = new Chain({ ...(this.o.base ? { blockMs: 200, ownClock: true } : {}), deployment: this.deployment, rpcUrls: this.rpcNodes.map((n) => n.url), relayerKey: RELAYER, pollMs: 200, rebroadcastMs: 10_000, mintBatchMs: 200 });
    this.storage = storage;
    this.world = await World.open({ storage, env: { ...deployedEnv(), ...(process.env['REHEARSAL_LIFT_CAPS'] === '1' ? LIFTED_CAPS : {}), ...(this.o.fee ?? {}) }, live: { chain }, now: () => Date.now() + this.aheadMs, requireLiveJudges: false, judgeProvider: this.judge(), liveCallsPerDay: 1_000_000, verdictCallsPerDay: 1_000_000, minWindowSec: this.o.minWindowSec ?? 4, faucetPerClient: 1_000, telemetryLog: () => {}, onError: (e) => this.errors.push(`${new Date().toISOString()} ${e.message}`) } as J);
  }

  private async ready(): Promise<void> {
    for (const end = Date.now() + 120_000; !this.world.ready() && Date.now() < end; ) await sleep(250);
    if (!this.world.ready()) throw new Error(`the world did not get ready in 120 s: ${this.errors.slice(-3).join(' | ')}`);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const host = req.headers.host ?? '';
    const node = host.startsWith('localhost') ? 1 : 0;
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const method = req.method ?? 'GET';
    const body = ['GET', 'HEAD'].includes(method) ? undefined : Buffer.concat(chunks);
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([, v]) => typeof v === 'string')) as Record<string, string>;
    if (this.offline) {
      this.seen.push({ at: Date.now(), method, path: req.url ?? '/', status: 'dropped', node });
      req.socket.destroy();
      return;
    }
    while (this.paused) await sleep(50);
    const path = req.url ?? '/';
    const r = await this.world.fetch(new Request(`http://${host}${path}`, { method, headers, ...(body ? { body } : {}) }), { node, origin: `http://${host}`, client: req.socket.remoteAddress ?? 'unknown' } as J);
    const out = Buffer.from(await r.arrayBuffer());
    const drop = this.drops.find((d) => d.match(method, path, node));
    if (drop && r.ok) {
      this.drops = this.drops.filter((d) => d !== drop);
      this.seen.push({ at: Date.now(), method, path, status: 'dropped', node });
      drop.hit();
      req.socket.destroy();
      return;
    }
    this.seen.push({ at: Date.now(), method, path, status: r.status, node });
    if (body) this.writes.push({ method, path, headers, body: body.toString('utf8'), status: r.status });
    const changed = this.rewrite && r.ok ? this.rewrite(method, path, out.toString('utf8'), node) : undefined;
    res.writeHead(r.status, Object.fromEntries([...r.headers].filter(([k]) => k !== 'content-length')));
    res.end(changed ?? out);
  }

  private async serve(): Promise<void> {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((e) => {
        this.errors.push(`front: ${(e as Error).message}`);
        if (!res.headersSent) res.writeHead(500).end();
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    const port = (this.server.address() as AddressInfo).port;
    this.urls = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
    this.loop = (async () => {
      while (this.ticking) {
        if (!this.paused && this.world) await (this.pass = this.world.work().catch((e) => void this.errors.push(`work: ${(e as Error).message}`)));
        await sleep(200);
      }
    })();
  }

  dropReply(match: (method: string, path: string, node: number) => boolean): Promise<void> {
    return new Promise((hit) => this.drops.push({ match, hit }));
  }

  async hold(): Promise<void> {
    this.paused = true;
    await this.pass;
  }

  release(): void {
    this.paused = false;
  }

  async snapshot(): Promise<History> {
    this.paused = true;
    await this.pass;
    try {
      return await this.storage.copy();
    } finally {
      this.paused = false;
    }
  }

  async restart(from?: History, build?: Build | null): Promise<void> {
    if (build !== undefined) this.build = build;
    this.paused = true;
    await this.pass;
    try {
      await this.open(from ?? this.storage);
    } finally {
      this.paused = false;
    }
    await this.ready();
  }

  restores: Array<'recovery path' | 'bare'> = [];

  async recover(from: History): Promise<'recovery path' | 'bare'> {
    const mod = (await import(pathToFileURL(join(root, 'apps/demo-cloud/dist/recovery.js')).href).catch(() => null)) as J;
    if (typeof mod?.carriedRows !== 'function' || typeof mod?.carryBack !== 'function') {
      await this.restart(from);
      this.restores.push('bare');
      return 'bare';
    }
    this.paused = true;
    await this.pass;
    try {
      await mod.carryBack(from, await mod.carriedRows(this.storage));
      await this.open(from);
    } finally {
      this.paused = false;
    }
    await this.ready();
    this.restores.push('recovery path');
    return 'recovery path';
  }

  async stopFor(ms: number): Promise<void> {
    this.paused = true;
    await this.pass;
    await sleep(ms);
    try {
      await this.open(this.storage);
    } finally {
      this.paused = false;
    }
    await this.ready();
  }

  readCursor(): number | null {
    const c = (this.world as J).live?.sync?.cursor as { block: string } | null | undefined;
    return c ? Number(c.block) : null;
  }

  async rpc(method: string, params: unknown[] = []): Promise<J> {
    const r = (await (await fetch(this.anvil.rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()) as J;
    if (r.error) throw new Error(`${method}: ${r.error.message}`);
    return r.result;
  }

  async close(): Promise<void> {
    this.ticking = false;
    await this.loop;
    await new Promise<void>((resolve) => {
      this.server.closeAllConnections();
      this.server.close(() => resolve());
    });
    for (const n of this.rpcNodes) await n.close();
    await this.anvil.stop();
  }
}
