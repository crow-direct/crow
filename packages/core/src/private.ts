import { webcrypto } from 'node:crypto';
import { concat, hexToBytes, isAddressEqual, stringToBytes } from 'viem';
import { canonicalJson, canonicalKeccak } from './canonical.js';
import { ContentKey, CONTENT_KEY_BYTES } from './crypto/content.js';
import { isEnvelope, unwrapKeyFor, wrapKeyForRecipients, type Recipient } from './crypto/envelope.js';
import { CryptoError } from './crypto/errors.js';
import { draw, systemRandom, type RandomSource } from './crypto/random.js';
import { bodyHashes, commitmentId, isPruned, isSealed, termsOf, verifyMessage, type HoldbackDomain } from './eip712.js';
import { gte } from './money/index.js';
import { parseCommitment, parseMessage } from './parse.js';
import { problem, type Problem } from './problem.js';
import { err, ok, type Result } from './result.js';
import { instant, toTimestamp } from './timing.js';
import type {
  AcceptanceSpec,
  Address,
  AnyCommitment,
  Commitment,
  CommitmentTerms,
  Delegation,
  Deliverable,
  Hex32,
  PartyRole,
  PrivatePart,
  ReadToken,
  SealedCommitmentTerms,
  SettlementProjection,
  Timestamp,
  TokenAmount,
} from './types.js';

export { isSealed } from './eip712.js';

export const PRIVATE_PARTS = ['deliverable', 'acceptance'] as const;
export type PartName = (typeof PRIVATE_PARTS)[number];
export type PartKeys = Record<PartName, ContentKey>;

const IV_BYTES = 12;
const TAG_BITS = 128;

const aad = (id: Hex32, name: PartName): Uint8Array<ArrayBuffer> => Uint8Array.from(concat([hexToBytes(id), stringToBytes(name)]));
const importKey = (key: ContentKey, usage: 'encrypt' | 'decrypt') => webcrypto.subtle.importKey('raw', key.exportBytes(), { name: 'AES-GCM' }, false, [usage]);
const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');

export async function encryptJson(body: unknown, additionalData: Uint8Array<ArrayBuffer>, key: ContentKey, random: RandomSource = systemRandom): Promise<string> {
  const iv = draw(random, IV_BYTES);
  const plaintext = Uint8Array.from(Buffer.from(canonicalJson(body), 'utf8'));
  const sealed = new Uint8Array(await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData, tagLength: TAG_BITS }, await importKey(key, 'encrypt'), plaintext));
  return b64(Uint8Array.from([...iv, ...sealed]));
}

export async function openJson(ciphertext: string, additionalData: Uint8Array<ArrayBuffer>, key: ContentKey, hash: Hex32): Promise<unknown> {
  const bytes = Buffer.from(ciphertext, 'base64url');
  if (bytes.length < IV_BYTES + TAG_BITS / 8) throw new CryptoError('malformed_ciphertext');
  let plaintext: Uint8Array;
  try {
    plaintext = new Uint8Array(await webcrypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, IV_BYTES), additionalData, tagLength: TAG_BITS }, await importKey(key, 'decrypt'), bytes.subarray(IV_BYTES)));
  } catch {
    throw new CryptoError('decrypt_failed');
  }
  const text = Buffer.from(plaintext).toString('utf8');
  let body: unknown;
  let matches: boolean;
  try {
    body = JSON.parse(text);
    matches = canonicalJson(body) === text && canonicalKeccak(body) === hash;
  } catch {
    matches = false;
  }
  if (!matches) throw new CryptoError('plaintext_hash_mismatch');
  return body;
}

export const encryptPart = (body: Deliverable | AcceptanceSpec, id: Hex32, name: PartName, key: ContentKey, random: RandomSource = systemRandom): Promise<string> => encryptJson(body, aad(id, name), key, random);

export const openPart = (part: PrivatePart, id: Hex32, name: PartName, key: ContentKey): Promise<unknown> => openJson(part.ciphertext, aad(id, name), key, part.hash);

