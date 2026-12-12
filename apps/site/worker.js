import { buildInfo, buildResponse, isBuildRead } from './build-info.js';
import { STATUS_PATH, statusResponse } from './status.js';
import { inlineHashes, isPage, secured } from './headers.js';

const CANONICAL = 'https://crow.direct';
const SECURITY_TXT = '/.well-known/security.txt';
const FORWARDED = new Set(['escrow.stream', 'www.escrow.stream']);
export const RETIRED = new Map([['/demo', '/'], ['/visualdemo', '/'], ['/crow.png', '/crow-mark.svg'], ['/crow-2x.webp', '/crow-mark.svg'], ['/favicon.png', '/icon-192.png']]);
export function retiredTarget(pathname) {
  for (const [from, to] of RETIRED) if (pathname === from || pathname.startsWith(`${from}/`) || pathname === `${from}.html`) return to;
  return null;
}
const isLocal = (host) => host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost');

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const response = await route(request, env, ctx, url);
    return secured(response, { hashes: isPage(response) ? await inlineHashes(request, env) : null });
  },
};

async function route(request, env, ctx, url) {
  if (url.protocol === 'http:' && !isLocal(url.hostname)) return Response.redirect(`${FORWARDED.has(url.hostname) ? CANONICAL : `https://${url.host}`}${url.pathname}${url.search}`, 301);
  if (FORWARDED.has(url.hostname)) return Response.redirect(`${CANONICAL}${url.pathname}${url.search}`, 301);
  const retired = retiredTarget(url.pathname);
  if (retired) return Response.redirect(`${url.origin}${retired}`, 301);
  if (isBuildRead(request, '/version.json')) return buildResponse(buildInfo({ worker: 'crow-site', commit: await builtCommit(request, env), metadata: env.CF_VERSION_METADATA }), request.method);
  if (url.pathname === STATUS_PATH) return statusResponse(request, { cache: globalThis.caches?.default, waitUntil: (p) => ctx?.waitUntil(p) });
  if (url.pathname === SECURITY_TXT) return withCharset(await env.ASSETS.fetch(new Request(new URL('/security.txt', url).href, request)));
  return withCharset(await env.ASSETS.fetch(request));
}

async function builtCommit(request, env) {
  try {
    const r = await env.ASSETS.fetch(new Request(request.url));
    return r.status === 200 ? (await r.json())?.commit ?? null : null;
  } catch {
    return null;
  }
}

const CHARSET = new Map([['text/plain', 'text/plain; charset=utf-8'], ['text/javascript', 'text/javascript; charset=utf-8'], ['application/javascript', 'text/javascript; charset=utf-8']]);
export function withCharset(response) {
  const type = (response.headers.get('content-type') ?? '').trim().toLowerCase();
  const named = CHARSET.get(type);
  if (!named) return response;
  const out = new Response(response.body, response);
  out.headers.set('content-type', named);
  return out;
}
