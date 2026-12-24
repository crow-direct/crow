import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAINNET_CHAIN_IDS, TEST_CHAINS } from '../packages/core/src/index.ts';
import { startupGuards } from '../apps/operator/src/guards.ts';
import { assertSafeChain, LiveChain, type DeploymentFile } from '../packages/settlement/evm/live-entry.ts';
import { describe, expect, it } from 'vitest';
import { chainGuard } from '../apps/test-ramp/src/guards.ts';
import { TEST_CHAIN_IDS } from '../apps/test-agents/src/buyer.ts';
import { SEPOLIA } from '../examples/deployments.ts';
import { assertRoundChain } from '../examples/e2e-chain.ts';
import { pinFor } from '../examples/mandate.ts';
import { testChainProblem } from '../examples/procure-chain.ts';

const root = join(import.meta.dirname, '..');
const BASE = 8453;
const onBase = { ...SEPOLIA!, chainId: BASE } as DeploymentFile;

describe('Base mainnet is refused everywhere a chain is accepted (hard rule: no real money, crow#1146)', () => {
  it.each<[string, () => unknown]>([
    ['the settlement adapter', () => assertSafeChain(BASE)],
    ['a live chain, before it reads anything', () => new LiveChain({ deployment: onBase, rpcUrls: ['https://127.0.0.1:1'], relayerKey: `0x${'11'.repeat(32)}` })],
    ['an operator at start', () => startupGuards({ env: {}, chainId: BASE })],
    ['an operator told to allow it', () => startupGuards({ env: { HOLDBACK_ALLOW_TEST_CHAIN_IDS: String(BASE) }, chainId: BASE })],
    ['the test ramp', () => chainGuard(BASE)],
    ['a live round', () => assertRoundChain(BASE, BASE)],
    ['a mandate signer', () => pinFor({ deployment: JSON.stringify(onBase) })],
  ])('%s', (_name, run) => {
    expect(run).toThrow(/8453/);
  });

  it('the lists of allowed chains do not hold it', () => {
    expect(MAINNET_CHAIN_IDS).toContain(BASE);
    expect(Object.keys(TEST_CHAINS)).not.toContain(String(BASE));
    expect(TEST_CHAIN_IDS).not.toContain(BASE);
    expect(testChainProblem(BASE, BASE)).toMatch(/8453/);
  });

  it('no other source file names it, so no list can let it in', () => {
    const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '*.ts', '*.mjs', '*.js', '*.sh', '*.json', '*.jsonc', '*.sol'], { cwd: root, encoding: 'utf8' }).split('\n').filter((f) => f && !/\.test\.|^contracts\/test\/|^vault\/test\//.test(f));
    const naming = files.filter((f) => /(?<![\w.-])(?:8453|0x2105)(?![\w.-])/.test(readFileSync(join(root, f), 'utf8')));
    expect(naming.sort()).toEqual(['examples/e2e-chain.ts', 'packages/core/src/chains.ts', 'scripts/metrics/refresh-prices.mjs']);
  });
});