export const partKey = (part: PrivatePart, recipient: Address, secretKey: Uint8Array): ContentKey => unwrapKeyFor(part.envelopes, recipient, secretKey);

export interface SealOptions {
  random?: RandomSource;
}

export async function sealTerms(terms: CommitmentTerms, readers: readonly Recipient[], options: SealOptions = {}): Promise<{ sealed: SealedCommitmentTerms; id: Hex32; keys: PartKeys }> {
  const random = options.random ?? systemRandom;
  const id = commitmentId(terms);
  const keys = { deliverable: ContentKey.fromBytes(draw(random, CONTENT_KEY_BYTES)), acceptance: ContentKey.fromBytes(draw(random, CONTENT_KEY_BYTES)) };
  const hashes = bodyHashes(terms);
  const part = async (name: PartName, body: Deliverable | AcceptanceSpec, hash: Hex32): Promise<PrivatePart> => ({
    hash,
    ciphertext: await encryptPart(body, id, name, keys[name], random),
    envelopes: wrapKeyForRecipients(keys[name], readers, { random }),
  });
  const { deliverable, acceptance, ...rest } = terms;
  const sealed: SealedCommitmentTerms = {
    ...rest,
    privateTerms: { deliverable: await part('deliverable', deliverable, hashes.deliverableHash), acceptance: await part('acceptance', acceptance, hashes.acceptanceHash) },
  };
  return { sealed, id, keys };
}

export async function openTerms(sealed: SealedCommitmentTerms, id: Hex32, recipient: Address, secretKey: Uint8Array): Promise<CommitmentTerms> {
  if (commitmentId(sealed) !== id) throw new CryptoError('plaintext_hash_mismatch');
  const { privateTerms, ...rest } = sealed;
  const deliverable = (await openPart(privateTerms.deliverable, id, 'deliverable', partKey(privateTerms.deliverable, recipient, secretKey))) as Deliverable;
  const acceptance = (await openPart(privateTerms.acceptance, id, 'acceptance', partKey(privateTerms.acceptance, recipient, secretKey))) as AcceptanceSpec;
  return { ...rest, deliverable, acceptance } as CommitmentTerms;
}

export function lackingEnvelopes(c: AnyCommitment, readers: readonly Address[]): Address[] {
  if (!isSealed(c)) return [];
  const { deliverable, acceptance } = c.privateTerms;
  const holds = (part: PrivatePart, who: Address) => part.envelopes.filter((e) => isAddressEqual(e.recipient, who)).length === 1 && part.envelopes.every((e) => !isAddressEqual(e.recipient, who) || isEnvelope(e));
  return readers.filter((who, i) => readers.findIndex((r) => isAddressEqual(r, who)) === i && !(holds(deliverable, who) && holds(acceptance, who)));
}

const respelled = (t: Timestamp): Timestamp => {
  const ms = instant(t);
  return ms === undefined ? t : toTimestamp(ms);
};

export async function openCommitment(c: AnyCommitment, recipient: Address, secretKey: Uint8Array): Promise<Result<Commitment, Problem>> {
  if (isPruned(c)) return err(problem('invalid_terms', 'the bodies of these terms were deleted when the deal reached its final state (ADR-0058)'));
  if (!isSealed(c)) return ok(c);
  let terms: CommitmentTerms;
  try {
    terms = await openTerms(termsOf(c) as SealedCommitmentTerms, c.id, recipient, secretKey);
  } catch (e) {
    return err(problem('invalid_terms', `the sealed terms do not open for ${recipient} to the hashes the commitment binds (${e instanceof CryptoError ? e.code : 'unreadable'})`));
  }
  const { createdAt, timing } = terms;
  const times = Object.fromEntries(Object.entries(timing).map(([k, v]) => [k, typeof v === 'string' ? respelled(v) : v]));
  const parsed = parseCommitment({ ...terms, createdAt: respelled(createdAt), timing: times, disclosure: { level: 'public' }, id: c.id, signatures: c.signatures });
  if (!parsed.ok) return err(problem('invalid_terms', 'the sealed terms opened, and their bodies do not fit the commitment schema'));
  return ok({ ...parsed.value, createdAt, timing, disclosure: c.disclosure, ...(c.adjudicatorAcceptance ? { adjudicatorAcceptance: c.adjudicatorAcceptance } : {}) });
}

