import {
  dealSecretBytes,
  err,
  hashedVerdictTerms,
  makeDealSecret,
  ok,
  openVerdictTerms,
  parseVerdictPost,
  readVerdictPost,
  parseVerdictReadHeader,
  problem,
  sealJudgment,
  signVerdict,
  signVerdictAcceptance,
  verdictAcceptanceId,
  verdictNotesRef,
  verdictOutcomeOf,
  verdictRecordHash,
  verdictSeedBase,
  verdictSeedOf,
  verdictTermsId,
  verdictWorkId,
  verifyVerdictRead,
  verifyVerdictTerms,
  verifyVerdictWork,
  wholeSecond,
  type Address,
  type AdjudicatorPolicy,
  type DealSecret,
  type DecidedWork,
  type Delivery,
  type Hex32,
  type Problem,
  type Result,
  type SealedWork,
  type Timestamp,
  type VerdictAcceptance,
  type VerdictPost,
  type VerdictReceipt,
  type VerdictRecord,
  type VerdictSignatures,
  type VerdictTerms,
  type VerdictTermsHashed,
  type VerdictTermsSealed,
  type VerdictView,
} from '@holdback/core';
import { ContentKey, encodePublicKey, encryptionKeyPairFromSecretKey, open as openContent, sha256, unwrapKey, type RandomSource } from '@holdback/core/crypto';
import { CHECK_TYPES, intake, panelPlan, runPipeline, selectPanel, validateRubric, type Intaken, type JudgeProvider, type JudgmentDraft, type LoadedRegistry } from '@holdback/judgment';
import { privateKeyToAccount } from 'viem/accounts';
import { keccak256, stringToBytes, type Hex } from 'viem';
import { checkPolicyBinding, policyHashOf, registryMarkProblem, roleNumbers, type KeptPolicies } from './policy.js';
import { namedByPosition } from './service.js';

export const MAX_VERDICT_WORK_BYTES = 524_288;
export const DEFAULT_VERDICT_ATTEMPTS = 10;
export const DEFAULT_VERDICTS_AT_ONCE = 4;
export const MAX_ANSWERS_HELD = 4;

export interface VerdictRow {
  terms: VerdictTermsHashed;
  signatures: VerdictSignatures;
  acceptance: VerdictAcceptance;
  secret?: DealSecret;
  judging?: string;
  decided: DecidedWork[];
}

export interface VerdictStore {
  get(termsId: Hex32): Promise<VerdictRow | undefined>;
  put(termsId: Hex32, row: VerdictRow): Promise<void>;
  open(): Promise<Array<{ termsId: Hex32; workBy: Timestamp }>>;
}

export interface VerdictProblem extends Problem {
  retryAfterSec?: number;
}

export type Admit = (what: 'terms' | 'work') => Promise<Result<(counted: boolean) => Promise<void>, VerdictProblem>>;
export interface ReservedPanel {
  provider: JudgeProvider;
  done: () => Promise<void>;
}
export type PanelReserve = (seats: number) => Promise<Result<ReservedPanel, VerdictProblem>>;

export interface VerdictDeskConfig {
  address: Address;
  name: string;
  signingKey: Hex;
  encryptionSecretKey: Uint8Array;
  seedSecret: Hex32;
  policy: AdjudicatorPolicy;
  registry: LoadedRegistry;
  provider: JudgeProvider;
  store: VerdictStore;
  now: () => number;
  reserve?: PanelReserve;
  kept?: KeptPolicies;
  random?: RandomSource;
  alive?: () => boolean;
  maxAttempts?: number;
  atOnce?: number;
}

export const verdictSeedSecret = (signingKey: Hex): Hex32 => keccak256(stringToBytes(`${signingKey}/signed-verdict-seed-secret`));

export interface VerdictOffer {
  adjudicator: Address;
  name: string;
  encryptionPublicKey: string;
  policyHash: Hex32;
  registryHash: Hex32;
  maxAttempts: number;
  maxWorkBytes: number;
}

export function memoryVerdictStore(): VerdictStore {
  const rows = new Map<Hex32, VerdictRow>();
  return {
    get: async (id) => structuredClone(rows.get(id)),
    put: async (id, row) => void rows.set(id, structuredClone(row)),
    open: async () => [...rows].filter(([, r]) => r.secret).map(([termsId, r]) => ({ termsId, workBy: r.terms.workBy })),
  };
}

