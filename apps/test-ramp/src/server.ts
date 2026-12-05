import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Address, Hex } from 'viem';
import { connectChain } from './chain.ts';
import { agentsTxt } from './agents.ts';
import { friendly } from './messages.ts';
import { LookupLimiter, RequestBook, showCode } from './codes.ts';
import { DEMO_PAGE } from './demo-page.ts';
import { REQUEST_PAGE } from './request-page.ts';
import { checkLink, checkRequest } from './request.ts';
import { envGuards } from './guards.ts';
import { baseUnitsToUsd, BASE_UNITS_PER_CENT } from './money.ts';
import { connectOwner, type Action, type AgentVault } from './owner.ts';
import { ADD_FUNDS_PAGE, FUNDED_PAGE } from './page.ts';
import { fulfil, refundable, startCheckout, type MintRecord, type RampDeps } from './ramp.ts';
import { fileStore } from './store.ts';
import { completedSession, createCheckoutSession, refund, verifyWebhook } from './stripe.ts';
import { b64urlToBytes, publicKeyFromSpki } from './webauthn.ts';

const env = process.env;
envGuards(env);

const repo = new URL('../../../', import.meta.url);
const pinnedVault = JSON.parse(readFileSync(new URL('vault/deployments/11155111.json', repo), 'utf8')) as { factory: Address; checkedAtBlock: number };
const pinnedToken = (JSON.parse(readFileSync(new URL('contracts/deployments/sepolia.json', repo), 'utf8')) as { token: { address: Address } }).token.address;
const factory = (env['RAMP_FACTORY'] as Address | undefined) ?? pinnedVault.factory;
const token = (env['RAMP_TOKEN'] as Address | undefined) ?? pinnedToken;
const stripeKey = env['STRIPE_SECRET_KEY']!;

const chain = await connectChain({ rpcUrl: env['RAMP_RPC_URL']!, gasKey: env['RAMP_GAS_KEY'] as Hex, factory, token });
const owner = await connectOwner({
  rpcUrl: env['RAMP_RPC_URL']!,
  gasKey: env['RAMP_GAS_KEY'] as Hex,
  vaultFactory: factory,
  token,
  topUpWei: BigInt(env['RAMP_ACCOUNT_TOPUP_WEI'] ?? '3000000000000000'),
  vaultIndexFile: env['RAMP_VAULT_INDEX_FILE'] ?? 'test-ramp-vaults.json',
  factoryFromBlock: BigInt(env['RAMP_FACTORY_FROM_BLOCK'] ?? (env['RAMP_FACTORY'] ? '0' : String(Math.max(0, pinnedVault.checkedAtBlock - 5000)))),
});

const port = Number(env['RAMP_PORT'] ?? '8790');
const fixedOrigin = env['RAMP_ORIGIN'];
const HOST = /^[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?$/;

function originOf(req: IncomingMessage): string {
  if (fixedOrigin) return fixedOrigin;
  const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? `localhost:${port}`).split(',')[0]!.trim();
  const proto = String(req.headers['x-forwarded-proto'] ?? 'http').split(',')[0]!.trim();
  if (!HOST.test(host) || (proto !== 'http' && proto !== 'https')) return `http://localhost:${port}`;
  return `${proto}://${host}`;
}
const explorer = env['RAMP_EXPLORER_TX'] ?? 'https://sepolia.etherscan.io/tx/';
const store = fileStore(env['RAMP_STATE_FILE'] ?? 'test-ramp-state.json');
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

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const book = new RequestBook();
const limiter = new LookupLimiter();

function clientOf(req: IncomingMessage): string {
  return String(req.headers['cf-connecting-ip'] ?? req.socket.remoteAddress ?? 'unknown');
}

function queryFrom(input: Record<string, unknown>, who: string): { query: string; code?: string } {
  if (typeof input['code'] === 'string' && input['code']) {
    limiter.check(who);
    const found = book.get(input['code']);
    if (!found) {
      limiter.miss(who);
      throw new RangeError("This sentence is not known. Check it against your agent's message, or ask your agent for a new one.");
    }
    const req = book.usable(input['code']);
    return { query: req.query, code: req.code };
  }
  return { query: str(input['query'], 'query') };
}
const HASH = /^0x[0-9a-f]{64}$/;

