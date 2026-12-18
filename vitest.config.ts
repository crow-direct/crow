import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { defineConfig } from 'vitest/config';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

const COST: Record<string, number> = JSON.parse(readFileSync(new URL('./ci/test-costs.json', import.meta.url), 'utf8')).costs;
const CHAIN_COST: Record<string, number> = JSON.parse(readFileSync(new URL('./ci/anvil-costs.json', import.meta.url), 'utf8')).costs;
const DEFAULT_COST = 1;

export function balance(files: readonly string[], count: number): string[][] {
  const shards = Array.from({ length: count }, () => ({ cost: 0, files: [] as string[] }));
  const cost = (f: string) => COST[f] ?? DEFAULT_COST;
  const ordered = [...files].sort((a, b) => cost(b) - cost(a) || (a < b ? -1 : a > b ? 1 : 0));
  for (const f of ordered) {
    const lightest = shards.reduce((min, s) => (s.cost < min.cost ? s : min));
    lightest.files.push(f);
    lightest.cost += cost(f);
  }
  return shards.map((s) => s.files);
}

export function longestFirst<T>(files: readonly T[], path: (f: T) => string): T[] {
  const cost = (f: T) => CHAIN_COST[path(f)] ?? COST[path(f)] ?? 0;
  return [...files].sort((a, b) => cost(b) - cost(a));
}

class BalancedSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const path = (f: TestSpecification) => relative(this.ctx.config.root, f.moduleId).split('\\').join('/');
    return longestFirst(await super.sort(files), path);
  }

  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { config } = this.ctx;
    if (!config.shard) return files;
    const path = (f: TestSpecification) => relative(config.root, f.moduleId).split('\\').join('/');
    const mine = new Set(balance(files.map(path), config.shard.count)[config.shard.index - 1]);
    return files.filter((f) => mine.has(path(f)));
  }
}

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts', 'packages/*/src/**/*.test.ts', 'packages/settlement/sim/**/*.test.ts', 'packages/settlement/evm/**/*.test.ts','apps/*/src/**/*.test.ts', 'apps/demo/agents/**/*.test.ts', 'examples/*.test.ts', 'tools/sim/*.test.ts', 'tools/duet/*.test.ts', 'tools/procure/*.test.ts', 'tools/selection-bench/*.test.ts', 'tools/make-or-buy/*.test.ts', 'tools/contract/*.test.ts', 'tools/verdict/*.test.ts'],
    sequence: { sequencer: BalancedSequencer },
    testTimeout: 30_000,
  },
});
