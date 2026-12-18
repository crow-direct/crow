import { fileURLToPath } from 'node:url';
import { checkout, dealGuard, finishDeploy, liveVersion, recordLine, rollback, ROLLBACK_CODE_UPDATE, sh, stoppedForRecovery, waitForCommit, worldAfterRollback } from '../../../scripts/deploy-lib.mjs';

const NODES = ['https://api.crow.direct', 'https://api2.crow.direct'];
const WORKERS = [
  { name: 'holdback-op1', config: 'wrangler.op1.jsonc' },
  { name: 'holdback-op2', config: 'wrangler.op2.jsonc' },
];
const STATUS_TIMEOUT_MS = 300_000;
const COMMIT_TIMEOUT_MS = 1_200_000;
const ROLLBACK_COMMIT_TIMEOUT_MS = 1_200_000;
const SMOKE_TIMEOUT_MS = 180_000;

if (process.argv.length > 2) {
  console.error(`Refused: pnpm demo-cloud:deploy takes no arguments (got ${process.argv.slice(2).join(' ')}), and it deploys for real.`);
  process.exit(2);
}
const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const fail = (why) => {
  throw new Error(why);
};
const { refused, branch, commit } = await checkout('pnpm demo-cloud:deploy');
if (refused) {
  console.error(refused);
  process.exit(2);
}

const IN_RECOVERY = 'the service is stopped for a recovery (docs/world-recovery.md)';

const startedAt = new Date();
let uploaded = false, failure = null, smoke = null, served = null, guard = null, world;
const override = process.env.HOLDBACK_DEPLOY_WITHDRAWN?.trim() || null;

try {
  if ((await sh('pnpm', ['-C', here('..'), 'build'])).code !== 0) fail('the build failed');
  if (await stoppedForRecovery(NODES[0])) {
    console.error(`Refused: ${IN_RECOVERY}. This deploy would fail its checks, and its rollback would start the service again. Upload code with: node apps/demo-cloud/scripts/recover.mjs code`);
    process.exit(2);
  }
  const { policyHash } = await import('../../../packages/core/dist/index.js');
  guard = await dealGuard({ node: NODES[0], root: here('../../../'), hashOf: policyHash, override });
  for (const w of guard.warnings) console.error(w);
  if (!guard.refused && guard.checked !== undefined) console.log(`Deal guard: ${guard.checked} open deal${guard.checked === 1 ? '' : 's'} at the demo adjudicators checked against the new build's kept-policies.json; none would lose its judge.`);
  for (const o of guard.withdrawnOrphans) console.error(`WITHDRAWN (${override}): ${o.id} ${o.state}, next deadline ${o.nextDeadline ?? 'unknown'}: declined after this deploy, as recorded`);
  if (guard.refused) {
    console.error(guard.refused);
    process.exit(2);
  }
  for (const w of WORKERS) w.before = (await liveVersion(w.name)) ?? fail(`wrangler cannot read ${w.name}'s live version (is it logged in?)`);
  for (const w of WORKERS) {
    uploaded = true;
    const r = await sh('pnpm', ['exec', 'wrangler', 'deploy', '-c', here(`../${w.config}`), ...(/^[0-9a-f]{40}$/.test(commit) ? ['--var', `BUILD_COMMIT:${commit}`] : [])]);
    w.version = /Current Version ID:\s*([0-9a-f-]{36})/.exec(r.out)?.[1];
    if (r.code !== 0 || !w.version) fail(`${w.name}'s upload was refused`);
  }
  const deadline = Date.now() + STATUS_TIMEOUT_MS;
  for (const node of NODES) {
    while ((await fetch(`${node}/v1/status`, { signal: AbortSignal.timeout(30_000) }).then((r) => r.status, () => 0)) !== 200) {
      if (Date.now() > deadline) fail(`${node}/v1/status did not answer 200 within ${STATUS_TIMEOUT_MS / 1000} s`);
      await sleep(5000);
    }
  }
  served = await waitForCommit({ nodes: NODES, commit, deadline: Date.now() + COMMIT_TIMEOUT_MS });
  if (served.failure) fail(served.failure);
  const t0 = Date.now();
  const r = await sh(process.execPath, ['examples/try.ts'], { env: { HOLDBACK_OPERATORS: NODES.join(',') }, timeoutMs: SMOKE_TIMEOUT_MS });
  const last = /^done\s+commitment (0x[0-9a-f]{64}) (\w+)/m.exec(r.out);
  smoke = { id: last?.[1], state: last?.[2], seconds: Math.round((Date.now() - t0) / 1000) };
  if (r.code !== 0 || smoke.state !== 'Released') { console.error(`\nthe smoke deal's output (exit ${r.code}):\n${String(r.out).slice(-6000)}`); fail(`the smoke deal did not end Released within ${SMOKE_TIMEOUT_MS / 1000} s`); }
} catch (e) {
  failure = e.message;
  console.error(`\nFAIL: ${failure}`);
  if (override && uploaded) console.error(`NO AUTOMATIC ROLLBACK under HOLDBACK_DEPLOY_WITHDRAWN=${override}: the rollback targets would judge under the withdrawn version. Fix forward, or roll back by hand only after reading docs/operations.md, The deploy guard.`);
  const recovering = uploaded && (await stoppedForRecovery(NODES[0]));
  if (recovering) console.error(`NO AUTOMATIC ROLLBACK: ${IN_RECOVERY}, and a rollback would start it again. The new code stays uploaded; whoever runs the recovery decides.`);
  for (const w of uploaded && !override && !recovering ? [...WORKERS].reverse() : []) {
    const now = await liveVersion(w.name);
    if (now === w.before) continue;
    w.version ??= now ?? 'unknown';
    w.rolledBack = await rollback(w.name, w.before, 'pnpm demo-cloud:deploy failed a check');
    if (!w.rolledBack) console.error(`ROLLBACK FAILED for ${w.name}. Run: pnpm exec wrangler rollback ${w.before} --name ${w.name} ${ROLLBACK_CODE_UPDATE.join(' ')}`);
  }
  world = await worldAfterRollback({ workers: WORKERS, worldWorker: WORKERS[0].name, before: guard?.liveCommit, nodes: NODES, ceilingMs: ROLLBACK_COMMIT_TIMEOUT_MS });
}

const against = served && !served.failure ? `, against commit \`${commit.slice(0, 7)}\` (both nodes' discovery named it ${served.seconds} s after /v1/status answered)` : '';
const orphaned = guard?.withdrawnOrphans?.length ? ` Declined under the recorded withdrawal of ${override}: ${guard.withdrawnOrphans.map((o) => `\`${o.id}\``).join(', ')}.` : '';
const deal = smoke?.id ? ` Smoke deal \`${smoke.id}\` ${smoke.state} in ${smoke.seconds} s${against}.` : '';
console.log(`\nThe record line for the deploy records (crow-ops-private control/deploy-records.md):\n\n${recordLine({ title: 'Deploy', startedAt, commit, branch, failure, workers: WORKERS, note: `${deal}${orphaned}`, world })}\n`);
process.exit(await finishDeploy(failure ? 1 : 0, process.argv.slice(2)));
