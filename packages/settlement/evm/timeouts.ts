import type { EscrowState, Hex32, Timing } from '@holdback/core';
import { encodeFunctionData } from 'viem';
import type { TimeoutKind } from '../src/interface.js';
import { termsView } from './encode.js';
import { missingBlock, revertData, revertName } from './errors.js';
import type { EvmSettlement } from './evm-settlement.js';

export interface DueTimeout {
  kind: TimeoutKind;
  at: number;
  rank: 0 | 1;
}

export interface TimeoutBudget {
  take(kind: TimeoutKind): Promise<true | { opensAt: number; offersOnly: boolean }>;
  give?(kind: TimeoutKind): Promise<void>;
}

export interface OperatorTimeoutsOptions {
  via: string;
  key: (id: Hex32, kind: TimeoutKind) => string;
  graceMs?: number;
  perPass?: number;
  readsPerPass?: number;
  budget?: TimeoutBudget;
  sent?: (kind: TimeoutKind) => void;
  onError?: (e: Error) => void;
}

export interface TimeoutReport {
  block: string | null;
  sent: Array<{ commitmentId: Hex32; kind: TimeoutKind }>;
  marked: Array<{ commitmentId: Hex32; kind: TimeoutKind }>;
  refused: Array<{ commitmentId: Hex32; kind: TimeoutKind; detail: string }>;
  deferred: number;
  reads: number;
}

const FN: Partial<Record<TimeoutKind, string>> = { reclaim: 'reclaim', fallback: 'triggerFallback', default: 'triggerDefault', refund: 'triggerRefund' };
const STAGES = ['None', 'Held', 'Delivered', 'FallbackJudging', 'Escalated', 'Released', 'Refunded', 'Settled', 'Rejected'] as const;
const PER_PASS = 4;
const READS_PER_PASS = 16;
const GRACE_MS = 60_000;
export const CLOCK_RETREAT_MS = 120_000;
const PAUSE = { first: 60_000, max: 900_000 } as const;
const ORDER: readonly string[] = ['None', 'Held', 'Delivered', 'FallbackJudging', 'Escalated', 'Rejected', 'Released', 'Refunded', 'Settled'];
const rankOf = (d: { stage: string }) => ORDER.indexOf(d.stage);
const FUNDED_ON_CHAIN = /the contract holds this deal \w+: it was funded/;

const BACKOFF = {
  refused: { first: 60_000, max: 3_600_000 },
  failed: { first: 30_000, max: 900_000 },
  reverted: { first: 3_600_000, max: 86_400_000 },
} as const;

export function nextTimeout(s: EscrowState): DueTimeout | null {
  const t = s.terms.timing;
  switch (s.kind) {
    case 'Offered':
      return { kind: 'expire_offer', at: Date.parse(t.offerExpiresAt), rank: 1 };
    case 'AcceptedByAdjudicator':
    case 'Agreed':
      return { kind: 'expire_offer', at: Math.min(Date.parse(t.offerExpiresAt), Date.parse(t.fundBy)), rank: 1 };
    case 'Held':
      return { kind: 'reclaim', at: Date.parse(t.deliverBy), rank: 0 };
    case 'Delivered':
      return { kind: 'fallback', at: Date.parse(t.fallbackBy), rank: 0 };
    case 'FallbackJudging':
      return { kind: 'default', at: Date.parse(t.fallbackBy), rank: 0 };
    case 'Escalated':
      return { kind: 'default', at: Date.parse(s.escalation.appealDecideBy), rank: 0 };
    case 'Rejected':
      return { kind: 'refund', at: Date.parse(s.graceEndsAt), rank: 0 };
    default:
      return null;
  }
}

export function nextOnChain(d: { stage: string; t1: number }, t: Timing): DueTimeout | null {
  switch (d.stage) {
    case 'Held':
      return { kind: 'reclaim', at: Date.parse(t.deliverBy), rank: 0 };
    case 'Delivered':
      return { kind: 'fallback', at: Date.parse(t.fallbackBy), rank: 0 };
    case 'FallbackJudging':
      return { kind: 'default', at: Date.parse(t.fallbackBy), rank: 0 };
    case 'Escalated':
      return { kind: 'default', at: (d.t1 + t.appealDecideSec) * 1000, rank: 0 };
    case 'Rejected':
      return { kind: 'refund', at: (d.t1 + t.rejectGraceSec) * 1000, rank: 0 };
    default:
      return null;
  }
}

export function stepDueBy(d: { stage: string; t1: number }, t: Timing, now: number): number {
  const judgeBy = Date.parse(t.judgeBy);
  if (d.stage === 'None') return Date.parse(t.fundBy);
  if (d.stage === 'Delivered' && judgeBy > now) return judgeBy;
  return nextOnChain(d, t)?.at ?? Infinity;
}

interface Watch {
  notBefore: number;
  misses: number;
  onChain?: DueTimeout | null;
  readAt?: string;
}

