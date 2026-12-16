import { concat, hashTypedData, isAddressEqual, keccak256, recoverTypedDataAddress, stringToBytes, toBytes, toHex, type Hex } from 'viem';
import { signTypedData } from 'viem/accounts';
import { canonicalKeccak } from './canonical.js';
import { CONTENT_KEY_BYTES, ContentKey, seal } from './crypto/content.js';
import { decodePublicKey, wrapKey, wrapKeyForRecipients } from './crypto/envelope.js';
import { CryptoError } from './crypto/errors.js';
import { draw, systemRandom, type RandomSource } from './crypto/random.js';
import { bodyHashes } from './eip712.js';
import { openJudgmentNotes } from './notes.js';
import { parseRules, readRules, repeatedCheckId } from './parse.js';
import { encryptPart, openPart, partKey } from './private.js';
import { problem, type Problem } from './problem.js';
import { err, ok, type Result } from './result.js';
import { instant } from './timing.js';
import type { AcceptanceSpec, Address, AnyCommitmentTerms, Base64Url, Deliverable, EncryptedKey, Hex32, Judgment, JudgmentNotes, MimeType, PrivateTerms, Sha256, Signature, Timestamp } from './types.js';

export const SIGNED_VERDICT_DOMAIN = { name: 'Signed Verdict', version: '1' } as const;
export const SIGNED_VERDICT_FORMAT = 'signed-verdict-1';

const field = (name: string, type: string) => ({ name, type });
export const signedVerdictTypes = {
  VerdictTerms: [
    field('buyer', 'address'),
    field('seller', 'address'),
    field('adjudicator', 'address'),
    field('deliverableHash', 'bytes32'),
    field('acceptanceHash', 'bytes32'),
    field('policyHash', 'bytes32'),
    field('registryHash', 'bytes32'),
    field('attempts', 'uint8'),
    field('workBy', 'uint64'),
    field('buyerEncryptionPublicKey', 'string'),
    field('sellerEncryptionPublicKey', 'string'),
    field('nonce', 'bytes32'),
  ],
  VerdictAcceptance: [field('termsId', 'bytes32'), field('adjudicator', 'address'), field('seedCommitment', 'bytes32'), field('workEncryptionPublicKey', 'string'), field('panelSize', 'uint16'), field('minFamilies', 'uint16'), field('acceptedAt', 'uint64')],
  VerdictWork: [field('termsId', 'bytes32'), field('acceptanceId', 'bytes32'), field('seller', 'address'), field('workSha256', 'string'), field('mime', 'string')],
  Verdict: [
    field('termsId', 'bytes32'),
    field('acceptanceId', 'bytes32'),
    field('workId', 'bytes32'),
    field('adjudicator', 'address'),
    field('attempt', 'uint8'),
    field('attempts', 'uint8'),
    field('outcome', 'string'),
    field('seed', 'bytes32'),
    field('recordHash', 'bytes32'),
    field('decidedAt', 'uint64'),
  ],
  VerdictRead: [field('viewer', 'address'), field('termsId', 'bytes32'), field('expiresAt', 'uint64')],
};

interface VerdictTermsHead {
  buyer: Address;
  seller: Address;
  adjudicator: Address;
  policyHash: Hex32;
  registryHash: Hex32;
  attempts: number;
  workBy: Timestamp;
  buyerEncryptionPublicKey: Base64Url;
  sellerEncryptionPublicKey: Base64Url;
  nonce: Hex32;
}
export type VerdictTerms = VerdictTermsHead & { deliverable: Deliverable; acceptance: AcceptanceSpec };
export type VerdictTermsSealed = VerdictTermsHead & { privateTerms: PrivateTerms };
export type VerdictTermsHashed = VerdictTermsHead & { prunedTerms: { deliverableHash: Hex32; acceptanceHash: Hex32 } };
export type AnyVerdictTerms = VerdictTerms | VerdictTermsSealed | VerdictTermsHashed;

