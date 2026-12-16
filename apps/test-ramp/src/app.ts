import { formatEther, type Address, type Hex } from 'viem';
import { agentsTxt } from './agents.ts';
import { connectChain } from './chain.ts';
import { LookupLimiter, normalizeCode, RateLimit, RequestBook, showCode, visitorOf, type PendingRequest } from './codes.ts';
import { envGuards, RAMP_CHAIN_IDS } from './guards.ts';
import { friendly } from './messages.ts';
import { baseUnitsToUsd, BASE_UNITS_PER_CENT } from './money.ts';
import { connectOwner, SentUnknown, type Action, type AgentVault, type Pending } from './owner.ts';
import { PINNED_ALLOW_LIST, PINNED_CHAIN, PINNED_MODULE, PINNED_FACTORY, PINNED_FACTORY_CHECKED_AT, PINNED_TOKEN } from './pins.ts';
import { fulfil, markRefunded, refundable, startCheckout, type MintRecord, type RampDeps, type Store } from './ramp.ts';
import { cleanLabel } from './labels.ts';
import { homeAt, type Pages } from './pages.ts';
import { keyForSetup, OwnerRegistry, registerRoutes, type RegisterStore } from './register.ts';
import { Approvals, type DealRef } from './approvals.ts';
import { nextSendMs, readPayment, sendRelay, settledAsApproved, stateWithout, type DealPayment, type PaymentState, type StoredPayment } from './deal-payment.ts';
import { checkLink, checkRequest, knownSellers, type CheckedLink } from './request.ts';
import { FundGate, gateCheckout, UNSIGNED_FUND } from './fund-gate.ts';
import { completedSession, createCheckoutSession, refund, verifyWebhook } from './stripe.ts';
import { b64urlToBytes } from './webauthn.ts';

export type Env = Readonly<Record<string, string | undefined>>;

export interface AppInput {
  pages: Pages;
  env: Env;
  store: Store;
  vaultIndex: { initial: Address[]; save(vaults: Address[]): void; scanned?: number; saveScanned?(block: number): void };
  requests: { initial: PendingRequest[]; save(req: PendingRequest): void };
  agentIndex?: { initial: Address[]; save(agents: Address[]): void };
  gasLog?: { initial: Record<string, number>; save(log: Record<string, number>): void };
  pendingOps?: { initial: Array<[Hex, Pending]>; save(hash: Hex, entry: Pending | null): void };
  opCodes?: { initial: Array<[string, OpCode]>; save(hash: string, code: OpCode | null): void };
  payments?: { initial: Array<[string, StoredPayment]>; save(code: string, payment: StoredPayment | null): void };
  vaultMeta?: { initial: Array<[string, VaultMeta]>; save(vault: string, meta: VaultMeta): void };
  vaultBuy?: string;
  owners?: RegisterStore;
}

export type Handler = (req: Request, client: string) => Promise<Response>;
export type App = Handler & { sendApproved(): Promise<number | null> };

const HOST = /^[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

const HASH = /^0x[0-9a-f]{64}$/;
const DEAL_ACTIONS = new Set(['pay-rejected', 'split']);


const CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'";

const NO_STORE = { 'cache-control': 'no-store' };

function text(page: string): Response {
  return new Response(page, { headers: { 'content-type': 'text/plain; charset=utf-8', ...NO_STORE } });
}

function html(page: string): Response {
  return new Response(page, { headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': CSP, 'referrer-policy': 'no-referrer', ...NO_STORE } });
}

function send(code: number, json: unknown): Response {
  return new Response(JSON.stringify(json), { status: code, headers: { 'content-type': 'application/json', ...NO_STORE } });
}

export const HEALTH_SECRETS = ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'RAMP_GAS_KEY'] as const;

async function rpcAnswer(url: string | undefined, fetchImpl: typeof fetch): Promise<'answers' | 'wrong chain' | 'no answer' | 'not set'> {
  if (!url) return 'not set';
  try {
    const r = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }), signal: AbortSignal.timeout(5000) });
    return RAMP_CHAIN_IDS.has(Number(((await r.json()) as { result?: unknown }).result)) ? 'answers' : 'wrong chain';
  } catch {
    return 'no answer';
  }
}

export async function health(env: Env, fetchImpl: typeof fetch = fetch): Promise<Response> {
  const rpc = await rpcAnswer(env['RAMP_RPC_URL'], fetchImpl);
  const missing = HEALTH_SECRETS.filter((name) => !env[name]);
  const reasons = [
    ...(rpc === 'answers' ? [] : [`the RPC ${rpc === 'not set' ? 'is not set' : rpc === 'wrong chain' ? 'serves a chain other than Base Sepolia' : 'does not answer'}`]),
    ...(missing.length ? [`${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not set`] : []),
  ];
  return send(200, {
    status: reasons.length ? 'degraded' : 'operational',
    commit: env['BUILD_COMMIT'] ?? null,
    rpc,
    secrets: Object.fromEntries(HEALTH_SECRETS.map((name) => [name, env[name] ? 'present' : 'missing'])),
    ...(reasons.length ? { reason: reasons.join('; ') } : {}),
  });
}

