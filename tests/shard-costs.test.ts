import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MIN_SECONDS, parseDurations } from '../scripts/shard-costs.mjs';
import { balance, longestFirst } from '../vitest.config.ts';

describe('shard costs from CI logs', () => {
  it('reads per-file times from shard logs, keeps the slowest sighting, drops files under the floor', () => {
    const logs = [
      '2026-12-09T13:16:10.3Z \x1b[32m✓\x1b[39m examples/a.test.ts \x1b[2m(\x1b[22m28 tests\x1b[2m)\x1b[22m 7332ms\n2026-12-09T13:16:11.1Z ↓ packages/b.test.ts (20 tests | 20 skipped)',
      '2026-12-09T13:17:00.0Z ❯ apps/c.test.ts (13 tests | 1 failed) 11213ms\n2026-12-09T13:17:01.0Z ✓ examples/a.test.ts (28 tests) 9600ms\n2026-12-09T13:17:02.0Z ✓ tests/d.test.ts (3 tests) 900ms',
    ];
    expect(parseDurations(logs)).toEqual({ 'apps/c.test.ts': 11, 'examples/a.test.ts': 10 });
    expect(MIN_SECONDS).toBe(2);
  });

  it('the committed costs give every shard a share within a tenth of the mean', () => {
    const { costs } = JSON.parse(readFileSync(new URL('../ci/test-costs.json', import.meta.url), 'utf8'));
    const files = Object.keys(costs);
    const sums = balance(files, 4).map((g) => g.reduce((s, f) => s + costs[f], 0));
    const mean = sums.reduce((a, b) => a + b, 0) / 4;
    for (const s of sums) expect(Math.abs(s - mean) / mean).toBeLessThan(0.1);
  });

  it('the chain tests start with the costliest file, and files without a cost keep their order behind them (CI time)', () => {
    const { costs } = JSON.parse(readFileSync(new URL('../ci/anvil-costs.json', import.meta.url), 'utf8')) as { costs: Record<string, number> };
    const listed = ['ci/anvil-world.txt', 'ci/anvil-settlement.txt'].flatMap((l) => readFileSync(new URL(`../${l}`, import.meta.url), 'utf8').split('\n').filter(Boolean));
    for (const f of Object.keys(costs)) expect(listed.some((l) => f === l || f.startsWith(`${l}/`)), f).toBe(true);
    const world = readFileSync(new URL('../ci/anvil-world.txt', import.meta.url), 'utf8').split('\n').filter(Boolean);
    const ordered = longestFirst([...world, 'tests/unknown-a.test.ts', 'tests/unknown-b.test.ts'], (f) => f);
    expect(ordered[0]).toBe('apps/demo-cloud/src/timeouts.anvil.test.ts');
    expect(ordered.slice(-2)).toEqual(['tests/unknown-a.test.ts', 'tests/unknown-b.test.ts']);
    for (let i = 1; i < ordered.length; i++) expect(costs[ordered[i - 1]!] ?? 0).toBeGreaterThanOrEqual(costs[ordered[i]!] ?? 0);
  });
});
