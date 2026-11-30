export const LISTING_PATH = '/listing';
export const LISTING_PREFIX = 'listing:';
export const LIMITS = Object.freeze({ bodyBytes: 1024, websiteChars: 200, perClientPerHour: 10, perDay: 500 });
const LOCAL_ENDINGS = ['.localhost', '.local', '.internal', '.home.arpa'];
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });

export function websiteOf(text) {
  if (typeof text !== 'string' || text === '') return { error: "website is a site's https address, such as https://your-site.example" };
  let u;
  try {
    u = new URL(text);
  } catch {
    return { error: "website is not an address: give a site's https address, such as https://your-site.example" };
  }
  if (u.protocol !== 'https:') return { error: 'website must start with https://' };
  if (u.username !== '' || u.password !== '') return { error: 'website must carry no user name or password' };
  if (u.port !== '') return { error: 'website must carry no port' };
  if (u.pathname !== '/' || u.href.includes('?') || u.href.includes('#')) return { error: "website is the site's own address and nothing after it: no path, no query and no fragment" };
  const host = u.hostname;
  if (host.startsWith('[') || /^\d+(\.\d+){3}$/.test(host)) return { error: 'website must name a site, not an IP address' };
  if (!host.includes('.') || !host.split('.').every((label) => LABEL.test(label))) return { error: 'website must be a public name of letters, digits, dots and hyphens, such as your-site.example' };
  if (host === 'localhost' || LOCAL_ENDINGS.some((end) => host.endsWith(end))) return { error: 'website must be a public name, such as your-site.example' };
  if (u.href.length > LIMITS.websiteChars) return { error: `website must be at most ${LIMITS.websiteChars} characters` };
  return { website: u.href };
}

export function clientKey(ip) {
  const text = String(ip ?? '').trim().toLowerCase();
  if (text === '') return 'unknown';
  const inside = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (inside) return inside[1];
  if (!text.includes(':')) return text;
  const [head, tail = ''] = text.split('::');
  const left = head === '' ? [] : head.split(':');
  const right = text.includes('::') ? (tail === '' ? [] : tail.split(':')) : [];
  const groups = [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right].slice(0, 4);
  return `${groups.map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

export function makeLimiter(limits = LIMITS) {
  const clients = new Map();
  let day = { start: 0, count: 0 };
  return {
    take(client, nowMs) {
      const dayStart = Math.floor(nowMs / DAY_MS) * DAY_MS;
      if (day.start !== dayStart) day = { start: dayStart, count: 0 };
      if (clients.size > 10_000) for (const [k, c] of clients) if (nowMs - c.start >= HOUR_MS) clients.delete(k);
      let c = clients.get(client);
      if (!c || nowMs - c.start >= HOUR_MS) c = { start: nowMs, count: 0 };
      if (c.count >= limits.perClientPerHour) return { ok: false, retryAfterSec: Math.ceil((c.start + HOUR_MS - nowMs) / 1000) };
      if (day.count >= limits.perDay) return { ok: false, retryAfterSec: Math.ceil((dayStart + DAY_MS - nowMs) / 1000) };
      c.count += 1;
      day.count += 1;
      clients.set(client, c);
      return { ok: true };
    },
  };
}
const LIMITER = makeLimiter();

async function readCapped(stream, max) {
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

export async function listing(request, env, deps = {}) {
  if (request.method !== 'POST') return json(405, { error: 'send a POST' }, { allow: 'POST' });
  if (request.headers.get('origin') !== null) return json(403, { error: 'the list takes a request from the setup command, not from a web page' });
  if (!/^application\/json\s*(;|$)/i.test(request.headers.get('content-type') ?? '')) return json(400, { error: 'send JSON: {"website": "https://..."}' });
  const bytes = request.body ? await readCapped(request.body, LIMITS.bodyBytes) : new Uint8Array();
  if (bytes === null) return json(413, { error: `the body is limited to ${LIMITS.bodyBytes} bytes`, maxBytes: LIMITS.bodyBytes });
  let body;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return json(400, { error: 'send JSON: {"website": "https://..."}' });
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return json(400, { error: 'send one JSON object with website' });
  if (Object.keys(body).some((k) => k !== 'website')) return json(400, { error: 'send website and nothing else: the list keeps no other field' });
  const w = websiteOf(body.website);
  if (w.error) return json(400, { error: w.error });

  const now = (deps.now ?? Date.now)();
  const turn = (deps.limiter ?? LIMITER).take(clientKey(request.headers.get('cf-connecting-ip')), now);
  if (!turn.ok) return json(429, { error: 'too many listings from this client, or for today; nothing was stored, and no deal depends on the list', retryAfterSec: turn.retryAfterSec }, { 'retry-after': String(turn.retryAfterSec) });

  const key = `${LISTING_PREFIX}${w.website}`;
  const stored = await env.EMAILS.get(key);
  await env.EMAILS.put(key, stored ?? JSON.stringify({ website: w.website, receivedOn: new Date(now).toISOString().slice(0, 10) }));
  return json(200, { ok: true, website: w.website });
}