function status(record: MintRecord): Record<string, string> {
  const out: Record<string, string> = { state: record.state, usd: baseUnitsToUsd(BigInt(record.baseUnits)), vault: record.vault };
  if (record.state === 'minted') out['receipt'] = `${explorer}${record.tx}`;
  if (record.state === 'failed') out['error'] = record.error;
  return out;
}

const CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'";

function text(res: ServerResponse, page: string): void {
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(page);
}

function html(res: ServerResponse, page: string): void {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': CSP }).end(page);
}

async function body(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function send(res: ServerResponse, code: number, json: unknown): void {
  res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(json));
}

function str(v: unknown, name: string): string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 20_000) throw new RangeError(`${name} is missing`);
  return v;
}

function action(input: Record<string, unknown>): Action {
  if (input['kind'] === 'grant') return { kind: 'grant', perPurchase: str(input['perPurchase'], 'perPurchase'), perDay: str(input['perDay'], 'perDay'), total: str(input['total'], 'total'), days: str(input['days'], 'days') };
  if (input['kind'] === 'withdraw') return { kind: 'withdraw', usd: str(input['usd'], 'usd') };
  throw new RangeError('unknown approval kind');
}

createServer(async (req, res) => {
  try {
    const origin = originOf(req);
    const url = new URL(req.url ?? '/', 'http://local');
    const path = url.pathname;
    if (req.method === 'GET' && (path === '/agents.txt' || path === '/llms.txt')) return text(res, agentsTxt(origin));
    if (req.method === 'GET' && (path === '/r' || path === '/a' || path === '/a/' || /^\/a\/[a-z-]{7,60}$/.test(path))) return html(res, REQUEST_PAGE);
    if (req.method === 'POST' && path === '/requests') {
      const input = JSON.parse(await body(req)) as Record<string, unknown>;
      const query = str(input['query'], 'query');
      const agent = str(input['agent'], 'agent');
      if (!ADDRESS.test(agent)) throw new RangeError('agent must be your address: 0x followed by 40 hexadecimal characters.');
      const c = checkLink(new URLSearchParams(query));
      if (c.action === 'setup' && c.request!.agent.toLowerCase() !== agent.toLowerCase()) throw new RangeError('A setup request must name your own address as agent=.');
      if (c.action !== 'setup' && !(await owner.holdsBudget(c.vault!, agent as Address))) throw new RangeError('You hold no budget in that vault, so you cannot request changes to it.');
      const opened = await book.open({ query, agent: agent as Address, expiresAt: Number(input['expiresAt']), signature: str(input['signature'], 'signature') as Hex });
      return send(res, 201, { sentence: showCode(opened.code), url: `${origin}/a/${opened.code}`, typeAt: `${origin}/a`, expiresAt: opened.expiresAt });
    }
    const rq = req.method === 'GET' && path.match(/^\/requests\/([a-z-]{7,60})$/);
    if (rq) {
      const found = book.get(rq[1]!);
      return found ? send(res, 200, { state: found.state, expiresAt: found.expiresAt }) : send(res, 404, { type: 'not_found' });
    }
    const cx = req.method === 'POST' && path.match(/^\/a\/([a-z-]{7,60})\/cancel$/);
    if (cx) {
      book.mark(cx[1]!, 'cancelled');
      const found = book.get(cx[1]!);
      return send(res, 200, { state: found ? found.state : 'unknown' });
    }
    if (req.method === 'POST' && path === '/r/check') {
      const input = JSON.parse(await body(req)) as Record<string, unknown>;
      const src = queryFrom(input, clientOf(req));
      const checked = checkLink(new URLSearchParams(src.query));
      if (!src.code) return send(res, 200, checked);
      const found = book.get(src.code)!;
      return send(res, 200, { ...checked, handshake: { sentence: showCode(found.code), agent: found.agent, expiresAt: found.expiresAt } });
    }
    if (req.method === 'POST' && path === '/r/prepare-action') {
      const input = JSON.parse(await body(req)) as Record<string, unknown>;
      const c = checkLink(new URLSearchParams(queryFrom(input, clientOf(req)).query));
      if (!c.passkey || !c.vault || c.action === 'setup') throw new RangeError('This link needs no passkey approval.');
      let act: Action;
      if (c.action === 'withdraw') act = { kind: 'withdraw', usd: c.usd! };
      else if (c.action === 'limits') act = { kind: 'limits', grant: BigInt(c.grant!), ...c.limits };
      else act = { kind: 'pause', grant: BigInt(c.grant!), paused: c.action === 'pause' };
      const account = await owner.principalOf(c.vault);
      return send(res, 201, { ...(await owner.prepare(account, c.vault, act)), vault: c.vault });
    }
    const ag = req.method === 'GET' && path.match(/^\/agent\/(0x[0-9a-fA-F]{40})$/);
    if (ag) {
      const found = await owner.findForAgent(ag[1] as Address);
      const view = (v: AgentVault) => ({
        vault: v.vault,
        grant: v.grant,
        balance: baseUnitsToUsd(v.balance),
        budget: { total: baseUnitsToUsd(v.total), spent: baseUnitsToUsd(v.spent), left: baseUnitsToUsd(v.total - v.spent), perPurchase: baseUnitsToUsd(v.perPurchase), perDay: baseUnitsToUsd(v.perDay), ends: new Date(v.expiresAt * 1000).toISOString().slice(0, 10) },
        state: v.closed ? 'closed' : v.paused ? 'paused' : 'active',
        links: {
          status: `${origin}/r?action=status&vault=${v.vault}&grant=${v.grant}`,
          fund: `${origin}/r?action=fund&vault=${v.vault}&usd=<dollars>`,
          withdraw: `${origin}/r?action=withdraw&vault=${v.vault}&usd=<dollars>`,
          limits: `${origin}/r?action=limits&vault=${v.vault}&grant=${v.grant}&total=<dollars>&perPurchase=<dollars>&perDay=<dollars>&days=<days>`,
          pause: `${origin}/r?action=pause&vault=${v.vault}&grant=${v.grant}`,
          resume: `${origin}/r?action=resume&vault=${v.vault}&grant=${v.grant}`,
        },
      });
      return send(res, 200, { agent: ag[1], network: 'sepolia (test network only)', vaults: found.map(view) });
    }
    if (req.method === 'POST' && path === '/r/prepare') {
      const input = JSON.parse(await body(req)) as Record<string, unknown>;
      const key = publicKeyFromSpki(b64urlToBytes(str(input['publicKey'], 'publicKey')));
      const checked = checkRequest(new URLSearchParams(queryFrom(input, clientOf(req)).query));
      return send(res, 201, await owner.setup(key, checked.request));
    }
    const st = req.method === 'GET' && path.match(/^\/r\/status\/(0x[0-9a-fA-F]{40})\/([0-9]{1,78})$/);
    if (st) {
      const vault = st[1] as Address;
      const b = await owner.budget(vault, BigInt(st[2]!));
      return send(res, 200, { balance: baseUnitsToUsd(await owner.balance(vault)), total: baseUnitsToUsd(b.total), spent: baseUnitsToUsd(b.spent), left: baseUnitsToUsd(b.total - b.spent), percentLeft: b.total === 0n ? 0 : Number(((b.total - b.spent) * 100n) / b.total), paused: b.paused, closed: b.closed });
    }
    if (req.method === 'GET' && path === '/') return html(res, ADD_FUNDS_PAGE);
    if (req.method === 'GET' && path === '/funded') return html(res, FUNDED_PAGE);
    if (req.method === 'GET' && path === '/demo') return html(res, DEMO_PAGE);
    if (req.method === 'POST' && path === '/checkout') {
      const input = JSON.parse(await body(req)) as { vault: unknown; usd: unknown; back?: unknown; code?: unknown };
      const session = await startCheckout(deps, input, origin);
      if (typeof input.code === 'string') book.mark(input.code, 'approved');
      return send(res, 201, session);
    }
    if (req.method === 'POST' && path === '/webhook') {
      const raw = await body(req);
      const event = verifyWebhook(raw, String(req.headers['stripe-signature'] ?? ''), env['STRIPE_WEBHOOK_SECRET']!, Math.floor(Date.now() / 1000));
      return send(res, 200, await fulfil(deps, completedSession(event)));
    }
    const m = req.method === 'GET' && path.match(/^\/checkout\/(cs_test_[A-Za-z0-9]+)$/);
    if (m) {
      const record = store.get(m[1]!);
      return record ? send(res, 200, status(record)) : send(res, 404, { type: 'not_found', detail: 'payment not confirmed yet' });
    }
    if (req.method === 'POST' && path === '/demo/register') {
      const input = JSON.parse(await body(req)) as Record<string, unknown>;
      const key = publicKeyFromSpki(b64urlToBytes(str(input['publicKey'], 'publicKey')));
      return send(res, 201, await owner.register(key));
    }
    if (req.method === 'POST' && path === '/demo/prepare') {
      const input = JSON.parse(await body(req)) as Record<string, unknown>;
      const account = str(input['account'], 'account');
      const vault = str(input['vault'], 'vault');
      if (!ADDRESS.test(account) || !ADDRESS.test(vault)) throw new RangeError('account and vault must be addresses');
      return send(res, 201, await owner.prepare(account as Address, vault as Address, action(input)));
    }
    if (req.method === 'POST' && path === '/demo/submit') {
      const input = JSON.parse(await body(req)) as Record<string, unknown>;
      const hash = str(input['hash'], 'hash');
      if (!HASH.test(hash)) throw new RangeError('hash must be 32 bytes of hex');
      const done = await owner.submit(hash as Hex, {
        authenticatorData: b64urlToBytes(str(input['authenticatorData'], 'authenticatorData')),
        clientDataJSON: Buffer.from(b64urlToBytes(str(input['clientDataJSON'], 'clientDataJSON'))).toString('utf8'),
        signature: b64urlToBytes(str(input['signature'], 'signature')),
      });
      if (typeof input['code'] === 'string') book.mark(input['code'], 'approved');
      const out: Record<string, string> = { tx: done.tx, receipt: `${explorer}${done.tx}`, vault: done.vault };
      if (done.agent) out['agent'] = done.agent;
      if (done.grantId !== undefined) out['grantId'] = done.grantId.toString();
      if (done.action.kind === 'withdraw') {
        const vault = str(input['vault'], 'vault');
        const source = refundable(store, vault, done.baseUnits);
        out['payout'] = source
          ? `Stripe test refund ${await refund(fetch, stripeKey, { paymentIntent: source.paymentIntent, cents: done.baseUnits / BASE_UNITS_PER_CENT, key: done.tx })} sent to the bank account you paid from`
          : 'No single test deposit covers this amount, so no Stripe refund was sent; the test dollars left the vault';
      }
      return send(res, 200, out);
    }
    const b = req.method === 'GET' && path.match(/^\/demo\/balance\/(0x[0-9a-fA-F]{40})$/);
    if (b) return send(res, 200, { usd: baseUnitsToUsd(await owner.balance(b[1] as Address)) });
    send(res, 404, { type: 'not_found' });
  } catch (err) {
    if (err instanceof RangeError) return send(res, 400, { type: 'invalid', detail: err.message });
    console.error(new Date().toISOString(), req.method, req.url?.split('?')[0], err instanceof Error ? err.message : String(err));
    send(res, 500, { type: 'error', detail: friendly(err) });
  }
}).listen(port, () => console.log(`test ramp listening on http://localhost:${port}; agents read /agents.txt, people open /demo. Stripe test mode only, tUSDC worth nothing`));
