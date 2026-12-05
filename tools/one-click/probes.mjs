import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const q1 = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

export const ADDRESS = /(^|[^0-9a-fA-F])0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/;

const CURL_VALUE_FLAGS = new Set('AbcCDeEhHKmoPQrtuUwxYyz'.split(''));
export function curlMethodOf(argv) {
  const words = String(argv).trim().split(/\s+/).filter(Boolean);
  let explicit = null;
  let body = false;
  let get = false;
  let head = false;
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    if (w === '--request') explicit = words[i + 1] ?? null;
    else if (w.startsWith('--request=')) explicit = w.slice('--request='.length);
    else if (/^--(data|json|form|upload-file)/.test(w)) body = true;
    else if (w === '--get') get = true;
    else if (w === '--head') head = true;
    else if (/^-[^-]/.test(w)) {
      for (let j = 1; j < w.length; j += 1) {
        const c = w[j];
        if (c === 'X') {
          explicit = w.slice(j + 1) || (words[i + 1] ?? null);
          break;
        }
        if (c === 'd' || c === 'F' || c === 'T') {
          body = true;
          break;
        }
        if (c === 'G') get = true;
        else if (c === 'I') head = true;
        else if (CURL_VALUE_FLAGS.has(c)) break;
      }
    }
  }
  if (explicit && /^[A-Za-z]{1,16}$/.test(explicit)) return explicit.toUpperCase();
  return get ? 'GET' : head ? 'HEAD' : body ? 'POST' : 'GET';
}

export function writeFetchProbe(dir) {
  mkdirSync(dir, { recursive: true });
  const log = join(dir, 'fetch.jsonl');
  const path = join(dir, 'fetch-log.mjs');
  writeFileSync(
    path,
    `// Logs each fetch() for a benchmark run (T-412): method, origin, path (no query), status, ms, and whether the query
// holds an address (T-473), never the query itself. Responses are unchanged.
import { appendFileSync } from 'node:fs';
const orig = globalThis.fetch;
const ADDRESS = ${ADDRESS};
if (typeof orig === 'function') {
  globalThis.fetch = async function (input, init) {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
    let where = { origin: null, path: null, queryHasAddress: false };
    try { const u = new URL(href); where = { origin: u.origin, path: u.pathname, queryHasAddress: ADDRESS.test(u.search) }; } catch {}
    const method = String(init?.method ?? input?.method ?? 'GET').toUpperCase();
    const t = Date.now();
    try {
      const r = await orig.call(this, input, init);
      try { appendFileSync(${JSON.stringify(log)}, JSON.stringify({ at: t, ms: Date.now() - t, method, ...where, status: r.status }) + '\\n'); } catch {}
      return r;
    } catch (e) {
      try { appendFileSync(${JSON.stringify(log)}, JSON.stringify({ at: t, ms: Date.now() - t, method, ...where, status: null }) + '\\n'); } catch {}
      throw e;
    }
  };
}
`,
  );
  return { path, log };
}

export function writeShellProbes(dir, fetchProbe, nodePath = process.execPath) {
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const curlLog = join(dir, 'curl.log');
  writeFileSync(
    join(bin, 'curl'),
    `#!/bin/sh
# Logs each curl call for a benchmark run (T-412), then runs the system curl with a header dump. Output is unchanged.
hdr=${q1(dir)}/curl-hdr-$$-$(date +%s).txt
printf '%s\\t%s\\t' "$(date +%s)" "$hdr" >> ${q1(curlLog)}
printf '%s ' "$@" | tr '\\n' ' ' >> ${q1(curlLog)}
printf '\\n' >> ${q1(curlLog)}
/usr/bin/curl -D "$hdr" "$@"
`,
  );
  chmodSync(join(bin, 'curl'), 0o755);
  writeFileSync(join(bin, 'node'), `#!/bin/sh\nexec ${q1(nodePath)} --import=${q1(fetchProbe)} "$@"\n`);
  chmodSync(join(bin, 'node'), 0o755);
  return { bin, curlLog };
}

export function readCalls({ fetchLog = null, curlLog = null } = {}) {
  const calls = [];
  if (fetchLog && existsSync(fetchLog)) {
    for (const line of readFileSync(fetchLog, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        calls.push({ via: 'fetch', at: Number.isSafeInteger(e.at) ? e.at : null, method: String(e.method ?? 'GET'), origin: e.origin ?? null, path: e.path ?? null, status: Number.isSafeInteger(e.status) ? e.status : null, queryHasAddress: e.queryHasAddress === true });
      } catch {
      }
    }
  }
  if (curlLog && existsSync(curlLog)) {
    for (const line of readFileSync(curlLog, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const [sec, hdr, argv = ''] = line.split('\t');
      const at = /^\d{1,13}$/.test(sec) ? Number(sec) * 1000 : null;
      const urls = argv.match(/https?:\/\/[^\s'"]+/g) ?? [];
      const method = curlMethodOf(argv);
      let statuses = [];
      try {
        statuses = (readFileSync(hdr, 'utf8').match(/^HTTP\/[\d.]+\s+(\d{3})/gm) ?? []).map((s) => Number(s.split(/\s+/)[1]));
      } catch {
        statuses = [];
      }
      for (const [i, href] of urls.entries()) {
        let where = { origin: null, path: null, queryHasAddress: false };
        try {
          const u = new URL(href);
          where = { origin: u.origin, path: u.pathname, queryHasAddress: ADDRESS.test(u.search) };
        } catch {
        }
        calls.push({ via: 'curl', at, method, ...where, status: statuses[i] ?? statuses[statuses.length - 1] ?? null });
      }
    }
  }
  return calls;
}

export const MARKER_FILE = 'first-deal.started';

export function markerFilesUnder(dir, depth = 4) {
  const found = [];
  const walk = (d, left) => {
    let entries = [];
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (found.length >= 20) return;
      const p = join(d, e.name);
      if (e.isFile() && e.name === MARKER_FILE) {
        try {
          if (statSync(p).size <= 4096) found.push(readFileSync(p, 'utf8'));
        } catch {
        }
      } else if (e.isDirectory() && left > 0 && e.name !== 'node_modules') walk(p, left - 1);
    }
  };
  walk(dir, depth);
  return found;
}
