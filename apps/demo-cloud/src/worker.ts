import { readFileSync } from 'node:fs';
import { httpsFileStore } from '@holdback/judgment';
import { PROBLEM_BASE, PROBLEMS } from '@holdback/operator';
import { BASE_SEPOLIA_PUBLIC_RPCS, LiveChain, SEPOLIA_PUBLIC_RPCS, type DeploymentFile } from '@holdback/settlement/live';
import { networkOf, PublicWorld, type LiveNetwork, type LiveSettlement, type Via } from './world.js';
import { KvFeedbackStore, type KvNamespace } from './feedback-store.js';
import { fileSellers, type HostFiles } from './files.js';
import { admitted, clientKey, emptySegment, flooded, oversized } from './limits.js';
import { carryThrough, recover, RECOVERY_ALARM_MS, stoppedForRecovery, type RecoverableStorage } from './recovery.js';
import { inOneCommit, type DurableStorage } from './storage.js';
import { SECURITY_TXT_URL, secured } from './headers.js';

interface DurableObjectStorage extends RecoverableStorage, DurableStorage {
  list<T = unknown>(options: { prefix: string; end?: string; limit?: number }): Promise<Map<string, T>>;
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
}
interface DurableObjectState {
  storage: DurableObjectStorage;
  blockConcurrencyWhile<T>(f: () => Promise<T>): Promise<T>;
  waitUntil?(work: Promise<unknown>): void;
  abort?(reason?: string): void;
  id?: { toString(): string };
}
interface DurableObjectStub {
  fetch(request: Request): Promise<Response>;
}
interface DurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStub;
}

export interface Env {
  WORLD: DurableObjectNamespace;
  NODE_INDEX: string;
  MIN_WINDOW_SEC?: string;
  NEW_WORLD?: string;
  FILES_SELLERS?: string;
  FEEDBACK?: KvNamespace;
  SETTLEMENT?: string;
  SEPOLIA_RELAYER_KEY?: string;
  SEPOLIA_RPC_URLS?: string;
  SEPOLIA_MAX_FEE_GWEI?: string;
  BASE_SEPOLIA_RELAYER_KEY?: string;
  BASE_SEPOLIA_RPC_URLS?: string;
  BASE_SEPOLIA_MAX_FEE_GWEI?: string;
  RECOVERY_KEY?: string;
  FLOOD?: { limit(o: { key: string }): Promise<{ success: boolean }> };
  CF_VERSION_METADATA?: { id?: string; timestamp?: string };
  [name: string]: unknown;
}

type Settlement = 'sim' | LiveNetwork;
const SETTLEMENTS: readonly Settlement[] = ['sim', 'sepolia', 'base-sepolia'];
const LIVE = {
  sepolia: { env: 'SEPOLIA', rpcs: SEPOLIA_PUBLIC_RPCS },
  'base-sepolia': { env: 'BASE_SEPOLIA', rpcs: BASE_SEPOLIA_PUBLIC_RPCS },
} as const;

function deploymentOn(network: LiveNetwork): DeploymentFile {
  const d = JSON.parse(readFileSync(new URL(`../../../contracts/deployments/${network}.json`, import.meta.url), 'utf8')) as DeploymentFile;
  if (networkOf(d.chainId).name !== network) throw new Error(`contracts/deployments/${network}.json is for chain ${d.chainId}, another network`);
  return d;
}
const worldName = (s: Settlement): string => (s === 'sim' ? 'holdback-public-demo-sim-2026-11-12' : `holdback-public-demo-${s}-${deploymentOn(s).rules.toLowerCase()}`);
const NEW_WORLD_MAX_MS = 48 * 3_600_000;
const RETRY_MS = 1000;
const QUICK_RETRIES = 4;
const NODE = 'x-holdback-node';
const ORIGIN = 'x-holdback-origin';
const CLIENT = 'x-holdback-client';
const SETTLEMENT = 'x-holdback-settlement';
const DEPLOYED = 'x-holdback-deployed-at';
function deployTime(env: Env): string | null {
  const t = env.CF_VERSION_METADATA?.timestamp;
  const at = typeof t === 'string' && t !== '' ? new Date(t) : null;
  return at && !Number.isNaN(at.getTime()) ? at.toISOString() : null;
}

