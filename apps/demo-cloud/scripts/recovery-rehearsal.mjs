import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const WORKER = 'crow-recovery-rehearsal';
const url = process.argv[2];
if (!url || !new URL(url).hostname.match(/^(crow-recovery-rehearsal\.[a-z0-9-]+\.workers\.dev|127\.0\.0\.1)$/)) {
  console.error(`usage: node apps/demo-cloud/scripts/recovery-rehearsal.mjs https://${WORKER}.<your subdomain>.workers.dev\nIt refuses any other host, so it cannot reach the live service.`);
  process.exit(2);
}
const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const began = Date.now();
const say = (text) => console.log(`[${String(Math.round((Date.now() - began) / 1000)).padStart(4)} s] ${text}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function check(ok, text) {
  say(`${ok ? 'PASS' : 'FAIL'} ${text}`);
  if (!ok) process.exit(1);
}

function recover(...args) {
  const r = spawnSync(process.execPath, [here('./recover.mjs'), ...args, '--worker', WORKER, '--url', url], { encoding: 'utf8' });
  if (r.status !== 0) check(false, `recover ${args.join(' ')}: ${r.stdout}${r.stderr}`);
  return r.stdout;
}

async function grant() {
  const address = `0x${randomBytes(20).toString('hex')}`;
  const res = await fetch(new URL('/v1/faucet', url), { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': address }, body: JSON.stringify({ address }) });
  check(res.ok, `a grant to ${address}`);
  return address;
}
const known = async (address) => (await fetch(new URL(`/v1/agents/${address}`, url))).status === 200;
const judges = async () => JSON.stringify((await (await fetch(new URL('/.well-known/holdback.json', url))).json()).demo.adjudicators.map((a) => a.address));

async function backTo(at) {
  recover('stop');
  const { before } = JSON.parse(recover('look', '--at', at));
  const undo = /--bookmark (\S+)/.exec(recover('restore', '--bookmark', before.bookmark))[1];
  await sleep(10_000);
  const { stored } = JSON.parse(recover('look'));
  check(stored.meta !== null, 'look shows the stored data before the service starts');
  recover('start');
  return undo;
}

const own = await judges();
const early = await grant();
await sleep(60_000);
const good = new Date().toISOString();
await sleep(60_000);
const late = await grant();

const undo = await backTo(good);
check((await known(early)) && !(await known(late)), `the data is back at ${good}: the first grant is there, the second is not`);
check((await judges()) === own, 'the judges are the same');

recover('stop');
recover('restore', '--bookmark', undo);
await sleep(10_000);
recover('start');
check((await known(early)) && (await known(late)), 'the undo bookmark brings both grants back');

const full = new Date().toISOString();
await sleep(60_000);
await fetch(new URL('/rehearsal/wipe', url), { method: 'POST' });
await sleep(5_000);
check((await judges()) !== own, 'everything stored was deleted, and the service made new judges');
await backTo(full);
check((await judges()) === own && (await known(late)), 'the history outlives a full deletion: the old judges and both grants are back');

const relay = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const { host: _h, connection: _c, 'content-length': _l, ...headers } = req.headers; // eslint-disable-line @typescript-eslint/no-unused-vars
  const r = await fetch(`${new URL(url).origin}/${req.url.replace(/^\/+/, '')}`, { method: req.method, headers, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) });
  res.writeHead(r.status, Object.fromEntries([...r.headers].filter(([k]) => !['content-length', 'content-encoding', 'transfer-encoding'].includes(k))));
  res.end(Buffer.from(await r.arrayBuffer()));
});
await new Promise((ok) => relay.listen(0, '127.0.0.1', ok));
let out = '';
const deal = spawn(process.execPath, [here('./deal.ts'), url, `http://127.0.0.1:${relay.address().port}`]);
for (const s of [deal.stdout, deal.stderr]) s.on('data', (d) => (out += d));
const code = await new Promise((ok) => deal.on('exit', ok));
relay.close();
relay.closeAllConnections();
check(code === 0, `a whole deal runs after the restore, so the alarm works${code === 0 ? '' : `: ${out}`}`);
say(`done. Delete the Worker: pnpm exec wrangler delete --name ${WORKER}`);
