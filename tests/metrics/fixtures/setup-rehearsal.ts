import { sellOnce } from '../../../apps/test-agents/src/sell-once.ts';
import { knownPins } from '../../../examples/verify.ts';

const operators = (process.env['HOLDBACK_OPERATORS'] ?? '').split(',').filter(Boolean);
const base = process.env['CROW_TEST_BUYER'] ?? '';
const api = process.env['CROW_BENCH_JOB_API'] ?? '';
const key = process.env['CROW_BENCH_JOB_API_KEY'] ?? '';
const payout = process.env['CROW_BENCH_PAYOUT'] ?? '';
const pin = knownPins()[0]!;
try {
  const estimate = await fetch(`${api}estimates`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key }, body: JSON.stringify({ target: 'example.org', depth: 1, client: 'rehearsal' }) });
  console.log(`estimate  ${estimate.status}`);
  if (process.argv.includes('--faucet-first')) {
    const grant = await fetch(`${operators[0]}/v1/faucet`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify({ address: payout }) });
    console.log(`faucet    ${grant.status}`);
  }
  console.error(`crow-setup: first-deal started ${Date.now()}`);
  const { id } = await sellOnce({ operators, pin, buyer: (path, init) => fetch(`${base}${path}`, init), timeoutMs: 120_000 });
  console.log(`done      commitment ${id} Released`);
} catch (e) {
  console.log(`stopped at: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
