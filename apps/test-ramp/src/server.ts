import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Address, Hex } from 'viem';
import { connectChain } from './chain.ts';
import { envGuards } from './guards.ts';
import { baseUnitsToUsd } from './money.ts';
import { ADD_FUNDS_PAGE, FUNDED_PAGE } from './page.ts';
import { fulfil, startCheckout, type MintRecord, type RampDeps } from './ramp.ts';
import { fileStore } from './store.ts';
import { completedSession, createCheckoutSession, verifyWebhook } from './stripe.ts';

const env = process.env;
envGuards(env);

const repo = new URL('../../../', import.meta.url);
const pinnedVault = JSON.parse(readFileSync(new URL('vault/deployments/11155111.json', repo), 'utf8')) as { factory: Address };
const pinnedToken = (JSON.parse(readFileSync(new URL('contracts/deployments/sepolia.json', repo), 'utf8')) as { token: { address: Address } }).token.address;

const chain = await connectChain({
  rpcUrl: env['RAMP_RPC_URL']!,
  gasKey: env['RAMP_GAS_KEY'] as Hex,
  factory: (env['RAMP_FACTORY'] as Address | undefined) ?? pinnedVault.factory,
  token: (env['RAMP_TOKEN'] as Address | undefined) ?? pinnedToken,
});

const port = Number(env['RAMP_PORT'] ?? '8790');
const origin = env['RAMP_ORIGIN'] ?? `http://localhost:${port}`;
const explorer = env['RAMP_EXPLORER_TX'] ?? 'https://sepolia.etherscan.io/tx/';
const store = fileStore(env['RAMP_STATE_FILE'] ?? 'test-ramp-state.json');
const deps: RampDeps = {
  chain,
  store,
  openCheckout: ({ vault, cents }) =>
    createCheckoutSession(fetch, env['STRIPE_SECRET_KEY']!, {
      vault,
      cents,
      successUrl: `${origin}/funded?session={CHECKOUT_SESSION_ID}`,
      cancelUrl: `${origin}/?vault=${vault}`,
    }),
};

function status(record: MintRecord): Record<string, string> {
  const out: Record<string, string> = { state: record.state, usd: baseUnitsToUsd(BigInt(record.baseUnits)), vault: record.vault };
  if (record.state === 'minted') out['receipt'] = `${explorer}${record.tx}`;
  return out;
}

function html(res: ServerResponse, page: string): void {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'" }).end(page);
}

async function body(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function send(res: ServerResponse, status: number, json: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json));
}

createServer(async (req, res) => {
  try {
    const path = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && path === '/') return html(res, ADD_FUNDS_PAGE);
    if (req.method === 'GET' && path === '/funded') return html(res, FUNDED_PAGE);
    if (req.method === 'POST' && req.url === '/checkout') {
      const input = JSON.parse(await body(req)) as { vault: unknown; usd: unknown };
      return send(res, 201, await startCheckout(deps, input));
    }
    if (req.method === 'POST' && req.url === '/webhook') {
      const raw = await body(req);
      const event = verifyWebhook(raw, String(req.headers['stripe-signature'] ?? ''), env['STRIPE_WEBHOOK_SECRET']!, Math.floor(Date.now() / 1000));
      return send(res, 200, await fulfil(deps, completedSession(event)));
    }
    const m = req.method === 'GET' && req.url?.match(/^\/checkout\/(cs_test_[A-Za-z0-9]+)$/);
    if (m) {
      const record = store.get(m[1]!);
      return record ? send(res, 200, status(record)) : send(res, 404, { type: 'not_found', detail: 'payment not confirmed yet' });
    }
    send(res, 404, { type: 'not_found' });
  } catch (err) {
    send(res, err instanceof RangeError ? 400 : 500, { type: err instanceof RangeError ? 'invalid' : 'error', detail: err instanceof Error ? err.message : String(err) });
  }
}).listen(port, () => console.log(`test ramp listening on http://localhost:${port}; Stripe test mode only, tUSDC worth nothing`));
