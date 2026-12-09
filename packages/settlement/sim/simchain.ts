import {
  hashedTermsOf,
  isPruned,
  isSealed,
  pruneTerms,
  beaconRoundFor,
  canonicalKeccak,
  deliveryHash,
  holdbackDomain,
  MAINNET_CHAIN_IDS,
  contractSignerRule,
  recoversFrom,
  standingApproval,
  mulBps,
  offer,
  postedDeliveryHash,
  problem,
  splitBps,
  step,
  termsOf,
  toTimestamp,
  verifyMessage,
  verifyMutualSettlement,
  verifyTerms,
  type Address,
  type AnyCommitment,
  type AnyCommitmentTerms,
  type PrunedCommitmentTerms,
  type BeaconFact,
  type Club,
  type Commitment,
  type CommitmentStateView,
  type Delivery,
  type EncryptedKey,
  type EscrowEvent,
  type EscrowState,
  type Hex32,
  type Mandate,
  type Problem,
  type Scope,
  type SettlementEvent,
  type SettlementEventType,
  type SettlementProfile,
  type SignableMessage,
  type SignerCheck,
  type Timestamp,
  type TokenAmount,
} from '@holdback/core';
import { encodePacked, keccak256 } from 'viem';
import type { DryRunSubmission, Settlement, StateOptions, Submission, SubmitOptions, SubmitResult, TimeoutKind } from '../src/interface.js';
import { oversizedPartySignature, Refusal, refuse, toJson } from '../src/util.js';

export interface Genesis {
  start: Timestamp;
  simSeed: Hex32;
  chainId: number;
  token: string;
  clubs: Club[];
  mandates: Mandate[];
  members: Array<{ clubId: string; member: Address }>;
  balances: Record<Address, string>;
  bonds: Record<Address, { junior: string; senior: string }>;
  gasBuffer?: string;
  expiryMarginSec?: number;
  /**
   * The protocol this SimChain enforces (T-378): `full` (the default) keeps party appeals and bonds, for `pnpm snap` and the
   * SimChain-only fixtures; `phase_one` runs core's phase-one profile, as the contracts do (ADR-0031 §8), for the local
   * worlds partners rehearse on, so a local rehearsal refuses what the chain refuses. On `phase_one` no bond is reserved.
   */
  profile?: SettlementProfile;
  contracts?: SimContract[];
}

export type SimContract = { address: Address; kind: 'wallet'; owner: Address } | { address: Address; kind: 'standing_seller'; key: Address; revoked?: Hex32[]; retired?: boolean };

export const DEFAULT_EXPIRY_MARGIN_SEC = 86_400;

const SIM_CODE = '0xfe';

export function authorizationExpiry(terms: AnyCommitmentTerms, marginSec: number = DEFAULT_EXPIRY_MARGIN_SEC): Timestamp {
  return toTimestamp(Date.parse(terms.timing.fallbackBy) + (terms.timing.appealDecideSec + marginSec) * 1000);
}

export type JournalEntry =
  | { op: 'submit'; submission: Submission; options: SubmitOptions; body?: Hex32 }
  | { op: 'advance'; seconds: number }
  | { op: 'faucet'; address: Address; amount: string }
  | { op: 'admit'; mandate: Mandate }
  | { op: 'prune'; commitmentId: Hex32 };

const MAINNETS: ReadonlySet<number> = new Set(MAINNET_CHAIN_IDS);
const GENESIS_HASH: Hex32 = `0x${'00'.repeat(32)}`;
const ALL_BPS = 10000n;
const HALF_BPS = 5000n;
const UINT256_MAX = (2n ** 256n - 1n).toString();

function offeredTerms(c: AnyCommitment): AnyCommitmentTerms | PrunedCommitmentTerms {
  if (!isPruned(c)) return termsOf(c);
  const t = { ...termsOf(c as unknown as Commitment) } as Record<string, unknown>;
  delete t['deliverable'];
  delete t['acceptance'];
  return { ...t, prunedTerms: c.prunedTerms } as PrunedCommitmentTerms;
}

interface Rec {
  state: EscrowState;
  club: Club;
  reservations: Record<string, bigint>;
  held: EncryptedKey[];
  released: EncryptedKey[];
  appealClosedAt?: Timestamp;
  lastEventSeq: number;
  updatedAt: Timestamp;
}

type Posting = { from: string; to: string; amount: TokenAmount; why: string };

const lc = (a: string): string => a.toLowerCase();
const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);
const signedEnvelope = (k: EncryptedKey): EncryptedKey => ({
  recipient: k.recipient,
  scheme: k.scheme,
  ciphertext: k.ciphertext,
  ...(k.unlock ? { unlock: { kind: k.unlock.kind, ...(k.unlock.round !== undefined ? { round: k.unlock.round } : {}) } } : {}),
});
const sealedFor = (recipient: Address, k: { scheme: EncryptedKey['scheme']; ciphertext: EncryptedKey['ciphertext'] }): EncryptedKey => ({ recipient, scheme: k.scheme, ciphertext: k.ciphertext });

interface Stores {
  ledger: Map<string, bigint>;
  recs: Map<Hex32, Rec>;
  nonces: Set<string>;
  reserved: Map<string, bigint>;
  spent: Map<string, bigint>;
  log: SettlementEvent[];
}

class Tx {
  readonly ledger = new Map<string, bigint>();
  readonly recs = new Map<Hex32, Rec>();
  readonly nonces = new Set<string>();
  readonly reserved = new Map<string, bigint>();
  readonly spent = new Map<string, bigint>();
  readonly events: SettlementEvent[] = [];

  constructor(
    private readonly base: Stores,
    readonly at: Timestamp,
    readonly via: string,
    private readonly token: string,
  ) {}

  bal(account: string): bigint {
    return this.ledger.get(account) ?? this.base.ledger.get(account) ?? 0n;
  }
  rec(id: Hex32): Rec | undefined {
    return this.recs.get(id) ?? this.base.recs.get(id);
  }
  setRec(id: Hex32, r: Rec): void {
    this.recs.set(id, r);
  }
  nonceUsed(key: string): boolean {
    return this.nonces.has(key) || this.base.nonces.has(key);
  }
  useNonce(key: string): void {
    if (this.nonceUsed(key)) refuse('nonce_reused', `nonce ${key} was used before`);
    this.nonces.add(key);
  }
  reservedOf(a: string): bigint {
    return this.reserved.get(lc(a)) ?? this.base.reserved.get(lc(a)) ?? 0n;
  }
  spentOf(key: string): bigint {
    return this.spent.get(key) ?? this.base.spent.get(key) ?? 0n;
  }
  amount(v: bigint): TokenAmount {
    return { token: this.token, amount: v.toString() as TokenAmount['amount'] };
  }

  post(from: string, to: string, amount: bigint, why: string, into: Posting[]): void {
    if (amount < 0n) refuse('invalid_terms', `negative posting ${why}`);
    if (amount === 0n) return;
    const have = this.bal(from);
    if (have < amount) refuse('insufficient_funds', `${from} holds ${have}, needs ${amount} for ${why}`);
    this.ledger.set(from, have - amount);
    this.ledger.set(to, this.bal(to) + amount);
    into.push({ from, to, amount: this.amount(amount), why });
  }

  emit(type: SettlementEventType, commitmentId: Hex32 | undefined, actor: Address | 'anyone', payload: Record<string, unknown>): SettlementEvent {
    const prev = this.events.at(-1) ?? this.base.log.at(-1);
    const body = {
      seq: (prev?.seq ?? -1) + 1,
      type,
      ...(commitmentId ? { commitmentId } : {}),
      at: this.at,
      actor,
      submittedVia: this.via,
      payload: toJson(payload) as Record<string, unknown>,
      prevHash: prev?.hash ?? GENESIS_HASH,
    };
    const event = { ...body, hash: canonicalKeccak(body) } as SettlementEvent;
    this.events.push(event);
    return event;
  }