const isLocal = (host: string): boolean => host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost');

const strings = (env: Env): Record<string, string> => Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => typeof e[1] === 'string'));
const settlementOf = (v: unknown): Settlement | null => SETTLEMENTS.find((s) => s === v) ?? null;

function unconfigured(set: boolean): Response {
  const state = set ? 'is none of `sim`, `sepolia` and `base-sepolia`' : 'is not set';
  const detail = "This node's SETTLEMENT variable " + state + '. It must be exactly `sim`, `sepolia` or `base-sepolia`, so the node forwards nothing until its operator sets it and deploys again.';
  console.error(`demo world: ${detail}`);
  return new Response(JSON.stringify({ type: 'internal', title: PROBLEMS.internal.title, status: 500, detail }), {
    status: 500,
    headers: { 'content-type': 'application/problem+json', link: `<${PROBLEM_BASE}internal>; rel="type"` },
  });
}

function undeployed(settlement: Settlement, e: Error): Response {
  const detail = `This node settles on ${settlement}, and its build holds no usable deployment record for that network, so it serves nothing until its operator deploys a build that does.`;
  console.error(`demo world: ${detail} ${e.message}`);
  return new Response(JSON.stringify({ type: 'internal', title: PROBLEMS.internal.title, status: 500, detail }), {
    status: 500,
    headers: { 'content-type': 'application/problem+json', link: `<${PROBLEM_BASE}internal>; rel="type"` },
  });
}

function redact(message: string, env: Env): string {
  let out = message;
  for (const u of `${env.SEPOLIA_RPC_URLS ?? ''},${env.BASE_SEPOLIA_RPC_URLS ?? ''}`.split(',').map((s) => s.trim()).filter(Boolean)) {
    const origin = URL.canParse(u) ? new URL(u).origin : 'a keyed RPC';
    out = out.split(u).join(`${origin}/…`);
  }
  return out;
}

