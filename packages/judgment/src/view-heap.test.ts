import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { rolldown } from 'rolldown';
import { describe, expect, it } from 'vitest';
import { JUDGED_MAX_PLAINTEXT_BYTES, MAX_PLAINTEXT_BYTES } from './intake.js';

const run = promisify(execFile);

describe('a judged view of a 10 MiB delivery at a 64 MB and a 512 MB heap (ADR-0070)', () => {
  const here = fileURLToPath(new URL('.', import.meta.url));
  const src = (f: string) => JSON.stringify(join(here, f));
  const PROBE = `
    import { intake } from ${src('intake.ts')};
    import { stageOne } from ${src('pipeline.ts')};
    import { KEPT } from ${src('kept.ts')};
    import { ADJUDICATOR, delivery, fakeUnwrap, seal } from ${src('_helpers.ts')};
    const MAX = ${MAX_PLAINTEXT_BYTES};
    const enc = new TextEncoder();
    const fill = (head, unit, tail, n = MAX) => {
      const count = Math.floor((n - head.length - tail.length + 1) / unit.length);
      const s = head + unit.repeat(count).slice(0, -1) + tail;
      return s + ' '.repeat(n - s.length);
    };
    const finding = (i) => '{"id":"F-' + i + '","markdown":"' + 'w'.repeat(900) + '","poc_files":[{"path":"t.sol","content":"' + 'p'.repeat(9000) + '"}]}';
    const SHAPES = {
      empties: () => [fill('[', '{},', ']'), { include: ['/0'] }],
      deep: () => [(() => { const d = Math.floor((MAX - 1) / 2); return '['.repeat(d) + '0' + ']'.repeat(d); })().padEnd(MAX, ' '), { include: ['/0/0/0'], exclude: ['/0/0/0/0'] }],
      deepAll: () => [(() => { const d = Math.floor((MAX - 1) / 2); return '['.repeat(d) + '0' + ']'.repeat(d); })().padEnd(MAX, ' '), { include: ['/0/0/0'] }],
      cells: () => [fill('{"keep":[1],"drop":[', '1,', ']}'), { include: ['/keep'] }],
      string: () => [fill('{"keep":"k","drop":"', 'x', '"}'), { include: [''], exclude: ['/drop'] }],
      report: () => [(() => { const parts = []; let n = 2; for (let i = 0; n + 10_000 < MAX; i++) { const f = finding(i); parts.push(f); n += f.length + 1; } return ('{"findings":[' + parts.join(',') + ']}').padEnd(MAX, ' '); })(), { include: [''], exclude: ['/findings/*/poc_files'] }],
      wideKeys: () => [fill('{"z":2,', '"' + 'k'.repeat(60) + '":1,', '}'), { include: ['/z'], exclude: ['/' + 'k'.repeat(60)] }],
    };
    const checks = [
      { id: 'schema', type: 'json_schema', required: true, schema: {} },
      { id: 'hidden', type: 'hidden_characters_max', required: true, max: { total: 0 } },
    ];
    const out = [];
    for (const shape of JSON.parse(process.argv[2])) {
      const [text, sel] = SHAPES[shape]();
      const plaintext = enc.encode(text);
      if (plaintext.length !== MAX) throw new Error(shape + ': built ' + plaintext.length + ' bytes, not ' + MAX);
      const ciphertext = seal(plaintext);
      const started = Date.now();
      const r = await intake({ delivery: delivery(plaintext, ciphertext, { plaintextMime: 'application/json' }), ciphertext, recipient: ADJUDICATOR, unwrapKey: fakeUnwrap, view: { kind: 'select-1', ...sel } });
      if (!r.ok) { out.push({ shape, refused: r.error }); continue; }
      const s1 = stageOne(r.value, { deterministicChecks: checks, rubric: { criteria: [], passThreshold: 0 } });
      const screens = {};
      for (const [version, impl] of KEPT.screens) screens[version] = impl.screen({ data: r.value.data, hiddenTagText: r.value.hiddenTagText, removed: r.value.removed, mime: 'application/json' });
      out.push({ shape, record: r.value.record, deterministic: s1.deterministic, screens, ms: Date.now() - started });
    }
    process.stdout.write(JSON.stringify(out));
  `;
  const SHAPES = ['empties', 'deep', 'deepAll', 'cells', 'string', 'report', 'wideKeys'];
  const TOO_LARGE = ['deepAll'];

  it('applies the view and judges it alike at both heaps, within 60 s each', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'view-heap-'));
    try {
      const bundle = await rolldown({ input: 'probe', platform: 'node', logLevel: 'silent', plugins: [{ name: 'probe', resolveId: (id) => (id === 'probe' ? id : null), load: (id) => (id === 'probe' ? PROBE : null) }] });
      const file = join(dir, 'probe.mjs');
      try {
        const { output } = await bundle.generate({ format: 'esm', codeSplitting: false });
        writeFileSync(file, output[0].code);
      } finally {
        await bundle.close();
      }
      type Row = { shape: string; refused?: unknown; record?: { bytes: number; view?: { bytes: number } }; ms?: number };
      const at = (mb: number) =>
        Promise.all(
          SHAPES.map(async (shape) => {
            const { stdout } = await run(process.execPath, [`--max-old-space-size=${mb}`, file, JSON.stringify([shape])], { encoding: 'utf8', maxBuffer: 64 << 20, timeout: 60_000 }).catch((e: { stderr?: string; killed?: boolean }) => {
              const why = e.killed ? 'over 60 s' : ((e.stderr ?? '').split('\n').find((l) => /heap|Allocation|Error/.test(l)) ?? 'no reason printed');
              throw new Error(`${shape} failed at ${mb} MB: ${why}`);
            });
            return (JSON.parse(stdout) as Row[])[0]!;
          }),
        );
      const small = await at(64);
      const large = await at(512);
      const strip = (rows: Row[]) => rows.map(({ ms: _ms, ...r }) => r); // eslint-disable-line @typescript-eslint/no-unused-vars
      expect(strip(small)).toEqual(strip(large));
      for (const row of small) {
        if (TOO_LARGE.includes(row.shape)) {
          expect(row.refused, row.shape).toEqual({ code: 'payload_too_large', detail: `the judged view is ${MAX_PLAINTEXT_BYTES - 1} bytes; judgment reads at most ${JUDGED_MAX_PLAINTEXT_BYTES} (the judged-intake limit)` });
          continue;
        }
        expect(row.refused, row.shape).toBeUndefined();
        expect(row.record!.bytes, row.shape).toBe(MAX_PLAINTEXT_BYTES);
        expect(row.record!.view!.bytes, row.shape).toBeLessThanOrEqual(JUDGED_MAX_PLAINTEXT_BYTES);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 600_000);
});