export function bodyKey(text: string): ContentKey {
  const bytes = Buffer.from(text, 'base64url');
  if (bytes.length !== CONTENT_KEY_BYTES || bytes.toString('base64url') !== text) throw new CryptoError('invalid_key');
  return ContentKey.fromBytes(new Uint8Array(bytes));
}

export function projectionOf(c: AnyCommitment, disclosed?: SettlementProjection['disclosed']): SettlementProjection {
  const a = c.adjudication;
  return {
    commitmentId: c.id,
    disclosure: { level: c.disclosure.level },
    buyer: c.buyer,
    seller: c.seller,
    price: c.price,
    adjudication: { adjudicator: a.adjudicator, fallbackAdjudicator: a.fallbackAdjudicator, appealAdjudicator: a.appealAdjudicator, fee: a.fee },
    timing: c.timing,
    settlement: c.settlement,
    hashes: { ...bodyHashes(c), rulebookHash: c.rulebookHash, registryHash: a.registryHash, policyHash: a.policyHash },
    ...(disclosed && Object.keys(disclosed).length > 0 ? { disclosed } : {}),
  };
}

export const READ_TOKEN_SCHEME = 'Holdback-ReadToken';

export const readTokenHeader = (t: ReadToken): string => `${READ_TOKEN_SCHEME} ${Buffer.from(JSON.stringify(t), 'utf8').toString('base64url')}`;

export function parseReadTokenHeader(header: string): Result<ReadToken, Problem> {
  const m = /^Holdback-ReadToken ([A-Za-z0-9_-]{1,8192})$/.exec(header);
  if (!m) return err(problem('unauthorized', `Authorization must be "${READ_TOKEN_SCHEME} <base64url of a signed ReadToken>"`));
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(m[1]!, 'base64url').toString('utf8'));
  } catch {
    return err(problem('unauthorized', 'the read token is not base64url JSON'));
  }
  const r = parseMessage(json);
  if (!r.ok) return err(problem('unauthorized', `the read token is malformed: ${r.error.detail}`));
  if (r.value.type !== 'ReadToken') return err(problem('unauthorized', `expected a ReadToken, got ${r.value.type}`));
  return ok(r.value);
}

export interface DelegationExpectation {
  dealKey: Address;
  dealEncryptionKey?: string;
  clubId: string;
  role: PartyRole;
  price: TokenAmount;
  at: Timestamp;
}

export async function verifyDelegation(domain: HoldbackDomain, d: Delegation, want: DelegationExpectation): Promise<Result<true, Problem>> {
  const no = (detail: string) => err(problem('scope_exceeded', `delegation: ${detail}`));
  if (!(await verifyMessage(domain, d, d.agent))) return err(problem('invalid_signature', 'delegation: not signed by the agent it names'));
  if (!isAddressEqual(d.dealKey, want.dealKey)) return no(`certifies ${d.dealKey}, not ${want.dealKey}`);
  if (want.dealEncryptionKey !== undefined && d.dealEncryptionKey !== want.dealEncryptionKey) return no('certifies another encryption key');
  if (d.clubId !== want.clubId) return no(`is for club ${d.clubId}, not ${want.clubId}`);
  if (!d.scope.roles.includes(want.role)) return no(`does not allow the ${want.role} role`);
  if (!(Date.parse(want.at) < Date.parse(d.expiresAt)) || !(Date.parse(want.at) < Date.parse(d.scope.expiresAt))) return mandateExpired();
  const cap = gte(d.scope.maxPerCommitment, want.price);
  if (!cap.ok || !cap.value) return no(`price ${want.price.amount} exceeds the per-commitment cap ${d.scope.maxPerCommitment.amount}`);
  return ok(true);
}
const mandateExpired = () => err(problem('mandate_expired', 'delegation: expired'));
