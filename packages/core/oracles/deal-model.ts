export type Stage = 'None' | 'Offered' | 'AcceptedByAdjudicator' | 'Agreed' | 'Held' | 'Delivered' | 'FallbackJudging' | 'Escalated' | 'Defaulted' | 'Released' | 'Refunded' | 'Expired' | 'Settled';
export type Role = 'primary' | 'fallback' | 'appeal';
export type Trigger = 'expire_offer' | 'reclaim' | 'fallback' | 'default' | 'apply_default' | 'appeal_expiry' | 'settle';

export type Step =
  | { a: 'next'; d: number }
  | { a: 'decide'; d: number; role: Role; outcome: 'accept' | 'reject' | 'escalate' }
  | { a: 'early'; d: number }
  | { a: 'mutual'; d: number; sellerBps: number }
  | { a: 'trigger'; d: number; kind: Trigger }
  | { a: 'advance'; seconds: number }
  | { a: 'repeat'; d: number };

export interface DealPlan {
  price: bigint;
  fee: bigint;
}

export interface History {
  deals: DealPlan[];
  steps: Step[];
}

export const DRAIN: (deals: number) => Step[] = (deals) => {
  const each = (kind: Trigger) => Array.from({ length: deals }, (_, d) => ({ a: 'trigger' as const, d, kind }));
  return [{ a: 'advance', seconds: 86_400 }, ...each('reclaim'), ...each('fallback'), { a: 'advance', seconds: 86_400 }, ...each('default'), ...each('apply_default')];
};

export const plan = (h: History): History => ({ deals: h.deals, steps: [...h.steps, ...DRAIN(h.deals.length)] });

export const FUNDED: ReadonlySet<Stage> = new Set(['Held', 'Delivered', 'FallbackJudging', 'Escalated', 'Defaulted']);
export const MONEY_DONE: ReadonlySet<Stage> = new Set(['Released', 'Refunded', 'Settled']);
export const FINAL: ReadonlySet<Stage> = new Set(['Released', 'Refunded', 'Settled', 'Expired']);
const SETTLEABLE: ReadonlySet<Stage> = new Set(['Held', 'Delivered', 'FallbackJudging', 'Escalated']);

export type Holder = 'buyer' | 'seller' | Role;
export type Wallets = Record<Holder, bigint>;
const NO_FLOW = (): Wallets => ({ buyer: 0n, seller: 0n, primary: 0n, fallback: 0n, appeal: 0n });

export interface ModelDeal {
  stage: Stage;
  escrow: bigint;
  settles: number;
  out: Wallets;
}

export interface ModelStep {
  deals: ModelDeal[];
  flow: Wallets;
}

export interface StepFact {
  ok: boolean;
  replayed: boolean;
}

const deciderTurn = (s: Stage): Role | null => (s === 'Held' || s === 'Delivered' ? 'primary' : s === 'FallbackJudging' ? 'fallback' : s === 'Escalated' ? 'appeal' : null);

function nextStage(s: Stage): { to: Stage; via: string } | null {
  switch (s) {
    case 'None':
      return { to: 'Offered', via: 'offer' };
    case 'Offered':
      return { to: 'AcceptedByAdjudicator', via: 'adjudicator_accept' };
    case 'AcceptedByAdjudicator':
      return { to: 'Held', via: 'agree_and_fund' };
    case 'Held':
      return { to: 'Delivered', via: 'deliver' };
    case 'Delivered':
      return { to: 'Released', via: 'decide:primary:accept' };
    case 'FallbackJudging':
      return { to: 'Refunded', via: 'decide:fallback:reject' };
    case 'Escalated':
      return { to: 'Released', via: 'decide:appeal:accept' };
    default:
      return null;
  }
}

function pay(d: ModelDeal, to: Holder, amount: bigint): void {
  d.out[to] += amount;
}

