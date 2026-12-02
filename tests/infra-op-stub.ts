// Test helpers for infra/host/load-secrets.sh: a stand-in for op and a runner for the script (T-659).
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const H = join(import.meta.dirname, '..', 'infra/host');

export const mark = (s: string) => `0xSEKRIT${s}`;

/** A stand-in for op: `read --no-newline <ref>` and `document get <item> --vault v --out-file f --force`. */
export function stubOp(dir: string, values: Record<string, string>, docs: Record<string, string>) {
  writeFileSync(join(dir, 'values.json'), JSON.stringify(values));
  writeFileSync(join(dir, 'docs.json'), JSON.stringify(docs));
  const op = join(dir, 'op');
  writeFileSync(op, `#!/usr/bin/env node
const fs = require('fs');
const a = process.argv.slice(2);
if (!process.env.OP_SERVICE_ACCOUNT_TOKEN) process.exit(9);
if (a[0] === 'read') { const v = JSON.parse(fs.readFileSync(${JSON.stringify(join(dir, 'values.json'))}))[a[2]]; if (v === undefined) { console.error('not an item'); process.exit(1); } process.stdout.write(v); process.exit(0); }
if (a[0] === 'document' && a[1] === 'get') { const v = JSON.parse(fs.readFileSync(${JSON.stringify(join(dir, 'docs.json'))}))[a[2]]; if (v === undefined) process.exit(1); fs.writeFileSync(a[a.indexOf('--out-file') + 1], v); process.exit(0); }
process.exit(2);
`);
  chmodSync(op, 0o755);
  return op;
}

/** Runs load-secrets.sh with a manifest whose text may use {run} and {refs} for the test's folders. */
export function loadSecrets(manifest: string, values: Record<string, string>, docs: Record<string, string>, o: { token?: string; refs?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'crow-secrets-'));
  const etc = join(dir, 'etc');
  const run = join(dir, 'run');
  mkdirSync(etc);
  mkdirSync(run);
  const token = o.token ?? 'ops_TESTTOKEN';
  if (token) writeFileSync(join(etc, 'op-token'), `${token}\n`, { mode: 0o600 });
  writeFileSync(join(etc, 'secrets.manifest'), manifest.replaceAll('{run}', run).replaceAll('{refs}', o.refs ?? dir));
  const op = stubOp(dir, values, docs);
  const r = spawnSync('bash', [join(H, 'load-secrets.sh')], { encoding: 'utf8', env: { PATH: process.env['PATH'], CROW_ETC: etc, CROW_OP: op } });
  return { ...r, dir, run };
}

