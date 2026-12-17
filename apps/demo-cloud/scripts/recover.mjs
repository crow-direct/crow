import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const USAGE = `usage: node apps/demo-cloud/scripts/recover.mjs <step>
  stop                      stop the service: a fresh RECOVERY_KEY on the Worker, kept in a file only you can read
  look [--at <time>]        what is stored now, and the bookmark for a time in the last 30 days (2026-12-17T09:30:00Z)
  restore --bookmark <b>    set the stored data back to a bookmark that look printed
  start                     delete RECOVERY_KEY; the service takes requests and works again
options: --worker <name> (holdback-op1), --url <origin> (https://api.crow.direct)`;

const [step, ...rest] = process.argv.slice(2);
const o = { worker: 'holdback-op1', url: 'https://api.crow.direct' };
for (let i = 0; i < rest.length; i += 2) {
  const name = /^--(at|bookmark|worker|url)$/.exec(rest[i])?.[1];
  if (!name || rest[i + 1] === undefined) fail(USAGE, 2);
  o[name] = rest[i + 1];
}
if (!['stop', 'look', 'restore', 'start'].includes(step) || !/^[a-z0-9-]+$/.test(o.worker) || (step === 'restore' && !o.bookmark)) fail(USAGE, 2);

const root = new URL('../../../', import.meta.url);
const keyFile = join(homedir(), `.${o.worker}-recovery-key`);

function fail(text, code = 1) {
  console.error(text);
  process.exit(code);
}

function wrangler(args, input) {
  const r = spawnSync('pnpm', ['exec', 'wrangler', ...args, '--name', o.worker], { cwd: root, input, stdio: ['pipe', 'inherit', 'inherit'] });
  if (r.status !== 0) fail(`wrangler ${args.slice(0, 2).join(' ')} failed (exit ${r.status}); nothing else was done`);
}

async function stopped() {
  const res = await fetch(new URL('/v1/status', o.url)).catch(() => null);
  return res?.status === 503 && (await res.json().catch(() => null))?.title === 'Stopped for recovery';
}

async function waitFor(want, seconds) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await new Promise((r) => setTimeout(r, 3000))) if ((await stopped()) === want) return true;
  return false;
}

async function ask(body) {
  if (!existsSync(keyFile)) fail(`no recovery key at ${keyFile}: run stop first, on this machine`);
  const res = await fetch(new URL('/recovery', o.url), { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${readFileSync(keyFile, 'utf8').trim()}` }, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) fail(`${o.url} answered ${res.status}: ${text}`);
  return JSON.parse(text);
}

if (step === 'stop') {
  const key = randomBytes(32).toString('hex');
  writeFileSync(keyFile, `${key}\n`, { mode: 0o600, flag: existsSync(keyFile) ? 'w' : 'wx' });
  wrangler(['secret', 'put', 'RECOVERY_KEY'], key);
  if (!(await waitFor(true, 360))) fail(`${o.url} does not answer "Stopped for recovery" after 6 minutes: it may still be writing. Do not restore yet`);
  console.log(`Stopped. ${o.url} answers 503, no judge or timeout runs, and deadlines on the chain go on. The key is in ${keyFile}.`);
} else if (step === 'look') {
  console.log(JSON.stringify(await ask({ action: 'look', ...(o.at ? { at: o.at } : {}) }), null, 2));
} else if (step === 'restore') {
  const { undo } = await ask({ action: 'restore', bookmark: o.bookmark });
  console.log(`Restoring. To undo it: node apps/demo-cloud/scripts/recover.mjs restore --bookmark ${undo}\nWait 10 s, then run look and compare it with what you expect before you run start.`);
} else {
  wrangler(['secret', 'delete', 'RECOVERY_KEY'], 'y\n');
  if (!(await waitFor(false, 360))) fail(`${o.url} still answers "Stopped for recovery" after 6 minutes: check that the Worker's newest version is live`);
  rmSync(keyFile, { force: true });
  console.log(`Started. ${o.url} takes requests again, and the key file is gone.`);
}
