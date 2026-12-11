import { readFileSync } from 'node:fs';
import { seal, wrapKeyForRecipients } from '@holdback/core/crypto';
import { APPEAL_WINDOW_PROBLEM, commitmentId, holdbackDomain, signMessage, signTerms, ZERO_HOLD_PROBLEM, type CommitmentTerms, type UnsignedMessage } from '@holdback/core';
import { privateKeyToAccount } from 'viem/accounts';
import { hashTypedData } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Prepared } from './prepare.js';
import { startSimWorld, type SimWorld } from './sim-world.js';

let phaseOne: SimWorld;
let full: SimWorld;
beforeAll(async () => {
  [phaseOne, full] = await Promise.all([
    startSimWorld({ accounts: ['buyer-1', 'seller-1'], env: {}, onError: () => {}, profile: 'phase_one' }),
    startSimWorld({ accounts: ['buyer-1', 'seller-1'], env: {}, onError: () => {} }),
  ]);
});
afterAll(async () => {
  await phaseOne.close();
  await full.close();
});

const post = async (w: SimWorld, path: string, body: unknown) => {
  const r = await fetch(`${w.info.operators[0]}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
};
const offerInput = (w: SimWorld, timing: Record<string, number>) => {
  const acct = (l: string) => w.info.accounts.find((a) => a.label === l)!;
  const [p, f, a] = w.info.adjudicators;
  return {
    nonce: `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')}`,
    disclosure: 'public',
    template: 'checks-only',
    clubId: w.info.clubId,
    seller: acct('seller-1').address,
    buyer: { address: acct('buyer-1').address, encryptionPublicKey: acct('buyer-1').encryptionPublicKey },
    adjudicators: { primary: p!.address, fallback: f!.address, appeal: a!.address },
    price: { token: 'tUSD', amount: '25000000' },
    deliverable: { kind: 'dataset', description: 'x', format: 'text/csv' },
    checks: [{ id: 'rows', type: 'row_count_range', required: true, min: 1, max: 9 }],
    timing,
  };
};
function ints(types: Record<string, Array<{ name: string; type: string }>>, type: string, v: unknown): unknown {
  if (type.endsWith('[]')) return (v as unknown[]).map((x) => ints(types, type.slice(0, -2), x));
  if (types[type]) return Object.fromEntries(types[type]!.map((f) => [f.name, ints(types, f.type, (v as Record<string, unknown>)[f.name])]));
  return /^u?int\d*$/.test(type) ? BigInt(v as string) : v;
}
async function signedWithWindow(w: SimWorld, appealWindowSec = 300): Promise<Record<string, unknown>> {
  const p = (await post(w, '/v1/prepare/offer', offerInput(w, {}))).body as Prepared;
  const { id: _id, signatures: _s, ...prepared } = p.submit.body as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unused-vars
  const terms = { ...prepared, timing: { ...prepared['timing'], appealWindowSec } } as unknown as CommitmentTerms;
  const key = w.info.accounts.find((a) => a.label === 'seller-1')!.privateKey;
  return { ...terms, id: commitmentId(terms), signatures: { seller: await signTerms(key, holdbackDomain(w.info.domain.chainId), terms) } };
}

