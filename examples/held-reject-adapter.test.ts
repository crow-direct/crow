import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startSimWorld, type SimWorld } from '@holdback/operator';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Hex } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Agent } from './agent.ts';
import { deliveryFrom, heldView, main } from './held-reject.ts';
import { config as shipped, startSellerAdapter, type RunningAdapter, type SellerAdapterConfig } from './seller-adapter.ts';
import { startStubSellerApi, type StubSellerApi } from './seller-adapter-stub.ts';
import { Refusal } from './verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const SAMPLE = JSON.parse(readFileSync(fileURLToPath(new URL('../fixtures/data/audit-report/report.json', import.meta.url)), 'utf8'));
const SMALL = { commit: SAMPLE.commit as string, files: SAMPLE.filesReviewed as string[], lines: 3000 };

let world: SimWorld;
let stub: StubSellerApi | undefined;
const adapters: RunningAdapter[] = [];
const dirs: string[] = [];
const acct = (label: string) => world.info.accounts.find((a) => a.label === label)!;
const agent = (label: string) => new Agent(world.info.operators, acct(label).privateKey as Hex, Buffer.from(acct(label).encryptionSecretKey, 'base64url'));
beforeAll(async () => {
  world = await startSimWorld({ env: {}, onError: () => {} });
});
afterAll(async () => {
  await world.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
afterEach(async () => {
  for (const a of adapters.splice(0)) await a.close();
  await stub?.close();
  stub = undefined;
});

async function heldDeal(buyerLabel: string, over: Partial<SellerAdapterConfig> = {}, state = 'Delivered') {
  stub = await startStubSellerApi({ port: 0, pollsUntilComplete: 0, report: 'fail-me' });
  const [primary, fallback, appeal] = world.info.adjudicators.map((a) => a.address);
  const dir = mkdtempSync(join(tmpdir(), 't625-'));
  dirs.push(dir);
  const running = await startSellerAdapter(
    { ...shipped, port: 0, sellerApi: stub.api, clubId: world.info.clubId, adjudicators: { primary: primary!, fallback: fallback!, appeal: appeal! }, journal: join(dir, 'journal.json'), pollMs: 50, log: () => {}, ...over },
    { HOLDBACK_KEY: acct('seller-1').privateKey, HOLDBACK_OPERATORS: world.info.operators.join(',') },
  );
  adapters.push(running);
  const buyer = agent(buyerLabel);
  const res = await fetch(`${running.url}/quote`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ buyer: buyer.address, buyerEncryptionPublicKey: buyer.encryptionPublicKey, scope: SMALL, options: { panel: true } }) });
  const quote = (await res.json()) as J;
  expect(res.status, JSON.stringify(quote)).toBe(200);
  const id = quote.commitmentId as Hex;
  await buyer.waitFor(id, ['AcceptedByAdjudicator']);
  const terms = await buyer.call('GET', `/v1/commitments/${id}/terms`);
  delete terms.id;
  delete terms.signatures;
  await buyer.agreeAndFund(terms, 6_000_000_000n);
  let view = await heldView(buyer, id);
  for (const end = Date.now() + 30_000; !(view.held && view.escrowState === state) && Date.now() < end; view = await heldView(buyer, id)) await new Promise((r) => setTimeout(r, 100));
  return { running, buyer, id, view };
}

const env = (label: string) => ({ HOLDBACK_KEY: acct(label).privateKey, HOLDBACK_ENCRYPTION_KEY: acct(label).encryptionSecretKey, HOLDBACK_OPERATORS: world.info.operators.join(',') });

const HOLD = { judgeWithinSec: 87_000, appealDecideSec: 87_000 };

describe('the adapter hands the held deal\'s buyer its signed delivery (T-625)', () => {
  it.each([
    ['during the adjudicator\'s hold', 'buyer-1', 'Delivered', { rubricTiming: HOLD }],
    ['during the grace period the adapter writes by default on a rubric deal (ADR-0048)', 'seller-2', 'Rejected', {}],
  ] as const)('keeps the delivery its own key signed, and the buyer accepts with it %s', async (_when, label, state, over) => {
    const { running, buyer, id, view } = await heldDeal(label, over, state);
    expect(view).toMatchObject({ escrowState: state, held: true });
    const kept = running.deals().find((d) => d.id === id)!;
    expect(kept.signedDelivery?.body.commitmentId).toBe(id);
    const stranger = new Agent(world.info.operators, generatePrivateKey(), new Uint8Array(32));
    await expect(deliveryFrom(stranger, running.url, id)).rejects.toThrow(Refusal);
    expect((await fetch(`${running.url}/deals/${id}/delivery`)).status).toBe(404);
    const old = Math.floor(Date.now() / 1000) - 3_600;
    const stale = await buyer.account.signMessage({ message: `crow.delivery:${id}:${old}:${'0'.repeat(16)}` });
    expect((await fetch(`${running.url}/deals/${id}/delivery?at=${old}&nonce=${'0'.repeat(16)}&signature=${stale}`)).status).toBe(404);
    const shared = await deliveryFrom(buyer, `${running.url}/quote`, id);
    expect(shared).toMatchObject({ commitmentId: id, attempt: 1, envelopes: kept.signedDelivery!.body.encryptedKeys.length });
    expect(shared.encryptedKeys).toBeUndefined();
    const text = JSON.stringify(shared);
    for (const k of kept.signedDelivery!.body.encryptedKeys) expect(text).not.toContain(k.ciphertext);
    const posted = (await buyer.call('GET', `/v1/commitments/${id}/events?limit=200`)).items.find((e: J) => e.type === 'delivery.submitted').payload;
    expect(shared.deliveryHash).toBe(posted.deliveryHash);
    const noKey = { ...env(label) } as Record<string, string | undefined>;
    delete noKey['HOLDBACK_ENCRYPTION_KEY'];
    expect(await main([id, '--accept', running.url], noKey)).toBe(0);
    expect((await buyer.waitFor(id, ['Released'])).escrowState).toBe('Released');
    const released = (await buyer.call('GET', `/v1/commitments/${id}/key?recipient=${buyer.address}`)) as J;
    expect(released.items.length).toBeGreaterThan(0);
    expect(await buyer.openDelivery(id)).toContain('FAIL-ME');
    await expect(deliveryFrom(buyer, running.url, id)).rejects.toThrow(/404/);
  }, 90_000);

  it('a seller that chose never shares nothing, and the buyer\'s accept refuses with no payment', async () => {
    const { running, buyer, id, view } = await heldDeal('buyer-2', { shareDelivery: 'never', rubricTiming: HOLD });
    expect(view.held).toBe(true);
    await expect(deliveryFrom(buyer, running.url, id)).rejects.toThrow(/does not share this delivery/);
    expect(await main([id, '--accept', running.url], env('buyer-2'))).toBe(3);
    expect((await buyer.call('GET', `/v1/commitments/${id}`)).escrowState).toBe('Delivered');
  }, 90_000);
});
