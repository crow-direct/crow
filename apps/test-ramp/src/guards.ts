export const RAMP_CHAIN_IDS: ReadonlySet<number> = new Set([84532, 31337]);

const REQUIRED = ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'RAMP_RPC_URL', 'RAMP_GAS_KEY'] as const;

export function envGuards(env: Readonly<Record<string, string | undefined>>): void {
  for (const name of REQUIRED) {
    if (!env[name]) throw new Error(`refusing to start: ${name} is not set`);
  }
  if (!env['STRIPE_SECRET_KEY']!.startsWith('sk_test_')) throw new Error('refusing to start: STRIPE_SECRET_KEY is not a Stripe test secret key (sk_test_...); hard rule: no real money');
  if (!env['STRIPE_WEBHOOK_SECRET']!.startsWith('whsec_')) throw new Error('refusing to start: STRIPE_WEBHOOK_SECRET is not a Stripe webhook secret (whsec_...)');
  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith('STRIPE_') && value && /^(?:sk|rk|pk)_live_/.test(value)) throw new Error(`refusing to start: ${name} holds a live Stripe key; hard rule: no real money`);
  }
}

export function chainGuard(chainId: number, pinned?: number): void {
  if (!RAMP_CHAIN_IDS.has(chainId)) throw new Error(`refusing to start on chain ID ${chainId}: the test ramp runs only on Base Sepolia (84532) or a local chain (31337); hard rule: no real money`);
  if (pinned !== undefined && chainId !== pinned && chainId !== 31337) throw new Error(`refusing to start: the RPC answers chain ${chainId}, and the pinned Crow Vault contracts are on chain ${pinned}`);
}