export interface VerdictSignatures {
  buyer: Signature;
  seller: Signature;
}
export interface VerdictAcceptance {
  termsId: Hex32;
  adjudicator: Address;
  seedCommitment: Hex32;
  workEncryptionPublicKey: Base64Url;
  panelSize: number;
  minFamilies: number;
  acceptedAt: Timestamp;
  signature: Signature;
}
export interface VerdictWork {
  termsId: Hex32;
  acceptanceId: Hex32;
  seller: Address;
  workSha256: Sha256;
  mime: MimeType;
  signature: Signature;
}
export type VerdictOutcome = 'accept' | 'reject' | 'inconclusive';
export type VerdictRecord = Pick<Judgment, 'intake' | 'deterministic' | 'screen' | 'panel' | 'aggregate' | 'notes'>;
export interface Verdict {
  termsId: Hex32;
  acceptanceId: Hex32;
  workId: Hex32;
  adjudicator: Address;
  attempt: number;
  attempts: number;
  outcome: VerdictOutcome;
  seed: Hex32;
  recordHash: Hex32;
  decidedAt: Timestamp;
  signature: Signature;
}
export interface VerdictRead {
  viewer: Address;
  termsId: Hex32;
  expiresAt: Timestamp;
  signature: Signature;
}
export interface SealedWork {
  message: VerdictWork;
  ciphertext: Base64Url;
  key: EncryptedKey;
}
export interface VerdictPost {
  terms: VerdictTermsSealed;
  signatures: VerdictSignatures;
  work?: SealedWork;
}
export interface DecidedWork {
  work: VerdictWork;
  verdict: Verdict;
  record: VerdictRecord;
}
export interface VerdictReceipt {
  termsId: Hex32;
  state: 'accepted' | 'judging' | 'decided';
  acceptance: VerdictAcceptance;
}
export interface VerdictView {
  termsId: Hex32;
  state: 'waiting_for_work' | 'judging' | 'ended';
  acceptance: VerdictAcceptance;
  attempts: number;
  attemptsUsed: number;
  verdicts: DecidedWork[];
  problem?: string;
}
export interface SignedVerdictFile extends DecidedWork {
  format: typeof SIGNED_VERDICT_FORMAT;
  terms: VerdictTerms | VerdictTermsHashed;
  signatures: VerdictSignatures;
  acceptance: VerdictAcceptance;
  notes?: JudgmentNotes;
}

type Unsigned<T> = Omit<T, 'signature'> & { signature?: unknown };
type TypeName = keyof typeof signedVerdictTypes;
type Encoded = Record<string, unknown>;

function seconds(ts: Timestamp): bigint {
  const ms = instant(ts);
  if (ms === undefined) throw new RangeError(`cannot encode timestamp ${ts}: need RFC 3339 in whole seconds`);
  return BigInt(ms / 1000);
}

const hashesOf = (t: AnyVerdictTerms) => bodyHashes(t as unknown as AnyCommitmentTerms);
const typed = (primaryType: TypeName, message: Encoded) => ({ domain: SIGNED_VERDICT_DOMAIN, types: signedVerdictTypes, primaryType, message }) as Parameters<typeof hashTypedData>[0];

