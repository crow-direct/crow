import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';
import { rolldown } from 'rolldown';
import { describe, expect, it } from 'vitest';
import { sha256, utf8 } from '../_helpers.js';
import { JUDGED_MAX_PLAINTEXT_BYTES } from '../intake.js';
import type { JudgmentCheck } from '../terms.js';
import { UntrustedData } from '../untrusted.js';
import { parseCsv } from './csv.js';
import { CHECK_BUDGET, runChecks } from './index.js';
import { StepBudget } from './safe-regex.js';

const wideHeaderShortRows = (columns: number, rows: number): string => `${','.repeat(columns - 1)}\n${'\n'.repeat(rows)}`;

function pushesDuring<T>(work: () => T): { result: T; pushed: number } {
  const original = Array.prototype.push;
  let pushed = 0;
  Array.prototype.push = function counted(this: unknown[], ...items: unknown[]): number {
    pushed += items.length;
    return original.apply(this, items);
  };
  try {
    return { result: work(), pushed };
  } finally {
    Array.prototype.push = original;
  }
}

const ROWS: JudgmentCheck = { id: 'rows', required: true, type: 'row_count_range', min: 0, max: 10 };

describe('a CSV with a wide header and short rows', () => {
  it('the delivery is refused as ragged', () => {
    const out = runChecks([ROWS], { data: UntrustedData.wrap(wideHeaderShortRows(50, 50)), mime: 'text/csv' });
    expect(out.outcomes[0]).toEqual({ checkId: 'rows', required: true, passed: false, detail: 'CSV: row 1 has 1 fields; the header has 50' });
    expect(out.inconclusive).toEqual([]);
  });

  it('a well-formed CSV stores at most two cells for each character of its text, whatever the seed (property)', () => {
    const cell = fc.constantFrom('', 'a', '12', '"q,""x"', 'é');
    const table = fc.integer({ min: 1, max: 6 }).chain((width) => fc.array(fc.array(cell, { minLength: width, maxLength: width }), { minLength: 1, maxLength: 20 }));
    fc.assert(
      fc.property(table, (rows) => {
        const text = rows.map((r) => r.join(',')).join('\n');
        fc.pre(text !== '');
        const { result, pushed } = pushesDuring(() => parseCsv(text, new StepBudget(CHECK_BUDGET)));
        expect(result.ok).toBe(true);
        expect(pushed).toBeLessThanOrEqual(2 * text.length + 2);
      }),
      { numRuns: 300 },
    );
  });

  it('the empty text is refused as an empty CSV, not read as a table', () => {
    expect(parseCsv('', new StepBudget(CHECK_BUDGET))).toEqual({ ok: false, error: 'empty CSV' });
  });

  it('reading a 600-byte CSV stores cells in proportion to its size, not to columns times rows', () => {
    const text = wideHeaderShortRows(300, 300);
    const budget = new StepBudget(CHECK_BUDGET);
    const { result, pushed } = pushesDuring(() => parseCsv(text, budget));
    expect(result.ok).toBe(false);
    expect(text.length).toBe(600);
    expect(CHECK_BUDGET - budget.remaining).toBeLessThan(1000);
    expect(pushed).toBeLessThanOrEqual(8 * text.length);
  });

  it('a reference file of 600 bytes is read in proportion to its size too', () => {
    const reference = wideHeaderShortRows(300, 300);
    const hash = sha256(utf8(reference));
    const check: JudgmentCheck = { id: 'ref', required: true, type: 'reference_row_match_min', reference: { uri: `file:///${hash}`, sha256: hash }, keyColumn: 'k', minBps: 0 };
    const { result, pushed } = pushesDuring(() => runChecks([check], { data: UntrustedData.wrap('k\n1\n'), mime: 'text/csv', references: new Map([[hash, utf8(reference)]]) }));
    expect(result.outcomes[0]!.passed).toBe(false);
    expect(pushed).toBeLessThanOrEqual(8 * reference.length + 100);
  });

  it('a 10 KB CSV delivery gets its reject inside a 128 MB heap', async () => {
    const here = fileURLToPath(new URL('.', import.meta.url));
    const probe = `
      import { runChecks } from ${JSON.stringify(join(here, 'index.ts'))};
      import { UntrustedData } from ${JSON.stringify(join(here, '../untrusted.ts'))};
      const [columns, rows] = JSON.parse(process.argv[2]);
      const text = ','.repeat(columns - 1) + '\\n' + '\\n'.repeat(rows);
      const out = runChecks([{ id: 'rows', required: true, type: 'row_count_range', min: 0, max: 10 }], { data: UntrustedData.wrap(text), mime: 'text/csv' });
      process.stdout.write(JSON.stringify({ bytes: text.length, outcomes: out.outcomes }));
    `;
    const dir = mkdtempSync(join(tmpdir(), 'csv-ragged-'));
    try {
      const bundle = await rolldown({
        input: 'probe',
        platform: 'node',
        logLevel: 'silent',
        plugins: [{ name: 'probe', resolveId: (id) => (id === 'probe' ? id : null), load: (id) => (id === 'probe' ? probe : null) }],
      });
      const file = join(dir, 'probe.mjs');
      try {
        const { output } = await bundle.generate({ format: 'esm', codeSplitting: false });
        writeFileSync(file, output[0].code);
      } finally {
        await bundle.close();
      }
      const columns = 5000;
      const rows = 5000;
      expect(columns + rows).toBeLessThan(JUDGED_MAX_PLAINTEXT_BYTES / 100);
      const child = spawnSync(process.execPath, ['--max-old-space-size=128', file, JSON.stringify([columns, rows])], { encoding: 'utf8', timeout: 100_000, maxBuffer: 16 << 20 });
      expect({ status: child.status, signal: child.signal, stdout: child.stdout.slice(0, 200) }).toEqual({
        status: 0,
        signal: null,
        stdout: JSON.stringify({ bytes: 10_000, outcomes: [{ checkId: 'rows', required: true, passed: false, detail: 'CSV: row 1 has 1 fields; the header has 5000' }] }),
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
