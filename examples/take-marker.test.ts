import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ANVIL_SKIP, anvilReady, root } from './e2e-world.ts';
import { cover, tool, type Mark } from './marker-kit.ts';
import { standingWorld, type StandingWorld } from './take-world.ts';

describe.skipIf(!anvilReady)(`take.mjs on anvil: a marker in every field of every route it reads (crow#1328)${ANVIL_SKIP}`, () => {
  let w: StandingWorld, logs: string;
  beforeAll(async () => {
    w = await standingWorld();
    logs = mkdtempSync(join(tmpdir(), 'take-marker-'));
  }, 180_000);
  afterAll(async () => {
    await w?.close();
    if (logs) rmSync(logs, { recursive: true, force: true });
  });

  it('every answer take.mjs reads, spoiled field by field, is refused or kept as data, and never speaks in its voice', () => cover({
    name: 'take.mjs',
    dataOnStdout: true,
    run: async (m: Mark) => {
      const own = mkdtempSync(join(logs, 'store-'));
      const takeMjs = join(root, 'site/take.mjs');
      const shown = await tool(logs, takeMjs, [w.cardJson, 'customers-2', own, '100000000'], w.env, m, { timeoutMs: 120_000 });
      const id = shown.code === 3 ? /"commitmentId":"(0x[0-9a-f]{64})"/.exec(shown.out)?.[1] : undefined;
      if (!id) return shown;
      const done = await tool(logs, takeMjs, ['approve', own, id, '100000000'], w.env, m, { timeoutMs: 240_000 });
      return { code: done.code, out: shown.out + done.out, err: shown.err + done.err, log: [...shown.log, ...done.log] };
    },
    honest: (r) => expect(r.code, r.err).toBe(0),
  }, 16), 900_000);
});
