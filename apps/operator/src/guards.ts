import { MAINNET_CHAIN_IDS as MAINNETS } from '@holdback/core';

export const TEST_CHAIN_IDS: ReadonlySet<number> = new Set([
  31337,
  1337,
  11155111,
  17000,
  84532,
  421614,
  11155420,
  80002,
]);

export const MAINNET_CHAIN_IDS: ReadonlySet<number> = new Set(MAINNETS);

export const ALLOW_ENV = 'HOLDBACK_ALLOW_TEST_CHAIN_IDS';

const SECRET_KEY_NAME = /^STRIPE_(?:SECRET_|API_)?KEY$/;
const STRIPE_KEY_VALUE = /^(?:sk|rk|pk)_/;
const ALLOWED_VALUE = /^(?:sk_test_|pk_test_)/;

export interface GuardInput {
  env: Readonly<Record<string, string | undefined>>;
  chainId: number;
}

const CHAIN_ID = /^[1-9][0-9]{0,19}$/;

export function startupGuards({ env, chainId }: GuardInput): void {
  for (const [name, value] of Object.entries(env)) {
    if (!name.startsWith('STRIPE_') || value === undefined) continue;
    if (SECRET_KEY_NAME.test(name) && !value.startsWith('sk_test_')) throw new Error(`refusing to start: ${name} is not a Stripe test secret key (sk_test_...); hard rule: no real money`);
    if (STRIPE_KEY_VALUE.test(value) && !ALLOWED_VALUE.test(value)) throw new Error(`refusing to start: ${name} holds a Stripe key that is not a test key (sk_test_ or pk_test_); hard rule: no real money`);
  }

  const optIn = new Set<number>();
  const listed = env[ALLOW_ENV];
  if (listed !== undefined && listed.trim() !== '') {
    for (const part of listed.split(',').map((p) => p.trim())) {
      if (!CHAIN_ID.test(part)) throw new Error(`refusing to start: ${ALLOW_ENV} must list chain IDs separated by commas, got ${JSON.stringify(part)}`);
      optIn.add(Number(part));
    }
  }

  const ids = [chainId];
  const fromEnv = env['HOLDBACK_CHAIN_ID'];
  if (fromEnv !== undefined) {
    if (!CHAIN_ID.test(fromEnv)) throw new Error(`refusing to start: HOLDBACK_CHAIN_ID ${JSON.stringify(fromEnv)} is not a valid chain ID`);
    ids.push(Number(fromEnv));
  }
  for (const id of ids) {
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`refusing to start: ${id} is not a valid chain ID`);
    if (MAINNET_CHAIN_IDS.has(id)) throw new Error(`refusing to start on mainnet chain ID ${id}; hard rule: no real money`);
    if (!TEST_CHAIN_IDS.has(id) && !optIn.has(id)) throw new Error(`refusing to start on chain ID ${id}: not on the test-chain allowlist; name it in ${ALLOW_ENV} if it is a testnet`);
  }
}
