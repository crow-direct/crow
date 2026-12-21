import { execFile } from 'node:child_process';
import { accessSync, constants, copyFileSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { inspect } from './lib/contract.mjs';
import { deal, save } from './lib/deal.mjs';
import { writeReport } from './lib/report.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const run = promisify(execFile);
const usage = `node demo.mjs [--kit KIT_DIR | --csv SIMULATED_OUTPUT.csv] [--out NEW_DIR]
node demo.mjs verify TRUSTED_TERMS.json CANDIDATE.json

Default: replay both included simulator captures in fresh local Crow deals.
--kit: launch the SDK's virtual bench after funding each job (no hardware).
--csv: check one existing simulated M output window under the same policy.
Only simulated data and valueless local tokens. See README.md for assumptions.`;

function verify(terms, file) {
  const result = inspect(JSON.parse(readFileSync(terms, 'utf8')), readFileSync(file));
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.result === 'accept' ? 0 : result.result === 'reject' ? 1 : 2;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      kit: { type: 'string' },
      out: { type: 'string' },
      csv: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return console.log(usage);
  if (positionals[0] === 'verify' && positionals.length === 3 && !Object.keys(values).length) {
    return verify(positionals[1], positionals[2]);
  }
  if (positionals.length || (values.kit && values.csv) || Object.values(values).includes('')) throw Error(usage);
  const mode = values.kit ? 'kit' : values.csv ? 'csv' : 'replay';
  const python = values.kit ? join(resolve(values.kit), '.venv', 'bin', 'python') : process.env.PYTHON || 'python3';
  if (values.kit) accessSync(python, constants.X_OK);
  const normalize = async (path) => {
    const { stdout } = await run(python, ['-m', 'crow_makiina', path], { cwd: root, timeout: 10000 });
    return JSON.parse(stdout);
  };
  if (values.csv) {
    if (!statSync(values.csv).isFile()) throw Error('Expected a regular CSV file');
    await normalize(resolve(values.csv));
  }
  const out = resolve(values.out ?? join('out', 'run-' + Date.now()));
  mkdirSync(dirname(out), { recursive: true });
  mkdirSync(out, { mode: 0o700 });
  console.log('Crow SimChain · local test tokens only · ' + mode);
  const runs = [];
  for (const name of values.csv ? ['import'] : ['cycle', 'stationary']) {
    console.log('\n' + name.toUpperCase());
    const folder = join(out, name);
    mkdirSync(folder);
    const csv = join(folder, 'samples.csv');
    const capture = async () => {
      if (mode === 'kit') {
        const recordedAt = new Date().toISOString();
        await run(python, ['-I', join(root, 'crow_makiina/capture.py'), name, csv], { timeout: 30000 });
        return { telemetry: await normalize(csv), recordedAt };
      }
      copyFileSync(values.csv || join(root, 'examples', name + '.csv'), csv, constants.COPYFILE_EXCL);
      return { telemetry: await normalize(csv) };
    };
    const result = await deal({ mode, folder, capture });
    runs.push({ name, ...result });
    const failed = result.checks.deterministic.filter((c) => !c.passed).map((c) => c.checkId);
    const expected =
      name === 'stationary' ? !result.openedByBuyer && failed.join(',') === 'route' : result.openedByBuyer;
    if (!expected) {
      console.error('Inspect the ' + name + ' checks in ' + join(folder, 'result.json'));
      process.exitCode = 1;
    }
  }
  save(join(out, 'runs.json'), runs);
  writeReport(out, runs);
  console.log('\nOpen ' + join(out, 'index.html'));
}

main().catch((error) => {
  console.error(error.message);
  if (process.env.DEMO_DEBUG === '1') console.error(error.stack);
  process.exitCode = 2;
});
