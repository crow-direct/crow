#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const PARTS = [
  ['the built serve.mjs: ten orders in a row, then killed at each step', 'examples/seller-rehearsal.test.ts'],
  ['the adapter on SimChain: cases 1, 2, 3, 4 and 5', 'examples/seller-exactly-once.test.ts'],
  ["the seller's own Worker: case 6", 'apps/own-seller/src/exactly-once.test.ts'],
  ['the adapter and the operators on a local chain: cases 3 and 4', 'apps/demo-cloud/src/seller-exactly-once.anvil.test.ts'],
];

const out = mkdtempSync(join(tmpdir(), 'crow-rehearse-seller-'));
const ledger = join(out, 'ledger.jsonl');
let failed = 0;
let skipped = 0;
let passed = 0;
const started = Date.now();
for (const [i, [title, file]] of PARTS.entries()) {
  console.log(`\n${i + 1}/${PARTS.length} ${title} (${file})`);
  const report = join(out, `part-${i + 1}.json`);
  const run = spawnSync(process.execPath, [join(root, 'node_modules/vitest/vitest.mjs'), 'run', file, '--reporter=json', `--outputFile=${report}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, REHEARSAL_LEDGER: ledger } });
  let results;
  try {
    results = JSON.parse(readFileSync(report, 'utf8'));
  } catch {
    console.log(`  FAIL the part did not run: ${(run.stderr || run.stdout).trim().split('\n').slice(-5).join(' | ')}`);
    failed++;
    continue;
  }
  for (const t of results.testResults.flatMap((f) => f.assertionResults)) {
    const name = [...t.ancestorTitles.slice(-1), t.title].join(': ');
    if (t.status === 'passed') passed++;
    else if (t.status === 'failed') failed++;
    else skipped++;
    const word = t.status === 'passed' ? 'PASS' : t.status === 'failed' ? 'FAIL' : 'SKIPPED';
    console.log(`  ${word} ${name}${t.duration ? ` (${(t.duration / 1000).toFixed(1)} s)` : ''}`);
    if (t.status === 'failed') for (const m of t.failureMessages ?? []) console.log(`       ${m.split('\n')[0]}`);
  }
}
const rows = existsSync(ledger) ? readFileSync(ledger, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
if (rows.length) {
  const cols = ['end', 'payerDebit', 'hold', 'sellerCredit', 'refund', 'adjudicationFee', 'operatorFee', 'gas'];
  console.log(`\nLedger of ${rows.length} funded deals, token amounts in base units (gas in wei, paid by the operators on a chain, none on SimChain), each checked by its test:`);
  console.log(['deal', ...cols, 'file sha256'].join('\t'));
  for (const r of rows) console.log([r.commitmentId.slice(0, 10), ...cols.map((c) => r[c]), (r.fileSha256 ?? '-').slice(0, 19)].join('\t'));
  console.log(`Ledger rows: ${ledger}`);
}
const sec = Math.round((Date.now() - started) / 1000);
console.log(`\n${failed ? 'FAILED' : 'PASSED'}: ${passed} passed, ${failed} failed, ${skipped} skipped, in ${sec} s.${skipped ? ' A skipped part needs what its title says (anvil on PATH and forge build output).' : ''}`);
process.exit(failed ? 1 : 0);