const encodeTerms = (t: AnyVerdictTerms): Encoded => ({
  buyer: t.buyer,
  seller: t.seller,
  adjudicator: t.adjudicator,
  ...hashesOf(t),
  policyHash: t.policyHash,
  registryHash: t.registryHash,
  attempts: t.attempts,
  workBy: seconds(t.workBy),
  buyerEncryptionPublicKey: t.buyerEncryptionPublicKey,
  sellerEncryptionPublicKey: t.sellerEncryptionPublicKey,
  nonce: t.nonce,
});
const encodeAcceptance = (a: Unsigned<VerdictAcceptance>): Encoded => ({ termsId: a.termsId, adjudicator: a.adjudicator, seedCommitment: a.seedCommitment, workEncryptionPublicKey: a.workEncryptionPublicKey, panelSize: a.panelSize, minFamilies: a.minFamilies, acceptedAt: seconds(a.acceptedAt) });
const encodeWork = (w: Unsigned<VerdictWork>): Encoded => ({ termsId: w.termsId, acceptanceId: w.acceptanceId, seller: w.seller, workSha256: w.workSha256, mime: w.mime });
const encodeVerdict = (v: Unsigned<Verdict>): Encoded => ({
  termsId: v.termsId,
  acceptanceId: v.acceptanceId,
  workId: v.workId,
  adjudicator: v.adjudicator,
  attempt: v.attempt,
  attempts: v.attempts,
  outcome: v.outcome,
  seed: v.seed,
  recordHash: v.recordHash,
  decidedAt: seconds(v.decidedAt),
});
const encodeRead = (r: Unsigned<VerdictRead>): Encoded => ({ viewer: r.viewer, termsId: r.termsId, expiresAt: seconds(r.expiresAt) });

export const verdictTermsId = (t: AnyVerdictTerms): Hex32 => hashTypedData(typed('VerdictTerms', encodeTerms(t)));
export const verdictAcceptanceId = (a: Unsigned<VerdictAcceptance>): Hex32 => hashTypedData(typed('VerdictAcceptance', encodeAcceptance(a)));
export const verdictWorkId = (w: Unsigned<VerdictWork>): Hex32 => hashTypedData(typed('VerdictWork', encodeWork(w)));
export const verdictId = (v: Unsigned<Verdict>): Hex32 => hashTypedData(typed('Verdict', encodeVerdict(v)));
export const verdictRecordHash = (r: VerdictRecord): Hex32 => canonicalKeccak(r);

const sign = (key: Hex, primaryType: TypeName, message: Encoded): Promise<Signature> => signTypedData({ privateKey: key, ...typed(primaryType, message) } as Parameters<typeof signTypedData>[0]);

async function signedBy(primaryType: TypeName, encode: () => Encoded, signature: unknown, expected: Address): Promise<boolean> {
  if (typeof signature !== 'string' || !/^0x[0-9a-f]{130}$/.test(signature)) return false;
  try {
    return isAddressEqual(await recoverTypedDataAddress({ ...typed(primaryType, encode()), signature: signature as Hex } as Parameters<typeof recoverTypedDataAddress>[0]), expected);
  } catch {
    return false;
  }
}

async function namedAndSigned(named: Address, primaryType: TypeName, encode: () => Encoded, signature: unknown, expected: Address): Promise<boolean> {
  return named.toLowerCase() === expected.toLowerCase() && signedBy(primaryType, encode, signature, expected);
}

export const signVerdictTerms = (key: Hex, t: AnyVerdictTerms): Promise<Signature> => sign(key, 'VerdictTerms', encodeTerms(t));
export const signVerdictAcceptance = async (key: Hex, a: Omit<VerdictAcceptance, 'signature'>): Promise<VerdictAcceptance> => ({ ...a, signature: await sign(key, 'VerdictAcceptance', encodeAcceptance(a)) });
export const signVerdictWork = async (key: Hex, w: Omit<VerdictWork, 'signature'>): Promise<VerdictWork> => ({ ...w, signature: await sign(key, 'VerdictWork', encodeWork(w)) });
export const signVerdict = async (key: Hex, v: Omit<Verdict, 'signature'>): Promise<Verdict> => ({ ...v, signature: await sign(key, 'Verdict', encodeVerdict(v)) });
export const signVerdictRead = async (key: Hex, r: Omit<VerdictRead, 'signature'>): Promise<VerdictRead> => ({ ...r, signature: await sign(key, 'VerdictRead', encodeRead(r)) });

