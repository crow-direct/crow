import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeAbiParameters, hashStruct, hashTypedData, keccak256, type TypedData } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  commitmentId,
  deliveryHash,
  eip712Types,
  holdbackDomain,
  messageDigest,
  termsDigest,
  typedDataOf,
  typedTermsOf,
  type UnsignedMessage,
} from './eip712.js';
import * as standing from './standing.js';
import { panelSeed } from './state.js';
import type { Address, CommitmentTerms, Delivery, Hex32 } from './types.js';

const root = join(import.meta.dirname, '..', '..', '..');
const example = (name: string): Record<string, unknown> => JSON.parse(readFileSync(join(root, 'spec', 'examples', `${name}.example.json`), 'utf8')) as Record<string, unknown>;

const TOKEN = '0x000000000000000000000000000000000000beef';
const VERIFYING: Address = '0x00000000000000000000000000000000000000a1';
const domain = holdbackDomain(31337, VERIFYING);
const fill = (byte: string): Hex32 => `0x${byte.repeat(32)}`;

function rebind<T>(v: T): T {
  if (Array.isArray(v)) return v.map(rebind) as T;
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === 'token' ? TOKEN : rebind(x)])) as T;
  return v;
}

const c = rebind(example('commitment'));
delete c['id'];
delete c['signatures'];
delete c['adjudicatorAcceptance'];
const terms = c as unknown as CommitmentTerms;
const id = commitmentId(terms);
const delivery = { ...(example('delivery') as unknown as Delivery), commitmentId: id };
const dh = deliveryHash(delivery);
const msg = (name: string, over: Record<string, unknown>): UnsignedMessage => {
  const m = rebind(example(name));
  delete m['signature'];
  delete m['buyerSignature'];
  delete m['sellerSignature'];
  return { ...m, ...over } as unknown as UnsignedMessage;
};

const values: Record<string, Hex32> = {
  commitmentId: id,
  schemaVersionHash: keccak256(new TextEncoder().encode(terms.schemaVersion)),
  termsDigest: termsDigest(domain, terms),
  deliveryHash: dh,
  decisionDigest: messageDigest(domain, msg('messages.decision', { commitmentId: id, deliveryHash: dh })),
  acceptanceDigest: messageDigest(domain, msg('messages.acceptance', { commitmentId: id })),
  agreeDigest: messageDigest(domain, { type: 'Agree', commitmentId: id, buyer: terms.buyer, nonce: fill('11'), expiresAt: terms.timing.offerExpiresAt }),
  earlyAcceptDigest: messageDigest(domain, {
    type: 'EarlyAccept',
    commitmentId: id,
    buyer: terms.buyer,
    attempt: 1,
    deliveryHash: dh,
    afterReject: false,
    nonce: fill('22'),
    expiresAt: terms.timing.deliverBy,
  }),
  mutualDigest: messageDigest(domain, msg('messages.mutual-settlement', { commitmentId: id })),
  appealDigest: messageDigest(domain, { ...msg('appeal', { commitmentId: id }), type: 'Appeal' } as UnsignedMessage),
  panelSeed: panelSeed(id, 'fallback', 1, fill('33')),
};

const pins: Record<string, Hex32> = {
  commitmentId: '0xb9da094d04d7bca3c0ecd3af9baa7215c4e45bae19ac48c0ee0acfaa90248e83',
  schemaVersionHash: '0x244cb653b9722282a2238aa282e2dfe99032bfd1e9e0c158d0dcc8045ad18587',
  termsDigest: '0xe6f541013d2bb7d9b23ce170e0a68ecd9b92b397ab4f9a16b058fb5667edde7d',
  deliveryHash: '0x5b41a2b8b3205328b6d5537226291374ea64edd603bfa8935d759f72b3ff6d11',
  decisionDigest: '0x311e27db80c9fa930872c6d7d0de9f1e9ebd0784a426399e9a7acf6db9c7d779',
  acceptanceDigest: '0xc7cd11c9c7cd41c931b26d0b09d39d873ad69f551696a49a213d6989b71f6a54',
  agreeDigest: '0x5771dda238da5b0ccb295eac4c1d89618e7e32954d4b7ec9bb6c6a3b52239429',
  earlyAcceptDigest: '0xe8371cf7b7b4f207d17749e226dff7f9ba85233be59b7d237b188124fe69056f',
  mutualDigest: '0x1f4812fbf34b882fd1ec37f946404d7dca1f5c217734da382106a72616de19a6',
  appealDigest: '0xa5d136984b932e782622a966636c5db86d6e27f5216e544adb742a615bd1bc97',
  panelSeed: '0x0e0307007d8c5dccc8aaa5448e932d5da39d5e27e10261bc6918de4ec6ebda9a',
};

