import { describe, expect, it } from 'vitest';
import { versionAt100 } from '../scripts/deploy-lib.mjs';
import { deploy, jsonObject, namesCommit, operational } from '../scripts/deploy-worker.mjs';

const COMMIT = '016c28e0123456789abcdef0123456789abcdef0';
const BEFORE = '545afdd8-1e1c-40ff-aa35-2eea83d9ec0e';
const AFTER = '6122d260-d59b-41a0-8699-3bc6cacaa354';
const SELLER = 'https://crow.direct/agents/test-seller';
const BUYER = 'https://crow.direct/agents/test-buyer';
const HEALTH = 'https://approve.crow.direct/health';
type Answer = { status: number; body: string };
const ok = (json: unknown): Answer => ({ status: 200, body: JSON.stringify(json) });
const OPERATIONAL = ok({ status: 'operational', open: 0 });
const APPROVED = ok({ status: 'operational', commit: COMMIT, rpc: 'answers' });
const statusJson = (...versions: [string, number][]) => JSON.stringify({ id: 'd1', versions: versions.map(([version_id, percentage]) => ({ version_id, percentage })) });

describe('the live version, from `wrangler deployments status --json`', () => {
  it.each([
    [statusJson([BEFORE, 100]), BEFORE],
    [statusJson([BEFORE, 50], [AFTER, 50]), null],
    [statusJson([BEFORE, 90]), null],
    [statusJson(), null],
    ['{}', null],
    ['You are not logged in.', null],
    [JSON.stringify({ versions: [{ version_id: 7, percentage: 100 }] }), null],
  ])('reads %s as %s', (stdout, want) => expect(versionAt100(stdout)).toBe(want));
});

