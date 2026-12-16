import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Address } from 'viem';
import { createApp, health } from './app.ts';
import { HOME_PAGE } from './home-page.ts';
import { REQUEST_PAGE } from './request-page.ts';
import { fileStore } from './store.ts';

const env = process.env;
const port = Number(env['RAMP_PORT'] ?? '8790');
const indexFile = env['RAMP_VAULT_INDEX_FILE'] ?? 'test-ramp-vaults.json';

const handle = await createApp({
  env,
  pages: { home: HOME_PAGE, request: REQUEST_PAGE },
  store: fileStore(env['RAMP_STATE_FILE'] ?? 'test-ramp-state.json'),
  vaultIndex: {
    initial: existsSync(indexFile) ? (JSON.parse(readFileSync(indexFile, 'utf8')) as Address[]) : [],
    save(vaults) {
      writeFileSync(`${indexFile}.tmp`, JSON.stringify(vaults, null, 2), { mode: 0o600 });
      renameSync(`${indexFile}.tmp`, indexFile);
    },
  },
  requests: { initial: [], save: () => {} },
  agentIndex: { initial: [], save: () => {} },
  ...(existsSync(new URL('./vault-buy.mjs.txt', import.meta.url)) ? { vaultBuy: readFileSync(new URL('./vault-buy.mjs.txt', import.meta.url), 'utf8') } : {}),
});

createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
  const method = req.method ?? 'GET';
  const request = new Request(`http://${req.headers.host ?? `localhost:${port}`}${req.url ?? '/'}`, {
    method,
    headers,
    ...(method === 'GET' || method === 'HEAD' ? {} : { body: Buffer.concat(chunks) }),
  });
  const response = method === 'GET' && new URL(request.url).pathname === '/health' ? await health(env) : await handle(request, String(req.headers['cf-connecting-ip'] ?? req.socket.remoteAddress ?? 'unknown'));
  res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
  res.end(Buffer.from(await response.arrayBuffer()));
}).listen(port, () => console.log(`test ramp listening on http://localhost:${port}; agents read /agents.txt; people start from their agent. Stripe test mode only, tUSDC worth nothing`));

setInterval(() => void handle.sendApproved().catch(() => null), 20_000).unref();
