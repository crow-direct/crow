export const HASHES_PATH = '/csp-hashes.json';
const CONNECT = ['https://join.crow.direct', 'https://eth-sepolia.blockscout.com'];

export const COMMON = Object.freeze({
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=(), browsing-topics=()',
});

const NOT_A_PAGE = Object.freeze({
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  'cross-origin-resource-policy': 'cross-origin',
});

const FONT = Object.freeze({ 'cross-origin-resource-policy': 'same-origin', 'cache-control': 'public, max-age=604800' });
const isFont = (response) => response.status === 200 && /^font\//i.test((response.headers.get('content-type') ?? '').trim());

const quoted = (hashes) => (hashes ?? []).map((h) => `'${h}'`);

export function contentSecurityPolicy(hashes) {
  const styles = ["'self'", ...quoted(hashes?.styles)];
  return [
    "default-src 'none'",
    `script-src ${["'self'", ...quoted(hashes?.scripts)].join(' ')}`,
    `style-src ${styles.join(' ')}`,
    "img-src 'self'",
    "font-src 'self'",
    `connect-src 'self' ${CONNECT.join(' ')}`,
    "manifest-src 'self'",
    "form-action 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

export const isPage = (response) => /^text\/html\b/i.test((response.headers.get('content-type') ?? '').trim());

export function secured(response, { hashes }) {
  const out = new Response(response.body, response);
  for (const [k, v] of Object.entries(COMMON)) out.headers.set(k, v);
  if (isPage(response)) {
    out.headers.set('content-security-policy', contentSecurityPolicy(hashes));
    out.headers.set('cross-origin-opener-policy', 'same-origin');
    out.headers.set('cross-origin-resource-policy', 'same-origin');
  } else {
    for (const [k, v] of Object.entries(NOT_A_PAGE)) out.headers.set(k, v);
    if (isFont(response)) for (const [k, v] of Object.entries(FONT)) out.headers.set(k, v);
  }
  return out;
}

const SHA256 = /^sha256-[A-Za-z0-9+/]{43}=$/;
export function parseHashes(value) {
  const ok = (a) => Array.isArray(a) && a.every((h) => typeof h === 'string' && SHA256.test(h));
  return value && ok(value.scripts) && ok(value.styles) ? { scripts: value.scripts, styles: value.styles } : null;
}

let cached;
export function inlineHashes(request, env) {
  if (cached) return cached;
  const reading = (async () => {
    const r = await env.ASSETS.fetch(new Request(new URL(HASHES_PATH, request.url).href));
    const parsed = r.status === 200 ? parseHashes(await r.json()) : null;
    if (!parsed) throw new Error(`${HASHES_PATH} answered ${r.status} or not in the shape site/csp.mjs writes`);
    return parsed;
  })();
  const settled = reading.catch((e) => {
    if (cached === settled) cached = undefined;
    console.error(`crow-site: no inline hashes, so pages run no inline script or style: ${e.message}`);
    return null;
  });
  cached = settled;
  return settled;
}

export function forgetHashes() {
  cached = undefined;
}
