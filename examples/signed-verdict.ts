import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { asReceived, PROBLEMS, problemType, takeIn, theirWords, withWords } from './answers.ts';
import {
  readVerdictReceipt,
  readVerdictView,
  sealVerdictTerms,
  sealVerdictWork,
  signVerdictRead,
  signVerdictTerms,
  verdictNotesOf,
  verdictReadHeader,
  verdictSalt,
  verdictTermsId,
  verifyVerdictAcceptance,
  wholeSecond,
  type AcceptanceSpec,
  type Address,
  type Deliverable,
  type Hex32,
  type SignedVerdictFile,
  type VerdictAcceptance,
  type VerdictPost,
  type VerdictReceipt,
  type VerdictTerms,
  type VerdictView,
} from '@holdback/core';
import { encodePublicKey, encryptionKeyPairFromSecretKey, generateEncryptionKeyPair } from '@holdback/core/crypto';
import { loadRegistry, type LoadedRegistry } from '@holdback/judgment';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

export interface Judge {
  adjudicator: Address;
  name: string;
  encryptionPublicKey: string;
  policyHash: Hex32;
  registryHash: Hex32;
  maxAttempts: number;
  maxWorkBytes: number;
  judges?: 'live' | 'scripted' | 'unavailable';
}

export class Side {
  readonly address: Address;
  readonly encryptionPublicKey: string;
  readonly secretKey: Uint8Array;
  readonly key: `0x${string}`;

  constructor(key: `0x${string}` = generatePrivateKey(), secretKey: Uint8Array = generateEncryptionKeyPair().secretKey) {
    this.key = key;
    this.address = privateKeyToAccount(key).address.toLowerCase() as Address;
    this.secretKey = secretKey;
    this.encryptionPublicKey = encodePublicKey(encryptionKeyPairFromSecretKey(secretKey).publicKey);
  }
}

export type Send = (path: string, init?: RequestInit) => Promise<Response>;
export const sendTo = (api: string): Send => (path, init) => fetch(`${api}${path}`, { ...init, signal: AbortSignal.timeout(30_000) });

export class Refused extends Error {
  readonly status: number;
  readonly type: string;

  constructor(status: number, type: string) {
    super(Object.hasOwn(PROBLEMS, type) ? PROBLEMS[type]! : 'the service gave no reason this tool knows');
    this.status = status;
    this.type = type;
  }
}

async function json(r: Response, route: string): Promise<unknown> {
  const body = (await r.json().catch(() => ({}))) as { type?: unknown; detail?: unknown };
  if (!r.ok) throw withWords(new Refused(r.status, problemType(body) ?? 'unknown type'), theirWords('The service', body.detail));
  return takeIn(route, body);
}

export async function judgeOf(send: Send): Promise<{ judge: Judge; now: number } | null> {
  const d = (await json(await send('/.well-known/holdback.json'), 'GET /.well-known/holdback.json')) as { signedVerdicts?: Judge; settlementTime: string };
  return d.signedVerdicts ? { judge: d.signedVerdicts, now: Date.parse(d.settlementTime) } : null;
}

export function draftTerms(o: { buyer: Side; seller: Pick<Side, 'address' | 'encryptionPublicKey'>; judge: Judge; now: number; attempts: number; minutes: number; deliverable: Deliverable; acceptance: AcceptanceSpec }): VerdictTerms {
  const { adjudicator, policyHash, registryHash } = o.judge;
  return {
    buyer: o.buyer.address,
    seller: o.seller.address,
    adjudicator,
    policyHash,
    registryHash,
    attempts: o.attempts,
    workBy: wholeSecond(o.now + o.minutes * 60_000),
    buyerEncryptionPublicKey: o.buyer.encryptionPublicKey,
    sellerEncryptionPublicKey: o.seller.encryptionPublicKey,
    nonce: verdictSalt(),
    deliverable: { ...o.deliverable, salt: verdictSalt() },
    acceptance: { ...o.acceptance, salt: verdictSalt() },
  };
}

export const signTermsAs = (side: Side, terms: VerdictTerms) => signVerdictTerms(side.key, terms);

export async function postTerms(send: Send, judge: Judge, terms: VerdictTerms, signatures: VerdictPost['signatures']): Promise<{ post: VerdictPost; acceptance: VerdictAcceptance }> {
  const post: VerdictPost = { terms: await sealVerdictTerms(terms, judge.encryptionPublicKey), signatures };
  const { acceptance } = await send1(send, post);
  if (acceptance.termsId !== verdictTermsId(terms) || !(await verifyVerdictAcceptance(acceptance, terms.adjudicator))) throw new Error('the acceptance is not signed by the adjudicator the terms name, for these terms');
  return { post, acceptance };
}

