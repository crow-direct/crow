import { checkout, liveVersion, recordLine as line, rollback } from '../../../scripts/deploy-lib.mjs';

export const WORKER = 'crow-test-agents';
export const SELLER = 'https://crow.direct/agents/test-seller';
export const BUYER = 'https://crow.direct/agents/test-buyer';
export const CHECK_TIMEOUT_MS = 120_000;
export const POLL_MS = 5_000;
const PROBE_TIMEOUT_MS = 10_000;
const COMMAND = 'node apps/test-agents/scripts/deploy.mjs';

const plain = (text) => String(text).replace(/[^A-Za-z0-9 .,:;'()/-]+/g, ' ').replace(/ +/g, ' ').trim().slice(0, 200);

const parsed = (body) => {
  try {
    return { json: JSON.parse(body) };
  } catch {
    return null;
  }
};

export function healthVerdict({ status, body }) {
  if (status !== 200) return { verdict: 'wait', why: status === 0 ? 'no answer' : `HTTP ${status}` };
  const p = parsed(body);
  if (!p) return { verdict: 'wait', why: 'HTTP 200, but the body is not JSON' };
  if (p.json?.status === 'operational') return { verdict: 'pass' };
  if (p.json?.status === 'degraded') {
    const reason = p.json.reason === undefined ? '' : plain(p.json.reason);
    return { verdict: 'fail', why: `the seller reports degraded${reason ? `: ${reason}` : ''}` };
  }
  return { verdict: 'wait', why: 'HTTP 200, but the body does not read operational' };
}

export function cardProblem({ status, body }) {
  if (status !== 200) return status === 0 ? 'no answer' : `HTTP ${status}`;
  const p = parsed(body);
  return p && typeof p.json === 'object' && p.json !== null && !Array.isArray(p.json) ? null : 'HTTP 200, but the body is not a JSON object';
}

export function shouldRollBack({ uploaded, before, now }) {
  return uploaded && before !== null && now !== before;
}

export function recordLine({ startedAt, commit, version, before, failure, rolledBack }) {
  return line({ title: 'Test seller deploy', startedAt, commit, failure, workers: [{ name: WORKER, version, before, rolledBack }] });
}

export async function deploy({ args, config, sh, probe, sleep, now, log, error }) {
  if (args.length > 1 || (args.length === 1 && args[0] !== '--dry-run')) {
    error(`Refused: ${COMMAND} takes --dry-run or no argument (got ${args.join(' ')}), and it deploys for real.`);
    return 2;
  }
  if (args.includes('--dry-run')) {
    const r = await sh('pnpm', ['exec', 'wrangler', 'deploy', '-c', config, ...args]);
    return r.code === 0 ? 0 : (r.code ?? 1);
  }
  const { refused, commit } = await checkout(COMMAND, sh);
  if (refused) {
    error(refused);
    return 2;
  }
  const upload = ['pnpm', ['exec', 'wrangler', 'deploy', '-c', config, ...(/^[0-9a-f]{40}$/.test(commit) ? ['--var', `BUILD_COMMIT:${commit}`] : [])]];
  const live = () => liveVersion(WORKER, sh);
  const fail = (why) => {
    throw new Error(why);
  };
  const startedAt = new Date(now());
  let before = null, version = null, uploaded = false, failure = null, rolledBack;

  try {
    before = (await live()) ?? fail(`wrangler cannot read ${WORKER}'s live version (is it logged in?), so nothing was uploaded`);
    log(`${WORKER} serves \`${before}\` now: the rollback target. Uploading.`);
    uploaded = true;
    const r = await sh(...upload);
    version = /Current Version ID:\s*([0-9a-f-]{36})/.exec(r.out)?.[1] ?? null;
    if (r.code !== 0 || !version) fail(`${WORKER}'s upload was refused`);

    log(`\nUploaded \`${version}\`. Reading ${SELLER}/health every ${POLL_MS / 1000} s, for at most ${CHECK_TIMEOUT_MS / 1000} s.`);
    const deadline = now() + CHECK_TIMEOUT_MS;
    const timeout = () => Math.max(1000, Math.min(PROBE_TIMEOUT_MS, deadline - now()));
    for (;;) {
      let pending;
      const health = healthVerdict(await probe(`${SELLER}/health`, timeout()));
      if (health.verdict === 'fail') fail(health.why);
      if (health.verdict === 'wait') pending = `${SELLER}/health did not read operational within ${CHECK_TIMEOUT_MS / 1000} s (last answer: ${health.why})`;
      else {
        const card = cardProblem(await probe(`${SELLER}/agent.json`, timeout()));
        if (card) pending = `${SELLER}/agent.json did not answer 200 with a JSON object within ${CHECK_TIMEOUT_MS / 1000} s (last answer: ${card})`;
        else {
          const buyer = healthVerdict(await probe(`${BUYER}/health`, timeout()));
          if (buyer.verdict === 'pass') break;
          if (buyer.verdict === 'fail') fail(`${BUYER}/health: ${buyer.why}`);
          pending = `${BUYER}/health did not read operational within ${CHECK_TIMEOUT_MS / 1000} s (last answer: ${buyer.why})`;
        }
      }
      if (now() + POLL_MS > deadline) fail(pending);
      await sleep(POLL_MS);
    }
    log(`The seller reads operational and serves its agent card, and the buyer reads operational, ${Math.round((now() - (deadline - CHECK_TIMEOUT_MS)) / 1000)} s after the upload.`);
  } catch (e) {
    failure = e.message;
    error(`\nFAIL: ${failure}`);
    const current = uploaded ? await live() : before;
    if (shouldRollBack({ uploaded, before, now: current })) {
      version ??= current ?? 'unknown';
      rolledBack = await rollback(WORKER, before, 'apps/test-agents/scripts/deploy.mjs failed a check', sh);
      if (!rolledBack) error(`ROLLBACK FAILED for ${WORKER}. Run: pnpm exec wrangler rollback ${before} --name ${WORKER}`);
    }
  }

  log(`\nThe record line for the deploy records (crow-ops-private control/deploy-records.md):\n\n${recordLine({ startedAt, commit, version, before, failure, rolledBack })}\n`);
  return failure ? 1 : 0;
}
