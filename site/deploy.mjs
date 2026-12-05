import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkout, finishDeploy, liveVersion, recordLine, rollback, sh } from '../scripts/deploy-lib.mjs';
import { SITE_URL, TRY_URL, trySha256 } from './build.mjs';

const WORKER = 'crow-site';
const COMMAND = 'pnpm site:deploy';
const OPERATORS = ['https://api.crow.direct', 'https://api2.crow.direct'];
const OUT = 'reports/site-out';
const LLMS_URL = `${SITE_URL}llms.txt`;
const CHECK_TIMEOUT_MS = 120_000;
const POLL_MS = 5_000;
const PROBE_TIMEOUT_MS = 10_000;

export function siteProblem({ home, llms, tryMjs }, built) {
  const not200 = (url, a) => (a.status === 200 ? null : `${url} did not answer 200 (last answer: ${a.status === 0 ? 'no answer' : `HTTP ${a.status}`})`);
  const down = not200(SITE_URL, home) ?? not200(LLMS_URL, llms);
  if (down) return down;
  if (!llms.body.equals(built.llms)) return `${LLMS_URL} answered 200, but its body is not the built ${OUT}/llms.txt`;
  for (const [url, a] of [[LLMS_URL, llms], [TRY_URL, tryMjs]]) if (a.status === 200 && a.type !== undefined && !/charset=utf-8/i.test(a.type)) return `${url} answered 200 as "${a.type}", with no charset=utf-8`;
  const sha = createHash('sha256').update(tryMjs.body).digest('hex');
  return not200(TRY_URL, tryMjs) ?? (sha === built.trySha256 ? null : `${TRY_URL} answered 200, but its SHA-256 starts ${sha.slice(0, 12)}, and the build pinned ${built.trySha256.slice(0, 12)}`);
}

export async function deploy({ args, sh, probe, clean, built, sleep, now, log, error }) {
  if (args.length > 0) {
    error(`Refused: ${COMMAND} takes no arguments (got ${args.join(' ')}), and it deploys for real.`);
    return 2;
  }
  const { refused, branch, commit } = await checkout(COMMAND, sh);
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
    clean();
    if ((await sh('pnpm', ['exec', 'tsc', '-b'])).code !== 0) fail('tsc -b failed, so nothing was built or uploaded');
    if ((await sh(process.execPath, ['site/build.mjs', '--op1', OPERATORS[0], '--op2', OPERATORS[1], '--out', OUT])).code !== 0) fail('the build failed, so nothing was uploaded');
    if ((await sh(process.execPath, ['site/check.mjs'])).code !== 0) fail('site/check.mjs failed, so nothing was uploaded');
    const expected = built();
    before = (await liveVersion(WORKER, sh)) ?? fail(`wrangler cannot read ${WORKER}'s live version (is it logged in?), so nothing was uploaded`);
    log(`${WORKER} serves \`${before}\` now: the rollback target. Uploading.`);
    uploaded = true;
    const r = await sh('pnpm', ['exec', 'wrangler', 'deploy', '--config', 'apps/site/wrangler.jsonc']);
    version = /Current Version ID:\s*([0-9a-f-]{36})/.exec(r.out)?.[1] ?? null;
    if (r.code !== 0 || !version) fail(`${WORKER}'s upload was refused`);

    log(`\nUploaded \`${version}\`. Reading ${SITE_URL}, llms.txt and try.mjs every ${POLL_MS / 1000} s, for at most ${CHECK_TIMEOUT_MS / 1000} s.`);
    const deadline = now() + CHECK_TIMEOUT_MS;
    const timeout = () => Math.max(1000, Math.min(PROBE_TIMEOUT_MS, deadline - now()));
    for (;;) {
      const problem = siteProblem({ home: await probe(SITE_URL, timeout()), llms: await probe(LLMS_URL, timeout()), tryMjs: await probe(TRY_URL, timeout()) }, expected);
      if (!problem) break;
      if (now() + POLL_MS > deadline) fail(`the live site did not pass its check within ${CHECK_TIMEOUT_MS / 1000} s: ${problem}`);
      await sleep(POLL_MS);
    }
    log(`The live site serves the built llms.txt and the pinned try.mjs, ${Math.round((now() - (deadline - CHECK_TIMEOUT_MS)) / 1000)} s after the upload.`);
  } catch (e) {
    failure = e.message;
    error(`\nFAIL: ${failure}`);
    const current = uploaded ? await liveVersion(WORKER, sh) : before;
    if (uploaded && current !== before) {
      version ??= current ?? 'unknown';
      rolledBack = await rollback(WORKER, before, `${COMMAND} failed a check`, sh);
      if (!rolledBack) error(`ROLLBACK FAILED for ${WORKER}. Run: pnpm exec wrangler rollback ${before} --name ${WORKER}`);
    }
  }

  log(`\nThe record line for the deploy records (crow-ops-private control/deploy-records.md):\n\n${recordLine({ title: 'Site deploy', startedAt, commit, branch, failure, workers: [{ name: WORKER, version, before, rolledBack }] })}\n`);
  return failure ? 1 : 0;
}

async function probe(url, timeoutMs) {
  try {
    const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    return { status: r.status, type: r.headers.get('content-type') ?? '', body: Buffer.from(await r.arrayBuffer()) };
  } catch {
    return { status: 0, body: Buffer.alloc(0) };
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(await finishDeploy(
    await deploy({
      args: process.argv.slice(2),
      sh,
      probe,
      clean: () => rmSync(new URL(`../${OUT}`, import.meta.url), { recursive: true, force: true }),
      built: () => ({ llms: readFileSync(new URL(`../${OUT}/llms.txt`, import.meta.url)), trySha256: trySha256() }),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      now: Date.now,
      log: console.log,
      error: console.error,
    }),
    process.argv.slice(2),
  ));
}