const hostsOnly = (line: string): string => line.replace(/\b(?:https?|wss?):\/\/[^\s"'<>]+/gi, (u) => (URL.canParse(u) ? `${new URL(u).origin}/…` : 'a URL'));

function liveOn(network: LiveNetwork, env: Env): LiveSettlement {
  const { env: prefix, rpcs } = LIVE[network];
  const key = env[`${prefix}_RELAYER_KEY`];
  if (typeof key !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error(`${prefix}_RELAYER_KEY is not set: it is a Worker secret on the first operator (apps/demo-cloud/scripts/relayer.mjs)`);
  const deployment = deploymentOn(network);
  const keyed = String(env[`${prefix}_RPC_URLS`] ?? '').split(',').map((u) => u.trim()).filter(Boolean);
  const maxFee = Number(env[`${prefix}_MAX_FEE_GWEI`]);
  return { chain: new LiveChain({ deployment, rpcUrls: [...keyed, ...rpcs], relayerKey: key as `0x${string}`, ...(maxFee > 0 ? { maxFeeGwei: maxFee } : {}) }) };
}

class NoWorld extends Error {}

function mayStartWorld(env: Pick<Env, 'NEW_WORLD'>, rules: string, now: number): boolean {
  const [, named, until] = /^(0x[0-9a-fA-F]{40}) until (\S+)$/.exec(env.NEW_WORLD ?? '') ?? [];
  const left = Date.parse(until ?? '') - now;
  return named?.toLowerCase() === rules.toLowerCase() && left > 0 && left <= NEW_WORLD_MAX_MS;
}

function whyNoWorld(stored: Settlement | null, asked: Settlement | undefined, env: Env): string | null {
  const stays = 'It serves nothing and stores nothing, so the data can still be restored (docs/world-recovery.md).';
  if (stored) return asked && asked !== stored ? `This node settles on ${asked}, and its stored data is a world on ${stored}. ${stays}` : null;
  if (!asked) return `An alarm found no stored data. ${stays}`;
  if (asked === 'sim') return null;
  const { rules } = deploymentOn(asked);
  return mayStartWorld(env, rules, Date.now()) ? null : `This node settles on ${asked}, and it has no stored data for the rules contract ${rules.toLowerCase()}. ${stays} Only for a planned new world, its operator sets NEW_WORLD (docs/redeploy-contracts.md).`;
}

function withoutWorld(e: NoWorld): Response {
  return new Response(JSON.stringify({ type: 'internal', title: PROBLEMS.internal.title, status: 500, detail: e.message }), {
    status: 500,
    headers: { 'content-type': 'application/problem+json', link: `<${PROBLEM_BASE}internal>; rel="type"` },
  });
}

export class World {
  private world: Promise<PublicWorld> | undefined;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private failedPasses = 0;

  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Env,
  ) {}

  private open(asked?: Settlement): Promise<PublicWorld> {
    if (this.world) return this.world;
    const opened = this.state.blockConcurrencyWhile(async () => {
      const meta = await this.state.storage.get<{ settlement?: Settlement }>('meta');
      const stored = meta ? (meta.settlement ?? 'sim') : null;
      const rows = meta ? null : (await this.state.storage.list({ prefix: stored === null && asked !== 'sim' ? '' : 'b:', limit: 1 })).size;
      const why = whyNoWorld(stored, asked, this.env) ?? (!rows ? null : 'The stored data holds rows and no record of its world, so it is damaged. This node serves nothing and stores nothing (docs/world-recovery.md).');
      if (why) return new NoWorld(why);
      const kind = stored ?? asked!;
      return PublicWorld.open({
        storage: inOneCommit(this.state.storage),
        env: strings(this.env),
        deployedAt: deployTime(this.env),
        ...(this.env.MIN_WINDOW_SEC ? { minWindowSec: Number(this.env.MIN_WINDOW_SEC) } : {}),
        ...(this.env.FEEDBACK ? { feedbackStore: new KvFeedbackStore(this.env.FEEDBACK) } : {}),
        ...(kind === 'sim' ? {} : { live: liveOn(kind, this.env) }),
        ...this.files(),
        onError: (e) => console.error(`demo world: ${redact(e.message, this.env)}`),
      });
    });
    const opening = opened.then((w) => {
      if (!(w instanceof NoWorld)) return w;
      console.error(`demo world: ${w.message}`);
      throw w;
    });
    this.world = opening;
    opening.catch(() => {
      if (this.world === opening) this.world = undefined;
    });
    return opening;
  }

  private carry() {
    const id = this.state.id?.toString();
    if (!id || !this.env.WORLD) return undefined;
    const ns = this.env.WORLD;
    return carryThrough(ns.get(ns.idFromName(`carry:${id}`)), String(this.env['RECOVERY_KEY']));
  }

  private files(): { files?: HostFiles } {
    try {
      const sellers = fileSellers(this.env.FILES_SELLERS);
      if (sellers.length === 0) return {};
      return { files: { read: httpsFileStore((url, init) => fetch(url, init)), sellers, background: (work) => this.state.waitUntil?.(work) } };
    } catch (e) {
      console.error(`demo world: ${(e as Error).message}`);
      return {};
    }
  }

  private async schedule(world: PublicWorld): Promise<void> {
    this.flushLater(world);
    const next = world.nextPass();
    if (next === null) return;
    const at = await this.state.storage.getAlarm();
    const overdue = at !== null && at < Date.now() - 5000;
    if (at === null || at > next || overdue) {
      await this.state.storage.setAlarm(overdue ? Math.min(next, Date.now() + 1000) : next);
      world.telemetry.alarmSet();
    }
  }

  private flushLater(world: PublicWorld): void {
    const due = world.telemetry.flushDueInMs();
    if (due === null || this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      if (world.telemetry.flushDueInMs() !== null) void world.flushTelemetry();
    }, due);
  }

  async fetch(request: Request): Promise<Response> {
    if (stoppedForRecovery(this.env)) return recover(request, this.env, this.state, undefined, this.carry());
    const asked = settlementOf(request.headers.get(SETTLEMENT));
    if (!asked) return unconfigured(request.headers.has(SETTLEMENT));
    const opened = this.open(asked);
    const world = await opened.catch((e: unknown) => (e instanceof NoWorld ? e : Promise.reject(e as Error)));
    if (world instanceof NoWorld) return withoutWorld(world);
    const via: Via = {
      node: request.headers.get(NODE) === '1' ? 1 : 0,
      origin: request.headers.get(ORIGIN) ?? new URL(request.url).origin,
      client: request.headers.get(CLIENT) ?? 'unknown',
    };
    const headers = new Headers(request.headers);
    for (const h of [NODE, ORIGIN, CLIENT, SETTLEMENT]) headers.delete(h);
    const response = await world.fetch(new Request(request, { headers }), via).finally(() => this.retire(opened, world));
    await this.schedule(world);
    return response;
  }

  async alarm(info?: { isRetry?: boolean }): Promise<void> {
    if (stoppedForRecovery(this.env)) return this.state.storage.setAlarm(Date.now() + RECOVERY_ALARM_MS);
    const opened = this.open();
    const world = await opened.catch((e: unknown) => (e instanceof NoWorld ? null : Promise.reject(e as Error)));
    if (!world) return;
    try {
      await world.work().finally(() => this.retire(opened, world));
    } catch (e) {
      const quick = !info?.isRetry && this.failedPasses < QUICK_RETRIES;
      const wait = RETRY_MS * 2 ** this.failedPasses++;
      const next = quick ? `the alarm runs the next one in ${wait / 1000} s` : "the runtime's retries take it from here";
      console.warn(`demo world: an adjudicator pass failed, and ${next}: ${hostsOnly(redact(e instanceof Error ? e.message : String(e), this.env))}`);
      if (!quick) throw e;
      const at = await this.state.storage.getAlarm();
      if (at === null || at > Date.now() + wait) {
        await this.state.storage.setAlarm(Date.now() + wait);
        if (!world.broken) world.telemetry.alarmSet();
      }
      if (!world.broken) this.flushLater(world);
      return;
    }
    this.failedPasses = 0;
    await this.schedule(world);
  }

  private retire(opened: Promise<PublicWorld>, world: PublicWorld): void {
    if (!world.broken || this.world !== opened) return;
    this.world = undefined;
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
  }
}

const SECURITY_TXT_PATH = '/.well-known/security.txt';
const FEEDBACK_NOTICES_PATH = '/v1/feedback/notices';

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return secured(await forward(request, env));
  },
};

