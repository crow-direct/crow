import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkout, finishDeploy, liveVersion, recordLine, rollback, ROLLBACK_CODE_UPDATE, sh } from '../scripts/deploy-lib.mjs';
import { SITE_URL, TRY_URL, trySha256 } from './build.mjs';
import { ARRANGED_FLAG, CERTIFIED_FILE, CERTIFIED_URL, certifiedDigest, gitSigningKey, releaseSteps, signatureOwed } from './certified.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '');
const WORKER = 'crow-site';
const COMMAND = 'pnpm site:deploy';
const OPERATORS = ['https://api.crow.direct', 'https://api2.crow.direct'];
const OUT = 'reports/site-out';
const LLMS_URL = `${SITE_URL}llms.txt`;
const CHECK_TIMEOUT_MS = 120_000;
const POLL_MS = 5_000;
const PROBE_TIMEOUT_MS = 10_000;
const SIGNED_LIST_TIMEOUT_MS = 30_000;

export function siteProblem({ home, llms, tryMjs }, built) {
  const not200 = (url, a) => (a.status === 200 ? null : `${url} did not answer 200 (last answer: ${a.status === 0 ? 'no answer' : `HTTP ${a.status}`})`);
  const down = not200(SITE_URL, home) ?? not200(LLMS_URL, llms);
  if (down) return down;
  if (!llms.body.equals(built.llms)) return `${LLMS_URL} answered 200, but its body is not the built ${OUT}/llms.txt`;
  for (const [url, a] of [[LLMS_URL, llms], [TRY_URL, tryMjs]]) if (a.status === 200 && a.type !== undefined && !/charset=utf-8/i.test(a.type)) return `${url} answered 200 as "${a.type}", with no charset=utf-8`;
  const sha = createHash('sha256').update(tryMjs.body).digest('hex');
  return not200(TRY_URL, tryMjs) ?? (sha === built.trySha256 ? null : `${TRY_URL} answered 200, but its SHA-256 starts ${sha.slice(0, 12)}, and the build pinned ${built.trySha256.slice(0, 12)}`);
}

export async function deploy({ args, sh, probe, clean, built, signedList, signingKey, sleep, now, log, error }) {
  const arranged = args.length === 2 && args[0] === ARRANGED_FLAG && /^[0-9a-f]{12,64}$/.test(args[1]) ? args[1] : null;
  if (args.length > 0 && !arranged) {
    error(`Refused: ${COMMAND} takes no arguments but ${ARRANGED_FLAG} <the code a stopped deploy printed> (got ${args.join(' ')}), and it deploys for real.`);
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
  let before = null, version = null, uploaded = false, failure = null, rolledBack, owed = null, steps = '', digest = '';

  try {
    clean();
    if ((await sh('pnpm', ['exec', 'tsc', '-b'])).code !== 0) fail('tsc -b failed, so nothing was built or uploaded');
    if ((await sh(process.execPath, ['site/build.mjs', '--op1', OPERATORS[0], '--op2', OPERATORS[1], '--out', OUT])).code !== 0) fail('the build failed, so nothing was uploaded');
    if ((await sh(process.execPath, ['site/check.mjs'])).code !== 0) fail('site/check.mjs failed, so nothing was uploaded');
    const expected = built();
    digest = certifiedDigest(expected.certified);
    steps = releaseSteps(expected.certified, { commit, folder: ROOT, signingKey: signingKey(), date: startedAt.toISOString().slice(0, 10) });
    const compare = async () => signatureOwed({ text: expected.certified, signed: await signedList(), command: COMMAND, steps });
    owed = await compare();
    if (owed && !(arranged && digest.startsWith(arranged))) {
      error(`\n${[...(arranged ? [`${ARRANGED_FLAG} ${arranged} names another list: this build's list starts ${digest.slice(0, 12)}.`] : []), ...owed.lines].join('\n')}`);
      return 2;
    }
    if (owed) log(owed.owed ? `\nA new signed release is owed for ${owed.changes.length} ${owed.changes.length === 1 ? 'change' : 'changes'}, and ${ARRANGED_FLAG} says it is arranged:\n${owed.changes.map((c) => `  - ${c}`).join('\n')}` : `\nThe signed list could not be read (${owed.unread}), and ${ARRANGED_FLAG} says the signature is arranged.`);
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
    if (owed && !owed.owed) {
      owed = await compare();
      if (!owed) log('The signed list was read after the deploy, and it matches this build: no signature is owed.');
    }
  } catch (e) {
    failure = e.message;
    error(`\nFAIL: ${failure}`);
    const current = uploaded ? await liveVersion(WORKER, sh) : before;
    if (uploaded && current !== before) {
      version ??= current ?? 'unknown';
      rolledBack = await rollback(WORKER, before, `${COMMAND} failed a check`, sh);
      if (!rolledBack) error(`ROLLBACK FAILED for ${WORKER}. Run: pnpm exec wrangler rollback ${before} --name ${WORKER} ${ROLLBACK_CODE_UPDATE.join(' ')}`);
    }
  }

  log(`\nThe record line for the deploy records (crow-ops-private control/deploy-records.md):\n\n${recordLine({ title: 'Site deploy', startedAt, commit, branch, failure, workers: [{ name: WORKER, version, before, rolledBack }], note: failure || !owed ? '' : owed.owed ? ` A new signed release of the certified set is owed (sha256 ${digest}).` : ` The signed certified set could not be read, so a new signed release may be owed (sha256 ${digest}).` })}\n`);
  if (!failure && owed) log(`NOT FINISHED: ${owed.owed ? 'the site serves this build, and agents stop at its downloads until the new list is signed. The key holder runs these now:' : `the signed list still cannot be read (${owed.unread}), so a new signed release may be owed. Compare ${CERTIFIED_URL} with site/${CERTIFIED_FILE} when GitHub answers. If they differ, the key holder runs these:`}\n${steps}\n`);
  return failure ? 1 : 0;
}

async function signedList() {
  try {
    const r = await fetch(CERTIFIED_URL, { signal: AbortSignal.timeout(SIGNED_LIST_TIMEOUT_MS) });
    return r.ok ? { text: await r.text() } : { error: `HTTP ${r.status}` };
  } catch {
    return { error: 'no answer' };
  }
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
      signedList,
      signingKey: gitSigningKey,
      built: () => ({ certified: readFileSync(new URL(CERTIFIED_FILE, import.meta.url), 'utf8'), llms: readFileSync(new URL(`../${OUT}/llms.txt`, import.meta.url)), trySha256: trySha256() }),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      now: Date.now,
      log: console.log,
      error: console.error,
    }),
    process.argv.slice(2),
  ));
}
