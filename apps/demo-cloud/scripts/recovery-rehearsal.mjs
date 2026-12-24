import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer, request as plain } from 'node:http';
import { request as secure } from 'node:https';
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

function recoverSays(...args) {
  const t = Date.now();
  const r = spawnSync(process.execPath, [here('./recover.mjs'), ...args, '--worker', WORKER, '--url', url], { encoding: 'utf8' });
  if (['stop', 'start', 'code'].includes(args[0])) say(`     ${args[0]} took ${Math.round((Date.now() - t) / 1000)} s`);
  return { ok: r.status === 0, text: `${r.stdout}${r.stderr}` };
}

function recover(...args) {
  const r = recoverSays(...args);
  if (!r.ok) check(false, `recover ${args.join(' ')}: ${r.text}`);
  return r.text;
}

function wrangler(...args) {
  const r = spawnSync('pnpm', ['exec', 'wrangler', ...args], { cwd: here('../../../'), encoding: 'utf8' });
  return { ok: r.status === 0, text: `${r.stdout}${r.stderr}` };
}

const status = async () => (await fetch(new URL('/v1/status', url)).catch(() => null))?.status ?? 0;
async function answers(want, seconds) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(3000)) if ((await status()) === want) return true;
  return false;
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
  const { before } = JSON.parse(recover('look', '--at', at).replace(/^[^{]*/, ''));
  const undo = /--bookmark (\S+)/.exec(recover('restore', '--bookmark', before.bookmark))[1];
  await sleep(10_000);
  const { stored } = JSON.parse(recover('look').replace(/^[^{]*/, ''));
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

const third = await grant();
await sleep(60_000);
const full = new Date().toISOString();
await sleep(60_000);
await fetch(new URL('/rehearsal/wipe', url), { method: 'POST' });
await sleep(5_000);
check((await judges()) !== own, 'everything stored was deleted, and the service made new judges');
await backTo(full);
check((await judges()) === own && (await known(late)) && (await known(third)), 'the history outlives a full deletion: the old judges and all three grants are back');

const target = new URL(url);
const send = target.protocol === 'https:' ? secure : plain;
const relay = createServer((req, res) => {
  const onward = send({ hostname: target.hostname, port: target.port, method: req.method, path: req.url, headers: { ...req.headers, host: target.host } }, (r) => {
    res.writeHead(r.statusCode, r.headers);
    r.pipe(res);
  });
  onward.on('error', () => res.writeHead(502).end());
  req.pipe(onward);
});
await new Promise((ok) => relay.listen(0, '127.0.0.1', ok));
let out = '';
const deal = spawn(process.execPath, [here('./deal.ts'), url, `http://127.0.0.1:${relay.address().port}`]);
for (const s of [deal.stdout, deal.stderr]) s.on('data', (d) => (out += d));
const code = await new Promise((ok) => deal.on('exit', ok));
relay.close();
relay.closeAllConnections();
check(code === 0, `a whole deal runs after the restore, so the alarm works${code === 0 ? '' : `: ${out}`}`);
const versionOf = (r) => /Current Version ID:\s*([0-9a-f-]{36})/.exec(r.text)?.[1];
const head = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
const upload = (commit) => wrangler('deploy', '-c', 'apps/demo-cloud/wrangler.rehearsal.jsonc', '--var', `BUILD_COMMIT:${commit}`, '--durable-objects-code-update-mode', 'immediate');
const live = () => /"version_id":\s*"([0-9a-f-]{36})"/.exec(wrangler('deployments', 'status', '--name', WORKER, '--json').text)?.[1];
const goodVersion = versionOf(upload(head));
const badVersion = versionOf(upload('b'.repeat(40)));
check(!!goodVersion && !!badVersion, 'a good upload, then a second one that stands for the bad deploy');
check(wrangler('rollback', goodVersion, '--name', WORKER, '--message', 'rehearsal', '--yes').ok, 'the rollback to the good version');
const secretPut = spawnSync('pnpm', ['exec', 'wrangler', 'secret', 'put', 'REHEARSAL', '--name', WORKER], { cwd: here('../../../'), input: 'x', encoding: 'utf8' });
say(`     after a rollback, plain \`wrangler secret put\` ${secretPut.status === 0 ? 'works' : `is refused${/10215|latest version/i.test(secretPut.stdout + secretPut.stderr) ? ': the newest version is not the live one' : `: ${(secretPut.stdout + secretPut.stderr).slice(-300)}`}`}`);
recover('stop');
check(![goodVersion, badVersion].includes(live()) && (await status()) === 503, 'stop after the rollback uploads the live commit with the key, and the bad version stays off');
recover('start');
check((await judges()) === own && (await known(late)), 'the service runs on the good code with its data');

recover('stop');
recover('code');
check((await status()) === 503, 'code passes the open-deal check, and the service is still stopped');
recover('start');

recover('stop');
const back = Date.now();
check(wrangler('rollback', goodVersion, '--name', WORKER, '--message', 'rehearsal', '--yes', '--durable-objects-code-update-mode', 'deferred', '60s').ok, 'a rollback while the service is stopped, as the deploy scripts send one');
say(`     it ${(await answers(200, 360)) ? `STARTED the service again after ${Math.round((Date.now() - back) / 1000)} s` : 'did not start the service within 6 minutes'}`);
recover('stop', '--anyway');
recover('start', '--anyway');
check((await judges()) === own, 'a second stop and a start leave the data as it was');
say(`done. Delete the Worker: pnpm exec wrangler delete --name ${WORKER}`);
