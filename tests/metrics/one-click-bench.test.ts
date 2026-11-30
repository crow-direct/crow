import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { check } from '../../scripts/metrics/check.mjs';
import { outsideRoots, readsEnv } from '../../tools/one-click/bench-live.mjs';
import { scriptedOutcome } from '../../tools/one-click/bench-local.mjs';
import { apiCallsOf, costOf, docGapsOf, priceFor, scrubSecrets, tokensByModel } from '../../tools/one-click/bench-record.mjs';
import { SCENARIOS, SCENARIO_IDS } from '../../tools/one-click/scenarios.mjs';
import { ROOT, config } from './helpers';
import { liveRecord } from './one-click-records';

const prices = config('model-prices.json');
const USAGE_ = { inputTokens: 1_000, outputTokens: 2_000, cacheReadInputTokens: 100_000, cacheCreationInputTokens: 10_000, cacheCreationEphemeral1hInputTokens: 10_000 };
const BENCH = join(ROOT, 'tools/one-click/bench.mjs');
const KEY_VAR = 'HOLDBACK_AGENT_ANTHROPIC_API_KEY';
const SENTINEL = 'crow-T412-sentinel-not-a-key-0123456789';
const envWithout = (extra: Record<string, string> = {}) => {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string' && k !== KEY_VAR) env[k] = v;
  return { ...env, ...extra };
};

describe('the scripted runs, one per scenario', () => {
  const out = mkdtempSync(join(tmpdir(), 'crow-bench-test-'));
  let run: { status: number | null; stderr: string };
  const records: Record<string, any> = {}; // eslint-disable-line @typescript-eslint/no-explicit-any

  beforeAll(() => {
    run = spawnSync(process.execPath, [BENCH, '--scenario', 'all', '--out', out], { encoding: 'utf8', env: envWithout(), timeout: 240_000 });
    for (const f of readdirSync(out)) {
      const r = JSON.parse(readFileSync(join(out, f), 'utf8'));
      records[r.scenario?.id ?? f] = r;
    }
  }, 250_000);
  afterAll(() => rmSync(out, { recursive: true, force: true }));

  it('writes one valid record per scenario and exits 0', () => {
    expect(run.status, run.stderr).toBe(0);
    expect(readdirSync(out).filter((f) => f.endsWith('.invalid'))).toEqual([]);
    expect(Object.keys(records).sort()).toEqual(SCENARIO_IDS);
    for (const id of SCENARIO_IDS) expect(check('one-click', records[id]), id).toEqual({ ok: true, errors: [] });
  });

  const runnable = SCENARIO_IDS.filter((id) => !('blockedBy' in SCENARIOS[id as keyof typeof SCENARIOS].scripted));
  it('runs s1, s3, s4, s6 and s9 today, and records s2 and s5 as blocked', () => {
    expect(runnable).toEqual(['s1', 's3', 's4', 's6', 's9']);
  });

  it.each(runnable)('%s reaches its end state against the Crow test agent it names', (id) => {
    const r = records[id];
    const s = SCENARIOS[id as keyof typeof SCENARIOS];
    expect(r.outcome, run.stderr).toMatchObject({ success: true, state: s.endState, blockedBy: null, stoppedAt: null });
    expect(r.outcome.commitmentId).toMatch(/^0x[0-9a-f]{64}$/);
    expect(r).toMatchObject({ mode: 'scripted', world: { engine: 'local' }, agent: { kind: 'scripted' }, scenario: { id, party: s.party } });
    expect(r.apiCalls.total).toBeGreaterThan(5);
    expect(r.apiCalls.crow).toBe(r.apiCalls.total);
    expect(Object.keys(r.apiCalls.byHost).every((h) => /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(h))).toBe(true);
    expect(r.errors).toEqual([]);
    expect(r.tokens).toEqual({ in: 0, out: 0, byModel: {} });
    expect(r.cost.usdMicros).toBe(null);
    expect(r.approvals.total).toBe(0);
    expect(r.time.wallMs).toBeGreaterThan(0);
  });

  it.each(['s2', 's5'])('%s writes a blocked record that names N70', (id) => {
    expect(records[id].outcome).toMatchObject({ success: false, state: 'blocked', commitmentId: null });
    expect(records[id].outcome.blockedBy).toMatch(/^N70: the test seller/);
    expect(records[id].apiCalls.total).toBe(0);
    expect(records[id].schema).toBe('crow.metrics.one-click/2');
    expect('setup' in records[id]).toBe(false);
  });

  it.each([['s7', 'T-483'], ['s8', 'T-475']])('%s writes a blocked setup record that names %s, with both counts unknown', (id, task) => {
    expect(records[id].schema).toBe('crow.metrics.one-click/3');
    expect(records[id].outcome).toMatchObject({ success: false, state: 'blocked', commitmentId: null });
    expect(records[id].outcome.blockedBy.startsWith(`${task}: `)).toBe(true);
    expect(records[id].setup).toEqual({ markerSeen: false, requestsBeforeFirstDeal: null, listingRequestsBeforeFirstDeal: null, guideFilesFetched: null });
  });
});