export const verifyVerdictTerms = (t: AnyVerdictTerms, signature: Signature, side: 'buyer' | 'seller'): Promise<boolean> => signedBy('VerdictTerms', () => encodeTerms(t), signature, t[side]);
export const verifyVerdictAcceptance = (a: VerdictAcceptance, adjudicator: Address): Promise<boolean> => namedAndSigned(a.adjudicator, 'VerdictAcceptance', () => encodeAcceptance(a), a.signature, adjudicator);
export const verifyVerdictWork = (w: VerdictWork, seller: Address): Promise<boolean> => namedAndSigned(w.seller, 'VerdictWork', () => encodeWork(w), w.signature, seller);
export const verifyVerdict = (v: Verdict, adjudicator: Address): Promise<boolean> => namedAndSigned(v.adjudicator, 'Verdict', () => encodeVerdict(v), v.signature, adjudicator);
export const verifyVerdictRead = (r: VerdictRead): Promise<boolean> => signedBy('VerdictRead', () => encodeRead(r), r.signature, r.viewer);

export function verdictSeedOf(base: Hex32, attempts: number, attempt: number): Hex32 {
  if (!Number.isInteger(attempts) || !Number.isInteger(attempt) || attempts < 1 || attempts > 255 || attempt < 0 || attempt > attempts) throw new RangeError(`no seed for attempt ${attempt} of ${attempts}`);
  let seed = base;
  for (let i = attempt; i < attempts; i++) seed = keccak256(seed);
  return seed;
}

export function seedOpensCommitment(seed: Hex32, attempt: number, commitment: Hex32): boolean {
  let h = seed;
  for (let i = 0; i < attempt; i++) h = keccak256(h);
  return h === commitment;
}

export const verdictOutcomeOf = (decision: Judgment['aggregate']['decision']): VerdictOutcome => (decision === 'accept' || decision === 'reject' ? decision : 'inconclusive');

export async function sealVerdictTerms(terms: VerdictTerms, adjudicatorKey: Base64Url, random: RandomSource = systemRandom): Promise<VerdictTermsSealed> {
  const id = verdictTermsId(terms);
  const { deliverable, acceptance, ...head } = terms;
  const hashes = hashesOf(terms);
  const readers = [
    { recipient: terms.buyer, publicKey: terms.buyerEncryptionPublicKey },
    { recipient: terms.seller, publicKey: terms.sellerEncryptionPublicKey },
    { recipient: terms.adjudicator, publicKey: adjudicatorKey },
  ];
  const part = async (name: 'deliverable' | 'acceptance', body: Deliverable | AcceptanceSpec, hash: Hex32) => {
    const key = ContentKey.fromBytes(draw(random, CONTENT_KEY_BYTES));
    return { hash, ciphertext: await encryptPart(body, id, name, key, random), envelopes: wrapKeyForRecipients(key, readers, { random }) };
  };
  return { ...head, privateTerms: { deliverable: await part('deliverable', deliverable, hashes.deliverableHash), acceptance: await part('acceptance', acceptance, hashes.acceptanceHash) } };
}

export async function openVerdictTerms(sealed: VerdictTermsSealed, recipient: Address, secretKey: Uint8Array): Promise<Result<VerdictTerms, Problem>> {
  const id = verdictTermsId(sealed);
  const { privateTerms, ...head } = sealed;
  const body = async (name: 'deliverable' | 'acceptance') => openPart(privateTerms[name], id, name, partKey(privateTerms[name], recipient, secretKey));
  try {
    return readVerdictTerms({ ...head, deliverable: await body('deliverable'), acceptance: await body('acceptance') });
  } catch (e) {
    return err(problem('invalid_terms', `the sealed terms do not open for ${recipient} to the hashes both sides signed (${e instanceof CryptoError ? e.code : 'unreadable'})`));
  }
}

