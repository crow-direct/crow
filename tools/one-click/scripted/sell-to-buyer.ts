import { sellOnce } from '../../../apps/test-agents/src/sell-once.ts';
import { knownPins } from '../../../examples/verify.ts';

const operators = (process.env['HOLDBACK_OPERATORS'] ?? '').split(',').filter(Boolean);
const base = process.env['CROW_TEST_BUYER'] ?? '';
const pin = knownPins()[0]!;
try {
  const { id } = await sellOnce({ operators, pin, buyer: (path, init) => fetch(`${base}${path}`, init), timeoutMs: 120_000 });
  console.log(`done      commitment ${id} Released`);
} catch (e) {
  console.log(`stopped at: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
