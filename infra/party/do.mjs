import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const API = 'https://api.digitalocean.com/v2';
export const TOKEN_VAR = 'DIGITALOCEAN_ACCESS_TOKEN';
export const PARTY_TAG = 'party';
export const DEFAULTS = Object.freeze({ region: 'fra1', size: 's-2vcpu-4gb', image: 'ubuntu-24-04-x64' });

const RUN = /^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$/;
export const isRun = (r) => typeof r === 'string' && RUN.test(r);
export const runTag = (run) => `run-${run}`;
export const machineName = (run, role) => `party-${run}-${role}`;
export const ROLES = Object.freeze(['buyer', 'seller']);

export function selectForDeletion(droplets, { tag, prefix = 'party-', olderThanMs, now = Date.now() }) {
  if (!tag) throw new Error('selectForDeletion needs a tag');
  const take = [];
  const leave = [];
  for (const d of droplets) {
    const tags = Array.isArray(d.tags) ? d.tags : [];
    const why = [];
    if (!tags.includes(PARTY_TAG)) why.push(`no ${PARTY_TAG} tag`);
    if (!tags.includes(tag)) why.push(`no ${tag} tag`);
    if (typeof d.name !== 'string' || !d.name.startsWith(prefix)) why.push(`name does not start with ${prefix}`);
    if (olderThanMs !== undefined) {
      const born = Date.parse(d.created_at ?? '');
      if (!Number.isFinite(born)) why.push('no creation time');
      else if (now - born < olderThanMs) why.push('younger than the stated age');
    }
    (why.length ? leave : take).push(why.length ? { droplet: d, why } : d);
  }
  return { take, leave };
}

export const publicV4 = (d) => d?.networks?.v4?.find((n) => n.type === 'public')?.ip_address;

export function md5Fingerprint(publicKeyLine) {
  const blob = String(publicKeyLine).trim().split(/\s+/)[1];
  if (!blob || !/^[A-Za-z0-9+/]+=*$/.test(blob)) throw new Error('not an OpenSSH public key line');
  return createHash('md5').update(Buffer.from(blob, 'base64')).digest('hex').match(/../g).join(':');
}
export const fingerprintOfFile = (path) => md5Fingerprint(readFileSync(path, 'utf8'));

export function describe(method, path, body) {
  const lines = [`${method} ${API}${path}`, `  Authorization: Bearer <${TOKEN_VAR}, not shown>`];
  if (body !== undefined) {
    const shown = { ...body };
    if (typeof shown.user_data === 'string') shown.user_data = `<infra/party/cloud-init.yaml, ${Buffer.byteLength(body.user_data)} bytes>`;
    lines.push(`  Content-Type: application/json`, ...JSON.stringify(shown, null, 2).split('\n').map((l) => `  ${l}`));
  }
  return lines.join('\n');
}

export function client({ token, fetch: f = globalThis.fetch, dryRun = false, log = (l) => console.log(l) }) {
  if (!dryRun && (!token || token.startsWith('op://'))) throw new Error(`${TOKEN_VAR} is not set: run under infra/dev-host/with-keys.sh or op run with config/secrets/dev-host.refs`);
  async function call(method, path, body) {
    if (dryRun) { log(describe(method, path, body)); return { dry: true, status: 0 }; }
    const r = await f(`${API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    let json;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
    return { status: r.status, json };
  }
  async function listByTag(tag) {
    const all = [];
    let path = `/droplets?tag_name=${encodeURIComponent(tag)}&per_page=200`;
    for (let page = 1; page <= 50; page++) {
      const r = await call('GET', `${path}&page=${page}`);
      if (r.dry) return { dry: true, droplets: [] };
      if (r.status !== 200) return { status: r.status, droplets: all };
      all.push(...(r.json?.droplets ?? []));
      if (!r.json?.links?.pages?.next) return { status: 200, droplets: all };
    }
    return { status: 200, droplets: all, truncated: true };
  }
  async function listAll() {
    const all = [];
    for (let page = 1; page <= 50; page++) {
      const r = await call('GET', `/droplets?per_page=200&page=${page}`);
      if (r.dry) return { dry: true, droplets: [] };
      if (r.status !== 200) return { status: r.status, droplets: all };
      all.push(...(r.json?.droplets ?? []));
      if (!r.json?.links?.pages?.next) return { status: 200, droplets: all };
    }
    return { status: 200, droplets: all, truncated: true };
  }
  return { call, listByTag, listAll };
}

export function parseAge(s) {
  const m = /^([0-9]{1,6})(m|h|d)$/.exec(String(s ?? ''));
  if (!m) return undefined;
  return Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2]];
}

export function parseArgs(argv, { values = [], switches = [] }) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { o._.push(a); continue; }
    const k = a.slice(2);
    if (switches.includes(k)) o[k] = true;
    else if (values.includes(k) && i + 1 < argv.length) o[k] = argv[++i];
    else throw new Error(`unknown or incomplete option ${a.slice(0, 40)}`);
  }
  return o;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