const no = (type: Problem['type'], detail: string) => err<VerdictProblem>(problem(type, detail));
const free: Admit = async () => ok(async () => undefined);
const errorClass = (e: unknown): string => (e instanceof Error ? e.name.slice(0, 40) : typeof e);

interface Running {
  workSha256: string;
  done: Promise<void>;
}

interface Answered {
  workSha256: string;
  attempt: number;
  draft: JudgmentDraft;
}

export class VerdictDesk {
  readonly address: Address;
  readonly #cfg: VerdictDeskConfig;
  readonly #locks = new Map<Hex32, Promise<unknown>>();
  readonly #running = new Map<Hex32, Running>();
  readonly #unsaved = new Map<Hex32, VerdictRow>();
  readonly #problems = new Map<Hex32, string>();
  readonly #answered = new Map<Hex32, Answered[]>();
  readonly #keysUntil = new Map<Hex32, number>();
  #starting = 0;

  constructor(cfg: VerdictDeskConfig) {
    this.#cfg = cfg;
    this.address = cfg.address.toLowerCase() as Address;
    if (privateKeyToAccount(cfg.signingKey).address.toLowerCase() !== this.address) throw new Error('signing key does not match the adjudicator address');
  }

  offer(): VerdictOffer {
    const c = this.#cfg;
    return {
      adjudicator: this.address,
      name: c.name,
      encryptionPublicKey: encodePublicKey(encryptionKeyPairFromSecretKey(c.encryptionSecretKey).publicKey),
      policyHash: policyHashOf(c.policy),
      registryHash: c.registry.hash,
      maxAttempts: this.#maxAttempts,
      maxWorkBytes: MAX_VERDICT_WORK_BYTES,
    };
  }

