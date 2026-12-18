import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dealsTheCodeDrops, liveVersion, stoppedForRecovery } from '../../../scripts/deploy-lib.mjs';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const WORKERS = {
  'holdback-op1': { url: 'https://api.crow.direct', settlement: 'a chain', code: [['holdback-op1', 'wrangler.op1.jsonc'], ['holdback-op2', 'wrangler.op2.jsonc']], workflow: 'deploy.yml' },
  'crow-recovery-rehearsal': { settlement: 'sim', code: [['crow-recovery-rehearsal', 'wrangler.rehearsal.jsonc']] },
};
const IMMEDIATE = ['--durable-objects-code-update-mode', 'immediate'];
const WAIT_SECONDS = 360;

export const USAGE = `usage: node apps/demo-cloud/scripts/recover.mjs <step>
  stop [--anyway]           stop the service: no request is answered, no judge or timeout runs.
                            After a rollback it uploads the checked-out code with the key, so check out the live commit first
  live                      print the commit of the version Cloudflare serves now, at 100%
  code [--anyway]           upload the checked-out code while the service stays stopped, after a bad deploy;
                            refuses code that cannot judge an open deal
  look [--at <time>]        what is stored now, and the bookmark for a time in the last 30 days (2026-12-17T09:30:00Z)
  restore --bookmark <b>    set the stored data back to a bookmark that look printed
  start [--anyway]          start the service again; refuses when the stored data is gone, the code is the bad one,
                            or the live code cannot judge an open deal
options: --worker ${Object.keys(WORKERS).join(' | ')}, --url <origin> (for the rehearsal)`;

class Stop extends Error {}
const refuse = (text) => {
  throw new Stop(text);
};

function sh(cmd, args, { input, env = {} } = {}) {
  return new Promise((resolve) => {
    let out = '';
    const child = spawn(cmd, args, { cwd: ROOT, env: { ...process.env, FORCE_COLOR: '0', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (d) => ((stdout += d), (out += d)));
    child.stderr.on('data', (d) => (out += d));
    child.on('error', (e) => resolve({ code: 1, stdout, out: e.message }));
    child.on('close', (code) => resolve({ code, stdout, out }));
    child.stdin.on('error', () => undefined);
    child.stdin.end(input ?? '');
  });
}

function parse(argv) {
  const [step, ...rest] = argv;
  const o = { worker: 'holdback-op1', anyway: false };
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--anyway') {
      o.anyway = true;
      continue;
    }
    const name = /^--(at|bookmark|worker|url)$/.exec(rest[i])?.[1];
    if (!name || rest[i + 1] === undefined) return null;
    o[name] = rest[++i];
  }
  if (!['stop', 'live', 'code', 'look', 'restore', 'start'].includes(step) || !Object.hasOwn(WORKERS, o.worker) || (step === 'restore') !== (o.bookmark !== undefined)) return null;
  const target = WORKERS[o.worker];
  if (target.url ? o.url !== undefined : o.url === undefined) return null;
  return { ...o, step, target, url: target.url ?? o.url };
}

export async function recover(argv, given = {}) {
  const io = { sh, fetch, log: console.log, home: homedir(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)), ...given };
  const o = parse(argv);
  if (!o) return io.log(USAGE), 2;
  try {
    await steps(o, io)[o.step]();
    return 0;
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    io.log(e.message);
    return 1;
  }
}

