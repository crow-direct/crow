import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { openFiles } from './open-files.ts';
import { packFolder, type PackOptions } from './pack-files.ts';

export const HOST = 'https://files.example.com';
export const STORE = `${HOST}/deal-42/`;

export async function lockedStore() {
  const s = {
    held: new Map<string, Buffer>(),
    puts: [] as string[],
    failPuts: 0,
    grant: 's3cret' as string | null,
    get: null as ((path: string, res: ServerResponse) => boolean) | null,
    local: '',
    fetch: ((input: string, init?: RequestInit) => fetch(input.replace(HOST, s.local), init)) as typeof fetch,
    reset() {
      s.held.clear();
      s.puts.length = 0;
      s.failPuts = 0;
      s.grant = 's3cret';
      s.get = null;
    },
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://store');
    const answer = (status: number, body?: Buffer) => void res.writeHead(status).end(body);
    if (req.method === 'GET') {
      if (s.get?.(url.pathname, res)) return;
      return s.held.has(url.pathname) ? answer(200, s.held.get(url.pathname)) : answer(404);
    }
    if (req.method !== 'PUT') return answer(405);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    s.puts.push(url.pathname);
    if (s.grant === null ? !url.searchParams.has('X-Amz-Signature') || req.headers['x-amz-checksum-sha256'] !== Buffer.from(url.pathname.slice(-64), 'hex').toString('base64') : url.searchParams.get('grant') !== `${s.grant}-${url.pathname.slice(-64, -56)}`) return answer(403);
    if (s.failPuts > 0) return (s.failPuts--, answer(503));
    if (s.held.has(url.pathname)) return answer(409);
    if (createHash('sha256').update(body).digest('hex') !== url.pathname.slice(-64)) return answer(400);
    s.held.set(url.pathname, body);
    answer(201);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  s.local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return s;
}

export type Store = Awaited<ReturnType<typeof lockedStore>>;
export type PackOver = Partial<Omit<PackOptions, 'links'>> & { links?: 'none' | ((name: string) => string) };

export async function packWithOwner(at: string, store: Store, now: () => number, { links, ...over }: PackOver = {}) {
  const run = async (more: Partial<PackOptions>) => {
    const said: string[] = [];
    const code = await packFolder({ terms: join(at, 'terms.json'), folder: join(at, 'flight'), out: join(at, 'packed'), data: join(at, 'data.json'), fetch: store.fetch, say: (l) => void said.push(l), now, waitMs: 1, ...over, ...more });
    return { code, said: said.join('\n') };
  };
  const names = join(over.out ?? join(at, 'packed'), 'pieces.txt');
  if (links === 'none') return run({});
  if (!existsSync(names)) {
    const first = await run({});
    if (!first.said.includes('Next: send')) return first;
  }
  const linkOf = links ?? ((name: string) => `${STORE}${name}?grant=s3cret-${name.slice(0, 8)}`);
  const file = join(at, 'links.txt');
  writeFileSync(file, readFileSync(names, 'utf8').split('\n').filter(Boolean).map(linkOf).join('\n'));
  return run({ links: file });
}

export async function openFrom(at: string, store: Store, over: Partial<Parameters<typeof openFiles>[0]> = {}) {
  const said: string[] = [];
  const code = await openFiles({ terms: join(at, 'terms.json'), delivery: join(at, 'packed/delivery.json'), folder: join(at, 'got'), fetch: store.fetch, say: (l) => void said.push(l), waitMs: 1, ...over });
  return { code, said: said.join('\n') };
}
