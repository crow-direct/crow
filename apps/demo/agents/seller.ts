import { commitmentId, signMessage, signTerms, type Address, type Base64Url, type Commitment, type Delivery, type MimeType, type MutualSettlement, type Signature } from '@holdback/core';
import { seal, wrapKeyForRecipients } from '@holdback/core/crypto';
import { termsFromTemplate, type TermsTemplate } from '@holdback/testkit';
import type { Holdback } from '@holdback/sdk';
import { reviewSlate, type AdjudicatorProposal, type SellerAdjudicatorPolicy, type SellerReview } from './adjudicators.js';
import { demoRegistry, type AdjudicatorSeam, type Listing } from './bench.js';
import type { AgentKeys } from './keys.js';
import { DOMAIN, type DemoWorld } from './world.js';

export interface Named {
  address: Address;
  encryptionPublicKey: Base64Url;
}

export interface OfferChoice {
  buyer: Named;
  primary: AdjudicatorSeam;
  fallback: Named;
  appeal: Named;
}

export type MutualSettlementBody = Omit<MutualSettlement, 'buyerSignature' | 'sellerSignature'>;

export class TidewaterAgent {
  private readonly hb: Holdback;

  private readonly adjudicatorPolicy: Required<SellerAdjudicatorPolicy>;

  constructor(
    readonly keys: AgentKeys,
    private readonly world: DemoWorld,
    policy: SellerAdjudicatorPolicy = {},
  ) {
    this.hb = world.sdk();
    this.adjudicatorPolicy = { minFreeBondBps: policy.minFreeBondBps ?? 10_000, registry: policy.registry ?? demoRegistry() };
  }

  reviewAdjudicators(proposal: AdjudicatorProposal, listings: readonly Listing[], terms: TermsTemplate): SellerReview {
    return reviewSlate(proposal, listings, BigInt(terms.price.amount), this.adjudicatorPolicy);
  }

  async offer(template: TermsTemplate, choice: OfferChoice): Promise<{ commitment: Commitment; via: string }> {
    if (template.adjudication.policyId !== choice.primary.policy.id) {
      throw new Error(`the terms name policy ${template.adjudication.policyId}, but ${choice.primary.name} runs ${choice.primary.policy.id}`);
    }
    const terms = termsFromTemplate(template, {
      club: this.world.club,
      buyer: choice.buyer.address,
      seller: this.keys.address,
      adjudicator: choice.primary.keys.address,
      fallbackAdjudicator: choice.fallback.address,
      appealAdjudicator: choice.appeal.address,
      policyHash: choice.primary.policyHash,
      registryHash: choice.primary.registryHash,
      buyerEncryptionPublicKey: choice.buyer.encryptionPublicKey,
      nonce: this.world.ctx.rng.hex32(),
      createdAt: this.world.now(),
    });
    const seller = await signTerms(this.keys.signingKey, DOMAIN, terms);
    const commitment: Commitment = { ...terms, id: commitmentId(terms), signatures: { seller } };
    const submitted = await this.hb.offer(commitment, this.world.call());
    return { commitment, via: submitted.via };
  }

  async deliver(commitment: Commitment, plaintext: Uint8Array, recipients: { primary: Named; fallback: Named; appeal: Named }): Promise<{ delivery: Delivery; via: string }> {
    const sealed = await seal(plaintext, { random: this.world.random });
    const id = await this.world.store.put(sealed.ciphertext);
    const encryptedKeys = wrapKeyForRecipients(
      sealed.key,
      [recipients.primary, recipients.fallback, recipients.appeal, { address: commitment.buyer, encryptionPublicKey: commitment.buyerEncryptionPublicKey }].map((r) => ({
        recipient: r.address,
        publicKey: r.encryptionPublicKey,
      })),
      { random: this.world.random },
    );
    const body: Omit<Delivery, 'signature'> = {
      commitmentId: commitment.id,
      attempt: 1,
      ciphertext: { uri: `mem://ciphertext/${id}`, sha256: sealed.ciphertextSha256, bytes: sealed.ciphertext.length, cipher: 'aes-256-gcm' },
      plaintextSha256: sealed.plaintextSha256,
      plaintextMime: commitment.deliverable.format as MimeType,
      encryptedKeys,
      submittedAt: this.world.now(),
    };
    const delivery: Delivery = { ...body, signature: await signMessage(this.keys.signingKey, DOMAIN, { ...body, type: 'Delivery' }) };
    const submitted = await this.hb.deliver(delivery, this.world.call());
    return { delivery, via: submitted.via };
  }

  async cosign(body: MutualSettlementBody, expect: { toSeller: bigint }): Promise<Signature> {
    const mine = body.payouts.find((p) => p.to.toLowerCase() === this.keys.address.toLowerCase());
    if (!mine || BigInt(mine.amount.amount) !== expect.toSeller) throw new Error(`Tide-7 (Tidewater Data) did not agree to ${JSON.stringify(body.payouts)}`);
    return signMessage(this.keys.signingKey, DOMAIN, body);
  }
}