export class OperatorTimeouts {
  private readonly watched = new Map<Hex32, Watch>();
  private seq = 0;
  private logBlock = 0n;
  private readonly closed = { all: 0, offers: 0 };
  private pausedUntil = 0;
  private pauses = 0;
  private latest = -Infinity;
  private reopenedAt = 0;
  private readonly grace: number;
  private readonly early: { first: number; max: number };

  constructor(
    private readonly evm: EvmSettlement,
    private readonly o: OperatorTimeoutsOptions,
  ) {
    this.grace = o.graceMs ?? GRACE_MS;
    this.early = { first: Math.max(1_000, evm.world.blockMs ?? 12_000), max: 300_000 };
  }

  private now(): number {
    const now = Date.parse(this.evm.now());
    if (this.latest - now > CLOCK_RETREAT_MS) {
      for (const w of this.watched.values()) Object.assign(w, { notBefore: 0, misses: 0 });
      Object.assign(this.closed, { all: 0, offers: 0 });
      this.pausedUntil = 0;
      this.latest = now;
    }
    this.latest = Math.max(this.latest, now);
    return now;
  }

  private ingest(): void {
    const reopened = this.evm.reopenedSince?.(this.reopenedAt);
    for (const id of reopened?.ids ?? []) this.watched.set(id, { notBefore: 0, misses: 0 });
    this.reopenedAt = reopened?.next ?? 0;
    if (this.evm.eventCount() <= this.seq) return;
    const log = this.evm.log();
    for (const e of log.slice(this.seq)) {
      const b = e.payload['block'];
      if ((typeof b === 'string' && /^[0-9]+$/.test(b)) || typeof b === 'number') {
        const n = BigInt(b);
        if (n > this.logBlock) this.logBlock = n;
      }
      if (e.commitmentId) this.watched.set(e.commitmentId, { notBefore: 0, misses: 0 });
    }
    this.seq = log.length;
  }

  private next(id: Hex32, w: Watch): DueTimeout | null | undefined {
    const s = this.evm.escrowState(id);
    if (!s) return null;
    const behind = this.evm.behindStage(id);
    if (behind && w.readAt !== undefined && w.readAt !== behind.stage) {
      delete w.onChain;
      delete w.readAt;
      w.notBefore = 0;
      w.misses = 0;
    }
    return behind ? w.onChain : nextTimeout(s);
  }

  private closedFor(kind: TimeoutKind | undefined): number {
    if (kind === 'expire_offer') return 0;
    return Math.max(this.closed.all, this.pausedUntil);
  }

  nextAt(): number | null {
    this.ingest();
    const now = this.now();
    let at = Infinity;
    for (const [id, w] of this.watched) {
      const c = this.next(id, w);
      if (c === null) {
        this.watched.delete(id);
        continue;
      }
      at = Math.min(at, Math.max(c ? c.at + this.grace : now, w.notBefore, this.closedFor(c?.kind)));
    }
    return at === Infinity ? null : at;
  }

