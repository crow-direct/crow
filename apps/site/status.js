export const STATUS_PATH = '/status/operators.json';
export const OPERATORS = Object.freeze([
  { id: 'op1', url: 'https://api.crow.direct' },
  { id: 'op2', url: 'https://api2.crow.direct' },
]);
export const DISCOVERY = '/.well-known/holdback.json';
export const CACHE_SEC = 15;
export const TIMEOUT_MS = 5000;

export async function checkOperator({ id, url }, { fetcher = fetch, now = Date.now } = {}) {
  const t0 = now();
  try {
    const r = await fetcher(`${url}${DISCOVERY}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const ms = now() - t0;
    if (r.status !== 200) return { id, url, state: 'down', status: r.status, ms, reason: `answered HTTP ${r.status}` };
    const body = await r.json().catch(() => null);
    if (!body || typeof body.operatorId !== 'string' || typeof body.apiVersion !== 'string') return { id, url, state: 'down', status: 200, ms, reason: 'answered 200, but not with its discovery document' };
    return { id, url, state: 'operational', status: 200, ms, operatorId: body.operatorId, chainId: body.domain?.chainId ?? null };
  } catch (e) {
    return { id, url, state: 'down', status: 0, ms: now() - t0, reason: e?.name === 'TimeoutError' ? `no answer in ${TIMEOUT_MS / 1000} s` : 'no answer' };
  }
}

export async function operatorsStatus(o = {}) {
  const now = o.now ?? Date.now;
  const operators = await Promise.all(OPERATORS.map((op) => checkOperator(op, o)));
  return { checkedAt: new Date(now()).toISOString(), operators };
}

export async function statusResponse(request, { cache, waitUntil = () => {}, ...o } = {}) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('GET or HEAD only\n', { status: 405, headers: { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' } });
  const key = new Request(new URL(STATUS_PATH, request.url).href);
  let response = cache ? await cache.match(key) : undefined;
  if (!response) {
    response = new Response(`${JSON.stringify(await operatorsStatus(o), null, 2)}\n`, {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': `public, max-age=${CACHE_SEC}`, 'access-control-allow-origin': '*' },
    });
    if (cache) waitUntil(cache.put(key, response.clone()));
  }
  return request.method === 'HEAD' ? new Response(null, response) : response;
}