describe('what one answer from a check means', () => {
  it.each([
    ['operational', operational, OPERATIONAL, { verdict: 'pass' }],
    ['operational', operational, ok({ status: 'degraded', reason: 'its mandate has expired' }), { verdict: 'fail', why: 'reports degraded: its mandate has expired' }],
    ['operational', operational, ok({ status: 'degraded' }), { verdict: 'fail', why: 'reports degraded' }],
    ['operational', operational, { status: 0, body: '' }, { verdict: 'wait', why: 'no answer' }],
    ['operational', operational, { status: 404, body: '{"status":"operational"}' }, { verdict: 'wait', why: 'HTTP 404' }],
    ['operational', operational, { status: 200, body: '<!doctype html>' }, { verdict: 'wait', why: 'HTTP 200, but the body is not JSON' }],
    ['operational', operational, ok('operational'), { verdict: 'wait', why: 'HTTP 200, but the body does not read operational' }],
    ['jsonObject', jsonObject, ok({ type: 'crow-agent' }), { verdict: 'pass' }],
    ['jsonObject', jsonObject, ok([]), { verdict: 'wait', why: 'HTTP 200, but the body is not a JSON object' }],
    ['jsonObject', jsonObject, ok(null), { verdict: 'wait', why: 'HTTP 200, but the body is not a JSON object' }],
    ['namesCommit', namesCommit, ok({ commit: COMMIT }), { verdict: 'pass' }],
    ['namesCommit', namesCommit, APPROVED, { verdict: 'pass' }],
    ['namesCommit', namesCommit, ok({ commit: null }), { verdict: 'wait', why: 'it names no commit' }],
    ['namesCommit', namesCommit, ok({ commit: 'a'.repeat(40) }), { verdict: 'wait', why: 'it names commit aaaaaaa, not 016c28e' }],
    ['namesCommit', namesCommit, ok({ status: 'degraded', commit: COMMIT, reason: 'RAMP_GAS_KEY is not set' }), { verdict: 'wait', why: 'it names the commit but reads degraded: RAMP_GAS_KEY is not set' }],
  ])('%s reads %j as %j', (_, verdict, answer, want) => expect(verdict(answer, COMMIT)).toEqual(want));

  it('keeps a degraded reason to one plain line of at most 200 characters', () => {
    expect(operational(ok({ status: 'degraded', reason: `x\`**\n| [a](b) ${'y'.repeat(400)}` })).why).toMatch(/^reports degraded: [A-Za-z0-9_ .,:;'()/-]{1,200}$/);
  });
});

interface Stage {
  args?: string[];
  status?: string;
  head?: string;
  live?: (string | null)[];
  upload?: { code: number | null; out: string };
  rollback?: { code: number | null };
  answers?: Record<string, Answer[]>;
}
const UPLOADED = { code: 0, out: `Uploaded (3.21 sec)\nCurrent Version ID: ${AFTER}\n` };
const DEFAULTS: Record<string, Answer[]> = { [HEALTH]: [APPROVED], [`${SELLER}/health`]: [OPERATIONAL], [`${SELLER}/agent.json`]: [ok({ type: 'crow-agent' })], [`${BUYER}/health`]: [OPERATIONAL], 'https://join.crow.direct/version.json': [ok({ commit: COMMIT })] };

async function run(stage: Stage = {}) {
  const commands: string[] = [], probes: { url: string; at: number }[] = [], out: string[] = [], err: string[] = [];
  const next = <T,>(list: T[]) => (list.length > 1 ? list.shift()! : list[0]!);
  const live = [...(stage.live ?? [BEFORE])];
  const answers = Object.fromEntries(Object.entries({ ...DEFAULTS, ...stage.answers }).map(([k, v]) => [k, [...v]]));
  let clock = Date.parse('2026-11-11T09:05:59Z');
  const t0 = clock;
  const code = await deploy({
    args: stage.args ?? ['--app', 'approve'],
    sh: async (cmd: string, args: string[]) => {
      const line = [cmd, ...args].join(' ');
      commands.push(line);
      if (cmd === 'git' && args[0] === 'status') return { code: 0, stdout: stage.status ?? '', out: stage.status ?? '' };
      if (cmd === 'git' && args[0] === 'branch') return { code: 0, stdout: 'main\n', out: '' };
      if (cmd === 'git' && args[1] === 'HEAD') return { code: 0, stdout: `${stage.head ?? COMMIT}\n`, out: '' };
      if (cmd === 'git') return { code: 0, stdout: `${COMMIT}\n`, out: '' };
      if (/ deployments status /.test(line)) {
        const v = next(live);
        return v === null ? { code: 1, stdout: '', out: 'You are not logged in.' } : { code: 0, stdout: statusJson([v, 100]), out: '' };
      }
      if (/ rollback /.test(line)) return { code: (stage.rollback ?? { code: 0 }).code, stdout: '', out: '' };
      if (/ deploy /.test(line)) return { stdout: '', ...(stage.upload ?? UPLOADED) };
      throw new Error(`the deploy ran a command the test does not expect: ${line}`);
    },
    probe: async (url: string) => (probes.push({ url, at: clock - t0 }), next(answers[url]!)),
    sleep: async (ms: number) => {
      clock += ms;
    },
    now: () => clock,
    log: (s: string) => out.push(s),
    error: (s: string) => err.push(s),
  });
  const wrangler = commands.filter((c) => c.startsWith('pnpm exec wrangler ')).map((c) => c.replace('pnpm exec wrangler ', ''));
  return { code, wrangler, probes, out: out.join('\n'), err: err.join('\n'), record: out.join('\n').split('\n').find((l) => l.startsWith('**')) };
}
const STATUS = 'deployments status --name crow-approve --json';
const UPLOAD = `deploy --config apps/test-ramp/wrangler.jsonc --var BUILD_COMMIT:${COMMIT}`;
const ROLLBACK = `rollback ${BEFORE} --name crow-approve --message node scripts/deploy-worker.mjs --app approve failed a check --yes --durable-objects-code-update-mode deferred 60s`;

describe('the Worker deploy', () => {
  it.each([
    ['approve', 'Approve page deploy', 'crow-approve', 'apps/test-ramp/wrangler.jsonc', [HEALTH]],
    ['test-agents', 'Test seller deploy', 'crow-test-agents', 'apps/test-agents/wrangler.jsonc', [`${SELLER}/health`, `${SELLER}/agent.json`, `${BUYER}/health`]],
    ['early-access', 'Early access deploy', 'crow-early-access', 'apps/early-access/wrangler.jsonc', ['https://join.crow.direct/version.json']],
  ])('%s: reads the live version, uploads with BUILD_COMMIT, passes every check, records and exits 0', async (app, title, worker, config, urls) => {
    const r = await run({ args: ['--app', app] });
    expect(r.code).toBe(0);
    expect(r.wrangler).toEqual([`deployments status --name ${worker} --json`, `deploy --config ${config} --var BUILD_COMMIT:${COMMIT}`]);
    expect(r.probes).toEqual(urls.map((url) => ({ url, at: 0 })));
    expect(r.record).toBe(`**${title} 2026-11-11 09:05 UTC, commit \`016c28e\` on branch \`main\`: pass.** ${worker} \`${AFTER}\` (rollback target \`${BEFORE}\`).`);
    expect(r.err).toBe('');
  });

  it('rolls back when /health never names the commit and reads operational within 120 s, polling every 5 s', async () => {
    const r = await run({ answers: { [HEALTH]: [ok({ status: 'degraded', commit: COMMIT, reason: 'STRIPE_WEBHOOK_SECRET is not set' })] }, live: [BEFORE, AFTER, BEFORE] });
    expect(r.code).toBe(1);
    expect(r.probes.map((p) => p.at)).toEqual(Array.from({ length: 25 }, (_, i) => i * 5000));
    expect(r.wrangler).toEqual([STATUS, UPLOAD, STATUS, ROLLBACK, STATUS]);
    expect(r.record).toBe(`**Approve page deploy 2026-11-11 09:05 UTC, commit \`016c28e\` on branch \`main\`: FAIL, ${HEALTH} did not name the commit and read operational within 120 s (last answer: it names the commit but reads degraded: STRIPE_WEBHOOK_SECRET is not set).** crow-approve \`${AFTER}\` (rollback target \`${BEFORE}\`, rolled back).`);
  });

  it('rolls back at once when a health line reports degraded, and stops at the first check that waits', async () => {
    const degraded = await run({ args: ['--app', 'test-agents'], answers: { [`${BUYER}/health`]: [ok({ status: 'degraded', reason: 'no mandate' })] }, live: [BEFORE, AFTER, BEFORE] });
    expect(degraded.code).toBe(1);
    expect(degraded.probes).toHaveLength(3);
    expect(degraded.record).toContain(`FAIL, ${BUYER}/health reports degraded: no mandate.**`);
    const card = await run({ args: ['--app', 'test-agents'], answers: { [`${SELLER}/agent.json`]: [{ status: 0, body: '' }, ok({})] } });
    expect(card.code).toBe(0);
    expect(card.probes.map((p) => p.at)).toEqual([0, 0, 5000, 5000, 5000]);
  });

  it.each([
    ['the upload is refused and the live version did not change', { upload: { code: 1, out: 'Authentication error' } }, [STATUS, UPLOAD, STATUS], 'crow-approve `not deployed` (rollback target `545afdd8-1e1c-40ff-aa35-2eea83d9ec0e`).'],
    ['the upload names no new version', { upload: { code: 0, out: 'Total Upload: 512.00 KiB' } }, [STATUS, UPLOAD, STATUS], "FAIL, crow-approve's upload was refused."],
    ['the upload failed after it changed the live version', { upload: { code: 1, out: `Current Version ID: ${AFTER}\nA route could not be set` }, live: [BEFORE, AFTER, BEFORE] }, [STATUS, UPLOAD, STATUS, ROLLBACK, STATUS], `crow-approve \`${AFTER}\` (rollback target \`${BEFORE}\`, rolled back).`],
    ['wrangler cannot say which version is live before the upload', { live: [null] }, [STATUS], 'crow-approve `not deployed` (rollback target `unknown`).'],
    ['wrangler can no longer say which version is live after a failed check', { answers: { [HEALTH]: [{ status: 500, body: '' }] }, live: [BEFORE, null, BEFORE] }, [STATUS, UPLOAD, STATUS, ROLLBACK, STATUS], `crow-approve \`${AFTER}\` (rollback target \`${BEFORE}\`, rolled back).`],
    ['the rollback does not take', { answers: { [HEALTH]: [{ status: 500, body: '' }] }, live: [BEFORE, AFTER, AFTER] }, [STATUS, UPLOAD, STATUS, ROLLBACK, STATUS], `(rollback target \`${BEFORE}\`, ROLLBACK FAILED).`],
    ['wrangler refuses the rollback', { answers: { [HEALTH]: [{ status: 500, body: '' }] }, live: [BEFORE, AFTER, BEFORE], rollback: { code: 1 } }, [STATUS, UPLOAD, STATUS, ROLLBACK], 'ROLLBACK FAILED'],
  ])('exits 1 when %s', async (_, stage, wrangler, recorded) => {
    const r = await run(stage as Stage);
    expect(r.code).toBe(1);
    expect(r.wrangler).toEqual(wrangler);
    expect(r.record).toContain(recorded);
    if (recorded.includes('ROLLBACK FAILED')) expect(r.err).toContain(`ROLLBACK FAILED for crow-approve. Run: pnpm exec wrangler rollback ${BEFORE} --name crow-approve --durable-objects-code-update-mode deferred 60s`);
  });

  it.each([[[]], [['--app']], [['--app', 'site']], [['--app', '__proto__']], [['--app', 'approve', '--minify']], [['--app', 'approve', '--dry-run', '--dry-run']], [['--app', 'approve', '--app', 'early-access']], [['--dry-run']]])(
    'refuses %j before git or wrangler runs, so no argument can skip the checks',
    async (args) => {
      const r = await run({ args });
      expect(r.code).toBe(2);
      expect(r.wrangler).toEqual([]);
      expect(r.err).toMatch(/^Refused: node scripts\/deploy-worker\.mjs takes --app <approve \| test-agents \| early-access>/);
    },
  );

  it('refuses a checkout with a tracked change in the pre-flight, with exit code 2 and no wrangler command', async () => {
    const r = await run({ status: ' M apps/test-ramp/src/app.ts\n' });
    expect(r.code).toBe(2);
    expect(r.wrangler).toEqual([]);
    expect(r.err).toMatch(/^Refused: 1 tracked file differs .* then run node scripts\/deploy-worker\.mjs --app approve again\.$/);
  });

  it('--dry-run runs the pre-flight, says what it would upload, and has wrangler bundle without uploading', async () => {
    const pass = await run({ args: ['--app', 'approve', '--dry-run'], upload: { code: 0, out: '--dry-run: exiting now.' } });
    expect(pass.code).toBe(0);
    expect(pass.wrangler).toEqual([`${UPLOAD} --dry-run`]);
    expect(pass.probes).toEqual([]);
    expect(pass.out).toContain(`Pre-flight: pass, commit ${COMMIT}.`);
    expect(pass.out).toContain(`Would upload crow-approve from apps/test-ramp/wrangler.jsonc, then read ${HEALTH} every 5 s`);
    const refused = await run({ args: ['--app', 'approve', '--dry-run'], head: 'b'.repeat(40) });
    expect(refused.code).toBe(2);
    expect(refused.out).toMatch(/^Pre-flight: Refused: branch `main` is at commit `bbbbbbb`/);
    expect((await run({ args: ['--app', 'approve', '--dry-run'], upload: { code: 3, out: 'Build failed' } })).code).toBe(3);
  });
});