  commit(): void {
    for (const [k, v] of this.ledger) this.base.ledger.set(k, v);
    for (const [k, v] of this.recs) this.base.recs.set(k, v);
    for (const k of this.nonces) this.base.nonces.add(k);
    for (const [k, v] of this.reserved) this.base.reserved.set(k, v);
    for (const [k, v] of this.spent) this.base.spent.set(k, v);
    this.base.log.push(...this.events);
  }
}

export const account = {
  party: (a: string) => lc(a),
  escrow: (id: Hex32) => `escrow:${id}`,
  appealBond: (id: Hex32) => `appealbond:${id}`,
  appealFee: (id: Hex32) => `appealfee:${id}`,
  junior: (a: string) => `bond:${lc(a)}:junior`,
  senior: (a: string) => `bond:${lc(a)}:senior`,
};

const PARTY_KINDS = new Set<Submission['kind']>(['offer', 'agree', 'fund', 'agree_and_fund', 'deliver', 'early_accept', 'appeal', 'mutual_settle']);

const TRIGGER_EVENT: Record<Exclude<TimeoutKind, 'settle'>, EscrowEvent['type']> = {
  expire_offer: 'expire',
  reclaim: 'reclaim',
  fallback: 'trigger_fallback',
  default: 'trigger_default',
  apply_default: 'apply_default_outcome',
  appeal_expiry: 'expire_appeal',
};

export class SimChain implements Settlement {
  readonly kind = 'sim' as const;
  readonly beaconMarginSec = 0;
  private readonly domain;
  private readonly w: Stores = { ledger: new Map(), recs: new Map(), nonces: new Set(), reserved: new Map(), spent: new Map(), log: [] };
  private readonly idempotency = new Map<string, { body: Hex32; result: Extract<SubmitResult, { ok: true }> }>();
  private readonly entries: JournalEntry[] = [];
  private readonly rewritten = new Set<number>();
  private replaying = false;
  private readonly mandates = new Map<string, Mandate>();
  private readonly contracts = new Map<string, SimContract>();
  private readonly ready: Promise<Problem | null>;
  private queue: Promise<unknown> = Promise.resolve();
  private clockMs: number;
  private mintedTotal = 0n;

  constructor(readonly genesis: Genesis) {
    if (MAINNETS.has(genesis.chainId)) throw new RangeError(`SimChain refuses mainnet chain ID ${genesis.chainId} (hard rule: no real money)`);
    const start = Date.parse(genesis.start);
    if (!Number.isFinite(start) || start % 1000 !== 0) throw new RangeError(`genesis start ${genesis.start} must be a whole-second timestamp`);
    this.clockMs = start;
    this.domain = holdbackDomain(genesis.chainId);
    for (const [a, v] of Object.entries(genesis.balances)) this.mint(account.party(a), BigInt(v));
    for (const [a, b] of Object.entries(genesis.bonds)) {
      this.mint(account.junior(a), BigInt(b.junior));
      this.mint(account.senior(a), BigInt(b.senior));
    }
    for (const m of genesis.mandates) this.mandates.set(`${lc(m.agent)}|${m.clubId}`, m);
    for (const c of genesis.contracts ?? []) this.contracts.set(lc(c.address), c);
    this.ready = this.verifyGenesis();
  }

  signerCheck(): SignerCheck {
    return contractSignerRule({
      code: async (a) => (this.contracts.has(lc(a)) ? SIM_CODE : '0x'),
      isValidSignature: async (a, digest, signature) => {
        const c = this.contracts.get(lc(a));
        if (c?.kind === 'wallet') return recoversFrom(digest, signature, c.owner);
        if (c?.kind === 'standing_seller') {
          const n = (signature.length - 2) / 2;
          if (n === 64 || n === 65) return recoversFrom(digest, signature, c.key);
          return standingApproval(c, this.domain, this.genesis.chainId, this.now(), digest, signature);
        }
        return false;
      },
    });
  }

  private async verifyGenesis(): Promise<Problem | null> {
    for (const m of this.genesis.mandates) {
      if (!(await verifyMessage(this.domain, { ...m, type: 'Mandate' }, m.principal))) return problem('invalid_signature', `the mandate for ${m.agent} is not signed by ${m.principal}`);
    }
    return null;
  }

  private mint(acct: string, amount: bigint): void {
    if (amount < 0n) throw new RangeError('cannot mint a negative amount');
    this.w.ledger.set(acct, (this.w.ledger.get(acct) ?? 0n) + amount);
    this.mintedTotal += amount;
  }

  now(): Timestamp {
    return toTimestamp(this.clockMs);
  }

  advance(seconds: number): void {
    if (!Number.isSafeInteger(seconds) || seconds < 0) throw new RangeError(`advance takes whole non-negative seconds, got ${seconds}`);
    this.clockMs += seconds * 1000;
    this.entries.push({ op: 'advance', seconds });
  }

  advanceTo(ts: Timestamp): void {
    const target = Math.ceil(Date.parse(ts) / 1000) * 1000;
    if (target > this.clockMs) this.advance((target - this.clockMs) / 1000);
  }

  faucet(address: Address, amount: bigint): void {
    this.mint(account.party(address), amount);
    this.entries.push({ op: 'faucet', address, amount: amount.toString() });
  }

  async admit(mandate: Mandate): Promise<Problem | null> {
    if (!this.genesis.clubs.some((c) => c.id === mandate.clubId)) return problem('not_found', `no club ${mandate.clubId}`);
    if (!(await verifyMessage(this.domain, { ...mandate, type: 'Mandate' }, mandate.principal))) return problem('invalid_signature', `the mandate for ${mandate.agent} is not signed by ${mandate.principal}`);
    this.mandates.set(`${lc(mandate.agent)}|${mandate.clubId}`, structuredClone(mandate));
    this.entries.push({ op: 'admit', mandate: structuredClone(mandate) });
    return null;
  }

  agentMandates(): Mandate[] {
    return structuredClone([...this.mandates.values()]);
  }

  beacon(round: number): Hex32 | null {
    if (!Number.isSafeInteger(round) || round < 0 || round > Math.floor(this.clockMs / 1000)) return null;
    return keccak256(encodePacked(['bytes32', 'uint64'], [this.genesis.simSeed, BigInt(round)]));
  }

  escrowState(id: Hex32): EscrowState | null {
    return this.w.recs.get(id)?.state ?? null;
  }

  pool(a: Address): { junior: bigint; senior: bigint; reserved: bigint } {
    return { junior: this.w.ledger.get(account.junior(a)) ?? 0n, senior: this.w.ledger.get(account.senior(a)) ?? 0n, reserved: this.w.reserved.get(lc(a)) ?? 0n };
  }

  ledger(): Record<string, bigint> {
    return Object.fromEntries([...this.w.ledger].filter(([, v]) => v !== 0n));
  }

  minted(): bigint {
    return this.mintedTotal;
  }

  reservations(): Array<{ commitmentId: Hex32; adjudicator: string; amount: bigint }> {
    return [...this.w.recs].flatMap(([commitmentId, r]) => Object.entries(r.reservations).map(([adjudicator, amount]) => ({ commitmentId, adjudicator, amount })));
  }

  log(): SettlementEvent[] {
    return [...this.w.log];
  }

  journal(from = 0): JournalEntry[] {
    return structuredClone(this.entries.slice(from));
  }

