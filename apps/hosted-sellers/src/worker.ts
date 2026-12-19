import { createSellerAdapter, RECORD_LIMIT_BYTES, type Journal, type SellerAdapterCore, type Stage } from '../../../examples/seller-adapter-core.ts';
import { checkBundle, type HostedBundle, type HostedSeller } from './bundle.ts';

export interface DurableObjectStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(entries: Record<string, unknown>): Promise<void>;
  delete(keys: string[]): Promise<number>;
  list<T = unknown>(options: { prefix: string }): Promise<Map<string, T>>;
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
}
export interface DurableObjectState {
  storage: DurableObjectStorage;
}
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

export const TEST_CHAINS: readonly number[] = [11_155_111, 31_337];
const DEAL = 'deal:';
const QUOTE = 'quote:';
const MANDATES = 'mandates';
const API_CHECK = 'api-check';
const INBOX = 'inbox:';
const PUT_MAX = 128;

export function journalStore(storage: DurableObjectStorage, log: (line: string) => void) {
  const written = new Map<string, string>();
  return {
    async load(): Promise<Journal | undefined> {
      const deals = await storage.list<Journal['deals'][string]>({ prefix: DEAL });
      const quotes = await storage.list<Journal['quotes'][string]>({ prefix: QUOTE });
      const inbox = await storage.list<NonNullable<Journal['inbox']>[string]>({ prefix: INBOX });
      const mandates = await storage.get<string[]>(MANDATES);
      const apiCheck = await storage.get<NonNullable<Journal['apiCheck']>>(API_CHECK);
      if (deals.size === 0 && quotes.size === 0 && inbox.size === 0 && mandates === undefined && apiCheck === undefined) return undefined;
      const journal: Journal = { deals: {}, quotes: {}, ...(mandates === undefined ? {} : { mandatesSeen: mandates }), ...(apiCheck === undefined ? {} : { apiCheck }), ...(inbox.size === 0 ? {} : { inbox: {} }) };
      if (apiCheck !== undefined) written.set(API_CHECK, JSON.stringify(apiCheck));
      for (const [k, d] of deals) {
        journal.deals[k.slice(DEAL.length)] = d;
        written.set(k, JSON.stringify(d));
      }
      for (const [k, q] of quotes) {
        journal.quotes[k.slice(QUOTE.length)] = q;
        written.set(k, JSON.stringify(q));
      }
      for (const [k, e] of inbox) {
        journal.inbox![k.slice(INBOX.length)] = e;
        written.set(k, JSON.stringify(e));
      }
      if (mandates !== undefined) written.set(MANDATES, JSON.stringify(mandates));
      return journal;
    },
    save(journal: Journal): void {
      const changed: Record<string, unknown> = {};
      const consider = (key: string, value: unknown) => {
        const text = JSON.stringify(value);
        if (written.get(key) === text) return;
        changed[key] = JSON.parse(text);
        written.set(key, text);
      };
      for (const [id, d] of Object.entries(journal.deals)) consider(`${DEAL}${id}`, d);
      for (const [k, q] of Object.entries(journal.quotes)) consider(`${QUOTE}${k}`, q);
      for (const [id, e] of Object.entries(journal.inbox ?? {})) consider(`${INBOX}${id}`, e);
      if (journal.mandatesSeen !== undefined) consider(MANDATES, journal.mandatesSeen);
      if (journal.apiCheck !== undefined) consider(API_CHECK, journal.apiCheck);
      const keys = Object.keys(changed);
      for (let i = 0; i < keys.length; i += PUT_MAX) {
        const part = Object.fromEntries(keys.slice(i, i + PUT_MAX).map((k) => [k, changed[k]]));
        void storage.put(part).catch((e: Error) => {
          for (const [k, v] of Object.entries(part)) if (written.get(k) === JSON.stringify(v)) written.delete(k);
          log(`The journal could not be stored, and is stored again with the next change: ${e.message}`);
        });
      }
      const dropped = [...written.keys()].filter((k) => k.startsWith(INBOX) && !Object.hasOwn(journal.inbox ?? {}, k.slice(INBOX.length)));
      for (const k of dropped) written.delete(k);
      for (let i = 0; i < dropped.length; i += PUT_MAX) void storage.delete(dropped.slice(i, i + PUT_MAX)).catch((e: Error) => log(`The journal could not drop old inbox entries: ${e.message}`));
    },
  };
}
const RETRY_MS = 60_000;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
const scriptJson = (v: unknown) => JSON.stringify(v, null, 2).replace(/</g, '\\u003c');

export const objectName = (slug: string) => `crow-hosted-seller-${slug}`;

export interface Setup {
  seller: HostedSeller | undefined;
  bundleError: string | undefined;
  under(path: string): string | undefined;
}

export function setupOf(bundle: HostedBundle): Setup {
  let seller: HostedSeller | undefined;
  let bundleError: string | undefined;
  try {
    seller = checkBundle(bundle);
  } catch (e) {
    bundleError = (e as Error).message;
    console.log(`The hosted seller's bundle is refused: ${bundleError}`);
  }
  const prefix = seller ? `/agents/${seller.slug}` : undefined;
  return { seller, bundleError, under: (path) => (prefix && (path === prefix || path.startsWith(`${prefix}/`)) ? path.slice(prefix.length) : undefined) };
}

