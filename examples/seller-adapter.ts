import { told } from './voice.ts';
import { takeIn } from './answers.ts';
import { appendFileSync, chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { plain } from '@holdback/testkit';
import { configFrom, createSellerAdapter, DEFAULTS, type Journal, type RemoteSigner, type RunningAdapter, type SellerAdapterConfig } from './seller-adapter-core.ts';
import { help, helpAsked } from './help.ts';
import { followReleases, releasesUrl, underWay } from './release.ts';

export * from './seller-adapter-core.ts';

export const config: SellerAdapterConfig = { ...DEFAULTS, template: fileURLToPath(new URL('./seller-adapter.template.json', import.meta.url)) };

export function loadConfig(file: string): SellerAdapterConfig {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new Error(`cannot read ${file}`);
  }
  let f: unknown;
  try {
    f = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not JSON`);
  }
  return configFrom(f, file, { beside: (p) => resolve(dirname(file), p), readText: (p) => readFileSync(p, 'utf8'), shippedTemplate: config.template });
}

export async function remoteSigner(url: string): Promise<RemoteSigner> {
  const base = url.replace(/\/+$/, '');
  const ask = async (path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, { method: body === undefined ? 'GET' : 'POST', ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), signal: AbortSignal.timeout(60_000) });
    return { status: res.status, body: (await res.json().catch(() => null)) as { [k: string]: unknown } | null };
  };
  const status = await ask('/v1/status');
  const address = String(status.body?.['sellingAddress'] ?? '');
  if (status.status !== 200 || !/^0x[0-9a-f]{40}$/.test(address)) throw new Error(`the signer at ${plain(base)} serves no selling address (status ${status.status})`);
  return {
    address,
    sign: async (request) => {
      const r = await ask('/v1/sign', request);
      const sig = r.body?.['signature'];
      if (r.status !== 200 || typeof sig !== 'string') throw new Error(`the signer refused the ${request.kind} (${plain(String(r.body?.['rule'] ?? r.status))}): ${plain(String(r.body?.['detail'] ?? '')).slice(0, 300)}`);
      return sig as `0x${string}`;
    },
  };
}

const READ_CAP_BYTES = 65_536 + 1;
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

async function asRequest(req: IncomingMessage): Promise<{ request: Request; cut: boolean }> {
  const url = new URL(req.url ?? '/', 'http://adapter');
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) for (const one of v) headers.append(k, one);
    else if (v !== undefined) headers.set(k, v);
  }
  const method = req.method ?? 'GET';
  if (method === 'GET' || method === 'HEAD') {
    req.resume();
    return { request: new Request(url, { method, headers }), cut: false };
  }
  const { body, cut } = await new Promise<{ body: Buffer; cut: boolean }>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (c: Buffer) => {
      chunks.push(c);
      size += c.length;
      if (size > READ_CAP_BYTES) {
        req.pause();
        req.off('data', onData);
        resolve({ body: Buffer.concat(chunks).subarray(0, READ_CAP_BYTES), cut: true });
      }
    };
    req.on('data', onData);
    req.once('end', () => resolve({ body: Buffer.concat(chunks), cut: false }));
    req.once('error', reject);
  });
  return { request: new Request(url, { method, headers, body }), cut };
}

export async function startSellerAdapter(c: SellerAdapterConfig, env: Readonly<Record<string, string | undefined>> = process.env): Promise<RunningAdapter> {
  const signer = env['CROW_SIGNER_URL'] ? await remoteSigner(env['CROW_SIGNER_URL']) : undefined;
  const core = await createSellerAdapter(c, env, {
    ...(signer ? { signer } : {}),
    readText: (p) => readFileSync(p, 'utf8'),
    shippedTemplate: config.template,
    loadJournal: () => (existsSync(c.journal) ? (JSON.parse(readFileSync(c.journal, 'utf8')) as Journal) : undefined),
    saveJournal: (journal) => {
      writeFileSync(`${c.journal}.tmp`, JSON.stringify(journal, null, 2), { mode: 0o600 });
      chmodSync(`${c.journal}.tmp`, 0o600);
      renameSync(`${c.journal}.tmp`, c.journal);
    },
    ...(typeof c.events === 'string' && c.events !== '' ? { appendEvent: (line: string) => appendFileSync(c.events!, line) } : {}),
    journalPath: resolve(c.journal),
  });
  const server = createServer((req, res) => {
    const answer = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));
    if (!METHODS.includes(req.method ?? '')) {
      req.resume();
      return void answer(405, { type: 'method_not_allowed', detail: 'this adapter serves POST /quote and GET /defaults' });
    }
    let cut = false;
    void asRequest(req)
      .then((r) => ((cut = r.cut), core.handle(r.request, new URL(r.request.url).pathname)))
      .then(async (response) => {
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
        if (cut) req.resume();
      })
      .catch((e: Error) => {
        if (res.headersSent) return void res.destroy();
        console.error(`${new Date().toISOString()} The adapter could not answer a request: ${plain(e.message)}.`);
        answer(500, { type: 'internal', detail: 'the adapter could not answer' });
      });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(c.port, '127.0.0.1', resolve);
  });
  const bound = server.address() as AddressInfo;
  const url = `http://${bound.address}:${bound.port}`;
  core.wake();
  core.announce(`serves POST ${url}/quote; journal ${plain(c.journal)}`);
  const releases = followReleases({
    url: releasesUrl((env['HOLDBACK_OPERATORS'] ?? '').split(','), env['CROW_RELEASES_URL']),
    log: (line) => (c.log ?? console.log)(`${new Date().toISOString()} ${plain(line)}`),
    open: () => core.deals().some((d) => underWay(d, Date.now())),
  });
  releases.tick();
  const timer = setInterval(() => {
    core.wake();
    releases.tick();
  }, c.pollMs);
  const following = new AbortController();
  if (c.inbox && core.card) {
    writeFileSync(c.inbox.card, `${JSON.stringify(core.card, null, 2)}\n`);
    console.log(`${new Date().toISOString()} Wrote the card ${plain(c.inbox.card)}: publish it on your own site, so a buyer's agent finds your address and the key it seals a proposal to.`);
    for (const api of (env['HOLDBACK_OPERATORS'] ?? '').split(',').filter(Boolean)) void followRequests(api, core, following.signal);
  }
  return {
    url,
    deals: core.deals,
    refusals: core.refusals,
    close: async () => {
      clearInterval(timer);
      releases.stop();
      following.abort();
      const closing = core.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await closing;
    },
  };
}

async function followRequests(api: string, core: { wake(): void; inboxToken?(api: string): Promise<string> }, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    try {
      const status = takeIn('GET /v1/status', (await (await fetch(`${api}/v1/status`, { signal })).json()) as { head?: { eventSeq?: number } });
      const from = Number(status.head?.eventSeq ?? 0) + 1;
      const res = await fetch(`${api}/v1/events?from=${from}`, { signal, headers: { authorization: await core.inboxToken!(api) } });
      if (!res.ok || !res.body) throw new Error(`the stream answered ${res.status}`);
      const reader = res.body.getReader();
      let text = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value, { stream: true });
        const blocks = text.split('\n\n');
        text = blocks.pop() ?? '';
        if (blocks.some((b) => /^event: request\.received$/m.test(b))) core.wake();
        if (text.length > 1_048_576) text = '';
      }
    } catch {
      if (signal.aborted) return;
    }
    await new Promise((r) => setTimeout(r, 10_000));
  }
}