export function hashedVerdictTerms(t: AnyVerdictTerms): VerdictTermsHashed {
  return {
    buyer: t.buyer,
    seller: t.seller,
    adjudicator: t.adjudicator,
    policyHash: t.policyHash,
    registryHash: t.registryHash,
    attempts: t.attempts,
    workBy: t.workBy,
    buyerEncryptionPublicKey: t.buyerEncryptionPublicKey,
    sellerEncryptionPublicKey: t.sellerEncryptionPublicKey,
    nonce: t.nonce,
    prunedTerms: hashesOf(t),
  };
}

export async function sealVerdictWork(o: { sellerKey: Hex; terms: AnyVerdictTerms; acceptance: VerdictAcceptance; work: Uint8Array; mime: MimeType; random?: RandomSource }): Promise<SealedWork> {
  const random = o.random ?? systemRandom;
  const sealed = await seal(o.work, { random });
  const message = await signVerdictWork(o.sellerKey, { termsId: verdictTermsId(o.terms), acceptanceId: verdictAcceptanceId(o.acceptance), seller: o.terms.seller, workSha256: sealed.plaintextSha256, mime: o.mime });
  return { message, ciphertext: Buffer.from(sealed.ciphertext).toString('base64url'), key: { recipient: o.terms.adjudicator, ...wrapKey(sealed.key, o.acceptance.workEncryptionPublicKey, { random }) } };
}

export const verdictNotesOf = (o: Pick<DecidedWork, 'verdict' | 'record'>, recipient: Address, secretKey: Uint8Array): Promise<JudgmentNotes | null> =>
  openJudgmentNotes({ ...verdictNotesRef(o.verdict), ...(o.record.notes ? { notes: o.record.notes } : {}) }, recipient, secretKey);

export const verdictNotesRef = (v: Pick<Verdict, 'termsId' | 'attempt' | 'adjudicator'>) => ({ commitmentId: v.termsId, role: 'primary' as const, attempt: v.attempt, adjudicator: v.adjudicator });

export const verdictSalt = (random: RandomSource = systemRandom): Hex32 => toHex(draw(random, 32));

export const verdictSeedBase = (seedSecret: Hex32, termsId: Hex32): Hex32 => keccak256(concat([toBytes(seedSecret), stringToBytes('holdback.signed-verdict-seed.v1'), toBytes(termsId)]));

const lc = (a: string) => a.toLowerCase();
export function verdictTermsRule(t: AnyVerdictTerms): string | undefined {
  if (new Set([t.buyer, t.seller, t.adjudicator].map(lc)).size !== 3) return 'buyer, seller and adjudicator must be three different addresses';
  const repeated = repeatedCheckId((t as Partial<VerdictTerms>).acceptance?.deterministicChecks);
  if (repeated !== undefined) return 'acceptance.deterministicChecks: two checks have the same id';
  for (const side of ['buyerEncryptionPublicKey', 'sellerEncryptionPublicKey'] as const) {
    try {
      wrapKey(ContentKey.fromBytes(new Uint8Array(32).fill(1)), decodePublicKey(t[side]));
    } catch {
      return `${side} is not a usable X25519 public key`;
    }
  }
  return undefined;
}

export const parseVerdictPost = parseRules<VerdictPost>('signed-verdict#post', 'signed verdict request', (p) => verdictTermsRule(p.terms));
export const readVerdictPost = readRules<VerdictPost>('signed-verdict#post', 'signed verdict request', (p) => verdictTermsRule(p.terms));
export const parseVerdictRead = parseRules<VerdictRead>('signed-verdict#read', 'read request');
export const parseVerdictTerms = parseRules<VerdictTerms>('signed-verdict#terms', 'verdict terms', verdictTermsRule);
export const readVerdictTerms = readRules<VerdictTerms>('signed-verdict#terms', 'verdict terms', verdictTermsRule);
export const parseVerdictReceipt = parseRules<VerdictReceipt>('signed-verdict#receipt', 'verdict receipt');
export const readVerdictReceipt = readRules<VerdictReceipt>('signed-verdict#receipt', 'verdict receipt');
export const parseVerdictView = parseRules<VerdictView>('signed-verdict#view', 'verdict view');
export const readVerdictView = readRules<VerdictView>('signed-verdict#view', 'verdict view');
export const parseSignedVerdict = parseRules<SignedVerdictFile>('signed-verdict', 'signed verdict', (f) => verdictTermsRule(f.terms));
export const readSignedVerdict = readRules<SignedVerdictFile>('signed-verdict', 'signed verdict', (f) => verdictTermsRule(f.terms));

