import { buildInfo, buildResponse, isBuildRead } from '../site/build-info.js';
import { secured } from '../demo-cloud/src/headers.ts';
import { LISTING_PATH, clientKey, listing } from './listing.js';

const LIMIT_TIMEOUT_MS = 100;
const LIMIT_RETRY_SEC = 60;
async function admitted(env, request) {
  if (!env.SIGNUP_LIMIT) return true;
  const client = clientKey(request.headers.get('cf-connecting-ip'));
  let timer;
  const open = new Promise((resolve) => (timer = setTimeout(() => resolve(true), LIMIT_TIMEOUT_MS)));
  try {
    return await Promise.race([env.SIGNUP_LIMIT.limit({ key: client }).then((r) => r.success, () => true), open]);
  } finally {
    clearTimeout(timer);
  }
}

const ALLOWED = ['https://crow.direct', 'https://www.crow.direct', 'https://escrow.stream', 'https://www.escrow.stream', 'https://npc.here.now', 'https://mighty-canvas-c3tc.here.now'];
const CANONICAL = 'https://join.crow.direct';
const FORWARDED = 'join.escrow.stream';
const MAX = Object.freeze({ body: 8192, name: 100, note: 2000 });
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/;

const cors = (origin) => ({
  'access-control-allow-origin': ALLOWED.includes(origin) ? origin : ALLOWED[0],
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
  vary: 'origin',
});
const json = (status, body, origin) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...cors(origin) } });

const isLocal = (host) => host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost');

export default {
  async fetch(request, env, ctx) {
    return secured(
      await route(request, env, ctx).catch((e) => {
        console.error(`crow-early-access: ${e instanceof Error ? e.message : String(e)}`);
        return json(500, { error: 'That didn’t go through. Please try again.' }, request.headers.get('origin') ?? '');
      }),
    );
  },
};

const WEBHOOK = /^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+$/;
const ALERT_TIMEOUT_MS = 5000;
async function alert(env, { email, name, note, page }) {
  const hook = env.CONTACT_WEBHOOK ?? '';
  if (hook === '') return;
  if (!WEBHOOK.test(hook)) return console.error('crow-early-access: CONTACT_WEBHOOK is not a Slack incoming webhook address, so no alert was posted');
  const text = [`${name || 'Someone'} (${email}) wrote to Crow from crow.direct${page}`, note].filter(Boolean).join('\n\n');
  const body = { text: 'A new message on crow.direct', blocks: [{ type: 'section', text: { type: 'plain_text', emoji: false, text } }] };
  const status = await fetch(hook, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(ALERT_TIMEOUT_MS), headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.status, (e) => e?.name ?? 'error');
  if (status !== 200) console.error(`crow-early-access: Slack did not take the alert (${status}); the message is stored`);
}

async function route(request, env, ctx) {
  const origin = request.headers.get('origin') ?? '';
  const url = new URL(request.url);
  if (url.protocol === 'http:' && !isLocal(url.hostname)) return Response.redirect(`https://${url.host}${url.pathname}${url.search}`, request.method === 'GET' || request.method === 'HEAD' ? 301 : 308);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(origin) });
  if (url.hostname === FORWARDED && !(request.method === 'POST' && ALLOWED.includes(origin))) {
    return Response.redirect(`${CANONICAL}${url.pathname}${url.search}`, request.method === 'GET' || request.method === 'HEAD' ? 301 : 308);
  }
  if (isBuildRead(request, '/version.json')) return buildResponse(buildInfo({ worker: 'crow-early-access', commit: env.BUILD_COMMIT, metadata: env.CF_VERSION_METADATA }), request.method);
  const write = request.method === 'POST' && (url.pathname === LISTING_PATH || url.pathname === '/early-access');
  if (write && !(await admitted(env, request))) {
    const refusal = json(429, { error: 'Too many sign-ups from this address. Please try again in a minute.' }, origin);
    refusal.headers.set('retry-after', String(LIMIT_RETRY_SEC));
    return refusal;
  }
  if (url.pathname === LISTING_PATH) return listing(request, env);
  if (url.pathname !== '/early-access' || request.method !== 'POST') return json(404, { error: 'not found' }, origin);
  if (!ALLOWED.includes(origin)) return json(403, { error: 'sign up from the ’crow site' }, origin);
  const raw = await request.text();
  if (raw.length > MAX.body) return json(413, { error: `That message is too long. Please keep it under ${MAX.note} characters.` }, origin);
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return json(400, { error: 'send JSON: {"email": "…"}' }, origin);
  }
  if (body && typeof body.company === 'string' && body.company !== '') return json(200, { ok: true }, origin);
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (email.length > 254 || !EMAIL.test(email)) return json(400, { error: 'That doesn’t look like an email address.' }, origin);
  const typed = (v) => (typeof v === 'string' ? v.trim() : '');
  const name = typed(body.name), note = typed(body.note);
  if (name.length > MAX.name) return json(400, { error: `Please keep the name under ${MAX.name} characters.` }, origin);
  if (note.length > MAX.note) return json(400, { error: `That message is too long. Please keep it under ${MAX.note} characters.` }, origin);
  const at = new Date().toISOString(), page = typeof body.page === 'string' ? body.page.slice(0, 120) : '';
  if (name !== '' || note !== '') await env.EMAILS.put(`message:${at}:${crypto.randomUUID()}`, JSON.stringify({ at, email, name, note, page }));
  const key = `email:${email}`;
  const known = await env.EMAILS.get(key);
  if (!known) await env.EMAILS.put(key, JSON.stringify({ at, page }));
  if (!known || name !== '' || note !== '') {
    const posted = alert(env, { email, name, note, page });
    if (ctx) ctx.waitUntil(posted);
    else await posted;
  }
  return json(200, name !== '' || note !== '' ? { ok: true, message: true } : { ok: true }, origin);
}
