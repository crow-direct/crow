import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCommitment, sealedKeyHash, type AnyCommitment, type EncryptedKey, type Hex32 } from '@holdback/core';
import { describe, expect, it } from 'vitest';
import { prepare, PrepareError, type PrepareContext } from './prepare.js';

const examples = join(import.meta.dirname, '..', '..', '..', 'spec', 'examples');
const parsed = parseCommitment(JSON.parse(readFileSync(join(examples, 'commitment.example.json'), 'utf8')));
if (!parsed.ok) throw new Error('the spec example must parse');
const c = parsed.value as unknown as AnyCommitment;
const delivery = JSON.parse(readFileSync(join(examples, 'delivery.example.json'), 'utf8')) as Record<string, unknown>;
const POSTED = `0x${'d1'.repeat(32)}` as Hex32;

const ctx = (posted: boolean, over: Partial<PrepareContext> = {}): PrepareContext =>
  ({
    domain: { name: 'Holdback', version: '0.9', chainId: 31337, verifyingContract: '0x00000000000000000000000000000000000000f1' },
    now: () => '2026-11-12T00:00:00Z',
    club: () => undefined,
    registration: async () => null,
    commitment: async () => c,
    delivery: async () => (posted ? { deliveryHash: POSTED, attempt: 1 } : undefined),
    attempt: async () => 1,
    state: async () => null,
    ...over,
  }) as unknown as PrepareContext;
const input = (over: Record<string, unknown> = {}) => ({ commitmentId: c.id, nonce: `0x${'05'.repeat(32)}`, toSellerBps: 5000, ...over });

describe('prepare settlement after a delivery is posted', () => {
  it('names the posted delivery when the caller sends none', async () => {
    const p = await prepare('settlement', ctx(true), input());
    expect((p.submit.body as { deliveryHash: Hex32; releaseKey: boolean })).toMatchObject({ deliveryHash: POSTED, releaseKey: true });
  });

  it('refuses a delivery the caller sends, naming the posted one', async () => {
    const r = await prepare('settlement', ctx(true), input({ delivery: { ...delivery, commitmentId: c.id } })).then(
      () => null,
      (e: unknown) => (e as PrepareError).problem,
    );
    expect(r).toMatchObject({ type: 'invalid_terms', field: 'delivery', detail: expect.stringContaining(POSTED) });
  });

  describe('after a return for cure (ADR-0062, hold.md 7.6)', () => {
    const mine = (delivery['encryptedKeys'] as EncryptedKey[]).find((k) => k.recipient === c.buyer)!;
    const late = { ...delivery, commitmentId: c.id, buyerSealedKeyHash: sealedKeyHash(c.buyer, mine) };
    const held = (now: string) => ctx(true, { now: () => now as never, state: async () => ({ escrowState: 'Held' }) as never });
    const refusal = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => (e as PrepareError).problem);

    it('names the late delivery with its key from deliverBy, and the returned one when the caller sends none', async () => {
      const p = await prepare('settlement', held(c.timing.deliverBy), input({ delivery: late }));
      const body = p.submit.body as { deliveryHash: Hex32; releaseKey: boolean; delivery: unknown };
      expect(body.deliveryHash).not.toBe(POSTED);
      expect(body).toMatchObject({ releaseKey: true, delivery: { commitmentId: c.id } });
      expect((await prepare('settlement', held(c.timing.deliverBy), input())).submit.body).toMatchObject({ deliveryHash: POSTED });
    });

    it('refuses it before deliverBy, and without its key', async () => {
      const early = new Date(Date.parse(c.timing.deliverBy) - 1_000).toISOString();
      expect(await refusal(prepare('settlement', held(early), input({ delivery: late })))).toMatchObject({ field: 'delivery', detail: expect.stringContaining(c.timing.deliverBy) });
      expect(await refusal(prepare('settlement', held(c.timing.deliverBy), input({ delivery: late, releaseKey: false })))).toMatchObject({ field: 'releaseKey' });
    });
  });
});