export class HostedSellerObject {
  private core: Promise<SellerAdapterCore> | undefined;
  private failure: string | undefined;
  private retryAt = 0;
  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Env,
    private readonly setup: Setup,
  ) {}

  private coreEnv(s: HostedSeller): Record<string, string | undefined> {
    const stray = Object.keys(this.env).find((k) => k.startsWith('HOLDBACK_') && k !== 'HOLDBACK_KEY');
    if (stray) throw new Error(`${stray} is set on this Worker; a hosted seller signs for the pinned deployment only: remove it`);
    const out: Record<string, string | undefined> = { HOLDBACK_KEY: typeof this.env.HOLDBACK_KEY === 'string' ? this.env.HOLDBACK_KEY : undefined, HOLDBACK_OPERATORS: this.env.OPERATOR_URLS };
    for (const name of s.credentialVars) out[name] = typeof this.env[name] === 'string' ? (this.env[name] as string) : undefined;
    return out;
  }

  private open(s: HostedSeller): Promise<SellerAdapterCore> {
    if (!this.core && Date.now() < this.retryAt) return Promise.reject(new Error(this.failure ?? 'not started'));
    this.core ??= (async () => {
      const base = new URL(this.env.SELLER_URL);
      if (base.pathname.replace(/\/+$/, '') !== `/agents/${s.slug}`) throw new Error(`SELLER_URL is ${base.href}, and this seller's address is /agents/${s.slug}`);
      const local = base.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(base.hostname);
      if (!(base.protocol === 'https:' && base.host === 'crow.direct') && !local) throw new Error(`SELLER_URL is ${base.href}: a hosted seller lives at https://crow.direct/agents/${s.slug}`);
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
        throw new Error(`the operators serve chain ${core.chainId}; a hosted seller signs on test networks only (${TEST_CHAINS.join(', ')})`);
      }
      core.announce(`serves POST ${base.href.replace(/\/+$/, '')}/quote; journal in its Durable Object`);
      this.failure = undefined;
      return core;
    })().catch((e: Error) => {
      this.core = undefined;
      this.failure = e.message;
      this.retryAt = Date.now() + RETRY_MS;
      console.log(`The hosted seller ${s.slug} did not start: ${e.message}`);
      throw e;
    });
    return this.core;
  }

  private async schedule(at: number): Promise<void> {
    const set = await this.state.storage.getAlarm();
    if (set === null || set > at || set < Date.now() - 5000) await this.state.storage.setAlarm(at);
  }

  private async card(s: HostedSeller, core: SellerAdapterCore): Promise<Record<string, unknown>> {
    const base = this.env.SELLER_URL.replace(/\/+$/, '');
    return {
      type: 'crow-agent',
      name: s.card.name,
      ...(core.perDealKeys ? {} : { seller: core.address }),
      offers: [{ id: s.card.item, ...(s.card.description === undefined ? {} : { description: s.card.description }), pricing: { kind: 'quoted', quote: `${base}/quote`, defaults: `${base}/defaults` } }],
      health: `${base}/health`,
      operatedBy: 'Crow runs this seller for its company, and runs the operators and the demo adjudicators too. The seller reaches the operators over their public API, as any agent does.',
      configSha256: s.configSha256,
      testTokensOnly: true,
    };
  }

  async fetch(request: Request): Promise<Response> {
    const { seller, under } = this.setup;
    if (!seller) return json(503, { type: 'unavailable', detail: 'this seller is not set up' });
    const sub = under(new URL(request.url).pathname);
    if (sub === undefined) return json(404, { type: 'not_found', detail: 'this Worker serves one seller' });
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
    if ((sub === '' || sub === '/') && request.method === 'GET') {
      const card = await this.card(seller, core);
      const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(seller.card.name)}</title></head>
<body>
<h1>${escapeHtml(seller.card.name)}</h1>
${seller.card.description === undefined ? '' : `<p>${escapeHtml(seller.card.description)}</p>\n`}<p>This seller prices each job by quote on Crow, with test tokens only. A buyer's agent follows <a href="https://crow.direct/buy.txt">https://crow.direct/buy.txt</a> with the quote and defaults addresses in the card below.</p>
<p>Crow runs this seller for its company, and runs the operators and the demo adjudicators too. The seller reaches the operators over their public API, as any agent does.</p>
<script type="application/json" id="crow-agent">${scriptJson(card)}</script>
</body></html>
`;
      response = new Response(page, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
    } else if (sub === '/agent.json' && request.method === 'GET') {
      response = json(200, await this.card(seller, core));
    } else {
      response = await core.handle(request, sub);
    }
    if (core.hasOpen()) await this.schedule(Date.now() + core.pollMs);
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
      next = core.hasOpen() ? Date.now() + core.pollMs : null;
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

export function workerFor(setup: Setup) {
  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const { seller, under } = setup;
      if (!seller) return json(503, { type: 'unavailable', detail: 'this seller is not set up; its log says why' });
      if (under(new URL(request.url).pathname) === undefined) return json(404, { type: 'not_found', detail: `this Worker serves /agents/${seller.slug} only` });
      return env.SELLER.get(env.SELLER.idFromName(objectName(seller.slug))).fetch(request);
    },
  };
}
