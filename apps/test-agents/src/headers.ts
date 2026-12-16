import { createHash } from 'node:crypto';
import { API_HEADERS } from '../../demo-cloud/src/headers.ts';

export const CARD_STYLE = 'body{font:16px/1.5 -apple-system,system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem;color:#121a26;background:#ffffff}code{font-size:.9em;word-break:break-all}';

export const CARD_POLICY = [
  "default-src 'none'",
  `style-src 'sha256-${createHash('sha256').update(CARD_STYLE, 'utf8').digest('base64')}'`,
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const isPage = (r: Response): boolean => /^text\/html\b/i.test((r.headers.get('content-type') ?? '').trim());

export function secured(response: Response): Response {
  const out = new Response(response.body, response);
  for (const [k, v] of Object.entries(API_HEADERS)) out.headers.set(k, v);
  if (isPage(response)) {
    out.headers.set('content-security-policy', CARD_POLICY);
    out.headers.set('cross-origin-opener-policy', 'same-origin');
  }
  return out;
}

const isLocal = (host: string): boolean => host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost');

export function toHttps(request: Request): Response | null {
  const url = new URL(request.url);
  if (url.protocol !== 'http:' || isLocal(url.hostname)) return null;
  return Response.redirect(`https://${url.host}${url.pathname}${url.search}`, request.method === 'GET' || request.method === 'HEAD' ? 301 : 308);
}
