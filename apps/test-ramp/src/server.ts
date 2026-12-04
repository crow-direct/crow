import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Address, Hex } from 'viem';
import { connectChain } from './chain.ts';
import { DEMO_PAGE } from './demo-page.ts';
import { envGuards } from './guards.ts';
import { baseUnitsToUsd, BASE_UNITS_PER_CENT } from './money.ts';
import { connectOwner, type Action } from './owner.ts';
import { ADD_FUNDS_PAGE, FUNDED_PAGE } from './page.ts';
import { fulfil, refundable, startCheckout, type MintRecord, type RampDeps } from './ramp.ts';
import { fileStore } from './store.ts';
import { completedSession, createCheckoutSession, refund, verifyWebhook } from './stripe.ts';
import { b64urlToBytes, publicKeyFromSpki } from './webauthn.ts';

const env = process.env;
envGuards(env);

const repo = new URL('../../../', import.meta.url);
const pinnedVault = JSON.parse(readFileSync(new URL('vault/deployments/11155111.json', repo), 'utf8')) as { factory: Address };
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
  topUpWei: BigInt(env['RAMP_ACCOUNT_TOPUP_WEI'] ?? '20000000000000000'),
});

const port = Number(env['RAMP_PORT'] ?? '8790');
const origin = env['RAMP_ORIGIN'] ?? `http://localhost:${port}`;
const explorer = env['RAMP_EXPLORER_TX'] ?? 'https://sepolia.etherscan.io/tx/';
const store = fileStore(env['RAMP_STATE_FILE'] ?? 'test-ramp-state.json');
const deps: RampDeps = {
  chain,
  store,
  openCheckout: ({ vault, cents, back }) =>
    createCheckoutSession(fetch, stripeKey, {
      vault,
      cents,
      successUrl: back === 'demo' ? `${origin}/demo?session={CHECKOUT_SESSION_ID}` : `${origin}/funded?session={CHECKOUT_SESSION_ID}`,
      cancelUrl: back === 'demo' ? `${origin}/demo` : `${origin}/?vault=${vault}`,
      methods: (env['RAMP_PAYMENT_METHODS'] ?? 'us_bank_account,card').split(',').map((m) => m.trim()).filter((m) => /^[a-z_]+$/.test(m)),
    }),
};

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HASH = /^0x[0-9a-f]{64}$/;

function status(record: MintRecord): Record<string, string> {
  const out: Record<string, string> = { state: record.state, usd: baseUnitsToUsd(BigInt(record.baseUnits)), vault: record.vault };
  if (record.state === 'minted') out['receipt'] = `${explorer}${record.tx}`;
  if (record.state === 'failed') out['error'] = record.error;
  return out;
}

const CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'";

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
    const url = new URL(req.url ?? '/', origin);
    const path = url.pathname;
    if (req.method === 'GET' && path === '/') return html(res, ADD_FUNDS_PAGE);
    if (req.method === 'GET' && path === '/funded') return html(res, FUNDED_PAGE);
    if (req.method === 'GET' && path === '/demo') return html(res, DEMO_PAGE);
    if (req.method === 'POST' && path === '/checkout') {
      const input = JSON.parse(await body(req)) as { vault: unknown; usd: unknown; back?: unknown };
      return send(res, 201, await startCheckout(deps, input));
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
      const out: Record<string, string> = { tx: done.tx, receipt: `${explorer}${done.tx}` };
      if (done.agent) out['agent'] = done.agent;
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
    send(res, err instanceof RangeError ? 400 : 500, { type: err instanceof RangeError ? 'invalid' : 'error', detail: err instanceof Error ? err.message : String(err) });
  }
}).listen(port, () => console.log(`test ramp listening on ${origin}; open ${origin}/demo. Stripe test mode only, tUSDC worth nothing`));
