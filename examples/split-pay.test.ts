import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MemoryStorage, PublicWorld } from '@holdback/demo-cloud';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serveTwoOrigins } from './two-origins.ts';

const script = fileURLToPath(new URL('./split-pay.ts', import.meta.url));
let demo: { urls: [string, string]; close(): Promise<void> };
beforeAll(async () => {
  const world = await PublicWorld.open({ storage: new MemoryStorage(), env: { OPERATOR_FEE_BPS: '1', OPERATOR_FEE_MIN: '10000' }, faucetPerClient: 1000 });
  demo = await serveTwoOrigins(world, { tickMs: 50 });
});
afterAll(() => demo.close());

function run(args: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { env: { PATH: process.env['PATH'] ?? '', HOLDBACK_OPERATORS: demo.urls.join(',') } });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (out += d.toString()));
    child.on('exit', (code) => resolve({ code, out }));
    child.stdin.end();
  });
}

describe('split-pay.ts (crow#972)', () => {
  it('pays the booking by a settlement once production is Held, then releases production on a checked delivery', async () => {
    const r = await run([]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/^offer +booking 0x[0-9a-f]{6}\.\.\.[0-9a-f]{4} offered: 100 tUSD, its terms name production 0x/m);
    expect(r.out).toMatch(/^verify +seller: production 0x[0-9a-f]{6}\.\.\.[0-9a-f]{4} Held at every operator with 401 tUSD/m);
    expect(r.out).toMatch(/^settle +booking Settled: 100 tUSD paid to the seller now/m);
    expect(r.out).toMatch(/^outcome +production Released$/m);
    expect(r.out).toMatch(/^balances +buyer paid 501\.\d+ tUSD in all; seller holds 1500 tUSD/m);
    expect(r.out).toMatch(/\ndone +commitment 0x[0-9a-f]{64} Settled\ndone +commitment 0x[0-9a-f]{64} Released\n/);
  }, 120_000);

  it('refuses an --outcome it does not know, before any call', async () => {
    const r = await run(['--outcome', 'late']);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('--outcome takes delivered or missed, not late');
  });
});
