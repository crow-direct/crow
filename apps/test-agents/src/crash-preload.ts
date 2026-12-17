import { appendFileSync } from 'node:fs';

const at = process.env['CRASH_AT'] ? new RegExp(process.env['CRASH_AT']) : null;
const mode = process.env['CRASH_MODE'] ?? 'kill';
const nth = Number(process.env['CRASH_NTH'] ?? 1);
const log = process.env['CRASH_LOG'];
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
  const res = await real(input, init);
  note(`${key} ${res.status}`);
  if (mode !== 'before' && at && at.test(key) && res.ok && ++seen === nth) {
    if (mode === 'kill') {
      note(`killed after ${key}`);
      process.kill(process.pid, 'SIGKILL');
    }
    note(`dropped the answer to ${key}`);
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
  }
  return res;
}) as typeof fetch;
