import { encryptionKeyPairFromSecretKey } from '@holdback/core/crypto';
import { commitmentId, encodeSimStandingSignature, sealTerms, SIMCHAIN_VERIFYING_CONTRACT, holdbackDomain, signTerms, TAKE, takeTerms, templateDigest, templateFrom, type Address, type Commitment, type CommitmentTerms, type StandingOffer, type TakeFill, type Timestamp } from '@holdback/core';
import { Deal, SIM_CHAIN_ID, SimChain, simActor, simCast, simClub, simGenesis, type Cast, type SimActor } from '@holdback/settlement/sim';
import { keccak256, stringToBytes } from "viem";
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, describe, expect, it } from 'vitest';
import { DealTags, simRegistry, startOperator, TAG_HEADER, type OperatorOptions, type RunningOperator } from './index.js';
import { refuseParties } from './policy.js';

const START = '2026-11-01T09:00:00Z';
const SELLER: Address = '0x00000000000000000000000000000000005e11e1';
const plus = (t: Timestamp, s: number): Timestamp => new Date(Date.parse(t) + s * 1000).toISOString().replace('.000Z', 'Z') as Timestamp;
const domain = holdbackDomain(SIM_CHAIN_ID);

const running: RunningOperator[] = [];
afterEach(async () => void (await Promise.all(running.splice(0).map((o) => o.close()))));

