import { canonicalKeccak, type Hex32, type Sha256 } from '@holdback/core';
import { sha256 } from '@holdback/core/crypto';

export interface StoredResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface Gone {
  commitmentId: Hex32;
  state: string;
}

export type IdempotencyOutcome = { kind: 'fresh'; response: StoredResponse } | { kind: 'replay'; response: StoredResponse } | { kind: 'gone'; gone: Gone } | { kind: 'conflict' };

type Done = { fingerprint: Hex32; response: StoredResponse; about?: Hex32 } | { fingerprint: Hex32; gone: Gone };

export const fingerprint = (method: string, path: string, body: unknown): Hex32 => canonicalKeccak({ method, path, body: body ?? null });

export class IdempotencyStore {
  private readonly done = new Map<string, Done>();
  private readonly byDeal = new Map<Hex32, Set<string>>();
  private readonly steps = new Map<Hex32, Set<string>>();
  private readonly forgotten = new Map<Hex32, { state: string; dropped: Sha256[] }>();
  private readonly locks = new Map<string, Promise<unknown>>();

  has(key: string): boolean {
    return this.done.has(key);
  }

  replay(key: string, fp: Hex32): Extract<IdempotencyOutcome, { kind: 'replay' | 'gone' }> | undefined {
    const seen = this.done.get(key);
    return seen && seen.fingerprint === fp ? outcomeOf(seen) : undefined;
  }

  gone(about: Hex32): Gone | undefined {
    const f = this.forgotten.get(about);
    return f ? { commitmentId: about, state: f.state } : undefined;
  }

  reopen(about: Hex32): void {
    for (const k of this.steps.get(about) ?? []) this.done.delete(k);
    this.steps.delete(about);
  }

  forget(about: Hex32, state: string): Sha256[] {
    const f = this.forgotten.get(about) ?? { state, dropped: [] };
    for (const k of this.byDeal.get(about) ?? []) {
      const seen = this.done.get(k);
      if (!seen || 'gone' in seen) continue;
      f.dropped.push(sha256(new TextEncoder().encode(seen.response.body)));
      this.done.set(k, { fingerprint: seen.fingerprint, gone: { commitmentId: about, state: f.state } });
    }
    this.byDeal.delete(about);
    this.forgotten.set(about, f);
    return [...f.dropped];
  }

  async run(key: string, fp: Hex32, handler: () => Promise<StoredResponse>, about?: Hex32, step?: Hex32): Promise<IdempotencyOutcome> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const current = previous.then(() => this.once(key, fp, handler, about, step));
    const settled = current.catch(() => undefined);
    this.locks.set(key, settled);
    void settled.then(() => {
      if (this.locks.get(key) === settled) this.locks.delete(key);
    });
    return current;
  }

  private async once(key: string, fp: Hex32, handler: () => Promise<StoredResponse>, about?: Hex32, step?: Hex32): Promise<IdempotencyOutcome> {
    const seen = this.done.get(key);
    if (seen) return seen.fingerprint === fp ? outcomeOf(seen) : { kind: 'conflict' };
    const response = await handler();
    if (response.status >= 300) return { kind: 'fresh', response };
    const gone = about ? this.gone(about) : undefined;
    if (gone) {
      this.done.set(key, { fingerprint: fp, gone });
      return { kind: 'gone', gone };
    }
    this.done.set(key, { fingerprint: fp, response, ...(about ? { about } : {}) });
    if (step) this.steps.set(step, (this.steps.get(step) ?? new Set()).add(key));
    if (about) this.byDeal.set(about, (this.byDeal.get(about) ?? new Set()).add(key));
    return { kind: 'fresh', response };
  }
}

const outcomeOf = (d: Done): Extract<IdempotencyOutcome, { kind: 'replay' | 'gone' }> => ('gone' in d ? { kind: 'gone', gone: d.gone } : { kind: 'replay', response: d.response });
