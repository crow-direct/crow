import type { Address, Hex } from 'viem';
import HOME_PAGE from '../dist/pages/home.html';
import REQUEST_PAGE from '../dist/pages/request.html';
import { createApp, health, type App, type Env as AppEnv, type OpCode, type VaultMeta } from './app.ts';
import type { PendingRequest } from './codes.ts';
import type { StoredPayment } from './deal-payment.ts';
import type { Pending } from './owner.ts';
import type { IssuedToken, Registration, StoredPasskey } from './register.ts';
import type { MintRecord, Store } from './ramp.ts';
import VAULT_BUY from './vault-buy.mjs.txt';

interface DurableStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  list<T = unknown>(options: { prefix: string }): Promise<Map<string, T>>;
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
}

interface DurableState {
  storage: DurableStorage;
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;
}

interface DurableNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

export interface Env {
  RAMP: DurableNamespace;
  [key: string]: unknown;
}

const OBJECT_NAME = 'crow-approve-base-sepolia';
const CLIENT = 'x-crow-approve-client';

function strings(env: Env): AppEnv {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (typeof v === 'string') out[k] = v;
  return out;
}

export class Ramp {
  private readonly state: DurableState;
  private readonly env: Env;
  private app: Promise<App> | undefined;

  constructor(state: DurableState, env: Env) {
    this.state = state;
    this.env = env;
  }

  private open(): Promise<App> {
    this.app ??= this.state.blockConcurrencyWhile(async () => {
      const storage = this.state.storage;
      const mints = new Map<string, MintRecord>();
      for (const [k, v] of await storage.list<MintRecord>({ prefix: 'mint:' })) mints.set(k.slice(5), v);
      const store: Store = {
        get: (id) => mints.get(id),
        entries: () => [...mints.entries()],
        set(id, record) {
          mints.set(id, record);
          void storage.put(`mint:${id}`, record);
        },
      };
      const requests = [...(await storage.list<PendingRequest>({ prefix: 'req:' })).values()];
      const ops = [...(await storage.list<Pending>({ prefix: 'op:' }))].map(([k, v]): [Hex, Pending] => [k.slice(3) as Hex, v]);
      const codes = [...(await storage.list<OpCode>({ prefix: 'opcode:' }))].map(([k, v]): [string, OpCode] => [k.slice(7), v]);
      const regs = [...(await storage.list<Registration>({ prefix: 'owner-reg:' })).values()];
      const tokens = [...(await storage.list<IssuedToken>({ prefix: 'owner-token:' }))].map(([k, v]): [string, IssuedToken] => [k.slice(12), v]);
      const passkeys = [...(await storage.list<StoredPasskey>({ prefix: 'passkey:' }))].map(([k, v]): [string, StoredPasskey] => [k.slice(8), v]);
      const nonces = [...(await storage.list<number>({ prefix: 'prune-nonce:' }))].map(([k, v]): [string, number] => [k.slice(12), v]);
      const paid = [...(await storage.list<StoredPayment>({ prefix: 'payment:' }))].map(([k, v]): [string, StoredPayment] => [k.slice(8), v]);
      if (paid.length) await this.wakeIn(20_000);
      const metas = [...(await storage.list<VaultMeta>({ prefix: 'vault:' }))].map(([k, v]): [string, VaultMeta] => [k.slice(6), v]);
      return createApp({
        env: strings(this.env),
        store,
        vaultIndex: { initial: (await storage.get<Address[]>('vaults')) ?? [], save: (vaults) => void storage.put('vaults', vaults), scanned: (await storage.get<number>('vaults-scanned')) ?? -1, saveScanned: (block) => void storage.put('vaults-scanned', block) },
        requests: { initial: requests, save: (req) => void storage.put(`req:${req.code}`, req) },
        agentIndex: { initial: (await storage.get<Address[]>('agents')) ?? [], save: (agents) => void storage.put('agents', agents) },
        gasLog: { initial: (await storage.get<Record<string, number>>('gaslog')) ?? {}, save: (log) => void storage.put('gaslog', log) },
        pendingOps: { initial: ops, save: (hash, entry) => void (entry ? storage.put(`op:${hash}`, entry) : storage.delete(`op:${hash}`)) },
        payments: { initial: paid, save: (code, p) => {
          if (!p) return void storage.delete(`payment:${code}`);
          void storage.put(`payment:${code}`, p);
          void this.wakeIn(20_000);
        } },
        vaultMeta: { initial: metas, save: (vault, meta) => void storage.put(`vault:${vault}`, meta) },
        opCodes: { initial: codes, save: (hash, code) => void (code === null ? storage.delete(`opcode:${hash}`) : storage.put(`opcode:${hash}`, code)) },
        vaultBuy: VAULT_BUY,
        pages: { home: HOME_PAGE, request: REQUEST_PAGE },
        owners: { tokens, registrations: regs, passkeys, nonces, save: (key, value) => void (value ? storage.put(key, value) : storage.delete(key)) },
      });
    });
    this.app.catch(() => {
      this.app = undefined;
    });
    return this.app;
  }

  private async wakeIn(ms: number): Promise<void> {
    const set = await this.state.storage.getAlarm();
    if (set === null || set > Date.now() + ms) await this.state.storage.setAlarm(Date.now() + ms);
  }

  async fetch(request: Request): Promise<Response> {
    const handle = await this.open();
    return handle(request, request.headers.get(CLIENT) ?? 'unknown');
  }

  async alarm(): Promise<void> {
    const next = await this.open().then((app) => app.sendApproved()).catch((e: unknown) => {
      console.error(`crow-approve: approved payments not sent: ${e instanceof Error ? e.message : String(e)}`);
      return 60_000;
    });
    if (next !== null) await this.wakeIn(next);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'GET' && new URL(request.url).pathname === '/health') return health(strings(env));
    const headers = new Headers(request.headers);
    headers.set(CLIENT, request.headers.get('cf-connecting-ip') ?? 'unknown');
    try {
      return await env.RAMP.get(env.RAMP.idFromName(OBJECT_NAME)).fetch(new Request(request, { headers }));
    } catch (e) {
      console.error(`crow-approve: ${e instanceof Error ? e.message : String(e)}`);
      return new Response(JSON.stringify({ type: 'error', detail: "Crow's test service isn't available for a moment. Nothing was approved, moved or charged. Please try again in a minute." }), { status: 503, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
    }
  },
};
