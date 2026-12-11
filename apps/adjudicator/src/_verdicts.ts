import { plusSeconds, sealVerdictTerms, sealVerdictWork, signVerdictRead, signVerdictTerms, verdictReadHeader, verdictTermsId, wholeSecond, type AcceptanceSpec, type Address, type Hex32, type VerdictAcceptance, type VerdictPost, type VerdictTerms } from '@holdback/core';
import { encodePublicKey, encryptionKeyPairFromSecretKey, type EncryptionKeyPair } from '@holdback/core/crypto';
import type { JudgeProvider } from '@holdback/judgment';
import { keccak256, stringToBytes, hexToBytes, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { defaultPolicy } from './policy.js';
import { markedFake, markerFake, placeholderRegistry } from './test-adjudicator.js';
import { memoryVerdictStore, VerdictDesk, type VerdictDeskConfig } from './verdict-desk.js';

const derive = (label: string): Hex => keccak256(stringToBytes(`verdict-test/${label}`));
export interface Side {
  key: Hex;
  address: Address;
  enc: EncryptionKeyPair;
}
export const sideOf = (label: string): Side => {
  const key = derive(`${label}/sign`);
  return { key, address: privateKeyToAccount(key).address.toLowerCase() as Address, enc: encryptionKeyPairFromSecretKey(hexToBytes(derive(`${label}/enc`))) };
};
export const BUYER = sideOf('buyer');
export const SELLER = sideOf('seller');
export const JUDGE = sideOf('judge');
export const STRANGER = sideOf('stranger');
export const NOW = Date.parse('2026-12-11T12:00:00Z');
export const bytes = (s: string) => new TextEncoder().encode(s);

export const RUBRIC: AcceptanceSpec = {
  deterministicChecks: [{ id: 'SECRET-CHECK-NAME'.toLowerCase(), type: 'hidden_characters_max', required: true, max: { total: 0 } }],
  rubric: { criteria: [{ id: 'secret-criterion', description: 'SECRET-CRITERION: each finding has steps', weight: 100, anchors: { '0': 'none', '2': 'some', '4': 'all' } }], passThreshold: 300 },
  salt: derive('salt-a'),
} as AcceptanceSpec;

export function counted(inner: JudgeProvider = markedFake(markerFake())): { provider: JudgeProvider; calls: () => number; seen: string[] } {
  let n = 0;
  const seen: string[] = [];
  return { calls: () => n, seen, provider: { complete: (r) => (n++, seen.push(`${r.judgeId}\n${r.user}`), inner.complete(r)) } };
}

export function deskOf(over: Partial<VerdictDeskConfig> = {}): VerdictDesk {
  return new VerdictDesk({
    address: JUDGE.address, name: 'Judge', signingKey: JUDGE.key, encryptionSecretKey: JUDGE.enc.secretKey, seedSecret: derive('seed-secret'),
    policy: defaultPolicy('judge/p1'), registry: placeholderRegistry(), provider: markedFake(markerFake()), store: memoryVerdictStore(), now: () => NOW, ...over,
  });
}

export function termsFor(desk: VerdictDesk, over: Partial<VerdictTerms> = {}): VerdictTerms {
  const o = desk.offer();
  return {
    buyer: BUYER.address, seller: SELLER.address, adjudicator: o.adjudicator, policyHash: o.policyHash, registryHash: o.registryHash, attempts: 3, workBy: plusSeconds(wholeSecond(NOW), 3600),
    buyerEncryptionPublicKey: encodePublicKey(BUYER.enc.publicKey), sellerEncryptionPublicKey: encodePublicKey(SELLER.enc.publicKey), nonce: derive('nonce'),
    deliverable: { kind: 'document', description: 'SECRET-WORK: review the app', format: 'text/markdown', salt: derive('salt-d') }, acceptance: RUBRIC, ...over,
  };
}

export async function signedTerms(desk: VerdictDesk, terms: VerdictTerms, keys: { buyer?: Hex; seller?: Hex } = {}): Promise<VerdictPost> {
  return { terms: await sealVerdictTerms(terms, desk.offer().encryptionPublicKey), signatures: { buyer: await signVerdictTerms(keys.buyer ?? BUYER.key, terms), seller: await signVerdictTerms(keys.seller ?? SELLER.key, terms) } };
}

export const withWork = async (post: VerdictPost, terms: VerdictTerms, acceptance: VerdictAcceptance, work: string, sellerKey: Hex = SELLER.key): Promise<VerdictPost> => ({
  ...post, work: await sealVerdictWork({ sellerKey, terms, acceptance, work: bytes(work), mime: terms.deliverable.format }),
});

export const tokenOf = async (side: Side, termsId: Hex32, expiresAt = plusSeconds(wholeSecond(NOW), 600)) => verdictReadHeader(await signVerdictRead(side.key, { viewer: side.address, termsId, expiresAt }));

export async function accepted(desk: VerdictDesk, over: Partial<VerdictTerms> = {}) {
  const terms = termsFor(desk, over);
  const post = await signedTerms(desk, terms);
  const r = await desk.post(post);
  if (!r.ok) throw new Error(r.error.detail);
  return { terms, post, id: verdictTermsId(terms), acceptance: r.value.acceptance };
}

export async function judged(desk: VerdictDesk, a: Awaited<ReturnType<typeof accepted>>, work: string) {
  const r = await desk.post(await withWork(a.post, a.terms, a.acceptance, work));
  if (!r.ok) throw new Error(`${r.error.type}: ${r.error.detail}`);
  await desk.idle();
  const v = await desk.read(await tokenOf(BUYER, a.id), a.id);
  if (!v.ok) throw new Error(v.error.detail);
  return { state: r.value.state, view: v.value };
}