describe('cross-language vectors (Vectors.t.sol)', () => {
  it.each(Object.keys(pins))('core computes the pinned %s', (name) => {
    expect(values[name]).toBe(pins[name]);
  });
});

const SELLER_CONTRACT: Address = '0x00000000000000000000000000000000000000a2';
const sellerDomain = { name: 'HoldbackStandingSeller', version: '1', chainId: 31337, verifyingContract: SELLER_CONTRACT } as const;
const standingTypes: TypedData = {
  TokenAmount: eip712Types.TokenAmount,
  Adjudication: eip712Types.Adjudication,
  Remedy: eip712Types.Remedy,
  Ciphertext: eip712Types.Ciphertext,
  EncryptedKey: eip712Types.EncryptedKey,
  KeyUnlock: eip712Types.KeyUnlock,
  TimingOffsets: eip712Types.Timing,
  StandingDelivery: [
    { name: 'ciphertext', type: 'Ciphertext' },
    { name: 'plaintextSha256', type: 'string' },
    { name: 'plaintextMime', type: 'string' },
    { name: 'encryptedKeys', type: 'EncryptedKey[]' },
    { name: 'submittedAt', type: 'uint64' },
  ],
  StandingOffer: [
    { name: 'rules', type: 'address' },
    { name: 'expiresAt', type: 'uint64' },
    { name: 'offerId', type: 'string' },
    { name: 'schemaVersion', type: 'string' },
    { name: 'clubId', type: 'string' },
    { name: 'rulebookHash', type: 'bytes32' },
    { name: 'sellerPayoutAddress', type: 'address' },
    { name: 'deliverableHash', type: 'bytes32' },
    { name: 'acceptanceHash', type: 'bytes32' },
    { name: 'price', type: 'TokenAmount' },
    { name: 'adjudication', type: 'Adjudication' },
    { name: 'timing', type: 'TimingOffsets' },
    { name: 'remedy', type: 'Remedy' },
    { name: 'delivery', type: 'StandingDelivery[]' },
  ],
  Revoke: [{ name: 'templateHash', type: 'bytes32' }],
  Retire: [],
};

const typedTerms = typedTermsOf(terms) as Record<string, unknown> & { timing: Record<string, bigint>; createdAt: bigint };
const at = typedTerms.createdAt;
const offsets = Object.fromEntries(
  Object.entries(typedTerms.timing).map(([k, v]) => [k, ['offerExpiresAt', 'fundBy', 'deliverBy', 'judgeBy', 'fallbackBy'].includes(k) || (k === 'disputeBy' && v !== 0n) ? v - at : v]),
);
const unsignedDelivery: Record<string, unknown> = { ...delivery, type: 'Delivery' };
delete unsignedDelivery['signature'];
const encodedDelivery = typedDataOf(unsignedDelivery as unknown as UnsignedMessage).message as Record<string, unknown>;
const offer = {
  rules: VERIFYING,
  expiresAt: 1_795_000_000n,
  offerId: 'standing-offer-vectors',
  schemaVersion: typedTerms['schemaVersion'],
  clubId: typedTerms['clubId'],
  rulebookHash: typedTerms['rulebookHash'],
  sellerPayoutAddress: typedTerms['sellerPayoutAddress'],
  deliverableHash: typedTerms['deliverableHash'],
  acceptanceHash: typedTerms['acceptanceHash'],
  price: typedTerms['price'],
  adjudication: typedTerms['adjudication'],
  timing: offsets,
  remedy: typedTerms['remedy'],
  delivery: [
    {
      ciphertext: encodedDelivery['ciphertext'],
      plaintextSha256: encodedDelivery['plaintextSha256'],
      plaintextMime: encodedDelivery['plaintextMime'],
      encryptedKeys: encodedDelivery['encryptedKeys'],
      submittedAt: encodedDelivery['submittedAt'],
    },
  ],
};
const templateHash = hashStruct({ primaryType: 'StandingOffer', types: standingTypes, data: offer });
const takeNonce = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }], [templateHash, fill('44')]));
const takeTerms: CommitmentTerms = { ...terms, seller: SELLER_CONTRACT, nonce: takeNonce, disclosure: { level: 'public' } };
const takeId = commitmentId(takeTerms);