describe('pnpm sim runs the phase-one rules (T-378)', () => {
  it('pnpm sim opens its world on the phase-one profile', () => {
    const bin = readFileSync(new URL('./sim-bin.ts', import.meta.url), 'utf8');
    expect(bin).toMatch(/const PROFILE = 'phase_one'/);
    expect(bin).toMatch(/startSimWorld\(\{[^}]*profile: PROFILE/);
    expect(bin).toMatch(/simStartText\([^)]*profile: PROFILE/);
  });

  it('the offer prepare route refuses a non-zero appeal window with the chain\'s problem, on the full protocol too (crow-spec ADR-0072)', async () => {
    for (const w of [phaseOne, full]) {
      const r = await post(w, '/v1/prepare/offer', offerInput(w, { appealWindowSec: 300 }));
      expect(r).toMatchObject({ status: 400, body: { type: 'invalid_terms', field: 'timing.appealWindowSec', detail: APPEAL_WINDOW_PROBLEM } });
    }
  });

  it('SimChain itself refuses signed terms with a non-zero appeal window sent straight to POST /v1/commitments, on either profile', async () => {
    const body = await signedWithWindow(full);
    for (const w of [phaseOne, full]) expect((await post(w, '/v1/commitments', body)).body).toMatchObject({ type: 'invalid_terms', detail: APPEAL_WINDOW_PROBLEM });
  });

  it('the offer prepare route refuses a deal that holds nothing (price and fee 0); the full protocol prepares it', async () => {
    const nothing = (w: SimWorld) => ({ ...offerInput(w, {}), price: { token: 'tUSD', amount: '0' }, fee: { token: 'tUSD', amount: '0' } });
    expect(await post(phaseOne, '/v1/prepare/offer', nothing(phaseOne))).toMatchObject({ status: 400, body: { type: 'invalid_terms', field: 'price', detail: ZERO_HOLD_PROBLEM } });
    expect((await post(full, '/v1/prepare/offer', nothing(full))).status).toBe(200);
  });

  // bond, the decision is final when it settles, the appeal state reads none, and the trigger for the appeal window's expiry, not in phase one, is refused.
  it('a deal on the phase-one world: no bond reserved, final at the decision, appealState none, no appeal expiry', async () => {
    const w = phaseOne;
    const acct = (l: string) => w.info.accounts.find((a) => a.label === l)!;
    const signAs = async (p: Prepared, label: string) => {
      const account = privateKeyToAccount(acct(label).privateKey);
      for (const s of p.sign.filter((x) => x.signer.toLowerCase() === account.address.toLowerCase())) {
        const typed = { ...s.typedData, message: ints(s.typedData.types, s.typedData.primaryType, s.typedData.message) } as Parameters<typeof hashTypedData>[0];
        const path = s.slot.split('.');
        const parent = path.slice(0, -1).reduce<Record<string, unknown>>((o, k) => o[k] as Record<string, unknown>, p.submit.body);
        parent[path.at(-1)!] = await account.signTypedData(typed as Parameters<typeof account.signTypedData>[0]);
      }
      return p;
    };
    const get = async (path: string) => (await fetch(`${w.info.operators[0]}${path}`)).json() as Promise<Record<string, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any
    const until = async (id: string, states: string[]) => {
      for (let i = 0; i < 200; i++) {
        const s = await get(`/v1/commitments/${id}`);
        if (states.includes(s['escrowState'])) return s;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`${id} never reached ${states.join('|')}`);
    };
    const offer = (await post(w, '/v1/prepare/offer', offerInput(w, {}))).body as Prepared;
    await post(w, offer.submit.path, (await signAs(offer, 'seller-1')).submit.body);
    const id = offer.commitmentId;
    await until(id, ['AcceptedByAdjudicator']);
    const nonce = () => `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')}`;
    const af = (await post(w, '/v1/prepare/agree-and-fund', { commitmentId: id, agreeNonce: nonce(), fundingNonce: nonce() })).body as Prepared;
    expect((await post(w, af.submit.path, (await signAs(af, 'buyer-1')).submit.body)).body['escrowState']).toBe('Held');
    const sealed = await seal(new TextEncoder().encode('a\nb\n'));
    const stored = (await (await fetch(`${w.info.operators[0]}/v1/ciphertext`, { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'idempotency-key': crypto.randomUUID() }, body: sealed.ciphertext })).json()) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    const { recipients } = await get(`/v1/commitments/${id}/recipients`);
    const encryptedKeys = wrapKeyForRecipients(sealed.key, recipients.map((r: { address: string; encryptionPublicKey: string }) => ({ recipient: r.address, publicKey: r.encryptionPublicKey })));
    const dv = (await post(w, '/v1/prepare/delivery', { commitmentId: id, ciphertext: { uri: stored['uri'], sha256: stored['id'], bytes: stored['bytes'] }, plaintextSha256: sealed.plaintextSha256, encryptedKeys })).body as Prepared;
    await post(w, dv.submit.path, (await signAs(dv, 'seller-1')).submit.body);
    const s = await until(id, ['Released', 'Refunded']);
    expect(s).toMatchObject({ appealState: 'none' });
    expect(s['finalAt']).toBe(s['settledAt']);
    const events = (await get(`/v1/commitments/${id}/events?limit=200`))['items'] as Array<{ type: string; payload: Record<string, unknown> }>;
    expect(events.find((e) => e.type === 'adjudicator.accepted')?.payload['bondReserved']).toMatchObject({ amount: '0' });
    // The appeal window's expiry is not in phase one: the route refuses the trigger here, as on the chain.
    const trigger = await post(w, `/v1/commitments/${id}/triggers/appeal-expiry`, {});
    expect([trigger.status, trigger.body['type']]).toEqual([409, 'invalid_state']);
  });

  // A party appeal is not in phase one: the route refuses it on this world, as on the chain.
  it('refuses a party appeal: the route answers that phase one has none, on the full protocol too (crow-spec ADR-0072)', async () => {
    for (const w of [phaseOne, full]) {
      const r = await post(w, '/v1/prepare/appeal', { commitmentId: `0x${'ab'.repeat(32)}`, appellant: w.info.accounts[0]!.address });
      expect(r).toMatchObject({ status: 409, body: { type: 'invalid_state', detail: expect.stringMatching(/takes no party appeal: the phase-one contracts have no party appeals/) } });
    }
  });

  // A party appeal is not in phase one: POST /v1/commitments/{id}/appeals answers as the chain operators do.
  it('refuses a signed party appeal sent to the appeals route with the status and problem type of a phase-one operator, on either profile', async () => {
    for (const w of [phaseOne, full]) {
      const offered = await signedWithWindow(w, 0);
      expect((await post(w, '/v1/commitments', offered)).body['escrowState']).toBe('Offered');
      const id = offered['id'] as `0x${string}`;
      const buyer = w.info.accounts.find((a) => a.label === 'buyer-1')!;
      // A well-formed, signed Appeal message, which is not in phase one, nor on SimChain.
      const body = { commitmentId: id, appellant: 'buyer', appellantAddress: buyer.address, grounds: 'wrong-outcome', bond: { token: 'tUSD', amount: '100000000' }, filedAt: '2026-11-01T10:00:00Z' };
      const appeal = { ...body, signature: await signMessage(buyer.privateKey, holdbackDomain(w.info.domain.chainId), { ...body, type: 'Appeal' } as UnsignedMessage) };
      const known = await post(w, `/v1/commitments/${id}/appeals`, appeal);
      expect(known).toMatchObject({ status: 409, body: { type: 'invalid_state', state: expect.stringMatching(/^(Offered|AcceptedByAdjudicator)$/), detail: expect.stringMatching(/takes no party appeal: the phase-one contracts have no party appeals/) } });
      const unknownId = `0x${'ab'.repeat(32)}`;
      const elsewhere = { ...body, commitmentId: unknownId };
      const unknown = await post(w, `/v1/commitments/${unknownId}/appeals`, { ...elsewhere, signature: await signMessage(buyer.privateKey, holdbackDomain(w.info.domain.chainId), { ...elsewhere, type: 'Appeal' } as UnsignedMessage) });
      expect([unknown.status, unknown.body['type']]).toEqual([404, 'not_found']);
      const seller = w.info.accounts.find((a) => a.label === 'seller-1')!;
      const forged = await post(w, `/v1/commitments/${id}/appeals`, { ...appeal, signature: await signMessage(seller.privateKey, holdbackDomain(w.info.domain.chainId), { ...body, type: 'Appeal' } as UnsignedMessage) });
      expect([forged.status, forged.body['type']]).toEqual([401, 'invalid_signature']);
      const malformed = await post(w, `/v1/commitments/${id}/appeals`, { commitmentId: id });
      expect([malformed.status, malformed.body['type']]).toEqual([400, 'invalid_terms']);
      // The appeal window's expiry is not in phase one, nor on SimChain.
      const trigger = await post(w, `/v1/commitments/${id}/triggers/appeal-expiry`, {});
      expect([trigger.status, trigger.body['type']]).toEqual([409, 'invalid_state']);
    }
  });
});
