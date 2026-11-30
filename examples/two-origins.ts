import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { PublicWorld } from '@holdback/demo-cloud';

export interface TwoOriginsOptions {
  tickMs?: number | undefined;
  client?: string | undefined;
  keepContentLength?: boolean;
  rewrite?: ((node: number, path: string, body: string) => string | undefined) | undefined;
}

export interface TwoOrigins {
  urls: [string, string];
  requests: string[];
  close(): Promise<void>;
}

export async function serveTwoOrigins(world: Pick<PublicWorld, 'fetch' | 'work'>, o: TwoOriginsOptions = {}): Promise<TwoOrigins> {
  const requests: string[] = [];
  const server: Server = createServer(async (req, res) => {
    const host = req.headers.host ?? '';
    const node = host.startsWith('localhost') ? 1 : 0;
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = ['GET', 'HEAD'].includes(req.method ?? 'GET') ? undefined : Buffer.concat(chunks);
    if (body) requests.push(`${req.method} ${req.url}`);
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([, v]) => typeof v === 'string')) as Record<string, string>;
    const r = await world.fetch(new Request(`http://${host}${req.url}`, { method: req.method ?? 'GET', headers, ...(body ? { body } : {}) }), { node, origin: `http://${host}`, client: o.client ?? req.socket.remoteAddress ?? 'unknown' });
    const out = Buffer.from(await r.arrayBuffer());
    const text = o.rewrite && r.ok ? o.rewrite(node, req.url ?? '', out.toString()) : undefined;
    res.writeHead(r.status, Object.fromEntries([...r.headers].filter(([k]) => o.keepContentLength || k !== 'content-length')));
    res.end(text ?? out);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  let ticking = o.tickMs !== undefined;
  const loop = (async () => {
    while (ticking) {
      await world.work();
      await new Promise((r) => setTimeout(r, o.tickMs));
    }
  })();
  return {
    urls: [`http://127.0.0.1:${port}`, `http://localhost:${port}`],
    requests,
    close: async () => {
      ticking = false;
      await loop;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
    },
  };
}
