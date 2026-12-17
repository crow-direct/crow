import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..', '..', '..');

const MEASUREMENT_HARNESSES: Record<string, string> = {
  'packages/settlement/evm/gas.ts': "measures D4's settlement paths, the carried delivery's two-transaction path among them",
  'packages/testkit/src/stub-settlement.ts': 'runs the scenario fixtures against the contracts on a local chain, beside SimChain',
};

describe('every operator world posts a delivery before a decision or an accept that would carry it (crow#1159)', () => {
  const sources = execFileSync('git', ['ls-files', '*.ts', '*.mjs'], { cwd: root, encoding: 'utf8' })
    .split('\n')
    .filter((f) => f && !/\.test\.ts$|\/test\/|\/dist\//.test(f));
  const calling = (pattern: RegExp) => sources.filter((f) => pattern.test(readFileSync(join(root, f), 'utf8')));

  it('builds an EVM settlement with create only in a measurement harness; any other code builds it with restore, which always posts first', () => {
    const creators = calling(/EvmSettlement\.create\(/);
    expect(creators.filter((f) => !Object.hasOwn(MEASUREMENT_HARNESSES, f)), 'an operator world must open its settlement with EvmSettlement.restore, or pass { postDeliveryFirst: true } and be listed here with its reason').toEqual([]);
    expect(Object.keys(MEASUREMENT_HARNESSES).every((f) => creators.includes(f))).toBe(true);
  });

  it('carries an unposted delivery nowhere but in the gas measurement: no other code calls carryDelivery (review of crow#1339, finding 3)', () => {
    expect(calling(/\.carryDelivery\(/)).toEqual(['packages/settlement/evm/gas.ts']);
  });

  it('gives restore no way to switch it off', () => {
    const code = readFileSync(join(root, 'packages/settlement/evm/evm-settlement.ts'), 'utf8');
    const restore = code.slice(code.indexOf('static async restore('), code.indexOf('\n  }\n', code.indexOf('static async restore(')));
    expect(restore).toMatch(/new EvmSettlement\(chain, genesis, wall, true\)/);
    expect(calling(/postDeliveryFirst:\s*false/)).toEqual([]);
  });
});
