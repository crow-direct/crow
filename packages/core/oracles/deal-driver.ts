import { plusSeconds } from '../src/index.js';
import { keccak256, stringToBytes } from 'viem';
import { account, Deal, sign, simActor, simCast, simClub, simGenesis, SimChain, SIM_RULEBOOK, tusd, type Cast } from '../../settlement/sim/index.js';
import type { Submission } from '../../settlement/src/interface.js';
import type { History, Holder, Stage, Step } from './deal-model.js';

export const START = '2026-12-03T09:00:00Z';
export const OFFER_SECONDS = 900;
export const BUYER_FUNDS = 30_000_000_000n;
const SETTLING = new Set(['settlement.released', 'settlement.refunded', 'settlement.reclaimed', 'commitment.settled']);

export interface StepObservation {
  i: number;
  now: string;
  ok: boolean;
  replayed: boolean;
  stages: Stage[];
  escrow: string[];
  wallets: Record<Holder, string>;
  total: string;
  minted: string;
  settles: number[];
}

export interface World {
  chain: SimChain;
  cast: Cast;
  deals: Deal[];
}

export function phaseOneTiming(now: string) {
  return {
    offerExpiresAt: plusSeconds(now, OFFER_SECONDS),
    fundBy: plusSeconds(now, 1800),
    deliverBy: plusSeconds(now, 3600),
    judgeBy: plusSeconds(now, 4200),
    fallbackBy: plusSeconds(now, 4800),
    appealWindowSec: 0,
    appealDecideSec: 300,
    maxSubmissions: 1 as const,
  };
}

export async function world(h: Pick<History, 'deals'>, over: (i: number) => Record<string, unknown> = () => ({})): Promise<World> {
  const cast = simCast('oracle');
  const club = simClub(simActor('club-operator', 'oracle').address, SIM_RULEBOOK);
  const genesis = await simGenesis({ cast, club, start: START, balances: { buyer: BUYER_FUNDS } });
  const chain = new SimChain({ ...genesis, profile: 'phase_one' });
  const deals = h.deals.map((p, i) => new Deal(chain, cast, { club, price: tusd(p.price), fee: tusd(p.fee), tag: `oracle-${i}`, over: { timing: phaseOneTiming(START), ...over(i) } }));
  return { chain, cast, deals };
}

async function phaseOneAccept(w: World, d: Deal): Promise<Submission> {
  const { adjudication, timing } = d.terms;
  const message = await sign(w.cast.primary, {
    type: 'AdjudicatorAcceptance',
    commitmentId: d.id,
    adjudicator: w.cast.primary.address,
    seedCommitment: keccak256(d.seed),
    policyHash: adjudication.policyHash,
    registryHash: adjudication.registryHash,
    fee: adjudication.fee,
    bondReserved: tusd(0n),
    nonce: keccak256(stringToBytes(`${d.id}/oracle-accept`)),
    expiresAt: timing.offerExpiresAt,
  } as const);
  return { kind: 'adjudicator_accept', message };
}

async function submissionFor(w: World, step: Exclude<Step, { a: 'advance' } | { a: 'repeat' }>): Promise<Submission | null> {
  const d = w.deals[step.d]!;
  const s = w.chain.escrowState(d.id);
  switch (step.a) {
    case 'next':
      if (!s) return d.offer();
      if (s.kind === 'Offered') return phaseOneAccept(w, d);
      if (s.kind === 'AcceptedByAdjudicator') return d.agreeAndFund();
      if (s.kind === 'Held') return d.deliver();
      if (s.kind === 'Delivered') return d.decide('primary', 'accept');
      if (s.kind === 'FallbackJudging') return d.decide('fallback', 'reject');
      if (s.kind === 'Escalated') return d.decide('appeal', 'accept');
      return null;
    case 'decide':
      return d.decide(step.role, step.outcome);
    case 'early':
      return d.earlyAccept();
    case 'mutual':
      return d.mutual({ payouts: d.split((BigInt(d.terms.price.amount) * BigInt(step.sellerBps)) / 10_000n) });
    case 'trigger':
      return d.trigger(step.kind);
  }
}

export function snapshot(w: World, i: number, ok: boolean, replayed: boolean): StepObservation {
  const ledger = w.chain.ledger();
  const bal = (k: string) => (ledger[k] ?? 0n).toString();
  const log = w.chain.log();
  return {
    i,
    now: w.chain.now(),
    ok,
    replayed,
    stages: w.deals.map((d) => (w.chain.escrowState(d.id)?.kind ?? 'None') as Stage),
    escrow: w.deals.map((d) => bal(account.escrow(d.id))),
    wallets: {
      buyer: bal(account.party(w.cast.buyer.address)),
      seller: bal(account.party(w.cast.seller.address)),
      primary: bal(account.party(w.cast.primary.address)),
      fallback: bal(account.party(w.cast.fallback.address)),
      appeal: bal(account.party(w.cast.appeal.address)),
    },
    total: Object.values(ledger).reduce((a, b) => a + b, 0n).toString(),
    minted: w.chain.minted().toString(),
    settles: w.deals.map((d) => log.filter((e) => e.commitmentId === d.id && SETTLING.has(e.type)).length),
  };
}

export async function drive(h: History, observe: (checkpoint: string, value: unknown) => void, refuse: (step: Step) => boolean = () => false, existing?: World): Promise<void> {
  const w = existing ?? (await world(h));
  const last = new Map<number, Submission>();
  for (const [i, step] of h.steps.entries()) {
    if (step.a === 'advance') {
      w.chain.advance(step.seconds);
      observe(`step`, snapshot(w, i, true, false));
      continue;
    }
    let submission: Submission | null = null;
    if (refuse(step)) submission = null;
    else if (step.a === 'repeat') submission = last.get(step.d) ?? null;
    else {
      try {
        submission = await submissionFor(w, step);
      } catch {
        submission = null;
      }
    }
    if (!submission) {
      observe(`step`, snapshot(w, i, false, false));
      continue;
    }
    const r = await w.chain.submit(submission);
    if (r.ok && step.a !== 'repeat') last.set(step.d, submission);
    observe(`step`, snapshot(w, i, r.ok, r.ok && r.replayed));
    if (r.ok) {
      const kind = w.chain.escrowState(w.deals[step.d]!.id)?.kind;
      if (step.a === 'early' && kind === 'Released') observe('reach', 'released-early');
      if (step.a === 'mutual' && kind === 'Settled') observe('reach', 'settled-mutually');
      if (step.a === 'trigger' && step.kind === 'reclaim' && kind === 'Refunded') observe('reach', 'reclaimed');
      if (step.a === 'trigger' && step.kind === 'default' && kind === 'Refunded') observe('reach', 'defaulted');
      if (step.a === 'trigger' && step.kind === 'expire_offer' && kind === 'Expired') observe('reach', 'expired');
      if (kind === 'Escalated') observe('reach', 'escalated');
      if (step.a === 'next' && kind === 'Released') observe('reach', 'released-by-decision');
    }
  }
}