async function world() {
  const base = simCast('takes');
  const cast: Cast = { ...base, seller: { ...base.seller, address: SELLER } };
  const club = simClub(simActor('club-operator').address);
  const genesis = await simGenesis({ cast, club, start: START, balances: { buyer: 10_000_000_000n } });
  const chain = new SimChain({ ...genesis, contracts: [{ address: SELLER, kind: 'standing_seller', key: base.seller.address }] });
  const draft = new Deal(chain, cast, { club, tag: 'template' });
  const template: StandingOffer = templateFrom({ ...draft.terms, sellerPayoutAddress: base.seller.address }, { rules: SIMCHAIN_VERIFYING_CONTRACT, expiresAt: plus(START, 86_400), offerId: 'takes' });
  const keySignature = await privateKeyToAccount(base.seller.key).sign({ hash: templateDigest(template, SELLER, SIM_CHAIN_ID) });
  const take = async (buyer: SimActor, seed: string, o: { signer?: SimActor; over?: Partial<CommitmentTerms>; unsigned?: boolean } = {}): Promise<Commitment> => {
    const fill: TakeFill = { buyer: buyer.address, buyerPaymentAddress: buyer.address, buyerEncryptionPublicKey: draft.terms.buyerEncryptionPublicKey, nonceSeed: keccak256(stringToBytes(seed)), createdAt: chain.now() };
    const terms = { ...takeTerms(template, fill, SELLER), ...o.over };
    const seller = encodeSimStandingSignature(TAKE, template, keySignature, fill);
    const signatures = o.unsigned ? { seller } : { seller, buyer: await signTerms((o.signer ?? buyer).key, domain, terms) };
    return { ...terms, id: commitmentId(terms), signatures } as Commitment;
  };
  const operator = async (id: string, over: Partial<OperatorOptions> = {}) => {
    const op = await startOperator({ settlement: chain, registry: simRegistry(chain, [cast.primary.address, cast.fallback.address, cast.appeal.address]), signerKey: simActor(id, 'operator').key, operatorId: id, env: {}, ...over });
    running.push(op);
    return op;
  };
  let n = 0;
  const post = async (op: RunningOperator, body: unknown) => {
    const r = await fetch(`${op.url}/v1/commitments`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': `take-${n++}` }, body: JSON.stringify(body) });
    return { status: r.status, body: (await r.json()) as { type?: string; field?: string; detail?: string } };
  };
  return { chain, cast, base, club, template, take, operator, post };
}

const LIMIT = { rateLimit: { writes: 2, reads: 1000, windowMs: 3_600_000 } };

describe("an operator's rules for a take of a standing offer (T-549)", () => {
  it('relays a take posted by its buyer with the buyer\'s signature over the terms', async () => {
    const w = await world();
    const op = await w.operator('op-1');
    const r = await w.post(op, await w.take(w.cast.buyer, 'one'));
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  });

  it('refuses a tag on a take, which its buyer posts and its seller did not choose, and relays the same take untagged', async () => {
    const w = await world();
    const tags = new DealTags({ labels: ['gameplay'] });
    const op = await w.operator('op-1', { tags });
    const take = await w.take(w.cast.buyer, 'tagged');
    const tagged = await fetch(`${op.url}/v1/commitments`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 'take-tagged', [TAG_HEADER]: 'gameplay:m-7k2q9x4d1c' }, body: JSON.stringify(take) });
    expect([tagged.status, ((await tagged.json()) as { field?: string }).field]).toEqual([400, TAG_HEADER]);
    expect(await w.chain.state(take.id)).toBeNull();
    expect((await w.post(op, take)).status).toBeLessThan(300);
    expect(tags.of(take.id)).toBeUndefined();
  });

  it('attack.take-flood-spends-seller-budget: takes are charged to their buyers, so the seller still writes after a flood', async () => {
    const w = await world();
    const op = await w.operator('op-1', LIMIT);
    for (const [i, b] of [simActor('flood-1'), simActor('flood-2'), simActor('flood-3')].entries()) {
      const r = await w.post(op, await w.take(b, `flood-${i}`));
      expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    }
    const one = simActor('flood-1');
    expect((await w.post(op, await w.take(one, 'flood-again'))).status).toBeLessThan(300);
    expect((await w.post(op, await w.take(one, 'flood-over'))).body.type).toBe('rate_limited');
    const own = await new Deal(w.chain, { ...w.cast, seller: { ...w.base.seller, address: SELLER } }, { club: w.club, tag: 'seller-own', over: { sellerPayoutAddress: w.base.seller.address } }).offer();
    if (own.kind !== 'offer') throw new Error('unreachable');
    const r = await w.post(op, own.commitment);
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  });

  it('attack.take-flood-names-a-victim-buyer: a take whose buyer signature is not the named buyer\'s is refused, and the victim\'s budget is untouched', async () => {
    const w = await world();
    const op = await w.operator('op-1', { rateLimit: { writes: 5, reads: 1000, windowMs: 3_600_000 } });
    const victim = simActor('victim');
    for (let i = 0; i < 3; i++) {
      const r = await w.post(op, await w.take(victim, `victim-${i}`, { signer: simActor('attacker') }));
      expect([r.body.type, r.body.field]).toEqual(['invalid_signature', 'signatures.buyer']);
    }
    for (let i = 0; i < 5; i++) {
      const r = await w.post(op, await w.take(victim, `victim-own-${i}`));
      expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    }
  });

  it('attack.take-flood-names-the-seller-as-buyer: a take whose buyer is the seller contract is never charged to the seller', async () => {
    const w = await world();
    const op = await w.operator('op-1', { rateLimit: { writes: 3, reads: 1000, windowMs: 3_600_000 } });
    const self = async (seed: string) => {
      const t = await w.take({ ...simActor('unused'), address: SELLER }, seed, { unsigned: true });
      return { ...t, signatures: { ...t.signatures, buyer: t.signatures.seller } };
    };
    for (const seed of ['self-1', 'self-2']) expect((await w.post(op, await self(seed))).status).toBeLessThan(300);
    for (const tag of ['seller-own-a', 'seller-own-b']) {
      const own = await new Deal(w.chain, { ...w.cast, seller: { ...w.base.seller, address: SELLER } }, { club: w.club, tag, over: { sellerPayoutAddress: w.base.seller.address } }).offer();
      if (own.kind !== 'offer') throw new Error('unreachable');
      const r = await w.post(op, own.commitment);
      expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    }
  });

  it('refuses a take posted without the buyer\'s signature, naming the field', async () => {
    const w = await world();
    const op = await w.operator('op-1');
    const r = await w.post(op, await w.take(w.cast.buyer, 'unsigned', { unsigned: true }));
    expect([r.body.type, r.body.field]).toEqual(['invalid_terms', 'signatures.buyer']);
  });

  it('attack.standing-take-not-public: refuses a take whose disclosure is not public, before anything is relayed', async () => {
    const w = await world();
    const op = await w.operator('op-1');
    const before = w.chain.log().length;
    const plain = await w.take(w.cast.buyer, 'private', { over: { disclosure: { level: 'private' } } });
    const { signatures } = plain;
    const terms: Partial<Commitment> = { ...plain };
    delete terms.id;
    delete terms.signatures;
    const readers = [w.cast.buyer, w.cast.primary].map((a) => ({ recipient: a.address, publicKey: encryptionKeyPairFromSecretKey(new Uint8Array(32).fill(7)).publicKey }));
    const { sealed, id } = await sealTerms(terms as CommitmentTerms, readers);
    expect(id).toBe(plain.id);
    const r = await w.post(op, { ...sealed, id, signatures });
    expect([r.body.type, r.body.field]).toEqual(['invalid_terms', 'disclosure.level']);
    expect(w.chain.log().length).toBe(before);
  });

  it('neutrality.operator-refuses-standing-take: op-1 refuses the buyer, op-2 relays the same take', async () => {
    const w = await world();
    const op1 = await w.operator('op-1', { policy: refuseParties([w.cast.buyer.address]) });
    const op2 = await w.operator('op-2');
    const t = await w.take(w.cast.buyer, 'refused');
    expect((await w.post(op1, t)).status).toBeGreaterThanOrEqual(400);
    const r = await w.post(op2, t);
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    expect((await w.chain.state(t.id))?.escrowState).toBe('Offered');
  });
});

