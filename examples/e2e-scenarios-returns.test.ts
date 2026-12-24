import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { roundKey } from './e2e-keys.ts';
import { ANVIL_SKIP, anvilReady, anvilWorld, driver, expectNoSecrets, results, simWorld, type AnvilWorld, type Served } from './e2e-world.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const failed = (rec: J) => rec.checks.filter((c: J) => !c.ok).map((c: J) => `${c.name}: ${c.detail}`);

describe('e2e-scenarios-returns.ts: a returned delivery, and a reject accepted in its grace period (crow#1146)', () => {
  describe('against the demo world on SimChain', () => {
    let demo: Served;
    beforeAll(async () => {
      demo = await simWorld();
    });
    afterAll(() => demo.close());

    it('runs 13 and 14 to Released', async () => {
      const seed = generatePrivateKey();
      const out = mkdtempSync(join(tmpdir(), 'e2e-returns-'));
      const r = await driver(['run', '13', '14'], { E2E_SEPOLIA_SEED: seed, HOLDBACK_OPERATORS: demo.urls.join(','), E2E_OUT: out });
      const { folder, byId } = results(out);
      for (const id of ['13', '14']) expect(failed(byId[id]), r.out).toEqual([]);
      expect(r.out, r.out).toMatch(/^results: 13 pass, 14 pass$/m);
      expectNoSecrets(seed, r.out, folder);
    }, 300_000);
  });

  describe.skipIf(!anvilReady)(`against the demo world on anvil${ANVIL_SKIP}`, () => {
    let demo: AnvilWorld;
    beforeAll(async () => {
      demo = await anvilWorld();
    }, 180_000);
    afterAll(async () => {
      await demo?.close();
    });

    it('runs 13 and 14 with the money and the events read back from the chain', async () => {
      const seed = generatePrivateKey();
      const out = mkdtempSync(join(tmpdir(), 'e2e-returns-anvil-'));
      for (const role of ['buyer', 'seller'] as const) await demo.setBalance(privateKeyToAccount(roundKey(seed, role)).address, 10n ** 18n);
      const r = await driver(['run', '13', '14', '--no-homepage'], { E2E_SEPOLIA_SEED: seed, HOLDBACK_OPERATORS: demo.urls.join(','), E2E_OUT: out, HOLDBACK_DEPLOYMENT: JSON.stringify(demo.deployment), SEPOLIA_RPC_URL: demo.rpcUrl });
      const { folder, byId } = results(out);
      for (const id of ['13', '14']) expect(failed(byId[id]), r.out).toEqual([]);
      const calls = (id: string) => byId[id].deals[0].transactions.flatMap((t: J) => t.calls.map((c: J) => c.fn)).filter((f: string) => f !== 'transferWithAuthorization');
      expect(calls('13')).toEqual(['agreeAndFund', 'deliver', 'decide', 'deliver', 'decide']);
      expect(calls('14')).toEqual(['agreeAndFund', 'deliver', 'decide', 'earlyAccept']);
      expectNoSecrets(seed, r.out, folder);
    }, 600_000);
  });
});
