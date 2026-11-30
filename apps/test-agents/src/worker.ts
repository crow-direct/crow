import { SEPOLIA } from '../../../examples/deployments.ts';
// @ts-expect-error -- plain ESM module without type declarations
import { buildInfo, buildResponse, isBuildRead } from '../../site/build-info.js';
import { knownPins, type Pin } from '../../../examples/verify.ts';
import { prefixed, TestBuyer } from './buyer.ts';
import { SEED_VAR } from './keys.ts';
import { TestSeller, type Storage } from './seller.ts';
import { secured, toHttps } from './headers.ts';

interface DurableObjectStorage extends Storage {
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
}
interface DurableObjectState {
  storage: DurableObjectStorage;
}
interface DurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

export interface Env {
  AGENTS: DurableObjectNamespace;
  OPERATOR_URLS: string;
  OPERATOR_ALIASES?: string;
  SELLER_URL: string;
  BUYER_URL?: string;
  TEST_AGENTS_SEED?: string;
  BUILD_COMMIT?: string;
  CF_VERSION_METADATA?: { id?: string; timestamp?: string };
}

const BUILD_PATHS = ['/agents/test-seller/version.json', '/agents/test-buyer/version.json'];

const OBJECT_NAME = `crow-test-agents-sepolia-${(SEPOLIA?.rules ?? 'unpinned').toLowerCase()}`;
const CLIENT = 'x-crow-test-agents-client';
const SEPOLIA_CHAIN_ID = 11155111;

export class Agents {
  private seller: TestSeller | undefined;
  private buyer: TestBuyer | undefined;
  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Env,
  ) {}

  private config(): { seed: string; pin: Pin; operators: string[] } {
    const seed = this.env.TEST_AGENTS_SEED;
    if (!seed || !/^0x[0-9a-fA-F]{64}$/.test(seed)) throw new Error(`${SEED_VAR} is not set: it is a Worker secret (apps/test-agents/scripts/seed.mjs)`);
    const pin = knownPins().find((p) => p.domain.chainId === SEPOLIA_CHAIN_ID);
    if (!pin) throw new Error('examples/deployments.ts pins no Sepolia deployment');
    const operators = this.env.OPERATOR_URLS.split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
    return { seed, pin, operators };
  }

  private open(): TestSeller {
    if (this.seller) return this.seller;
    const { seed, pin, operators } = this.config();
    const aliases = (this.env.OPERATOR_ALIASES ?? '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
    this.seller = new TestSeller({ storage: this.state.storage, operators, aliases, seed, pin, base: this.env.SELLER_URL });
    return this.seller;
  }

  private openBuyer(): TestBuyer | undefined {
    if (this.buyer || !this.env.BUYER_URL) return this.buyer;
    const { seed, pin, operators } = this.config();
    this.buyer = new TestBuyer({ storage: prefixed(this.state.storage, 'buyer:'), operators, seed, pin, base: this.env.BUYER_URL });
    return this.buyer;
  }

  private forBuyer(request: Request): boolean {
    if (!this.env.BUYER_URL) return false;
    const base = new URL(this.env.BUYER_URL).pathname.replace(/\/+$/, '');
    const path = new URL(request.url).pathname;
    return path === base || path.startsWith(`${base}/`);
  }

  private async schedule(next: number | null): Promise<void> {
    if (next === null) return;
    const at = await this.state.storage.getAlarm();
    if (at === null || at > next || at < Date.now() - 5000) await this.state.storage.setAlarm(next);
  }

  async fetch(request: Request): Promise<Response> {
    const seller = this.open();
    const buyer = this.openBuyer();
    const client = request.headers.get(CLIENT) ?? 'unknown';
    const response = buyer && this.forBuyer(request) ? await buyer.fetch(request, client) : await seller.fetch(request, client);
    if ((await seller.hasOpen()) || (buyer && (await buyer.hasOpen()))) await this.schedule(Date.now() + 500);
    return response;
  }

  async alarm(): Promise<void> {
    const runs = await Promise.allSettled([this.open().work(), this.openBuyer()?.work() ?? Promise.resolve(null)]);
    const next = runs.map((r) => (r.status === 'fulfilled' ? r.value : Date.now() + 5000)).filter((x): x is number => x !== null);
    await this.schedule(next.length ? Math.min(...next) : null);
  }
}

const FORWARDED = 'escrow.stream';
const CANONICAL = 'https://crow.direct';

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return secured(
      await route(request, env).catch((e: unknown) => {
        console.error(`crow-test-agents: ${e instanceof Error ? e.message : String(e)}`);
        return new Response(JSON.stringify({ error: 'internal error' }), { status: 500, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*' } });
      }),
    );
  },
};

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const insecure = toHttps(request);
  if (insecure) return insecure;
  if (url.hostname === FORWARDED) return Response.redirect(`${CANONICAL}${url.pathname}${url.search}`, 308);
  if (BUILD_PATHS.some((p) => isBuildRead(request, p))) return buildResponse(buildInfo({ worker: 'crow-test-agents', commit: env.BUILD_COMMIT, metadata: env.CF_VERSION_METADATA }), request.method);
  const headers = new Headers(request.headers);
  headers.set(CLIENT, request.headers.get('cf-connecting-ip') ?? 'unknown');
  return env.AGENTS.get(env.AGENTS.idFromName(OBJECT_NAME)).fetch(new Request(request, { headers }));
}
