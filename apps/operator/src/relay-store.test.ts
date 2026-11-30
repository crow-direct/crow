import type { Sha256 } from '@holdback/core';
import { MemoryCiphertextStore, StoreError, type CiphertextStore } from '@holdback/core/store';
import { Holdback, HoldbackError } from '@holdback/sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { asOperation, holdOf, world, type World } from './_world.js';

let w: World;
beforeEach(async () => {
  w = await world();
});
afterEach(async () => w.close());

const holding = (id: string): CiphertextStore => ({
  put: async () => id as Sha256,
  get: async (want) => {
    if (want !== id) throw new StoreError('not_found');
    return new Uint8Array([1, 2, 3]);
  },
});

const deliveryId = async () => {
  const d = await w.deal.deliver();
  if (d.kind !== 'deliver') throw new Error('unexpected submission kind');
  return { submission: d, sha256: d.delivery.ciphertext.sha256 };
};

describe("the delivery relay checks the operator's own store (T-372)", () => {
  it('refuses a delivery whose ciphertext its store does not hold, names the hash and the upload, and changes nothing on settlement', async () => {
    const op = await w.operator('op-1', { store: new MemoryCiphertextStore() });
    const hb = new Holdback({ operators: [op.url] });
    await hb.hold(await holdOf(w.deal));
    const { submission, sha256 } = await deliveryId();
    const err = await hb.submit(asOperation(submission)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HoldbackError);
    const p = (err as HoldbackError).problem;
    expect(p.type).toBe('relay_refused');
    expect(p.status).toBe(403);
    expect(p.detail).toContain(sha256);
    expect(p.detail).toMatch(/POST \/v1\/ciphertext/);
    expect(p.detail).toMatch(/another operator|settlement layer/);
    expect((await hb.commitment(w.deal.id))?.escrowState).toBe('Held');
  });

  it('relays a delivery whose ciphertext its store holds, as before', async () => {
    const { sha256 } = await deliveryId();
    const op = await w.operator('op-1', { store: holding(sha256) });
    const hb = new Holdback({ operators: [op.url] });
    await hb.hold(await holdOf(w.deal));
    const r = await hb.submit(asOperation((await deliveryId()).submission));
    expect([r.via, r.state.escrowState]).toEqual([op.url, 'Delivered']);
  });

  it('neutrality.operator-lacks-ciphertext: op-1 lacks the bytes and refuses, the SDK fails over to op-2, which holds them, and the deal settles', async () => {
    const { sha256 } = await deliveryId();
    const op1 = await w.operator('op-1', { store: new MemoryCiphertextStore() });
    const op2 = await w.operator('op-2', { store: holding(sha256) });
    const hb = new Holdback({ operators: [op1.url, op2.url] });
    await hb.hold(await holdOf(w.deal));
    const delivered = await hb.submit(asOperation((await deliveryId()).submission));
    expect(delivered.via).toBe(op2.url);
    w.chain.advance(5);
    const decided = await hb.submit(asOperation(await w.deal.decide('primary', 'accept')));
    expect(decided.state.escrowState).toBe('Released');
  });

  it('neutrality.operator-lacks-ciphertext, direct: no operator holds the bytes, so the SDK submits straight to the settlement layer and the deal settles', async () => {
    const op1 = await w.operator('op-1', { store: new MemoryCiphertextStore() });
    const hb = new Holdback({ operators: [op1.url], settlement: w.chain });
    await hb.hold(await holdOf(w.deal));
    const delivered = await hb.submit(asOperation((await deliveryId()).submission));
    expect([delivered.via, delivered.state.escrowState]).toEqual(['direct', 'Delivered']);
  });

  it('relays as before when its store fails or does not answer: only a definite "not held" refuses', async () => {
    const broken: CiphertextStore = { put: async () => 'sha256:00' as Sha256, get: async () => Promise.reject(new StoreError('io_error')) };
    const op = await w.operator('op-1', { store: broken });
    const hb = new Holdback({ operators: [op.url] });
    await hb.hold(await holdOf(w.deal));
    const r = await hb.submit(asOperation((await deliveryId()).submission));
    expect(r.state.escrowState).toBe('Delivered');
  });

  it('a dry run of the delivery says the same before anything is signed', async () => {
    const op = await w.operator('op-1', { store: new MemoryCiphertextStore() });
    const hb = new Holdback({ operators: [op.url] });
    await hb.hold(await holdOf(w.deal));
    const err = await hb.preview(asOperation((await deliveryId()).submission)).catch((e: unknown) => e);
    expect((err as HoldbackError).problem?.type).toBe('relay_refused');
  });

  it('replays a delivery it relayed under the same Idempotency-Key, even after its store lost the bytes (red team L1)', async () => {
    const { sha256 } = await deliveryId();
    let held = true;
    const store: CiphertextStore = { put: async () => sha256 as Sha256, get: async (id) => (held && id === sha256 ? new Uint8Array([1]) : Promise.reject(new StoreError('not_found'))) };
    const op = await w.operator('op-1', { store });
    const hb = new Holdback({ operators: [op.url] });
    await hb.hold(await holdOf(w.deal));
    const submission = (await deliveryId()).submission;
    expect((await hb.submit(asOperation(submission), { idempotencyKey: 'k-1' })).state.escrowState).toBe('Delivered');
    held = false;
    expect((await hb.submit(asOperation(submission), { idempotencyKey: 'k-1' })).state.escrowState).toBe('Delivered');
  });

  it('checks the hash the URI ends in too, which an adjudicator may read the bytes by (red team L2)', async () => {
    const { submission, sha256 } = await deliveryId();
    const op = await w.operator('op-1', { store: holding(sha256) });
    const hb = new Holdback({ operators: [op.url] });
    await hb.hold(await holdOf(w.deal));
    const other = `sha256:${'d'.repeat(64)}`;
    const named = { ...submission, delivery: { ...submission.delivery, ciphertext: { ...submission.delivery.ciphertext, uri: `https://store.example/v1/ciphertext/${other}` } } };
    const err = await hb.submit(asOperation(named)).catch((e: unknown) => e);
    expect((err as HoldbackError).problem.type).toBe('relay_refused');
    expect((err as HoldbackError).problem.detail).toContain(other);
  });

  it('does not check a delivery already on the settlement layer, which this node only joins to its book (red team L4)', async () => {
    const op = await w.operator('op-1', { store: new MemoryCiphertextStore() });
    const hb = new Holdback({ operators: [op.url] });
    await hb.hold(await holdOf(w.deal));
    const submission = (await deliveryId()).submission;
    await new Holdback({ operators: [], settlement: w.chain }).submit(asOperation(submission));
    const err = await hb.submit(asOperation(submission)).catch((e: unknown) => e);
    expect(err instanceof HoldbackError ? err.problem.type : 'relayed').not.toBe('relay_refused');
  });
});