export async function postWork(send: Send, seller: Side, terms: VerdictTerms, accepted: { post: VerdictPost; acceptance: VerdictAcceptance }, work: Uint8Array): Promise<VerdictReceipt> {
  return send1(send, { ...accepted.post, work: await sealVerdictWork({ sellerKey: seller.key, terms, acceptance: accepted.acceptance, work, mime: terms.deliverable.format }) });
}

async function send1(send: Send, body: VerdictPost): Promise<VerdictReceipt> {
  const r = readVerdictReceipt(asReceived(await json(await send('/v1/verdicts', { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID() }, body: JSON.stringify(body) }), 'POST /v1/verdicts')));
  if (!r.ok) throw new Error(`the service's answer does not fit its schema: ${r.error.detail}`);
  return r.value;
}

export async function readVerdicts(send: Send, side: Side, termsId: Hex32, now: number): Promise<VerdictView> {
  const token = await signVerdictRead(side.key, { viewer: side.address, termsId, expiresAt: wholeSecond(now + 600_000) });
  const r = readVerdictView(asReceived(await json(await send(`/v1/verdicts/${termsId}`, { headers: { authorization: verdictReadHeader(token) } }), 'GET /v1/verdicts/{termsId}')));
  if (!r.ok) throw new Error(`the service's answer does not fit its schema: ${r.error.detail}`);
  return r.value;
}

export async function waitForVerdict(send: Send, side: Side, termsId: Hex32, workSha256: string, o: { clock: () => number; everyMs: number; forMs: number }): Promise<VerdictView> {
  for (const end = Date.now() + o.forMs; Date.now() < end; await new Promise((r) => setTimeout(r, o.everyMs))) {
    const view = await readVerdicts(send, side, termsId, o.clock());
    if (view.verdicts.some((v) => v.work.workSha256 === workSha256)) return view;
    if (view.state !== 'judging') throw new Error(view.problem ?? 'the service no longer has this work; send it again. No attempt was used');
  }
  throw new Error('no verdict came in time; the work may still be judged, so read it again later');
}

export async function fileFor(side: Side, terms: VerdictTerms, accepted: { post: VerdictPost; acceptance: VerdictAcceptance }, view: VerdictView, workSha256: string): Promise<SignedVerdictFile> {
  const decided = view.verdicts.find((v) => v.work.workSha256 === workSha256);
  if (!decided) throw new Error('there is no verdict for this work');
  const notes = await verdictNotesOf(decided, side.address, side.secretKey);
  return { format: 'signed-verdict-1', terms, signatures: accepted.post.signatures, acceptance: accepted.acceptance, ...decided, ...(notes ? { notes } : {}) };
}

const LISTS = ['judges.yaml', 'judges-live.yaml', 'judges-live-2.yaml'];
export function judgeLists(dir = new URL('../config/', import.meta.url.includes('/dist/') ? new URL('../', import.meta.url) : import.meta.url)): LoadedRegistry[] {
  return LISTS.flatMap((name) => {
    const judges: Array<Record<string, string>> = [];
    let version = 0;
    for (const line of readFileSync(new URL(name, dir), 'utf8').split('\n')) {
      const m = /^(\s*- |\s*)([A-Za-z]+):\s*([^\s#]+)\s*$/.exec(line);
      if (!m) continue;
      if (m[2] === 'version') version = Number(m[3]);
      else {
        if (m[1]!.includes('-')) judges.push({});
        judges.at(-1)![m[2]!] = m[3]!;
      }
    }
    const r = loadRegistry({ version, judges });
    return r.ok ? [r.value] : [];
  });
}

export { anchorIndex, checkDraw, judgedText, LINE_BREAK, OUTSIDE_FACTS_ADVICE, outsideFacts, preflightDelivery, validateRubric } from '@holdback/judgment';
export { canonicalKeccak, parseVerdictTerms, readSignedVerdict, readVerdictTerms, seedOpensCommitment, verdictAcceptanceId, verdictOutcomeOf, verdictRecordHash, verdictTermsId, verdictWorkId, verifySignedVerdict, verifyVerdict, verifyVerdictAcceptance, verifyVerdictTerms, verifyVerdictWork } from '@holdback/core';
export { sha256 } from '@holdback/core/crypto';
export type { AcceptanceSpec, SignedVerdictFile, VerdictTerms } from '@holdback/core';