  journalLength(): number {
    return this.entries.length;
  }

  takeRewrites(): Array<{ index: number; entry: JournalEntry }> {
    const out = [...this.rewritten].sort((a, b) => a - b).map((index) => ({ index, entry: structuredClone(this.entries[index]!) }));
    this.rewritten.clear();
    return out;
  }

  digest(): Hex32 {
    const sorted = <V>(m: Map<string, V>) => [...m].sort(([a], [b]) => (a < b ? -1 : 1));
    return canonicalKeccak(
      toJson({
        clock: this.clockMs,
        ledger: sorted(this.w.ledger),
        recs: sorted(this.w.recs),
        nonces: [...this.w.nonces].sort(),
        reserved: sorted(this.w.reserved),
        spent: sorted(this.w.spent),
        idempotency: sorted(this.idempotency).map(([k, v]) => [k, v.body]),
        head: this.w.log.at(-1)?.hash ?? GENESIS_HASH,
        events: this.w.log.length,
      }),
    );
  }

  static verifyLog(events: readonly SettlementEvent[]): boolean {
    let prev: Hex32 = GENESIS_HASH;
    for (const [i, e] of events.entries()) {
      const { hash, ...body } = e;
      if (e.seq !== i || e.prevHash !== prev || canonicalKeccak(body) !== hash) return false;
      prev = hash;
    }
    return true;
  }

  static async replay(genesis: Genesis, journal: readonly JournalEntry[]): Promise<SimChain> {
    const chain = new SimChain(genesis);
    chain.replaying = true;
    for (const [i, e] of journal.entries()) {
      if (e.op === 'advance') chain.advance(e.seconds);
      else if (e.op === 'prune') {
        await chain.pruneSettled(e.commitmentId);
        if (chain.entries.length === i) chain.entries.push(structuredClone(e));
      } else if (e.op === 'faucet') chain.faucet(e.address, BigInt(e.amount));
      else if (e.op === 'admit') {
        const p = await chain.admit(e.mandate);
        if (p) throw new Error(`replay entry ${i} (admit) was refused: ${p.type}: ${p.detail}`);
      } else {
        const r = await chain.enqueue(() => chain.process(e.submission, e.options, false, e.body));
        if (!r.ok) throw new Error(`replay entry ${i} (${e.submission.kind}) was refused: ${r.problem.type}: ${r.problem.detail}`);
      }
    }
    chain.replaying = false;
    return chain;
  }

  terms(id: Hex32): AnyCommitmentTerms | PrunedCommitmentTerms | null {
    return this.w.recs.get(id)?.state.terms ?? null;
  }

  holdsBody(id: Hex32): boolean {
    const t = this.w.recs.get(id)?.state.terms as AnyCommitmentTerms | PrunedCommitmentTerms | undefined;
    return t !== undefined && !isPruned(t) && !isSealed(t);
  }

  pruneSettled(id: Hex32): Promise<{ removed: Array<{ kind: 'terms_body'; body: unknown }>; events: number[] }> {
    return this.enqueue(async () => {
      const rec = this.w.recs.get(id);
      const terms = rec?.state.terms as AnyCommitmentTerms | PrunedCommitmentTerms | undefined;
      if (!rec || !terms || this.finalAt(rec) === null || isPruned(terms) || isSealed(terms)) return { removed: [], events: [] };
      const { pruned, removed } = pruneTerms(terms);
      this.w.recs.set(id, { ...rec, state: { ...rec.state, terms: pruned } as unknown as EscrowState });
      const at = this.entries.findIndex((e) => e.op === 'submit' && e.submission.kind === 'offer' && e.submission.commitment.id === id);
      const offered = this.entries[at];
      if (offered?.op === 'submit' && offered.submission.kind === 'offer' && !isPruned(offered.submission.commitment)) {
        const commitment = pruneTerms(offered.submission.commitment as Commitment).pruned as unknown as AnyCommitment;
        this.entries[at] = { ...offered, submission: { ...offered.submission, commitment }, body: offered.body ?? canonicalKeccak(toJson(offered.submission)) };
        this.rewritten.add(at);
      }
      this.entries.push({ op: 'prune', commitmentId: id });
      return { removed: [{ kind: 'terms_body', body: removed }], events: [] };
    });
  }

  async state(id: Hex32, options: StateOptions = {}): Promise<CommitmentStateView | null> {
    const r = this.w.recs.get(id);
    return r ? this.view(id, r, options.balances === false ? null : (a) => this.w.ledger.get(a) ?? 0n) : null;
  }

  async *events(fromSeq = 0): AsyncIterable<SettlementEvent> {
    for (const e of this.w.log.slice(fromSeq)) yield e;
  }

  async balances(addresses: readonly Address[]): Promise<Record<Address, TokenAmount>> {
    return Object.fromEntries(addresses.map((a) => [a, { token: this.genesis.token, amount: (this.w.ledger.get(account.party(a)) ?? 0n).toString() as TokenAmount['amount'] }]));
  }

  async keysFor(id: Hex32, recipient: Address): Promise<EncryptedKey[]> {
    return (this.w.recs.get(id)?.released ?? []).filter((k) => lc(k.recipient) === lc(recipient));
  }

  submit(submission: Submission, options: SubmitOptions = {}): Promise<SubmitResult> {
    return this.enqueue(() => this.process(submission, options, false));
  }

  validate(submission: DryRunSubmission): Promise<SubmitResult> {
    return this.enqueue(() => this.process(submission as Submission, {}, true));
  }

  trigger(commitmentId: Hex32, timeout: TimeoutKind, options: SubmitOptions = {}): Promise<SubmitResult> {
    return this.submit({ kind: 'trigger', commitmentId, timeout }, options);
  }