function str(v: unknown, name: string): string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 20_000) throw new RangeError(`${name} is missing`);
  return v;
}

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const SELLERS_FRESH_MS = 10 * 60_000;
const CODE_LIFE_MS = 15 * 60_000;

export interface OpCode {
  code: string;
  also?: string[];
  expires: number;
  passkey?: string;
}

export interface VaultMeta {
  name?: string;
  by?: string;
}

async function loadKnownSellers(cards: string | undefined, discovery: string | undefined): Promise<void> {
  const next = new Map<string, { seller: string; adjudicators: string }>();
  const get = async (url: string): Promise<any> => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const r = await fetch(url, { signal: AbortSignal.timeout(4000), redirect: 'error' });
    if (!r.ok) throw new Error(`${r.status}`);
    return r.json();
  };
  try {
    const sources = (discovery ?? '').split(',').map((u) => u.trim()).filter(Boolean);
    if (!cards || sources.length === 0) return;
    const sets = await Promise.all(sources.map(async (url) => {
      const found = (await get(url))?.demo?.adjudicators;
      const role = (r: string): string => String(found?.find?.((x: { role?: string }) => x.role === r)?.address ?? '').toLowerCase();
      return [role('primary'), role('fallback'), role('appeal')];
    }));
    const adj = sets[0]!;
    if (!adj.every((x) => ADDR.test(x)) || sets.some((set) => set.join() !== adj.join())) return;
    const hosts = sources.map((u) => new URL(u).host).join(' and ');
    for (const url of cards.split(',').map((u) => u.trim()).filter(Boolean)) {
      const card = await get(url).catch(() => null);
      if (card?.type !== 'crow-agent' || typeof card.seller !== 'string' || !ADDR.test(card.seller) || typeof card.name !== 'string') continue;
      const name = card.name.replace(/[^\x20-\x7e]/g, '').slice(0, 40);
      next.set([card.seller.toLowerCase(), ...adj].join(','), { seller: `${name} (checked against ${new URL(url).host})`, adjudicators: `the judges who decide disputes that ${hosts} name` });
    }
  } catch {
    next.clear();
  } finally {
    knownSellers.clear();
    for (const [k, v] of next) knownSellers.set(k, v);
  }
}

