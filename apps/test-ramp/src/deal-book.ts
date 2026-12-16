import type { Address, Hex } from 'viem';
import { APPROVAL_LANDS_S, CONFIRM_S, type DealOnChain, type DealPayment, type PaymentState, type PaymentView, type Relay } from './deal-payment.ts';

export interface DealRef {
  vault: Address;
  deal: Hex;
}

export interface SignedPayment extends DealRef {
  agent: Address;
  grant: string;
  digest: Hex;
  relay: Relay;
  view: PaymentView;
}

type Phase = 'signed' | 'sent' | 'landed' | 'failed';
interface Signed {
  op: Hex;
  order: number;
  atMs: number;
  phase: Phase;
}
export interface Approval extends Signed {
  kind: 'approval';
  code: string;
  payment: SignedPayment;
  goneAt?: number;
}
export interface TakeBack extends Signed {
  kind: 'take-back';
}

export interface DealRecord extends DealRef {
  signed: Array<Approval | TakeBack>;
  ended?: true;
}

let last = 0;
export const tick = (): number => (last = Math.max(last + 1, Date.now()));
export const startClockAfter = (orders: number[]): void => void (last = Math.max(last, ...orders));

const ZERO = `0x${'00'.repeat(32)}`;
const TAKING_BACK_MS = 60_000;
const ENDED = ['Released', 'Settled', 'Refunded'];
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
export const keyOf = (d: DealRef): string => `${d.vault}:${d.deal}`.toLowerCase();

export class DealBook {
  private readonly deals: Map<string, DealRecord>;
  private readonly save: (key: string, record: DealRecord | null) => void;

  constructor(persist: { initial: Array<[string, DealRecord]>; save(key: string, record: DealRecord | null): void } = { initial: [], save: () => undefined }) {
    this.deals = new Map(persist.initial);
    this.save = persist.save;
    startClockAfter([...this.deals.values()].flatMap((r) => r.signed.map((s) => s.order)));
  }

  get(d: DealRef): DealRecord | undefined {
    return this.deals.get(keyOf(d));
  }

  latest(d: DealRef): Approval | TakeBack | undefined {
    return this.get(d)?.signed.reduce((a, b) => (b.order > a.order ? b : a));
  }

  approvalOf(d: DealRef, code: string): Approval | undefined {
    const all = (this.get(d)?.signed ?? []).filter((s) => s.kind === 'approval');
    return all.filter((s) => s.code === code).at(-1) ?? all.reduce<Approval | undefined>((a, b) => (a && a.order > b.order ? a : b), undefined);
  }

  sentFrom(d: DealRef, code: string): Approval | undefined {
    const a = this.approvalOf(d, code);
    return a?.code === code && (a.phase === 'sent' || a.phase === 'landed') ? a : undefined;
  }

  private put(d: DealRef, entry: Approval | TakeBack): boolean {
    const was = this.get(d);
    if (!was?.signed.some((s) => s.op === entry.op)) {
      const record: DealRecord = { vault: d.vault, deal: d.deal, ...(was?.ended ? { ended: true } : {}), signed: [...(was?.signed ?? []), entry] };
      this.deals.set(keyOf(d), record);
      this.save(keyOf(d), record);
    }
    return this.latest(d)!.op === entry.op;
  }

  approve(payment: SignedPayment, by: { op: Hex; order: number; code: string }, atMs = Date.now()): boolean {
    this.prune(atMs / 1000);
    return this.put(payment, { kind: 'approval', ...by, atMs, phase: 'signed', payment });
  }

  takeBack(d: DealRef, by: { op: Hex; order: number }, atMs = Date.now()): boolean {
    return this.put(d, { kind: 'take-back', ...by, atMs, phase: 'signed' });
  }

  phase(d: DealRef, op: Hex, phase: Phase): void {
    this.change(d, (s) => (s.op === op ? { ...s, phase } : s));
  }

  phaseOf(d: DealRef, op: Hex): Phase | undefined {
    return this.get(d)?.signed.find((s) => s.op === op)?.phase;
  }

  private change(d: DealRef, to: (s: Approval | TakeBack) => Approval | TakeBack, ended?: true): void {
    const was = this.get(d);
    if (!was) return;
    const record: DealRecord = { ...was, signed: was.signed.map(to), ...(ended ? { ended } : {}) };
    if (JSON.stringify(record) === JSON.stringify(was)) return;
    this.deals.set(keyOf(d), record);
    this.save(keyOf(d), record);
  }

