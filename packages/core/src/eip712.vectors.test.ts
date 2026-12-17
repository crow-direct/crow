import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeAbiParameters, hashStruct, hashTypedData, keccak256, type TypedData } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  NO_SEALED_KEY,
  commitmentId,
  deliveryHash,
  eip712Types,
  holdbackDomain,
  messageDigest,
  sealedKeyHash,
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
const shipped = example('delivery') as unknown as Delivery;
const delivery = { ...shipped, commitmentId: id, buyerSealedKeyHash: sealedKeyHash(shipped.encryptedKeys.at(-1)!.recipient, shipped.encryptedKeys.at(-1)!) };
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
  cancelDigest: messageDigest(domain, {
    type: 'Cancel',
    commitmentId: id,
    seller: terms.seller,
    reasonCode: '0x63616e6e6f742d64656c69766572000000000000000000000000000000000000',
    nonce: fill('66'),
    expiresAt: '2026-10-31T07:00:00Z',
  }),
  appealDigest: messageDigest(domain, { ...msg('appeal', { commitmentId: id }), type: 'Appeal' } as UnsignedMessage),
  panelSeed: panelSeed(id, 'fallback', 1, fill('33')),
};

const pins: Record<string, Hex32> = {
  commitmentId: '0x72f95bf16a42c78adc8061718cb9b46106a0ab65c0956cd2a490071656b4def5',
  schemaVersionHash: '0x244cb653b9722282a2238aa282e2dfe99032bfd1e9e0c158d0dcc8045ad18587',
  termsDigest: '0x34cd71e191d72b70b19647d0d69b26d05ca65ca21e0d9e37bf50383fcad53862',
  deliveryHash: '0x5abade65e38b7022a9322735941130c7c5f612a5cc5ffb21dbe5e5c7e2533c70',
  decisionDigest: '0xae8d793a32384ceddceb916c3fb3e84aecf6603c1b4ed817e123d13e34b5f893',
  acceptanceDigest: '0x4ac6dda420614634bddac017b2ac6843897d39098131c87ae879cb5556f3329f',
  agreeDigest: '0xdc29159efe8a183cf7ed8400c6bee88e421d1a471cafe5b16d6c2c29956908dc',
  earlyAcceptDigest: '0x9ee704570be4ac63225c20bdb695b99619393966b7db747ccf8c8de21c12a9ec',
  mutualDigest: '0xa7dfd6f617476f2805cfd912310edcf308318ed1d900a87a4292b26a25f035a8',
  cancelDigest: '0xd3ad7b13d0952fd5cd57d2475a5afd5b17c48edc552d5c989c38e2af5a38c99c',
  appealDigest: '0xd7a93d36d13d8b1bb2bcbbab056e534558ebc43d92325d6edf6b3aa6d9a67ea6',
  panelSeed: '0xe04c4e0fd2d24e325a89b0d6729af57c42e14f491ef6a14ed1b6cb326c19bdaf',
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
const standingFile: Delivery = { ...delivery, encryptedKeys: delivery.encryptedKeys.slice(0, 3), buyerSealedKeyHash: NO_SEALED_KEY, proofs: [] };
const unsignedDelivery: Record<string, unknown> = { ...standingFile, type: 'Delivery' };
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
const takeTerms: CommitmentTerms = { ...terms, settlement: { ...terms.settlement, release: 'on_decision' }, seller: SELLER_CONTRACT, nonce: takeNonce, disclosure: { level: 'public' } };
const takeId = commitmentId(takeTerms);

const standingValues: Record<string, Hex32> = {
  templateHash,
  templateDigest: hashTypedData({ domain: sellerDomain, types: standingTypes, primaryType: 'StandingOffer', message: offer }),
  revokeDigest: hashTypedData({ domain: sellerDomain, types: standingTypes, primaryType: 'Revoke', message: { templateHash } }),
  retireDigest: hashTypedData({ domain: sellerDomain, types: standingTypes, primaryType: 'Retire', message: {} }),
  takeNonce,
  takeCommitmentId: takeId,
  takeTermsDigest: termsDigest(domain, takeTerms),
  takeDeliveryHash: deliveryHash({ ...standingFile, commitmentId: takeId }),
};

const standingPins: Record<string, Hex32> = {
  templateHash: '0xcdac633cf795f8c201e7226263467d3cb2c2a1941152688775622d22b3835c1d',
  templateDigest: '0x046ee5c45d6c9f510070d05f6a1814982172fbf20786d029592b6a9ac5ec003f',
  revokeDigest: '0x54665552885cc418315cea2889361bb1ba9c258f103b57cb71c8a9b658dd9dc6',
  retireDigest: '0x1ff100a7dc122be06ffd4044bfba7a3c4eb154996b5f7550ea4bb7d7a6d8c10f',
  takeNonce: '0x1ba82909d8cf26f69d49eea5f5442d1ccfa352b47b46d62921b9c10572daf1b5',
  takeCommitmentId: '0x085cd6d0c1974416e189ba6fb5511e9b27bceac0f75589ec26b52f365aea2848',
  takeTermsDigest: '0x516b986f964522cc2cdf237e43804eaa6edf4d1c71235cf20539042635362341',
  takeDeliveryHash: '0x661a574dd6cbc90c88064b187c0bf7c7e19fef760bd51b9d02cd4cb88e6dd914',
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
    delivery: { ciphertext: delivery.ciphertext, plaintextSha256: delivery.plaintextSha256, plaintextMime: delivery.plaintextMime, encryptedKeys: standingFile.encryptedKeys, submittedAt: delivery.submittedAt },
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
    return { ...terms, settlement: { ...terms.settlement, release: 'on_decision' }, seller: SELLER_CONTRACT, nonce: standing.takeNonce(th, fill('44')), disclosure: { level: 'public' } };
  }
});
