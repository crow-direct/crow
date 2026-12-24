import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const WRANGLER = ['exec', 'wrangler'];

export function sh(cmd, args, { show = true, env = {}, timeoutMs = 600_000 } = {}) {
  return new Promise((resolve) => {
    let stdout = '', out = '';
    const child = spawn(cmd, args, { cwd: ROOT, env: { ...process.env, FORCE_COLOR: '0', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    const done = (code) => (clearTimeout(timer), resolve({ code, stdout, out }));
    child.stdout.on('data', (d) => {
      stdout += d;
      out += d;
      if (show) process.stdout.write(d);
    });
    child.stderr.on('data', (d) => {
      out += d;
      if (show) process.stderr.write(d);
    });
    child.on('error', (e) => {
      out += e.message;
      done(1);
    });
    child.on('close', (code, signal) => done(signal ? null : code));
  });
}

export function versionAt100(stdout) {
  try {
    const v = JSON.parse(stdout).versions;
    return v.length === 1 && v[0].percentage === 100 && typeof v[0].version_id === 'string' ? v[0].version_id : null;
  } catch {
    return null;
  }
}

export async function liveVersion(name, run = sh) {
  return versionAt100((await run('pnpm', [...WRANGLER, 'deployments', 'status', '--name', name, '--json'], { show: false })).stdout);
}

export const ROLLBACK_CODE_UPDATE = ['--durable-objects-code-update-mode', 'deferred', '60s'];

export async function rollback(name, version, message, run = sh) {
  const r = await run('pnpm', [...WRANGLER, 'rollback', version, '--name', name, '--message', message, '--yes', ...ROLLBACK_CODE_UPDATE]);
  return r.code === 0 && (await liveVersion(name, run)) === version;
}

export async function stoppedForRecovery(node, fetchImpl = fetch) {
  const r = await fetchImpl(new URL('/v1/status', node), { signal: AbortSignal.timeout(30_000) }).catch(() => null);
  return r?.status === 503 && (await r.json().catch(() => null))?.title === 'Stopped for recovery';
}

const lastLine = (out) => String(out ?? '').trim().split('\n').at(-1)?.trim() ?? '';
const said = (out) => (lastLine(out) ? ` (${lastLine(out)})` : '');

export const UNMERGED_ENV = 'CROW_DEPLOY_UNMERGED';
const short7 = (c) => `\`${String(c ?? '').slice(0, 7) || 'unknown'}\``;

export function preflight({ command, branch, status, fetch, ancestor, head, main, unmerged }) {
  if (status.code !== 0) return `Refused: git status failed${said(status.out)}, so the deploy cannot tell whether tracked files differ from the commit; run it from the repository's checkout.`;
  const changed = status.out.split('\n').filter((l) => l.trim()).map((l) => l.slice(3));
  if (changed.length > 0) {
    const shown = changed.slice(0, 5).join(', ') + (changed.length > 5 ? ` and ${changed.length - 5} more` : '');
    return `Refused: ${changed.length} tracked ${changed.length === 1 ? 'file differs' : 'files differ'} from the checked-out commit (${shown}), so the upload would not match the commit the record names; commit or stash the change, then run ${command} again.`;
  }
  if (fetch.code !== 0) return `Refused: \`git fetch origin main\` failed${said(fetch.out)}, so the deploy cannot tell whether this checkout holds main's commits; check the network and the origin remote, then run ${command} again.`;
  const here = branch ? `branch \`${branch}\`` : 'this detached checkout';
  if (ancestor.code === 1) return `Refused: ${here} lacks commits from origin/main (this checkout is at commit ${short7(head)}, origin/main at ${short7(main)}), and a deploy without them can drop the custom domains; merge or rebase onto origin/main, then run ${command} again.`;
  if (ancestor.code !== 0 || !/^[0-9a-f]{40}$/.test(head ?? '') || !/^[0-9a-f]{40}$/.test(main ?? '')) return `Refused: git cannot compare this checkout with origin/main${said(ancestor.out)}, so the deploy cannot tell whether it holds main's commits; run it from a checkout whose origin is the repository.`;
  if (head === main) return null;
  if (unmerged === head) return null;
  return `Refused: ${here} is at commit ${short7(head)}, which origin/main (commit ${short7(main)}) does not hold, so the deploy would ship unmerged code; merge the change, then run ${command} again from origin/main (git switch --detach origin/main). A contract redeploy that must deploy its cutover branch before the merge sets ${UNMERGED_ENV} to that branch's full commit (docs/redeploy-contracts.md).`;
}

export async function checkout(command, run = sh, unmerged = process.env[UNMERGED_ENV]) {
  const git = async (...args) => {
    const r = await run('git', args, { show: false, env: { GIT_TERMINAL_PROMPT: '0' }, timeoutMs: 120_000 });
    return { code: r.code, out: r.out, stdout: r.stdout.trim() };
  };
  const branch = (await git('branch', '--show-current')).stdout;
  const status = await git('status', '--porcelain', '--untracked-files=no', '--ignore-submodules=dirty');
  const fetch = await git('fetch', 'origin', 'main');
  const ancestor = await git('merge-base', '--is-ancestor', 'origin/main', 'HEAD');
  const head = (await git('rev-parse', 'HEAD')).stdout;
  const main = (await git('rev-parse', 'origin/main')).stdout;
  const refused = preflight({ command, branch, status, fetch, ancestor, head, main, unmerged });
  if (!refused && head !== main) console.error(`Note: deploying commit ${head}, which origin/main (${main}) does not hold, because ${UNMERGED_ENV} names it.`);
  return { refused, branch, commit: head };
}

export function recordLine({ title, startedAt, commit, branch, failure, workers, note = '', world }) {
  const when = `${startedAt.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  const on = branch === undefined ? '' : ` on ${branch ? `branch \`${branch}\`` : 'a detached HEAD'}`;
  const front = world && world.status !== 'back' && workers.some((w) => w.rolledBack === true);
  const versions = workers.map((w) => {
    const back = w.rolledBack === true ? (front ? '' : ', rolled back') : w.rolledBack === false ? ', ROLLBACK FAILED' : '';
    return `${w.name} \`${w.version ?? 'not deployed'}\` (rollback target \`${w.before ?? 'unknown'}\`${back})`;
  });
  const short = (c) => `\`${String(c).slice(0, 7)}\``;
  const rolled = workers.filter((w) => w.rolledBack === true).length;
  const fronts = `front Worker${rolled === 1 ? '' : 's'} rolled back`;
  const after =
    !world || !rolled ? ''
    : world.status === 'back' ? `; discovery named ${short(world.before)} again ${world.seconds} s after the rollback`
    : world.status === 'unknown' ? `; ${fronts}; World not checked: the commit live before the deploy is unknown`
    : world.commit ? `; ${fronts}; World still on ${short(world.commit)} after ${world.seconds} s`
    : `; ${fronts}; World not back on ${short(world.before)} after ${world.seconds} s, and its last answer named no commit`;
  return `**${title} ${when}, commit \`${commit.slice(0, 7) || 'unknown'}\`${on}: ${failure ? `FAIL, ${failure}` : 'pass'}.** ${versions.join(', ')}${after}.${note}`;
}

export const CONSOLE_BUILD = { repo: 'crow-direct/crow-ops-private', workflow: 'control-hourly.yml', ref: 'main' };

export async function refreshConsole(run = sh) {
  const args = ['workflow', 'run', CONSOLE_BUILD.workflow, '--repo', CONSOLE_BUILD.repo, '--ref', CONSOLE_BUILD.ref];
  const r = await run('gh', args, { show: false, timeoutMs: 30_000 });
  return r.code === 0
    ? 'Crow Control: a build started; the page shows this deploy in about 5 minutes.'
    : `Crow Control: no build started (gh ${r.code === null ? 'timed out' : `exit ${r.code}`}); the page shows this deploy at its next build, or run: gh ${args.join(' ')}`;
}

export async function finishDeploy(code, args = [], { run = sh, log = console.log } = {}) {
  if (code === 2 || args.includes('--dry-run') || args.includes('--check-only')) return code;
  log(await refreshConsole(run));
  return code;
}

export const FAILED_READS_AFTER_NEW = 6;
export const FAILED_READS_WITHOUT_COMMIT = 12;
export const FAILED_SECONDS_AFTER_ANSWER = 180;

const isTimeout = (e) => e?.name === 'TimeoutError' || e?.name === 'AbortError';

async function readDiscovery(node, fetchImpl, timeoutMs) {
  let r;
  try {
    r = await fetchImpl(`${node}/`, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    return { failed: isTimeout(e) ? 'timed out' : 'failed' };
  }
  if (!r.ok) return { failed: `answered ${r.status}` };
  let d;
  try {
    d = await r.json();
  } catch (e) {
    return { failed: isTimeout(e) ? 'timed out' : 'not JSON' };
  }
  const commit = d?.demo?.build?.commit;
  return { answered: true, commit: typeof commit === 'string' ? commit : null };
}

const FAILED_AS = {
  'timed out': ['timed out', 'timed out'],
  'not JSON': ['was not JSON', 'were not JSON'],
  failed: ['failed', 'failed'],
};
function phaseText(p) {
  if (p.answered) return `named ${p.commit ? p.commit.slice(0, 7) : 'no commit'} ${p.n === 1 ? `at ${p.from} s` : `for ${p.from} to ${p.to} s`}`;
  const [one, many] = FAILED_AS[p.failed] ?? [p.failed, p.failed];
  return p.n === 1 ? `1 read ${one} at ${p.from} s` : `${p.n} reads ${many} from ${p.from} to ${p.to} s`;
}
function tallyText(phases) {
  const shown = phases.length > 8 ? [phaseText(phases[0]), `${phases.length - 7} more phases`, ...phases.slice(-6).map(phaseText)] : phases.map(phaseText);
  return shown.join(', then ');
}

export async function waitForCommit({
  nodes,
  commit,
  deadline,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = Date.now,
  everyMs = 5000,
  readTimeoutMs = 30_000,
  failedAfterNew = FAILED_READS_AFTER_NEW,
  failedWithoutCommit = FAILED_READS_WITHOUT_COMMIT,
  failedSecondsAfterAnswer = FAILED_SECONDS_AFTER_ANSWER,
}) {
  const start = now();
  const seconds = () => Math.round((now() - start) / 1000);
  if (!/^[0-9a-f]{40}$/.test(String(commit))) return { failure: `the deploy has no commit to look for in discovery (got ${JSON.stringify(String(commit).slice(0, 60))})`, seconds: 0, last: null };
  const short = commit.slice(0, 7);
  let anyAnswer = false, newSeen = false, last = null;
  for (const node of nodes) {
    const phases = [];
    let run = 0, answeredAt = null;
    last = null;
    for (;;) {
      const read = await readDiscovery(node, fetchImpl, readTimeoutMs);
      const at = seconds();
      const prev = phases.at(-1);
      if (prev && prev.answered === read.answered && prev.commit === read.commit && prev.failed === read.failed) {
        prev.n++;
        prev.to = at;
      } else phases.push({ ...read, n: 1, from: at, to: at });
      if (read.answered) {
        anyAnswer = true;
        last = read.commit;
        answeredAt = at;
        run = 0;
      } else run++;
      if (read.commit === commit) {
        newSeen = true;
        break;
      }
      const early =
        newSeen && run >= failedAfterNew ? `failed ${run} discovery reads in a row after ${short} first appeared`
        : !anyAnswer && run >= failedWithoutCommit ? `failed ${run} discovery reads in a row and no read named a commit`
        : run > 0 && answeredAt !== null && at - answeredAt >= failedSecondsAfterAnswer ? `failed ${run} discovery reads in a row over ${at - answeredAt} s after it last ${last ? `named ${last.slice(0, 7)}` : 'answered with no commit'}`
        : null;
      if (early) return { failure: `${node} ${early}, after ${seconds()} s: ${tallyText(phases)}`, seconds: seconds(), last };
      if (now() > deadline) return { failure: `${node} did not name ${short} in discovery after ${seconds()} s: ${tallyText(phases)}`, seconds: seconds(), last };
      await sleep(everyMs);
    }
  }
  return { failure: null, seconds: seconds(), last };
}

export async function waitForRollback({ before, ...o }) {
  if (!/^[0-9a-f]{40}$/.test(String(before ?? ''))) return { status: 'unknown', before: null, commit: null, seconds: 0, failure: null };
  const r = await waitForCommit({ ...o, commit: before });
  return r.failure ? { status: 'behind', before, commit: r.last, seconds: r.seconds, failure: r.failure } : { status: 'back', before, commit: before, seconds: r.seconds, failure: null };
}

export async function worldAfterRollback({ workers, worldWorker, before, ceilingMs, log = console.error, now = Date.now, ...o }) {
  if (workers.find((w) => w.name === worldWorker)?.rolledBack !== true) return undefined;
  if (!/^[0-9a-f]{40}$/.test(String(before ?? ''))) {
    log('World not checked: the commit live before the deploy is unknown.');
    return waitForRollback({ before: null });
  }
  log(`Waiting up to ${Math.round(ceilingMs / 1000)} s for discovery to name ${before.slice(0, 7)} again.`);
  const world = await waitForRollback({ ...o, now, before, deadline: now() + ceilingMs });
  if (world.failure) log(`WORLD NOT BACK: ${world.failure}`);
  return world;
}

export const OPEN_STATES = ['AcceptedByAdjudicator', 'Agreed', 'Held', 'Delivered', 'FallbackJudging', 'Escalated', 'Rejected'];
export const APPEALABLE_STATES = ['Released', 'Refunded'];

export function carriedBy(kept, fallback = []) {
  if (!kept) {
    return {
      screens: new Set(fallback.map((p) => p.policy.screenVersion)),
      pairs: new Set(fallback.map((p) => `${p.policy.promptTemplateHash}/${p.policy.appealPromptTemplateHash}`)),
      aggregations: new Set(fallback.map((p) => p.policy.aggregationVersion)),
      registries: new Set(fallback.map((p) => p.registryHash)),
      withdrawn: new Map(),
    };
  }
  const keptOnly = (xs, key) => new Set(xs.filter((x) => x.status === 'kept').map(key));
  const withdrawn = new Map();
  for (const s of kept.screens) if (s.status === 'withdrawn') withdrawn.set(s.version, s.decision);
  for (const p of kept.templatePairs) if (p.status === 'withdrawn') withdrawn.set(`${p.promptTemplateHash}/${p.appealPromptTemplateHash}`, p.decision);
  for (const a of kept.aggregations) if (a.status === 'withdrawn') withdrawn.set(a.version, a.decision);
  for (const r of kept.registries) if (r.status === 'withdrawn') withdrawn.set(r.hash, r.decision);
  return {
    screens: keptOnly(kept.screens, (s) => s.version),
    pairs: keptOnly(kept.templatePairs, (p) => `${p.promptTemplateHash}/${p.appealPromptTemplateHash}`),
    aggregations: keptOnly(kept.aggregations, (a) => a.version),
    registries: keptOnly(kept.registries, (r) => r.hash),
    withdrawn,
  };
}

export function missingFrom(carried, versions, registryHash) {
  const pair = `${versions.promptTemplateHash}/${versions.appealPromptTemplateHash}`;
  const out = [];
  if (!carried.screens.has(versions.screenVersion)) out.push(versions.screenVersion);
  if (!carried.pairs.has(pair)) out.push(`template pair ${versions.promptTemplateHash.slice(0, 10)}`);
  if (!carried.aggregations.has(versions.aggregationVersion)) out.push(versions.aggregationVersion);
  if (!carried.registries.has(registryHash)) out.push(`registry ${registryHash.slice(0, 10)}`);
  return out;
}

export function policyIndex({ registrations, files, hashOf }) {
  const screens = new Set(), pairs = new Set(), aggregations = new Set();
  const params = new Map();
  for (const f of files.filter(Boolean)) for (const p of f.policyParams ?? []) params.set(JSON.stringify(p.params), p.params);
  for (const f of files.filter(Boolean)) {
    for (const s of f.screens) screens.add(s.version);
    for (const p of f.templatePairs) pairs.add(`${p.promptTemplateHash}/${p.appealPromptTemplateHash}`);
    for (const a of f.aggregations) aggregations.add(a.version);
  }
  for (const r of registrations) {
    screens.add(r.policy.screenVersion);
    pairs.add(`${r.policy.promptTemplateHash}/${r.policy.appealPromptTemplateHash}`);
    aggregations.add(r.policy.aggregationVersion);
  }
  const index = new Map();
  for (const r of registrations)
    for (const p of [r.policy, ...params.values()])
      for (const screenVersion of screens)
        for (const pair of pairs)
          for (const aggregationVersion of aggregations) {
            const [promptTemplateHash, appealPromptTemplateHash] = pair.split('/');
            const versions = { screenVersion, promptTemplateHash, appealPromptTemplateHash, aggregationVersion };
            index.set(hashOf({ ...r.policy, ...p, id: r.policy.id, ...versions }), versions);
          }
  return index;
}

export function guardDecision({ live, next, deals, readError, hashOf, override = null }) {
  const warnings = [];
  const liveCarries = carriedBy(live.kept, live.registrations);
  const nextCarries = carriedBy(next);
  const reached = new Set(live.registrations.map((r) => r.registryHash));
  if (reached.size) for (const c of [liveCarries, nextCarries]) c.registries = new Set([...c.registries].filter((h) => reached.has(h)));
  const refuse = (why) => ({ refused: `Refused: ${why}`, warnings, orphans: [], withdrawnOrphans: [] });
  const blind = (why) => {
    warnings.push(`WARNING: the open deals could not be read (${why}); the guard checked the kept-policies files only. Check the deals by hand if this deploy is not the fix for that outage (docs/operations.md, The deal guard).`);
    return { refused: null, warnings, orphans: [], withdrawnOrphans: [] };
  };
  if (override !== null && !nextCarries.withdrawn.has(override)) {
    return refuse(`HOLDBACK_DEPLOY_WITHDRAWN names ${JSON.stringify(override)}, which kept-policies.json does not mark withdrawn with a decision; record the withdrawal first (ADR-0036 section 2), or unset it.`);
  }
  if (deals === null && !live.kept && !live.registrations.length) return blind(readError ?? 'no reason given');
  const lacking = missingFrom(liveCarries, next.default, [...liveCarries.registries][0] ?? '').filter((m) => !m.startsWith('registry '));
  if (lacking.length) {
    return refuse(`the new default names ${lacking.join(', ')}, which the live build does not carry, so a rollback could not judge a deal accepted under it. Ship it in two deploys: first a build that carries it, then one that makes it the default (ADR-0036 section 4).`);
  }
  if (deals === null) return blind(readError ?? 'no reason given');
  const index = policyIndex({ registrations: live.registrations, files: [live.kept, next], hashOf });
  const orphans = [], withdrawnOrphans = [], unknown = [];
  const ours = new Set(live.registrations.map((r) => String(r.address ?? '').toLowerCase()).filter(Boolean));
  for (const d of deals) {
    const versions = index.get(d.policyHash);
    if (!versions) {
      if (d.primary && ours.has(String(d.primary).toLowerCase())) unknown.push(d);
      else warnings.push(`WARNING: deal ${d.id} (${d.state}) binds policy ${d.policyHash}, which an adjudicator this operator does not run registered; not checked.`);
      continue;
    }
    if (missingFrom(liveCarries, versions, d.registryHash).length) continue;
    const missing = missingFrom(nextCarries, versions, d.registryHash);
    if (!missing.length) continue;
    const pair = `${versions.promptTemplateHash}/${versions.appealPromptTemplateHash}`;
    const marked = [versions.screenVersion, pair, versions.aggregationVersion, d.registryHash].filter((k) => nextCarries.withdrawn.has(k));
    const row = { ...d, missing };
    const onlyOverride = override !== null && marked.length === missing.length && marked.every((k) => k === override);
    (onlyOverride ? withdrawnOrphans : orphans).push(row);
  }
  if (unknown.length) {
    const lines = unknown.map((o) => `  ${o.id} ${o.state}, next deadline ${o.nextDeadline ?? 'unknown'}: binds policy ${o.policyHash}`);
    return { refused: `Refused: ${unknown.length} open deal${unknown.length === 1 ? '' : 's'} this operator's primary accepted bind${unknown.length === 1 ? 's' : ''} a policy no kept version and no released policyParams entry in kept-policies.json produce, so the guard cannot tell what ${unknown.length === 1 ? 'it binds' : 'they bind'}:\n${lines.join('\n')}\nAdd the released policy's other fields to policyParams (ADR-0036 section 4).`, warnings, orphans: unknown, withdrawnOrphans };
  }
  if (orphans.length) {
    const lines = orphans.map((o) => `  ${o.id} ${o.state}, next deadline ${o.nextDeadline ?? 'unknown'}: the new build does not carry ${o.missing.join(', ')}`);
    return { refused: `Refused: after this deploy the adjudicators could not judge ${orphans.length} open deal${orphans.length === 1 ? '' : 's'} the live build can judge:\n${lines.join('\n')}\nKeep the version in kept-policies.json and the code, or record its withdrawal and set HOLDBACK_DEPLOY_WITHDRAWN to it (ADR-0036 sections 2 and 4).`, warnings, orphans, withdrawnOrphans };
  }
  return { refused: null, warnings, orphans, withdrawnOrphans, checked: deals.length };
}

export function dealsTheCodeDrops({ registrations, deals, liveKept, next, hashOf }) {
  const index = policyIndex({ registrations, files: [liveKept, next], hashOf });
  const carried = carriedBy(next);
  const ours = new Set(registrations.map((r) => String(r.address).toLowerCase()));
  const dropped = [], unknown = [];
  for (const d of deals) {
    if (!ours.has(String(d.primary ?? '').toLowerCase())) continue;
    const versions = index.get(d.policyHash);
    if (!versions) unknown.push(d);
    else {
      const missing = missingFrom(carried, versions, d.registryHash);
      if (missing.length) dropped.push({ ...d, missing });
    }
  }
  if (!dropped.length && !unknown.length) return null;
  return [
    ...dropped.map((d) => `  ${d.id} ${d.state}: this code does not carry ${d.missing.join(', ')}`),
    ...unknown.map((d) => `  ${d.id} ${d.state}: binds policy ${d.policyHash}, which neither kept-policies.json produces`),
  ].join('\n');
}

export async function readOpenDeals(node, fetchImpl = fetch) {
  const get = async (path) => {
    const r = await fetchImpl(`${node}${path}`, { signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new Error(`GET ${path} answered ${r.status}`);
    return r.json();
  };
  const pages = async (path) => {
    const items = [];
    for (let cursor = null, n = 0; n < 1000; n++) {
      const page = await get(`${path}${cursor ? `${path.includes('?') ? '&' : '?'}cursor=${encodeURIComponent(cursor)}` : ''}`);
      items.push(...(page.items ?? []));
      if (!page.nextCursor) return items;
      cursor = page.nextCursor;
    }
    throw new Error(`${path} has more than 1000 pages`);
  };
  const listing = await pages('/v1/adjudicators?limit=200');
  const discovery = await get('/');
  const ours = new Set(Object.values(discovery?.demo?.adjudicators ?? []).map((a) => String(a.address).toLowerCase()));
  const registrations = listing
    .filter((a) => ours.size === 0 || ours.has(String(a.address).toLowerCase()))
    .map((a) => ({ address: String(a.address).toLowerCase(), policy: a.policy, registryHash: a.registry?.hash }));
  const seen = new Map();
  for (const a of registrations) {
    const states = [...OPEN_STATES, ...APPEALABLE_STATES].map((s) => `escrowState=${s}`).join('&');
    for (const v of await pages(`/v1/commitments?party=${a.address}&role=adjudicator&limit=200&${states}`)) {
      const appealable = v.appealState === 'open' || (v.appealState === 'none' && Date.parse(v.deadlines?.appealBy ?? '') > Date.now());
      if (APPEALABLE_STATES.includes(v.escrowState) && !appealable) continue;
      seen.set(v.commitmentId, v);
    }
  }
  const deals = [];
  for (const v of seen.values()) {
    const terms = await get(`/v1/commitments/${v.commitmentId}/terms`);
    const adjudication = terms.adjudication ?? terms.terms?.adjudication ?? {};
    const next = Object.entries(v.deadlines ?? {}).map(([k, t]) => [k, t]).filter(([, t]) => Date.parse(t) > Date.now()).sort((x, y) => Date.parse(x[1]) - Date.parse(y[1]))[0];
    deals.push({ id: v.commitmentId, state: v.escrowState, nextDeadline: next ? `${next[0]} ${next[1]}` : undefined, policyHash: adjudication.policyHash, registryHash: adjudication.registryHash, primary: adjudication.adjudicator });
  }
  return { registrations, deals };
}

export async function dealGuard({ node, root, hashOf, override = null, run = sh, fetchImpl = fetch }) {
  const { readFileSync } = await import('node:fs');
  const next = JSON.parse(readFileSync(`${root}apps/adjudicator/src/kept-policies.json`, 'utf8'));
  let live = { kept: null, registrations: [] }, deals = null, readError, liveCommit = null;
  try {
    const d = await fetchImpl(`${node}/`, { signal: AbortSignal.timeout(30_000) }).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`GET / answered ${r.status}`))));
    const commit = d?.demo?.build?.commit;
    if (typeof commit === 'string' && /^[0-9a-f]{40}$/.test(commit)) {
      liveCommit = commit;
      const shown = await run('git', ['show', `${commit}:apps/adjudicator/src/kept-policies.json`], { show: false });
      if (shown.code === 0) live.kept = JSON.parse(shown.stdout);
      else if (!/does not exist|exists on disk, but not in/.test(shown.out)) throw new Error(`git cannot read commit ${commit.slice(0, 7)} (fetch it first)`);
    }
    const read = await readOpenDeals(node, fetchImpl);
    live.registrations = read.registrations;
    deals = read.deals;
  } catch (e) {
    readError = String(e?.message ?? e).slice(0, 200);
  }
  return { ...guardDecision({ live, next, deals, readError, hashOf, override }), liveCommit };
}