  private enqueue<T>(f: () => Promise<T>): Promise<T> {
    const next = this.queue.then(f, f);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async process(submission: Submission, options: SubmitOptions, dryRun: boolean, firstBody?: Hex32): Promise<SubmitResult> {
    const long = oversizedPartySignature(submission as unknown as { kind: string } & Record<string, unknown>);
    if (long) return { ok: false, problem: problem('payload_too_large', long) };
    const genesisProblem = await this.ready;
    if (genesisProblem) return { ok: false, problem: genesisProblem };
    const key = dryRun ? undefined : options.idempotencyKey;
    const body = firstBody ?? canonicalKeccak(toJson(submission));
    if (key !== undefined) {
      const seen = this.idempotency.get(key);
      if (seen) return seen.body === body ? { ...structuredClone(seen.result), replayed: true } : { ok: false, problem: problem('idempotency_conflict', `idempotency key ${key} was used with another body`) };
    }
    let signatureCheck: 'verified' | 'skipped' | 'none';
    try {
      signatureCheck = await this.verifySignatures(submission, dryRun);
    } catch (e) {
      if (e instanceof Refusal) return { ok: false, problem: e.problem };
      throw e;
    }
    const tx = new Tx(this.w, this.now(), options.via ?? 'direct', this.genesis.token);
    let id: Hex32;
    try {
      id = this.apply(tx, submission);
    } catch (e) {
      if (e instanceof Refusal) return { ok: false, problem: e.problem };
      throw e;
    }
    const rec = tx.rec(id)!;
    const finalRec = { ...rec, lastEventSeq: tx.events.at(-1)?.seq ?? rec.lastEventSeq, updatedAt: tx.at };
    tx.setRec(id, finalRec);
    const state = this.view(id, finalRec, (a) => tx.bal(a));
    if (dryRun) return { ok: true, commitmentId: id, state, events: [], replayed: false, dryRun: true, signatureCheck };
    this.assertConserved(tx);
    tx.commit();
    this.entries.push({ op: 'submit', submission: structuredClone(submission), options: { ...options }, ...(firstBody !== undefined ? { body: firstBody } : {}) });
    const result: Extract<SubmitResult, { ok: true }> = { ok: true, commitmentId: id, state, events: tx.events, replayed: false, dryRun: false, signatureCheck };
    if (key !== undefined) this.idempotency.set(key, { body, result: structuredClone(result) });
    return result;
  }

  private assertConserved(tx: Tx): void {
    let delta = 0n;
    for (const [k, v] of tx.ledger) delta += v - (this.w.ledger.get(k) ?? 0n);
    if (delta !== 0n) throw new Error(`SimChain bug: a submission changed the token total by ${delta}`);
  }

  private async sellerAtFunding(id: Hex32, party: SignerCheck): Promise<void> {
    const rec = this.w.recs.get(id);
    if (!rec || !this.contracts.has(lc(rec.state.terms.seller))) return;
    const offered = this.w.log.find((e) => e.type === 'commitment.offered' && e.commitmentId === id);
    const signature = offered?.payload['sellerSignature'];
    if (typeof signature !== 'string' || !(await verifyTerms(this.domain, rec.state.terms, signature as Parameters<typeof verifyTerms>[2], rec.state.terms.seller, party))) {
      refuse('invalid_signature', "the seller's signature on these terms no longer holds at funding: its contract no longer approves them (a template expired, revoked or retired)");
    }
  }

  private async verifySignatures(s: Submission, dryRun: boolean): Promise<'verified' | 'skipped' | 'none'> {
    if (s.kind === 'trigger') return 'none';
    const unsignedParty = dryRun && PARTY_KINDS.has(s.kind) && this.missingSignature(s);
    if (unsignedParty) return 'skipped';
    const party = this.signerCheck();
    const check = async (m: SignableMessage, signer: Address, what: string, byParty = false) => {
      if (!(await verifyMessage(this.domain, m, signer, byParty ? party : undefined))) refuse('invalid_signature', `${what} signature does not recover to ${signer}`);
    };
    const terms = (id: Hex32) => this.w.recs.get(id)?.state.terms ?? refuse('not_found', `no commitment ${id}`);
    switch (s.kind) {
      case 'offer': {
        const t = offeredTerms(s.commitment);
        if (!(await verifyTerms(this.domain, t, s.commitment.signatures.seller, t.seller, party))) refuse('invalid_signature', 'the seller did not sign these terms');
        break;
      }
      case 'adjudicator_accept':
        await check(s.message, s.message.adjudicator, 'AdjudicatorAcceptance');
        break;
      case 'agree':
        await check(s.message, s.message.buyer, 'Agree', true);
        break;
      case 'fund':
        await check(s.message, s.message.from, 'FundingAuthorization');
        await this.sellerAtFunding(s.message.commitmentId, party);
        break;
      case 'agree_and_fund':
        await check(s.agree, s.agree.buyer, 'Agree', true);
        await check(s.funding, s.funding.from, 'FundingAuthorization');
        if (s.operatorFee) await check(s.operatorFee, s.operatorFee.from, 'TransferAuthorization');
        await this.sellerAtFunding(s.agree.commitmentId, party);
        break;
      case 'deliver':
        await check({ ...s.delivery, type: 'Delivery' }, terms(s.delivery.commitmentId).seller, 'Delivery', true);
        break;
      case 'early_accept':
        await check(s.message, s.message.buyer, 'EarlyAccept', true);
        break;
      case 'decide':
        await check(s.message, s.message.adjudicator, 'Decision');
        break;
      case 'appeal':
        await check({ ...s.appeal, type: 'Appeal' }, s.appeal.appellantAddress, 'Appeal', true);
        break;
      case 'mutual_settle': {
        const t = terms(s.message.commitmentId);
        if (!(await verifyMutualSettlement(this.domain, s.message, t.buyer, t.seller, party))) refuse('invalid_signature', 'the settlement is not signed by both the buyer and the seller');
        break;
      }
    }
    return 'verified';
  }

  private missingSignature(s: Submission): boolean {
    const blank = (sig: unknown) => typeof sig !== 'string' || sig === '' || sig === '0x';
    switch (s.kind) {
      case 'offer':
        return blank(s.commitment.signatures?.seller);
      case 'agree_and_fund':
        return blank(s.agree.signature) || blank(s.funding.signature) || (s.operatorFee !== undefined && blank(s.operatorFee.signature));
      case 'deliver':
        return blank(s.delivery.signature);
      case 'appeal':
        return blank(s.appeal.signature);
      case 'mutual_settle':
        return blank(s.message.buyerSignature) || blank(s.message.sellerSignature);
      case 'agree':
      case 'fund':
      case 'early_accept':
        return blank(s.message.signature);
      default:
        return false;
    }
  }

  private scopeFor(agent: Address, clubId: string, deal?: { terms: AnyCommitmentTerms; club: Club | undefined }): Scope {
    const m = this.mandates.get(`${lc(agent)}|${clubId}`);
    if (m) return m.scope;
    if (deal && this.pseudonymous(deal.terms, deal.club)) {
      const { price } = deal.terms;
      return { roles: ['buyer', 'seller'], maxPerCommitment: price, maxDaily: { token: price.token, amount: UINT256_MAX } as TokenAmount, expiresAt: '9999-12-31T23:59:59Z' };
    }
    return refuse('scope_exceeded', `${agent} has no mandate in club ${clubId}`);
  }

  private pseudonymous(terms: AnyCommitmentTerms, club: Club | undefined): boolean {
    return terms.disclosure.level !== 'public' && (club?.rulebook.identityModes.includes('pseudonymous') ?? false);
  }

  private admitted(club: Club, agent: Address, terms?: AnyCommitmentTerms): boolean {
    if (club.rulebook.open) return true;
    if (terms && !this.mandates.has(`${lc(agent)}|${club.id}`) && this.pseudonymous(terms, club)) return true;
    const principal = this.mandates.get(`${lc(agent)}|${club.id}`)?.principal;
    return this.genesis.members.some((m) => m.clubId === club.id && (lc(m.member) === lc(agent) || (principal !== undefined && lc(m.member) === lc(principal))));
  }

  private beforeCaptureExpiry(terms: AnyCommitmentTerms, at: Timestamp, what: string): void {
    const expiry = authorizationExpiry(terms, this.genesis.expiryMarginSec ?? DEFAULT_EXPIRY_MARGIN_SEC);
    if (Date.parse(at) >= Date.parse(expiry)) refuse('deadline_passed', `${what}, and no payment can be captured at or after authorizationExpiry ${expiry}; only a refund remains`);
  }

  get profile(): SettlementProfile {
    return this.genesis.profile ?? 'full';
  }

  private stepped(state: EscrowState, e: EscrowEvent): EscrowState {
    const r = step(state, e, this.profile);
    return r.ok ? r.value : refuse(r.error.type, r.error.detail);
  }

  private reserve(tx: Tx, id: Hex32, a: string, amount: bigint): void {
    if (amount === 0n || this.profile === 'phase_one') return;
    const r = tx.rec(id)!;
    tx.setRec(id, { ...r, reservations: { ...r.reservations, [lc(a)]: (r.reservations[lc(a)] ?? 0n) + amount } });
    tx.reserved.set(lc(a), tx.reservedOf(a) + amount);
  }

  private available(tx: Tx, a: string): bigint {
    return tx.bal(account.junior(a)) + tx.bal(account.senior(a)) - tx.reservedOf(a);
  }

  private reserveUpTo(tx: Tx, id: Hex32, a: string, price: bigint): void {
    const free = this.available(tx, a);
    this.reserve(tx, id, a, min(price, free > 0n ? free : 0n));
  }

  private release(tx: Tx, id: Hex32, a: string): void {
    const r = tx.rec(id)!;
    const held = r.reservations[lc(a)] ?? 0n;
    if (held === 0n) return;
    const rest = { ...r.reservations };
    delete rest[lc(a)];
    tx.setRec(id, { ...r, reservations: rest });
    tx.reserved.set(lc(a), tx.reservedOf(a) - held);
  }

  private releaseAll(tx: Tx, id: Hex32): void {
    for (const a of Object.keys(tx.rec(id)!.reservations)) this.release(tx, id, a);
  }

  private payFromBond(tx: Tx, id: Hex32, a: string, to: string, amount: bigint, reason: 'overturn' | 'default', postings: Posting[]): void {
    const r = tx.rec(id)!;
    const cap = min(amount, r.reservations[lc(a)] ?? 0n);
    const fromJunior = min(cap, tx.bal(account.junior(a)));
    const fromSenior = min(cap - fromJunior, tx.bal(account.senior(a)));
    tx.post(account.junior(a), to, fromJunior, `${reason} payout from junior`, postings);
    tx.post(account.senior(a), to, fromSenior, `${reason} payout from senior`, postings);
    const paid = fromJunior + fromSenior;
    tx.setRec(id, { ...r, reservations: { ...r.reservations, [lc(a)]: (r.reservations[lc(a)] ?? 0n) - paid } });
    tx.reserved.set(lc(a), tx.reservedOf(a) - paid);
    tx.emit('bond.slashed', id, 'anyone', { adjudicator: a, junior: tx.amount(fromJunior), senior: tx.amount(fromSenior), reason });
  }

  private releaseKey(tx: Tx, id: Hex32, envelope: EncryptedKey, actor: Address | 'anyone', path: string): void {
    const r = tx.rec(id)!;
    tx.setRec(id, { ...r, released: [...r.released, envelope] });
    tx.emit('key.released', id, actor, { recipient: envelope.recipient, envelope, path });
  }

  private releaseHeld(tx: Tx, id: Hex32, recipient: Address, actor: Address | 'anyone', path: string): void {
    const env = tx.rec(id)!.held.find((k) => lc(k.recipient) === lc(recipient));
    if (env) this.releaseKey(tx, id, env, actor, path);
  }

  private recOf(tx: Tx, id: Hex32): Rec {
    return tx.rec(id) ?? refuse('not_found', `no commitment ${id}`);
  }

  private setState(tx: Tx, id: Hex32, state: EscrowState): void {
    tx.setRec(id, { ...tx.rec(id)!, state });
  }

  private beaconFact(state: EscrowState, role: 'primary' | 'fallback' | 'appeal'): BeaconFact | null {
    if (role === 'primary') return null;
    const round = beaconRoundFor(state, role);
    const value = round === null ? null : this.beacon(round);
    return round === null || value === null ? null : { round, value };
  }

  private apply(tx: Tx, s: Submission): Hex32 {
    const at = tx.at;
    switch (s.kind) {
      case 'offer': {
        const c = s.commitment;
        if (isPruned(c) && !this.replaying) refuse('invalid_terms', 'an offer carries the bodies of its terms (deliverable and acceptance), not prunedTerms');
        const t = offeredTerms(c) as AnyCommitmentTerms;
        if (tx.rec(c.id)) refuse('invalid_state', `commitment ${c.id} was already offered`);
        const club = this.genesis.clubs.find((k) => k.id === t.clubId && k.rulebookHash === t.rulebookHash);
        const sellerScope = this.scopeFor(t.seller, t.clubId, { terms: t, club });
        const nonce = `${lc(t.seller)}:terms:${t.nonce}`;
        const r = offer({ commitment: c, terms: t, at, sellerScope, rulebook: club?.rulebook ?? null, nonceUsed: tx.nonceUsed(nonce), profile: this.profile });
        if (!r.ok) refuse(r.error.type, r.error.detail);
        tx.useNonce(nonce);
        tx.setRec(c.id, { state: r.ok ? r.value : (undefined as never), club: club!, reservations: {}, held: [], released: [], lastEventSeq: 0, updatedAt: at });
        tx.emit('commitment.offered', c.id, t.seller, { termsHash: c.id, terms: hashedTermsOf(t), sellerSignature: c.signatures.seller });
        return c.id;
      }
      case 'adjudicator_accept': {
        const m = s.message;
        const rec = this.recOf(tx, m.commitmentId);
        tx.useNonce(`${lc(m.adjudicator)}:${m.nonce}`);
        const unencumbered = this.available(tx, m.adjudicator);
        const next = this.stepped(rec.state, { type: 'adjudicator_accept', at, message: m, unencumberedBond: tx.amount(unencumbered > 0n ? unencumbered : 0n) });
        this.setState(tx, m.commitmentId, next);
        const required = mulBps(next.terms.price, ALL_BPS, 'ceil');
        if (!required.ok) refuse('invalid_terms', required.error.kind);
        const need = this.profile === 'phase_one' ? 0n : BigInt(required.ok ? required.value.amount : '0');
        if (unencumbered < need) refuse('coverage_exceeded', `free bond ${unencumbered} is below ${need}`);
        this.reserve(tx, m.commitmentId, m.adjudicator, need);
        tx.emit('adjudicator.accepted', m.commitmentId, m.adjudicator, { seedCommitment: m.seedCommitment, bondReserved: tx.amount(need) });
        return m.commitmentId;
      }
      case 'agree':
        return this.agree(tx, s.message);
      case 'fund':
        return this.fund(tx, s.message);
      case 'agree_and_fund':
        if (s.agree.commitmentId !== s.funding.commitmentId) refuse('invalid_terms', 'agreement and funding name different commitments');
        if (s.operatorFee && s.operatorFee.commitmentId !== s.agree.commitmentId) refuse('invalid_terms', 'the operator fee names another commitment');
        this.agree(tx, s.agree);
        this.fund(tx, s.funding);
        if (s.operatorFee) this.operatorFee(tx, s.operatorFee);
        return s.agree.commitmentId;
      case 'deliver': {
        const d = s.delivery;
        const rec = this.recOf(tx, d.commitmentId);
        const next = this.stepped(rec.state, { type: 'deliver', at, delivery: d });
        tx.setRec(d.commitmentId, { ...rec, state: next, held: d.encryptedKeys.map(signedEnvelope) });
        const primary = next.terms.adjudication.adjudicator;
        tx.emit('delivery.submitted', d.commitmentId, next.terms.seller, {
          attempt: d.attempt,
          deliveryHash: deliveryHash(d),
          plaintextSha256: d.plaintextSha256,
          ciphertext: d.ciphertext,
        });
        this.releaseHeld(tx, d.commitmentId, primary, next.terms.seller, 'delivery');
        return d.commitmentId;
      }
      case 'early_accept': {
        const m = s.message;
        const rec = this.recOf(tx, m.commitmentId);
        tx.useNonce(`${lc(m.buyer)}:${m.nonce}`);
        this.beforeCaptureExpiry(rec.state.terms, at, 'an early accept pays the seller');
        const next = this.stepped(rec.state, { type: 'early_accept', at, message: m });
        this.setState(tx, m.commitmentId, next);
        const { price, adjudication, buyer, buyerPaymentAddress, sellerPayoutAddress } = next.terms;
        const postings: Posting[] = [];
        tx.post(account.escrow(m.commitmentId), account.party(sellerPayoutAddress), BigInt(price.amount), 'price to the seller', postings);
        tx.post(account.escrow(m.commitmentId), account.party(buyerPaymentAddress), BigInt(adjudication.fee.amount), 'fee back to the buyer: no adjudicator judged', postings);
        this.releaseAll(tx, m.commitmentId);
        tx.emit('settlement.released', m.commitmentId, buyer, { via: 'early_accept', postings });
        this.releaseHeld(tx, m.commitmentId, buyer, buyer, 'early_accept');
        return m.commitmentId;
      }
      case 'decide':
        return this.decide(tx, s.message);
      case 'appeal': {
        const p = s.appeal;
        const rec = this.recOf(tx, p.commitmentId);
        const { price } = rec.state.terms;
        const rulebook = rec.club.rulebook;
        const bond = mulBps(price, BigInt(rulebook.appealBondRateBps), 'ceil');
        if (!bond.ok) refuse('invalid_terms', bond.error.kind);
        const next = this.stepped(rec.state, { type: 'file_appeal', at, appeal: p, requiredBond: bond.ok ? bond.value : price, requiredFee: rulebook.appealFee, feePaid: rulebook.appealFee });
        this.setState(tx, p.commitmentId, next);
        const postings: Posting[] = [];
        tx.post(account.party(p.appellantAddress), account.appealBond(p.commitmentId), BigInt(p.bond.amount), 'appeal bond', postings);
        tx.post(account.party(p.appellantAddress), account.appealFee(p.commitmentId), BigInt(rulebook.appealFee.amount), 'appeal fee, held until decided (D21)', postings);
        tx.emit('appeal.filed', p.commitmentId, p.appellantAddress, { appellant: p.appellant, grounds: p.grounds, bond: p.bond, fee: rulebook.appealFee, postings });
        this.releaseHeld(tx, p.commitmentId, next.terms.adjudication.appealAdjudicator, p.appellantAddress, 'appeal');
        return p.commitmentId;
      }
      case 'mutual_settle':
        return this.mutualSettle(tx, s.message, s.delivery);
      case 'trigger':
        return this.trigger_(tx, s.commitmentId, s.timeout);
    }
  }

  private agree(tx: Tx, m: Extract<Submission, { kind: 'agree' }>['message']): Hex32 {
    const rec = this.recOf(tx, m.commitmentId);
    const { terms } = rec.state;
    tx.useNonce(`${lc(m.buyer)}:${m.nonce}`);
    const buyerScope = this.scopeFor(terms.buyer, terms.clubId, { terms, club: rec.club });
    const day = `${lc(terms.buyer)}|${tx.at.slice(0, 10)}`;
    const next = this.stepped(rec.state, { type: 'agree', at: tx.at, message: m, buyerScope, spentToday: tx.amount(tx.spentOf(day)), memberAdmitted: this.admitted(rec.club, terms.buyer, terms) });
    this.setState(tx, m.commitmentId, next);
    tx.spent.set(day, tx.spentOf(day) + BigInt(terms.price.amount));
    tx.emit('commitment.agreed', m.commitmentId, m.buyer, { termsHash: m.commitmentId });
    return m.commitmentId;
  }

  private fund(tx: Tx, m: Extract<Submission, { kind: 'fund' }>['message']): Hex32 {
    const rec = this.recOf(tx, m.commitmentId);
    const { terms } = rec.state;
    if (this.profile === 'phase_one' && Date.parse(tx.at) >= Date.parse(terms.timing.offerExpiresAt)) {
      refuse('deadline_passed', `offerExpiresAt passed at ${terms.timing.offerExpiresAt}: the phase-one contracts fund only before the offer expires (ADR-0031 section 6)`);
    }
    tx.useNonce(`${lc(m.from)}:${m.nonce}`);
    const buyerScope = this.scopeFor(terms.buyer, terms.clubId, { terms, club: rec.club });
    const next = this.stepped(rec.state, {
      type: 'fund',
      at: tx.at,
      message: m,
      buyerScope,
      balance: tx.amount(tx.bal(account.party(m.from))),
      gasBuffer: tx.amount(BigInt(this.genesis.gasBuffer ?? '0')),
    });
    if (next.kind !== 'Held') refuse('invalid_state', `funding led to ${next.kind}`);
    this.setState(tx, m.commitmentId, next);
    const postings: Posting[] = [];
    tx.post(account.party(m.from), account.escrow(m.commitmentId), BigInt(next.kind === 'Held' ? next.hold.amount.amount : '0'), 'hold: price + fee', postings);
    tx.emit('hold.funded', m.commitmentId, m.from, { amount: next.kind === 'Held' ? next.hold.amount : null, postings });
    return m.commitmentId;
  }

  private operatorFee(tx: Tx, m: NonNullable<Extract<Submission, { kind: 'agree_and_fund' }>['operatorFee']>): void {
    const { terms } = this.recOf(tx, m.commitmentId).state;
    if (lc(m.from) !== lc(terms.buyerPaymentAddress)) refuse('invalid_terms', `the operator fee must come from the buyer's payment address ${terms.buyerPaymentAddress}`);
    if (m.token !== terms.price.token) refuse('invalid_terms', `the operator fee is in ${m.token}, not the price token ${terms.price.token}`);
    if (lc(m.to) === lc(m.from)) refuse('invalid_terms', 'the operator fee pays its own payer');
    const at = Date.parse(tx.at);
    if (at < Date.parse(m.validAfter) || at >= Date.parse(m.validBefore) || at >= Date.parse(m.expiresAt)) refuse('deadline_passed', `the operator fee is valid from ${m.validAfter} to ${m.validBefore}`);
    tx.useNonce(`${lc(m.from)}:${m.nonce}`);
    const postings: Posting[] = [];
    tx.post(account.party(m.from), account.party(m.to), BigInt(m.value), 'operator fee: earned at relay, not refunded (ADR-0023)', postings);
    tx.emit('fee.operator', m.commitmentId, m.from, { from: lc(m.from), to: lc(m.to), amount: tx.amount(BigInt(m.value)), postings });
  }

  private decide(tx: Tx, m: Extract<Submission, { kind: 'decide' }>['message']): Hex32 {
    const id = m.commitmentId;
    const rec = this.recOf(tx, id);
    const prev = rec.state;
    tx.useNonce(`${lc(m.adjudicator)}:${m.nonce}`);
    const beacon = this.beaconFact(prev, m.role);
    const next = this.stepped(prev, { type: 'decide', at: tx.at, message: m, beacon });
    const keyed = (m.keyForBuyer?.ciphertext ?? '') !== '';
    if (keyed && (m.outcome !== 'accept' || prev.kind === 'Refunded')) {
      refuse('invalid_terms', prev.kind === 'Refunded' ? 'a decision on a refunded deal carries no key for the buyer' : `a ${m.outcome} decision carries no key for the buyer`);
    }
    const { terms } = next;
    const { price, adjudication, buyer, buyerPaymentAddress, sellerPayoutAddress } = terms;
    const seedSource = m.role === 'primary' ? { seedSource: 'commit-reveal' } : { seedSource: 'beacon', beaconRound: beacon?.round };
    const decidedBy = { role: m.role, outcome: m.outcome, recordHash: m.judgmentRecordHash, ...seedSource };

    if ((prev.kind === 'Released' || prev.kind === 'Refunded') && prev.via.kind === 'first_instance' && prev.via.appeal.kind === 'open') {
      if (next.kind !== 'Released' && next.kind !== 'Refunded') refuse('invalid_state', 'appeal decision changed the escrow state');
      const after = (next as typeof prev).via;
      const verdict = after.kind === 'first_instance' ? after.appeal.kind : 'none';
      tx.setRec(id, { ...rec, state: next, appealClosedAt: tx.at });
      const postings: Posting[] = [];
      const first = prev.via.decision.adjudicator;
      const appeal = prev.via.appeal.appeal;
      tx.post(account.appealFee(id), account.party(adjudication.appealAdjudicator), tx.bal(account.appealFee(id)), 'appeal fee to the appeal adjudicator', postings);
      if (verdict === 'upheld') {
        tx.post(account.appealBond(id), account.junior(first), tx.bal(account.appealBond(id)), 'forfeited appeal bond to junior (ADR-0014 §2a)', postings);
      } else {
        tx.post(account.appealBond(id), account.party(appeal.appellantAddress), tx.bal(account.appealBond(id)), 'appeal bond back to the appellant', postings);
      }
      tx.emit('appeal.decided', id, m.adjudicator, { ...decidedBy, appealState: verdict, postings });
      if (verdict === 'overturned') {
        const wronged = prev.kind === 'Released' ? buyerPaymentAddress : sellerPayoutAddress;
        const bondPostings: Posting[] = [];
        this.payFromBond(tx, id, first, account.party(wronged), BigInt(price.amount), 'overturn', bondPostings);
      }
      this.releaseAll(tx, id);
      if (keyed) this.releaseKey(tx, id, sealedFor(buyer, m.keyForBuyer!), m.adjudicator, 'appeal decision');
      return id;
    }

    if (m.outcome === 'accept' && !keyed) refuse('invalid_terms', 'an accept must carry the content key for the buyer (two-sided hold)');
    if (m.outcome === 'escalate' && !(m.encryptedKeys ?? []).some((k) => lc(k.recipient) === lc(adjudication.appealAdjudicator))) {
      refuse('invalid_terms', 'an escalate decision must carry the appeal adjudicator content key (ADR-0020)');
    }
    tx.setRec(id, { ...rec, state: next });
    const postings: Posting[] = [];
    const escrow = account.escrow(id);
    if (next.kind === 'Released' || next.kind === 'Refunded') {
      const payee = next.kind === 'Released' ? sellerPayoutAddress : buyerPaymentAddress;
      tx.post(escrow, account.party(payee), BigInt(price.amount), next.kind === 'Released' ? 'price to the seller' : 'price back to the buyer', postings);
      tx.post(escrow, account.party(m.adjudicator), BigInt(adjudication.fee.amount), `fee to the ${m.role} adjudicator, whose decision settles`, postings);
      tx.emit('judgment.decided', id, m.adjudicator, decidedBy);
      tx.emit(next.kind === 'Released' ? 'settlement.released' : 'settlement.refunded', id, m.adjudicator, { postings });
      if (m.role === 'appeal') this.releaseAll(tx, id);
      else for (const a of Object.keys(tx.rec(id)!.reservations)) if (a !== lc(m.adjudicator)) this.release(tx, id, a);
      if (next.kind === 'Released') this.releaseKey(tx, id, sealedFor(buyer, m.keyForBuyer!), m.adjudicator, 'decision');
      return id;
    }
    if (next.kind === 'Escalated') {
      this.releaseAll(tx, id);
      this.reserveUpTo(tx, id, adjudication.appealAdjudicator, BigInt(price.amount));
      tx.emit('judgment.decided', id, m.adjudicator, decidedBy);
      const env = (m.encryptedKeys ?? []).find((k) => lc(k.recipient) === lc(adjudication.appealAdjudicator))!;
      this.releaseKey(tx, id, signedEnvelope(env), m.adjudicator, 'escalation');
      return id;
    }
    return refuse('invalid_state', `a decision led to ${next.kind}`);
  }

  private mutualSettle(tx: Tx, m: Extract<Submission, { kind: 'mutual_settle' }>['message'], carried: Delivery | undefined): Hex32 {
    const id = m.commitmentId;
    const rec = this.recOf(tx, id);
    tx.useNonce(`mutual:${id}:${m.nonce}`);
    const prev = rec.state;
    const late = prev.kind === 'Held' && m.releaseKey ? carried : undefined;
    const next = this.stepped(prev, { type: 'mutual_settle', at: tx.at, message: m, rule: rec.club.rulebook.mutualSettlement, ...(late ? { delivery: late } : {}) });
    if (next.kind !== 'Settled') return refuse('invalid_state', `settlement led to ${next.kind}`);
    this.setState(tx, id, next);
    const { price, adjudication, buyer, buyerPaymentAddress, sellerPayoutAddress } = next.terms;
    const payouts = next.payouts.map((p) => ({ to: p.to, amount: BigInt(p.amount.amount) }));
    if (payouts.some((p) => p.amount <= 0n) || payouts.reduce((a, p) => a + p.amount, 0n) !== BigInt(price.amount)) refuse('invalid_terms', 'payouts must be positive and sum to the price');
    const shareBps = BigInt(rec.club.rulebook.mutualSettlement.adjudicatorFeeShareAfterDeliveryBps);
    const capture = (to: Address) => lc(to) === lc(sellerPayoutAddress) || lc(to) !== lc(buyerPaymentAddress);
    if (payouts.some((p) => capture(p.to)) || (shareBps > 0n && BigInt(adjudication.fee.amount) > 0n)) this.beforeCaptureExpiry(next.terms, tx.at, 'this settlement pays someone other than the buyer');
    const postings: Posting[] = [];
    const escrow = account.escrow(id);
    for (const p of payouts) tx.post(escrow, account.party(p.to), p.amount, 'agreed payout', postings);
    const sitting = prev.kind === 'FallbackJudging' ? adjudication.fallbackAdjudicator : prev.kind === 'Escalated' ? adjudication.appealAdjudicator : adjudication.adjudicator;
    const fee = splitBps(adjudication.fee, BigInt(rec.club.rulebook.mutualSettlement.adjudicatorFeeShareAfterDeliveryBps));
    if (!fee.ok) refuse('invalid_terms', fee.error.kind);
    if (fee.ok) {
      tx.post(escrow, account.party(sitting), BigInt(fee.value.share.amount), 'fee share to the sitting adjudicator', postings);
      tx.post(escrow, account.party(buyerPaymentAddress), BigInt(fee.value.remainder.amount), 'fee back to the buyer', postings);
    }
    this.releaseAll(tx, id);
    tx.emit('commitment.settled', id, 'anyone', { payouts: next.payouts, keyReleased: next.keyReleased });
    if (next.keyReleased && late) {
      const env = late.encryptedKeys.find((k) => lc(k.recipient) === lc(buyer))!;
      this.releaseKey(tx, id, signedEnvelope(env), 'anyone', 'mutual settlement');
    } else if (next.keyReleased) this.releaseHeld(tx, id, buyer, 'anyone', 'mutual settlement');
    return id;
  }

  private defaultInOneCall(tx: Tx, id: Hex32, prev: EscrowState): Hex32 {
    const next = this.stepped(this.stepped(prev, { type: 'trigger_default', at: tx.at }), { type: 'apply_default_outcome', at: tx.at });
    this.setState(tx, id, next);
    const escrow = account.escrow(id);
    const postings: Posting[] = [];
    tx.emit('default.triggered', id, 'anyone', { from: prev.kind });
    tx.post(escrow, account.party(next.terms.buyerPaymentAddress), tx.bal(escrow), 'price + fee back to the buyer: default outcome', postings);
    tx.emit('settlement.refunded', id, 'anyone', { via: 'default_outcome', from: prev.kind, postings });
    this.releaseAll(tx, id);
    return id;
  }

  private trigger_(tx: Tx, id: Hex32, timeout: TimeoutKind): Hex32 {
    const rec = this.recOf(tx, id);
    if (timeout === 'settle') refuse('invalid_state', 'settle applies to settle_after_window (Phase 4); guaranteed_on_decision settles at the decision');
    if (this.profile === 'phase_one') {
      if (timeout === 'apply_default') return rec.state.kind === 'Refunded' && rec.state.via.kind === 'default_outcome' ? id : refuse('invalid_state', 'no default to apply');
      if (timeout === 'default') return this.defaultInOneCall(tx, id, rec.state);
    }
    const prev = rec.state;
    const type = TRIGGER_EVENT[timeout as Exclude<TimeoutKind, 'settle'>];
    const next = this.stepped(prev, { type, at: tx.at } as EscrowEvent);
    this.setState(tx, id, next);
    const { price, adjudication, buyerPaymentAddress, sellerPayoutAddress } = next.terms;
    const escrow = account.escrow(id);
    const postings: Posting[] = [];
    switch (type) {
      case 'expire':
        this.releaseAll(tx, id);
        tx.emit('offer.expired', id, 'anyone', { from: prev.kind });
        break;
      case 'reclaim':
        tx.post(escrow, account.party(buyerPaymentAddress), tx.bal(escrow), 'price + fee back to the buyer: nothing delivered', postings);
        this.releaseAll(tx, id);
        tx.emit('settlement.reclaimed', id, 'anyone', { postings });
        break;
      case 'trigger_fallback':
        this.reserveUpTo(tx, id, adjudication.fallbackAdjudicator, BigInt(price.amount));
        tx.emit('fallback.triggered', id, 'anyone', { beaconRound: beaconRoundFor(next, 'fallback') });
        this.releaseHeld(tx, id, adjudication.fallbackAdjudicator, 'anyone', 'fallback takeover');
        break;
      case 'trigger_default':
        tx.emit('default.triggered', id, 'anyone', { from: prev.kind });
        break;
      case 'apply_default_outcome': {
        if (prev.kind !== 'Defaulted') return refuse('invalid_state', 'no default to apply');
        tx.post(escrow, account.party(buyerPaymentAddress), tx.bal(escrow), 'price + fee back to the buyer: default outcome', postings);
        tx.emit('settlement.refunded', id, 'anyone', { via: 'default_outcome', from: prev.from, postings });
        const comp = mulBps(price, BigInt(rec.club.rulebook.defaultOutcome.judged.sellerCompensationRateBps), 'floor');
        if (!comp.ok) return refuse('invalid_terms', comp.error.kind);
        const bondPostings: Posting[] = [];
        if (prev.from === 'Escalated') {
          this.payFromBond(tx, id, adjudication.appealAdjudicator, account.party(sellerPayoutAddress), BigInt(comp.value.amount), 'default', bondPostings);
        } else {
          const split = splitBps(comp.value, HALF_BPS);
          if (!split.ok) return refuse('invalid_terms', split.error.kind);
          this.payFromBond(tx, id, adjudication.adjudicator, account.party(sellerPayoutAddress), BigInt(split.value.remainder.amount), 'default', bondPostings);
          this.payFromBond(tx, id, adjudication.fallbackAdjudicator, account.party(sellerPayoutAddress), BigInt(split.value.share.amount), 'default', bondPostings);
        }
        this.releaseAll(tx, id);
        break;
      }
      case 'expire_appeal': {
        let closedAt: Timestamp = tx.at;
        if ((prev.kind === 'Released' || prev.kind === 'Refunded') && prev.via.kind === 'first_instance') {
          const a = prev.via.appeal;
          if (a.kind === 'none') closedAt = a.appealBy;
          if (a.kind === 'open') {
            closedAt = a.appealDecideBy;
            const appellant = a.appeal.appellantAddress;
            tx.post(account.appealBond(id), account.party(appellant), tx.bal(account.appealBond(id)), 'appeal bond back: undecided', postings);
            tx.post(account.appealFee(id), account.party(appellant), tx.bal(account.appealFee(id)), 'appeal fee back: undecided (D21)', postings);
          }
        }
        this.releaseAll(tx, id);
        tx.setRec(id, { ...tx.rec(id)!, appealClosedAt: closedAt });
        tx.emit('appeal.expired', id, 'anyone', { postings });
        break;
      }
    }
    return id;
  }

  private view(id: Hex32, rec: Rec, bal: ((account: string) => bigint) | null): CommitmentStateView {
    const s = rec.state;
    const t = s.terms.timing;
    const deadlines: Record<string, Timestamp> = { offerExpiresAt: t.offerExpiresAt, fundBy: t.fundBy, deliverBy: t.deliverBy, judgeBy: t.judgeBy, fallbackBy: t.fallbackBy };
    let appealState: CommitmentStateView['appealState'] = 'none';
    if ((s.kind === 'Released' || s.kind === 'Refunded') && s.via.kind === 'first_instance' && this.profile !== 'phase_one') {
      const a = s.via.appeal;
      appealState = a.kind;
      if (a.kind === 'none') {
        deadlines['appealBy'] = a.appealBy;
        deadlines['appealDecideBy'] = a.appealDecideBy;
      }
      if (a.kind === 'open') deadlines['appealDecideBy'] = a.appealDecideBy;
    }
    if (s.kind === 'Escalated') deadlines['appealDecideBy'] = s.escalation.appealDecideBy;
    const hold = 'hold' in s ? { hold: { amount: s.hold.amount, railRef: `sim:${account.escrow(id)}` } } : {};
    const attempt = 'delivery' in s ? s.delivery.attempt : s.kind === 'Released' || s.kind === 'Refunded' || s.kind === 'Settled' ? 1 : 0;
    const posted = postedDeliveryHash(s);
    const token = this.genesis.token;
    const amount = (read: (account: string) => bigint, a: Address): TokenAmount => ({ token, amount: read(account.party(a)).toString() as TokenAmount['amount'] });
    const view: CommitmentStateView = {
      commitmentId: id,
      escrowState: s.kind,
      appealState,
      attempt: s.kind === 'Released' || s.kind === 'Refunded' ? (s.via.kind === 'reclaim' ? 0 : 1) : attempt,
      ...(posted ? { deliveryHash: posted } : {}),
      ...hold,
      deadlines,
      ...(bal ? { balances: { [s.terms.buyerPaymentAddress]: amount(bal, s.terms.buyerPaymentAddress), [s.terms.sellerPayoutAddress]: amount(bal, s.terms.sellerPayoutAddress) } } : {}),
      settledAt: s.kind === 'Released' || s.kind === 'Refunded' || s.kind === 'Settled' ? s.settledAt : null,
      finalAt: this.finalAt(rec),
      lastEventSeq: rec.lastEventSeq,
      updatedAt: rec.updatedAt,
    };
    if (s.kind === 'Settled') view.settled = { payouts: s.payouts, keyReleased: s.keyReleased };
    return view;
  }

  private finalAt(rec: Rec): Timestamp | null {
    const s = rec.state;
    const now = this.clockMs;
    const passed = (ts: Timestamp) => now >= Date.parse(ts);
    switch (s.kind) {
      case 'Expired':
        return s.expiredAt;
      case 'Settled':
        return s.settledAt;
      case 'Released':
      case 'Refunded': {
        if (s.via.kind !== 'first_instance' || this.profile === 'phase_one') return s.settledAt;
        const a = s.via.appeal;
        if (a.kind === 'none') return passed(a.appealBy) ? a.appealBy : null;
        if (a.kind === 'open') return passed(a.appealDecideBy) ? a.appealDecideBy : null;
        return rec.appealClosedAt ?? null;
      }
      default:
        return null;
    }
  }
}
