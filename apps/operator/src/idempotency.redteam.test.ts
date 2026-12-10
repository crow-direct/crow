import { describe, expect, it } from 'vitest';
import type { Hex32 } from '@holdback/core';
import { IdempotencyStore, type StoredResponse } from './idempotency.js';

const DEAL = `0x${'ab'.repeat(32)}` as Hex32;
const FP = `0x${'01'.repeat(32)}` as Hex32;
const FP2 = `0x${'02'.repeat(32)}` as Hex32;
const SECRET: StoredResponse = { status: 200, headers: {}, body: '{"deliverable":"SECRET-CANARY"}' } as StoredResponse;

describe('attack: IdempotencyStore around forget (crow#1076)', () => {
  it('attack.forget-during-in-flight-handler: expected outcome, a response that lands after forget is not replayable', async () => {
    const s = new IdempotencyStore();
    let finish!: () => void;
    const gate = new Promise<void>((r) => (finish = r));
    const running = s.run('k', FP, async () => (await gate, SECRET), DEAL);
    await Promise.resolve();
    s.forget(DEAL, 'Released');
    finish();
    await running;
    const after = s.replay('k', FP);
    expect(after?.kind, 'replay after forget').toBe('gone');
  });

  it('holds: a gone key with another body is still a conflict, and the same body is gone', async () => {
    const s = new IdempotencyStore();
    await s.run('k', FP, async () => SECRET, DEAL);
    s.forget(DEAL, 'Released');
    expect((await s.run('k', FP2, async () => SECRET, DEAL)).kind).toBe('conflict');
    expect((await s.run('k', FP, async () => SECRET, DEAL)).kind).toBe('gone');
    expect(s.replay('k', FP2)).toBeUndefined();
    expect(JSON.stringify([...(s as unknown as { done: Map<string, unknown> }).done.values()])).not.toContain('SECRET-CANARY');
  });

  it('holds: a key reused for a second deal is forgotten only with its own deal', async () => {
    const s = new IdempotencyStore();
    const OTHER = `0x${'cd'.repeat(32)}` as Hex32;
    await s.run('k1', FP, async () => SECRET, DEAL);
    await s.run('k2', FP, async () => SECRET, OTHER);
    s.forget(DEAL, 'Released');
    expect(s.replay('k2', FP)?.kind).toBe('replay');
  });
});
