import type { Address, Hex } from 'viem';
import { APPROVAL_LANDS_S, CONFIRM_S, paymentState, type DealOnChain, type PaymentState, type SignedPayment, type StoredPayment } from './deal-payment.ts';

export interface DealRef {
  vault: Address;
  deal: Hex;
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const ZERO = `0x${'00'.repeat(32)}`;

export class Approvals {
  private readonly byCode: Map<string, StoredPayment>;
  private readonly save: (code: string, p: StoredPayment | null) => void;

  constructor(persist: { initial: Array<[string, StoredPayment]>; save(code: string, p: StoredPayment | null): void } = { initial: [], save: () => undefined }) {
    this.byCode = new Map(persist.initial);
    this.save = persist.save;
  }

  get(code: string): StoredPayment | undefined {
    return this.byCode.get(code);
  }

  private set(code: string, p: StoredPayment | null): void {
    if (p) this.byCode.set(code, p);
    else this.byCode.delete(code);
    this.save(code, p);
  }

  private ofDeal(d: DealRef): Array<[string, StoredPayment]> {
    return [...this.byCode].filter(([, p]) => same(p.deal, d.deal) && same(p.vault, d.vault));
  }

  stop(d: DealRef, by: 'take-back' | 'newer', at = Date.now()): void {
    for (const [code, p] of this.ofDeal(d)) if (p.stoppedBy !== 'take-back' || by === 'take-back') this.set(code, { ...p, stoppedAt: at, stoppedBy: by });
  }

  sign(code: string, op: Hex, p: SignedPayment, nowS = Math.floor(Date.now() / 1000)): void {
    for (const [c, old] of this.byCode) if (old.view.decideBy + 2 * 86_400 < nowS) this.set(c, null);
    this.stop(p, 'newer');
    this.set(code, { ...p, op, approvedAt: nowS, seen: false });
  }

  forget(code: string, op: Hex): void {
    if (this.byCode.get(code)?.op === op) this.set(code, null);
  }

  withdrawn(d: DealRef): void {
    for (const [code, p] of this.ofDeal(d)) if (p.stoppedAt !== undefined) this.set(code, { ...p, withdrawn: true });
  }

  wanted(code: string, op: Hex): boolean {
    const p = this.byCode.get(code);
    return p !== undefined && p.op === op && p.stoppedAt === undefined && p.view.decideBy > Date.now() / 1000;
  }

  open(): Array<[string, StoredPayment]> {
    return [...this.byCode].filter(([code, p]) => this.wanted(code, p.op));
  }

  see(code: string, now: DealOnChain, agentLive: boolean, nowS = Math.floor(Date.now() / 1000)): PaymentState {
    let p = this.byCode.get(code)!;
    const live = same(now.approval, p.digest);
    const gone = p.seen && now.approval === ZERO;
    if (live && (!p.seen || p.goneAt !== undefined)) {
      const { goneAt: _was, ...rest } = p; // eslint-disable-line @typescript-eslint/no-unused-vars
      this.set(code, (p = { ...rest, seen: true }));
    } else if (gone && p.goneAt === undefined) this.set(code, (p = { ...p, goneAt: nowS }));
    return paymentState(p, now, agentLive, nowS);
  }

  mayStand(d: DealRef, nowS = Math.floor(Date.now() / 1000)): boolean {
    return this.ofDeal(d).some(([, p]) => !p.withdrawn && p.view.decideBy > nowS && (p.seen ? p.goneAt === undefined || nowS - p.goneAt < CONFIRM_S : p.approvedAt > nowS - APPROVAL_LANDS_S));
  }
}