export async function createApp(input: AppInput): Promise<App> {
  const env = input.env;
  envGuards(env);
  const factory = (env['RAMP_FACTORY'] as Address | undefined) ?? PINNED_FACTORY;
  const token = (env['RAMP_TOKEN'] as Address | undefined) ?? PINNED_TOKEN;
  const stripeKey = env['STRIPE_SECRET_KEY']!;
  const chain = await connectChain({ rpcUrl: env['RAMP_RPC_URL']!, gasKey: (env['RAMP_MINT_KEY'] ?? env['RAMP_GAS_KEY']) as Hex, factory, token, ...(env['RAMP_FACTORY'] ? {} : { pinnedChain: PINNED_CHAIN }) });
  const owner = await connectOwner({
    rpcUrl: env['RAMP_RPC_URL']!,
    gasKey: env['RAMP_GAS_KEY'] as Hex,
    vaultFactory: factory,
    ...(env['RAMP_MODULE'] ? { module: env['RAMP_MODULE'] as Address } : env['RAMP_FACTORY'] ? {} : { module: PINNED_MODULE }),
    ...(env['RAMP_ALLOW_LIST'] ? { allowList: env['RAMP_ALLOW_LIST'] as Address } : env['RAMP_FACTORY'] ? {} : { allowList: PINNED_ALLOW_LIST }),
    token,
    topUpWei: BigInt(env['RAMP_ACCOUNT_TOPUP_WEI'] ?? '3000000000000000'),
    hourlyCapWei: BigInt(env['RAMP_HOURLY_CAP_WEI'] ?? '50000000000000000'),
    vaultIndex: input.vaultIndex,
    ...(input.agentIndex ? { agentIndex: input.agentIndex } : {}),
    ...(input.gasLog ? { gasLog: input.gasLog } : {}),
    ...(input.pendingOps ? { pendingOps: input.pendingOps } : {}),
    factoryFromBlock: BigInt(env['RAMP_FACTORY_FROM_BLOCK'] ?? (env['RAMP_FACTORY'] ? '0' : String(Math.max(0, PINNED_FACTORY_CHECKED_AT - 5000)))),
  });
  const vaultBuy = input.vaultBuy;
  const vaultBuySha = vaultBuy ? [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(vaultBuy)))].map((b) => b.toString(16).padStart(2, '0')).join('') : undefined;
  const paymentModule = env['RAMP_MODULE'] ?? (env['RAMP_FACTORY'] ? undefined : PINNED_MODULE);
  const metaStore = input.vaultMeta;
  const vaultMeta = new Map<string, VaultMeta>(metaStore?.initial ?? []);
  let sellersAt = 0;
  const freshSellers = async (): Promise<void> => {
    if (Date.now() - sellersAt < SELLERS_FRESH_MS) return;
    sellersAt = Date.now();
    await loadKnownSellers(env['RAMP_SELLER_CARDS'], env['RAMP_DISCOVERY']);
  };
  await freshSellers();
  const explorer = env['RAMP_EXPLORER_TX'] ?? 'https://sepolia.basescan.org/tx/';
  const fixedOrigin = env['RAMP_ORIGIN'];
  const store = input.store;
  const book = new RequestBook(undefined, input.requests);
  const limiter = new LookupLimiter();
  const crowVaults = (env['RAMP_CROW_VAULTS'] ?? '').split(',').map((v) => v.trim()).filter(Boolean);
  if (crowVaults.some((v) => !ADDRESS.test(v))) throw new Error('refusing to start: RAMP_CROW_VAULTS lists Crow\'s own vaults, comma-separated addresses');
  if (crowVaults.length === 0) console.warn(new Date().toISOString(), 'RAMP_CROW_VAULTS is empty: Crow\'s own vaults share the register-link and passkey caps with every other vault');
  const registry = new OwnerRegistry(input.owners, undefined, crowVaults);
  const fundGate = new FundGate({ registry, isVault: (vault) => chain.isFundableVault(vault), principalOf: (vault) => owner.principalOf(vault) });
  const checkoutGate = (input: Record<string, unknown>, origin: string): Promise<string | null> => gateCheckout(fundGate, book, input, origin);
  const ownerLabel = async (credentialId: unknown, vault: string): Promise<string | undefined> => {
    const k = registry.known(credentialId);
    if (!k?.label || !ADDRESS.test(vault)) return undefined;
    const principal = await owner.principalOf(vault as Address).catch(() => null);
    return principal?.toLowerCase() === k.wallet.toLowerCase() ? k.label : undefined;
  };
  const fundAfter = new Map<string, string>();
  const ownerRoutes = registerRoutes({ registry, walletOf: (key) => owner.walletOf(key), holdsBudget: (vault, agent) => owner.holdsBudget(vault, agent) });
  const opCode = new Map<string, OpCode>(input.opCodes?.initial ?? []);
  const setCode = (hash: string, code: string | null, passkey?: string): void => {
    const now = Date.now();
    for (const [h, c] of opCode) if (c.expires < now && h !== hash) { opCode.delete(h); input.opCodes?.save(h, null); }
    const was = opCode.get(hash);
    const also = was && code !== null ? [was.code, ...(was.also ?? [])].filter((c) => c !== code) : [];
    const entry = code === null ? null : { code, ...(also.length ? { also } : {}), expires: now + CODE_LIFE_MS, ...(passkey ? { passkey } : {}) };
    if (entry) opCode.set(hash, entry);
    else opCode.delete(hash);
    input.opCodes?.save(hash, entry);
  };
  const preparedBy = (c: OpCode, code: string): boolean => c.code === code || (c.also ?? []).includes(code);
  const dropCode = (hash: string, code: string): void => {
    const left = [opCode.get(hash)!.code, ...(opCode.get(hash)!.also ?? [])].filter((c) => c !== code);
    if (left.length === 0) owner.forget(hash as Hex);
    setCode(hash, null);
    for (const c of left) setCode(hash, c);
  };
  const keepCodes = (): void => {
    if (opCode.size > 5_000) for (const k of [...opCode.keys()].slice(0, opCode.size - 5_000)) setCode(k, null);
  };
  const costly = new RateLimit(30, 10 * 60_000);
  const reads = new RateLimit(240, 10 * 60_000);
  const COSTLY = new Set(['/r/prepare', '/r/prepare-action', '/demo/submit', '/requests', '/checkout', '/owner/tokens', '/owner/challenge', '/owner/register', '/owner/claim', '/owner/passkeys/prune', '/fund/challenge']);
  const deps: RampDeps = {
    chain,
    store,
    openCheckout: ({ vault, cents, back, origin }) =>
      createCheckoutSession(fetch, stripeKey, {
        vault,
        cents,
        successUrl: back === 'funded' ? `${origin}/funded?session={CHECKOUT_SESSION_ID}` : `${origin}/${back}?session={CHECKOUT_SESSION_ID}`,
        cancelUrl: back === 'funded' ? `${origin}/?vault=${vault}` : `${origin}/${back}?resume=1`,
        methods: (env['RAMP_PAYMENT_METHODS'] ?? '').split(',').map((m) => m.trim()).filter((m) => /^[a-z_]+$/.test(m)),
      }),
  };

  const operators = (env['RAMP_DISCOVERY'] ?? '').split(',').map((u) => u.trim()).filter(Boolean).map((u) => new URL(u).origin);
  const approvals = new Approvals(input.payments);
  const relayedAt = new Map<string, number>();
  const ended = new Set<string>();
  const readDeal = async (c: CheckedLink, asker: string): Promise<DealPayment> => {
    if (!paymentModule) throw new RangeError('This server cannot read purchases, so it cannot approve this.');
    const { chainId, rules } = await owner.rules();
    const found = await readPayment(c.ask!, {
      domain: { name: 'Holdback', version: '0.9', chainId, verifyingContract: rules.toLowerCase() as Hex }, module: paymentModule as Address, token,
      open: (vault, deal) => owner.open(vault, deal), deal: (vault, deal) => owner.deal(vault, deal), signsFor: (vault, who, grant) => owner.signsFor(vault, who, grant),
    });
    if (found.agent.toLowerCase() !== asker.toLowerCase()) throw new RangeError('This request was not signed by the agent that bought this. Nothing can be paid here.');
    return found;
  };
  const dealOf = (found: PendingRequest): DealRef | undefined => {
    const q = new URLSearchParams(found.query);
    const [vault, deal] = [q.get('vault') ?? '', (q.get('deal') ?? '').toLowerCase()];
    return DEAL_ACTIONS.has(q.get('action') ?? '') && ADDRESS.test(vault) && HASH.test(deal) ? { vault: vault as Address, deal: deal as Hex } : undefined;
  };
  const paymentNow = async (code: string, sent?: Promise<unknown>[]): Promise<PaymentState | 'live' | null> => {
    const found = book.get(code);
    const ask = approvals.get(code) ?? (found ? dealOf(found) : undefined);
    if (!ask) return null;
    const now = await owner.deal(ask.vault, ask.deal);
    const asked = approvals.get(code);
    if (!asked) return stateWithout(now);
    const agentLive = await owner.signsFor(asked.vault, asked.agent, BigInt(asked.grant));
    const p = approvals.get(code);
    if (p?.op !== asked.op) return paymentNow(code, sent);
    const state = approvals.see(code, now, agentLive);
    if (state === 'settled') return (await settledAsApproved(p, operators)) ? 'paid' : 'settled';
    if (['sending', 'waiting'].includes(state) && now.approval.toLowerCase() === p.digest.toLowerCase() && approvals.wanted(code, p.op) && Date.now() - (relayedAt.get(code) ?? 0) > 20_000) {
      relayedAt.set(code, Date.now());
      const stillWanted = function* (): Generator<string> {
        for (const api of operators) {
          if (!approvals.wanted(code, p.op)) return;
          yield api;
        }
      };
      const sending = sendRelay(p.relay, stillWanted(), `owner-${p.digest.slice(2, 42)}-${Math.floor(Date.now() / 20_000)}`).catch(() => false);
      if (sent) sent.push(sending);
      else void sending;
    }
    return state;
  };
  const sendApproved = async (): Promise<number | null> => {
    const open = approvals.open();
    for (let i = 0; i < open.length; i += 10) {
      const sent: Promise<unknown>[] = [];
      await Promise.all(open.slice(i, i + 10).map(async ([code]) => {
        if (['paid', 'returned', 'settled', 'finished'].includes((await paymentNow(code, sent).catch(() => null)) ?? '')) ended.add(code);
      }));
      await Promise.all(sent);
    }
    const due = approvals.open().filter(([code]) => !ended.has(code)).map(([, p]) => nextSendMs(p.approvedAt));
    return due.length ? Math.min(...due) : null;
  };
  const lookUp = (given: string, client: string): PendingRequest | null => {
    const found = book.get(given);
    if (found && approvals.get(found.code)) return found;
    limiter.check(visitorOf(client));
    if (!found) limiter.miss(visitorOf(client));
    return found;
  };
  const codeFor = (given: unknown, client: string): PendingRequest => {
    const found = lookUp(str(given, 'code'), client);
    if (!found) throw new RangeError("This sentence is not known. Check it against your agent's message, or ask your agent for a new one.");
    return found;
  };

  const originOf = (req: Request): string => {
    if (fixedOrigin) return fixedOrigin;
    const url = new URL(req.url);
    const host = (req.headers.get('x-forwarded-host') ?? url.host).split(',')[0]!.trim();
    const proto = (req.headers.get('x-forwarded-proto') ?? url.protocol.replace(':', '')).split(',')[0]!.trim();
    if (!HOST.test(host) || (proto !== 'http' && proto !== 'https')) return url.origin;
    return `${proto}://${host}`;
  };

  const status = (record: MintRecord): Record<string, string> => {
    const out: Record<string, string> = { state: record.state, usd: baseUnitsToUsd(BigInt(record.baseUnits)), vault: record.vault };
    if (record.state === 'minted') out['receipt'] = `${explorer}${record.tx}`;
    if (record.state === 'failed') out['error'] = record.error;
    return out;
  };

  function queryFrom(input: Record<string, unknown>, who: string): { query: string; code?: string } {
    if (typeof input['code'] === 'string' && input['code']) {
      const req = book.usable(codeFor(input['code'], who).code);
      return { query: req.query, code: req.code };
    }
    return { query: str(input['query'], 'query') };
  }

  const handle = async (req: Request, client: string): Promise<Response> => {
    try {
      const origin = originOf(req);
      const url = new URL(req.url);
      const path = url.pathname;
      if (req.method === 'POST' && (COSTLY.has(path) || /^\/agent\/0x[0-9a-fA-F]{40}\/gas$/.test(path))) costly.take(visitorOf(client));
      const routed = await ownerRoutes(req, client, origin);
      if (routed) return routed;
      if (req.method === 'GET' && (path === '/agents.txt' || path === '/llms.txt')) return text(agentsTxt(origin, vaultBuySha));
      if (req.method === 'GET' && path === '/r' && url.search === '') return Response.redirect(`${origin}/`, 302);
      if (req.method === 'GET' && (path === '/r' || path === '/a' || path === '/a/' || /^\/a\/[a-z-]{7,60}$/.test(path))) return html(input.pages.request);
      if (req.method === 'POST' && path === '/requests') {
        const input = JSON.parse(await req.text()) as Record<string, unknown>;
        const query = str(input['query'], 'query');
        const agent = str(input['agent'], 'agent');
        if (!ADDRESS.test(agent)) throw new RangeError('agent must be your address: 0x followed by 40 hexadecimal characters.');
        const c = checkLink(new URLSearchParams(query));
        if (c.action === 'setup' && c.request!.agent.toLowerCase() !== agent.toLowerCase()) throw new RangeError('A setup request must name your own address as agent=.');
        if (c.action !== 'setup' && !(await owner.holdsBudget(c.vault!, agent as Address))) throw new RangeError('You hold no budget in that vault, so you cannot request changes to it.');
        if (c.ask) await readDeal(c, agent);
        const opened = await book.open({ query, agent: agent as Address, expiresAt: Number(input['expiresAt']), signature: str(input['signature'], 'signature') as Hex });
        return send(201, { sentence: showCode(opened.code), url: `${origin}/a/${opened.code}`, typeAt: `${origin}/a`, expiresAt: opened.expiresAt, ...(c.action === 'setup' ? { vaultName: c.request!.vaultName } : {}), ...(c.warnings.length ? { warnings: c.warnings } : {}) });
      }
      const rq = req.method === 'GET' && path.match(/^\/requests\/([a-z-]{7,60})$/);
      if (rq) {
        const found = lookUp(rq[1]!, client);
        return found ? send(200, { state: found.state, expiresAt: found.expiresAt, ...(found.approvedAt ? { approvedAt: found.approvedAt } : {}), ...(found.passkey ? { passkey: found.passkey } : {}) }) : send(404, { type: 'not_found' });
      }
      const cx = req.method === 'POST' && path.match(/^\/a\/([a-z-]{7,60})\/cancel$/);
      if (cx) {
        const found = lookUp(cx[1]!, client);
        if (!found) return send(404, { type: 'not_found' });
        book.mark(found.code, 'cancelled');
        for (const [h, c] of opCode) if (preparedBy(c, found.code)) dropCode(h, found.code);
        const ask = dealOf(found);
        if (!ask) return send(200, { state: found.state });
        const now = await owner.deal(ask.vault, ask.deal).then(stateWithout, () => 'unknown' as const);
        return send(200, { state: found.state, deal: approvals.mayStand(ask) && now === 'taken-back' ? 'live' : now });
      }
      if (req.method === 'POST' && path === '/r/check') {
        const input = JSON.parse(await req.text()) as Record<string, unknown>;
        const earlier = typeof input['code'] === 'string' ? book.get(input['code']) : null;
        const approved = earlier ? approvals.get(earlier.code) : undefined;
        if (earlier && approved) {
          reads.take(visitorOf(client));
          return send(200, { action: approved.view.kind === 'pay' ? 'pay-rejected' : 'split', passkey: true, summary: [], warnings: [], vault: approved.vault, payment: approved.view, state: await paymentNow(earlier.code) });
        }
        const src = queryFrom(input, client);
        await freshSellers();
        const checked = checkLink(new URLSearchParams(src.query));
        if (checked.ask) {
          if (!src.code) throw new RangeError("This link works only with your agent's five-word code. Ask your agent for a new one.");
          reads.take(visitorOf(client));
          checked.payment = (await readDeal(checked, book.get(src.code)!.agent)).view;
          delete checked.ask;
        }
        const ownerPasskey = checked.action === 'fund' && (await fundGate.ownerOf(checked.vault!)) !== null;
        if (ownerPasskey && !src.code) throw new RangeError(UNSIGNED_FUND);
        if (!src.code) return send(200, checked);
        const found = book.get(src.code)!;
        return send(200, { ...checked, ...(ownerPasskey ? { ownerPasskey: true } : {}), handshake: { sentence: showCode(found.code), agent: found.agent, expiresAt: found.expiresAt } });
      }
      if (req.method === 'POST' && path === '/fund/challenge') {
        const input = JSON.parse(await req.text()) as Record<string, unknown>;
        const src = queryFrom({ code: input['code'] }, client);
        const c = checkLink(new URLSearchParams(src.query));
        if (c.action !== 'fund' || (await fundGate.ownerOf(c.vault!)) === null) throw new RangeError('This link needs no passkey.');
        return send(200, { challenge: fundGate.challenge(src.code!) });
      }
      if (req.method === 'POST' && path === '/r/payment') {
        const input = JSON.parse(await req.text()) as Record<string, unknown>;
        reads.take(visitorOf(client));
        const state = await paymentNow(codeFor(input['code'], client).code);
        return state ? send(200, { state }) : send(404, { type: 'not_found' });
      }
      if (req.method === 'POST' && path === '/r/prepare-action') {
        const input = JSON.parse(await req.text()) as Record<string, unknown>;
        if (input['takeBack'] === true) {
          const found = codeFor(input['code'], client);
          const ask = dealOf(found);
          if (!ask) throw new RangeError('There is no approval to take back here.');
          const display = ['Take back your approval for this purchase. Nothing can be paid with it after that'];
          const prepared = await owner.prepare(await owner.principalOf(ask.vault), ask.vault, { kind: 'take-back', deal: ask.deal, display });
          setCode(prepared.hash, found.code);
          return send(201, { ...prepared, vault: ask.vault });
        }
        const src = queryFrom(input, client);
        await freshSellers();
        const c = checkLink(new URLSearchParams(src.query));
        if (!c.passkey || !c.vault || c.action === 'setup') throw new RangeError('This link needs no passkey approval.');
        let act: Action;
        if (c.action === 'withdraw') act = { kind: 'withdraw', usd: c.usd! };
        else if (c.action === 'limits') act = { kind: 'limits', grant: BigInt(c.grant!), ...c.limits };
        else if (c.action === 'budget') act = { kind: 'budget', agent: c.agent!, close: c.close === true, sellers: c.add ?? [], ...(c.rules ? { rules: c.rules } : {}), ...(c.from ? { from: BigInt(c.from) } : {}), ...(c.limits ? { limits: c.limits as { perPurchase: string; perDay: string; total: string; days: string } } : {}) };
        else if (c.ask) {
          if (!src.code) throw new RangeError("This link works only with your agent's five-word code. Ask your agent for a new one.");
          const { view, approval, toSeller, agent, digest, relay } = await readDeal(c, book.get(src.code)!.agent);
          const { grant } = await owner.open(c.ask.vault, c.ask.deal);
          const until = new Date(view.decideBy * 1000).toUTCString().slice(5, 22);
          act = {
            kind: 'deal-payment', approval, baseUnits: toSeller,
            payment: { vault: c.ask.vault, deal: c.ask.deal, agent, grant: grant.toString(), digest, relay, view },
            display: [
              view.kind === 'pay' ? `Pay the seller ${view.toSeller} for work the judges rejected` : `Split ${view.price}: ${view.toSeller} to the seller, ${view.toVault} back to your vault`,
              view.file ? 'You get the file as it was delivered' : 'You do not get the file',
              `Only for this purchase, once, and only until ${until} UTC`,
            ],
          };
        } else if (c.action === 'sellers') act = { kind: 'sellers', grant: BigInt(c.grant!), add: c.add ?? [], remove: c.remove ?? [] };
        else act = { kind: 'pause', grant: BigInt(c.grant!), paused: c.action === 'pause', ...(c.action === 'claim' ? { claim: true as const } : {}) };
        const account = await owner.principalOf(c.vault);
        const prepared = await owner.prepare(account, c.vault, act);
        if (src.code && book.get(src.code)?.state !== 'pending') {
          owner.forget(prepared.hash);
          book.usable(src.code);
        }
        if (c.action === 'limits' && c.usd) {
          if (fundAfter.size >= 5_000) fundAfter.delete(fundAfter.keys().next().value!);
          fundAfter.set(prepared.hash, c.usd);
        }
        if (src.code) setCode(prepared.hash, src.code);
        return send(201, { ...prepared, vault: c.vault });
      }
      if (req.method === 'GET' && path === '/vault-buy.mjs') {
        if (!vaultBuy) return send(404, { type: 'not_found', detail: 'The buying tool is not on this server.' });
        return new Response(vaultBuy, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'x-sha256': vaultBuySha!, 'cache-control': 'no-store' } });
      }
      const gx = req.method === 'POST' && path.match(/^\/agent\/(0x[0-9a-fA-F]{40})\/gas$/);
      if (gx) {
        if (!owner.gasAllowed(gx[1] as Address)) {
          const mine = new Set((await owner.findForAgent(gx[1] as Address)).map((v) => v.vault.toLowerCase()));
          if (store.entries().some(([, r]) => r.state === 'minted' && mine.has(r.vault.toLowerCase()))) owner.allowGas(gx[1] as Address);
        }
        const r = await owner.gasForAgent(gx[1] as Address);
        return send(200, { agent: gx[1], sentEth: formatEther(r.sent), balanceEth: formatEther(r.balance), note: r.sent === 0n ? 'You already have enough test gas.' : 'Test ETH sent for gas. It is worth nothing.' });
      }
      const ag = req.method === 'GET' && path.match(/^\/agent\/(0x[0-9a-fA-F]{40})$/);
      if (ag) {
        const found = await owner.findForAgent(ag[1] as Address);
        const view = (v: AgentVault) => ({
          vault: v.vault,
          ...(vaultMeta.get(v.vault.toLowerCase())?.by === ag[1]!.toLowerCase() ? { requestedByYou: true, name: vaultMeta.get(v.vault.toLowerCase())?.name } : { requestedByYou: false }),
          grant: v.grant,
          balance: baseUnitsToUsd(v.balance),
          budget: { total: baseUnitsToUsd(v.total), spent: baseUnitsToUsd(v.spent), left: baseUnitsToUsd(v.total - v.spent), perPurchase: baseUnitsToUsd(v.perPurchase), perDay: baseUnitsToUsd(v.perDay), ends: new Date(v.expiresAt * 1000).toISOString().slice(0, 10) },
          state: v.closed ? 'closed' : v.paused ? 'paused' : 'active',
          canBuy: v.paymentsOn && !v.closed && !v.paused,
          ...(paymentModule ? { module: paymentModule } : {}),
          links: {
            status: `${origin}/r?action=status&vault=${v.vault}&grant=${v.grant}`,
            fund: `${origin}/r?action=fund&vault=${v.vault}&usd=<dollars>`,
            withdraw: `${origin}/r?action=withdraw&vault=${v.vault}&usd=<dollars>`,
            limits: `${origin}/r?action=limits&vault=${v.vault}&grant=${v.grant}&total=<dollars>&perPurchase=<dollars>&perDay=<dollars>&days=<days>`,
            pause: `${origin}/r?action=pause&vault=${v.vault}&grant=${v.grant}`,
            resume: `${origin}/r?action=resume&vault=${v.vault}&grant=${v.grant}`,
          },
        });
        return send(200, { agent: ag[1], network: 'base-sepolia (test network only)', vaults: found.map(view) });
      }
      if (req.method === 'POST' && path === '/r/prepare') {
        const input = JSON.parse(await req.text()) as Record<string, unknown>;
        const src = queryFrom(input, client);
        await freshSellers();
        const checked = checkRequest(new URLSearchParams(src.query));
        const key = keyForSetup(registry, input, checked.request.registered === true);
        const prepared = await owner.setup(key, checked.request);
        const label = input['credentialId'] !== undefined ? registry.known(input['credentialId'])?.label : cleanLabel(input['label'], '') || undefined;
        if (src.code) setCode(prepared.hash, src.code, label);
        keepCodes();
        return send(201, prepared);
      }
      const st = req.method === 'GET' && path.match(/^\/r\/status\/(0x[0-9a-fA-F]{40})\/([0-9]{1,78})$/);
      if (st) {
        const vault = st[1] as Address;
        const b = await owner.budget(vault, BigInt(st[2]!));
        return send(200, { balance: baseUnitsToUsd(await owner.balance(vault)), total: baseUnitsToUsd(b.total), spent: baseUnitsToUsd(b.spent), left: baseUnitsToUsd(b.total - b.spent), percentLeft: b.total === 0n ? 0 : Number(((b.total - b.spent) * 100n) / b.total), paused: b.paused, closed: b.closed });
      }
      if (req.method === 'GET' && path === '/') return html(homeAt(input.pages, origin));
      if (req.method === 'GET' && (path === '/funded' || path === '/demo')) return Response.redirect(`${origin}/`, 302);
      if (req.method === 'POST' && path === '/checkout') {
        const input = JSON.parse(await req.text()) as Record<string, unknown> & { vault: unknown; usd: unknown; back?: unknown; code?: unknown };
        const approved = await checkoutGate(input, origin);
        const session = await startCheckout(deps, input, origin);
        if (approved) book.mark(approved, 'approved', await ownerLabel(input['credentialId'], String(input.vault)));
        return send(201, session);
      }
      if (req.method === 'POST' && path === '/webhook') {
        const raw = await req.text();
        let event: unknown;
        try {
          event = verifyWebhook(raw, req.headers.get('stripe-signature') ?? '', env['STRIPE_WEBHOOK_SECRET']!, Math.floor(Date.now() / 1000));
        } catch (e) {
          return send(400, { type: 'invalid', detail: e instanceof Error ? e.message : 'bad signature' });
        }
        return send(200, await fulfil(deps, completedSession(event)));
      }
      const m = req.method === 'GET' && path.match(/^\/checkout\/(cs_test_[A-Za-z0-9]+)$/);
      if (m) {
        const record = store.get(m[1]!);
        return record ? send(200, status(record)) : send(404, { type: 'not_found', detail: 'payment not confirmed yet' });
      }
      if (req.method === 'POST' && path === '/demo/submit') {
        const input = JSON.parse(await req.text()) as Record<string, unknown>;
        const hash = str(input['hash'], 'hash');
        if (!HASH.test(hash)) throw new RangeError('hash must be 32 bytes of hex');
        const prepared = opCode.get(hash);
        const given = typeof input['code'] === 'string' ? normalizeCode(input['code']) : null;
        if (prepared && given && !preparedBy(prepared, given)) throw new RangeError('You said no to this request, or it has changed. Nothing was sent. Open the link again.');
        const asked = prepared && given ? given : prepared?.code;
        if (asked && book.get(asked)?.state === 'cancelled') {
          owner.forget(hash as Hex);
          throw new RangeError('You said no to this request, so nothing was sent.');
        }
        const act = owner.actionOf(hash as Hex);
        if (!asked && (act?.kind === 'deal-payment' || act?.kind === 'take-back')) throw new RangeError('This request is too old. Nothing was sent. Open the link again.');
        const paying = asked && act?.kind === 'deal-payment' ? act.payment : undefined;
        const taken = asked && act?.kind === 'take-back' ? dealOf(book.get(asked)!) : undefined;
        if (paying && book.get(asked!)?.state !== 'pending') throw new RangeError('This request was already approved. Open the link again to see what happened, or to take your approval back.');
        const notRefused = (): void => {
          if (asked && book.get(asked)?.state === 'cancelled') throw new RangeError('You said no to this request, so nothing was sent.');
        };
        let [signed, sending] = [false, false];
        const done = await owner.submit(hash as Hex, {
          authenticatorData: b64urlToBytes(str(input['authenticatorData'], 'authenticatorData')),
          clientDataJSON: new TextDecoder().decode(b64urlToBytes(str(input['clientDataJSON'], 'clientDataJSON'))),
          signature: b64urlToBytes(str(input['signature'], 'signature')),
        }, {
          signed: () => {
            notRefused();
            signed = true;
            if (taken) approvals.stop(taken, 'take-back');
            if (paying) approvals.stop(paying, 'newer');
          },
          sending: () => {
            notRefused();
            sending = true;
            if (!paying) return;
            if (book.get(asked!)?.state !== 'pending') throw new RangeError('This request was already approved. Open the link again to see what happened, or to take your approval back.');
            book.mark(asked!, 'approved');
            approvals.sign(asked!, hash as Hex, paying);
          },
        }).catch((e: unknown) => {
          if (e instanceof SentUnknown && (paying || taken)) return null;
          if (e instanceof SentUnknown && asked) book.mark(asked, 'approved');
          if (paying && sending) {
            approvals.forget(asked!, hash as Hex);
            book.reopen(asked!);
          }
          if (taken && signed) approvals.stop(taken, 'take-back', 0);
          throw e;
        });
        if (done === null) return send(200, { vault: paying?.vault, state: paying ? 'sending' : 'taking-back' });
        const fromCode = asked;
        const usedLabel = opCode.get(hash)?.passkey;
        setCode(hash, null);
        if (done.action.kind === 'setup') {
          const by = fromCode ? book.get(fromCode)?.agent?.toLowerCase() : undefined;
          const meta: VaultMeta = by && by === done.agent?.toLowerCase() ? { name: done.action.request.vaultName, by } : {};
          vaultMeta.set(done.vault.toLowerCase(), meta);
          metaStore?.save(done.vault.toLowerCase(), meta);
        }
        if (done.action.kind === 'pause' && done.action.claim === true && !done.action.paused && fromCode && done.agent) {
          const signed = book.get(fromCode);
          const asked = new URLSearchParams(signed?.query ?? '');
          const by = signed?.state === 'pending' && asked.get('action') === 'claim' && asked.get('vault')?.toLowerCase() === done.vault.toLowerCase() ? signed.agent.toLowerCase() : undefined;
          const key = done.vault.toLowerCase();
          const ok = by === done.agent.toLowerCase() && !vaultMeta.get(key)?.by && (await owner.claimable(done.vault).catch(() => false));
          const was = vaultMeta.get(key);
          if (by && ok && !was?.by) {
            const meta: VaultMeta = { ...was, by };
            vaultMeta.set(key, meta);
            metaStore?.save(key, meta);
          }
        }
        if (fromCode) {
          if (!paying) book.mark(fromCode, taken ? 'cancelled' : 'approved', usedLabel ?? (await ownerLabel(input['credentialId'], done.vault)));
          if (done.agent && (done.action.kind === 'setup' || done.action.kind === 'budget')) owner.allowGas(done.agent);
        }
        const out: Record<string, string> = { tx: done.tx, receipt: `${explorer}${done.tx}`, vault: done.vault };
        const fundUsd = done.action.kind === 'setup' ? done.action.request.fund : fundAfter.get(hash);
        fundAfter.delete(hash);
        if (fundUsd && (await fundGate.ownerOf(done.vault).catch(() => null))) out['fundTicket'] = fundGate.ticket(done.vault, fundUsd);
        if (done.agent) out['agent'] = done.agent;
        if (done.grantId !== undefined) out['grantId'] = done.grantId.toString();
        if (paying) out['state'] = (await paymentNow(asked!).catch(() => 'sending')) ?? 'sending';
        if (taken) {
          approvals.withdrawn(taken);
          out['state'] = (await paymentNow(asked!).catch(() => 'taking-back')) ?? 'taken-back';
        }
        if (done.action.kind === 'withdraw') {
          const source = refundable(store, done.vault, done.baseUnits);
          if (!source) {
            out['payout'] = 'The test dollars left your vault. No single test deposit to this vault covers this amount, so no Stripe refund was sent.';
          } else {
            try {
              const id = await refund(fetch, stripeKey, { paymentIntent: source.paymentIntent, cents: done.baseUnits / BASE_UNITS_PER_CENT, key: done.tx });
              markRefunded(store, source.session, done.baseUnits);
              out['payout'] = `The test dollars left your vault, and Stripe test refund ${id} went to the bank account or card that paid deposit ${source.session.slice(0, 14)}…`;
            } catch (e) {
              console.error(new Date().toISOString(), 'refund failed after withdrawal', done.tx, e instanceof Error ? e.message : String(e));
              out['payout'] = 'The test dollars left your vault (see the receipt), but the Stripe test refund did not go through. Crow will check it by hand.';
            }
          }
        }
        return send(200, out);
      }
      const b = req.method === 'GET' && path.match(/^\/demo\/balance\/(0x[0-9a-fA-F]{40})$/);
      if (b) return send(200, { usd: baseUnitsToUsd(await owner.balance(b[1] as Address)) });
      return send(404, { type: 'not_found' });
    } catch (err) {
      if (err instanceof RangeError) return send(400, { type: 'invalid', detail: err.message });
      console.error(new Date().toISOString(), req.method, new URL(req.url).pathname, err instanceof Error ? err.message : String(err));
      return send(500, { type: 'error', detail: friendly(err) });
    }
  };
  return Object.assign(handle, { sendApproved });
}
