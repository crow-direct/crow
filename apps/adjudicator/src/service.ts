import {
  ZERO_SEED,
  canonicalKeccak,
  commitmentId,
  dealSecretBytes,
  deliveryHash,
  makeDealSecret,
  err,
  encryptJson,
  hidesBodies,
  isSealed,
  lackingEnvelopes,
  ok,
  openCommitment,
  openJson,
  problem,
  sealJudgment,
  signDealKey,
  signMessage,
  termsOf,
  verifyDealKey,
  verifyMessage,
  wholeSecond,
  type AcceptanceSpec,
  type AdjudicatorAcceptance,
  type AdjudicatorPolicy,
  type AdjudicatorRegistration,
  type Address,
  type DealKey,
  type DealSecret,
  type Decision, type DeterministicCheck,
  type DecisionOutcome,
  type EncryptedKey,
  type Hex32,
  type HoldbackDomain,
  type Judgment,
  type Problem,
  type Result,
  type SealedKey,
  type Sha256,
  type Timestamp,
  type TokenAmount,
} from '@holdback/core';
import { buyerKeyProblem, sealForBuyer, CONTENT_KEY_BYTES, ContentKey, decodePublicKey, encodePublicKey, encryptionKeyPairFromSecretKey, open as openContent, systemRandom, unwrapKey, wrapKey, wrapKeyForRecipients, type RandomSource, type Recipient } from '@holdback/core/crypto';
import { CHECK_TYPES, describeUnavailable, FILES_TIME, filesChecks, filesProblem, filesWindowSec, FilesFetch, type FilesResult, intake, loadReferences, panelPlan, referenceLookups, runPipeline, stageOne, type IntakeErrorCode, type Intaken, type JudgeProvider, type JudgmentDraft, type LoadedRegistry, type PolicyImpl } from '@holdback/judgment';
import { concat, keccak256, stringToBytes, toBytes, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { quicknetValue } from './drand.js';
import { holdUntil } from './hold.js';
import { checkPolicyBinding, KEPT_POLICIES, roleNumbers, policyHashOf, registryMarkProblem, withdrawnProblem, type KeptPolicies } from './policy.js';
import { panelSeed, roundFor } from './randomness.js';
import { FileLane, missIsFinal, missIsReturned, type FetchStarts, type FilesState } from './file-lane.js';
import type { AdjudicatorSettlement, DecisionTask } from './settlement-port.js';

export const DEFAULT_APPEAL_LIMITS: AppealLimits = { maxAppealDecideSec: 7 * 86_400 };

export interface AppealLimits {
  maxAppealDecideSec: number;
}

export const DEFAULT_STORE_READ_TIMEOUT_MS = 10_000;
export const DEFAULT_CURE_MARGIN_SEC = 60;
export const LOST_KEY = 'lost the key';
export const STORE_READ_RETIRE_LIMITS = 30;
export const PASS_WAIT_LIMITS = 2;
const fastReadMs = (limit: number) => Math.min(1_000, limit / 10);
const MAX_TIMER_MS = 2_147_483_647;

export class StoreReadTimeout extends Error {
  override readonly name = 'StoreReadTimeout';
  constructor(
    readonly what: string,
    readonly ms: number,
  ) {
    super(`${what} did not answer within ${ms} ms`);
  }
}

export interface AdjudicatorConfig {
  address: Address;
  name: string;
  signingKey: Hex;
  encryptionSecretKey: Uint8Array;
  seedSecret: Hex32;
  policy: AdjudicatorPolicy;
  registry: LoadedRegistry;
  registryUri: string;
  keptRegistries?: ReadonlyArray<KeptRegistry>;
  kept?: KeptPolicies;
  fee: { min: TokenAmount };
  domain: HoldbackDomain;
  provider: JudgeProvider;
  settlement: AdjudicatorSettlement;
  files?: {
    sellers: readonly Address[];
    maxOpenPerSeller?: number;
    readTimeoutMs?: number;
    bytesPerSec?: number;
    pieceMs?: number;
    starts?: FetchStarts;
    background?: (work: Promise<void>) => void;
  };
  affiliations?: string[];
  offerGate?: (c: DecisionTask['commitment']) => Promise<Problem | null>;
  acceptLimit?: {
    check(c: DecisionTask['commitment']): Promise<Problem | null>;
    take(c: DecisionTask['commitment']): Promise<Problem | null>;
    giveBack(c: DecisionTask['commitment']): Promise<void>;
  };
  judgeGate?: (task: DecisionTask, size: number) => Promise<Problem | null>;
  trustedAdjudicators?: readonly Address[];
  appealLimits?: AppealLimits;
  storeReadTimeoutMs?: number;
  cureMarginSec?: number;
  judgedStore?: JudgedStore;
  random?: RandomSource;
  dealKeys?: DealKeyStore;
  lastRestore?: () => Timestamp | undefined;
}

export interface DealKeyStore {
  get(commitmentId: Hex32): Promise<DealSecret | null | undefined>;
  put(commitmentId: Hex32, secret: DealSecret): Promise<void>;
}

export interface KeptJudgment {
  record: Judgment;
  outcome: DecisionOutcome | null;
  published: boolean;
}

interface Draft {
  draft: JudgmentDraft;
  deliveryHash: Hex32;
  seed: Hex32;
}

export type KeptDraft = ({ kind: 'draft' } & Draft) | { kind: 'draft-sealed'; hash: Hex32; ciphertext: string; key: SealedKey };

export interface JudgedStore {
  get(key: string): Promise<KeptJudgment | KeptDraft | null | undefined>;
  put(key: string, value: KeptJudgment | KeptDraft): Promise<void>;
}

export interface KeptRegistry {
  registry: LoadedRegistry;
  uri: string;
  provider: JudgeProvider;
}

export interface RunReport {
  accepted: Hex32[];
  declined: Array<{ commitmentId: Hex32; reason: string }>;
  triggered: Hex32[];
  keyed: Hex32[];
  decided: Array<{ commitmentId: Hex32; role: DecisionTask['role']; outcome: DecisionOutcome }>;
  undecided: Hex32[];
  held: Array<{ commitmentId: Hex32; role: DecisionTask['role']; until: Timestamp }>;
  cured: Array<{ commitmentId: Hex32; role: DecisionTask['role']; defect: Defect; until: Timestamp; detail: string }>;
  refused: Array<{ commitmentId: Hex32; problem: Problem }>;
  unavailable: Array<{ step: 'offers' | 'takeovers' | 'tasks' | 'deal keys'; problem: Problem }>;
}

export type Defect = 'envelope' | 'ciphertext_missing' | 'file_missing' | 'ciphertext_hash' | 'content_key' | 'plaintext_hash' | 'buyer_key' | 'check';

export type DeliveryFault = { code: IntakeErrorCode | 'no_envelope' | 'ciphertext_not_found' | 'file_piece_missing' | 'buyer_key_mismatch' | 'required_check_failed'; detail: string; intake?: Judgment['intake'] };

type Cure = { defect: Defect; until: Timestamp; detail: string };

type Outcome = { decision: Decision; record: Judgment } | { decision: null; record: Judgment; heldUntil?: Timestamp; cure?: Cure };

interface Preflight {
  policy: AdjudicatorPolicy;
  impl: PolicyImpl;
  judges: KeptRegistry;
  envelope?: EncryptedKey;
  seed: Hex32;
  beacon?: NonNullable<Decision['beacon']>;
  buyerKey: Uint8Array;
  appealKey?: Uint8Array;
}

interface Judged {
  record: Judgment;
  outcome: DecisionOutcome | null;
  contentKey?: ContentKey;
  published: boolean;
  kept?: boolean;
}

export function recordHashOf(record: Omit<Judgment, 'recordHash' | 'signature'> & Partial<Judgment>): Hex32 {
  const body: Partial<Judgment> = { ...record };
  delete body.recordHash;
  delete body.signature;
  delete body.recordUri;
  return canonicalKeccak(body);
}

const DEFAULT_FILE_READ_TIMEOUT_MS = 10_000;
const DEFAULT_OPEN_FILE_DEALS = 4;

const ZERO_SCORE_REASON = (code: string) => `intake refused the delivery: ${code}`;

const DEFECTS: Partial<Record<DeliveryFault['code'], Defect>> = {
  no_envelope: 'envelope',
  no_key_for_recipient: 'envelope',
  key_unwrap_failed: 'envelope',
  ciphertext_not_found: 'ciphertext_missing',
  file_piece_missing: 'file_missing',
  ciphertext_hash_mismatch: 'ciphertext_hash',
  decrypt_failed: 'content_key',
  plaintext_hash_mismatch: 'plaintext_hash',
  buyer_key_mismatch: 'buyer_key',
};

export function defectOf(code: DeliveryFault['code']): Defect | null {
  return DEFECTS[code] ?? null;
}

const UNREPLACEABLE = 'A posted delivery cannot be replaced until settlement applies cure (ADR-0062), so the seller cannot fix this one yet';
const CURE_FIX: Record<Defect, string> = {
  envelope: UNREPLACEABLE,
  ciphertext_missing: "The seller may cure it by uploading the ciphertext the delivery names to this adjudicator's store",
  file_missing: 'The seller may cure it by uploading every piece its file list names to a store the terms name',
  ciphertext_hash: "Where the store serves other bytes under the signed location, the seller may cure it by making the store serve the bytes whose SHA-256 the delivery signed; a location that names other bytes cannot be replaced until settlement applies cure (ADR-0062)",
  content_key: UNREPLACEABLE,
  plaintext_hash: UNREPLACEABLE,
  buyer_key: "The seller may cure it by delivering again with the content key sealed to the buyer as hold.md 8.3 derives it, and that key's hash in buyerSealedKeyHash",
  check: 'The seller may cure it by delivering work that passes the required check before deliverBy',
};

function failedRequiredChecks(d: Pick<JudgmentDraft, 'deterministic' | 'panel' | 'aggregate'>): string[] {
  if (d.panel.ran || d.aggregate.decision !== 'reject') return [];
  return d.deterministic.filter((c) => c.required && !c.passed).map((c) => c.checkId);
}

function appealPass(fault: DeliveryFault): Problem {
  return problem('adjudicator_unavailable', `the appeal adjudicator cannot open the work with the key released to it (${fault.code}). The first decider already opened or refused this delivery, and an escalating adjudicator may have wrapped this key, so it is not taken as the seller's defect (adjudication.md 8.4). Not judged, nothing signed, retrying on each pass; if nothing changes, the appeal or escalation ends by the terms`);
}

export function storeSaysAbsent(e: unknown): boolean {
  if (!(e instanceof Error) || e.name !== 'StoreError') return false;
  const code = (e as { code?: unknown }).code;
  return code === 'not_found' || code === 'invalid_id';
}

const judgedKey = (t: Pick<DecisionTask, 'commitment' | 'role' | 'attempt'>) => `${t.commitment.id}|${t.role}|${t.attempt}`;

export class Adjudicator {
  readonly policy: AdjudicatorPolicy;
  readonly address: Address;
  readonly #cfg: AdjudicatorConfig;
  readonly #account;
  readonly #judged = new Map<string, Judged>();
  readonly #drafts = new Map<string, Draft>();
  readonly #cured = new Map<string, Judgment>();
  readonly #turns = new Map<string, Promise<unknown>>();
  readonly #port: AdjudicatorSettlement;
  readonly #limitMs: number;
  readonly #inflight = new Map<string, { promise: Promise<unknown>; startedAt: number }>();
  readonly #stalled = new Set<Hex32>();
  readonly #issuing = new Map<Hex32, Promise<DealKey>>();
  readonly #lane: FileLane | null;
  readonly #openFileDeals = new Map<Hex32, { seller: string; fundBy: number; until: number }>();

  #timeouts = 0;
  #passWaitLeft: number | null = null;

  constructor(cfg: AdjudicatorConfig) {
    this.#cfg = cfg;
    this.policy = cfg.policy;
    this.address = cfg.address.toLowerCase() as Address;
    this.#account = privateKeyToAccount(cfg.signingKey);
    if (this.#account.address.toLowerCase() !== this.address) throw new Error('signing key does not match the adjudicator address');
    const limit = cfg.storeReadTimeoutMs ?? DEFAULT_STORE_READ_TIMEOUT_MS;
    if (typeof limit !== 'number' || !(limit > 0)) throw new Error(`storeReadTimeoutMs must be a positive number of milliseconds; it is ${String(limit)}`);
    this.#limitMs = limit;
    const margin = cfg.cureMarginSec ?? DEFAULT_CURE_MARGIN_SEC;
    if (!Number.isSafeInteger(margin) || margin < 0) throw new Error(`cureMarginSec must be a whole number of seconds, 0 or more; it is ${String(margin)}`);
    const p = cfg.settlement;
    const ct = (uri: string) => `the store read of ${/(sha256:[0-9a-f]{64})$/.exec(uri)?.[1] ?? 'a ciphertext'}`;
    this.#port = {
      get appliesCure() {
        return p.appliesCure ?? false;
      },
      now: () => p.now(),
      randomness: (c) => p.randomness(c),
      offers: (a) => this.#read('the offer list', () => p.offers(a)),
      tasks: (a) => this.#read('the task list', () => p.tasks(a)),
      takeoversDue: (a) => this.#read('the takeover list', () => p.takeoversDue(a)),
      ciphertext: (uri) => this.#read(ct(uri), () => p.ciphertext(uri), `ciphertext|${uri}`),
      ...(p.file ? { file: (url, options) => p.file!(url, options) } : {}),
      ...(p.stage ? { stage: (id: Hex32) => p.stage!(id) } : {}),
      registration: (a) => this.#read('the registration read', () => p.registration(a), `registration|${a.toLowerCase()}`),
      ...(p.policy ? { policy: (h: Hex32) => this.#read('the policy read', () => p.policy!(h), `policy|${h}`) } : {}),
      ...(p.signerCheck
        ? {
            signerCheck: () => {
              const check = p.signerCheck!();
              return (digest, signature, signer) => this.#read('the signature read', () => check(digest, signature, signer));
            },
          }
        : {}),
      triggerFallback: (id) => p.triggerFallback(id),
      publishRecord: (r) => p.publishRecord(r),
      submit: (m) => p.submit(m),
      ...(p.dealKeysDue ? { dealKeysDue: (a: Hex32) => this.#read('the deal key list', () => p.dealKeysDue!(a)) } : {}),
      ...(p.dealKey ? { dealKey: (id: Hex32, a: Address) => this.#read('the deal key read', () => p.dealKey!(id, a), `dealkey|${id}|${a.toLowerCase()}`) } : {}),
      ...(p.publishDealKey ? { publishDealKey: (k: DealKey) => p.publishDealKey!(k) } : {}),
    };
    const { file } = this.#port;
    const { files } = cfg;
    this.#lane = file && files && files.sellers.length > 0 ? new FileLane({ read: file, readTimeoutMs: files.readTimeoutMs ?? DEFAULT_FILE_READ_TIMEOUT_MS, now: () => Date.parse(p.now()), ...(files.starts ? { starts: files.starts } : {}), ...(files.background ? { background: files.background } : {}) }) : null;
  }

  async #read<T>(what: string, start: () => Promise<T>, key?: string): Promise<T> {
    const ms = this.#limitMs;
    if (!Number.isFinite(ms) || ms > MAX_TIMER_MS) return start();
    const now = Date.now();
    let entry = key === undefined ? undefined : this.#inflight.get(key);
    if (entry && now - entry.startedAt > ms * STORE_READ_RETIRE_LIMITS) {
      this.#inflight.delete(key!);
      entry = undefined;
    }
    if (!entry) {
      const made = { promise: Promise.resolve().then(start) as Promise<unknown>, startedAt: now };
      if (key !== undefined) {
        this.#inflight.set(key, made);
        const drop = () => void (this.#inflight.get(key) === made && this.#inflight.delete(key));
        made.promise.then(drop, drop);
      }
      entry = made;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const full = Math.max(0, entry.startedAt + ms - now);
    const wait = this.#passWaitLeft !== null && this.#passWaitLeft <= 0 ? Math.min(full, fastReadMs(ms)) : full;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        if (wait === full) this.#timeouts++;
        if (this.#passWaitLeft !== null) this.#passWaitLeft -= wait;
        reject(new StoreReadTimeout(what, ms));
      }, wait);
    });
    try {
      return (await Promise.race([entry.promise, late])) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  async #unit(id: Hex32, run: () => Promise<void>, seen?: Set<Hex32>): Promise<void> {
    seen?.add(id);
    const before = this.#timeouts;
    try {
      await run();
    } finally {
      if (this.#timeouts > before) this.#stalled.add(id);
      else this.#stalled.delete(id);
    }
  }

  #ordered<T>(items: readonly T[], id: (x: T) => Hex32): T[] {
    return [...items].sort((x, y) => Number(this.#stalled.has(id(x))) - Number(this.#stalled.has(id(y))));
  }

  async #list<T>(step: RunReport['unavailable'][number]['step'], report: RunReport, read: () => Promise<T[]>): Promise<T[]> {
    try {
      return await read();
    } catch (e) {
      if (!(e instanceof StoreReadTimeout)) throw e;
      report.unavailable.push({ step, problem: passProblem(`the ${step} step`, e) });
      return [];
    }
  }

  registration(): Omit<AdjudicatorRegistration, 'pool' | 'poolTermsHash' | 'status'> {
    return {
      address: this.address,
      name: this.#cfg.name,
      encryptionPublicKey: encodePublicKey(encryptionKeyPairFromSecretKey(this.#cfg.encryptionSecretKey).publicKey),
      affiliations: this.#cfg.affiliations ?? [],
      policy: this.policy,
      registry: { hash: this.#cfg.registry.hash, uri: this.#cfg.registryUri },
      policyHash: policyHashOf(this.policy),
      checkKinds: [...CHECK_TYPES].filter((k) => this.#runs(k)),
      fee: this.#cfg.fee,
    };
  }

  quote(): TokenAmount {
    return this.#cfg.fee.min;
  }

  seedFor(commitmentId: Hex32): Hex32 {
    return keccak256(concat([toBytes(this.#cfg.seedSecret), stringToBytes('holdback.primary-seed.v1'), toBytes(commitmentId)]));
  }

  forget(commitmentId: Hex32): number {
    const prefix = `${commitmentId.toLowerCase()}|`;
    let dropped = 0;
    for (const map of [this.#judged, this.#drafts, this.#cured] as Map<string, unknown>[]) {
      for (const key of [...map.keys()]) if (key.toLowerCase().startsWith(prefix) && map.delete(key)) dropped++;
    }
    this.#stalled.delete(commitmentId);
    this.#lane?.drop(commitmentId);
    this.#openFileDeals.delete(commitmentId);
    return dropped;
  }

  filesDueIn(): number | null {
    return this.#lane?.dueIn() ?? null;
  }

  async filesIdle(): Promise<void> {
    await this.#lane?.idle();
  }

  async runOnce(): Promise<RunReport> {
    this.#passWaitLeft = PASS_WAIT_LIMITS * this.#limitMs;
    this.#lane?.prune();
    const now = Date.now();
    for (const [k, e] of this.#inflight) if (now - e.startedAt > this.#limitMs * STORE_READ_RETIRE_LIMITS) this.#inflight.delete(k);
    const seen = new Set<Hex32>();
    try {
      return await this.#pass(seen);
    } finally {
      this.#passWaitLeft = null;
      for (const id of this.#stalled) if (!seen.has(id)) this.#stalled.delete(id);
    }
  }

  async #pass(seen: Set<Hex32>): Promise<RunReport> {
    const port = this.#port;
    const report: RunReport = { accepted: [], declined: [], triggered: [], keyed: [], decided: [], undecided: [], held: [], cured: [], refused: [], unavailable: [] };
    const takeovers = await this.#list('takeovers', report, () => port.takeoversDue(this.address));
    for (const c of this.#ordered(takeovers, (x) => x.id)) {
      await this.#unit(c.id, async () => {
        try {
          const declined =
            this.#termsMismatch(c) ?? this.#turnProblem(c, 'fallback', { consented: c.adjudication.adjudicator.toLowerCase() === this.address }) ?? (await this.#runnableOpened(c, 'fallback'));
          if (declined) report.refused.push({ commitmentId: c.id, problem: declined });
          else if ((await port.triggerFallback(c.id)).ok) report.triggered.push(c.id);
        } catch (e) {
          report.refused.push({ commitmentId: c.id, problem: passProblem('the takeover', e) });
        }
      }, seen);
    }
    const unavailable = report.unavailable.length;
    const tasks = await this.#list('tasks', report, () => port.tasks(this.address));
    if (report.unavailable.length === unavailable) {
      const listed = new Set(tasks.map((t) => judgedKey(t)));
      for (const k of this.#drafts.keys()) if (!listed.has(k)) this.#drafts.delete(k);
      this.#lane?.keep(new Set(tasks.map((t) => t.commitment.id.toLowerCase())));
    }
    for (const task of this.#ordered(tasks, (t) => t.commitment.id)) {
      await this.#unit(task.commitment.id, async () => {
        try {
          await this.#runTask(task, report);
        } catch (e) {
          report.refused.push({ commitmentId: task.commitment.id, problem: passProblem(`the ${task.role} turn`, e) });
        }
      }, seen);
    }
    const offers = await this.#list('offers', report, () => port.offers(this.address));
    for (const offer of this.#ordered(offers, (o) => o.commitment.id)) {
      await this.#unit(offer.commitment.id, async () => {
        try {
          const r = await this.#accept(offer.commitment);
          if (r.ok) report.accepted.push(offer.commitment.id);
          else report.declined.push({ commitmentId: offer.commitment.id, reason: r.error.detail });
        } catch (e) {
          report.refused.push({ commitmentId: offer.commitment.id, problem: passProblem('the acceptance', e) });
        }
      }, seen);
    }
    const store = this.#cfg.dealKeys;
    if (store && port.dealKeysDue && port.publishDealKey) {
      const due = await this.#list('deal keys', report, () => port.dealKeysDue!(this.address));
      for (const c of due) {
        try {
          await this.#issueDealKey(c.id, store);
          report.keyed.push(c.id);
        } catch (e) {
          report.refused.push({ commitmentId: c.id, problem: passProblem('the deal key', e) });
        }
      }
    }
    return report;
  }

  #issueDealKey(id: Hex32, store: DealKeyStore): Promise<DealKey> {
    const running = this.#issuing.get(id);
    if (running) return running;
    const p = this.#makeDealKey(id, store).finally(() => this.#issuing.delete(id));
    this.#issuing.set(id, p);
    return p;
  }

  async #makeDealKey(id: Hex32, store: DealKeyStore): Promise<DealKey> {
    let secret = await this.#read('the deal key store', () => store.get(id));
    if (!secret) {
      secret = makeDealSecret(this.#cfg.random);
      await store.put(id, secret);
    }
    const key = await signDealKey(this.#cfg.signingKey, this.#cfg.domain, { commitmentId: id, adjudicator: this.address, encryptionPublicKey: secret.publicKey, issuedAt: wholeSecond(Date.parse(this.#port.now())) });
    await this.#port.publishDealKey!(key);
    return key;
  }

  async #dealSecret(id: Hex32): Promise<Uint8Array | null> {
    const store = this.#cfg.dealKeys;
    if (!store) return null;
    const s = await this.#read('the deal key store', () => store.get(id));
    return s ? dealSecretBytes(s) : null;
  }

  async #publishedDealKey(id: Hex32, adjudicator: Address): Promise<DealKey | null> {
    if (!this.#port.dealKey) return null;
    const k = await this.#port.dealKey(id, adjudicator);
    return k && (await verifyDealKey(this.#cfg.domain, k, { commitmentId: id, adjudicator })) ? k : null;
  }

  #unwrap(env: EncryptedKey, deal: Uint8Array | null): ContentKey {
    if (deal) {
      try {
        return unwrapKey(env, deal);
      } catch {
        return unwrapKey(env, this.#cfg.encryptionSecretKey);
      }
    }
    return unwrapKey(env, this.#cfg.encryptionSecretKey);
  }

  async #lostDealKey(id: Hex32, env: EncryptedKey, deliveredAt?: Timestamp, heldAt?: Timestamp): Promise<Result<Uint8Array | null, Problem>> {
    let deal: Uint8Array | null;
    try {
      deal = await this.#dealSecret(id);
    } catch (e) {
      return err(problem('adjudicator_unavailable', `${this.#cfg.name} could not read its deal key (${errorClass(e)}); not judged, retrying (no record)`));
    }
    const opens = (secretKey: Uint8Array): boolean => {
      try {
        unwrapKey(env, secretKey);
        return true;
      } catch {
        return false;
      }
    };
    if ((deal && opens(deal)) || opens(this.#cfg.encryptionSecretKey)) return ok(deal);
    let published: DealKey | null;
    try {
      published = await this.#publishedDealKey(id, this.address);
    } catch (e) {
      return err(problem('adjudicator_unavailable', `${this.#cfg.name} could not read the key it published for this deal (${errorClass(e)}); not judged, retrying (no record)`));
    }
    const held = deal ? encodePublicKey(encryptionKeyPairFromSecretKey(deal).publicKey) : null;
    if (published && held !== published.encryptionPublicKey) {
      return err(problem('adjudicator_unavailable', `${LOST_KEY}: ${this.#cfg.name} published a key for this deal and no longer holds its secret, so it cannot open the delivery; it does not judge, and its turn passes by the terms (ADR-0059)`));
    }
    const restoredAt = this.#cfg.lastRestore?.();
    const remade = !!published && !!restoredAt && !!heldAt && Date.parse(heldAt) < Date.parse(restoredAt) && Date.parse(published.issuedAt) >= Date.parse(restoredAt);
    const sellersFault = !this.#cfg.dealKeys || (published !== null && !!deliveredAt && Date.parse(published.issuedAt) <= Date.parse(deliveredAt) && !remade);
    if (!sellersFault) {
      const why = remade
        ? `the key it holds for this deal was made at ${published!.issuedAt}, after Crow restored its records at ${restoredAt}, and the deal was funded before that, so the seller may have sealed to a key the restore lost`
        : published && deliveredAt ? `the key it holds for this deal was made at ${published.issuedAt}, after the delivery reached the settlement layer at ${deliveredAt}` : published ? 'it cannot tell when the delivery reached the settlement layer' : 'it holds no key it made for this deal before the delivery';
      return err(problem('adjudicator_unavailable', `${LOST_KEY}: ${this.#cfg.name} cannot open the delivery, and ${why}. So the seller may have sealed the work to a key this adjudicator has lost, and it signs nothing: no reject and no record. Its turn passes by the terms (ADR-0059)`));
    }
    return ok(deal);
  }

  async #runTask(task: DecisionTask, report: RunReport): Promise<void> {
    const r = await this.decideTask(task);
    if (!r.ok) {
      report.refused.push({ commitmentId: task.commitment.id, problem: r.error });
      return;
    }
    if (!r.value.decision && 'cure' in r.value && r.value.cure) {
      const { defect, until, detail } = r.value.cure;
      report.cured.push({ commitmentId: task.commitment.id, role: task.role, defect, until, detail });
      return;
    }
    if (!r.value.decision && 'heldUntil' in r.value && r.value.heldUntil) {
      report.held.push({ commitmentId: task.commitment.id, role: task.role, until: r.value.heldUntil });
      return;
    }
    if (!r.value.decision) {
      report.undecided.push(task.commitment.id);
      return;
    }
    const sent = await this.#port.submit(r.value.decision);
    if (sent.ok) {
      report.decided.push({ commitmentId: task.commitment.id, role: task.role, outcome: r.value.decision.outcome });
      this.#lane?.drop(task.commitment.id);
      if (r.value.decision.outcome !== 'cure') this.#openFileDeals.delete(task.commitment.id);
    } else report.refused.push({ commitmentId: task.commitment.id, problem: sent.error });
  }

  async #accept(offered: DecisionTask['commitment']): Promise<Result<AdjudicatorAcceptance, Problem>> {
    const { adjudication } = offered;
    if (adjudication.adjudicator.toLowerCase() !== this.address) return err(problem('not_your_turn', 'not the primary adjudicator'));
    const taken = await this.#openOffer(offered);
    if (!taken.ok) return taken;
    const c = taken.value;
    const limited = (await this.#cfg.acceptLimit?.take(c)) ?? null;
    if (limited) return err(limited);
    let submitted = false;
    try {
      const r = await this.#signAccept(c);
      submitted = r.ok;
      if (r.ok && filesChecks(c.acceptance.deterministicChecks).length > 0) this.#openFileDeals.set(c.id, { seller: c.seller.toLowerCase(), fundBy: Date.parse(c.timing.fundBy), until: Date.parse(c.timing.judgeBy) });
      return r;
    } finally {
      if (!submitted) await this.#cfg.acceptLimit?.giveBack(c);
    }
  }

  async #signAccept(c: DecisionTask['commitment']): Promise<Result<AdjudicatorAcceptance, Problem>> {
    const { adjudication } = c;
    const unsigned: Omit<AdjudicatorAcceptance, 'signature'> = {
      type: 'AdjudicatorAcceptance',
      commitmentId: c.id,
      adjudicator: this.address,
      seedCommitment: keccak256(this.seedFor(c.id)),
      policyHash: adjudication.policyHash,
      registryHash: adjudication.registryHash,
      fee: adjudication.fee,
      bondReserved: { token: c.price.token, amount: '0' } as TokenAmount,
      nonce: keccak256(concat([toBytes(c.id), stringToBytes('holdback.acceptance-nonce.v1')])),
      expiresAt: c.timing.offerExpiresAt,
    };
    const msg = { ...unsigned, signature: await signMessage(this.#cfg.signingKey, this.#cfg.domain, unsigned) };
    const sent = await this.#port.submit(msg);
    return sent.ok ? ok(msg) : err(sent.error);
  }

  #offerProblem(c: DecisionTask['commitment']): Problem | null {
    const { adjudication } = c;
    try {
      wrapKey(ContentKey.fromBytes(new Uint8Array(32).fill(1)), decodePublicKey(c.buyerEncryptionPublicKey));
    } catch {
      return problem('invalid_terms', `the buyer's encryption key in the terms does not decode as an X25519 public key, so an accept could never carry the buyer's key; ${this.#cfg.name} declines the offer (attack.take-with-bad-buyer-key)`);
    }
    for (const [role, who] of [['fallback', adjudication.fallbackAdjudicator], ['appeal', adjudication.appealAdjudicator]] as const) {
      const untrusted = this.#untrusted(role, who, 'offer');
      if (untrusted) return untrusted;
    }
    if (adjudication.policyHash !== policyHashOf(this.policy)) {
      return problem('policy_mismatch', `policy-hash-mismatch: the offer binds policy ${adjudication.policyHash}; as primary ${this.#cfg.name} accepts new deals only under its current policy ${policyHashOf(this.policy)}`);
    }
    if (adjudication.registryHash !== this.#cfg.registry.hash) {
      return problem('registry_mismatch', `the offer binds registry ${adjudication.registryHash}; as primary ${this.#cfg.name} accepts new deals only under its current registry ${this.#cfg.registry.hash}`);
    }
    const own = withdrawnProblem(this.policy, this.#kept) ?? registryMarkProblem(this.#cfg.registry.hash, this.#kept);
    if (own) return own;
    return this.#termsMismatch(c) ?? this.#windowsProblem(c) ?? this.#feeProblem(c) ?? this.#envelopeProblem(c);
  }

  #envelopeProblem(c: DecisionTask['commitment']): Problem | null {
    const { adjudicator, fallbackAdjudicator, appealAdjudicator } = c.adjudication;
    const lacking = lackingEnvelopes(c, [adjudicator, fallbackAdjudicator, appealAdjudicator]);
    if (!lacking.length) return null;
    return problem('invalid_terms', `the sealed terms carry no usable envelope for ${lacking.join(' and ')}: seal the deliverable and the acceptance once to each adjudicator the terms name, or the deal could not be judged if its turn came (ADR-0024 §5)`);
  }

  async #openOffer(c: DecisionTask['commitment']): Promise<Result<DecisionTask['commitment'], Problem>> {
    const visible = this.#offerProblem(c);
    if (visible) return err(visible);
    const opened = await this.#opened(c);
    if (!opened.ok) return opened;
    const declined = this.#checkKindProblem(opened.value) ?? (await this.#referenceProblem(opened.value)) ?? (await this.#cfg.offerGate?.(opened.value));
    return declined ? err(declined) : opened;
  }

  #opened(c: DecisionTask['commitment']): Promise<Result<DecisionTask['commitment'], Problem>> {
    return openCommitment(c, this.address, this.#cfg.encryptionSecretKey);
  }

  async filesNamed(c: DecisionTask['commitment']): Promise<Sha256[] | null> {
    const opened = await this.#opened(c);
    return opened.ok ? referenceLookups(opened.value.acceptance.deterministicChecks).map((r) => r.sha256) : null;
  }

  async takesFiles(c: DecisionTask['commitment']): Promise<boolean | null> {
    const opened = await this.#opened(c);
    return opened.ok ? filesChecks(opened.value.acceptance.deterministicChecks).length > 0 : null;
  }

  #runs(kind: DeterministicCheck['type']): boolean {
    return CHECK_TYPES.has(kind) && (kind !== 'files_present' || this.#lane !== null);
  }

  #fileDealOver(id: Hex32, pastFunding: boolean): boolean {
    const stage = this.#port.stage?.(id) ?? null;
    if (stage === null || stage === 'Held' || stage === 'Delivered') return false;
    return pastFunding || !(stage === 'Offered' || stage === 'AcceptedByAdjudicator' || stage === 'Agreed');
  }

  #filesTurnedAway(c: DecisionTask['commitment'], role: DecisionTask['role'] | 'offer'): string | undefined {
    const [check] = filesChecks(c.acceptance?.deterministicChecks ?? []);
    const { files } = this.#cfg;
    if (!check || !files) return undefined;
    const seller = c.seller.toLowerCase();
    if (!files.sellers.some((s) => s.toLowerCase() === seller)) return 'it takes files only from sellers it names, by the address that signs the deal, and this seller is not one. A per-deal key counts as its own address';
    if (role !== 'offer') return undefined;
    const needs = filesWindowSec(check.maxBytes, { bytesPerSec: files.bytesPerSec ?? FILES_TIME.bytesPerSec, pieceMs: files.pieceMs ?? FILES_TIME.pieceMs });
    const { deliverBy, judgeBy, fallbackBy } = c.timing;
    for (const [from, to, name] of [[deliverBy, judgeBy, 'between deliverBy and judgeBy'], [judgeBy, fallbackBy, 'between judgeBy and fallbackBy']] as const) {
      const window = (Date.parse(to) - Date.parse(from)) / 1000;
      if (needs > window) return `fetching up to ${check.maxBytes} bytes can take ${needs} s, and the terms leave ${window} s ${name}. Agree later deadlines or a smaller maxBytes`;
    }
    const now = Date.parse(this.#port.now());
    for (const [id, d] of this.#openFileDeals) if (now >= d.until || this.#fileDealOver(id, now >= d.fundBy)) this.#openFileDeals.delete(id);
    const open = [...this.#openFileDeals].filter(([id, d]) => d.seller === seller && id !== c.id).length;
    const most = files.maxOpenPerSeller ?? DEFAULT_OPEN_FILE_DEALS;
    return open >= most ? `this seller already has ${most} ${most === 1 ? 'deal' : 'deals'} with files open, the most it takes at once` : undefined;
  }

  #checkKindProblem(c: DecisionTask['commitment'], role: DecisionTask['role'] | 'offer' = 'offer'): Problem | null {
    const unrun = c.acceptance?.deterministicChecks?.find((k) => !this.#runs(k.type));
    if (!unrun) {
      const files = c.acceptance?.deterministicChecks ? filesProblem(c.acceptance) : undefined;
      const turned = files ?? this.#filesTurnedAway(c, role);
      return turned ? problem(files ? 'invalid_terms' : 'adjudicator_unavailable', hidesBodies(c) ? `${this.#cfg.name} cannot run a check in the sealed terms${files ? '' : '. It takes some checks only from sellers it names, by the address that signs the deal, so a per-deal key is declined, and only a few such deals at once with enough time to judge'}` : `${this.#cfg.name} cannot run the files check: ${turned}`) : null;
    }
    const base = hidesBodies(c) ? `${this.#cfg.name} does not run a check kind the sealed terms name` : `${this.#cfg.name} does not run the check kind ${unrun.type}, which check ${unrun.id} names`;
    if (role === 'offer') return problem('adjudicator_unavailable', `${base}, so it declines the offer; checkKinds on its adjudicator record lists the kinds it runs`);
    return problem('adjudicator_unavailable', `${base}, so as ${role} adjudicator it signs no decision; the deal passes to the next adjudicator or its default outcome, which returns the price and the fee`);
  }

  async declines(c: DecisionTask['commitment'], role: DecisionTask['role']): Promise<Problem | null> {
    if (role === 'primary') {
      const taken = await this.#openOffer(c);
      return taken.ok ? ((await this.#cfg.acceptLimit?.check(taken.value)) ?? null) : taken.error;
    }
    const consented = c.adjudication.adjudicator.toLowerCase() === this.address;
    return this.#termsMismatch(c) ?? this.#turnProblem(c, role, { consented, ahead: true }) ?? (await this.#runnable(c, role));
  }

  async cannotJudge(c: Pick<DecisionTask['commitment'], 'adjudication'> & Partial<Pick<DecisionTask['commitment'], 'acceptance'>>, role: DecisionTask['role']): Promise<Problem | null> {
    const terms = c as DecisionTask['commitment'];
    const unrun = this.#checkKindProblem(terms, role);
    if (unrun) return unrun;
    const policy = await this.#boundPolicy(terms);
    if (!policy.ok) return policy.error;
    const judges = this.#boundRegistry(terms);
    if (!judges.ok) return judges.error;
    return this.#seatProblem(policy.value.policy, role, judges.value.registry);
  }

  #trusted(): string[] {
    return [...new Set([this.address, ...(this.#cfg.trustedAdjudicators ?? []).map((a) => a.toLowerCase())])];
  }

  #untrusted(role: 'fallback' | 'appeal', who: Address, what: 'offer' | 'fallback turn' | 'terms'): Problem | null {
    const trusted = this.#trusted();
    if (trusted.includes(who.toLowerCase())) return null;
    const why = `on the phase-one contracts the appeal adjudicator decides every escalation, and its decision is final; ${this.#cfg.name} escalates only to an adjudicator it trusts (ADR-0031 §8, D29)`;
    if (what === 'offer') return problem('invalid_terms', `${this.#cfg.name} does not trust ${who} as the ${role} adjudicator: ${why}; offer with a ${role} adjudicator it trusts`);
    if (what === 'terms') return problem('invalid_terms', `${this.#cfg.name} takes a fallback turn only under an appeal adjudicator it trusts (${trusted.join(', ')}), and ${who} is not one: ${why}`);
    return problem('invalid_terms', `${this.#cfg.name} does not trust ${who} as the appeal adjudicator, so it declines this deal's fallback turn: ${why}. So no adjudicator will decide this deal's first instance; the default outcome applies at fallbackBy unless the parties settle by mutual agreement first`);
  }

  #windowsProblem(c: DecisionTask['commitment']): Problem | null {
    const max = (this.#cfg.appealLimits ?? DEFAULT_APPEAL_LIMITS).maxAppealDecideSec;
    if (c.timing.appealDecideSec <= max) return null;
    const why = 'a deal it escalates stays open that long, and on the phase-one contracts nothing else bounds it';
    return problem('invalid_terms', `${this.#cfg.name} decides only deals whose appealDecideSec is at most ${max} s: ${why}, and this deal sets ${c.timing.appealDecideSec} s (T-211, D29)`);
  }

  #feeProblem(c: DecisionTask['commitment']): Problem | null {
    const min = this.quote();
    const { fee } = c.adjudication;
    if (fee.token !== min.token) return problem('invalid_terms', `the fee is in ${fee.token}; the quote is ${min.amount} ${min.token}`);
    if (BigInt(fee.amount) < BigInt(min.amount)) return problem('invalid_terms', `the fee ${fee.amount} ${fee.token} is below the quote ${min.amount} ${min.token}`);
    return null;
  }

  #termsMismatch(c: DecisionTask['commitment']): Problem | null {
    return commitmentId(termsOf(c)) === c.id ? null : problem('invalid_terms', `the terms handed to ${this.#cfg.name} do not hash to commitment ${c.id}; refusing`);
  }

  #turnProblem(c: DecisionTask['commitment'], role: 'fallback' | 'appeal', o: { consented: boolean; ahead?: boolean }): Problem | null {
    if (role === 'fallback') {
      const untrusted = this.#untrusted('appeal', c.adjudication.appealAdjudicator, o.ahead ? 'terms' : 'fallback turn');
      if (untrusted) return untrusted;
    }
    if (!o.consented) {
      const terms = (role === 'fallback' ? this.#windowsProblem(c) : null) ?? this.#feeProblem(c);
      if (terms) return terms;
    }
    return null;
  }

  async #boundPolicy(c: DecisionTask['commitment']): Promise<Result<{ policy: AdjudicatorPolicy; impl: PolicyImpl }, Problem>> {
    const bound = c.adjudication.policyHash;
    let policy = this.policy;
    if (policyHashOf(policy) !== bound) {
      const kept = await this.#port.policy?.(bound);
      const primary = kept ? null : await this.#port.registration(c.adjudication.adjudicator);
      policy = kept ?? primary?.policy ?? policy;
    }
    const check = checkPolicyBinding(policy, bound, this.#kept);
    return check.ok ? ok({ policy, impl: check.value }) : err(check.error);
  }

  get #kept(): KeptPolicies {
    return this.#cfg.kept ?? KEPT_POLICIES;
  }

  #boundRegistry(c: DecisionTask['commitment']): Result<KeptRegistry, Problem> {
    const hash = c.adjudication.registryHash;
    const marked = registryMarkProblem(hash, this.#kept);
    if (marked) return err(marked);
    if (this.#cfg.registry.hash === hash) return ok({ registry: this.#cfg.registry, uri: this.#cfg.registryUri, provider: this.#cfg.provider });
    const kept = this.#cfg.keptRegistries?.find((k) => k.registry.hash === hash);
    if (kept) return ok(kept);
    const carried = [this.#cfg.registry.hash, ...(this.#cfg.keptRegistries ?? []).map((k) => k.registry.hash)];
    return err(problem('registry_mismatch', `this build does not carry registry ${hash}; it carries ${carried.join(', ')}`));
  }

  #seatProblem(policy: AdjudicatorPolicy, role: DecisionTask['role'], registry: LoadedRegistry): Problem | null {
    const appeal = role === 'appeal';
    const size = appeal ? policy.appealPanelSize : policy.panelSize;
    const minValid = appeal ? policy.minValidAppeal : policy.minValid;
    const { active } = registry;
    const families = new Set(active.map((e) => e.family)).size;
    const minFamilies = appeal ? Math.max(policy.minFamilies, Math.min(policy.minFamiliesAppeal, families)) : policy.minFamilies;
    if (size > 2 * active.length || minFamilies > families || minFamilies > size) {
      return problem('invalid_terms', `panel: the registry has ${active.length} active judges in ${families} families; the ${appeal ? 'appeal' : 'first-instance'} panel needs ${size} meeting ${minFamilies} families, each judge seated at most twice`);
    }
    if (minValid > size) return problem('invalid_terms', `panel: the policy needs ${minValid} valid verdicts from ${appeal ? 'an appeal' : 'a first-instance'} panel of ${size}, which no panel can reach`);
    return null;
  }

  async #runnable(c: DecisionTask['commitment'], role: DecisionTask['role']): Promise<Problem | null> {
    const unrun = this.#checkKindProblem(c, role);
    if (unrun) return unrun;
    const policy = await this.#boundPolicy(c);
    if (!policy.ok) return policy.error;
    const judges = this.#boundRegistry(c);
    if (!judges.ok) return judges.error;
    return this.#seatProblem(policy.value.policy, role, judges.value.registry) ?? (await this.#referenceProblem(c));
  }

  async #runnableOpened(c: DecisionTask['commitment'], role: DecisionTask['role']): Promise<Problem | null> {
    const opened = await this.#opened(c);
    return opened.ok ? this.#runnable(opened.value, role) : opened.error;
  }

  #referenceReader(): { read: (uri: string) => Promise<Uint8Array>; timedOut: () => StoreReadTimeout | undefined } {
    let late: StoreReadTimeout | undefined;
    return {
      read: (uri) =>
        this.#port.ciphertext(uri).catch((e: unknown) => {
          if (e instanceof StoreReadTimeout) late = e;
          throw e;
        }),
      timedOut: () => late,
    };
  }

  async #referenceProblem(c: DecisionTask['commitment']): Promise<Problem | null> {
    if (isSealed(c)) return null;
    const { read, timedOut } = this.#referenceReader();
    const { unavailable } = await loadReferences(c.acceptance?.deterministicChecks ?? [], read);
    if (!unavailable.length) return null;
    const late = timedOut();
    if (late) throw hidesBodies(c) ? new StoreReadTimeout('the store read of a file the sealed terms name', late.ms) : late;
    return problem('adjudicator_unavailable', `${this.#cfg.name} serves a deal only when its store holds every reference the terms name, and the reference ${hidesBodies(c) ? 'a check in the sealed terms names is not one it can read' : describeUnavailable(unavailable)}: upload it with POST /v1/ciphertext to the store this adjudicator reads; it reconsiders the deal on each pass (an offer until it expires, a takeover until fallbackBy)`);
  }

  decideTask(given: DecisionTask): Promise<Result<Outcome, Problem>> {
    const key = judgedKey(given);
    const turn = (this.#turns.get(key) ?? Promise.resolve()).then(() => this.#decide(given, key));
    const settled = turn.then(
      () => undefined,
      () => undefined,
    );
    this.#turns.set(key, settled);
    void settled.then(() => this.#turns.get(key) === settled && this.#turns.delete(key));
    return turn;
  }

  async #decide(given: DecisionTask, key: string): Promise<Result<Outcome, Problem>> {
    const early = this.#judged.get(key);
    if (this.#cfg.judgedStore && early?.published && early.outcome === 'reject' && early.record.deliveryHash === deliveryHash(given.delivery)) {
      const until = holdUntil(given, 'reject', early.record.decidedAt);
      if (until && Date.parse(this.#port.now()) < Date.parse(until)) return ok({ decision: null, record: early.record, heldUntil: until });
    }
    const opened = await this.#opened(given.commitment);
    if (!opened.ok) return opened;
    const task = { ...given, commitment: opened.value };
    const pre = await this.#preflight(task);
    if (!pre.ok) return pre;
    let judged = this.#judged.get(key);
    if (!judged) {
      const kept = await this.#restore(key, pre.value, task.commitment.id);
      if (!kept.ok) return kept;
      if (kept.value) this.#judged.set(key, (judged = kept.value));
    }
    if (!judged) {
      const r = await this.#judge(task, pre.value);
      if (!r.ok) return r;
      if ('defect' in r.value) return this.#cure(task, pre.value, r.value);
      judged = { ...r.value, kept: !this.#cfg.judgedStore };
      this.#judged.set(key, judged);
    }
    if (!judged.kept && !judged.published) {
      const first = await this.#restore(key, pre.value, task.commitment.id);
      if (!first.ok) return first;
      if (first.value && first.value.record.recordHash !== judged.record.recordHash) this.#judged.set(key, (judged = first.value));
    }
    if (judged.record.deliveryHash !== deliveryHash(task.delivery)) {
      return err(problem('invalid_state', `this adjudicator judged delivery ${judged.record.deliveryHash} for this commitment, role and attempt; the task now carries ${deliveryHash(task.delivery)}, and it never judges an attempt twice`));
    }
    if (judged.record.panel.ran && judged.record.panel.seed !== pre.value.seed) {
      return err(problem('invalid_state', `this adjudicator's panel judged this commitment, role and attempt under another panel seed than this turn names, and it never judges an attempt twice; nothing signed`));
    }
    const keptFirst = await this.#keep(key, judged);
    if (keptFirst) return err(keptFirst);
    if (!judged.published) {
      try {
        await this.#port.publishRecord(judged.record);
      } catch (e) {
        return err(problem('adjudicator_unavailable', `judgment record publication failed (${errorClass(e)}); retrying without re-judging`));
      }
      judged.published = true;
      judged.kept = false;
      await this.#keep(key, judged);
      judged.kept = true;
    }
    if (judged.outcome === null) return ok({ decision: null, record: judged.record });
    const heldUntil = this.#cfg.judgedStore ? holdUntil(task, judged.outcome, judged.record.decidedAt) : null;
    if (heldUntil && Date.parse(this.#port.now()) < Date.parse(heldUntil)) return ok({ decision: null, record: judged.record, heldUntil });
    return ok({ decision: await this.#sign(task, pre.value, judged), record: judged.record });
  }

  async #heldDraft(key: string): Promise<Result<Draft | null, Problem>> {
    const inMemory = this.#drafts.get(key);
    if (inMemory) return ok(inMemory);
    const store = this.#cfg.judgedStore;
    if (!store) return ok(null);
    let kept: KeptJudgment | KeptDraft | null | undefined;
    try {
      kept = await this.#read('the store of judged results', () => store.get(`${key}|draft`));
    } catch (e) {
      return err(problem('adjudicator_unavailable', `the store of judged results did not answer (${errorClass(e)}); not judged, retrying (no record)`));
    }
    if (!kept || !('kind' in kept)) return ok(null);
    let draft: Draft;
    try {
      draft = kept.kind === 'draft' ? kept : ((await openJson(kept.ciphertext, draftAad(key), unwrapKey(kept.key, this.#cfg.encryptionSecretKey), kept.hash)) as Draft);
    } catch (e) {
      return err(problem('adjudicator_unavailable', `the panel's kept result does not open (${errorClass(e)}); not judged again, retrying (no record)`));
    }
    const held: Draft = { draft: draft.draft, deliveryHash: draft.deliveryHash, seed: draft.seed };
    this.#drafts.set(key, held);
    return ok(held);
  }

  async #sealDraft(key: string, held: Draft): Promise<KeptDraft> {
    const body = JSON.parse(JSON.stringify(held)) as Draft;
    const contentKey = ContentKey.fromBytes((this.#cfg.random ?? systemRandom)(CONTENT_KEY_BYTES));
    return {
      kind: 'draft-sealed',
      hash: canonicalKeccak(body),
      ciphertext: await encryptJson(body, draftAad(key), contentKey, this.#cfg.random),
      key: wrapKey(contentKey, encryptionKeyPairFromSecretKey(this.#cfg.encryptionSecretKey).publicKey),
    };
  }

  async #hasKept(key: string): Promise<Result<boolean, Problem>> {
    if (this.#judged.has(key)) return ok(true);
    const store = this.#cfg.judgedStore;
    if (!store) return ok(false);
    try {
      const kept = await this.#read('the store of judged results', () => store.get(key));
      return ok(!!kept && 'record' in kept);
    } catch (e) {
      return err(problem('adjudicator_unavailable', `the store of judged results did not answer (${errorClass(e)}); not judged, retrying (no record)`));
    }
  }

  async #restore(key: string, pre: Preflight, id: Hex32): Promise<Result<Judged | null, Problem>> {
    const store = this.#cfg.judgedStore;
    if (!store) return ok(null);
    let kept: KeptJudgment | KeptDraft | null | undefined;
    try {
      kept = await this.#read('the store of judged results', () => store.get(key));
    } catch (e) {
      return err(problem('adjudicator_unavailable', `the store of judged results did not answer (${errorClass(e)}); not judged, retrying (no record)`));
    }
    if (!kept || !('record' in kept)) return ok(null);
    const judged: Judged = { record: kept.record, outcome: kept.outcome, published: kept.published, kept: true };
    if (kept.outcome === 'accept' || kept.outcome === 'escalate') {
      let deal: Uint8Array | null;
      try {
        deal = await this.#dealSecret(id);
      } catch (e) {
        return err(problem('adjudicator_unavailable', `${this.#cfg.name} could not read its deal key (${errorClass(e)}); nothing signed, retrying (no record)`));
      }
      if (!pre.envelope) return err(problem('invalid_state', `the kept ${kept.outcome} needs the content key, and the delivery holds no envelope for this adjudicator; nothing signed`));
      try {
        judged.contentKey = this.#unwrap(pre.envelope, deal);
      } catch (e) {
        return err(problem('invalid_state', `the kept ${kept.outcome} needs the content key, and this adjudicator's envelope does not open (${errorClass(e)}); nothing signed`));
      }
    }
    return ok(judged);
  }

  async #keep(key: string, judged: Judged): Promise<Problem | null> {
    const store = this.#cfg.judgedStore;
    if (!store || judged.kept) return null;
    try {
      await store.put(key, { record: judged.record, outcome: judged.outcome, published: judged.published });
      judged.kept = true;
      return null;
    } catch (e) {
      return problem('adjudicator_unavailable', `the judged result could not be kept (${errorClass(e)}); nothing published or signed, retrying without re-judging`);
    }
  }

  async #preflight(task: DecisionTask): Promise<Result<Preflight, Problem>> {
    const { commitment, role, attempt } = task;
    const id = commitment.id;
    const mismatch = this.#termsMismatch(commitment);
    if (mismatch) return err(mismatch);
    const unrunKind = this.#checkKindProblem(commitment, role);
    if (unrunKind) {
      const kept = await this.#hasKept(judgedKey(task));
      if (!kept.ok) return kept;
      if (!kept.value) return err(unrunKind);
    }
    if (role !== 'primary') {
      const mine = (a: string | undefined) => a?.toLowerCase() === this.address;
      const consented = mine(commitment.adjudication.adjudicator) || (role === 'appeal' && mine(task.firstDecider));
      const declined = this.#turnProblem(commitment, role, { consented });
      if (declined) return err(declined);
    }
    const policyR = await this.#boundPolicy(commitment);
    if (!policyR.ok) return policyR;
    const judges = this.#boundRegistry(commitment);
    if (!judges.ok) return judges;
    const unrunnable = this.#seatProblem(policyR.value.policy, role, judges.value.registry);
    if (unrunnable) return err(unrunnable);
    if (task.delivery.commitmentId !== id) {
      return err(problem('invalid_terms', `the delivery handed to this adjudicator is for commitment ${task.delivery.commitmentId}, not ${id}; refusing before judging`));
    }
    if (!(await verifyMessage(this.#cfg.domain, { ...task.delivery, type: 'Delivery' }, commitment.seller, this.#port.signerCheck?.()))) {
      return err(problem('invalid_signature', `the delivery handed to this adjudicator is not signed by the seller ${commitment.seller}; refusing before judging`));
    }
    let buyerKey: Uint8Array;
    try {
      buyerKey = decodePublicKey(commitment.buyerEncryptionPublicKey);
    } catch {
      return err(problem('invalid_terms', 'the buyer encryption key in the commitment is not a valid public key'));
    }
    let appealKey: Uint8Array | undefined;
    if (role !== 'appeal') {
      const next = await this.#port.registration(commitment.adjudication.appealAdjudicator);
      try {
        if (!next) throw new Error('missing');
        appealKey = decodePublicKey(next.encryptionPublicKey);
      } catch {
        return err(problem('adjudicator_unavailable', 'the appeal adjudicator has no usable registration, so an escalation could not carry its key; refusing before judging'));
      }
      try {
        const dealKey = await this.#publishedDealKey(id, commitment.adjudication.appealAdjudicator);
        if (dealKey) appealKey = decodePublicKey(dealKey.encryptionPublicKey);
      } catch {
        appealKey = decodePublicKey(next!.encryptionPublicKey);
      }
    }
    const envelope: EncryptedKey | undefined =
      role === 'primary' ? task.delivery.encryptedKeys.find((k) => k.recipient.toLowerCase() === this.address) : task.releasedKey;
    if ((!envelope || envelope.recipient.toLowerCase() !== this.address) && role !== 'primary') {
      return err(problem('invalid_state', `no key released to the ${role} adjudicator; it does not read the work before takeover`));
    }
    const bound = { policy: policyR.value.policy, impl: policyR.value.impl, judges: judges.value };
    if (role === 'primary') return ok({ ...bound, ...(envelope ? { envelope } : {}), seed: this.seedFor(id), buyerKey, ...(appealKey ? { appealKey } : {}) });
    const fixedAt = task.roundFixedAt ?? (role === 'fallback' ? commitment.timing.judgeBy : undefined);
    if (!fixedAt) return err(problem('seed_mismatch', 'no settlement time fixes the beacon round for this appeal'));
    const source = this.#port.randomness(commitment);
    if (!source) {
      return err(problem('adjudicator_unavailable', `${this.#cfg.name} has no source for the randomness this commitment's rulebook names (a drand-quicknet rulebook needs a drand source); it does not decide rather than seed the panel from another (ADR-0018 §5)`));
    }
    const round = roundFor(role, fixedAt, source.clock, source.marginSec ?? 0);
    const got = await source.value(round);
    if (!got) return err(problem('seed_mismatch', `beacon round ${round} is not published or not proven yet; waiting (no substitute source)`));
    const proven = source.kind === 'sim' || (source.kind === 'drand-quicknet' && got.signature !== undefined && (await quicknetValue(round, got.signature)) === got.value);
    if (!proven) return err(problem('seed_mismatch', `the beacon answer does not prove drand quicknet round ${round}; refusing to sign a proof the rules contract would refuse, and waiting (no substitute source)`));
    const beacon = { source: source.kind, round, value: got.value, ...(got.signature ? { signature: got.signature } : {}) };
    return ok({ ...bound, ...(envelope ? { envelope } : {}), seed: panelSeed(id, role, attempt, got.value), beacon, buyerKey, ...(appealKey ? { appealKey } : {}) });
  }

  async #judge(task: DecisionTask, pre: Preflight): Promise<Result<Judged | { defect: Defect; fault: DeliveryFault }, Problem>> {
    const { commitment, role } = task;
    const id = commitment.id;
    const { policy, seed, beacon, impl } = pre;
    const { registry, provider } = pre.judges;
    const key = judgedKey(task);
    const dHash = deliveryHash(task.delivery);
    const held = await this.#heldDraft(key);
    if (!held.ok) return held;
    if (held.value && (held.value.deliveryHash !== dHash || held.value.seed !== seed)) {
      const what = held.value.deliveryHash !== dHash ? `delivery ${held.value.deliveryHash}; the task now carries ${dHash}` : 'another panel seed than this turn names';
      return err(problem('invalid_state', `this adjudicator's panel judged this commitment, role and attempt under ${what}, and it never judges an attempt twice`));
    }
    let contentKey: ContentKey | undefined;
    const opened = await this.#open(task, pre, (k) => (contentKey = k));
    if (!opened.ok) return opened;
    const intaken = opened.value;

    const appeal = role === 'appeal';
    const seedFields = role === 'primary' ? { seedSource: 'commit-reveal' as const, seedCommitment: keccak256(seed) } : { seedSource: 'beacon' as const, beaconRound: beacon!.round };
    const panelBase = { policyId: policy.id, policyHash: commitment.adjudication.policyHash, ...seedFields, seed };

    let draft: Pick<JudgmentDraft, 'intake' | 'deterministic' | 'screen' | 'panel' | 'aggregate'>;
    if (!intaken.ok) {
      if (held.value) return err(problem('adjudicator_unavailable', `this adjudicator's panel already judged this delivery, and it no longer opens (${intaken.error.code}); nothing signed, retrying without re-judging`));
      if (appeal && intaken.error.code !== 'buyer_key_mismatch') return err(appealPass(intaken.error));
      const defect = defectOf(intaken.error.code);
      if (defect && (this.#port.appliesCure ? this.#settlementCures(task) : this.#mayCure(task))) return ok({ defect, fault: intaken.error });
      draft = {
        intake: intaken.error.intake ?? { plaintextHashVerified: false, mime: task.delivery.plaintextMime, bytes: 0, normalized: false },
        deterministic: [],
        screen: { flagged: false, signals: [] },
        panel: { ran: false, members: [] },
        aggregate: { decision: 'reject', weightedScore: null, reasons: [ZERO_SCORE_REASON(intaken.error.code), ...(defect ? [`defect ${defect}: no cure fits before deliverBy, so it rejects (adjudication.md 8.4)`] : [])] },
      };
    } else {
      const acceptance = hidesBodies(commitment) ? namedByPosition(commitment.acceptance) : commitment.acceptance;
      const quiet = (why: string) => (hidesBodies(commitment) ? 'the panel cannot run on the sealed terms' : why);
      const size = appeal ? policy.appealPanelSize : policy.panelSize;
      const familiesAvailable = new Set(registry.active.map((e) => e.family)).size;
      const minFamilies = appeal ? Math.max(policy.minFamilies, Math.min(policy.minFamiliesAppeal, familiesAvailable)) : policy.minFamilies;
      const plan = panelPlan({ registry, seed, commitmentId: id, size, minFamilies, criteria: acceptance.rubric.criteria });
      if (!plan.ok) return err(problem('invalid_terms', quiet(`panel: ${plan.error}`)));
      const refs = this.#referenceReader();
      const loaded = await loadReferences(acceptance.deterministicChecks, refs.read);
      if (loaded.unavailable.length) {
        const late = refs.timedOut();
        return err(problem('adjudicator_unavailable', `reference files unavailable from this adjudicator's store: ${hidesBodies(commitment) ? 'a check in the sealed terms names one it cannot read' : describeUnavailable(loaded.unavailable)}${late ? ` (it did not answer within ${late.ms} ms)` : ''}; not judged, retrying (no record)`));
      }
      const references = loaded.references;
      const files: FilesState = held.value ? { kind: 'settled', results: new Map() } : this.#files(task, acceptance, intaken.value, references);
      const waits = this.#filesWait(task, files);
      if (!waits.ok) return waits;
      if (waits.value?.cure) return ok({ defect: 'file_missing', fault: waits.value.fault });
      const fileResults = files.kind === 'settled' ? files.results : new Map<string, FilesResult>(filesChecks(acceptance.deterministicChecks).map((c) => [c.id, { ok: false, detail: waits.value!.fault.detail }]));
      if (!held.value) {
        const gated = await this.#cfg.judgeGate?.(task, size);
        if (gated) return err(gated);
      }
      const run = held.value ? ok(held.value.draft) : await runPipeline({
        intake: intaken.value,
        acceptance,
        deliverable: { description: commitment.deliverable.description, format: commitment.deliverable.format },
        policy: {
          ...roleNumbers(policy, appeal),
          minFamilies,
          rationaleMaxChars: policy.rationaleMaxChars,
          acceptSupermajority: policy.acceptSupermajority,
          rejectSupermajority: policy.rejectSupermajority,
        },
        seats: plan.value.seats,
        registry: plan.value.registry,
        provider,
        versions: impl.versions,
        nonces: plan.value.nonces,
        criteriaFor: plan.value.criteriaFor,
        sampleSeed: plan.value.sampleSeed,
        template: appeal ? 'appeal' : 'first-instance',
        references,
        files: fileResults,
        ...(appeal ? { appealKind: 'escalated' as const } : {}),
      });
      if (!run.ok) return err(problem(run.error.type, quiet(run.error.detail)));
      const failed = failedRequiredChecks(run.value);
      if (!held.value && failed.length && this.#port.appliesCure && this.#settlementCures(task)) {
        return ok({ defect: 'check' as const, fault: { code: 'required_check_failed' as const, detail: `required deterministic check failed: ${failed.join(', ')}` }, deterministic: run.value.deterministic, screen: run.value.screen, intake: run.value.intake });
      }
      if (!held.value) this.#drafts.set(key, { draft: run.value, deliveryHash: dHash, seed });
      draft = run.value;
    }

    const outcome: DecisionOutcome | null = impl.aggregation.signedOutcome(draft.aggregate.decision, { appeal });
    let record: Judgment;
    try {
      record = await this.#record(task, { ...draft, panel: { ...panelBase, ran: draft.panel.ran, members: draft.panel.members, ...(draft.panel.numbers ? { numbers: draft.panel.numbers } : {}) } });
    } catch (e) {
      const held = this.#drafts.get(key);
      const store = this.#cfg.judgedStore;
      let lost = '';
      if (held && store) {
        try {
          await store.put(`${key}|draft`, hidesBodies(commitment) ? await this.#sealDraft(key, held) : { kind: 'draft', ...held });
        } catch (w) {
          lost = `; the store of judged results did not keep the panel's result (${errorClass(w)}), so a restart before the record builds would run the panel again`;
        }
      }
      const keeps = lost ? `it keeps the panel's result in memory and builds the record again on the next pass${lost}` : "it keeps the panel's result, calls no judge again, and builds the record again on the next pass";
      return err(problem('adjudicator_unavailable', `this adjudicator could not build the judgment record (${errorClass(e)}); ${keeps}`));
    }
    this.#drafts.delete(key);
    return ok({ record, outcome, published: false, ...(contentKey ? { contentKey } : {}) });
  }

  #files(task: DecisionTask, acceptance: DecisionTask['commitment']['acceptance'], intaken: Intaken, references: ReadonlyMap<string, Uint8Array>): FilesState {
    const lane = this.#lane;
    const checks = acceptance.deterministicChecks;
    const none: FilesState = { kind: 'settled', results: new Map() };
    if (!lane || filesChecks(checks).length === 0) return none;
    const others = { ...acceptance, deterministicChecks: checks.filter((c) => c.type !== 'files_present') };
    if (stageOne(intaken, others, references).next === 'reject') return none;
    return lane.look(`${judgedKey(task)}|${deliveryHash(task.delivery)}`, {
      id: task.commitment.id,
      endsAt: Date.parse(task.deadline),
      notBefore: Date.parse(task.commitment.timing.deliverBy),
      returns: !!this.#port.appliesCure && this.#settlementCures(task),
      start: () => new FilesFetch(checks, intaken.raw.reveal()),
    });
  }

  #filesWait(task: DecisionTask, state: FilesState): Result<{ cure: boolean; fault: DeliveryFault } | null, Problem> {
    if (state.kind === 'settled') return ok(null);
    const sealed = hidesBodies(task.commitment);
    const wait = (why: string) => err(problem('adjudicator_unavailable', sealed ? 'the delivery is not ready to judge; not judged, retrying on each pass (no record)' : `${why}; not judged, retrying on each pass (no record). If nothing changes by ${task.deadline}, this turn passes by the terms`));
    if (state.kind === 'fetching') return wait('the files the delivery lists are being fetched and checked');
    if (state.kind === 'given-up') return wait('this adjudicator stopped more than once while it fetched the files of this deal, so it does not fetch them again');
    if (state.kind === 'no-answer') return wait('a store the terms name did not answer for a piece of the files');
    const { miss } = state;
    const fault: DeliveryFault = { code: 'file_piece_missing', detail: sealed ? 'a piece the delivery names is not there' : miss.detail };
    if (task.role === 'appeal') return err(appealPass(fault));
    if (this.#port.appliesCure ? this.#settlementCures(task) && missIsReturned(miss) : this.#mayCure(task)) return ok({ cure: true, fault });
    const deliverBy = Date.parse(task.commitment.timing.deliverBy);
    if (state.kind === 'missing' && missIsFinal(miss, deliverBy, Date.parse(task.deadline), task.role === 'fallback')) return ok({ cure: false, fault });
    return wait(`${miss.detail}, and this adjudicator looks again before it decides`);
  }

  async #open(task: DecisionTask, pre: Preflight, keep: (k: ContentKey) => void): Promise<Result<Result<Intaken, DeliveryFault>, Problem>> {
    const id = task.commitment.id;
    const envelope = pre.envelope;
    if (!envelope) return ok(err({ code: 'no_envelope', detail: "the seller's delivery holds no envelope for this adjudicator" }));
    let ciphertext: Uint8Array | null = null;
    try {
      ciphertext = await this.#port.ciphertext(task.delivery.ciphertext.uri);
    } catch (e) {
      if (!storeSaysAbsent(e)) {
        const late = e instanceof StoreReadTimeout ? ` (it did not answer within ${e.ms} ms)` : '';
        return err(problem('adjudicator_unavailable', `${unreadableCiphertext(task.delivery.ciphertext)}${late}; not judged, retrying on each pass (no record). If no store returns it by ${task.deadline}, this turn passes to the fallback or the default outcome by the terms`));
      }
    }
    const deal = await this.#lostDealKey(id, envelope, task.deliveredAt, task.heldAt);
    if (!deal.ok) return deal;
    if (!ciphertext) return ok(err({ code: 'ciphertext_not_found', detail: "this adjudicator's store answered that it holds no ciphertext under the URI the seller signed" }));
    let contentKey: ContentKey | undefined;
    const opened = await intake({
      delivery: { ...task.delivery, encryptedKeys: [envelope] },
      ciphertext,
      recipient: this.address,
      format: task.commitment.deliverable.format,
      unwrapKey: async (env) => {
        const k = this.#unwrap(env, deal.value);
        contentKey = k;
        keep(k);
        return k.exportBytes();
      },
      open: (ct, k) => openContent(ct, ContentKey.fromBytes(k), task.delivery.plaintextSha256),
    });
    if (opened.ok) {
      const why = buyerKeyProblem(contentKey!, task.commitment, task.delivery);
      if (why) return ok(err({ code: 'buyer_key_mismatch', detail: why, intake: opened.value.record }));
    }
    return ok(opened);
  }

  #belowCap(task: DecisionTask): boolean {
    const cap = task.commitment.acceptance.cureCap;
    return cap === undefined || (task.cures ?? 0) < cap;
  }

  #cureRefused(task: DecisionTask): boolean {
    return !!this.#port.appliesCure && task.commitment.settlement.release === 'on_decision';
  }

  #settlementCures(task: DecisionTask): boolean {
    return task.role === 'primary' && !this.#cureRefused(task) && Date.parse(this.#port.now()) < Date.parse(task.commitment.timing.deliverBy) && this.#belowCap(task);
  }

  #mayCure(task: DecisionTask): boolean {
    if (!this.#belowCap(task) || this.#cureRefused(task)) return false;
    const deliverBy = Date.parse(task.commitment.timing.deliverBy);
    const margin = (this.#cfg.cureMarginSec ?? DEFAULT_CURE_MARGIN_SEC) * 1000;
    return Date.parse(this.#port.now()) < deliverBy && Date.parse(task.deadline) - deliverBy >= margin;
  }

  async #cure(task: DecisionTask, pre: Preflight, found: { defect: Defect; fault: DeliveryFault }): Promise<Result<Outcome, Problem>> {
    const { defect, fault } = found;
    const until = task.commitment.timing.deliverBy;
    if (this.#port.appliesCure) return this.#returnForCure(task, pre, found);
    const key = `${judgedKey(task)}|${deliveryHash(task.delivery)}|${defect}`;
    const named = defect === 'file_missing' && !hidesBodies(task.commitment) ? ` Found: ${fault.detail}.` : '';
    const detail = `the delivery has a defect (${defect}: ${fault.code}), which this adjudicator treats as a mistake, not a verdict.${named} ${defect === 'file_missing' && hidesBodies(task.commitment) ? 'The seller may cure it' : CURE_FIX[defect]}. It signs no decision before deliverBy ${until} and checks again on each pass; if the defect is still there at deliverBy, it rejects and the buyer is refunded (adjudication.md 8.4)`;
    let record = this.#cured.get(key);
    if (!record) {
      const seedFields = task.role === 'primary' ? { seedSource: 'commit-reveal' as const, seedCommitment: keccak256(pre.seed) } : { seedSource: 'beacon' as const, beaconRound: pre.beacon!.round };
      try {
        record = await this.#record(task, {
          intake: fault.intake ?? { plaintextHashVerified: false, mime: task.delivery.plaintextMime, bytes: 0, normalized: false },
          deterministic: [],
          screen: { flagged: false, signals: [] },
          panel: { policyId: pre.policy.id, policyHash: task.commitment.adjudication.policyHash, ...seedFields, ran: false, members: [] },
          aggregate: { decision: 'cure', weightedScore: null, reasons: [ZERO_SCORE_REASON(fault.code), `defect ${defect}: a cure notice, not a verdict; it rejects if still there at deliverBy ${until} (adjudication.md 8.4)`] },
        });
        await this.#port.publishRecord(record);
      } catch (e) {
        return err(problem('adjudicator_unavailable', `the delivery has a defect (${defect}), and this adjudicator could not publish its cure notice (${errorClass(e)}); nothing signed, retrying on the next pass`));
      }
      this.#cured.set(key, record);
    }
    return ok({ decision: null, record, cure: { defect, until, detail } });
  }

  async #returnForCure(task: DecisionTask, pre: Preflight, found: { defect: Defect; fault: DeliveryFault; deterministic?: Judgment['deterministic']; screen?: Judgment['screen']; intake?: Judgment['intake'] }): Promise<Result<Outcome, Problem>> {
    const { defect, fault } = found;
    const until = task.commitment.timing.deliverBy;
    const key = `${judgedKey(task)}|${deliveryHash(task.delivery)}|${defect}|decision`;
    let record = this.#cured.get(key);
    if (!record) {
      try {
        record = await this.#record(task, {
          intake: found.intake ?? fault.intake ?? { plaintextHashVerified: false, mime: task.delivery.plaintextMime, bytes: 0, normalized: false },
          deterministic: found.deterministic ?? [],
          screen: found.screen ?? { flagged: false, signals: [] },
          panel: { policyId: pre.policy.id, policyHash: task.commitment.adjudication.policyHash, seedSource: 'commit-reveal', seedCommitment: keccak256(pre.seed), ran: false, members: [] },
          aggregate: { decision: 'cure', weightedScore: null, reasons: [defect === 'check' ? fault.detail : ZERO_SCORE_REASON(fault.code), ...(defect === 'file_missing' && !hidesBodies(task.commitment) ? [`found: ${fault.detail}`.slice(0, 200)] : []), `defect ${defect}: returned for cure before deliverBy ${until}, not a verdict (ADR-0062)`] },
        });
        await this.#port.publishRecord(record);
      } catch (e) {
        return err(problem('adjudicator_unavailable', `the delivery has a defect (${defect}), and this adjudicator could not publish the record of its return (${errorClass(e)}); nothing signed, retrying on the next pass`));
      }
      this.#cured.set(key, record);
    }
    const { commitment, role, attempt } = task;
    const id = commitment.id;
    const unsigned: Omit<Decision, 'signature'> = {
      type: 'Decision',
      commitmentId: id,
      attempt,
      deliveryHash: record.deliveryHash,
      adjudicator: this.address,
      role,
      outcome: 'cure',
      seed: ZERO_SEED,
      policyHash: commitment.adjudication.policyHash,
      registryHash: commitment.adjudication.registryHash,
      judgmentRecordHash: record.recordHash,
      nonce: keccak256(concat([toBytes(id), stringToBytes(`holdback.cure-nonce.v1:${record.deliveryHash}`)])),
      expiresAt: until,
    };
    return ok({ decision: { ...unsigned, signature: await signMessage(this.#cfg.signingKey, this.#cfg.domain, unsigned) }, record });
  }

  async #sign(task: DecisionTask, pre: Preflight, judged: Judged): Promise<Decision> {
    const { commitment, role, attempt } = task;
    const id = commitment.id;
    const outcome = judged.outcome!;
    const unsigned: Omit<Decision, 'signature'> = {
      type: 'Decision',
      commitmentId: id,
      attempt,
      deliveryHash: judged.record.deliveryHash,
      adjudicator: this.address,
      role,
      outcome,
      seed: pre.seed,
      policyHash: commitment.adjudication.policyHash,
      registryHash: commitment.adjudication.registryHash,
      judgmentRecordHash: judged.record.recordHash,
      nonce: keccak256(concat([toBytes(id), stringToBytes(`holdback.decision-nonce.v1:${role}:${attempt}`)])),
      expiresAt: task.deadline,
      ...(pre.beacon ? { beacon: pre.beacon } : {}),
    };
    if (outcome === 'accept' && judged.contentKey) unsigned.keyForBuyer = sealForBuyer(judged.contentKey, commitment);
    if (outcome === 'escalate' && judged.contentKey && pre.appealKey) {
      unsigned.encryptedKeys = wrapKeyForRecipients(judged.contentKey, [{ recipient: commitment.adjudication.appealAdjudicator, publicKey: pre.appealKey }]);
    }
    return { ...unsigned, signature: await signMessage(this.#cfg.signingKey, this.#cfg.domain, unsigned) };
  }

  async #record(task: DecisionTask, draft: Pick<Judgment, 'intake' | 'deterministic' | 'screen' | 'panel' | 'aggregate'>): Promise<Judgment> {
    const { weightedScore, ...agg } = draft.aggregate;
    const body = {
      commitmentId: task.commitment.id,
      attempt: task.attempt,
      deliveryHash: deliveryHash(task.delivery),
      adjudicator: this.address,
      role: task.role,
      intake: draft.intake,
      deterministic: draft.deterministic,
      screen: draft.screen,
      panel: draft.panel,
      aggregate: { ...agg, ...(weightedScore !== undefined ? { weightedScore } : {}) },
      decidedAt: this.#port.now(),
    };
    const sealed = await sealJudgment(body, notesReaders(task.commitment), this.#cfg.random);
    const recordHash = recordHashOf(sealed);
    const signature = await this.#account.signMessage({ message: { raw: recordHash } });
    return { ...sealed, recordHash, signature };
  }
}

export function namedByPosition(a: AcceptanceSpec): AcceptanceSpec {
  return {
    ...a,
    deterministicChecks: a.deterministicChecks.map((k, i) => ({ ...k, id: `check-${i + 1}` })),
    rubric: { ...a.rubric, criteria: a.rubric.criteria.map((k, i) => ({ ...k, id: `criterion-${i + 1}` })) },
  };
}

const draftAad = (key: string): Uint8Array<ArrayBuffer> => Uint8Array.from(stringToBytes(`holdback/adjudicator-draft/v1:${key}`));

function notesReaders(c: DecisionTask['commitment']): Recipient[] {
  const readers: Recipient[] = [{ recipient: c.buyer, publicKey: decodePublicKey(c.buyerEncryptionPublicKey) }];
  const sellerKey = c.deliverable.sellerEncryptionPublicKey;
  if (sellerKey === undefined || c.seller.toLowerCase() === c.buyer.toLowerCase()) return readers;
  try {
    const publicKey = decodePublicKey(sellerKey);
    wrapKey(ContentKey.fromBytes(new Uint8Array(32).fill(1)), publicKey);
    readers.push({ recipient: c.seller, publicKey });
  } catch {
    return readers;
  }
  return readers;
}

export function unreadableCiphertext(ct: { uri: string; sha256: string }): string {
  const hash = /^sha256:[0-9a-f]{64}$/.test(ct.sha256) ? ct.sha256 : 'a malformed SHA-256';
  return `the delivery's ciphertext ${ct.uri.slice(0, 200)} (${hash}) was not returned by this adjudicator's store`;
}

function passProblem(what: string, e: unknown): Problem {
  if (e instanceof StoreReadTimeout) return problem('adjudicator_unavailable', `${what} waited on ${e.message}; retrying on the next pass`);
  return problem('adjudicator_unavailable', `${what} threw (${errorClass(e)}); retrying on the next pass`);
}

function errorClass(e: unknown): string {
  return e instanceof Error ? e.name.slice(0, 40) : typeof e;
}
