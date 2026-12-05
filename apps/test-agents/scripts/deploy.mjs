import { fileURLToPath } from 'node:url';
import { finishDeploy, sh } from '../../../scripts/deploy-lib.mjs';
import { deploy } from './deploy-checks.mjs';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));

async function probe(url, timeoutMs) {
  try {
    const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    return { status: r.status, body: await r.text() };
  } catch {
    return { status: 0, body: '' };
  }
}

process.exit(await finishDeploy(
  await deploy({
    args: process.argv.slice(2),
    config: here('../wrangler.jsonc'),
    sh,
    probe,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: Date.now,
    log: console.log,
    error: console.error,
  }),
  process.argv.slice(2),
));
