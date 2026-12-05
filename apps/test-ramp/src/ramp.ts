import { centsToBaseUnits, usdToCents } from './money.ts';
import type { CheckoutSession, CompletedSession } from './stripe.ts';

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export interface Chain {
  isFundableVault(vault: `0x${string}`): Promise<boolean>;
  mint(vault: `0x${string}`, baseUnits: bigint): Promise<`0x${string}`>;
}

interface Base {
  vault: string;
  baseUnits: string;
  paymentIntent?: string;
  refunded?: string;
}

export type MintRecord =
  | (Base & { state: 'pending' })
  | (Base & { state: 'minting' })
  | (Base & { state: 'minted'; tx: string })
  | (Base & { state: 'failed'; error: string; attempted?: boolean });

export interface Store {
  get(sessionId: string): MintRecord | undefined;
  set(sessionId: string, record: MintRecord): void;
  entries(): Array<[string, MintRecord]>;
}

export type Return = 'funded' | 'demo' | 'r';

export interface RampDeps {
  chain: Chain;
  store: Store;
  openCheckout(input: { vault: string; cents: bigint; back: Return; origin: string }): Promise<CheckoutSession>;
}

export async function startCheckout(deps: RampDeps, input: { vault: unknown; usd: unknown; back?: unknown }, origin = ''): Promise<CheckoutSession> {
  if (typeof input.usd !== 'string') throw new RangeError('Enter a whole dollar amount, such as 25.');
  const cents = usdToCents(input.usd);
  if (typeof input.vault !== 'string' || !ADDRESS.test(input.vault)) throw new RangeError('Enter your vault address: 0x followed by 40 hexadecimal characters.');
  if (!(await deps.chain.isFundableVault(input.vault as `0x${string}`))) throw new RangeError('That address is not a Crow Vault on the test network.');
  const back: Return = input.back === 'demo' || input.back === 'r' ? input.back : 'funded';
  return deps.openCheckout({ vault: input.vault, cents, back, origin });
}

export type FulfilResult =
  | { outcome: 'ignored' }
  | { outcome: 'pending'; record: MintRecord }
  | { outcome: 'replayed'; record: MintRecord }
  | { outcome: 'minted'; record: MintRecord };

export async function fulfil(deps: RampDeps, session: CompletedSession | null): Promise<FulfilResult> {
  if (session === null) return { outcome: 'ignored' };
  if (session.livemode) throw new Error('refusing a live-mode Stripe event; hard rule: no real money');
  if (session.currency !== 'usd') throw new Error(`refusing currency ${session.currency}: the test ramp takes test USD only`);
  if (!ADDRESS.test(session.vault)) return { outcome: 'ignored' };

  const prior = deps.store.get(session.id);
  if (prior && (prior.state === 'minting' || prior.state === 'minted' || (prior.state === 'failed' && prior.attempted))) return { outcome: 'replayed', record: prior };

  const vault = session.vault as `0x${string}`;
  const baseUnits = centsToBaseUnits(session.amountTotal).toString();
  const paymentIntent = session.paymentIntent ?? prior?.paymentIntent;
  const base: Base = paymentIntent ? { vault, baseUnits, paymentIntent } : { vault, baseUnits };

  if (session.bankFailed) {
    const record: MintRecord = { ...base, state: 'failed', error: 'the bank payment failed; nothing was added' };
    deps.store.set(session.id, record);
    return { outcome: 'pending', record };
  }
  if (session.paymentStatus !== 'paid') {
    if (session.paymentStatus !== 'unpaid') return { outcome: 'ignored' };
    const record: MintRecord = { ...base, state: 'pending' };
    deps.store.set(session.id, record);
    return { outcome: 'pending', record };
  }

  deps.store.set(session.id, { ...base, state: 'minting' });
  try {
    if (!(await deps.chain.isFundableVault(vault))) throw new Error('session vault is no longer a fundable Crow Vault');
    const tx = await deps.chain.mint(vault, BigInt(baseUnits));
    const record: MintRecord = { ...base, state: 'minted', tx };
    deps.store.set(session.id, record);
    return { outcome: 'minted', record };
  } catch (err) {
    deps.store.set(session.id, { ...base, state: 'failed', error: 'the test dollars could not be added automatically; Crow checks this payment by hand, and no second mint is sent', attempted: true });
    throw err;
  }
}

export function refundable(store: Store, vault: string, baseUnits: bigint): { session: string; paymentIntent: string } | null {
  for (const [session, r] of store.entries().reverse()) {
    if (r.state === 'minted' && r.paymentIntent && r.vault.toLowerCase() === vault.toLowerCase() && BigInt(r.baseUnits) - BigInt(r.refunded ?? '0') >= baseUnits) {
      return { session, paymentIntent: r.paymentIntent };
    }
  }
  return null;
}

export function markRefunded(store: Store, session: string, baseUnits: bigint): void {
  const r = store.get(session);
  if (r?.state === 'minted') store.set(session, { ...r, refunded: (BigInt(r.refunded ?? '0') + baseUnits).toString() });
}