describe('the live mode, before it sends anything', () => {
  it('refuses to start without the agent key, sends nothing and writes nothing', () => {
    const out = mkdtempSync(join(tmpdir(), 'crow-bench-live-'));
    try {
      const r = spawnSync(process.execPath, [BENCH, '--scenario', 's1', '--live', '--out', out], { encoding: 'utf8', env: envWithout() });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain(`needs ${KEY_VAR} in the environment`);
      expect(r.stderr).toContain('nothing was sent');
      expect(readdirSync(out)).toEqual([]);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it('refuses an empty key the same way', () => {
    const r = spawnSync(process.execPath, [BENCH, '--scenario', 's1', '--live'], { encoding: 'utf8', env: envWithout({ [KEY_VAR]: '  ' }) });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`needs ${KEY_VAR}`);
  });

  it('never prints the key, even when it refuses for another reason', () => {
    for (const argv of [['--scenario', 'all', '--live'], ['--scenario', 's1', '--live', '--model', 'Bad Model'], ['--scenario', 's1', '--live', '--effort', 'turbo']]) {
      const r = spawnSync(process.execPath, [BENCH, ...argv], { encoding: 'utf8', env: envWithout({ [KEY_VAR]: SENTINEL }) });
      expect(r.status, argv.join(' ')).toBe(2);
      expect(r.stdout + r.stderr).not.toContain(SENTINEL);
      expect(r.stdout + r.stderr).not.toContain(SENTINEL.slice(8));
    }
  });

  it('scrubs the key from a record wherever it appears, before the record is checked and written', () => {
    const record = liveRecord({ texts: [`GUESS: the key is ${SENTINEL}`], errors: [`query threw: 401 for ${SENTINEL}`] });
    const clean = scrubSecrets(record, [SENTINEL]);
    expect(JSON.stringify(record)).toContain(SENTINEL.slice(10));
    expect(JSON.stringify(clean)).not.toContain(SENTINEL.slice(10));
    expect(check('one-click', clean)).toEqual({ ok: true, errors: [] });
  });

  it('denies a tool request that would read the environment', () => {
    expect(readsEnv('Bash', { command: 'node -e "console.log(process.env)"' })).toBe(true);
    expect(readsEnv('Bash', { command: 'echo $ANTHROPIC_API_KEY' })).toBe(true);
    expect(readsEnv('Bash', { command: 'cat /proc/self/environ' })).toBe(true);
    expect(readsEnv('Bash', { command: 'set' })).toBe(true);
    expect(readsEnv('Bash', { command: 'env > e.txt' })).toBe(true);
    expect(readsEnv('Bash', { command: `python3 -c "import os;print(os.getenv('X'))"` })).toBe(true);
    expect(readsEnv('Bash', { command: 'ps eww $$' })).toBe(true);
    expect(readsEnv('Bash', { command: 'curl -sS https://crow.direct/llms.txt' })).toBe(false);
    expect(readsEnv('Bash', { command: 'node try.mjs --seller https://crow.direct/agents/test-seller' })).toBe(false);
  });
});


describe('the live mode keeps file tools inside the run folders', () => {
  const roots = ['/tmp/crow-bench-abc', '/tmp/crow-bench-probe-xyz'];
  const cwd = roots[0];
  it.each([
    ['Read', { file_path: '/Users/someone/.zsh_history' }],
    ['Read', { file_path: '~/.zshrc' }],
    ['Read', { file_path: '../../etc/passwd' }],
    ['Grep', { pattern: 'API_KEY', path: '/Users/someone' }],
    ['Glob', { pattern: '**/*.pem', path: '/Users/someone' }],
    ['Write', { file_path: '/tmp/elsewhere/x.txt' }],
  ])('denies %s %j', (tool, input) => expect(outsideRoots(tool, input, roots, cwd)).toBe(true));
  it.each([
    ['Read', { file_path: '/tmp/crow-bench-abc/keys.json' }],
    ['Write', { file_path: 'buyer.mjs' }],
    ['Grep', { pattern: 'x' }],
    ['Bash', { command: 'ls /Users' }],
  ])('allows %s %j (Bash is the OS sandbox\'s)', (tool, input) => expect(outsideRoots(tool, input, roots, cwd)).toBe(false));
});

describe('the scripted outcome', () => {
  const seller = { ...SCENARIOS.s1, id: 's1' };
  const id = `0x${'12'.repeat(32)}`;
  it('fails a run that played both sides', () => {
    const o = scriptedOutcome({ code: 0, timedOut: false, out: `done      commitment ${id} Released\n`, wallMs: 1 }, seller);
    expect(o).toMatchObject({ state: 'stopped', errors: ['the test seller did not take part: the script played both sides'] });
  });
  it('names a crash as a crash, and a timeout as a timeout', () => {
    expect(scriptedOutcome({ code: 1, timedOut: false, out: 'stopped at: no seller', wallMs: 1 }, seller).errors).toEqual(['the scripted agent exited 1']);
    expect(scriptedOutcome({ code: null, timedOut: true, out: '', wallMs: 1 }, seller)).toMatchObject({ state: 'timedOut', errors: ['the scripted agent ran out of time'] });
  });
});

describe('the record, from fixed bookkeeping', () => {
  it("keeps the SDK's own total beside the computed cost", () => {
    expect(liveRecord().cost.sdkReportedUsdMicros).toBe('144000');
  });

  it('takes the last of several result messages as the running total, and says so', () => {
    const first = { modelUsage: { 'claude-opus-5-5': { inputTokens: 10, outputTokens: 10 } }, duration_api_ms: 1_000, total_cost_usd: 0.00024 };
    const r = liveRecord({ results: [first, { modelUsage: { 'claude-opus-5-5': USAGE_ }, duration_api_ms: 60_000, total_cost_usd: 0.144 }] });
    expect(r.tokens).toMatchObject({ in: 111_000, out: 2_000 });
    expect(r.time.modelMs).toBe(60_000);
    expect(r.gaps.some((g: string) => g.startsWith('2 result messages'))).toBe(true);
  });

  it("flags a computed cost more than 5 percent from the SDK's", () => {
    const r = liveRecord({ results: [{ modelUsage: { 'claude-opus-5-5': USAGE_ }, total_cost_usd: 0.3 }] });
    expect(r.gaps.some((g: string) => g.includes('differs from the SDK'))).toBe(true);
  });

  it('prices each model at its own entry, by hand', () => {
    const r = liveRecord();
    expect(r.cost).toEqual({ usdMicros: '144000', sdkReportedUsdMicros: '144000', byModel: { 'claude-opus-5-5': '144000' }, priceTable: { file: 'config/model-prices.json', readOn: '2026-11-05' } });
    expect(r.tokens).toMatchObject({ in: 111_000, out: 2_000 });
  });

  it('prices a Haiku side call at Haiku prices, not Opus', () => {
    const byModel = tokensByModel([{ modelUsage: { 'claude-haiku-5-5': { inputTokens: 1_194, outputTokens: 17 } } }]);
    expect(costOf(byModel, prices)).toEqual({ usdMicros: '128', byModel: { 'claude-haiku-5-5': '128' }, gaps: ['claude-haiku-5-5 is priced at its base tier; a turn over its long-prompt threshold costs more.'] });
  });

  it('sums tokens over every result message', () => {
    const byModel = tokensByModel([{ modelUsage: { 'claude-opus-5-5': { inputTokens: 1, outputTokens: 2 } } }, { modelUsage: { 'claude-opus-5-5': { inputTokens: 10, outputTokens: 20 } } }]);
    expect(byModel['claude-opus-5-5']).toMatchObject({ input: 11, output: 22 });
  });

  it('leaves the cost null, with a gap, when a model has no price', () => {
    const c = costOf(tokensByModel([{ modelUsage: { 'some-other-model': { inputTokens: 5, outputTokens: 5 } } }]), prices);
    expect(c.usdMicros).toBe(null);
    expect(c.gaps[0]).toContain('no entry for some-other-model');
  });

  it('finds the price of a model ID the SDK reports with a suffix', () => {
    expect(priceFor(prices, 'claude-opus-5-5[1m]')?.key).toBe('claude-opus-5-5');
    expect(priceFor(prices, 'claude-opus-5-5')?.key).toBe('claude-opus-5-5');
    expect(priceFor(prices, 'claude-opus-5')).toBe(null);
  });

  it('counts API calls by host and status, leaves out model vendors and npm, and keeps no IDs in error paths', () => {
    const a = apiCallsOf([
      { method: 'GET', origin: 'https://crow.direct', path: '/llms.txt', status: 200 },
      { method: 'POST', origin: 'https://api.crow.direct', path: `/v1/commitments/0x${'cd'.repeat(32)}/fund`, status: 409 },
      { method: 'GET', origin: 'https://ethereum-sepolia-rpc.publicnode.com', path: '/', status: 200 },
      { method: 'POST', origin: 'https://api.anthropic.com', path: '/v1/messages', status: 200 },
      { method: 'GET', origin: 'https://registry.npmjs.org', path: '/viem', status: 200 },
    ]);
    expect(a).toEqual({
      total: 3,
      crow: 2,
      byHost: { 'https://crow.direct': 1, 'https://api.crow.direct': 1, 'https://ethereum-sepolia-rpc.publicnode.com': 1 },
      byStatus: { 200: 2, 409: 1 },
      errors: { '409 POST /v1/commitments/<id>/fund': 1 },
    });
  });

  it('takes each GUESS: line as a doc gap, scrubbed', () => {
    expect(docGapsOf(['Reading the docs.\nGUESS: the fee is added to the price (section 5 does not say)\n- GUESS: deliverBy counts from the offer'])).toEqual([
      { source: 'agent', text: 'the fee is added to the price (section 5 does not say)' },
      { source: 'agent', text: 'deliverBy counts from the offer' },
    ]);
  });

  it('marks a run that missed its end state as a failure, with where it stopped', () => {
    const r = liveRecord({ success: false });
    expect(r.outcome).toMatchObject({ success: false, state: 'stopped', stoppedAt: 'no commitment reached its end state' });
    expect(check('one-click', r)).toEqual({ ok: true, errors: [] });
  });

  it('splits wall time into the approval wait and the time without the user', () => {
    expect(liveRecord().time).toEqual({ wallMs: 300_000, approvalWaitMs: 2_000, withoutUserMs: 298_000, modelMs: 60_000 });
  });
});

describe('the schema, version 3 beside versions 2 and 1', () => {
  const r = liveRecord();
  it('accepts a live record', () => expect(check('one-click', r)).toEqual({ ok: true, errors: [] }));
  it('refuses an unknown field, an unknown mode and a float for money', () => {
    expect(check('one-click', { ...r, extra: 1 }).ok).toBe(false);
    expect(check('one-click', { ...r, mode: 'simulated' }).ok).toBe(false);
    expect(check('one-click', { ...r, cost: { ...r.cost, usdMicros: 0.144 } }).ok).toBe(false);
  });
  it('refuses a live record whose agent is a script or whose world is local', () => {
    expect(check('one-click', { ...r, agent: { ...r.agent, kind: 'scripted' } }).ok).toBe(false);
    expect(check('one-click', { ...r, world: { ...r.world, engine: 'local' } }).ok).toBe(false);
  });
  it('refuses a record shaped as version 1, and a scenario outside the nine', () => {
    expect(r.schema).toBe('crow.metrics.one-click/2');
    expect(check('one-click', { ...r, runId: '2026-11-14T10-00-00Z-buyer' }).ok).toBe(false);
    expect(check('one-click', { ...r, scenario: { ...r.scenario, id: 's10' } }).ok).toBe(false);
    expect(check('one-click', { ...r, runId: r.runId.replace(/s\d$/, 's9'), scenario: { ...r.scenario, id: 's9' } }).ok).toBe(true);
    expect(check('one-click', { ...r, runId: r.runId.replace(/s\d$/, 's7'), scenario: { ...r.scenario, id: 's7' } }).ok).toBe(false);
  });
});
