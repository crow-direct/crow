import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, resolve, sep } from 'node:path';
import type { StubSellerApi } from '../../examples/seller-adapter-stub.ts';
import { startReviewJobApi } from './review-job-api.ts';
import type { Recorder } from './record.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface World {
  operators: string[];
  docs: { guide: string; sell: string; buy: string };
  docsChanges: string[];
  engine: string;
  web: string;
  jobApi: StubSellerApi;
  chainId: number;
  token: string;
  local: boolean;
  close(): Promise<void>;
}

const listen = (s: Server): Promise<string> =>
  new Promise((ok, fail) => {
    s.once('error', fail);
    s.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${(s.address() as AddressInfo).port}`));
  });
const closeServer = (s: Server) => new Promise<void>((r) => { s.closeAllConnections(); s.close(() => r()); });

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8' };

async function web(o: { docs?: { guide: string; sell: string; home?: string; notFound?: string; pages?: Record<string, string> }; sellers: Record<string, string> }): Promise<{ url: string; server: Server }> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const send = (status: number, type: string, text: string | Buffer) => res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' }).end(text);
    if (req.method !== 'GET') return send(405, 'text/plain', 'GET only');
    const path = decodeURIComponent(new URL(req.url ?? '/', 'http://web.invalid').pathname);
    if ((path === '/' || path === '/index.html') && o.docs?.home) return send(200, TYPES['.html']!, o.docs.home);
    if (path === '/llms.txt' && o.docs) return send(200, TYPES['.txt']!, o.docs.guide);
    if (path === '/sell.txt' && o.docs) return send(200, TYPES['.txt']!, o.docs.sell);
    if (o.docs?.pages && Object.hasOwn(o.docs.pages, path.slice(1))) return send(200, TYPES['.txt']!, o.docs.pages[path.slice(1)]!);
    const m = /^\/sellers\/([a-z0-9-]+)(?:\/(.*))?$/.exec(path);
    const root = m ? o.sellers[m[1]!] : undefined;
    if (!m && o.docs?.notFound) return send(404, TYPES['.html']!, o.docs.notFound);
    if (!m || !root) return send(404, 'text/plain', 'not found');
    const file = resolve(root, m[2] || 'index.html');
    if (!file.startsWith(root + sep) || !existsSync(file)) return send(404, 'text/plain', 'not found');
    const real = realpathSync(file);
    if (!real.startsWith(realpathSync(root) + sep) || lstatSync(file).isSymbolicLink() || !lstatSync(real).isFile()) return send(404, 'text/plain', 'not found');
    return send(200, TYPES[extname(file)] ?? 'application/octet-stream', readFileSync(real));
  });
  return { url: await listen(server), server };
}

export async function localGuide(operators: string[]): Promise<{ guide: string; sell: string; home: string; notFound: string; pages: Record<string, string>; changes: string[] }> {
  const build: string = '../../site/build.mjs';
  const site = (await import(build)) as { strip(md: string): string; tryCommand(): string; goalCommands(): Record<string, string>; fillFacts(md: string): string; sellerPage(txt: string): string; guidePage(txt: string, name: string): string; referenceText(guides: Map<string, string>): string; REFERENCE_PATH: string };
  const listing: string = '../../site/guides.mjs';
  const guides = (await import(listing)) as { guideFiles(): string[]; guideSource(path: string): string };
  const pages: Record<string, string> = Object.fromEntries(guides.guideFiles().filter((p) => p !== 'llms.txt').map((p) => [p, site.guidePage(guides.guideSource(p), p)]));
  pages[site.REFERENCE_PATH] = site.referenceText(new Map(Object.entries(pages)));
  let guide = site.strip(readFileSync(new URL('../../site/llms.txt', import.meta.url), 'utf8')).replace('{{OP1}}', operators[0]!).replace('{{OP2}}', operators[1] ?? operators[0]!).replace('{{TRY_COMMAND}}', () => site.tryCommand());
  for (const [placeholder, line] of Object.entries(site.goalCommands())) guide = guide.replace(placeholder, () => line);
  guide = site.fillFacts(guide);
  if (/\{\{[A-Z0-9_]+\}\}/.test(guide)) throw new Error('site/llms.txt has a placeholder the published build does not fill');
  const sell = site.sellerPage(readFileSync(new URL('../../site/sell.txt', import.meta.url), 'utf8'));
  const home = readFileSync(new URL('../../site/index.html', import.meta.url), 'utf8');
  const notFound = readFileSync(new URL('../../site/404.html', import.meta.url), 'utf8');
  return { guide, sell, home, notFound, pages, changes: [`llms.txt: OP1 and OP2 name this world's operators (${operators.slice(0, 2).join(', ')}) in place of the public test service's; nothing else differs from the published file`, 'buy.txt, sell.txt and ref/*.txt: as published, unchanged'] };
}

export const engineOf = (local: boolean, chainId: number): string => (local ? `the local simulator, phase-one rules (SimChain, chain ${chainId})` : chainId === 11155111 ? 'Ethereum Sepolia, a public test network (chain 11155111)' : `the chain with ID ${chainId}, a test network`);

export const PUBLIC_DOCS = { guide: 'https://crow.direct/llms.txt', sell: 'https://crow.direct/sell.txt', buy: 'https://crow.direct/buy.txt' } as const;

export interface WorldOptions {
  rec: Recorder;
  world?: string[];
  docs?: { guide: string; sell: string };
  sellerPublic: string;
  sellerName: string;
  report: 'ok' | 'missing-file';
  onSecret(v: string): void;
}

export async function startWorld(o: WorldOptions): Promise<World> {
  const closers: Array<() => Promise<void>> = [];
  let operators = o.world;
  let local = false;
  if (!operators) {
    const { startSimWorld } = await import('../../apps/operator/dist/index.js');
    const sim = await startSimWorld({ profile: 'phase_one', appliesCure: false, publishSecrets: false, port: 0, operatorPorts: [0, 0], onError: (e: Error) => o.rec.add('runner', 'world.error', { error: e.message }) });
    if (sim.keySecret) o.onSecret(sim.keySecret);
    for (const a of sim.info.accounts) { o.onSecret(a.privateKey); o.onSecret(a.encryptionSecretKey); }
    operators = [...sim.info.operators];
    local = true;
    closers.push(() => sim.close());
  }
  try {
    return await rest(o, operators, local, closers);
  } catch (e) {
    for (const c of closers.reverse()) await c().catch(() => undefined);
    throw e;
  }
}

async function rest(o: WorldOptions, operators: string[], local: boolean, closers: Array<() => Promise<void>>): Promise<World> {
  const discovery: J = await (await fetch(`${operators[0]}/.well-known/holdback.json`, { signal: AbortSignal.timeout(30_000) })).json();
  const chainId = Number(discovery?.domain?.chainId ?? 0);
  const { MAINNET_CHAIN_IDS } = (await import('../../packages/core/dist/chains.js')) as { MAINNET_CHAIN_IDS: readonly number[] };
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error('the world\'s discovery names no chain ID: duet runs only where it can see the chain is a test chain');
  if (MAINNET_CHAIN_IDS.includes(chainId)) throw new Error(`the world names chain ${chainId}, a mainnet: duet runs on SimChain, a local chain or a testnet only`);
  const token = String(discovery?.demo?.token?.id ?? 'tUSD');
  const docs = local ? await localGuide(operators) : undefined;
  const w = await web({ ...(docs ? { docs: { guide: docs.guide, sell: docs.sell, home: docs.home, notFound: docs.notFound, pages: docs.pages } } : {}), sellers: { [o.sellerName]: o.sellerPublic } });
  closers.push(() => closeServer(w.server));
  const jobApi = await startReviewJobApi({ report: o.report, token, pollsUntilComplete: 1 });
  closers.push(() => jobApi.close());
  return {
    operators,
    docs: local ? { guide: `${w.url}/llms.txt`, sell: `${w.url}/sell.txt`, buy: `${w.url}/buy.txt` } : o.docs ? { ...o.docs, buy: new URL('buy.txt', o.docs.guide).href } : PUBLIC_DOCS,
    docsChanges: docs?.changes ?? [],
    engine: engineOf(local, chainId),
    web: w.url,
    jobApi,
    chainId,
    token,
    local,
    close: async () => { for (const c of closers.reverse()) await c().catch(() => undefined); },
  };
}
