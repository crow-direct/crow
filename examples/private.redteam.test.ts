import { startSimWorld, type SimWorld } from '@holdback/operator';
import { recoverAddress, isAddressEqual, type Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Agent } from './agent.ts';
import { freshNonce } from './verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const CANARY_D = 'RT-DELIVERABLE-x81';
const CANARY_A = 'RT-ACCEPTANCE-x82';
const CANARY_W = 'RT-WORK-x83';
const PRICE = { token: 'tUSD', amount: '5000000' };

let world: SimWorld;
let buyerLT: Agent;
let sellerLT: Agent;
let primary: string, fallback: string, appeal: string;

function strings(v: unknown, out: string[] = [], seen = new Set<unknown>()): string[] {
  if (typeof v === 'string') out.push(v);
  else if (v instanceof Uint8Array) out.push(Buffer.from(v).toString('utf8'));
  else if (v && typeof v === 'object' && !seen.has(v)) {
    seen.add(v);
    if (v instanceof Map)
      for (const [k, x] of v) {
        strings(k, out, seen);
        strings(x, out, seen);
      }
    else if (v instanceof Set) for (const x of v) strings(x, out, seen);
    else for (const k of Object.getOwnPropertyNames(v)) strings((v as Record<string, unknown>)[k], out, seen);
  }
  return out;
}
const leaks = (v: unknown, canaries: string[]) => canaries.filter((c) => strings(v).some((s) => s.includes(c)));

beforeAll(async () => {
  world = await startSimWorld({ env: {}, onError: () => {} });
  const acct = (l: string) => world.info.accounts.find((a) => a.label === l)!;
  const lt = (l: string) => new Agent(world.info.operators, acct(l).privateKey, Buffer.from(acct(l).encryptionSecretKey, 'base64url'));
  buyerLT = lt('buyer-1');
  sellerLT = lt('seller-1');
  [primary, fallback, appeal] = world.info.adjudicators.map((a) => a.address) as [string, string, string];
}, 60_000);
afterAll(() => world.close());

async function heldPrivateDeal(mark: string) {
  const clubId = world.info.clubId;
  const { deal: buyer } = await buyerLT.dealKeys(clubId, 'buyer', PRICE);
  const { deal: seller } = await sellerLT.dealKeys(clubId, 'seller', PRICE);
  const offer = await seller.offerPrivate({
    clubId,
    buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
    adjudicators: { primary, fallback, appeal },
    price: PRICE,
    deliverable: { kind: 'dataset', description: `customers.csv ${CANARY_D}${mark}`, format: 'text/csv' },
    acceptance: { deterministicChecks: [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', `${CANARY_A}${mark}`] }], rubric: { criteria: [], passThreshold: 0 } },
    level: 'private',
  });
  const opened = await buyer.openTerms(offer.id);
  await buyer.call('POST', '/v1/faucet', { address: buyer.address, amount: '20000000' });
  await buyer.waitFor(offer.id, ['AcceptedByAdjudicator']);
  expect((await buyer.agreeAndFund(opened, 10_000_000n)).escrowState).toBe('Held');
  return { id: offer.id as Hex, terms: offer.terms as J, keys: offer.keys as { deliverable: Uint8Array; acceptance: Uint8Array }, buyer, seller };
}

describe('attack: a disclosure in flight while the rails retire the deal (crow#1076)', () => {
  it('attack.disclosure-races-retirement: expected outcome, once the deletion record exists no operator holds or replays the opened bodies', async () => {
    const mark = '-race';
    const canaries = [CANARY_D + mark, CANARY_A + mark];
    const d = await heldPrivateDeal(mark);
    const m = { commitmentId: d.id, level: 'public' as const, nonce: freshNonce().toLowerCase() as Hex, expiresAt: new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z') };
    const publish = { type: 'Publish', ...m, buyerSignature: await d.buyer.signPublish(m), sellerSignature: await d.seller.signPublish(m) };
    const b64 = (k: Uint8Array) => Buffer.from(k).toString('base64url');
    const body = JSON.stringify({ commitmentId: d.id, publish, keys: { acceptanceKey: b64(d.keys.acceptance), deliverableKey: b64(d.keys.deliverable) } });
    const api = world.info.operators[0]!;
    const op = world.operators[0]!.operator as J;

    // Seam: the operator awaits settlement.signerCheck() inside verifyCoSigned, after its deletion check and before it
    // writes the disclosures map. Hold that await open while the deal reaches its final state and retires.
    const settlement = op.o.settlement;
    const original = settlement.signerCheck;
    let hit!: () => void;
    const reached = new Promise<void>((r) => (hit = r));
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let armed = true;
    settlement.signerCheck = () => {
      if (!armed) return original?.call(settlement);
      armed = false;
      return async (digest: Hex, signature: Hex, signer: Hex) => {
        hit();
        await gate;
        return isAddressEqual(await recoverAddress({ hash: digest, signature }), signer);
      };
    };
    const inFlight = fetch(`${api}/v1/commitments/${d.id}/disclosure`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 'rt-race' }, body });
    await reached;
    settlement.signerCheck = original;

    const { delivery } = await d.seller.deliverAndShare(d.terms, new TextEncoder().encode(`customer_id,${CANARY_A}${mark}\n1,${CANARY_W}${mark}\n`));
    expect((await d.buyer.earlyAccept(d.terms, delivery)).escrowState).toBe('Released');
    for (const end = Date.now() + 10_000; Date.now() < end && (await fetch(`${api}/v1/commitments/${d.id}/deletion`)).status !== 200; ) await new Promise((r) => setTimeout(r, 50));
    expect((await fetch(`${api}/v1/commitments/${d.id}/deletion`)).status, 'the deletion record exists').toBe(200);

    open();
    const res = await inFlight;
    const first = await res.text();
    const replay = await (await fetch(`${api}/v1/commitments/${d.id}/disclosure`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 'rt-race' }, body })).text();
    const terms = await (await fetch(`${api}/v1/commitments/${d.id}/terms`)).text();
    const observed = { inFlightStatus: res.status, inFlight: leaks(first, canaries), replay: leaks(replay, canaries), terms: leaks(terms, canaries), operatorMemory: leaks(op, canaries) };
    console.log('race observed', JSON.stringify(observed));
    expect(observed.operatorMemory, 'operator memory after the deletion record').toEqual([]);
    expect(observed.replay, 'idempotent replay after the deletion record').toEqual([]);
    expect(observed.terms, 'public GET /terms after the deletion record').toEqual([]);
  }, 90_000);
});
