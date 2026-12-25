import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ANVIL_SKIP, anvilReady, root } from './e2e-world.ts';
import { call, CSV, standingWorld, type StandingWorld } from './take-world.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const TIMING = { offerExpiresInSec: 45, fundWithinSec: 52, deliverWithinSec: 60 };
const CLOCK_SPEED = 60;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Run = { code: number | null; out: string; err: string };
const run = (args: string[], env: Record<string, string>, imports: string[] = []): Promise<Run> =>
  new Promise((resolve) => {
    const p = spawn(process.execPath, [...imports.flatMap((i) => ['--import', i]), join(root, 'site/take.mjs'), ...args], { env: { PATH: process.env['PATH'] ?? '', CROW_RELEASES_URL: 'off', ...env } });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    const timer = setTimeout(() => p.kill('SIGKILL'), 120_000);
    p.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
  });
const lines = (text: string): J[] => text.trim().split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));

describe.skipIf(!anvilReady)(`site/take.mjs resume on anvil, after the hold of a standing take was refunded${ANVIL_SKIP}`, () => {
  let w: StandingWorld, dir: string;
  const deliveryRequests = (id: string) => w.a.requests.filter((q) => q === `POST /v1/commitments/${id}/deliveries`);
  const funded = async (store: string): Promise<string> => {
    const shown = await run([w.cardJson, 'customers-2', store, '100000000'], w.env);
    expect(shown.code, shown.err).toBe(3);
    const id = JSON.parse(shown.out).commitmentId as string;
    const paid = await run(['approve', store, id, '100000000', '--stop-after-funding'], w.env);
    expect(paid.code, paid.err).toBe(0);
    for (const op of w.a.urls) expect((await call(op, 'GET', `/v1/commitments/${id}`)).escrowState).toBe('Held');
    expect(deliveryRequests(id)).toEqual([]);
    return id;
  };

  beforeAll(async () => {
    w = await standingWorld(TIMING);
    dir = mkdtempSync(join(tmpdir(), 'take-refunded-'));
    writeFileSync(join(dir, 'clock.mjs'), `const now = Date.now, from = now();\nDate.now = () => from + (now() - from) * ${CLOCK_SPEED};\n`);
  }, 180_000);
  afterAll(async () => {
    await w?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('resume reports the refund of a take no one delivered, and posts its standing delivery only while the hold is live', async () => {
    const late = await funded(join(dir, 'late'));

    const live = await funded(join(dir, 'live'));
    const delivered = await run(['resume', join(dir, 'live'), live], w.env);
    expect(delivered.code, delivered.err).toBe(0);
    expect(lines(delivered.out).at(-1)).toMatchObject({ commitmentId: live, outcome: 'Released' });
    expect(readFileSync(lines(delivered.out).at(-1).file, 'utf8')).toBe(CSV);
    expect(deliveryRequests(live).length).toBeGreaterThan(0);

    const states = () => Promise.all(w.a.urls.map(async (op) => (await call(op, 'GET', `/v1/commitments/${late}`)).escrowState));
    const deliverBy = Date.parse((await call(w.a.urls[0], 'GET', `/v1/commitments/${late}`)).deadlines.deliverBy);
    let reclaimAsked = false;
    for (const end = Date.now() + 150_000; Date.now() < end && (await states()).some((s) => s !== 'Refunded'); await sleep(500)) {
      if (!reclaimAsked && Date.parse((await call(w.a.urls[0], 'GET', '/.well-known/holdback.json')).settlementTime) > deliverBy) reclaimAsked = await call(w.a.urls[0], 'POST', `/v1/commitments/${late}/triggers/reclaim`, {}).then(() => true, () => false);
    }
    expect(await states()).toEqual(['Refunded', 'Refunded']);
    for (const op of w.a.urls) expect((await call(op, 'GET', `/v1/commitments/${late}/events?limit=200`)).items.map((e: J) => e.type)).not.toContain('delivery.submitted');
    expect(deliveryRequests(late)).toEqual([]);
    cpSync(join(dir, 'late'), join(dir, 'late-folder'), { recursive: true });

    for (const [form, store, args] of [['by commitment ID', join(dir, 'late'), [late]], ['by folder', join(dir, 'late-folder'), []]] as const) {
      const resumed = await run(['resume', store, ...args], w.env, [join(dir, 'clock.mjs')]);
      const result = lines(resumed.out).at(-1) ?? null;
      const got = { deliveryRequests: deliveryRequests(late), code: resumed.code, saysFunded: /is funded/.test(resumed.err), saysDelivered: /"delivered"/.test(resumed.err), errors: lines(resumed.err).filter((l) => 'error' in l), reports: lines(resumed.err).map((l) => l.kind).filter(Boolean), result: result && { commitmentId: result.commitmentId, outcome: result.outcome, file: result.file, plaintextSha256: result.plaintextSha256, steps: result.transactions.map((x: J) => x.step) }, workFile: existsSync(join(store, `${late}.work`)) };
      expect(got, `${form}: ${resumed.err}`).toEqual({ deliveryRequests: [], code: 0, saysFunded: false, saysDelivered: false, errors: [], reports: ['refunded'], result: { commitmentId: late, outcome: 'Refunded', file: null, plaintextSha256: null, steps: ['hold.funded', 'settlement.reclaimed'] }, workFile: false });
    }
  }, 420_000);
});
