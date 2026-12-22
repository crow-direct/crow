import { appendFileSync, existsSync } from 'node:fs';

const at = process.env['CRASH_AT'] ? new RegExp(process.env['CRASH_AT']) : null;
const mode = process.env['CRASH_MODE'] ?? 'kill';
const nth = Number(process.env['CRASH_NTH'] ?? 1);
const delayMs = Number(process.env['CRASH_DELAY_MS'] ?? 0);
const host = process.env['CRASH_HOST'];
const until = process.env['CRASH_UNTIL'];
const log = process.env['CRASH_LOG'];
const forge = process.env['CRASH_FORGE'] ? new RegExp(process.env['CRASH_FORGE']) : null;
const swap = process.env['CRASH_SWAP'] ? (JSON.parse(process.env['CRASH_SWAP']) as [string, string]) : null;
const note = (line: string): void => void (log && appendFileSync(log, `${line}\n`));
let seen = 0;

const real = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  const key = `${method} ${url.pathname}`;
  if (mode === 'before' && at && at.test(key) && ++seen === nth) {
    note(`killed before ${key}`);
    process.kill(process.pid, 'SIGKILL');
  }
  if (mode === 'slow' && at && at.test(key) && ++seen === nth) {
    note(`held ${key} for ${delayMs} ms`);
    if (until) for (const end = Date.now() + delayMs; Date.now() < end && !existsSync(until); ) await new Promise((r) => setTimeout(r, 50));
    else await new Promise((r) => setTimeout(r, delayMs));
  }
  let res = await real(input, init);
  const idem = new Headers(init?.headers).get('idempotency-key');
  note(`${key} ${res.status}${idem ? ` key=${idem}` : ''}`);
  if (forge && forge.test(key) && res.ok && (!host || url.host === host)) {
    const text = await res.text();
    const forged = swap ? text.split(swap[0]).join(swap[1]) : text.replace(/("signature":"0x[0-9a-fA-F]{120})[0-9a-fA-F]{10}"/g, '$1ab12cd34e"');
    note(`forged ${key}`);
    res = new Response(forged, { status: res.status, headers: { 'content-type': 'application/json' } });
  }
  if ((mode === 'kill' || mode === 'drop') && at && at.test(key) && res.ok && ++seen === nth) {
    if (mode === 'kill') {
      note(`killed after ${key}`);
      process.kill(process.pid, 'SIGKILL');
    }
    note(`dropped the answer to ${key}`);
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
  }
  return res;
}) as typeof fetch;