export function stopOnSignals(started: () => RunningAdapter | undefined): void {
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      const adapter = started();
      if (adapter === undefined) {
        console.log(`${new Date().toISOString()} ${signal}: the adapter stops before it serves; the journal keeps every open deal.`);
        process.exit(0);
      }
      console.log(`${new Date().toISOString()} ${signal}: the adapter stops after the step in progress; the journal keeps every open deal.`);
      void adapter.close().then(() => process.exit(0));
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const sim = args.includes('--sim');
  const files = args.filter((a) => a !== '--sim');
  const asked = helpAsked(args);
  if (asked !== null) {
    (asked === 0 ? console.log : console.error)(help('seller-adapter', import.meta.url));
    process.exit(asked);
  }
  if (files.length !== 1 || files[0]!.startsWith('--')) {
    console.error(help('seller-adapter', import.meta.url));
    process.exit(2);
  }
  let adapter: RunningAdapter | undefined;
  stopOnSignals(() => adapter);
  try {
    const settings = loadConfig(files[0]!);
    let env: Readonly<Record<string, string | undefined>> = process.env;
    if (sim) {
      const at = process.env['HOLDBACK_SIM_URL'] ?? 'http://127.0.0.1:8780';
      const info = (await (await fetch(at)).json()) as { operators: string[] };
      const account = (await (await fetch(`${at}/accounts`, { method: 'POST' })).json()) as { privateKey: string };
      env = { ...process.env, HOLDBACK_KEY: account.privateKey, HOLDBACK_OPERATORS: info.operators.join(',') };
    }
    adapter = await startSellerAdapter(settings, env);
  } catch (e) {
    console.error(`seller-adapter: ${plain(told(e))}`);
    process.exit(2);
  }
}