const standingValues: Record<string, Hex32> = {
  templateHash,
  templateDigest: hashTypedData({ domain: sellerDomain, types: standingTypes, primaryType: 'StandingOffer', message: offer }),
  revokeDigest: hashTypedData({ domain: sellerDomain, types: standingTypes, primaryType: 'Revoke', message: { templateHash } }),
  retireDigest: hashTypedData({ domain: sellerDomain, types: standingTypes, primaryType: 'Retire', message: {} }),
  takeNonce,
  takeCommitmentId: takeId,
  takeTermsDigest: termsDigest(domain, takeTerms),
  takeDeliveryHash: deliveryHash({ ...delivery, commitmentId: takeId }),
};

const standingPins: Record<string, Hex32> = {
  templateHash: '0xcdac633cf795f8c201e7226263467d3cb2c2a1941152688775622d22b3835c1d',
  templateDigest: '0x046ee5c45d6c9f510070d05f6a1814982172fbf20786d029592b6a9ac5ec003f',
  revokeDigest: '0x54665552885cc418315cea2889361bb1ba9c258f103b57cb71c8a9b658dd9dc6',
  retireDigest: '0x1ff100a7dc122be06ffd4044bfba7a3c4eb154996b5f7550ea4bb7d7a6d8c10f',
  takeNonce: '0x1ba82909d8cf26f69d49eea5f5442d1ccfa352b47b46d62921b9c10572daf1b5',
  takeCommitmentId: '0x92b150f3e8b4dd949160f381695a2921610b76d10bb216b994af7b5bccf8ac09',
  takeTermsDigest: '0x4060c3f171b53c9bc58cbcfed37278bc79138a71b51fdc6bb8312809167ff76d',
  takeDeliveryHash: '0x0b4859fb29f3bb23efa4a1dbab7f561df3042f264cf87291793b7173ababdfac',
};

describe('standing offer vectors (StandingOfferVectors.t.sol)', () => {
  it.each(Object.keys(standingPins))('core computes the pinned %s', (name) => {
    expect(standingValues[name]).toBe(standingPins[name]);
  });
});

describe('standing.ts gives the standing offer vectors from the template in JSON (T-549)', () => {
  const template: standing.StandingOffer = standing.templateFrom(terms, {
    rules: VERIFYING,
    expiresAt: new Date(1_795_000_000_000).toISOString().replace('.000Z', 'Z'),
    offerId: 'standing-offer-vectors',
    delivery: { ciphertext: delivery.ciphertext, plaintextSha256: delivery.plaintextSha256, plaintextMime: delivery.plaintextMime, encryptedKeys: delivery.encryptedKeys, submittedAt: delivery.submittedAt },
  });
  const { buyer, buyerPaymentAddress, buyerEncryptionPublicKey, createdAt } = terms;
  const fillOf: standing.TakeFill = { buyer, buyerPaymentAddress, buyerEncryptionPublicKey, nonceSeed: fill('44'), createdAt };
  const th = standing.templateHash(template);
  const take = standing.takeTerms(template, fillOf, SELLER_CONTRACT);
  const ownValues: Record<string, Hex32> = {
    templateHash: th,
    templateDigest: standing.templateDigest(template, SELLER_CONTRACT, 31337),
    takeNonce: standing.takeNonce(th, fill('44')),
    takeCommitmentId: commitmentId(take),
    takeTermsDigest: termsDigest(domain, take),
    takeDeliveryHash: deliveryHash({ ...standing.standingDeliveryFor(template, commitmentId(take))!, signature: '0x' }),
  };
  it.each(Object.keys(standingPins).filter((k) => k in ownValues))('core computes the pinned %s from the JSON template', (name) => {
    expect(ownValues[name]).toBe(standingPins[name]);
  });
  it('builds the same terms as the vectors: the example with the seller contract, the derived nonce and public disclosure', () => {
    expect(take).toEqual(takeTerms_expected());
  });
  function takeTerms_expected(): CommitmentTerms {
    return { ...terms, seller: SELLER_CONTRACT, nonce: standing.takeNonce(th, fill('44')), disclosure: { level: 'public' } };
  }
});
