import { plusSeconds, signMessage, splitBps, type Commitment, type CommitmentStateView, type Hex32, type Sha256, type Signature } from '@holdback/core';
import { sha256 } from '@holdback/core/crypto';
import { decryptDeliverable, type Decrypted, type Holdback, type Submitted } from '@holdback/sdk';
import type { TermsTemplate } from '@holdback/testkit';
import { proposeSlate, type AdjudicatorProposal } from './adjudicators.js';
import type { Listing } from './bench.js';
import type { AgentKeys } from './keys.js';
import type { MutualSettlementBody } from './seller.js';
import { deliveryFacts, DOMAIN, type DemoWorld } from './world.js';

export interface OpenedWork {
  plaintextSha256: Sha256;
  matchesDelivery: boolean;
  bytes: number;
  text: string;
  removed: Decrypted<string>['removed'];
  screen: Decrypted<string>['screen'];
}

export const ATLAS_BUDGET = 2_050_000_000n;

export class AtlasAgent {
  private readonly hb: Holdback;

  constructor(
    readonly keys: AgentKeys,
    private readonly world: DemoWorld,
    private readonly budget = ATLAS_BUDGET,
  ) {
    this.hb = world.sdk();
  }

  proposeAdjudicators(listings: readonly Listing[], terms: TermsTemplate): AdjudicatorProposal {
    return proposeSlate(listings, { rulebook: this.world.club.rulebook, price: BigInt(terms.price.amount), mode: terms.settlement.mode });
  }

  async agreeAndFund(commitment: Commitment): Promise<Submitted> {
    const total = BigInt(commitment.price.amount) + BigInt(commitment.adjudication.fee.amount);
    if (commitment.buyer.toLowerCase() !== this.keys.address.toLowerCase()) throw new Error('the offer names another buyer');
    if (commitment.buyerEncryptionPublicKey !== this.keys.encryptionPublicKey) throw new Error('the offer seals the work to a key Ledger does not hold');
    if (total > this.budget) throw new Error(`price plus fee ${total} exceeds Ledger's budget ${this.budget}`);
    const { rng } = this.world.ctx;
    const agree = await this.sign({ type: 'Agree', commitmentId: commitment.id, buyer: this.keys.address, nonce: rng.hex32(), expiresAt: commitment.timing.offerExpiresAt } as const);
    const funding = await this.sign({
      type: 'FundingAuthorization',
      scheme: 'erc3009',
      commitmentId: commitment.id,
      from: this.keys.address,
      value: total.toString(),
      token: commitment.price.token,
      validAfter: commitment.createdAt,
      validBefore: commitment.timing.fundBy,
      nonce: rng.hex32(),
      expiresAt: commitment.timing.fundBy,
    } as const);
    return this.hb.agree(agree, funding, this.world.call());
  }

  waitForOutcome(id: Hex32): Promise<CommitmentStateView> {
    return this.hb.waitFor(id, ['Released', 'Refunded', 'Escalated', 'Settled', 'Defaulted'], { timeoutMs: 10_000 });
  }

  triggerFallback(id: Hex32): Promise<Submitted> {
    return this.hb.trigger(id, 'fallback', this.world.call());
  }

  async openWork(id: Hex32): Promise<OpenedWork> {
    const facts = await deliveryFacts(this.world, id);
    const envelopes = await this.world.keysFor(id, this.keys.address);
    if (envelopes.length === 0) throw new Error(`no content key has been released to Ledger (Atlas Research) for ${id}`);
    const ciphertext = await this.world.store.get(facts.ciphertext.sha256);
    const input = { ciphertext, plaintextSha256: facts.plaintextSha256, envelopes, recipient: this.keys.address, secretKey: this.keys.encryption.secretKey, plaintextMime: 'text/csv' as const };
    const raw = await decryptDeliverable(input, { raw: true });
    const view = await decryptDeliverable(input);
    const hash = sha256(raw.plaintext);
    return { plaintextSha256: hash, matchesDelivery: hash === facts.plaintextSha256, bytes: raw.plaintext.length, text: view.plaintext, removed: view.removed, screen: view.screen };
  }

  async proposeSplit(commitment: Commitment, toSellerBps: bigint): Promise<{ body: MutualSettlementBody; buyerSignature: Signature; toSeller: bigint }> {
    const split = splitBps(commitment.price, toSellerBps);
    if (!split.ok) throw new Error(`cannot split the price at ${toSellerBps} bps: ${split.error.kind}`);
    const facts = await deliveryFacts(this.world, commitment.id);
    const body: MutualSettlementBody = {
      type: 'MutualSettlement',
      commitmentId: commitment.id,
      deliveryHash: facts.deliveryHash,
      payouts: [
        { to: commitment.seller, amount: split.value.share },
        { to: commitment.buyer, amount: split.value.remainder },
      ].filter((p) => p.amount.amount !== '0'),
      releaseKey: true,
      nonce: this.world.ctx.rng.hex32(),
      expiresAt: plusSeconds(this.world.now(), 3600),
    };
    return { body, buyerSignature: await signMessage(this.keys.signingKey, DOMAIN, body), toSeller: BigInt(split.value.share.amount) };
  }

  settle(body: MutualSettlementBody, buyerSignature: Signature, sellerSignature: Signature): Promise<Submitted> {
    return this.hb.settle({ ...body, buyerSignature, sellerSignature }, this.world.call());
  }

  private async sign<T extends Parameters<typeof signMessage>[2]>(m: T): Promise<T & { signature: Signature }> {
    return { ...m, signature: await signMessage(this.keys.signingKey, DOMAIN, m) };
  }
}
