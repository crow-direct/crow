import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkout, finishDeploy, liveVersion, recordLine, rollback, ROLLBACK_CODE_UPDATE, sh } from './deploy-lib.mjs';

export const CHECK_TIMEOUT_MS = 120_000;
export const POLL_MS = 5_000;
const PROBE_TIMEOUT_MS = 10_000;
const COMMAND = 'node scripts/deploy-worker.mjs';

const plain = (text) => String(text).replace(/[^A-Za-z0-9_ .,:;'()/-]+/g, ' ').replace(/ +/g, ' ').trim().slice(0, 200);
const parsed = (body) => {
  try {
    return { json: JSON.parse(body) };
  } catch {
    return null;
  }
};
const notOk = ({ status }) => (status === 200 ? null : status === 0 ? 'no answer' : `HTTP ${status}`);
const wait = (why) => ({ verdict: 'wait', why });
const PASS = { verdict: 'pass' };

export function operational(answer) {
  if (notOk(answer)) return wait(notOk(answer));
  const p = parsed(answer.body);
  if (!p) return wait('HTTP 200, but the body is not JSON');
  if (p.json?.status === 'operational') return PASS;
  if (p.json?.status === 'degraded') {
    const reason = p.json.reason === undefined ? '' : plain(p.json.reason);
    return { verdict: 'fail', why: `reports degraded${reason ? `: ${reason}` : ''}` };
  }
  return wait('HTTP 200, but the body does not read operational');
}

export function jsonObject(answer) {
  if (notOk(answer)) return wait(notOk(answer));
  const p = parsed(answer.body);
  return p && typeof p.json === 'object' && p.json !== null && !Array.isArray(p.json) ? PASS : wait('HTTP 200, but the body is not a JSON object');
}

export function namesCommit(answer, commit) {
  if (notOk(answer)) return wait(notOk(answer));
  const p = parsed(answer.body);
  if (!p) return wait('HTTP 200, but the body is not JSON');
  const named = p.json?.commit;
  if (named !== commit) return wait(typeof named === 'string' && /^[0-9a-f]{40}$/.test(named) ? `it names commit ${named.slice(0, 7)}, not ${commit.slice(0, 7)}` : 'it names no commit');
  if (p.json.status === undefined || p.json.status === 'operational') return PASS;
  return wait(`it names the commit but reads ${plain(p.json.status)}${p.json.reason === undefined ? '' : `: ${plain(p.json.reason)}`}`);
}

const SELLER = 'https://crow.direct/agents/test-seller';
const BUYER = 'https://crow.direct/agents/test-buyer';

export const APPS = {
  approve: {
    worker: 'crow-approve',
    config: 'apps/test-ramp/wrangler.jsonc',
    title: 'Approve page deploy',
    checks: [{ url: 'https://approve.crow.direct/health', expect: 'name the commit and read operational', verdict: namesCommit }],
  },
  'test-agents': {
    worker: 'crow-test-agents',
    config: 'apps/test-agents/wrangler.jsonc',
    title: 'Test seller deploy',
    checks: [
      { url: `${SELLER}/health`, expect: 'read operational', verdict: operational },
      { url: `${SELLER}/agent.json`, expect: 'answer 200 with a JSON object', verdict: jsonObject },
      { url: `${BUYER}/health`, expect: 'read operational', verdict: operational },
    ],
  },
  'early-access': {
    worker: 'crow-early-access',
    config: 'apps/early-access/wrangler.jsonc',
    title: 'Early access deploy',
    checks: [{ url: 'https://join.crow.direct/version.json', expect: 'name the commit', verdict: namesCommit }],
  },
};

export function parseArgs(args) {
  const at = args.indexOf('--app');
  const name = at < 0 ? undefined : args[at + 1];
  const rest = args.filter((_, i) => i !== at && i !== at + 1);
  const dryRun = rest.length === 1 && rest[0] === '--dry-run';
  if (at < 0 || !Object.hasOwn(APPS, name) || !(rest.length === 0 || dryRun)) return null;
  return { name, app: APPS[name], dryRun };
}

export async function deploy({ args, sh, probe, sleep, now, log, error }) {
  const chosen = parseArgs(args);
  if (!chosen) {
    error(`Refused: ${COMMAND} takes --app <${Object.keys(APPS).join(' | ')}> and, to rehearse, --dry-run (got ${args.join(' ') || 'nothing'}); without --dry-run it deploys for real.`);
    return 2;
  }
  const { name, app, dryRun } = chosen;
  const command = `${COMMAND} --app ${name}`;
  const { refused, branch, commit } = await checkout(command, sh);
  const upload = ['exec', 'wrangler', 'deploy', '--config', app.config, ...(/^[0-9a-f]{40}$/.test(commit) ? ['--var', `BUILD_COMMIT:${commit}`] : [])];
  if (dryRun) {
    log(refused ? `Pre-flight: ${refused}` : `Pre-flight: pass, commit ${commit}.`);
    log(`Would upload ${app.worker} from ${app.config}, then read ${app.checks.map((c) => c.url).join(', ')} every ${POLL_MS / 1000} s for at most ${CHECK_TIMEOUT_MS / 1000} s, and roll back on a failed check. Wrangler bundles it now without uploading:`);
    const r = await sh('pnpm', [...upload, '--dry-run']);
    return refused ? 2 : r.code === 0 ? 0 : (r.code ?? 1);
  }
  if (refused) {
    error(refused);
    return 2;
  }
  const fail = (why) => {
    throw new Error(why);
  };
  const startedAt = new Date(now());
  let before = null, version = null, uploaded = false, failure = null, rolledBack;
  try {
    before = (await liveVersion(app.worker, sh)) ?? fail(`wrangler cannot read ${app.worker}'s live version (is it logged in?), so nothing was uploaded`);
    log(`${app.worker} serves \`${before}\` now: the rollback target. Uploading.`);
    uploaded = true;
    const r = await sh('pnpm', upload);
    version = /Current Version ID:\s*([0-9a-f-]{36})/.exec(r.out)?.[1] ?? null;
    if (r.code !== 0 || !version) fail(`${app.worker}'s upload was refused`);

    log(`\nUploaded \`${version}\`. Reading ${app.checks.map((c) => c.url).join(', ')} every ${POLL_MS / 1000} s, for at most ${CHECK_TIMEOUT_MS / 1000} s.`);
    const deadline = now() + CHECK_TIMEOUT_MS;
    const timeout = () => Math.max(1000, Math.min(PROBE_TIMEOUT_MS, deadline - now()));
    for (;;) {
      let pending = null;
      for (const check of app.checks) {
        const v = check.verdict(await probe(check.url, timeout()), commit);
        if (v.verdict === 'fail') fail(`${check.url} ${v.why}`);
        if (v.verdict === 'wait') {
          pending = `${check.url} did not ${check.expect} within ${CHECK_TIMEOUT_MS / 1000} s (last answer: ${v.why})`;
          break;
        }
      }
      if (!pending) break;
      if (now() + POLL_MS > deadline) fail(pending);
      await sleep(POLL_MS);
    }
    log(`Every check passed ${Math.round((now() - (deadline - CHECK_TIMEOUT_MS)) / 1000)} s after the upload.`);
  } catch (e) {
    failure = e.message;
    error(`\nFAIL: ${failure}`);
    const current = uploaded ? await liveVersion(app.worker, sh) : before;
    if (uploaded && before !== null && current !== before) {
      version ??= current ?? 'unknown';
      rolledBack = await rollback(app.worker, before, `${command} failed a check`, sh);
      if (!rolledBack) error(`ROLLBACK FAILED for ${app.worker}. Run: pnpm exec wrangler rollback ${before} --name ${app.worker} ${ROLLBACK_CODE_UPDATE.join(' ')}`);
    }
  }
  log(`\nThe record line for the deploy records (crow-ops-private control/deploy-records.md):\n\n${recordLine({ title: app.title, startedAt, commit, branch, failure, workers: [{ name: app.worker, version, before, rolledBack }] })}\n`);
  return failure ? 1 : 0;
}

async function probe(url, timeoutMs) {
  try {
    const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    return { status: r.status, body: await r.text() };
  } catch {
    return { status: 0, body: '' };
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  process.exit(await finishDeploy(await deploy({ args, sh, probe, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), now: Date.now, log: console.log, error: console.error }), args));
}