function close(d: ModelDeal, p: DealPlan, stage: Stage, how: { kind: 'decided'; by: Role; accept: boolean } | { kind: 'early' } | { kind: 'mutual'; toSeller: bigint } | { kind: 'whole' }): void {
  const hold = p.price + p.fee;
  if (how.kind === 'decided') {
    pay(d, how.accept ? 'seller' : 'buyer', p.price);
    pay(d, how.by, p.fee);
  } else if (how.kind === 'early') {
    pay(d, 'seller', p.price);
    pay(d, 'buyer', p.fee);
  } else if (how.kind === 'mutual') {
    pay(d, 'seller', how.toSeller);
    pay(d, 'buyer', p.price - how.toSeller + p.fee);
  } else {
    pay(d, 'buyer', hold);
  }
  d.escrow = 0n;
  d.settles += 1;
  d.stage = stage;
}

function decide(d: ModelDeal, p: DealPlan, role: Role, outcome: 'accept' | 'reject' | 'escalate'): void {
  if (deciderTurn(d.stage) !== role) return;
  if (outcome === 'escalate') {
    if (d.stage !== 'Escalated') d.stage = 'Escalated';
    return;
  }
  close(d, p, outcome === 'accept' ? 'Released' : 'Refunded', { kind: 'decided', by: role, accept: outcome === 'accept' });
}

export function apply(deals: ModelDeal[], plans: readonly DealPlan[], step: Step, fact: StepFact): void {
  if (!fact.ok || fact.replayed || step.a === 'advance' || step.a === 'repeat') return;
  const d = deals[step.d]!;
  const p = plans[step.d]!;
  switch (step.a) {
    case 'next': {
      const n = nextStage(d.stage);
      if (!n) return;
      if (n.via === 'agree_and_fund') {
        d.escrow = p.price + p.fee;
        d.out.buyer -= p.price + p.fee;
        d.stage = 'Held';
      } else if (n.via.startsWith('decide:')) {
        const [, role, outcome] = n.via.split(':') as [string, Role, 'accept' | 'reject'];
        decide(d, p, role, outcome);
      } else d.stage = n.to;
      return;
    }
    case 'decide':
      decide(d, p, step.role, step.outcome);
      return;
    case 'early':
      if (d.stage === 'Delivered' || d.stage === 'Held') close(d, p, 'Released', { kind: 'early' });
      return;
    case 'mutual':
      if (SETTLEABLE.has(d.stage)) close(d, p, 'Settled', { kind: 'mutual', toSeller: (p.price * BigInt(step.sellerBps)) / 10_000n });
      return;
    case 'trigger':
      if (step.kind === 'expire_offer' && (d.stage === 'Offered' || d.stage === 'AcceptedByAdjudicator')) d.stage = 'Expired';
      else if (step.kind === 'reclaim' && d.stage === 'Held') close(d, p, 'Refunded', { kind: 'whole' });
      else if (step.kind === 'fallback' && d.stage === 'Delivered') d.stage = 'FallbackJudging';
      else if (step.kind === 'default' && (d.stage === 'FallbackJudging' || d.stage === 'Escalated')) d.stage = 'Defaulted';
      else if (step.kind === 'apply_default' && d.stage === 'Defaulted') close(d, p, 'Refunded', { kind: 'whole' });
      return;
  }
}

export function model(h: History, facts: readonly StepFact[]): ModelStep[] {
  const deals: ModelDeal[] = h.deals.map(() => ({ stage: 'None', escrow: 0n, settles: 0, out: NO_FLOW() }));
  const out: ModelStep[] = [];
  for (const [i, step] of h.steps.entries()) {
    const fact = facts[i];
    if (!fact) break;
    apply(deals, h.deals, step, fact);
    const flow = NO_FLOW();
    for (const d of deals) for (const k of Object.keys(flow) as Holder[]) flow[k] += d.out[k];
    out.push({ deals: deals.map((d) => ({ ...d, out: { ...d.out } })), flow });
  }
  return out;
}