  async run(floor?: bigint): Promise<TimeoutReport> {
    this.ingest();
    const now = this.now();
    const report: TimeoutReport = { block: null, sent: [], marked: [], refused: [], deferred: 0, reads: 0 };
    const due: Array<{ id: Hex32; w: Watch; c: DueTimeout | undefined }> = [];
    for (const [id, w] of this.watched) {
      const c = this.next(id, w);
      if (w.notBefore > now) continue;
      if (c === null) {
        this.watched.delete(id);
        continue;
      }
      if (c && c.at + this.grace > now) {
        w.notBefore = c.at + this.grace;
        continue;
      }
      if (this.closedFor(c?.kind) > now) {
        report.deferred++;
        continue;
      }
      due.push({ id, w, c });
    }
    if (due.length === 0) return report;
    due.sort((x, y) => (x.c?.rank ?? 0) - (y.c?.rank ?? 0) || (x.c?.at ?? 0) - (y.c?.at ?? 0));
    const chain = this.evm.world;
    const head = await chain.publicClient.getBlockNumber({ cacheTime: 0 });
    const block = [head, floor ?? 0n, this.logBlock, chain.floor?.() ?? 0n].reduce((a, b) => (b > a ? b : a));
    report.block = block.toString();
    const perPass = this.o.perPass ?? PER_PASS;
    const readsPerPass = this.o.readsPerPass ?? READS_PER_PASS;
    let attempts = 0;
    let stop = false;
    for (const { id, w, c: planned } of due) {
      if (planned?.kind !== 'expire_offer' && (stop || attempts >= perPass || report.reads >= readsPerPass)) {
        report.deferred++;
        continue;
      }
      if ((chain.openRows?.() ?? chain.inFlight?.() ?? []).some((r) => r.note && r.note.commitmentId.toLowerCase() === id.toLowerCase())) {
        report.deferred++;
        continue;
      }
      try {
        const c = await this.dueNow(id, w, block, now, report);
        if (!c) continue;
        if (c.kind === 'expire_offer') {
          const r = await this.evm.trigger(id, c.kind, { idempotencyKey: this.o.key(id, c.kind), via: this.o.via });
          if (r.ok) {
            this.watched.set(id, { notBefore: 0, misses: 0 });
            if (!r.replayed && r.events.length > 0) report.marked.push({ commitmentId: id, kind: c.kind });
          } else {
            report.refused.push({ commitmentId: id, kind: c.kind, detail: `${r.problem.type}: ${r.problem.detail}` });
            if (FUNDED_ON_CHAIN.test(r.problem.detail)) await this.resync(id);
            this.backOff(w, now, BACKOFF.refused);
          }
          continue;
        }
        if (this.closedFor(c.kind) > now) {
          report.deferred++;
          continue;
        }
        report.reads++;
        const why = await this.refusal(id, c.kind, block);
        if (why !== null) {
          report.refused.push({ commitmentId: id, kind: c.kind, detail: `contract revert ${why} at block ${block}` });
          if (why === 'WrongStage') await this.resync(id);
          this.backOff(w, now, why === 'TooEarly' ? this.early : BACKOFF.refused);
          continue;
        }
        chain.saw?.(block);
        const open = this.o.budget ? await this.o.budget.take(c.kind) : true;
        if (open !== true) {
          if (open.offersOnly) this.closed.offers = open.opensAt;
          else this.closed.all = open.opensAt;
          report.deferred++;
          continue;
        }
        attempts++;
        const behind = this.evm.behindStage(id) !== null;
        const r = await this.evm.trigger(id, c.kind, { idempotencyKey: this.o.key(id, c.kind), via: this.o.via });
        if (r.ok) {
          this.watched.set(id, { notBefore: 0, misses: 0 });
          this.pauses = 0;
          if (!r.replayed && (behind || r.events.length > 0)) {
            report.sent.push({ commitmentId: id, kind: c.kind });
            this.o.sent?.(c.kind);
          } else {
            await this.o.budget?.give?.(c.kind);
          }
        } else {
          report.refused.push({ commitmentId: id, kind: c.kind, detail: `${r.problem.type}: ${r.problem.detail}` });
          const spent = r.reverted === true;
          if (!spent) await this.o.budget?.give?.(c.kind);
          this.backOff(w, now, spent ? BACKOFF.reverted : BACKOFF.refused);
          if (r.problem.type === 'relay_refused') {
            stop = true;
            this.pausedUntil = now + Math.min(PAUSE.first * 2 ** this.pauses, PAUSE.max);
            this.pauses++;
          }
        }
      } catch (e) {
        this.backOff(w, now, BACKOFF.failed);
        this.o.onError?.(new Error(`the operators' timeout for ${id} failed: ${(e as Error).message}`));
      }
    }
    return report;
  }

  private async dueNow(id: Hex32, w: Watch, block: bigint, now: number, report: TimeoutReport): Promise<DueTimeout | null> {
    const s = this.evm.escrowState(id);
    if (!s) return null;
    const behind = this.evm.behindStage(id);
    let c: DueTimeout | null;
    if (behind) {
      report.reads++;
      const d = await this.dealAt(id, block);
      if (rankOf(d) < rankOf(behind)) {
        this.backOff(w, now, this.early);
        report.deferred++;
        return null;
      }
      c = w.onChain = nextOnChain(d, s.terms.timing);
      w.readAt = behind.stage;
    } else {
      c = nextTimeout(s);
    }
    if (c === null) {
      this.watched.delete(id);
      return null;
    }
    if (c.at + this.grace > now) {
      w.notBefore = c.at + this.grace;
      return null;
    }
    return c;
  }

  private async dealAt(id: Hex32, block: bigint): Promise<{ stage: string; t1: number }> {
    const chain = this.evm.world;
    const d = (await chain.publicClient.readContract({ address: chain.deployment.rules, abi: chain.abis.rules, functionName: 'dealOf', args: [id], blockNumber: block })) as { stage: number; t1: number | bigint };
    return { stage: STAGES[d.stage] ?? 'None', t1: Number(d.t1) };
  }

  private async refusal(id: Hex32, kind: TimeoutKind, block: bigint): Promise<string | null> {
    const chain = this.evm.world;
    const fn = FN[kind];
    const s = this.evm.escrowState(id);
    if (!fn || !s) return 'no such timeout';
    const data = encodeFunctionData({ abi: chain.abis.rules, functionName: fn, args: [termsView(s.terms)] });
    try {
      await chain.publicClient.call({ account: chain.senderFor(id), to: chain.deployment.rules, data, blockNumber: block });
      return null;
    } catch (e) {
      if (missingBlock(e)) throw e;
      const raw = revertData(e);
      if (raw === undefined && !/revert/i.test(String((e as Error).message))) throw e;
      return revertName(chain.abis.rules, raw) ?? 'an unknown error';
    }
  }

  private async resync(id: Hex32): Promise<void> {
    await this.evm.resync(id).catch((e: unknown) => this.o.onError?.(new Error(`the operators' re-read of ${id} after its refusal failed: ${(e as Error).message}`)));
  }

  private backOff(w: Watch, now: number, b: { first: number; max: number }): void {
    w.notBefore = now + Math.min(b.first * 2 ** w.misses, b.max);
    w.misses++;
  }
}
