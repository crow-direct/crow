import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { rolldown } from 'rolldown';
import { describe, expect, it } from 'vitest';
import { JUDGED_MAX_PLAINTEXT_BYTES } from './intake.js';

const run = promisify(execFile);
const HEAP_MB = 24;

describe('the scan for a repeated key, on the deepest JSON the judged-intake limit allows', () => {
  const here = fileURLToPath(new URL('.', import.meta.url));
  const PROBE = `
    import { hasRepeatedKey, repeatedKeys } from ${JSON.stringify(join(here, 'json-keys.ts'))};
    const depth = Math.floor((${JUDGED_MAX_PLAINTEXT_BYTES} - 1) / 2);
    const arrays = '['.repeat(depth) + '0' + ']'.repeat(depth);
    const inner = '{"a":1,"a":2}';
    const half = Math.floor((${JUDGED_MAX_PLAINTEXT_BYTES} - inner.length) / 2);
    const nested = '['.repeat(half) + inner + ']'.repeat(half);
    let found;
    repeatedKeys(nested, (path, key) => { found = { levels: path.length, last: path[path.length - 1], key }; return true; });
    process.stdout.write(JSON.stringify({ depth, plain: hasRepeatedKey(arrays), half, found }));
  `;

  it(`reads ${Math.floor((JUDGED_MAX_PLAINTEXT_BYTES - 1) / 2)} nested arrays at --max-old-space-size=${HEAP_MB}, and still names the path of a repeat inside them`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'json-keys-'));
    try {
      const bundle = await rolldown({
        input: 'probe',
        platform: 'node',
        logLevel: 'silent',
        plugins: [{ name: 'probe', resolveId: (id) => (id === 'probe' ? id : null), load: (id) => (id === 'probe' ? PROBE : null) }],
      });
      const file = join(dir, 'probe.mjs');
      try {
        const { output } = await bundle.generate({ format: 'esm', codeSplitting: false });
        writeFileSync(file, output[0].code);
      } finally {
        await bundle.close();
      }
      const { stdout } = await run(process.execPath, [`--max-old-space-size=${HEAP_MB}`, file], { encoding: 'utf8', timeout: 60_000 }).catch((e: { stderr?: string; killed?: boolean }) => {
        const why = e.killed ? 'over 60 s' : ((e.stderr ?? '').split('\n').find((l) => /heap|Allocation|Error/.test(l)) ?? 'no reason printed');
        throw new Error(`the scan failed at ${HEAP_MB} MB: ${why}`);
      });
      const depth = Math.floor((JUDGED_MAX_PLAINTEXT_BYTES - 1) / 2);
      const half = Math.floor((JUDGED_MAX_PLAINTEXT_BYTES - 13) / 2);
      expect(JSON.parse(stdout)).toEqual({ depth, plain: false, half, found: { levels: half, last: 0, key: 'a' } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