export const VERDICT_READ_SCHEME = 'Signed-Verdict-Read';
export const verdictReadHeader = (r: VerdictRead): string => `${VERDICT_READ_SCHEME} ${Buffer.from(JSON.stringify(r), 'utf8').toString('base64url')}`;
export function parseVerdictReadHeader(header: string): VerdictRead | null {
  const m = /^Signed-Verdict-Read ([A-Za-z0-9_-]{1,4096})$/.exec(header);
  if (!m) return null;
  try {
    const r = parseVerdictRead(JSON.parse(Buffer.from(m[1]!, 'base64url').toString('utf8')));
    return r.ok ? r.value : null;
  } catch {
    return null;
  }
}

const fail = (detail: string) => err(problem('invalid_signature', detail));

export async function verifySignedVerdict(file: SignedVerdictFile, expected: { adjudicator?: Address } = {}): Promise<Result<true, Problem>> {
  const parsed = readSignedVerdict(file);
  if (!parsed.ok) return parsed;
  const { terms, signatures, acceptance, work, verdict, record, notes } = file;
  const { adjudicator } = terms;
  if (expected.adjudicator && !isAddressEqual(adjudicator, expected.adjudicator)) return fail(`the terms name adjudicator ${adjudicator}, not ${expected.adjudicator}`);
  const termsId = verdictTermsId(terms);
  for (const side of ['buyer', 'seller'] as const) if (!(await verifyVerdictTerms(terms, signatures[side], side))) return fail(`the ${side} did not sign these terms`);
  if (acceptance.termsId !== termsId) return fail('the acceptance is for other terms');
  if (!(await verifyVerdictAcceptance(acceptance, adjudicator))) return fail('the named adjudicator did not sign the acceptance');
  const acceptanceId = verdictAcceptanceId(acceptance);
  if (work.termsId !== termsId || work.acceptanceId !== acceptanceId) return fail('the work message answers another acceptance');
  if (!(await verifyVerdictWork(work, terms.seller))) return fail('the seller did not sign the work message');
  if (verdict.termsId !== termsId || verdict.acceptanceId !== acceptanceId || verdict.workId !== verdictWorkId(work)) return fail('the verdict is about other terms or other work');
  if (!(await verifyVerdict(verdict, adjudicator))) return fail('the named adjudicator did not sign this verdict');
  if (verdict.attempts !== terms.attempts || verdict.attempt > verdict.attempts) return fail('the verdict shows another number of attempts than the terms allow');
  if (verdict.recordHash !== verdictRecordHash(record)) return fail('the record was changed after the adjudicator signed the verdict');
  if (verdict.outcome !== verdictOutcomeOf(record.aggregate.decision)) return fail('the outcome is not the one in the record');
  if (record.panel.seed !== verdict.seed || record.panel.seedCommitment !== acceptance.seedCommitment || !seedOpensCommitment(verdict.seed, verdict.attempt, acceptance.seedCommitment)) return fail("the panel's seed is not the one the adjudicator fixed before the work");
  if (record.panel.policyHash !== terms.policyHash) return fail('the record names another policy than the terms');
  if (record.panel.ran && record.panel.members.length !== acceptance.panelSize) return fail('the record shows another number of judges than the adjudicator fixed before the work');
  if (record.intake.mime !== work.mime) return fail('the record names another format than the work message');
  if (notes && (!record.notes || canonicalKeccak(notes) !== record.notes.hash)) return fail('the opened notes are not the ones the record holds');
  return ok(true);
}