async function forward(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.protocol === 'http:' && !isLocal(url.hostname)) return Response.redirect(`https://${url.host}${url.pathname}${url.search}`, request.method === 'GET' || request.method === 'HEAD' ? 301 : 308);
  if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === SECURITY_TXT_PATH) return Response.redirect(SECURITY_TXT_URL, 301);
  const headers = new Headers(request.headers);
  const settlement = settlementOf(env.SETTLEMENT);
  if (!settlement) return unconfigured(env.SETTLEMENT !== undefined);
  let name: string;
  try {
    name = worldName(settlement);
  } catch (e) {
    return undeployed(settlement, e as Error);
  }
  const client = clientKey(request.headers.get('cf-connecting-ip') ?? 'unknown');
  if (env.FLOOD && !(await admitted(env.FLOOD, client))) return flooded();
  const refused = emptySegment(url) ?? oversized(request, url.pathname);
  if (refused) return refused;
  if (env.FEEDBACK && (request.method === 'GET' || request.method === 'HEAD') && url.pathname === FEEDBACK_NOTICES_PATH) {
    const items = await new KvFeedbackStore(env.FEEDBACK).notices();
    return new Response(request.method === 'HEAD' ? null : JSON.stringify({ items }), { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  }
  headers.set(NODE, env.NODE_INDEX === '1' ? '1' : '0');
  headers.set(ORIGIN, url.origin);
  headers.set(CLIENT, client);
  headers.set(SETTLEMENT, settlement);
  headers.delete(DEPLOYED);
  const stub = env.WORLD.get(env.WORLD.idFromName(name));
  return stub.fetch(new Request(request, { headers }));
}