  get #maxAttempts(): number {
    return this.#cfg.maxAttempts ?? DEFAULT_VERDICT_ATTEMPTS;
  }

  #locked<T>(id: Hex32, run: () => Promise<T>): Promise<T> {
    const before = this.#locks.get(id) ?? Promise.resolve();
    const now = before.then(run);
    const settled = now.catch(() => undefined);
    this.#locks.set(id, settled);
    void settled.then(() => this.#locks.get(id) === settled && this.#locks.delete(id));
    return now;
  }

  async #row(id: Hex32): Promise<VerdictRow | undefined> {
    const unsaved = this.#unsaved.get(id);
    if (!unsaved) return this.#cfg.store.get(id);
    await this.#cfg.store.put(id, unsaved);
    this.#unsaved.delete(id);
    return unsaved;
  }

  async load(): Promise<void> {
    for (const { termsId, workBy } of await this.#cfg.store.open()) this.#keysUntil.set(termsId, Date.parse(workBy));
  }

  nextSweep(): number | null {
    return this.#keysUntil.size ? Math.min(...this.#keysUntil.values()) : null;
  }

  #ended(row: VerdictRow): boolean {
    return row.decided.at(-1)?.verdict.outcome === 'accept' || row.decided.length >= row.terms.attempts || !(this.#cfg.now() < Date.parse(row.terms.workBy));
  }

  async post(raw: unknown, admit: Admit = free): Promise<Result<VerdictReceipt, VerdictProblem>> {
    const parsed = readVerdictPost(raw);
    if (!parsed.ok) return parsed;
    const p = parsed.value;
    if (p.terms.adjudicator.toLowerCase() !== this.address) return no('not_your_turn', `these terms name adjudicator ${p.terms.adjudicator}; this service judges as ${this.address}. Send them to the adjudicator they name`);
    const signed = await Promise.all([verifyVerdictTerms(p.terms, p.signatures.buyer, 'buyer'), verifyVerdictTerms(p.terms, p.signatures.seller, 'seller')]);
    if (!signed[0] || !signed[1]) return no('invalid_signature', `the ${signed[0] ? 'seller' : 'buyer'} did not sign these terms: both sides sign VerdictTerms under the domain "Signed Verdict", version 1`);
    const id = verdictTermsId(p.terms);
    return this.#locked(id, async () => {
      let row: VerdictRow | undefined;
      try {
        row = await this.#row(id);
      } catch (e) {
        return no('adjudicator_unavailable', `${this.#cfg.name} could not read its record of these terms (${errorClass(e)}); nothing was judged, send the same request again`);
      }
      const fresh = row ? parsed : parseVerdictPost(raw);
      if (!fresh.ok) return fresh;
      return p.work ? this.#work(id, p, p.work, row, admit) : this.#terms(id, p, row, admit);
    });
  }

  async #terms(id: Hex32, p: VerdictPost, row: VerdictRow | undefined, admit: Admit): Promise<Result<VerdictReceipt, VerdictProblem>> {
    if (row) return ok({ termsId: id, state: 'accepted', acceptance: row.acceptance });
    const opened = await this.#readable(p.terms);
    if (!opened.ok) return opened;
    const unfit = this.#unfit(id, opened.value);
    if (unfit) return err(unfit);
    const take = await admit('terms');
    if (!take.ok) return take;
    let kept = false;
    try {
      const secret = makeDealSecret(this.#cfg.random);
      const { attempts } = p.terms;
      const acceptance = await signVerdictAcceptance(this.#cfg.signingKey, {
        termsId: id,
        adjudicator: this.address,
        seedCommitment: verdictSeedOf(verdictSeedBase(this.#cfg.seedSecret, id), attempts, 0),
        workEncryptionPublicKey: secret.publicKey,
        panelSize: this.#cfg.policy.panelSize,
        minFamilies: this.#cfg.policy.minFamilies,
        acceptedAt: wholeSecond(this.#cfg.now()),
      });
      await this.#cfg.store.put(id, { terms: hashedVerdictTerms(p.terms), signatures: p.signatures, acceptance, secret, decided: [] });
      this.#keysUntil.set(id, Date.parse(p.terms.workBy));
      kept = true;
      return ok({ termsId: id, state: 'accepted', acceptance });
    } catch (e) {
      return no('adjudicator_unavailable', `${this.#cfg.name} could not keep its acceptance (${errorClass(e)}); send the terms again`);
    } finally {
      await take.value(kept);
    }
  }

  async #readable(sealed: VerdictTermsSealed): Promise<Result<VerdictTerms, VerdictProblem>> {
    return openVerdictTerms(sealed, this.address, this.#cfg.encryptionSecretKey);
  }

  #unfit(id: Hex32, t: VerdictTerms): VerdictProblem | null {
    const { name, policy, registry, kept } = this.#cfg;
    if (!(this.#cfg.now() < Date.parse(t.workBy))) return problem('deadline_passed', `workBy ${t.workBy} has passed`);
    if (t.attempts > this.#maxAttempts) return problem('adjudicator_unavailable', `${name} judges at most ${this.#maxAttempts} attempts under one set of terms, and these allow ${t.attempts}`);
    const changed = this.#changed(t);
    if (changed) return changed;
    const { deterministicChecks: checks, rubric, sealedChecks } = t.acceptance;
    if (checks.some((c) => !CHECK_TYPES.has(c.type))) return problem('adjudicator_unavailable', `${name} does not run a check kind these terms name`);
    if (checks.some((c) => c.type === 'reference_row_match_min' || c.type === 'files_present') || sealedChecks) return problem('adjudicator_unavailable', `${name} runs no check in a signed verdict that needs a second file`);
    const badRubric = validateRubric(rubric);
    if (badRubric) return problem('invalid_terms', 'the rubric cannot be scored as written');
    const seats = selectPanel({ registry, seed: id, commitmentId: id, size: policy.panelSize, minFamilies: policy.minFamilies });
    if (!seats.ok) return problem('adjudicator_unavailable', `${name} cannot seat its panel: ${seats.error}`);
    const bound = checkPolicyBinding(policy, t.policyHash, kept);
    return bound.ok ? null : bound.error;
  }

  #changed(t: Pick<VerdictTermsHashed, 'policyHash' | 'registryHash'>): VerdictProblem | null {
    const { name, policy, registry, kept } = this.#cfg;
    if (t.policyHash !== policyHashOf(policy)) return problem('policy_mismatch', `${name} judges under policy ${policyHashOf(policy)} now, and these terms name ${t.policyHash}. Sign new terms with the current one`);
    if (t.registryHash !== registry.hash) return problem('registry_mismatch', `${name} uses judge registry ${registry.hash} now, and these terms name ${t.registryHash}. Sign new terms with the current one`);
    return registryMarkProblem(registry.hash, kept);
  }

  async #work(id: Hex32, p: VerdictPost, work: SealedWork, row: VerdictRow | undefined, admit: Admit): Promise<Result<VerdictReceipt, VerdictProblem>> {
    if (!row) return no('invalid_state', 'these terms have no acceptance yet. Send the terms without work first: the seller signs its work over the acceptance, and seals it to the key the acceptance names');
    const { message } = work;
    const receipt = (state: VerdictReceipt['state']) => ok<VerdictReceipt>({ termsId: id, state, acceptance: row.acceptance });
    if (message.termsId !== id || message.acceptanceId !== verdictAcceptanceId(row.acceptance)) return no('invalid_terms', 'the work message names other terms or another acceptance');
    if (!(await verifyVerdictWork(message, p.terms.seller))) return no('invalid_signature', 'the work message is not signed by the seller these terms name');
    if (row.decided.some((d) => d.work.workSha256 === message.workSha256)) return receipt('decided');
    const running = this.#running.get(id);
    if (running) return running.workSha256 === message.workSha256 ? receipt('judging') : no('invalid_state', 'another piece of work is being judged under these terms. Wait for its verdict');
    if (this.#ended(row)) return no('invalid_state', `these terms take no more work: ${row.decided.at(-1)?.verdict.outcome === 'accept' ? 'the judges accepted an earlier piece' : row.decided.length >= row.terms.attempts ? `all ${row.terms.attempts} attempts are used` : `workBy ${row.terms.workBy} has passed`}`);
    if (this.#running.size + this.#starting >= (this.#cfg.atOnce ?? DEFAULT_VERDICTS_AT_ONCE)) return no('adjudicator_unavailable', `${this.#cfg.name} is judging as much work as it takes at once. No attempt was used; send the same work again in a minute`);
    const changed = this.#changed(row.terms);
    if (changed) return err(changed);
    this.#starting++;
    try {
      return await this.#start(id, p, work, row, admit);
    } finally {
      this.#starting--;
    }
  }

  async #start(id: Hex32, p: VerdictPost, work: SealedWork, row: VerdictRow, admit: Admit): Promise<Result<VerdictReceipt, VerdictProblem>> {
    const { message } = work;
    const terms = await this.#readable(p.terms);
    if (!terms.ok) return terms;
    const read = await this.#open(work, row, terms.value);
    if (!read.ok) return read;
    const take = await admit('work');
    if (!take.ok) return take;
    const answered = this.#answeredFor(id, message.workSha256, row.decided.length + 1);
    const needsPanel = terms.value.acceptance.rubric.criteria.length > 0 && !answered;
    let held: Result<ReservedPanel, VerdictProblem>;
    try {
      held = needsPanel && this.#cfg.reserve ? await this.#cfg.reserve(this.#cfg.policy.panelSize) : ok({ provider: this.#cfg.provider, done: async () => undefined });
    } catch (e) {
      held = no('adjudicator_unavailable', `${this.#cfg.name} could not check its limit on judge calls (${errorClass(e)}). No attempt was used; send the same work again`);
    }
    if (!held.ok) {
      await take.value(false);
      return held;
    }
    const reserved = held.value;
    const marked: VerdictRow = row.judging === message.workSha256 ? row : { ...row, judging: message.workSha256 };
    const from = marked === row ? row : await this.#cfg.store.put(id, marked).then(
          () => marked,
          () => row,
        );
    this.#problems.delete(id);
    const done = this.#judge(id, message, from, terms.value, read.value, reserved.provider)
      .catch((e) => `the judging stopped (${errorClass(e)})`)
      .then((result) =>
        this.#locked(id, async () => {
          const stopped = typeof result === 'string';
          if (stopped) this.#problems.set(id, `${result}. It used no attempt; send the same work again`);
          else {
            await this.#keep(id, from, result);
            this.#answered.delete(id);
          }
          this.#running.delete(id);
          await reserved.done().catch(() => undefined);
          await take.value(!stopped).catch(() => undefined);
        }),
      );
    this.#running.set(id, { workSha256: message.workSha256, done });
    return ok({ termsId: id, state: 'judging', acceptance: row.acceptance });
  }

  #answeredFor(id: Hex32, workSha256: string, attempt: number): JudgmentDraft | undefined {
    return this.#answered.get(id)?.find((a) => a.workSha256 === workSha256 && a.attempt === attempt)?.draft;
  }

  #retired(): boolean {
    return this.#cfg.alive?.() === false;
  }

  async #keep(id: Hex32, judgedFrom: VerdictRow, decided: DecidedWork): Promise<void> {
    if (this.#retired()) return;
    const row = (await this.#row(id).catch(() => undefined)) ?? judgedFrom;
    if (this.#retired() || row.decided.length !== judgedFrom.decided.length) return;
    const { judging: _judged, ...rest } = row; // eslint-disable-line @typescript-eslint/no-unused-vars
    const next: VerdictRow = { ...rest, decided: [...row.decided, decided] };
    if (this.#ended(next)) {
      delete next.secret;
      this.#keysUntil.delete(id);
    }
    this.#unsaved.set(id, next);
    await this.#row(id).catch(() => undefined);
  }

  async #open(work: SealedWork, row: VerdictRow, terms: VerdictTerms): Promise<Result<Intaken, VerdictProblem>> {
    const secret = row.secret;
    if (!secret) return no('adjudicator_unavailable', `${this.#cfg.name} no longer holds the key for this work`);
    const ciphertext = new Uint8Array(Buffer.from(work.ciphertext, 'base64url'));
    if (ciphertext.length > MAX_VERDICT_WORK_BYTES + 28) return no('payload_too_large', `this service judges work of at most ${MAX_VERDICT_WORK_BYTES} bytes`);
    const { workSha256, mime } = work.message;
    const read = await intake({
      delivery: { plaintextMime: mime, plaintextSha256: workSha256, ciphertext: { sha256: sha256(ciphertext) }, encryptedKeys: [work.key] } as unknown as Delivery,
      ciphertext,
      recipient: this.address,
      format: terms.deliverable.format,
      unwrapKey: async (key) => unwrapKey(key, dealSecretBytes(secret)).exportBytes(),
      open: (ct, key) => openContent(ct, ContentKey.fromBytes(key), workSha256),
    });
    return read.ok ? read : no(read.error.code === 'payload_too_large' ? 'payload_too_large' : 'invalid_terms', `${this.#cfg.name} cannot read this work (${read.error.code}), so it judged nothing and no attempt is used. Seal the bytes the message hashes to the acceptance's workEncryptionPublicKey`);
  }

  async #judge(id: Hex32, work: SealedWork['message'], row: VerdictRow, terms: VerdictTerms, read: Intaken, provider: JudgeProvider): Promise<string | DecidedWork> {
    const { policy, registry, signingKey, kept, random, seedSecret } = this.#cfg;
    const acceptance = namedByPosition(terms.acceptance);
    const bound = checkPolicyBinding(policy, terms.policyHash, kept);
    if (!bound.ok) return 'the policy these terms name is not one this build judges under';
    const { attempts } = terms;
    const attempt = row.decided.length + 1;
    const workId = verdictWorkId(work);
    const seed = verdictSeedOf(verdictSeedBase(seedSecret, id), attempts, attempt);
    const plan = panelPlan({ registry, seed, commitmentId: workId, size: policy.panelSize, minFamilies: policy.minFamilies, criteria: acceptance.rubric.criteria });
    if (!plan.ok) return 'the panel could not be seated';
    const answered = this.#answeredFor(id, work.workSha256, attempt);
    const run = answered
      ? ok(answered)
      : await runPipeline({
          intake: read,
          acceptance,
          deliverable: { description: terms.deliverable.description, format: terms.deliverable.format },
          policy: { ...roleNumbers(policy, false), minFamilies: policy.minFamilies, rationaleMaxChars: policy.rationaleMaxChars, acceptSupermajority: policy.acceptSupermajority, rejectSupermajority: policy.rejectSupermajority },
          seats: plan.value.seats,
          registry: plan.value.registry,
          provider,
          versions: bound.value.versions,
          nonces: plan.value.nonces,
          criteriaFor: plan.value.criteriaFor,
          sampleSeed: plan.value.sampleSeed,
          template: 'first-instance',
        });
    if (!run.ok) return 'the checks could not run on these terms';
    const draft = run.value;
    const others = (this.#answered.get(id) ?? []).filter((a) => a.attempt === attempt && a.workSha256 !== work.workSha256);
    this.#answered.set(id, [...others.slice(-(MAX_ANSWERS_HELD - 1)), { workSha256: work.workSha256, attempt, draft }]);
    const { weightedScore, ...aggregate } = draft.aggregate;
    const decidedAt = wholeSecond(this.#cfg.now());
    const { intake: taken, deterministic, screen, panel, aggregate: result, notes } = await sealJudgment(
      {
        ...verdictNotesRef({ termsId: id, attempt, adjudicator: this.address }),
        deliveryHash: workId,
        intake: draft.intake,
        deterministic: draft.deterministic,
        screen: draft.screen,
        panel: { policyId: policy.id, policyHash: terms.policyHash, seedSource: 'commit-reveal', seedCommitment: row.acceptance.seedCommitment, seed, ran: draft.panel.ran, members: draft.panel.members, ...(draft.panel.numbers ? { numbers: draft.panel.numbers } : {}) },
        aggregate: { ...aggregate, ...(weightedScore !== undefined ? { weightedScore } : {}) },
        decidedAt,
      },
      [{ recipient: terms.buyer, publicKey: terms.buyerEncryptionPublicKey }, { recipient: terms.seller, publicKey: terms.sellerEncryptionPublicKey }],
      random,
    );
    const record: VerdictRecord = { intake: taken, deterministic, screen, panel, aggregate: result, ...(notes ? { notes } : {}) };
    const verdict = await signVerdict(signingKey, {
      termsId: id,
      acceptanceId: work.acceptanceId,
      workId,
      adjudicator: this.address,
      attempt,
      attempts,
      outcome: verdictOutcomeOf(result.decision),
      seed,
      recordHash: verdictRecordHash(record),
      decidedAt,
    });
    return { work, verdict, record };
  }

  async read(header: string | undefined, termsId: Hex32): Promise<Result<VerdictView, VerdictProblem>> {
    const token = header === undefined ? null : parseVerdictReadHeader(header);
    if (!token || token.termsId !== termsId || !(this.#cfg.now() < Date.parse(token.expiresAt)) || !(await verifyVerdictRead(token))) {
      return no('unauthorized', 'a signed verdict is read only by its buyer or seller: send Authorization: Signed-Verdict-Read <base64url of a signed VerdictRead> for these terms, unexpired');
    }
    const viewer = token.viewer.toLowerCase();
    const party = (r: VerdictRow | undefined): r is VerdictRow => r !== undefined && (viewer === r.terms.buyer.toLowerCase() || viewer === r.terms.seller.toLowerCase());
    let row: VerdictRow | undefined;
    try {
      row = this.#unsaved.get(termsId) ?? (await this.#cfg.store.get(termsId));
      if (party(row)) row = await this.#locked(termsId, () => this.#row(termsId));
    } catch (e) {
      return no('adjudicator_unavailable', `${this.#cfg.name} could not read its records (${errorClass(e)}); ask again`);
    }
    if (!party(row)) return no('not_found', 'this service holds no verdict terms with this ID for this reader');
    const judging = this.#running.has(termsId);
    const lost = row.judging !== undefined && !judging ? `the last piece of work was not judged to the end: the service stopped while it judged. It used no attempt; ${this.#ended(row) ? 'these terms take no more work' : 'send the same work again'}` : undefined;
    const stopped = this.#problems.get(termsId) ?? lost;
    return ok({
      termsId,
      state: judging ? 'judging' : this.#ended(row) ? 'ended' : 'waiting_for_work',
      acceptance: row.acceptance,
      attempts: row.terms.attempts,
      attemptsUsed: row.decided.length,
      verdicts: row.decided,
      ...(stopped && !judging ? { problem: stopped } : {}),
    });
  }

  async sweep(): Promise<number> {
    let erased = 0;
    for (const { termsId, workBy } of await this.#cfg.store.open()) {
      if (this.#cfg.now() < Date.parse(workBy) || this.#running.has(termsId)) continue;
      await this.#locked(termsId, async () => {
        const row = await this.#row(termsId);
        if (!row?.secret || this.#running.has(termsId)) return;
        const { secret: _erased, ...rest } = row; // eslint-disable-line @typescript-eslint/no-unused-vars
        await this.#cfg.store.put(termsId, rest);
        this.#problems.delete(termsId);
        this.#answered.delete(termsId);
        this.#keysUntil.delete(termsId);
        erased++;
      });
    }
    return erased;
  }

  async idle(): Promise<void> {
    await Promise.all([...this.#running.values()].map((r) => r.done));
  }
}