  private prune(nowS: number): void {
    for (const [key, r] of this.deals) {
      const until = Math.max(...r.signed.map((s) => (s.kind === 'approval' ? s.payment.view.decideBy : s.atMs / 1000)));
      if (until + 2 * 86_400 >= nowS) continue;
      this.deals.delete(key);
      this.save(key, null);
    }
  }

  wanted(d: DealRef, nowMs = Date.now()): Approval | undefined {
    const last = this.latest(d);
    return last?.kind === 'approval' && !this.get(d)!.ended && last.payment.view.decideBy > nowMs / 1000 ? last : undefined;
  }

  open(): Approval[] {
    return [...this.deals.values()].map((r) => this.wanted(r)).filter((a) => a !== undefined);
  }

  see(d: DealRef, now: DealOnChain, nowS = Math.floor(Date.now() / 1000)): void {
    this.change(d, (s) => {
      if (s.kind !== 'approval') return s;
      if (same(now.approval, s.payment.digest)) {
        const { goneAt: _was, ...rest } = s; // eslint-disable-line @typescript-eslint/no-unused-vars
        return { ...rest, phase: 'landed' };
      }
      return s.phase === 'landed' && now.approval === ZERO && s.goneAt === undefined ? { ...s, goneAt: nowS } : s;
    }, ENDED.includes(now.stage) || undefined);
  }

  stands(d: DealRef, now: DealOnChain, nowS = Math.floor(Date.now() / 1000)): boolean {
    if (now.approval !== ZERO) return true;
    const a = this.wanted(d, nowS * 1000);
    if (!a || a.phase === 'failed') return false;
    return a.phase === 'landed' ? !gone(a, nowS) : nowS - a.atMs / 1000 < APPROVAL_LANDS_S;
  }

  state(d: DealRef, code: string, now: DealOnChain, agentLive: boolean, nowS = Math.floor(Date.now() / 1000)): PaymentState | 'live' {
    const last = this.latest(d);
    const a = this.approvalOf(d, code);
    const back = last?.kind === 'take-back' ? last : undefined;
    const tooSoon = back !== undefined && back.phase !== 'failed' && nowS * 1000 - back.atMs < TAKING_BACK_MS;
    if (now.stage === 'Settled') return a ? 'settled' : 'finished';
    if (now.stage === 'Refunded') return 'returned';
    if (now.stage === 'Released') return a?.payment.view.kind === 'pay' ? 'paid' : 'finished';
    if (!a) return now.approval === ZERO ? 'taken-back' : tooSoon ? 'taking-back' : 'live';
    const { view, digest } = a.payment;
    if (!same(now.approval, digest)) {
      if (now.approval !== ZERO) return 'replaced';
      if (back) {
        if (back.phase === 'landed' || gone(a, nowS) || a.phase === 'failed') return 'taken-back';
        if (nowS >= view.decideBy || (a.phase !== 'landed' && nowS - a.atMs / 1000 >= APPROVAL_LANDS_S)) return 'ended';
        return tooSoon ? 'taking-back' : 'stands';
      }
      if (last?.kind === 'approval' && !same(last.payment.digest, digest)) return 'replaced';
      if (gone(a, nowS)) return 'taken-back';
      return a.phase === 'failed' || nowS >= view.decideBy || (a.phase !== 'landed' && nowS - a.atMs / 1000 >= APPROVAL_LANDS_S) ? 'ended' : nowS - a.atMs / 1000 < 45 && a.phase !== 'landed' ? 'sending' : 'unseen';
    }
    if (nowS >= view.decideBy) return 'ended';
    if ((view.stage !== 'rejected' && now.stage === 'Rejected') || now.deliveryHash !== (view.check.deliveryHash ?? ZERO)) return 'ended';
    if (back) return tooSoon ? 'taking-back' : 'stands';
    if (last?.kind === 'approval' && !same(last.payment.digest, digest)) return 'stands';
    if (!agentLive) return 'paused';
    return nowS - a.atMs / 1000 < 45 ? 'sending' : 'waiting';
  }
}

const gone = (a: Approval, nowS: number): boolean => a.goneAt !== undefined && nowS - a.goneAt >= CONFIRM_S;
export const signedPayment = (d: DealRef, p: DealPayment, grant: bigint): SignedPayment => ({ vault: d.vault, deal: d.deal, agent: p.agent, grant: grant.toString(), digest: p.digest, relay: p.relay, view: p.view });