function steps(o, io) {
  const file = join(io.home, `.${o.worker}-recovery.json`);
  const held = () => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null);
  const hold = (state) => {
    writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
    chmodSync(file, 0o600);
  };
  const wrangler = (args, input) => io.sh('pnpm', ['exec', 'wrangler', ...args], { input });
  const isStopped = () => stoppedForRecovery(o.url, io.fetch);

  async function becomes(stopped) {
    for (let t = 0; t < WAIT_SECONDS; t += 3) {
      if ((await isStopped()) === stopped) return true;
      await io.sleep(3000);
    }
    return false;
  }

  async function withSecret(args, input) {
    const made = await wrangler(['versions', 'secret', ...args, '--name', o.worker], input);
    const version = /Created version ([0-9a-f-]{36})/.exec(made.out)?.[1];
    if (made.code !== 0 || !version) refuse(`Wrangler made no new version of ${o.worker}, so nothing changed:\n${made.out.trim().slice(-600)}`);
    const deployed = await wrangler(['versions', 'deploy', `${version}@100%`, '--name', o.worker, '--yes', ...IMMEDIATE]);
    if (deployed.code !== 0) refuse(`Version ${version} of ${o.worker} exists but is not live:\n${deployed.out.trim().slice(-600)}\nRun the same step again.`);
  }

  async function checkedOut() {
    if (!readFileSync(join(ROOT, 'apps/demo-cloud/src/worker.ts'), 'utf8').includes('stoppedForRecovery(this.env)')) refuse('The checked-out code does not know RECOVERY_KEY, so it would start the service. Check out a commit that has apps/demo-cloud/src/recovery.ts.');
    const changed = await io.sh('git', ['status', '--porcelain', '--untracked-files=no']);
    if (changed.code !== 0 || changed.stdout.trim()) refuse(`Tracked files differ from the checked-out commit, so the upload would not be that commit, and nothing was uploaded:\n${changed.stdout.trim().slice(0, 600)}\nCommit or stash the change, then run this step again.`);
    const built = await io.sh('pnpm', ['-C', 'apps/demo-cloud', 'build']);
    if (built.code !== 0) refuse(`The build failed, and nothing was uploaded:\n${built.out.trim().slice(-600)}`);
    return (await io.sh('git', ['rev-parse', 'HEAD'])).stdout.trim();
  }

  async function uploadWithKey(commit, key) {
    const [name, config] = o.target.code[0];
    for (const old of readdirSync(io.tmp ?? tmpdir()).filter((f) => f.startsWith('crow-recovery-'))) rmSync(join(io.tmp ?? tmpdir(), old), { recursive: true, force: true });
    const dir = mkdtempSync(join(io.tmp ?? tmpdir(), 'crow-recovery-'));
    try {
      const secrets = join(dir, 'secrets.json');
      writeFileSync(secrets, JSON.stringify({ RECOVERY_KEY: key }), { mode: 0o600 });
      const r = await wrangler(['deploy', '-c', `apps/demo-cloud/${config}`, '--secrets-file', secrets, '--var', `BUILD_COMMIT:${commit}`, ...IMMEDIATE]);
      if (r.code !== 0) refuse(`The upload of ${name} with the key failed, and the service is not stopped:\n${r.out.trim().slice(-600)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async function liveCommit() {
    const holder = o.target.code[0][0];
    const version = await liveVersion(holder, (c, a) => io.sh(c, a));
    if (!version) return null;
    const viewed = await wrangler(['versions', 'view', version, '--name', holder, '--json']);
    try {
      const text = JSON.parse(viewed.stdout).resources.bindings.find((b) => b.type === 'plain_text' && b.name === 'BUILD_COMMIT')?.text;
      return typeof text === 'string' && /^[0-9a-f]{40}$/.test(text) ? text : null;
    } catch {
      return null;
    }
  }

  async function keptAt(commit) {
    if (!commit) return null;
    const shown = await io.sh('git', ['show', `${commit}:apps/adjudicator/src/kept-policies.json`]);
    return shown.code === 0 ? JSON.parse(shown.stdout) : null;
  }

  async function dropsOpenDeals(next, liveKept, unlisted) {
    const { stored } = await ask({ action: 'look' });
    if (!stored?.guard) return o.anyway ? null : refuse(`The stopped service cannot list its open deals, so this step cannot check that the code judges them all. ${unlisted}`);
    const hashOf = io.hashOf ?? (await import(join(ROOT, 'packages/core/dist/index.js'))).policyHash;
    return dealsTheCodeDrops({ ...stored.guard, liveKept, next, hashOf });
  }

  async function judgesEveryOpenDeal(state) {
    const next = JSON.parse(readFileSync(join(ROOT, 'apps/adjudicator/src/kept-policies.json'), 'utf8'));
    const dropped = await dropsOpenDeals(next, await keptAt(state.liveCommit), 'Check them by hand, then add --anyway.');
    if (dropped && !o.anyway) refuse(`This code could not judge open deals that our judges accepted, so nothing was uploaded:\n${dropped}\nCheck out a commit that carries their policies, or add --anyway.`);
    if (dropped) io.log(`Uploading anyway, although it cannot judge:\n${dropped}`);
  }

  async function newestVersion() {
    const r = await wrangler(['versions', 'list', '--name', o.worker, '--json']);
    try {
      return JSON.parse(r.stdout).reduce((a, b) => (b.number > a.number ? b : a)).id;
    } catch {
      return null;
    }
  }

  async function ask(body) {
    const state = held() ?? refuse(`There is no recovery key at ${file}. Run stop first, on this machine.`);
    const res = await io.fetch(new URL('/recovery', o.url), { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${state.key}` }, body: JSON.stringify(body) });
    const text = await res.text();
    if (res.status === 404) refuse('The service is running, not stopped. Run stop first.');
    if (!res.ok) refuse(`${o.url} answered ${res.status}: ${text}`);
    return JSON.parse(text);
  }

  return {
    async stop() {
      if (o.target.workflow) {
        const runs = await io.sh('gh', ['run', 'list', '--workflow', o.target.workflow, '--limit', '20', '--json', 'databaseId,status', '--jq', '.[] | select(.status != "completed") | .databaseId']);
        if (runs.code !== 0) io.log('Could not ask GitHub whether a deploy is running. Check the Actions page: a running deploy can start the service again.');
        else if (runs.stdout.trim()) refuse(`A deploy is running and could start the service again. Cancel it, then run stop again: gh run cancel ${runs.stdout.trim().split('\n').join(' ')}`);
      }
      const before = held();
      const [live, newest] = [await liveVersion(o.worker, (c, a) => io.sh(c, a)), await newestVersion()];
      const behind = live !== null && newest !== null && live !== newest;
      const state = { needsCode: false, liveCommit: null, ...(before ?? { key: randomBytes(32).toString('hex') }) };
      state.liveCommit = (await liveCommit()) ?? state.liveCommit;
      if (!behind) {
        hold(state);
        await withSecret(['put', 'RECOVERY_KEY'], state.key);
      } else {
        const head = (await io.sh('git', ['rev-parse', 'HEAD'])).stdout.trim();
        if (head !== state.liveCommit && !o.anyway) {
          const which = state.liveCommit ? `, commit ${state.liveCommit}` : '. Cloudflare names no BUILD_COMMIT for the live version, so this step cannot tell which commit that is';
          refuse(`The live version of ${o.worker} is not its newest one: a rollback came before, or a version was uploaded and not deployed. So stop uploads the checked-out code together with the key, and that must be the code that is live now${which}. Check it out (git switch --detach ${state.liveCommit ?? '<the live commit>'}, pnpm install) and run stop again, or add --anyway to upload ${head.slice(0, 7)}; start then waits for code.`);
        }
        hold({ ...state, needsCode: state.needsCode || head !== state.liveCommit });
        await uploadWithKey(await checkedOut(), state.key);
      }
      if (!(await becomes(true))) refuse(`${o.url} does not answer "Stopped for recovery" after ${WAIT_SECONDS / 60} minutes. It may still write. Do not restore yet; run stop again.`);
      io.log(`Stopped. ${o.url} answers 503, and no judge or timeout runs. Deadlines on the chain go on. Never roll back while it is stopped: that starts it again.`);
      if (held().needsCode) io.log('The stopped service holds code that was not live before: check out good code and run code before start.');
    },
    async code() {
      const state = held() ?? refuse(`There is no recovery key at ${file}. Run stop first, on this machine.`);
      if (!(await isStopped())) refuse('The service is running, not stopped. Run stop first.');
      const commit = await checkedOut();
      await judgesEveryOpenDeal(state);
      for (const [name, config] of o.target.code) {
        const r = await wrangler(['deploy', '-c', `apps/demo-cloud/${config}`, '--var', `BUILD_COMMIT:${commit}`, ...IMMEDIATE]);
        if (r.code !== 0) refuse(`The upload of ${name} failed:\n${r.out.trim().slice(-600)}`);
        io.log(`${name} holds commit ${commit.slice(0, 7)}.`);
      }
      await io.sleep(10_000);
      if (!(await isStopped())) refuse('THE SERVICE IS RUNNING: the upload did not keep RECOVERY_KEY. Run stop again now.');
      hold({ ...state, needsCode: false, codeCommit: commit });
      io.log('The service is still stopped, with the new code.');
    },
    async live() {
      io.log((await liveCommit()) ?? refuse(`Cloudflare names no BUILD_COMMIT for the version of ${o.target.code[0][0]} it serves now. Find the commit in the deploy records.`));
    },
    async look() {
      io.log(JSON.stringify(await ask({ action: 'look', ...(o.at ? { at: o.at } : {}) }), null, 2));
    },
    async restore() {
      const { undo } = await ask({ action: 'restore', bookmark: o.bookmark });
      hold({ ...held(), restored: true, restoredAt: new Date().toISOString() });
      io.log(`Restoring. To undo it: node apps/demo-cloud/scripts/recover.mjs restore --bookmark ${undo}\nThe Worker's log keeps this bookmark too. Wait 10 s, then run look and compare before you run start.`);
    },
    async start() {
      const { carriedBack } = await ask({ action: 'carry' }).catch((e) => {
        const why = `The second object did not give back the rows the restore carried (${e.message.slice(0, 300)}), so the judges' keys and verdicts and the signed deletions after the restored moment may be missing.`;
        if (!o.anyway) refuse(`${why} Run start again, or add --anyway to start without them.`);
        io.log(`WARNING: ${why} Starting anyway: for a deal funded before the restore, a judge that lost its key signs nothing and raises an alert; a held reject may be judged again; and a deal deleted after the restored moment may show its terms again until its next deletion.`);
        return { carriedBack: 0 };
      });
      if (carriedBack) io.log(`Put back ${carriedBack} rows that the restore would have lost: the judges' keys and verdicts, and the signed deletions.`);
      if (!o.anyway) {
        const { stored, storedError } = await ask({ action: 'look' });
        if (!stored) refuse(`The stored data cannot be read (${storedError}), so the service would not work. Restore an earlier moment, or add --anyway.`);
        if (!stored.meta) refuse('The stored data is gone, so the service would make new judges. Restore an earlier moment, or add --anyway.');
        if ((stored.meta.settlement === 'sim') !== (o.target.settlement === 'sim')) refuse(`The stored data is a world on ${stored.meta.settlement}, not the live one. Restore an earlier moment, or add --anyway.`);
        if (held().needsCode) refuse('A rollback came before the stop, so the stopped service may hold the bad code. Check out good code and run code first, or add --anyway.');
        const now = await liveCommit();
        const next = await keptAt(now);
        if (!next) refuse(`This step cannot read kept-policies.json at the live commit ${now ?? '(Cloudflare names none)'}, so it cannot check the open deals. Fetch the commit (git fetch origin), or add --anyway.`);
        const dropped = await dropsOpenDeals(next, await keptAt(held().liveCommit), 'Check them by hand, then add --anyway.');
        if (dropped) refuse(`The live code, commit ${now.slice(0, 7)}, could not judge open deals that our judges accepted, so the service stays stopped:\n${dropped}\nCheck out a commit that carries their policies and run code, or add --anyway.`);
      }
      if (held().restored) {
        await ask({ action: 'restored', at: held().restoredAt }).catch((e) => {
          if (!o.anyway) refuse(`The service could not record when it was restored (${e.message.slice(0, 300)}), so its judges could blame a seller for a key the restore lost. Run start again, or add --anyway.`);
          io.log(`WARNING: the service could not record when it was restored (${e.message.slice(0, 300)}). Starting anyway.`);
        });
      }
      await withSecret(['delete', 'RECOVERY_KEY'], 'y\n');
      if (!(await becomes(false))) refuse(`${o.url} still answers "Stopped for recovery" after ${WAIT_SECONDS / 60} minutes. Run start again with --anyway.`);
      rmSync(file, { force: true });
      io.log(`Started. ${o.url} takes requests again, and the key file is gone.`);
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await recover(process.argv.slice(2));
