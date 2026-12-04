import { centsToBaseUnits, usdToCents } from './money.ts';
import type { CheckoutSession, CompletedSession } from './stripe.ts';

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export interface Chain {
  isFundableVault(vault: `0x${string}`): Promise<boolean>;
  mint(vault: `0x${string}`, baseUnits: bigint): Promise<`0x${string}`>;
}

export type MintRecord =
  | { state: 'minting'; vault: string; baseUnits: string }
  | { state: 'minted'; vault: string; baseUnits: string; tx: string }
  | { state: 'failed'; vault: string; baseUnits: string; error: string };

export interface Store {
  get(sessionId: string): MintRecord | undefined;
  set(sessionId: string, record: MintRecord): void;
}

export interface RampDeps {
  chain: Chain;
  store: Store;
  openCheckout(input: { vault: string; cents: bigint }): Promise<CheckoutSession>;
}

export async function startCheckout(deps: RampDeps, input: { vault: unknown; usd: unknown }): Promise<CheckoutSession> {
  if (typeof input.usd !== 'string') throw new RangeError('Enter a whole dollar amount, such as 25.');
  const cents = usdToCents(input.usd);
  if (typeof input.vault !== 'string' || !ADDRESS.test(input.vault)) throw new RangeError('Enter your vault address: 0x followed by 40 hexadecimal characters.');
  if (!(await deps.chain.isFundableVault(input.vault as `0x${string}`))) throw new RangeError('That address is not a Crow Vault on the test network.');
  return deps.openCheckout({ vault: input.vault, cents });
}

export type FulfilResult =
  | { outcome: 'ignored' }
  | { outcome: 'replayed'; record: MintRecord }
  | { outcome: 'minted'; record: MintRecord };

export async function fulfil(deps: RampDeps, session: CompletedSession | null): Promise<FulfilResult> {
  if (session === null) return { outcome: 'ignored' };
  if (session.livemode) throw new Error('refusing a live-mode Stripe event; hard rule: no real money');
  if (session.paymentStatus !== 'paid') return { outcome: 'ignored' };
  if (session.currency !== 'usd') throw new Error(`refusing currency ${session.currency}: the test ramp takes test USD only`);
  if (!ADDRESS.test(session.vault)) throw new Error('session metadata has no vault address');

  const prior = deps.store.get(session.id);
  if (prior && prior.state !== 'failed') return { outcome: 'replayed', record: prior };

  const vault = session.vault as `0x${string}`;
  const baseUnits = centsToBaseUnits(session.amountTotal).toString();
  deps.store.set(session.id, { state: 'minting', vault, baseUnits });
  try {
    if (!(await deps.chain.isFundableVault(vault))) throw new Error('session vault is no longer a fundable Crow Vault');
    const tx = await deps.chain.mint(vault, BigInt(baseUnits));
    const record: MintRecord = { state: 'minted', vault, baseUnits, tx };
    deps.store.set(session.id, record);
    return { outcome: 'minted', record };
  } catch (err) {
    deps.store.set(session.id, { state: 'failed', vault, baseUnits, error: err instanceof Error ? err.message : String(err) });
    throw err;
  }
}
