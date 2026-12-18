import { getAddress, verifyMessage, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { createSellerAdapter, RECORD_LIMIT_BYTES, type SellerAdapterCore, type Stage } from '../../../examples/seller-adapter-core.ts';
import { checkBundle, type HostedSeller } from '../../hosted-sellers/src/bundle.ts';
import { told } from '../../../examples/voice.ts';
import { journalStore, TEST_CHAINS, type DurableObjectState } from '../../hosted-sellers/src/worker.ts';

export { TEST_CHAINS };

interface DurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

export interface Env {
  SELLER: DurableObjectNamespace;
  OPERATOR_URLS: string;
  SELLER_URL: string;
  HOLDBACK_KEY?: string;
  [name: string]: unknown;
}

export interface OwnBundle {
  owner: string;
  seller: unknown;
}

export const exportMessage = (host: string, time: number) => `crow own-seller export ${host} ${time}`;
export const proofRequestMessage = (host: string, time: number, nonce: string) => `crow own-seller proof ${host} ${time} ${nonce}`;
export const proofMessage = (host: string, nonce: string) => `crow own-seller worker ${host} ${nonce}`;
export const EXPORT_WINDOW_SEC = 300;
export const CROW_ZONES: readonly string[] = ['crow.direct', 'escrow.stream'];
const isCrowHost = (host: string) => CROW_ZONES.some((z) => host === z || host.endsWith(`.${z}`));

const RETRY_MS = 60_000;
const INBOX_POLL_MS = 15_000;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
const scriptJson = (v: unknown) => JSON.stringify(v, null, 2).replace(/</g, '\\u003c');

export const OBJECT_NAME = 'crow-own-seller';

export interface OwnSetup {
  seller: HostedSeller | undefined;
  owner: string | undefined;
  bundleError: string | undefined;
}

export function setupOf(raw: unknown): OwnSetup {
  const b = raw as OwnBundle;
  const owner = b !== null && typeof b === 'object' && typeof b.owner === 'string' && /^0x[0-9a-fA-F]{40}$/.test(b.owner) ? getAddress(b.owner) : undefined;
  try {
    if (b === null || typeof b !== 'object' || Array.isArray(b)) throw new Error('the bundle must be one JSON object: owner and seller');
    for (const k of Object.keys(b)) if (!['owner', 'seller'].includes(k)) throw new Error(`the bundle has a field the Worker does not take: ${String(k).slice(0, 40)}`);
    if (owner === undefined) throw new Error("owner must be the folder's address: 0x and 40 hex characters");
    return { seller: checkBundle(b.seller), owner, bundleError: undefined };
  } catch (e) {
    const bundleError = (e as Error).message;
    console.log(`The seller's bundle is refused: ${bundleError}`);
    return { seller: undefined, owner, bundleError };
  }
}

export function baseOf(sellerUrl: unknown): URL {
  let base: URL;
  try {
    base = new URL(String(sellerUrl));
  } catch {
    throw new Error('SELLER_URL is not an address: set it to https://<host>/, the address the party chose');
  }
  const local = base.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(base.hostname);
  if (base.protocol !== 'https:' && !local) throw new Error(`SELLER_URL is ${base.href}: a seller's Worker serves https only`);
  if (base.pathname !== '/' || base.search !== '' || base.hash !== '' || base.username !== '' || base.password !== '') throw new Error(`SELLER_URL is ${base.href}: the Worker serves the root of its own host, https://<host>/`);
  if (isCrowHost(base.hostname)) throw new Error(`SELLER_URL is ${base.href}: a party's own Worker never takes an address on Crow's zones`);
  return base;
}

export class OwnSellerObject {
  private core: Promise<SellerAdapterCore> | undefined;
  private failure: string | undefined;
  private retryAt = 0;
  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Env,
    private readonly setup: OwnSetup,
  ) {}

  private coreEnv(s: HostedSeller): Record<string, string | undefined> {
    const stray = Object.keys(this.env).find((k) => k.startsWith('HOLDBACK_') && k !== 'HOLDBACK_KEY');
    if (stray) throw new Error(`${stray} is set on this Worker; a seller's Worker signs for the pinned deployment only: remove it`);
    const out: Record<string, string | undefined> = { HOLDBACK_KEY: typeof this.env.HOLDBACK_KEY === 'string' ? this.env.HOLDBACK_KEY : undefined, HOLDBACK_OPERATORS: this.env.OPERATOR_URLS };
    for (const name of s.credentialVars) out[name] = typeof this.env[name] === 'string' ? (this.env[name] as string) : undefined;
    return out;
  }

  private open(s: HostedSeller): Promise<SellerAdapterCore> {
    if (!this.core && Date.now() < this.retryAt) return Promise.reject(new Error(this.failure ?? 'not started'));
    this.core ??= (async () => {
      const base = baseOf(this.env.SELLER_URL);
      const store = journalStore(this.state.storage, (line) => console.log(line));
      const core = await createSellerAdapter({ ...s.config, log: (line) => console.log(`${new Date().toISOString()} ${line}`) }, this.coreEnv(s), {
        readText: (name) => {
          if (!Object.hasOwn(s.files, name)) throw Object.assign(new Error(`the bundle holds no file ${name.slice(0, 80)}`), { code: 'ENOENT' });
          return s.files[name] as string;
        },
        loadJournal: () => store.load(),
        saveJournal: (journal) => store.save(journal),
        maxRecordBytes: RECORD_LIMIT_BYTES,
      });
      if (!TEST_CHAINS.includes(core.chainId)) {
        await core.close();
        throw new Error(`the operators serve chain ${core.chainId}; a seller's Worker signs on test networks only (${TEST_CHAINS.join(', ')})`);
      }
      core.announce(`serves POST ${base.origin}/quote; journal in its Durable Object`);
      if (core.card) await this.schedule(Date.now() + core.pollMs);
      this.failure = undefined;
      return core;
    })().catch((e: Error) => {
      this.core = undefined;
      this.failure = told(e);
      this.retryAt = Date.now() + RETRY_MS;
      console.log(`The seller did not start: ${this.failure}`);
      throw e;
    });
    return this.core;
  }

  private async schedule(at: number): Promise<void> {
    const set = await this.state.storage.getAlarm();
    if (set === null || set > at || set < Date.now() - 5000) await this.state.storage.setAlarm(at);
  }

  private card(s: HostedSeller, core: SellerAdapterCore): Record<string, unknown> {
    const base = baseOf(this.env.SELLER_URL).origin;
    return {
      type: 'crow-agent',
      name: s.card.name,
      ...(core.perDealKeys ? {} : { seller: core.address }),
      ...(core.card ? { intake: core.card.intake } : {}),
      offers: [{ id: s.card.item, ...(s.card.description === undefined ? {} : { description: s.card.description }), pricing: { kind: 'quoted', quote: `${base}/quote`, defaults: `${base}/defaults` } }],
      health: `${base}/health`,
      operatedBy: 'The seller runs this Worker on its own Cloudflare account. It reaches the operators over their public API, as any agent does.',
      configSha256: s.configSha256,
      testTokensOnly: true,
    };
  }

  private async ownerSigned(request: Request, message: (host: string, time: number) => string): Promise<boolean> {
    const time = Number(request.headers.get('x-crow-owner-time'));
    const signature = request.headers.get('x-crow-owner-signature') ?? '';
    if (this.setup.owner === undefined || !Number.isSafeInteger(time) || Math.abs(Date.now() / 1000 - time) > EXPORT_WINDOW_SEC || !/^0x[0-9a-fA-F]{130}$/.test(signature)) return false;
    try {
      return await verifyMessage({ address: this.setup.owner as Hex, message: message(new URL(request.url).host, time), signature: signature as Hex });
    } catch {
      return false;
    }
  }

  private async proof(request: Request): Promise<Response> {
    const nonce = request.headers.get('x-crow-proof-nonce') ?? '';
    if (!/^[0-9a-f]{64}$/.test(nonce) || !(await this.ownerSigned(request, (host, time) => proofRequestMessage(host, time, nonce)))) return json(401, { type: 'unauthorized', detail: "GET /proof takes a nonce and a signature of the owner's key: run setup.mjs check --published from the folder" });
    if (typeof this.env.HOLDBACK_KEY !== 'string' || !/^0x[0-9a-f]{64}$/.test(this.env.HOLDBACK_KEY)) return json(503, { type: 'unavailable', detail: 'this Worker has no signing key yet' });
    const account = privateKeyToAccount(this.env.HOLDBACK_KEY as Hex);
    return json(200, { address: account.address.toLowerCase(), signature: await account.signMessage({ message: proofMessage(new URL(request.url).host, nonce) }) });
  }

  private async export(request: Request): Promise<Response> {
    if (!(await this.ownerSigned(request, exportMessage))) return json(401, { type: 'unauthorized', detail: "GET /export takes a signature of the owner's key: run setup.mjs leave from the folder" });
    const journal = await journalStore(this.state.storage, () => undefined).load();
    return json(200, { type: 'crow-own-seller-export', host: new URL(request.url).host, exportedAt: new Date().toISOString(), journal: journal ?? { deals: {}, quotes: {} } });
  }

  async fetch(request: Request): Promise<Response> {
    const { seller } = this.setup;
    const path = new URL(request.url).pathname;
    const sub = path === '/' ? '' : path;
    if (sub === '/export' && request.method === 'GET') return this.export(request);
    if (sub === '/proof' && request.method === 'GET') return this.proof(request);
    if (!seller) return json(503, { type: 'unavailable', detail: 'this seller is not set up' });
    if (sub === '/health' && request.method === 'GET') {
      let core: SellerAdapterCore | undefined;
      try {
        core = await this.open(seller);
      } catch {
      }
      const stages: Partial<Record<Stage, number>> = {};
      const open = (core?.deals() ?? []).filter((d) => !['delivered', 'closed'].includes(d.stage));
      for (const d of open) stages[d.stage] = (stages[d.stage] ?? 0) + 1;
      if (core?.hasOpen()) await this.schedule(Date.now() + core.pollMs);
      return json(core ? 200 : 503, { status: core ? 'operational' : 'degraded', seller: seller.slug, configSha256: seller.configSha256, ...(core ? { open: open.length, stages, refused: core.refusals() } : { reason: 'the seller could not start; its log says why' }) });
    }
    let core: SellerAdapterCore;
    try {
      core = await this.open(seller);
    } catch {
      await this.schedule(Date.now() + RETRY_MS);
      return json(503, { type: 'seller_unavailable', detail: 'the seller cannot take requests now; try again in a minute' });
    }
    let response: Response;
    if (sub === '' && request.method === 'GET') {
      const card = this.card(seller, core);
      const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(seller.card.name)}</title></head>
<body>
<h1>${escapeHtml(seller.card.name)}</h1>
${seller.card.description === undefined ? '' : `<p>${escapeHtml(seller.card.description)}</p>\n`}<p>This seller prices each job by quote on Crow, with test tokens only. A buyer's agent follows <a href="https://crow.direct/buy.txt">https://crow.direct/buy.txt</a> with the quote and defaults addresses in the card below.</p>
<p>The seller runs this Worker on its own Cloudflare account. It reaches the operators over their public API, as any agent does.</p>
<script type="application/json" id="crow-agent">${scriptJson(card)}</script>
</body></html>
`;
      response = new Response(page, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
    } else if (sub === '/agent.json' && request.method === 'GET') {
      response = json(200, this.card(seller, core));
    } else if (sub === '/quote' && request.method === 'POST') {
      response = await this.quote(seller, core, request);
    } else {
      response = await core.handle(request, sub);
    }
    if (core.hasOpen() || core.card) await this.schedule(Date.now() + core.pollMs);
    return response;
  }

  private async quote(s: HostedSeller, core: SellerAdapterCore, request: Request): Promise<Response> {
    const limit = s.config.quoteRateLimit?.overall;
    if (!limit || limit.windowSec !== 86_400) return core.handle(request, '/quote');
    const now = new Date();
    const key = `offers:${now.toISOString().slice(0, 10)}`;
    const taken = (await this.state.storage.get<number>(key)) ?? 0;
    if (taken >= limit.requests) {
      const wait = Math.ceil((Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) - now.getTime()) / 1000);
      return new Response(JSON.stringify({ type: 'rate_limited', detail: `this seller makes at most ${limit.requests} offers a UTC day; try again in ${wait} s` }), { status: 429, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'retry-after': String(wait) } });
    }
    await this.state.storage.put({ [key]: taken + 1 });
    const response = await core.handle(request, '/quote');
    if (response.status !== 200 || response.headers.get('idempotent-replayed') === 'true') await this.state.storage.put({ [key]: Math.max(((await this.state.storage.get<number>(key)) ?? 1) - 1, 0) });
    return response;
  }

  async alarm(): Promise<void> {
    const { seller } = this.setup;
    if (!seller) return;
    let next: number | null;
    try {
      const core = await this.open(seller);
      core.wake();
      await core.idle();
      next = core.hasOpen() ? Date.now() + core.pollMs : core.card ? Date.now() + Math.max(core.pollMs, INBOX_POLL_MS) : null;
    } catch {
      next = Date.now() + RETRY_MS;
    }
    try {
      if (next !== null) await this.state.storage.setAlarm(next);
    } catch (e) {
      console.log(`The next alarm could not be set: ${(e as Error).message}. Any request sets it again.`);
    }
  }
}

export function workerFor(setup: OwnSetup) {
  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const exporting = ['/export', '/proof'].includes(new URL(request.url).pathname) && setup.owner !== undefined;
      if (!setup.seller && !exporting) return json(503, { type: 'unavailable', detail: 'this seller is not set up; its log says why' });
      let base: URL;
      try {
        base = baseOf(env.SELLER_URL);
      } catch (e) {
        console.log(`The seller's address is refused: ${(e as Error).message}`);
        return json(503, { type: 'unavailable', detail: 'this seller is not set up; its log says why' });
      }
      if (new URL(request.url).host !== base.host) return json(404, { type: 'not_found', detail: 'this Worker serves one address' });
      return env.SELLER.get(env.SELLER.idFromName(OBJECT_NAME)).fetch(request);
    },
  };
}
