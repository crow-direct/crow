import type { AdjudicatorRegistration, AdjudicatorRole, Address, AnyCommitment, Club, DeletionRecord, Hex32, Judgment, Mandate, Problem, Timestamp, TokenAmount } from '@holdback/core';
import type { SimChain } from '@holdback/settlement/sim';
import { MemoryRegistrationStore, type Bond, type RegistrationStore } from './registrations.js';

export interface FaucetGrant {
  granted: TokenAmount;
  balance: TokenAmount;
  clubId?: string;
  mandate?: Mandate & { mandateHash: Hex32 };
  nextGrantAfter?: Timestamp;
  notice?: string;
}
export type FaucetOutcome = { ok: true; grant: FaucetGrant } | { ok: false; problem: Problem; retryAfterSec?: number; field?: string };

export const DEFAULT_FAUCET_GRANT = 1_000_000_000n;

export interface AdjudicatorView {
  address: Address;
  bond: Bond;
}

export interface FundingService {
  quote(request: FundingRequest): Promise<FundingQuote[]>;
  start(quoteId: string): Promise<FundingSession>;
}

export interface FundingRequest {
  to: Address;
  deliver: TokenAmount;
  source: { kind: 'token'; token: string; chainId: number } | { kind: 'eth'; chainId: number } | { kind: 'fiat'; currency: string };
}

export interface FundingQuote {
  id: string;
  provider: string;
  pay: { asset: string; amount: string };
  deliver: TokenAmount;
  expiresAt: Timestamp;
}

export interface FundingSession {
  id: string;
  state: 'awaiting_buyer' | 'pending' | 'delivered' | 'failed';
  next?: { kind: 'sign'; calls: unknown[] } | { kind: 'redirect'; url: string };
}

export interface Registry {
  chainId: number;
  verifyingContract?: Address;
  clubs: readonly Club[];
  mandates: readonly Mandate[];
  members: ReadonlyArray<{ clubId: string; member: Address }>;
  adjudicators(): AdjudicatorView[];
  faucet?(address: Address, o: { amount?: bigint; client: string; paymentAddress?: Address }): Promise<FaucetOutcome>;
  funding?: FundingService;
  registration?(address: Address): AdjudicatorRegistration | null;
  registrations?: RegistrationStore;
  pool?(address: Address, o?: { listing?: boolean }): Promise<Bond>;
  defaultAdjudicators?: Record<AdjudicatorRole, Address>;
  declines?(address: Address, role: AdjudicatorRole, commitment: AnyCommitment): Promise<string | null | undefined>;
  now?(): Timestamp;
  judgment?(commitmentId: Hex32): Judgment | null;
  judgments?(commitmentId: Hex32): Judgment[];
  deletion?(commitmentId: Hex32, operator: Address): DeletionRecord | null;
}

export function simRegistry(chain: SimChain): Registry {
  const g = chain.genesis;
  const amount = (v: bigint): TokenAmount => ({ token: g.token, amount: v.toString() as TokenAmount['amount'] });
  const bond = (a: Address): Bond => {
    const p = chain.pool(a);
    return { junior: amount(p.junior), senior: amount(p.senior), reserved: amount(p.reserved) };
  };
  return {
    chainId: g.chainId,
    clubs: g.clubs,
    mandates: g.mandates,
    members: g.members,
    adjudicators: () => Object.keys(g.bonds).map((a) => ({ address: a as Address, bond: bond(a as Address) })),
    registrations: new MemoryRegistrationStore(),
    pool: async (a) => bond(a),
    now: () => chain.now(),
    faucet: async (address, { amount = DEFAULT_FAUCET_GRANT, paymentAddress = address }) => {
      chain.faucet(paymentAddress, amount);
      return { ok: true, grant: { granted: { token: g.token, amount: amount.toString() } as TokenAmount, balance: (await chain.balances([paymentAddress]))[paymentAddress]! } };
    },
  };
}
