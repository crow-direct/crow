import {
  APPEAL_GROUND_APPEAL_ONLY,
  recoversFrom,
  decodeStandingSignature,
  beaconRoundFor,
  canonicalKeccak,
  cancelHash,
  carriesAppealGround,
  commitmentId as commitmentIdOf,
  deliveryHash,
  hashedTermsOf,
  holdbackDomain,
  isPruned,
  offer,
  pruneTerms,
  decisionFieldsProblem,
  postedDeliveryHash,
  problem,
  step,
  takesLateWork,
  termsOf,
  toTimestamp,
  verifyMessage,
  verifyMutualSettlement,
  verifyTerms,
  type AdjudicatorAcceptance,
  type Agree,
  type Address,
  type AnyCommitmentTerms,
  type PrunedCommitmentTerms,
  type AppealGround,
  type Cancel,
  type Club,
  type CommitmentStateView,
  type CureRecord,
  type Decision,
  type Delivery,
  type EarlyAccept,
  type EncryptedKey,
  type EscrowEvent,
  type EscrowState,
  type EscrowStateKind,
  type FundingAuthorization,
  type Hex32,
  type Mandate,
  type MutualSettlement,
  type Problem,
  type RandomnessSource,
  type Scope,
  type SealedKey,
  type SettlementEvent,
  type SignerCheck,
  type SettlementEventType,
  type SignableMessage,
  type Timestamp,
  type TokenAmount,
  type TransferAuthorization,
  PHASE_ONE_NO_APPEAL,
} from '@holdback/core';
import { decodeEventLog, decodeFunctionData, encodeFunctionData, encodePacked, getAddress, hashTypedData, keccak256, parseTransaction, stringToBytes, toHex, TransactionReceiptNotFoundError, type Abi, type AbiEvent, type Hex, type Log } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { Genesis } from '../sim/simchain.js';
import { NothingSent, type DryRunSubmission, type Settlement, type StateOptions, type Submission, type SubmitOptions, type SubmitResult, type TimeoutKind } from '../src/interface.js';
import { oversizedPartySignature, Refusal, refuse, toJson } from '../src/util.js';
import { NotMined, RelayRefused, type EvmChain, type LaneRow, type Mined, type RelayNote, type SentTx } from './chain.js';
import {
  acceptanceView,
  agreeView,
  cancelView,
  decisionView,
  deliveryView,
  earlyAcceptView,
  releasedKey,
  mutualView,
  NO_DELIVERY,
  NO_KEY,
  operatorFeeNonce,
  paymentHash,
  paymentInfo,
  payerAgnosticHash,
  receiveDigest,
  termsView,
  transferDigest,
} from './encode.js';
import { missingBlock, problemFromRevert, revertData, revertName, transportFailed } from './errors.js';
import { assertSafeChain } from './guard.js';
import { chainSignerCheck, type CheckContext } from './signer-reads.js';
import { CREATE2_DEPLOYER, standingDeployment, standingInitCode, standingKeyFor } from './standing-seller.js';
import { stepDueBy } from './timeouts.js';
import { commitmentTxs, dealHistory, embeddedCalls, feeLegs, halving, idsOf, LOG_RANGE, plainCall, rulesCalls, stepTxs, type ChainTx, type FoundStep, type RulesCall } from './sync.js';
import type { EvmWorld } from './world.js';

export interface EvmSubmitOptions extends SubmitOptions {
  sender?: Hex;
}

type Relay = EvmSubmitOptions & { note?: RelayNote; landed?: string[]; onBroadcast?: () => void };
const broadcast = (o: Relay): { onBroadcast?: () => void } => (o.onBroadcast ? { onBroadcast: o.onBroadcast } : {});

export interface RecoverReport {
  applied: number;
  seen: number;
  behind: number;
  retry: number;
  reverted: number;
  dropped: number;
  unknown: number;
  failed: number;
  errors: string[];
}

export interface TxRecord {
  commitmentId: Hex32;
  call: string;
  hash: Hex;
  from: Address;
  via: string;
  gasUsed: bigint;
  at: Timestamp;
}

export interface Book {
  state: EscrowState;
  club: Club;
  sellerSignature: Hex;
  acceptance?: AdjudicatorAcceptance;
  agree?: Agree;
  delivery?: Delivery;
  carried?: Delivery;
  held: EncryptedKey[];
  released: EncryptedKey[];
  nonces: string[];
  spent?: { day: string; amount: string };
  replays?: Record<string, { body: Hex32; result: Extract<SubmitResult, { ok: true }>; txs?: string[] }>;
  lastEventSeq: number;
  updatedAt: Timestamp;
  chainTxs?: string[];
  behind?: Behind;
  retry?: Retry;
  posted?: PostedCopy;
  deployed?: Array<{ day: string; gasUsed: string }>;
  base?: BookBase;
  next?: { tx: Hex; base: BookBase };
  steps?: ChainStep[];
  kept?: { deliveries: Delivery[]; decisions: Decision[] };
  takenBack?: { at: Timestamp; stage: string };
}

export interface ChainStep extends FoundStep {
  to: Address | null;
  call: Hex32;
  data?: Hex;
  again?: Hex;
  was?: Hex[];
  reverts?: number;
  sent?: SentTx;
}

export type BookBase = { state: Omit<EscrowState, 'terms'> } & Pick<Book, 'held' | 'released' | 'nonces'> & { [K in 'acceptance' | 'agree' | 'delivery' | 'carried' | 'spent']?: Book[K] | undefined } & { block?: string };
export type Reconciled = 'same' | 'missing' | 'rebuilt' | 'rolled back';

export interface DeployBudget {
  perDay: number;
  maxGas: bigint;
}

export const DEFAULT_DEPLOY_BUDGET: DeployBudget = { perDay: 20, maxGas: 25_000_000n };

export interface PostedCopy {
  note: RelayNote;
  keys: Array<{ idempotencyKey: string; body: Hex32 }>;
  confirmed: boolean;
  asked: boolean;
}

type Landed = { kind: 'landed'; hash: Hex32; block: bigint } | { kind: 'none' } | { kind: 'unread' };
type Kept = 'kept' | 'full' | 'other';

export interface Behind {
  stage: string;
  t1?: number;
  tx: Hex;
  reason: string;
  waiting?: ChainTx[];
  finalSeenAt?: Timestamp;
}

export type ChainFinalStage = 'Released' | 'Refunded' | 'Settled';
const CHAIN_FINAL: readonly string[] = ['Released', 'Refunded', 'Settled'];

export interface Retry {
  tx: Hex;
  stage: string;
  since: number;
  tries: number;
  nextAt: number;
  reason: string;
}

export const RETRY_FIRST_MS = 5_000;
export const RETRY_MAX_MS = 300_000;
export const RETRY_FOR_MS = 1_800_000;
const backoffMs = (tries: number): number => Math.min(RETRY_FIRST_MS * 2 ** (tries - 1), RETRY_MAX_MS);

export interface ObserveReport {
  applied: number;
  seen: number;
  behind: number;
  retry: number;
  unknown: number;
}

type Rebuilt = { fn: string; steps: (at: Timestamp) => EscrowEvent[]; actor: Address | 'anyone'; ctx: CallContext; signed: () => Promise<boolean>; settlement?: MutualSettlement } | { wait: string } | { fail: string };

export interface EvmSaved {
  books: ReadonlyArray<readonly [Hex32, Book]>;
  events: readonly SettlementEvent[];
  mandates: readonly Mandate[];
}

export type EvmChanges = { books: Array<[Hex32, Book]>; events: SettlementEvent[]; mandates: Mandate[]; relayed: string[] };

class Reverted extends Refusal {
  constructor(
    problem: Problem,
    readonly block: bigint,
    readonly at: number,
  ) {
    super(problem);
  }
}

export class ContractRefused extends Error {}

export type EvmSubmitResult = Extract<SubmitResult, { ok: true }> | (Extract<SubmitResult, { ok: false }> & { reverted?: true });

const GENESIS_HASH: Hex32 = `0x${'00'.repeat(32)}`;
const UINT256_MAX = (2n ** 256n - 1n).toString();
const lc = (a: string) => a.toLowerCase();
const secs = (ts: Timestamp) => Math.floor(Date.parse(ts) / 1000);
const signedEnvelope = (k: EncryptedKey): EncryptedKey => ({
  recipient: k.recipient,
  scheme: k.scheme,
  ciphertext: k.ciphertext,
  ...(k.unlock ? { unlock: { kind: k.unlock.kind, ...(k.unlock.round !== undefined ? { round: k.unlock.round } : {}) } } : {}),
});

const returnedIn = (s: unknown): ReadonlySet<Hex32> => new Set((s as { cure?: CureRecord }).cure?.returned);
const sinceBase = (book: Book, steps: readonly FoundStep[]): FoundStep[] => steps.filter((x) => !book.base?.block || BigInt(x.block) > BigInt(book.base.block));
const boundedCopies = (book: Book, copies: readonly Delivery[]): Delivery[] => {
  const landed = returnedIn(book.state);
  const kept = new Set(copies.slice(-KEPT_COPIES_MAX));
  let chars = 0;
  for (const d of copies.filter((x) => !kept.has(x) && landed.has(deliveryHash(x))).reverse()) {
    chars += JSON.stringify(d).length;
    if (chars > KEPT_LANDED_CHARS_MAX) break;
    kept.add(d);
  }
  return copies.filter((d) => kept.has(d));
};

const STAGES = ['None', 'Held', 'Delivered', 'FallbackJudging', 'Escalated', 'Released', 'Refunded', 'Settled', 'Rejected'] as const;
export { PHASE_ONE_NO_APPEAL };
const PRE_FUNDING: readonly EscrowStateKind[] = ['Offered', 'AcceptedByAdjudicator', 'Agreed'];
const chainStageOf = (kind: EscrowStateKind): string => (PRE_FUNDING.includes(kind) || kind === 'Expired' ? 'None' : kind);
const BALANCE_TTL_MS = 4000;
const RECEIPT_READ_RETRY_MS = [500, 1_000, 2_000, 4_000];
const FAST_RECEIPT_READ_RETRY_MS = [100, 200, 400, 800, 1_200, 1_600, 3_200];
const RECEIPT_READ_BUDGET_MS = 10_000;
const FEE_SEARCH_MS = 600_000_000;
const SETTLED_WATCH_MS = 300_000;
const KEPT_COPIES_MAX = 12;
const KEPT_LANDED_CHARS_MAX = 256_000;
const CALL_CHARS_MAX = 120_000;
const CALLS_CHARS_MAX = 300_000;
const ANSWERS_CHARS_MAX = 300_000;
const WAITING_CHARS_MAX = 200_000;
const RESEND_REVERTS_MAX = 3;
const RESEND_WAIT_MS = 20_000;
const FEE_SEARCH_SLACK_MS = 600_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const LOG_TYPES: Record<string, Record<string, SettlementEventType>> = {
  agreeAndFund: { JobFunded: 'hold.funded' },
  deliver: { JobSubmitted: 'delivery.submitted' },
  decide: { JobSubmitted: 'delivery.submitted', Decided: 'judgment.decided', RejectHeld: 'settlement.reject_held', PaymentReleased: 'settlement.released', Refunded: 'settlement.refunded', KeyReleased: 'key.released' },
  earlyAccept: { JobSubmitted: 'delivery.submitted', PaymentReleased: 'settlement.released', KeyReleased: 'key.released' },
  mutualSettle: { MutuallySettled: 'commitment.settled', KeyReleased: 'key.released' },
  reclaim: { Refunded: 'settlement.reclaimed' },
  cancel: { Cancelled: 'settlement.cancelled' },
  triggerFallback: { FallbackTriggered: 'fallback.triggered' },
  triggerDefault: { Defaulted: 'default.triggered', Refunded: 'settlement.refunded' },
  triggerRefund: { RejectGraceEnded: 'settlement.refunded' },
};
const KEY_PATHS = ['decision', 'early_accept', 'mutual settlement', 'accept_after_reject'];
const str = (s: string): Hex32 => keccak256(stringToBytes(s));
const APPEAL_GROUNDS: readonly AppealGround[] = ['wrong-outcome', 'missing-or-wrong-key', 'policy-or-panel-violation', 'mislabeled-model'];
const BEACON_SOURCES: readonly RandomnessSource[] = ['sim', 'drand-quicknet', 'prevrandao'];
const ROLES = ['primary', 'fallback', 'appeal'] as const;
const OUTCOMES = ['accept', 'reject', 'escalate', 'cure'] as const;
const OPEN_GRACE_MS = 3_600_000;
const RECENT_MS = 86_400_000;
const POSTED_KEYS_MAX = 16;
const TIMEOUTS: ReadonlySet<string> = new Set(['reclaim', 'triggerFallback', 'triggerDefault', 'triggerRefund']);
const RAN: Partial<Record<TimeoutKind, SettlementEventType>> = { expire_offer: 'offer.expired', reclaim: 'settlement.reclaimed', fallback: 'fallback.triggered', default: 'default.triggered', refund: 'settlement.refunded' };
const LATEST_SECONDS = 253_402_300_799;
const chainTime = (v: unknown): Timestamp => toTimestamp(Math.min(Number(v), LATEST_SECONDS) * 1000);

export interface DecodedLog {
  address: Address;
  eventName: string;
  args: Record<string, unknown>;
}

export function eventTypesFor(call: string, logs: readonly DecodedLog[]): Array<{ type: SettlementEventType; log: DecodedLog | null }> {
  const table = LOG_TYPES[call] ?? {};
  const out: Array<{ type: SettlementEventType; log: DecodedLog | null }> = [];
  for (const l of logs) {
    const type = table[l.eventName];
    if (type) out.push({ type, log: l });
  }
  return out;
}

export function outPostings(fn: string, id: Hex32, terms: AnyCommitmentTerms, rulesLogs: readonly DecodedLog[], role: Decision['role'] | undefined): Array<{ from: string; to: string; amount: bigint; why: string }> {
  const refund: Record<string, string> = {
    decide: 'price back to the buyer',
    earlyAccept: 'fee back to the buyer: no adjudicator judged',
    reclaim: 'price + fee back to the buyer: nothing delivered',
    cancel: 'price + fee back to the buyer: the seller cancelled before any delivery',
    triggerDefault: 'price + fee back to the buyer: default outcome',
    triggerRefund: 'price back to the buyer: the grace period after the reject ended',
  };
  if (!Object.hasOwn(refund, fn)) return [];
  const parties = [terms.buyer, terms.seller, terms.buyerPaymentAddress, terms.sellerPayoutAddress].map(lc);
  if (lc(terms.buyerPaymentAddress) === lc(terms.sellerPayoutAddress) || rulesLogs.some((l) => l.eventName === 'FeePaid' && parties.includes(lc(String(l.args['adjudicator']))))) return [];
  const line = (to: string, amount: unknown, why: string) => ({ from: `escrow:${id}`, to: lc(to), amount: BigInt(amount as bigint), why });
  return rulesLogs.flatMap((l) => {
    if (l.eventName === 'PaymentReleased') return [line(terms.sellerPayoutAddress, l.args['amount'], 'price to the seller')];
    if (l.eventName === 'Refunded') return [line(terms.buyerPaymentAddress, l.args['amount'], refund[fn]!)];
    if (l.eventName === 'FeePaid') return [line(String(l.args['adjudicator']), l.args['amount'], `fee to the ${role} adjudicator, whose decision settles`)];
    return [];
  }).filter((p) => p.amount > 0n);
}

interface CallContext {
  delivery?: Delivery;
  decision?: Decision;
  cancel?: Cancel;
  operatorFee?: { from: string; to: string; amount: TokenAmount };
  mined?: (at: Timestamp) => void;
  standing?: { seller: Address; key: Address };
  synced?: boolean;
}

const decidedBy = (m: Decision) => ({
  role: m.role,
  outcome: m.outcome,
  recordHash: m.judgmentRecordHash,
  ...(m.role === 'primary' ? { seedSource: 'commit-reveal' } : { seedSource: 'beacon', beaconRound: m.beacon?.round }),
});

export class EvmSettlement implements Settlement {
  readonly kind: 'local' | 'testnet';
  get blockSec(): number {
    return Math.max(1, (this.world.blockMs ?? 12_000) / 1000);
  }

  get beaconMarginSec(): number {
    return this.world.beaconMarginSec;
  }

  get appliesCure(): boolean {
    return this.world.appliesCure ?? false;
  }
  readonly domain;
  readonly token: string;
  private readonly books = new Map<Hex32, Book>();
  private readonly nonces = new Set<string>();
  private readonly spent = new Map<string, bigint>();
  private readonly mandates = new Map<string, Mandate>();
  private readonly log_: SettlementEvent[] = [];
  private readonly onChain = new Set<number>();
  private readonly txs: TxRecord[] = [];
  private readonly idempotency = new Map<string, { body: Hex32; result: Extract<SubmitResult, { ok: true }> }>();
  private readonly abi: Abi;
  private readonly lanes = new Map<string, Promise<unknown>>();
  private clockMs: number;
  private readonly readRetryMs: readonly number[];
  private domainSeparator: Hex32 | null = null;
  private readonly balanceCache = new Map<string, { at: number; value: bigint; floor: bigint }>();
  private dirty = new Set<Hex32>();
  private drained = 0;
  private admitted: Mandate[] = [];
  private readonly appliedTxs = new Map<Hex32, Set<string>>();
  private readonly relayedAt = new Map<Hex32, number>();
  private relayed: string[] = [];
  deployBudget: DeployBudget = DEFAULT_DEPLOY_BUDGET;
  private readonly deployedOn = new Map<string, number>();
  private readonly deploying = new Map<string, Promise<void>>();
  private readonly runtimes = new Map<string, Promise<Hex>>();
  private readonly struck = new Map<string, number>();
  private readonly reopened: Hex32[] = [];
  private replaying: Hex32 | null = null;
  private readonly rebuilding = new Map<Hex32, Book>();

  private constructor(
    readonly world: EvmChain,
    readonly genesis: Genesis,
    private readonly wall?: () => number,
    readonly postDeliveryFirst = false,
  ) {
    assertSafeChain(world.chainId);
    this.kind = world.clock === 'wall' ? 'testnet' : 'local';
    const start = Date.parse(genesis.start);
    if (!Number.isFinite(start) || start % 1000 !== 0) throw new RangeError(`genesis start ${genesis.start} must be a whole-second timestamp`);
    this.clockMs = start;
    this.readRetryMs = (world.blockMs ?? 12_000) < 2_000 ? FAST_RECEIPT_READ_RETRY_MS : RECEIPT_READ_RETRY_MS;
    this.domain = holdbackDomain(world.chainId, world.deployment.rules);
    this.token = lc(world.deployment.token);
    if (lc(genesis.token) !== this.token) throw new RangeError(`genesis token ${genesis.token} is not the deployed token ${this.token} (ADR-0025: token identifiers are addresses)`);
    if (genesis.chainId !== world.chainId) throw new RangeError(`genesis chain id ${genesis.chainId} is not ${world.chainId}`);
    for (const m of genesis.mandates) this.mandates.set(`${lc(m.agent)}|${m.clubId}`, m);
    const { abis } = world;
    this.abi = [...abis.rules, ...abis.escrow, ...abis.collector, ...abis.token, ...abis.multicall] as Abi;
  }

  static async create(world: EvmWorld, genesis: Genesis, gasFor: readonly Address[] = [], o: { postDeliveryFirst?: boolean } = {}): Promise<EvmSettlement> {
    await world.fresh(genesis.simSeed);
    const s = new EvmSettlement(world, genesis, undefined, o.postDeliveryFirst ?? false);
    for (const m of genesis.mandates) {
      if (!(await verifyMessage(s.domain, { ...m, type: 'Mandate' }, m.principal))) throw new Error(`the mandate for ${m.agent} is not signed by ${m.principal}`);
    }
    await s.setup(world, gasFor);
    return s;
  }

  static async restore(chain: EvmChain, genesis: Genesis, saved: EvmSaved = { books: [], events: [], mandates: [] }, wall: () => number = Date.now): Promise<EvmSettlement> {
    if (chain.clock !== 'wall') throw new RangeError('restore is for a live chain; an anvil world starts fresh with create');
    const s = new EvmSettlement(chain, genesis, wall, true);
    for (const m of genesis.mandates) {
      if (!(await verifyMessage(s.domain, { ...m, type: 'Mandate' }, m.principal))) throw new Error(`the mandate for ${m.agent} is not signed by ${m.principal}`);
    }
    for (const m of saved.mandates) s.mandates.set(`${lc(m.agent)}|${m.clubId}`, m);
    for (const [id, b] of saved.books) {
      s.books.set(id, structuredClone(b) as Book);
      for (const n of b.nonces) s.nonces.add(n);
      for (const [key, r] of Object.entries(b.replays ?? {})) s.idempotency.set(key, r);
      if (b.spent) s.spent.set(b.spent.day, (s.spent.get(b.spent.day) ?? 0n) + BigInt(b.spent.amount));
      for (const d of b.deployed ?? []) s.deployedOn.set(d.day, (s.deployedOn.get(d.day) ?? 0) + 1);
      for (const h of b.chainTxs ?? []) s.seen(id, h);
    }
    let last = 0n;
    for (const e of saved.events) {
      if (e.seq !== s.log_.length) throw new Error(`saved event ${e.seq} is out of order (expected ${s.log_.length})`);
      s.log_.push(e);
      if (typeof e.payload['tx'] === 'string') {
        s.onChain.add(e.seq);
        if (e.commitmentId && !s.sequenced) s.seen(e.commitmentId, e.payload['tx']);
      }
      const b = e.payload['block'];
      if ((typeof b === 'string' && /^[0-9]+$/.test(b)) || (typeof b === 'number' && Number.isSafeInteger(b))) last = BigInt(b) > last ? BigInt(b) : last;
    }
    chain.saw?.(last);
    s.drained = s.log_.length;
    return s;
  }

  private async setup(world: EvmWorld, gasFor: readonly Address[]): Promise<void> {
    const { token } = world.deployment;
    const parties = Object.keys(this.genesis.balances) as Address[];
    const everyone = [...new Set([...parties, ...gasFor].map(lc))] as Address[];
    for (const a of everyone) await world.rpc('anvil_setBalance', [a, toHex(10n ** 21n)]);
    const send = async (from: Address, to: Address, data: Hex) => {
      await world.rpc('anvil_impersonateAccount', [from]);
      await world.rpc('evm_setNextBlockTimestamp', [secs(this.genesis.start)]);
      const hash = await world.rpc<Hex>('eth_sendTransaction', [{ from, to, data, gas: toHex(3_000_000n) }]);
      const r = await world.receipt(hash);
      await world.rpc('anvil_stopImpersonatingAccount', [from]);
      if (r.status !== 'success') throw new Error(`setup transaction ${hash} reverted`);
    };
    const mint = (to: Address, amount: bigint) => send(to, token, encodeFunctionData({ abi: world.abis.token, functionName: 'mint', args: [to, amount] }));
    for (const [a, v] of Object.entries(this.genesis.balances)) if (BigInt(v) > 0n) await mint(a as Address, BigInt(v));
  }

  now(): Timestamp {
    return toTimestamp(this.wall ? Math.floor(this.wall() / 1000) * 1000 : this.clockMs);
  }

  private surelyPast(dueMs: number): boolean {
    return Date.parse(this.now()) - Math.max(0, this.world.clockSkewMs?.() ?? 0) >= dueMs;
  }

  advance(seconds: number): void {
    if (this.wall) throw new RangeError('a live chain keeps the wall clock; it cannot be advanced');
    if (!Number.isSafeInteger(seconds) || seconds < 0) throw new RangeError(`advance takes whole non-negative seconds, got ${seconds}`);
    this.clockMs += seconds * 1000;
  }

  advanceTo(ts: Timestamp): void {
    if (this.wall) return;
    const target = Math.ceil(Date.parse(ts) / 1000) * 1000;
    if (target > this.clockMs) this.clockMs = target;
  }

  beacon(round: number): Hex32 | null {
    if (!Number.isSafeInteger(round) || round < 0 || round > Math.floor(Date.parse(this.now()) / 1000)) return null;
    return keccak256(encodePacked(['bytes32', 'uint64'], [this.genesis.simSeed, BigInt(round)]));
  }

  escrowState(id: Hex32): EscrowState | null {
    return this.books.get(id)?.state ?? null;
  }

  behindStage(id: Hex32): { stage: string } | null {
    const book = this.books.get(id);
    if (book?.behind) return { stage: book.behind.stage };
    return book?.retry ? { stage: book.retry.stage } : null;
  }

  waitsForDelivery(id: Hex32): boolean {
    return (this.books.get(id)?.behind?.waiting?.length ?? 0) > 0;
  }

  chainFinal(id: Hex32): { state: ChainFinalStage; seenAt: Timestamp } | null {
    const b = this.books.get(id)?.behind;
    if (!b || !CHAIN_FINAL.includes(b.stage)) return null;
    if (!b.finalSeenAt) {
      b.finalSeenAt = this.now();
      this.dirty.add(id);
    }
    return { state: b.stage as ChainFinalStage, seenAt: b.finalSeenAt };
  }

  carriedFiles(id: Hex32): unknown[] {
    const b = this.books.get(id);
    return b ? [b.delivery, b.carried, b.posted, b.kept?.deliveries] : [];
  }

  private finalForDeletion(id: Hex32, book: Book): boolean {
    if (book.retry) return false;
    return book.behind ? this.chainFinal(id) !== null : this.finalAt(book) !== null;
  }

  log(): SettlementEvent[] {
    return [...this.log_];
  }

  transactions(): TxRecord[] {
    return [...this.txs];
  }

  agentMandates(): Mandate[] {
    return [...this.mandates.values()];
  }

  async admit(m: Mandate): Promise<Problem | null> {
    if (!this.genesis.clubs.some((c) => c.id === m.clubId)) return problem('rulebook_unknown', `no club ${m.clubId}`);
    if (!(await verifyMessage(this.domain, { ...m, type: 'Mandate' }, m.principal))) return problem('invalid_signature', `the mandate for ${m.agent} is not signed by ${m.principal}`);
    this.mandates.set(`${lc(m.agent)}|${m.clubId}`, m);
    this.admitted.push(m);
    return null;
  }

  async stage(id: Hex32, blockNumber?: bigint): Promise<{ stage: (typeof STAGES)[number]; t1: number }> {
    const d = await this.read<{ stage: number; t1: number | bigint }>(this.world.deployment.rules, this.world.abis.rules, 'dealOf', [id], blockNumber);
    return { stage: STAGES[d.stage]!, t1: Number(d.t1) };
  }

  async lostStepDueBy(id: Hex32): Promise<number> {
    const book = this.books.get(id);
    if (!book) return Infinity;
    const d = await this.read<{ stage: number; t1: bigint | number }>(this.world.deployment.rules, this.world.abis.rules, 'dealOf', [id]);
    return stepDueBy({ stage: STAGES[d.stage]!, t1: Number(d.t1) }, book.state.terms.timing, this.nowMs());
  }

  private async read<T>(address: Address, abi: Abi, functionName: string, args: unknown[], blockNumber?: bigint): Promise<T> {
    const at = async (block: bigint | undefined) => (await this.world.publicClient.readContract({ address, abi, functionName, args, blockNumber: block })) as T;
    if (blockNumber !== undefined || !this.world.pinned) return at(blockNumber);
    return this.world.pinned(at);
  }

  private async atReceipt<T>(read: () => Promise<T>, settled: (answer: T) => boolean): Promise<T> {
    const deadline = Date.now() + RECEIPT_READ_BUDGET_MS;
    for (let tries = 0; ; tries++) {
      const last = await read().then((value) => ({ value }), (error: unknown) => ({ error }));
      if ('value' in last && settled(last.value)) return last.value;
      const ms = this.readRetryMs[tries];
      if (ms === undefined || Date.now() + ms > deadline) {
        if ('error' in last) throw last.error;
        return last.value;
      }
      if (this.wall) await sleep(ms);
    }
  }

  async tokenBalance(a: Address, fresh = false): Promise<bigint> {
    if (!this.wall) return this.read<bigint>(this.world.deployment.token, this.world.abis.token, 'balanceOf', [getAddress(a)]);
    const hit = this.balanceCache.get(lc(a));
    const now = this.wall();
    const floor = this.world.floor?.() ?? 0n;
    if (hit && !fresh && now - hit.at < BALANCE_TTL_MS && hit.floor >= floor) return hit.value;
    const value = await this.read<bigint>(this.world.deployment.token, this.world.abis.token, 'balanceOf', [getAddress(a)]);
    this.balanceCache.set(lc(a), { at: now, value, floor });
    return value;
  }

  forgetBalances(addresses?: readonly Address[]): void {
    if (!addresses) return this.balanceCache.clear();
    for (const a of addresses) this.balanceCache.delete(lc(a));
  }

  async holdings(addresses: readonly Address[], _ids: readonly Hex32[]): Promise<{ parties: Record<string, bigint>; escrow: bigint; appealHold: bigint }> { // eslint-disable-line @typescript-eslint/no-unused-vars
    const { escrow, rules } = this.world.deployment;
    const parties: Record<string, bigint> = {};
    for (const a of addresses) parties[lc(a)] = await this.tokenBalance(a);
    const store = await this.read<Address>(escrow, this.world.abis.escrow, 'getTokenStore', [rules]);
    return { parties, escrow: await this.tokenBalance(store), appealHold: 0n };
  }

  async heldFor(id: Hex32): Promise<bigint> {
    const book = this.books.get(id);
    if (!book) return 0n;
    const pi = paymentInfo(termsView(book.state.terms), this.world.deployment.rules, id, this.world.expiryMargin);
    const hash = paymentHash(pi, this.world.chainId, this.world.deployment.escrow);
    const s = await this.read<readonly [boolean, bigint, bigint]>(this.world.deployment.escrow, this.world.abis.escrow, 'paymentState', [hash]);
    return BigInt(s[1]);
  }

  finality(id: Hex32): { settledAt: Timestamp | null; finalAt: Timestamp | null } | null {
    const b = this.books.get(id);
    if (!b) return null;
    const s = b.state;
    return { settledAt: s.kind === 'Released' || s.kind === 'Refunded' || s.kind === 'Settled' ? s.settledAt : null, finalAt: this.finalAt(b) };
  }

  pruneSettled(id: Hex32): Promise<{ removed: Array<{ kind: 'terms_body'; body: unknown }>; events: number[] }> {
    return this.enqueue(id, async () => {
      const book = this.books.get(id);
      const out: { removed: Array<{ kind: 'terms_body'; body: unknown }>; events: number[] } = { removed: [], events: [] };
      if (!book || !this.finalForDeletion(id, book)) return out;
      const terms = book.state.terms as AnyCommitmentTerms | PrunedCommitmentTerms;
      if (!isPruned(terms)) {
        const { pruned, removed } = pruneTerms(terms);
        book.state = { ...book.state, terms: pruned } as unknown as EscrowState;
        out.removed.push({ kind: 'terms_body', body: removed });
      }
      const legacy = (e: SettlementEvent): boolean => {
        const t = e.payload['terms'] as AnyCommitmentTerms | PrunedCommitmentTerms | undefined;
        if (e.commitmentId !== id || e.type !== 'commitment.offered' || !t || isPruned(t)) return false;
        e.payload = { ...e.payload, terms: pruneTerms(t).pruned, termsPruned: true };
        return true;
      };
      for (const e of this.log_) if (legacy(e)) out.events.push(e.seq);
      for (const [key, r] of Object.entries(book.replays ?? {})) {
        for (const e of r.result.events) legacy(e);
        for (const e of this.idempotency.get(key)?.result.events ?? []) legacy(e);
      }
      if (book.base || book.next || book.steps || book.kept || book.takenBack) {
        for (const k of ['base', 'next', 'steps', 'kept', 'takenBack'] as const) delete book[k];
        this.dirty.add(id);
      }
      if (out.removed.length || out.events.length) this.dirty.add(id);
      return out;
    });
  }

  holdsBody(id: Hex32): boolean {
    const book = this.books.get(id);
    if (!book || !this.finalForDeletion(id, book)) return false;
    const t = book.state.terms as AnyCommitmentTerms | PrunedCommitmentTerms;
    return !isPruned(t);
  }

  terms(id: Hex32): AnyCommitmentTerms | PrunedCommitmentTerms | null {
    return this.books.get(id)?.state.terms ?? null;
  }

  async state(id: Hex32, options: StateOptions = {}): Promise<CommitmentStateView | null> {
    const b = this.books.get(id);
    return b ? this.view(id, b, options) : null;
  }

  async resync(id: Hex32): Promise<void> {
    if (!this.books.has(id)) return;
    await this.enqueue(id, async () => void (await this.catchUp(id)));
  }

  async *events(fromSeq = 0): AsyncIterable<SettlementEvent> {
    for (const e of this.log_.slice(fromSeq)) yield e;
  }

  async balances(addresses: readonly Address[]): Promise<Record<Address, TokenAmount>> {
    const out: Record<Address, TokenAmount> = {};
    for (const a of addresses) out[a] = { token: this.token, amount: (await this.tokenBalance(a)).toString() as TokenAmount['amount'] };
    return out;
  }

  async keysFor(id: Hex32, recipient: Address): Promise<EncryptedKey[]> {
    return (this.books.get(id)?.released ?? []).filter((k) => lc(k.recipient) === lc(recipient));
  }

  drain(): EvmChanges {
    const books = [...this.dirty].map((id) => [id, structuredClone(this.rebuilding.get(id) ?? this.books.get(id)!)] as [Hex32, Book]);
    const out = { books, events: this.log_.slice(this.drained), mandates: this.admitted, relayed: this.relayed };
    this.dirty = new Set(this.rebuilding.keys());
    this.drained = this.log_.length;
    this.admitted = [];
    this.relayed = [];
    return out;
  }

  private done(hash: string, options?: Relay): void {
    if (options?.landed) options.landed.push(lc(hash));
    else if (this.world.release) this.relayed.push(lc(hash));
  }

  private async separator(): Promise<Hex32> {
    this.domainSeparator ??= await this.read<Hex32>(this.world.deployment.token, this.world.abis.token, 'DOMAIN_SEPARATOR', []);
    return this.domainSeparator;
  }

  async fundingAuthorization(terms: AnyCommitmentTerms): Promise<{ digest: Hex32; nonce: Hex32; value: bigint; validAfter: Timestamp; validBefore: Timestamp; to: Address }> {
    const t = termsView(terms);
    const id = commitmentIdOf(terms);
    const pi = paymentInfo(t, this.world.deployment.rules, id, this.world.expiryMargin);
    const nonce = payerAgnosticHash(pi, this.world.chainId, this.world.deployment.escrow);
    const to = this.world.deployment.erc3009Collector;
    const auth = { from: t.buyerPaymentAddress, to, value: pi.maxAmount, validAfter: 0n, validBefore: BigInt(pi.preApprovalExpiry), nonce };
    return { digest: receiveDigest(await this.separator(), auth), nonce, value: pi.maxAmount, validAfter: '1970-01-01T00:00:00Z', validBefore: terms.timing.fundBy, to: getAddress(to) };
  }

  tokenDomain(): Erc3009TypedData['domain'] {
    return { ...this.world.tokenDomain, chainId: this.world.chainId, verifyingContract: lc(this.world.deployment.token) as Address };
  }

  fundingTypedData(terms: AnyCommitmentTerms): { typedData: Erc3009TypedData; digest: Hex32; nonce: Hex32; validAfter: Timestamp } {
    const t = termsView(terms);
    const pi = paymentInfo(t, this.world.deployment.rules, commitmentIdOf(terms), this.world.expiryMargin);
    const nonce = payerAgnosticHash(pi, this.world.chainId, this.world.deployment.escrow);
    const message = { from: lc(t.buyerPaymentAddress) as Address, to: lc(this.world.deployment.erc3009Collector) as Address, value: pi.maxAmount.toString(), validAfter: '0', validBefore: String(pi.preApprovalExpiry), nonce };
    return { ...erc3009Typed('ReceiveWithAuthorization', this.tokenDomain(), message), nonce, validAfter: '1970-01-01T00:00:00Z' };
  }

  operatorFeeTypedData(o: { commitmentId: Hex32; from: Address; to: Address; value: string; validAfter: Timestamp; validBefore: Timestamp }): { typedData: Erc3009TypedData; digest: Hex32; nonce: Hex32 } {
    const nonce = operatorFeeNonce(o.commitmentId);
    const message = { from: lc(o.from) as Address, to: lc(o.to) as Address, value: BigInt(o.value).toString(), validAfter: String(secs(o.validAfter)), validBefore: String(secs(o.validBefore)), nonce };
    return { ...erc3009Typed('TransferWithAuthorization', this.tokenDomain(), message), nonce };
  }

  async operatorFeeAuthorization(commitmentId: Hex32, from: Address, to: Address, value: bigint, validAfter: Timestamp, validBefore: Timestamp): Promise<{ digest: Hex32; nonce: Hex32 }> {
    const nonce = operatorFeeNonce(commitmentId);
    const digest = transferDigest(await this.separator(), { from: getAddress(from), to: getAddress(to), value, validAfter: BigInt(secs(validAfter)), validBefore: BigInt(secs(validBefore)), nonce });
    return { digest, nonce };
  }

  submit(submission: Submission, options: EvmSubmitOptions = {}): Promise<EvmSubmitResult> {
    return this.enqueue(submissionCommitmentId(submission), () => this.process(submission, options, false));
  }

  validate(submission: DryRunSubmission): Promise<EvmSubmitResult> {
    return this.enqueue(submissionCommitmentId(submission as Submission), () => this.process(submission as Submission, {}, true));
  }

  trigger(commitmentId: Hex32, timeout: TimeoutKind, options: EvmSubmitOptions = {}): Promise<EvmSubmitResult> {
    return this.submit({ kind: 'trigger', commitmentId, timeout }, options);
  }

  private enqueue<T>(lane: string, f: () => Promise<T>): Promise<T> {
    const key = this.wall ? lane : '';
    const prev = this.lanes.get(key) ?? Promise.resolve();
    const next = prev.then(f, f);
    const settled = next.catch(() => undefined);
    this.lanes.set(key, settled);
    void settled.then(() => {
      if (this.lanes.get(key) === settled) this.lanes.delete(key);
    });
    return next;
  }

  private async process(s: Submission, options: EvmSubmitOptions, dryRun: boolean): Promise<EvmSubmitResult> {
    const long = oversizedPartySignature(s as unknown as { kind: string } & Record<string, unknown>);
    if (long) return { ok: false, problem: problem('payload_too_large', long) };
    const key = dryRun ? undefined : options.idempotencyKey;
    const body = canonicalKeccak(toJson(s));
    const lane = submissionCommitmentId(s) as Hex32;
    if (!dryRun) for (const row of this.world.inFlight?.() ?? []) if (row.note && lc(row.note.commitmentId) === lc(lane)) await this.land(row);
    if (key !== undefined) {
      const conflict = { ok: false, problem: problem('idempotency_conflict', `idempotency key ${key} was used with another body`) } as const;
      if ((this.world.inFlight?.() ?? []).some((r) => r.note?.idempotencyKey === key && r.note.body !== body)) return conflict;
      if (this.postedKey(key, body)) return conflict;
      const seen = this.idempotency.get(key);
      if (seen) return seen.body === body ? { ...structuredClone(seen.result), replayed: true } : conflict;
    }
    const applied = s.kind === 'cancel' ? this.appliedCancel(s.message) : undefined;
    if (applied && (await this.stage(applied).catch(() => null))?.stage === 'Refunded') return { ok: true, commitmentId: applied, state: await this.view(applied, this.books.get(applied)!, { bestEffort: true }), events: [], replayed: true, dryRun, signatureCheck: 'none' };
    const before = this.log_.length;
    if (!dryRun) this.keepBase(lane);
    const landed: string[] = [];
    const release = () => {
      for (const h of landed) this.done(h);
    };
    let id: Hex32;
    let sent = false;
    try {
      const note: RelayNote = { commitmentId: lane, call: '', via: options.via ?? 'direct', submission: s, ...(key !== undefined ? { idempotencyKey: key, body } : {}) };
      id = await this.apply(s, { ...options, note, landed, onBroadcast: () => void (sent = true) }, dryRun);
    } catch (e) {
      if (e instanceof Refusal) {
        release();
        return e instanceof Reverted ? { ok: false, problem: e.problem, reverted: true } : { ok: false, problem: e.problem };
      }
      if (this.wall && !dryRun && !sent && !this.mayBeWaiting(lane)) throw new NothingSent(e);
      throw e;
    }
    const book = this.books.get(id)!;
    const events = this.log_.slice(before).filter((e) => e.commitmentId === id);
    if (events.length) {
      book.lastEventSeq = events.at(-1)!.seq;
      book.updatedAt = this.now();
      this.dirty.add(id);
    }
    const state = await this.view(id, book, { bestEffort: true });
    const signatureCheck = s.kind === 'trigger' ? 'none' : 'verified';
    const result: Extract<SubmitResult, { ok: true }> = { ok: true, commitmentId: id, state, events, replayed: false, dryRun, signatureCheck };
    if (key !== undefined) {
      this.idempotency.set(key, { body, result: structuredClone(result) });
      this.keepAnswer(book, key, { body, result: structuredClone(result), ...this.txsOf(landed) });
      this.dirty.add(id);
    }
    if (book.posted) await this.settlePosted(id, book).catch(() => undefined);
    release();
    return result;
  }

  private mayBeWaiting(commitment: Hex32): boolean {
    const lane = lc(this.world.senderFor(commitment));
    return (this.world.openRows?.() ?? []).some((r) => (r.note ? lc(r.note.commitmentId) === lc(commitment) : lc(r.from) === lane));
  }

  private postedKey(key: string, body: Hex32): boolean {
    for (const b of this.books.values()) {
      if (!b.posted) continue;
      if ([b.posted.note, ...b.posted.keys].some((k) => k.idempotencyKey === key && k.body !== body)) return true;
    }
    return false;
  }

  private emit(type: SettlementEventType, id: Hex32, actor: Address | 'anyone', via: string, payload: Record<string, unknown>, onChain: boolean, at: Timestamp = this.now()): void {
    if (this.replaying === id) return;
    const prev = this.log_.at(-1);
    const body = { seq: (prev?.seq ?? -1) + 1, type, commitmentId: id, at, actor, submittedVia: via, payload: toJson(payload) as Record<string, unknown>, prevHash: prev?.hash ?? GENESIS_HASH };
    const event = { ...body, hash: canonicalKeccak(body) } as SettlementEvent;
    this.log_.push(event);
    if (onChain) this.onChain.add(event.seq);
  }

  private bookOf(id: Hex32): Book {
    return this.books.get(id) ?? refuse('not_found', `no commitment ${id}`);
  }

  private async check(m: SignableMessage, signer: Address, what: string, party?: SignerCheck): Promise<void> {
    if (!(await verifyMessage(this.domain, m, signer, party))) refuse('invalid_signature', `${what} signature does not recover to ${signer}`);
  }

  signerCheck(block?: bigint): SignerCheck {
    const at = this.world.callAt && !this.wall ? (tx: Parameters<NonNullable<EvmChain['callAt']>>[0]) => this.world.callAt!(tx, secs(this.now())) : undefined;
    const newest = this.world.newest ? () => this.world.newest!('now') : undefined;
    const ctx: CheckContext = {
      rules: this.world.deployment.rules,
      from: this.world.senderFor(this.world.deployment.rules),
      gasPrice: async () => (await this.world.gasPrice?.()) ?? 1_000_000_000n,
      ...(block === undefined ? { plannedCode: (address: Address, signature: Hex) => this.plannedCode(address, signature) } : {}),
    };
    const pinned = block === undefined && !at ? this.world.pinned?.bind(this.world) : undefined;
    if (pinned) return (digest, signature, signer) => pinned((n) => chainSignerCheck(this.world.publicClient, ctx, { blockNumber: n })(digest, signature, signer), undefined, 'now');
    return chainSignerCheck(this.world.publicClient, ctx, block !== undefined ? { blockNumber: block } : at ? { call: at } : newest ? { blockNumber: newest } : {});
  }

  private async plannedCode(address: Address, signature: Hex): Promise<Hex | undefined> {
    if (!this.admits(address)) return undefined;
    const key = await standingKeyFor(address, signature, this.world.chainId);
    return key ? this.runtimeOf(key) : undefined;
  }

  private admits(agent: Address): boolean {
    const prefix = `${lc(agent)}|`;
    return [...this.mandates.keys()].some((k) => k.startsWith(prefix));
  }

  private runtimeOf(key: Address): Promise<Hex> {
    const k = lc(key);
    let p = this.runtimes.get(k);
    if (!p) {
      if (this.runtimes.size >= 256) this.runtimes.clear();
      // eslint-disable-next-line no-restricted-syntax -- a creation reads no state: its code follows from the init code alone, at any block.
      const create = () => this.world.publicClient.call({ data: standingInitCode(key) });
      p = (this.world.pinned ? this.world.pinned(create) : create()).then((r) => {
        if (!r.data || r.data === '0x') throw new Error(`the seller contract's creation for key ${key} returned no code`);
        return r.data;
      });
      p.catch(() => this.runtimes.delete(k));
      this.runtimes.set(k, p);
    }
    return p;
  }

  private async codeNow(address: Address): Promise<Hex> {
    const at = async (blockNumber: bigint | undefined) => (await this.world.publicClient.getCode({ address, ...(blockNumber !== undefined ? { blockNumber } : {}) })) ?? '0x';
    return this.world.pinned ? this.world.pinned(at, undefined, 'now') : at(undefined);
  }

  private minedCheck(block: bigint): SignerCheck {
    const chain = this.signerCheck(block);
    return async (digest, signature, signer) => (await recoversFrom(digest, signature, signer)) || chain(digest, signature, signer);
  }

  private agreeFromBuyer(m: Agree): void {
    const terms = this.books.get(m.commitmentId)?.state.terms;
    if (terms && lc(m.buyer) !== lc(terms.buyer)) refuse('invalid_signature', 'agreement is not from the buyer');
  }

  get appliesCancel(): boolean {
    return this.world.appliesCancel ?? this.world.abis.rules.some((e) => 'name' in e && e.name === 'cancel');
  }

  private appliedCancel(m: Cancel): Hex32 | undefined {
    const s = this.books.get(m.commitmentId)?.state;
    return s?.kind === 'Refunded' && s.via.kind === 'cancel' && lc(s.via.cancel.signature) === lc(m.signature) ? m.commitmentId : undefined;
  }

  private stepped(state: EscrowState, e: EscrowEvent): EscrowState {
    const r = step(state, e, 'phase_one', this.world.beaconMarginSec, this.world.appliesCure ?? false, this.appliesCancel);
    return r.ok ? r.value : refuse(r.error.type, r.error.detail);
  }

  private amount(v: bigint): TokenAmount {
    return { token: this.token, amount: v.toString() as TokenAmount['amount'] };
  }

  private scopeFor(agent: Address, clubId: string, terms: AnyCommitmentTerms, club: Club | undefined): Scope {
    const m = this.mandates.get(`${lc(agent)}|${clubId}`);
    if (m) return m.scope;
    if (terms.disclosure.level !== 'public' && club?.rulebook.identityModes.includes('pseudonymous')) {
      return { roles: ['buyer', 'seller'], maxPerCommitment: terms.price, maxDaily: { token: terms.price.token, amount: UINT256_MAX } as TokenAmount, expiresAt: '9999-12-31T23:59:59Z' };
    }
    return refuse('scope_exceeded', `${agent} has no mandate in club ${clubId}`);
  }

  private isMember(club: Club, agent: Address, terms: AnyCommitmentTerms): boolean {
    if (club.rulebook.open) return true;
    if (!this.mandates.has(`${lc(agent)}|${club.id}`) && terms.disclosure.level !== 'public' && club.rulebook.identityModes.includes('pseudonymous')) return true;
    const principal = this.mandates.get(`${lc(agent)}|${club.id}`)?.principal;
    return this.genesis.members.some((m) => m.clubId === club.id && (lc(m.member) === lc(agent) || (principal !== undefined && lc(m.member) === lc(principal))));
  }

  private useNonce(book: Book | null, key: string, dryRun: boolean): void {
    if (this.nonces.has(key)) refuse('nonce_reused', `nonce ${key} was used before`);
    if (dryRun) return;
    this.nonces.add(key);
    book?.nonces.push(key);
  }

  private async apply(s: Submission, options: Relay, dryRun: boolean): Promise<Hex32> {
    const at = this.now();
    const via = options.via ?? 'direct';
    switch (s.kind) {
      case 'offer': {
        const c = s.commitment;
        const t = termsOf(c);
        if (!(await verifyTerms(this.domain, t, c.signatures.seller, t.seller, this.signerCheck()))) refuse('invalid_signature', await this.whyTakeRefused(t.seller, c.signatures.seller as Hex));
        if (this.books.has(c.id)) refuse('invalid_state', `commitment ${c.id} was already offered`);
        for (const token of [t.price.token, t.adjudication.fee.token, t.settlement.token]) {
          if (lc(token) !== this.token) {
            refuse('invalid_terms', `the terms are in ${token}; this deployment's contracts serve one token, ${this.token} (ADR-0031 §2). Offer the terms in that token, or use a deployment for the other one`);
          }
        }
        const club = this.genesis.clubs.find((k) => k.id === t.clubId && k.rulebookHash === t.rulebookHash);
        const onChain = dryRun ? null : await this.stage(c.id).catch(() => null);
        const joining = onChain !== null && STAGES.includes(onChain.stage) && onChain.stage !== 'None';
        const found = joining ? await commitmentTxs(this, c.id) : null;
        const sellerScope: Scope = joining ? { roles: ['seller'], maxPerCommitment: t.price, maxDaily: t.price, expiresAt: '9999-12-31T23:59:59Z' } : this.scopeFor(t.seller, t.clubId, t, club);
        const nonce = `${lc(t.seller)}:terms:${t.nonce}`;
        const r = offer({ commitment: c, at: joining ? t.createdAt : at, sellerScope, rulebook: club?.rulebook ?? null, nonceUsed: this.nonces.has(nonce), profile: 'phase_one' });
        if (!r.ok) return refuse(r.error.type, r.error.detail);
        termsView(t);
        if (dryRun) return c.id;
        const book: Book = { state: r.value, club: club!, sellerSignature: c.signatures.seller as Hex, held: [], released: [], nonces: [], lastEventSeq: 0, updatedAt: at };
        this.useNonce(book, nonce, false);
        this.books.set(c.id, book);
        this.emit('commitment.offered', c.id, t.seller, via, { source: 'adapter', termsHash: c.id, terms: hashedTermsOf(t), sellerSignature: c.signatures.seller }, false);
        for (const tx of found?.txs ?? []) await this.follow(c.id, tx, found!.stages.get(c.id));
        if (found) this.relayedAt.set(c.id, this.log_.length);
        return c.id;
      }
      case 'adjudicator_accept': {
        const m = s.message;
        await this.check(m, m.adjudicator, 'AdjudicatorAcceptance');
        const book = this.bookOf(m.commitmentId);
        this.useNonce(book, `${lc(m.adjudicator)}:${m.nonce}`, true);
        if (BigInt(m.bondReserved.amount) !== 0n) {
          refuse('acceptance_mismatch', `the acceptance reserves a bond of ${m.bondReserved.amount}; this settlement runs the phase-one contracts, which hold no bonds, so bondReserved must be 0 (ADR-0031 §8). Ask the adjudicator to sign its acceptance again with bondReserved 0`);
        }
        const next = this.stepped(book.state, { type: 'adjudicator_accept', at, message: m });
        if (dryRun) return m.commitmentId;
        this.useNonce(book, `${lc(m.adjudicator)}:${m.nonce}`, false);
        book.state = next;
        book.acceptance = m;
        this.emit('adjudicator.accepted', m.commitmentId, m.adjudicator, via, { source: 'adapter', seedCommitment: m.seedCommitment, bondRequired: m.bondReserved, acceptance: m }, false);
        return m.commitmentId;
      }
      case 'agree':
        this.agreeFromBuyer(s.message);
        await this.check(s.message, s.message.buyer, 'Agree', this.signerCheck());
        return this.agree(s.message, via, dryRun).id;
      case 'fund':
        if (dryRun) return s.message.commitmentId;
        return this.fund(s.message, null, options);
      case 'agree_and_fund': {
        const id = s.agree.commitmentId;
        if (id !== s.funding.commitmentId) refuse('invalid_terms', 'agreement and funding name different commitments');
        if (s.operatorFee && s.operatorFee.commitmentId !== id) refuse('invalid_terms', 'the operator fee names another commitment');
        if (this.fundedBy(id, s.funding.signature)) return this.feeAlone(id, s, options, dryRun);
        this.agreeFromBuyer(s.agree);
        await this.check(s.agree, s.agree.buyer, 'Agree', this.signerCheck());
        const { announce, undo } = this.agree(s.agree, via, dryRun, true);
        if (dryRun) return id;
        try {
          return await this.fund(s.funding, s.operatorFee ?? null, options, announce);
        } catch (e) {
          undo();
          if (e instanceof Refusal && (await this.stage(id).catch(() => null))?.stage === 'Held') {
            await this.catchUp(id);
            if (this.fundedBy(id, s.funding.signature)) return this.feeAlone(id, s, options, false);
          }
          throw e;
        }
      }
      case 'deliver': {
        const d = s.delivery;
        const book = this.bookOf(d.commitmentId);
        if (book.behind?.waiting) return this.join(book, d, dryRun);
        return this.deliver(book, d, options, dryRun);
      }
      case 'early_accept': {
        const m = s.message;
        const book = this.bookOf(m.commitmentId);
        if (this.postDeliveryFirst && this.carrying(book)) await this.postCarried(book, m.commitmentId, this.carrying(book)!, options, dryRun, 'an early accept');
        const carry = this.carrying(book);
        const d = carry ?? book.delivery ?? refuse('invalid_state', 'no delivery was relayed through this adapter; the early accept carries it on chain');
        if (!dryRun) await this.check(m, book.state.terms.buyer, 'EarlyAccept', this.signerCheck());
        const mirror = (at: Timestamp): EscrowEvent[] => [...(carry ? [{ type: 'deliver' as const, at, delivery: carry }] : []), { type: 'early_accept', at, message: m }];
        const found = releasedKey(d, book.state.terms.buyer);
        if (!found) mirror(this.now()).reduce((st, e) => this.stepped(st, e), book.state);
        const proof = found ?? NO_KEY;
        await this.call(m.commitmentId, 'earlyAccept', [termsView(book.state.terms), earlyAcceptView(m), deliveryView(d), d.signature, proof], mirror, options, dryRun, m.buyer, carry ? { delivery: carry } : {});
        return m.commitmentId;
      }
      case 'cancel': {
        const m = s.message;
        const book = this.bookOf(m.commitmentId);
        if (!dryRun) await this.check(m, book.state.terms.seller, 'Cancel', this.signerCheck());
        this.stepped(book.state, { type: 'cancel', at: this.now(), message: m });
        await this.call(m.commitmentId, 'cancel', [termsView(book.state.terms), cancelView(m)], (at) => [{ type: 'cancel', at, message: m }], options, dryRun, m.seller, { cancel: m });
        return m.commitmentId;
      }
      case 'decide': {
        const m = s.message;
        const book = this.bookOf(m.commitmentId);
        if (m.role !== 'appeal' && carriesAppealGround(m)) refuse('invalid_terms', APPEAL_GROUND_APPEAL_ONLY);
        const why = decisionFieldsProblem(m, book.state.kind === 'Escalated');
        if (why) refuse('invalid_terms', why);
        const carry = this.carrying(book);
        if (carry && (m.outcome !== 'accept' || this.postDeliveryFirst)) return this.postThenDecide(book, m, carry, options, dryRun);
        await this.decide(book, m, carry, options, dryRun);
        return m.commitmentId;
      }
      case 'mutual_settle': {
        const m = s.message;
        const book = this.bookOf(m.commitmentId);
        const t = book.state.terms;
        if (!(await verifyMutualSettlement(this.domain, m, t.buyer, t.seller, this.signerCheck()))) refuse('invalid_signature', 'the settlement is not signed by both the buyer and the seller');
        const returned = book.state.kind === 'Held' ? book.state.returned : undefined;
        const late = takesLateWork(book.state, m, this.now()) ? s.delivery : undefined;
        const d = late ?? returned ?? (book.state.kind === 'Held' ? undefined : book.delivery);
        const proof = m.releaseKey && d ? (releasedKey(d, t.buyer) ?? NO_KEY) : NO_KEY;
        const other = m.payouts.find((p) => lc(p.to) !== lc(t.buyerPaymentAddress) && lc(p.to) !== lc(t.sellerPayoutAddress));
        if (other) refuse('invalid_terms', `payout recipient ${other.to} is neither the buyer's payment address nor the seller's payout address: the phase-one contracts pay a mutual settlement to those two only (ADR-0031 §4, ADR-0033)`);
        const settle = (at: Timestamp): EscrowEvent[] => [{ type: 'mutual_settle', at, message: m, rule: { allowed: true, payoutsTo: 'parties' }, ...(late ? { delivery: late } : {}) }];
        if (m.releaseKey && d && !releasedKey(d, t.buyer)) settle(this.now()).reduce((st, e) => this.stepped(st, e), book.state);
        await this.call(m.commitmentId, 'mutualSettle', [termsView(t), mutualView(m), m.releaseKey && d ? deliveryView(d) : NO_DELIVERY, proof], settle, options, dryRun, 'anyone');
        return m.commitmentId;
      }
      case 'trigger':
        return this.timeout(s.commitmentId, s.timeout, options, dryRun);
    }
  }

  private async deliver(book: Book, d: Delivery, options: Relay, dryRun: boolean): Promise<Hex32> {
    const id = d.commitmentId;
    const want = deliveryHash(d);
    const following = book.state.kind === 'Held' && !book.behind;
    if (following && book.posted?.asked && this.sameCopy(book.posted, want)) {
      await this.check({ ...d, type: 'Delivery' }, book.state.terms.seller, 'Delivery', this.signerCheck());
      if (dryRun) return id;
      const kept = options.note ? this.keepPosted(id, book, options.note, false) : 'kept';
      await this.catchUp(id, d).catch(() => undefined);
      if (book.behind?.waiting) return this.join(book, d, false);
      if (this.joined(book, want)) return id;
      return refuse('invalid_state', this.keptNotice(d, kept));
    }
    let tried: Kept | undefined;
    if (following) {
      const landed = await this.landedDelivery(id);
      if (landed.kind === 'landed' && lc(landed.hash) === lc(want)) {
        const r = await this.joinLanded(book, d, landed, options, dryRun);
        if (r === 'joined') return id;
        tried = r;
      }
    }
    if (!dryRun) await this.check({ ...d, type: 'Delivery' }, book.state.terms.seller, 'Delivery', this.signerCheck());
    try {
      await this.call(id, 'deliver', [termsView(book.state.terms), deliveryView(d), d.signature], (at) => [{ type: 'deliver', at, delivery: d }], options, dryRun, book.state.terms.seller, { delivery: d });
      return id;
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      let keep = false;
      if (!dryRun && following && book.state.kind === 'Held' && !book.behind && (e instanceof Reverted || e.revert === 'WrongStage')) {
        if (tried && book.posted && this.sameCopy(book.posted, want)) {
          book.posted.asked = true;
          refuse('invalid_state', this.keptNotice(d, tried));
        }
        const landed = await this.landedDelivery(id, e instanceof Reverted ? e.block : undefined, true);
        if (landed.kind === 'landed') {
          const r = await this.joinLanded(book, d, landed, options, false);
          if (r === 'joined') return id;
          if (book.posted && this.sameCopy(book.posted, want)) book.posted.asked = true;
          refuse('invalid_state', this.keptNotice(d, r, landed.block));
        }
        keep = e instanceof Reverted ? e.at < secs(book.state.terms.timing.deliverBy) : landed.kind === 'unread';
      }
      const signed = !dryRun && book.state.kind === 'Held' && (await verifyMessage(this.domain, { ...d, type: 'Delivery' }, book.state.terms.seller, this.signerCheck()));
      if (e.revert === 'WrongStage' && !dryRun && book.state.kind === 'Held') {
        await this.catchUp(id, signed ? d : undefined);
        if (book.behind?.waiting) return this.join(book, d, false);
        if (signed && this.joined(book, want)) return id;
      }
      if (keep && signed && options.note && book.state.kind === 'Held' && !book.behind) {
        const kept = this.keepPosted(id, book, options.note, false);
        if (book.posted && this.sameCopy(book.posted, want)) book.posted.asked = true;
        refuse(e.problem.type, `${e.problem.detail}. ${this.unconfirmedNotice(kept)}`);
      }
      if (d.attempt !== 1 && e.revert === 'InvalidMessage') {
        refuse('submission_limit_reached', `attempt ${d.attempt} exceeds maxSubmissions ${book.state.terms.timing.maxSubmissions} (${e.problem.detail})`);
      }
      throw e;
    }
  }

  private decisionSteps(m: Decision, carry: Delivery | undefined): (at: Timestamp) => EscrowEvent[] {
    const beacon = m.role === 'primary' || !m.beacon ? null : { round: m.beacon.round, value: m.beacon.value };
    return (at) => [...(carry ? [{ type: 'deliver' as const, at, delivery: carry }] : []), { type: 'decide', at, message: m, beacon }];
  }

  private async decide(book: Book, m: Decision, carry: Delivery | undefined, options: Relay, dryRun: boolean, bare = false): Promise<void> {
    const d = bare ? undefined : (carry ?? book.delivery);
    const mirror = this.decisionSteps(m, carry);
    await this.call(m.commitmentId, 'decide', [termsView(book.state.terms), decisionView(m), d ? deliveryView(d) : NO_DELIVERY, d?.signature ?? '0x'], mirror, options, dryRun, m.adjudicator, { decision: m, ...(carry ? { delivery: carry } : {}) });
  }

  private async postThenDecide(book: Book, m: Decision, carry: Delivery, options: Relay, dryRun: boolean): Promise<Hex32> {
    this.decisionSteps(m, carry)(this.now()).reduce((st, e) => this.stepped(st, e), book.state);
    await this.check(m, m.adjudicator, 'Decision', this.signerCheck());
    await this.deliver(book, carry, options, true);
    if (dryRun) return m.commitmentId;
    const n = options.note;
    const own: Relay = n ? { ...options, note: { commitmentId: n.commitmentId, call: '', via: n.via, submission: { kind: 'deliver', delivery: carry } } } : options;
    try {
      await this.deliver(book, carry, own, false);
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      const p = problem(e.problem.type, `a ${m.outcome} waits for the posted delivery, and posting the carried delivery failed: ${e.problem.detail}. The decision was not sent.`);
      throw e instanceof Reverted ? new Reverted(p, e.block, e.at) : new Refusal(p, e.revert);
    }
    await this.decide(book, m, this.carrying(book), options, false, m.outcome !== 'accept');
    return m.commitmentId;
  }

  private async postCarried(book: Book, id: Hex32, carry: Delivery, options: Relay, dryRun: boolean, what: string): Promise<void> {
    await this.deliver(book, carry, options, true);
    if (dryRun) return;
    const n = options.note;
    const own: Relay = n ? { ...options, note: { commitmentId: n.commitmentId, call: '', via: n.via, submission: { kind: 'deliver', delivery: carry } } } : options;
    try {
      await this.deliver(book, carry, own, false);
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      const p = problem(e.problem.type, `${what} waits for the posted delivery, and posting the carried delivery of ${id} failed: ${e.problem.detail}. Nothing else was sent.`);
      throw e instanceof Reverted ? new Reverted(p, e.block, e.at) : new Refusal(p, e.revert);
    }
  }

  private joined(book: Book, want: Hex32): boolean {
    return book.state.kind !== 'Held' && !!book.delivery && lc(deliveryHash(book.delivery)) === lc(want);
  }

  private sameCopy(p: PostedCopy, want: Hex32): boolean {
    return lc(deliveryHash(deliveryOf(p.note)!)) === lc(want);
  }

  async carryDelivery(d: Delivery): Promise<Problem | null> {
    const book = this.books.get(d.commitmentId);
    if (!book) return problem('not_found', `no commitment ${d.commitmentId}`);
    if (book.state.kind !== 'Held') return problem('invalid_state', `a carried delivery needs a held commitment; it is ${book.state.kind}`);
    if (d.attempt !== 1) return problem('submission_limit_reached', `attempt ${d.attempt} exceeds maxSubmissions ${book.state.terms.timing.maxSubmissions}`);
    const long = oversizedPartySignature({ kind: 'deliver', delivery: d });
    if (long) return problem('payload_too_large', long);
    if (!(await verifyMessage(this.domain, { ...d, type: 'Delivery' }, book.state.terms.seller, this.signerCheck()))) return problem('invalid_signature', 'the delivery is not signed by the seller');
    book.carried = d;
    this.dirty.add(d.commitmentId);
    return null;
  }

  private carrying(book: Book): Delivery | undefined {
    return book.state.kind === 'Held' ? book.carried : undefined;
  }

  private agree(m: Agree, via: string, dryRun: boolean, deferred = false): { id: Hex32; announce: (at?: Timestamp) => void; undo: () => void } {
    const book = this.bookOf(m.commitmentId);
    const { terms } = book.state;
    const nonce = `${lc(m.buyer)}:${m.nonce}`;
    this.useNonce(book, nonce, true);
    const buyerScope = this.scopeFor(terms.buyer, terms.clubId, terms, book.club);
    const day = `${lc(terms.buyer)}|${this.now().slice(0, 10)}`;
    const spent = this.spent.get(day) ?? 0n;
    const next = this.stepped(book.state, { type: 'agree', at: this.now(), message: m, buyerScope, spentToday: this.amount(spent), memberAdmitted: this.isMember(book.club, terms.buyer, terms) });
    const none = () => undefined;
    if (dryRun) return { id: m.commitmentId, announce: none, undo: none };
    const prev = book.state;
    const price = BigInt(terms.price.amount);
    this.useNonce(book, nonce, false);
    book.state = next;
    book.agree = m;
    book.spent = { day, amount: terms.price.amount };
    this.spent.set(day, spent + price);
    const announce = (at?: Timestamp) => this.emit('commitment.agreed', m.commitmentId, m.buyer, via, { source: 'adapter', termsHash: m.commitmentId }, false, at);
    if (!deferred) announce();
    return {
      id: m.commitmentId,
      announce,
      undo: () => {
        book.state = prev;
        delete book.agree;
        delete book.spent;
        this.nonces.delete(nonce);
        book.nonces = book.nonces.filter((n) => n !== nonce);
        this.spent.set(day, (this.spent.get(day) ?? price) - price);
      },
    };
  }

  private async fund(m: Extract<Submission, { kind: 'fund' }>['message'], fee: TransferAuthorization | null, options: Relay, mined?: (at: Timestamp) => void): Promise<Hex32> {
    const book = this.bookOf(m.commitmentId);
    if (book.state.kind !== 'Agreed' || !book.acceptance || !book.agree) return refuse(book.state.kind === 'Offered' ? 'acceptance_missing' : 'invalid_state', `funding needs an agreed commitment; it is ${book.state.kind}`);
    const terms = book.state.terms;
    const t = termsView(terms);
    const expected = await this.fundingAuthorization(terms);
    if (lc(m.from) !== lc(terms.buyerPaymentAddress)) refuse('invalid_signature', `funding authorization is not from the buyer's payment address ${terms.buyerPaymentAddress}`);
    if (lc(m.token) !== this.token || BigInt(m.value) !== expected.value || m.nonce !== expected.nonce || m.scheme !== 'erc3009') {
      refuse('invalid_terms', 'on EVM the funding is an ERC-3009 authorization of price + fee to the CPP collector, nonce = the payer-agnostic PaymentInfo hash (ADR-0025)');
    }
    const buyerScope = this.scopeFor(terms.buyer, terms.clubId, terms, book.club);
    const balance = await this.tokenBalance(terms.buyerPaymentAddress, true);
    const args = [t, book.sellerSignature, acceptanceView(book.acceptance), agreeView(book.agree), { signature: m.signature }];
    const mirror = (at: Timestamp): EscrowEvent[] => [{ type: 'fund', at, message: m, buyerScope, balance: this.amount(balance), gasBuffer: this.amount(0n) }];
    const standing = await this.firstTake(terms, book);
    const ctx: CallContext = { ...(mined ? { mined } : {}), ...(standing ? { standing } : {}) };
    if (!fee) {
      await this.call(m.commitmentId, 'agreeAndFund', args, mirror, options, false, m.from, ctx);
      return m.commitmentId;
    }
    if (lc(fee.from) !== lc(terms.buyerPaymentAddress)) refuse('invalid_terms', `the operator fee must come from the buyer's payment address ${terms.buyerPaymentAddress}`);
    if (lc(fee.token) !== this.token) refuse('invalid_terms', `the operator fee is in ${fee.token}, not the price token`);
    if (lc(fee.to) === lc(fee.from)) refuse('invalid_terms', 'the operator fee pays its own payer');
    if (fee.nonce !== operatorFeeNonce(m.commitmentId)) refuse('invalid_terms', 'the operator fee nonce must be keccak256(abi.encode(commitmentId, "operator_fee"))');
    const { token, rules, multicall } = this.world.deployment;
    const feeCall = encodeFunctionData({
      abi: this.world.abis.token,
      functionName: 'transferWithAuthorization',
      args: [getAddress(fee.from), getAddress(fee.to), BigInt(fee.value), BigInt(secs(fee.validAfter)), BigInt(secs(fee.validBefore)), fee.nonce, fee.signature],
    });
    if (await this.nonceUsed(m.commitmentId, token, feeCall)) {
      const paid = await this.feePaidEarlier(fee, terms.createdAt);
      if (paid === false) refuse('payment_required', 'the operator fee authorization for this commitment was used, and this node sees no payment to this operator from it (a public RPC can lag a few seconds behind; retry); or relay the agreement through another operator or submit it directly to the settlement layer');
      const feePaid = paid ? 'by an earlier transaction' : 'unverified';
      await this.call(m.commitmentId, 'agreeAndFund', args, mirror, options.note ? { ...options, note: { ...options.note, feePaid } } : options, false, m.from, ctx);
      this.emit('fee.operator', m.commitmentId, m.from, options.via ?? 'direct', { source: 'adapter', from: lc(fee.from), to: lc(fee.to), amount: this.amount(BigInt(fee.value)), paid: feePaid }, false);
      return m.commitmentId;
    }
    const fundCall = encodeFunctionData({ abi: this.world.abis.rules, functionName: 'agreeAndFund', args });
    const bundle = encodeFunctionData({
      abi: this.world.abis.multicall,
      functionName: 'aggregate3',
      args: [
        [
          { target: token, allowFailure: false, callData: feeCall },
          { target: rules, allowFailure: false, callData: fundCall },
        ],
      ],
    });
    await this.send(m.commitmentId, 'agreeAndFund', multicall, bundle, mirror, options, false, m.from, { ...ctx, operatorFee: { from: lc(fee.from), to: lc(fee.to), amount: this.amount(BigInt(fee.value)) } });
    return m.commitmentId;
  }

  private async whyTakeRefused(seller: Address, signature: Hex): Promise<string> {
    const plain = 'the seller did not sign these terms';
    const fill = decodeStandingSignature(signature)?.fill;
    if (!fill) return plain;
    if (!this.admits(seller) && (await this.codeNow(seller).catch(() => '0x')) === '0x') {
      return `this operator reads a seller contract before its deployment only for a seller it admits by mandate, and ${seller} holds none here; deploy the contract first, or offer through an operator that admits it`;
    }
    const chainSec = this.wall ? Number((await this.world.publicClient.getBlock(this.world.newest ? { blockNumber: await this.world.newest('now') } : { blockTag: 'latest' }).catch(() => null))?.timestamp ?? -1) : secs(this.now());
    return chainSec >= 0 && fill.createdAt > BigInt(chainSec)
      ? `the seller contract approves a take only from its createdAt on, and this take's createdAt ${toTimestamp(Number(fill.createdAt) * 1000)} is after the chain's newest block time ${toTimestamp(chainSec * 1000)}; date the take at or before that block's time and sign it again`
      : plain;
  }

  private async firstTake(terms: AnyCommitmentTerms, book: Book): Promise<{ seller: Address; key: Address } | undefined> {
    const key = await standingKeyFor(terms.seller, book.sellerSignature, this.world.chainId);
    if (!key || (await this.codeNow(terms.seller)) !== '0x') return undefined;
    return { seller: terms.seller, key };
  }

  private async deployFor(id: Hex32, book: Book, s: { seller: Address; key: Address }, options: Relay, time: number): Promise<void> {
    const k = lc(s.seller);
    const before = this.deploying.get(k) ?? Promise.resolve();
    const run = before.then(async () => {
      if ((await this.codeNow(s.seller)) !== '0x') return;
      const terms = book.state.terms;
      const elsewhere = `deploy it yourself, one transaction to ${CREATE2_DEPLOYER} that anyone may send, then fund through any operator or directly to the settlement layer`;
      const scope = this.scopeFor(s.seller, terms.clubId, terms, book.club);
      if (!scope.roles.includes('seller') || !(Date.parse(this.now()) < Date.parse(scope.expiresAt))) {
        refuse('relay_refused', `this operator deploys a seller contract only for a seller it admits, and ${s.seller} holds no mandate in force for the seller's role in club ${terms.clubId}; ${elsewhere}`);
      }
      const day = this.now().slice(0, 10);
      const used = this.deployedOn.get(day) ?? 0;
      const { perDay, maxGas } = this.deployBudget;
      if (used >= perDay) refuse('relay_refused', `this operator deploys at most ${perDay} standing sellers' contracts a day at its own gas and has deployed ${used} today; ${elsewhere}`);
      this.deployedOn.set(day, used + 1);
      let sent = false;
      try {
        await this.sendDeployment(id, book, s, options, time, maxGas, elsewhere, () => (sent = true));
      } finally {
        if (!sent) this.deployedOn.set(day, (this.deployedOn.get(day) ?? 1) - 1);
      }
    });
    const settled = run.catch(() => undefined);
    this.deploying.set(k, settled);
    void settled.then(() => {
      if (this.deploying.get(k) === settled) this.deploying.delete(k);
    });
    return run;
  }

  private async sendDeployment(id: Hex32, book: Book, s: { seller: Address; key: Address }, options: Relay, time: number, maxGas: bigint, elsewhere: string, onSent: () => void): Promise<void> {
    const dep = standingDeployment(s.key);
    const from = options.sender ? privateKeyToAccount(options.sender).address : this.world.senderFor(id);
    // eslint-disable-next-line no-restricted-syntax -- see the line above
    const estimate = () => this.world.publicClient.estimateGas({ account: from, to: dep.to, data: dep.data });
    const gas = await (this.world.pinned ? this.world.pinned(estimate) : estimate()).catch(async (e: unknown) => {
      if ((await this.codeNow(s.seller)) !== '0x') return null;
      throw e;
    });
    if (gas === null) return;
    if (gas > maxGas) refuse('relay_refused', `the seller contract's deployment needs about ${gas} gas, above this operator's budget of ${maxGas} gas for one; ${elsewhere}`);
    let mined: Mined;
    try {
      mined = await this.world.send({ ...(options.sender ? { key: options.sender } : { lane: id }), ...dep, gasCap: (maxGas * 105n) / 100n, gasMarginPct: 5, ...broadcast(options) }, this.wall ? undefined : time);
    } catch (e) {
      if (e instanceof RelayRefused) refuse('relay_refused', `this operator cannot deploy the seller contract now: ${e.message}; ${elsewhere}`);
      onSent();
      throw e;
    }
    onSent();
    (book.deployed ??= []).push({ day: this.now().slice(0, 10), gasUsed: mined.gasUsed.toString() });
    this.dirty.add(id);
    if ((await this.codeNow(s.seller)) === '0x') refuse('relay_refused', `the seller contract's deployment in ${mined.hash} left no code at ${s.seller}; ${elsewhere}`);
  }

  private async feePaidEarlier(fee: TransferAuthorization, since: Timestamp): Promise<boolean | null> {
    const event = this.world.abis.token.find((x): x is AbiEvent => x.type === 'event' && x.name === 'AuthorizationUsed');
    if (!event) return null;
    const { token, fromBlock } = this.world.deployment;
    const latest = await this.world.publicClient.getBlockNumber();
    const blockMs = this.world.blockMs ?? 12_000;
    const elapsed = Math.max(0, Date.parse(this.now()) - Date.parse(since));
    const span = BigInt(Math.min(FEE_SEARCH_MS / blockMs, Math.ceil(elapsed / blockMs) + FEE_SEARCH_SLACK_MS / blockMs));
    const from = this.wall && latest - span > fromBlock ? latest - span : fromBlock;
    let at: { transactionHash: Hex | null; logIndex: number | null } | undefined;
    for (let end = latest; !at && end >= from; end -= LOG_RANGE) {
      const start = end - LOG_RANGE + 1n > from ? end - LOG_RANGE + 1n : from;
      [at] = await halving(start, end, (a, b) => this.world.publicClient.getLogs({ address: token, event, args: { authorizer: getAddress(fee.from), nonce: fee.nonce }, fromBlock: a, toBlock: b }));
    }
    if (!at) return false;
    const receipt = await this.world.publicClient.getTransactionReceipt({ hash: at.transactionHash! });
    const next = receipt.logs.find((l) => l.logIndex === at.logIndex! + 1);
    if (!next || lc(next.address) !== lc(token)) return false;
    const [paid] = this.decode([next]);
    return paid?.eventName === 'Transfer' && lc(String(paid.args['from'])) === lc(fee.from) && lc(String(paid.args['to'])) === lc(fee.to) && BigInt(String(paid.args['amount'] ?? paid.args['value'] ?? 0)) >= BigInt(fee.value);
  }

  private async nonceUsed(id: Hex32, token: Address, data: Hex): Promise<boolean> {
    try {
      await this.world.simulate({ from: this.world.senderFor(id), to: token, data }, this.wall ? undefined : secs(this.now()));
      return false;
    } catch (e) {
      return problemFromRevert(this.abi, revertData(e)).type === 'nonce_reused';
    }
  }

  private async timeout(id: Hex32, timeout: TimeoutKind, options: Relay, dryRun: boolean): Promise<Hex32> {
    const book = this.bookOf(id);
    const ran = RAN[timeout];
    if (ran && !book.behind && this.log_.some((e) => e.commitmentId === id && e.type === ran && (timeout !== 'refund' || e.payload['via'] === 'reject_grace_ended') && this.stands(book, e))) return id;
    const t = termsView(book.state.terms);
    switch (timeout) {
      case 'expire_offer': {
        if (book.behind || book.retry) refuse('invalid_state', this.lag(id)!);
        const at = this.now();
        const before = book.state;
        const next = this.stepped(before, { type: 'expire', at });
        const block = await this.world.publicClient.getBlock({ blockTag: 'latest' });
        const timing = before.terms.timing;
        const due = Math.min(Date.parse(timing.offerExpiresAt), Date.parse(timing.fundBy));
        if (this.wall && Number(block.timestamp) * 1000 < due) {
          refuse('invalid_state', `the chain's latest block (${toTimestamp(Number(block.timestamp) * 1000)}) is still before this offer's deadline ${toTimestamp(due)}, so it can still be funded; ask again after that block time`);
        }
        if (!this.surelyPast(due)) {
          refuse('invalid_state', `the chain's clock is past this offer's deadline ${toTimestamp(due)}, but real time is not: one node may be wrong, so this operator marks no offer expired yet; ask again after that time`);
        }
        const onChain = await this.stage(id, block.number ?? undefined);
        if (onChain.stage !== 'None') {
          refuse('invalid_state', `the contract holds this deal ${onChain.stage}: it was funded, so it is not an expired offer. This node applies the funding at its next sync`);
        }
        if (dryRun) return id;
        book.state = next;
        this.emit('offer.expired', id, 'anyone', options.via ?? 'direct', { from: before.kind }, false, at);
        return id;
      }
      case 'reclaim':
        await this.call(id, 'reclaim', [t], (at) => [{ type: 'reclaim', at }], options, dryRun, 'anyone');
        return id;
      case 'fallback':
        await this.call(id, 'triggerFallback', [t], (at) => [{ type: 'trigger_fallback', at }], options, dryRun, 'anyone');
        return id;
      case 'default':
        await this.call(id, 'triggerDefault', [t], (at) => [{ type: 'trigger_default', at }, { type: 'apply_default_outcome', at }], options, dryRun, 'anyone');
        return id;
      case 'refund':
        await this.call(id, 'triggerRefund', [t], (at) => [{ type: 'trigger_refund', at }], options, dryRun, 'anyone');
        return id;
      case 'apply_default': {
        const s = book.state;
        if (s.kind === 'Refunded' && s.via.kind === 'default_outcome') return id;
        return refuse('invalid_state', 'no default to apply');
      }
      case 'appeal_expiry':
        return refuse('invalid_state', PHASE_ONE_NO_APPEAL);
      case 'settle':
        return refuse('invalid_state', 'settle applies to settle_after_window (Phase 4); guaranteed_on_decision settles at the decision');
    }
  }

  private async call(id: Hex32, fn: string, args: unknown[], mirror: (at: Timestamp) => EscrowEvent[], options: Relay, dryRun: boolean, actor: Address | 'anyone', ctx: CallContext = {}): Promise<void> {
    const data = encodeFunctionData({ abi: this.world.abis.rules, functionName: fn, args });
    await this.send(id, fn, this.world.deployment.rules, data, mirror, options, dryRun, actor, ctx);
  }

  private async strikeFunding(book: Book, block: bigint): Promise<void> {
    const t = book.state.terms;
    const check = this.signerCheck(block);
    const fails = async (signer: Address, holds: (c: SignerCheck) => Promise<boolean>) => {
      try {
        const code = (await this.world.publicClient.getCode({ address: signer, blockNumber: block })) ?? '0x';
        return code !== '0x' && !(await holds(check));
      } catch {
        return false;
      }
    };
    const until = Date.parse(this.now()) + 3_600_000;
    if (await fails(t.seller, (c) => verifyTerms(this.domain, t, book.sellerSignature, t.seller, c))) this.struck.set(lc(t.seller), until);
    if (book.agree && (await fails(t.buyer, (c) => verifyMessage(this.domain, { ...book.agree!, type: 'Agree' }, t.buyer, c)))) this.struck.set(lc(t.buyer), until);
  }

  private mirrored(state: EscrowState, events: readonly EscrowEvent[], fn: string): EscrowState {
    let next = state;
    for (const e of events) {
      const r = step(next, e, 'phase_one', this.world.beaconMarginSec, this.world.appliesCure ?? false, this.appliesCancel);
      if (!r.ok) throw new Error(`EVM/core divergence: the contract accepts ${fn} but core refuses ${e.type} in ${next.kind}: ${r.error.type}: ${r.error.detail}`);
      next = r.value;
    }
    return next;
  }

  private async send(id: Hex32, fn: string, to: Address, data: Hex, mirror: (at: Timestamp) => EscrowEvent[], options: Relay, dryRun: boolean, actor: Address | 'anyone', ctx: CallContext = {}): Promise<void> {
    const book = this.bookOf(id);
    if (book.retry && !book.behind && TIMEOUTS.has(fn)) {
      book.retry = { ...book.retry, nextAt: Math.min(book.retry.nextAt, this.nowMs()) };
      const before = book.retry;
      await this.catchUp(id).catch((e: unknown) => this.retryFailed(id, book, e));
      if (book.retry === before && !book.behind) this.retryMissed(id, book);
    }
    if ((book.behind && !TIMEOUTS.has(fn)) || (book.retry && !book.behind)) refuse('invalid_state', this.lag(id)!);
    if (fn === 'agreeAndFund') {
      const t = book.state.terms;
      const struck = [t.buyer, t.seller].find((a) => (this.struck.get(lc(a)) ?? 0) > Date.parse(this.now()));
      if (struck) refuse('relay_refused', `a funding this operator relayed for ${struck} passed its simulation and reverted on chain because ${struck}'s signature failed at that block, so this operator relays no funding naming it until ${toTimestamp(this.struck.get(lc(struck))!)}; submit it through another operator or directly to the settlement layer`);
    }
    const key = options.sender;
    const from = key ? privateKeyToAccount(key).address : this.world.senderFor(id);
    const at = this.now();
    const time = secs(at);
    const simulate = async (overrides?: ReadonlyArray<{ address: Address; code: Hex }>) => {
      try {
        await this.world.simulate({ from, to, data, ...(overrides ? { overrides } : {}) }, this.wall ? undefined : time);
      } catch (e) {
        if (missingBlock(e)) throw e;
        if (e instanceof RelayRefused) refuse('relay_refused', `this operator cannot relay it now: ${e.message}; submit the same signed message through another operator or directly to the settlement layer`);
        const raw = revertData(e);
        if (raw === undefined && !/revert/i.test(String((e as Error).message))) throw e;
        throw new Refusal(problemFromRevert(this.abi, raw), revertName(this.abi, raw));
      }
    };
    await simulate(ctx.standing ? [{ address: ctx.standing.seller, code: await this.runtimeOf(ctx.standing.key) }] : undefined);
    const before = book.state;
    const next = book.behind ? before : this.mirrored(before, mirror(at), fn);
    if (dryRun) return;
    if (ctx.standing) {
      await this.deployFor(id, book, ctx.standing, options, time);
      await simulate();
    }
    let mined: Mined;
    const note: RelayNote | undefined = key || !options.note ? undefined : { ...options.note, call: fn, ...(ctx.delivery && options.note.submission.kind !== 'deliver' ? { delivery: ctx.delivery } : {}) };
    try {
      mined = await this.world.send({ ...(key ? { key } : { lane: id }), to, data, ...(note ? { note } : {}), ...broadcast(options) }, this.wall ? undefined : time);
    } catch (e) {
      if (e instanceof RelayRefused) refuse('relay_refused', `this operator cannot relay it now: ${e.message}; submit the same signed message through another operator or directly to the settlement layer`);
      throw e;
    }
    if (mined.status !== 'success') {
      if (!this.wall) throw new Error(`${fn} reverted on chain after a passing simulation: ${mined.hash}`);
      this.done(mined.hash, options);
      if (fn === 'agreeAndFund') await this.strikeFunding(book, mined.blockNumber);
      throw new Reverted(problem('invalid_state', `${fn} reverted on chain in ${mined.hash} after a passing simulation (the state or a deadline moved in between); nothing changed`), mined.blockNumber, mined.timestamp);
    }
    this.balanceCache.clear();
    if (book.behind) return this.landBehind(id, book, fn, to, data, mined, options);
    const blockAt = toTimestamp(mined.timestamp * 1000);
    const after = blockAt === at ? next : this.mirrored(before, mirror(blockAt), fn);
    const logs = this.decode(mined.logs);
    const expect = chainStageOf(after.kind);
    const onChain = await this.atReceipt(() => this.stage(id, mined.blockNumber), (s) => s.stage === expect);
    if (onChain.stage !== expect) throw new Error(`EVM/core divergence after ${fn}: the contract is ${onChain.stage}, core is ${after.kind}`);
    if (ctx.delivery) {
      const want = deliveryHash(ctx.delivery);
      const stored = await this.atReceipt(() => this.read<Hex32>(this.world.deployment.rules, this.world.abis.rules, 'deliveryHashOf', [id], mined.blockNumber), (h) => h === want);
      if (stored !== want) throw new Error(`EVM/core divergence after ${fn}: the contract stores delivery ${stored}, core holds ${want}`);
    }
    this.record(id, book, fn, before, after, logs, mined, blockAt, options.via ?? 'direct', actor, ctx);
    this.addStep(id, book, { tx: mined.hash, block: mined.blockNumber.toString(), to, data });
    this.relayedAt.set(id, this.log_.length);
    this.done(mined.hash, options);
  }

  private async landBehind(id: Hex32, book: Book, fn: string, to: Address, data: Hex, mined: Mined, options: Relay): Promise<void> {
    const was = book.behind!;
    const stage = await this.atReceipt(() => this.stage(id, mined.blockNumber), (s) => s.stage !== was.stage);
    if (stage.stage === was.stage) throw new Error(`dealOf at ${fn}'s block (${mined.hash}) still shows ${was.stage}; the next sync pass applies the receipt`);
    const tx = chainTx(mined, to, data);
    this.seen(id, mined.hash, book);
    this.addStep(id, book, { tx: mined.hash, block: mined.blockNumber.toString(), to, data });
    if (!was.waiting) this.txs.push({ commitmentId: id, call: fn, hash: mined.hash, from: mined.from, via: options.via ?? 'direct', gasUsed: mined.gasUsed, at: toTimestamp(mined.timestamp * 1000) });
    this.stillBehind(id, book, tx, stage);
    this.relayedAt.set(id, this.log_.length);
    this.done(mined.hash, options);
  }

  private record(id: Hex32, book: Book, fn: string, before: EscrowState, after: EscrowState, logs: readonly DecodedLog[], mined: Pick<Mined, 'hash' | 'from' | 'blockNumber' | 'gasUsed'>, blockAt: Timestamp, via: string, actor: Address | 'anyone', ctx: CallContext): void {
    book.state = after;
    this.seen(id, mined.hash, book);
    if (this.replaying !== id) this.txs.push({ commitmentId: id, call: fn, hash: mined.hash, from: mined.from, via, gasUsed: mined.gasUsed, at: blockAt });
    if (ctx.decision) this.keep(book, undefined, ctx.decision);
    const tx = { tx: mined.hash, block: mined.blockNumber, sender: lc(mined.from), gasUsed: mined.gasUsed };
    ctx.mined?.(blockAt);
    if (ctx.operatorFee) this.emit('fee.operator', id, actor, via, { ...ctx.operatorFee, ...tx }, true, blockAt);
    const own = logs.filter((l) => lc(l.address) === lc(this.world.deployment.rules) && lc(String(l.args['jobId'] ?? l.args['id'])) === lc(id));
    const postings = outPostings(fn, id, before.terms, own, ctx.decision?.role).map((p) => ({ ...p, amount: this.amount(p.amount) }));
    for (const { type, log } of eventTypesFor(fn, logs)) {
      if (type === 'key.released' && log) {
        const a = log.args as { recipient: Address; path: number; scheme: string; ciphertext: string };
        const envelope = { recipient: getAddress(a.recipient), scheme: a.scheme, ciphertext: a.ciphertext } as EncryptedKey;
        if (book.released.some((k) => lc(k.recipient) === lc(envelope.recipient) && k.ciphertext === envelope.ciphertext)) continue;
        book.released.push(envelope);
        this.emit(type, id, actor, via, { recipient: envelope.recipient, envelope, path: KEY_PATHS[a.path] ?? String(a.path), ...tx }, true, blockAt);
      } else {
        this.emit(type, id, actor, via, { ...this.payloadOf(type, before, after, ctx, log), ...(type.startsWith('settlement.') && postings.length ? { postings } : {}), ...tx }, true, blockAt);
      }
      if (type === 'delivery.submitted' && ctx.delivery) this.landDelivery(book, ctx.delivery, id, actor, via, blockAt);
    }
    this.custody(fn, before, after, ctx, id, via, blockAt);
  }

  private landDelivery(book: Book, d: Delivery, id: Hex32, actor: Address | 'anyone', via: string, at: Timestamp): void {
    book.delivery = d;
    this.keep(book, d);
    delete book.carried;
    book.held = d.encryptedKeys.map(signedEnvelope);
    this.releaseHeld(book, id, book.state.terms.adjudication.adjudicator, actor, via, 'delivery', at);
  }

  private custody(fn: string, before: EscrowState, after: EscrowState, ctx: CallContext, id: Hex32, via: string, at: Timestamp): void {
    const book = this.books.get(id)!;
    const a = after.terms.adjudication;
    if (fn === 'triggerFallback') this.releaseHeld(book, id, a.fallbackAdjudicator, 'anyone', via, 'fallback takeover', at);
    if (fn === 'decide' && after.kind === 'Escalated' && before.kind !== 'Escalated' && ctx.decision) {
      const env = (ctx.decision.encryptedKeys ?? []).find((k) => lc(k.recipient) === lc(a.appealAdjudicator));
      if (env) this.release(book, id, signedEnvelope(env), ctx.decision.adjudicator, via, 'escalation', at);
      else if (ctx.synced) this.releaseHeld(book, id, a.appealAdjudicator, ctx.decision.adjudicator, via, 'escalation', at);
    }
  }

  private releaseHeld(book: Book, id: Hex32, recipient: Address, actor: Address | 'anyone', via: string, path: string, at: Timestamp): void {
    const env = book.held.find((k) => lc(k.recipient) === lc(recipient));
    if (env) this.release(book, id, env, actor, via, path, at);
  }

  private release(book: Book, id: Hex32, envelope: EncryptedKey, actor: Address | 'anyone', via: string, path: string, at: Timestamp): void {
    book.released.push(envelope);
    this.emit('key.released', id, actor, via, { source: 'adapter', recipient: envelope.recipient, envelope, path }, false, at);
  }

  private payloadOf(type: SettlementEventType, before: EscrowState, after: EscrowState, c: CallContext, log: DecodedLog | null): Record<string, unknown> {
    switch (type) {
      case 'hold.funded':
        return { amount: 'hold' in after ? after.hold.amount : null };
      case 'delivery.submitted': {
        const d = c.delivery;
        return d ? { attempt: d.attempt, deliveryHash: deliveryHash(d), plaintextSha256: d.plaintextSha256, ciphertext: d.ciphertext } : {};
      }
      case 'judgment.decided':
        return c.decision ? decidedBy(c.decision) : {};
      case 'settlement.released':
        return c.decision ? {} : { via: before.kind === 'Rejected' ? 'accept_after_reject' : 'early_accept' };
      case 'settlement.cancelled':
        return { cancelHash: log ? log.args['cancelHash'] : c.cancel ? cancelHash(c.cancel) : null, ...(c.cancel?.reasonCode ? { reasonCode: c.cancel.reasonCode } : {}) };
      case 'settlement.reject_held':
        return after.kind === 'Rejected' ? { until: after.graceEndsAt } : {};
      case 'settlement.refunded':
        return c.decision ? {} : before.kind === 'Rejected' ? { via: 'reject_grace_ended' } : { via: 'default_outcome', from: before.kind };
      case 'commitment.settled':
        return after.kind === 'Settled' ? { payouts: after.payouts, keyReleased: after.keyReleased } : {};
      case 'offer.expired':
      case 'default.triggered':
        return { from: before.kind };
      case 'fallback.triggered':
        return { beaconRound: log ? Number(log.args['beaconRound']) : beaconRoundFor(after, 'fallback', this.world.beaconMarginSec) };
      default:
        return {};
    }
  }

  private decode(logs: readonly Log[]): DecodedLog[] {
    const out: DecodedLog[] = [];
    for (const l of logs) {
      try {
        const d = decodeEventLog({ abi: this.abi, data: l.data, topics: l.topics });
        out.push({ address: l.address, eventName: d.eventName ?? '', args: (d.args ?? {}) as Record<string, unknown> });
      } catch {
      }
    }
    return out;
  }

  async replayCheck(): Promise<{ ok: boolean; events: number; detail?: string }> {
    const { rules, multicall, fromBlock } = this.world.deployment;
    const latest = await this.world.publicClient.getBlockNumber();
    const rebuilt: SettlementEventType[] = [];
    let txCount = 0;
    for (let n = fromBlock; n <= latest; n++) {
      const block = await this.world.publicClient.getBlock({ blockNumber: n, includeTransactions: true });
      for (const tx of block.transactions) {
        if (typeof tx === 'string' || !tx.to) continue;
        let fn: string | null = null;
        if (lc(tx.to) === lc(rules)) fn = decodeFunctionData({ abi: this.world.abis.rules, data: tx.input }).functionName;
        else if (lc(tx.to) === lc(multicall)) fn = 'agreeAndFund';
        if (!fn) continue;
        const receipt = await this.world.publicClient.getTransactionReceipt({ hash: tx.hash });
        if (receipt.status !== 'success') continue;
        txCount++;
        if (lc(tx.to) === lc(multicall)) rebuilt.push('fee.operator');
        rebuilt.push(...eventTypesFor(fn, this.decode(receipt.logs)).map((e) => e.type));
      }
    }
    const recorded = this.log_.filter((e) => this.onChain.has(e.seq)).map((e) => e.type);
    const ok = txCount === this.txs.length && rebuilt.length === recorded.length && rebuilt.every((t, i) => t === recorded[i]);
    return ok ? { ok, events: rebuilt.length } : { ok, events: rebuilt.length, detail: `chain: ${rebuilt.join(',')} / adapter: ${recorded.join(',')}` };
  }

  follows(id: Hex32): boolean {
    return this.books.has(id);
  }

  applied(id: Hex32, hash: string): boolean {
    return this.appliedTxs.get(id)?.has(lc(hash)) ?? false;
  }

  eventCount(): number {
    return this.log_.length;
  }

  private seen(id: Hex32, hash: string, book?: Book): void {
    const h = lc(hash);
    let set = this.appliedTxs.get(id);
    if (!set) this.appliedTxs.set(id, (set = new Set()));
    if (set.has(h) && !book) return;
    set.add(h);
    if (book && !(book.chainTxs ?? []).includes(h)) {
      book.chainTxs = [...(book.chainTxs ?? []), h];
      this.dirty.add(id);
    }
  }

  dealsIn(from: bigint, to: bigint): Hex32[] {
    const within = (x: ChainStep) => BigInt(x.block) >= from && BigInt(x.block) <= to;
    return [...this.books].filter(([, b]) => b.steps?.some(within)).map(([id]) => id);
  }

  oldestStep(): bigint | undefined {
    const first = [...this.books.values()].flatMap((b) => (b.steps?.length ? [BigInt(b.steps[0]!.block)] : []));
    return first.length ? first.reduce((a, b) => (a < b ? a : b)) : undefined;
  }

  agrees(id: Hex32, found: readonly FoundStep[], from: bigint, to: bigint): boolean {
    const book = this.books.get(id);
    if (!book) return true;
    if (book.state.kind === 'Expired' && found.length) return false;
    const mine = (book.steps ?? []).filter((x) => BigInt(x.block) >= from && BigInt(x.block) <= to);
    const theirs = sinceBase(book, found);
    if (!mine.every((x, i) => theirs[i] && sameStep(x, theirs[i]))) return false;
    mine.forEach((x, i) => {
      if (x.hash || !theirs[i]!.hash) return;
      x.hash = theirs[i]!.hash!;
      this.dirty.add(id);
    });
    return true;
  }

  reconcile(id: Hex32, from: bigint, confirm: { skipSilent: boolean } | null): Promise<Reconciled> {
    return this.enqueue(id, async () => {
      const book = this.books.get(id);
      const mine = book?.steps ?? [];
      if (!book || (!mine.length && book.state.kind !== 'Expired')) return 'same';
      const start = mine.length ? BigInt(mine[0]!.block) : from;
      const history = await dealHistory(this.world, id, start);
      const { head } = history;
      const steps = sinceBase(book, history.steps);
      if (mine.some((x) => BigInt(x.block) > head)) return 'same';
      if (this.agrees(id, steps, 0n, head)) return 'same';
      const { stage } = await this.stage(id, head);
      const shown = book.behind?.stage ?? chainStageOf(book.state.kind);
      const fewer = steps.length < mine.length;
      if (book.base?.block ? stage === 'None' : (stage === 'None') !== (steps.length === 0)) return 'missing';
      if (fewer) {
        const gone = mine.filter((x) => !steps.some((y) => lc(y.tx) === lc(x.tx)));
        if (!(await Promise.all(gone.map((x) => this.landedNow(x.again ?? x.tx)))).includes(false)) return 'same';
      }
      if (fewer || (CHAIN_FINAL.includes(shown) && stage !== shown)) {
        if (!confirm || !(await this.everyNodeHolds(id, book, start, steps, confirm.skipSilent))) return 'missing';
      }
      await this.rebuildBook(id, book, steps, await stepTxs(this.world, steps), stage);
      return fewer ? 'rolled back' : 'rebuilt';
    });
  }

  private async everyNodeHolds(id: Hex32, book: Book, start: bigint, steps: readonly FoundStep[], skipSilent: boolean): Promise<boolean> {
    const said = await Promise.all((this.world.nodes ?? []).map((n) => dealHistory(this.world, id, start, n).then((h) => sinceBase(book, h.steps), () => null)));
    return said.every((s) => (s ? s.length === steps.length && s.every((x, i) => sameStep(x, steps[i]!)) : skipSilent));
  }

  private async rebuildBook(id: Hex32, book: Book, steps: readonly FoundStep[], txs: readonly ChainTx[], stage: string): Promise<void> {
    const before = structuredClone(book);
    this.rebuilding.set(id, before);
    try {
      await this.replay(id, book, steps, txs, stage);
    } catch (e) {
      this.putBack(id, book, before);
      throw e;
    } finally {
      this.rebuilding.delete(id);
    }
  }

  private putBack(id: Hex32, book: Book, to: Book): void {
    for (const n of book.nonces) this.nonces.delete(n);
    for (const n of to.nonces) this.nonces.add(n);
    for (const [b, sign] of [[book, -1n], [to, 1n]] as const) if (b.spent) this.spent.set(b.spent.day, (this.spent.get(b.spent.day) ?? 0n) + sign * BigInt(b.spent.amount));
    for (const k of Object.keys(book)) delete (book as unknown as Record<string, unknown>)[k];
    Object.assign(book, to);
    this.appliedTxs.set(id, new Set(to.chainTxs ?? []));
    this.dirty.add(id);
  }

  private async replay(id: Hex32, book: Book, steps: readonly FoundStep[], txs: readonly ChainTx[], stage: string): Promise<void> {
    const old = book.steps ?? [];
    const { carried } = book;
    const was = book.behind?.stage ?? book.state.kind;
    for (const d of [book.delivery, carried, postedOf(book)]) this.keep(book, d);
    for (const x of old) this.unsee(id, x.tx, book);
    book.steps = [];
    delete book.next;
    delete book.behind;
    delete book.retry;
    if (!book.base) this.fallBehind(id, book, { hash: steps[0]?.tx ?? ('0x' as Hex) }, { stage }, 'the chain rewrote this deal\'s steps, and this node keeps no record from before its funding.');
    else this.restoreTo(book, book.base);
    let same = true;
    for (const [i, tx] of txs.entries()) {
      same &&= !!old[i] && sameStep(old[i], steps[i]!);
      if (same) this.replaying = id;
      try {
        await this.follow(id, tx, { stage });
      } finally {
        this.replaying = null;
      }
      const step = (book.steps as ChainStep[]).find((x) => lc(x.tx) === lc(tx.hash));
      if (step && steps[i]!.hash) step.hash = steps[i]!.hash!;
    }
    if (!book.behind && !book.retry && chainStageOf(book.state.kind) !== stage) {
      this.fallBehind(id, book, { hash: txs.at(-1)?.hash ?? ('0x' as Hex) }, { stage }, `the contract holds this deal ${stage}, while this node's book rebuilt it to ${book.state.kind}.`);
    }
    if (carried && book.state.kind === 'Held') book.carried = carried;
    const now = book.steps as ChainStep[];
    for (const y of now) {
      const x = old.find((o) => o.call === y.call);
      const was = [...(x?.was ?? []), ...(x && lc(x.tx) !== lc(y.tx) ? [x.tx] : [])];
      if (was.length) y.was = was;
    }
    this.forgetAnswers(book, old.filter((x) => !now.some((y) => y.call === x.call)).flatMap((x) => [x.tx, ...(x.was ?? [])]));
    if (old.length > steps.length || was !== (this.books.get(id)!.behind?.stage ?? book.state.kind)) {
      book.takenBack = { at: this.now(), stage };
      this.reopened.push(id);
    }
    book.updatedAt = this.now();
    this.balanceCache.clear();
    this.relayedAt.set(id, this.log_.length);
    this.dirty.add(id);
  }

  private get sequenced(): boolean {
    return (this.world.blockMs ?? 12_000) < 2_000;
  }

  private keepBase(id: Hex32): void {
    const book = this.books.get(id);
    if (!this.sequenced || !book || !PRE_FUNDING.includes(book.state.kind)) return;
    book.base = this.snapshot(book);
  }

  private snapshot(book: Book): BookBase {
    const { terms: _terms, ...state } = book.state; // eslint-disable-line @typescript-eslint/no-unused-vars
    const { acceptance, agree, delivery, carried, held, released, nonces, spent } = book;
    return structuredClone({ state, acceptance, agree, delivery, carried, held, released, nonces, spent });
  }

  async moveBases(anchor: bigint, inDoubt: ReadonlySet<Hex32>): Promise<void> {
    let final: bigint | undefined;
    for (const [id, book] of this.books) {
      if (!book.base || !book.steps?.length || inDoubt.has(id) || CHAIN_FINAL.includes(book.state.kind)) continue;
      const due = book.next && book.steps.find((x) => lc(x.tx) === lc(book.next!.tx));
      if (due && BigInt(due.block) > anchor) continue;
      if (due) final ??= (await this.world.finalBlock?.().catch(() => null))?.number ?? -1n;
      if (due && BigInt(due.block) > final!) continue;
      if (this.lanes.has(this.wall ? id : '') || book.behind || book.retry) continue;
      this.moveBase(id, book);
    }
  }

  private moveBase(id: Hex32, book: Book): void {
    const { next } = book;
    const at = next ? book.steps!.findIndex((x) => lc(x.tx) === lc(next.tx)) : -1;
    if (at >= 0) {
      const { block } = book.steps![at]!;
      const later = book.steps!.slice(at + 1);
      if (later.every((x) => BigInt(x.block) > BigInt(block))) {
        book.base = { ...next!.base, block };
        book.steps = later;
        const gone = returnedIn(next!.base.state);
        if (book.kept) book.kept = { deliveries: book.kept.deliveries.filter((d) => !gone.has(deliveryHash(d))), decisions: book.kept.decisions.filter((d) => !gone.has(d.deliveryHash)) };
      }
    }
    delete book.next;
    const last = book.steps!.at(-1);
    if (last) book.next = { tx: last.tx, base: this.snapshot(book) };
    this.dirty.add(id);
  }

  private addStep(id: Hex32, book: Book, step: FoundStep & { to: Address | null; data: Hex }): void {
    if (!this.sequenced || book.steps?.some((x) => lc(x.tx) === lc(step.tx))) return;
    const { data: sent, ...rest } = step;
    const data = this.repeats(step.to) ? plainCall(this.world, step.to, sent) : sent;
    book.steps = [...(book.steps ?? []), { ...rest, call: keccak256(data), ...(this.repeats(step.to) && data.length <= CALL_CHARS_MAX ? { data } : {}) }];
    let chars = 0;
    for (const x of [...book.steps].reverse()) if ((chars += x.data?.length ?? 0) > CALLS_CHARS_MAX) delete x.data;
    this.dirty.add(id);
  }

  private repeats(to: Address | null): to is Address {
    return !!to && [this.world.deployment.rules, this.world.deployment.multicall].map(lc).includes(lc(to));
  }

  private keepAnswer(book: Book, key: string, answer: NonNullable<Book['replays']>[string]): void {
    book.replays = { ...book.replays, [key]: answer };
    let chars = 0;
    for (const [k, r] of Object.entries(book.replays).reverse()) {
      chars += JSON.stringify(r).length;
      if (chars <= ANSWERS_CHARS_MAX || k === key || r.result.events.some((e) => e.type === 'hold.funded')) continue;
      delete book.replays[k];
      this.idempotency.delete(k);
    }
  }

  private wait(id: Hex32, waiting: ChainTx[], tx: ChainTx): void {
    const whole = JSON.stringify([...waiting, tx]).length <= WAITING_CHARS_MAX;
    waiting.push(whole ? tx : { ...tx, input: '0x', logs: tx.logs.filter((l) => l.topics[1] === id && lc(l.address) === lc(this.world.deployment.rules)), cut: true });
  }

  private keep(book: Book, delivery?: Delivery, decision?: Decision): void {
    if (!this.sequenced) return;
    const kept = (book.kept ??= { deliveries: [], decisions: [] });
    if (delivery && !kept.deliveries.some((d) => deliveryHash(d) === deliveryHash(delivery))) kept.deliveries = this.rebuilding.has(book.state.id) ? [...kept.deliveries, delivery] : boundedCopies(book, [...kept.deliveries, delivery]);
    if (decision && !kept.decisions.some((d) => lc(d.signature) === lc(decision.signature))) kept.decisions = [...kept.decisions, decision].slice(-KEPT_COPIES_MAX);
  }

  private copies(book: Book, known?: Delivery): Delivery[] {
    return [known, book.carried, book.delivery, postedOf(book), ...(book.kept?.deliveries ?? [])].filter((d): d is Delivery => !!d);
  }

  private stands(book: Book, e: SettlementEvent): boolean {
    const { tx } = e.payload;
    if (!this.sequenced || typeof tx !== 'string' || (book.steps ?? []).some((x) => lc(x.tx) === lc(tx))) return true;
    return !!book.base?.block && BigInt(String(e.payload['block'])) <= BigInt(book.base.block) && !!book.chainTxs?.includes(lc(tx));
  }

  private async landedNow(hash: string): Promise<boolean> {
    return this.world.publicClient.getTransactionReceipt({ hash: hash as Hex }).then((r) => r.status === 'success', (e: unknown) => (e instanceof TransactionReceiptNotFoundError ? false : Promise.reject(e)));
  }

  resend(id: Hex32): Promise<string[]> {
    return this.enqueue(id, async () => {
      const book = this.books.get(id);
      const sent: string[] = [];
      let refused: ContractRefused | undefined;
      for (const step of book?.steps ?? []) {
        if (!this.repeats(step.to) || (await this.landedNow(step.again ?? step.tx))) continue;
        const late = await this.receiptOfAny(step.sent?.hashes ?? []);
        if (late) {
          this.resent(id, step, late.transactionHash, late.status);
          sent.push(late.transactionHash);
          continue;
        }
        if (!step.data) {
          refused = new ContractRefused(`this operator did not keep its call, which is over ${CALL_CHARS_MAX} characters or older than the newest ${CALLS_CHARS_MAX} characters of this deal's calls, so it is not sent again`);
          continue;
        }
        const tx = { to: step.to, data: step.data };
        if ((step.reverts ?? 0) >= RESEND_REVERTS_MAX) {
          refused = new ContractRefused(`it landed and reverted ${RESEND_REVERTS_MAX} times, so it is not sent again`);
          continue;
        }
        try {
          await this.world.simulate({ from: this.world.senderFor(id), ...tx });
        } catch (e) {
          if (revertName(this.abi, revertData(e)) === undefined) throw e;
          await this.refusedFree(id, tx, e as Error);
          refused = new ContractRefused((e as Error).message, { cause: e });
          continue;
        }
        const mined = await this.world.send({ lane: id, ...tx, waitMs: RESEND_WAIT_MS, ...(step.sent ? { prior: step.sent } : {}) }).catch((e: unknown) => {
          if (e instanceof NotMined && e.sent) {
            step.sent = e.sent;
            this.dirty.add(id);
          }
          throw e;
        });
        this.resent(id, step, mined.hash, mined.status);
        sent.push(mined.hash);
      }
      if (!sent.length && refused) throw refused;
      this.balanceCache.clear();
      return sent;
    });
  }

  private resent(id: Hex32, step: ChainStep, hash: Hex, status: 'success' | 'reverted'): void {
    delete step.sent;
    this.dirty.add(id);
    this.done(hash);
    if (status === 'success') {
      step.again = hash;
      return;
    }
    step.reverts = (step.reverts ?? 0) + 1;
    throw new Error(`it landed and reverted in ${hash}`);
  }

  private async receiptOfAny(hashes: readonly Hex[]): Promise<{ transactionHash: Hex; status: 'success' | 'reverted' } | undefined> {
    for (const hash of hashes) {
      const r = await this.world.publicClient.getTransactionReceipt({ hash }).catch((e: unknown) => (e instanceof TransactionReceiptNotFoundError ? null : Promise.reject(e)));
      if (r) return { transactionHash: hash, status: r.status };
    }
    return undefined;
  }

  private async refusedFree(id: Hex32, tx: { to: Address; data: Hex }, first: Error): Promise<void> {
    const ask = (block?: bigint) => this.world.publicClient.call({ account: this.world.senderFor(id), ...tx, blockNumber: block });
    const second = await (this.world.pinned ? this.world.pinned(ask, undefined, 'now') : ask()).then(() => undefined, (e: unknown) => e);
    if (second === undefined) throw new Error(`the contract takes the call when it carries no fee, so this operator's relayer is short of test ETH for its gas: ${first.message}`);
    if (revertName(this.abi, revertData(second)) === undefined) throw second;
  }

  private restoreTo(book: Book, to: BookBase): void {
    for (const n of book.nonces) if (!to.nonces.includes(n)) this.nonces.delete(n);
    if (book.spent && !to.spent) this.spent.set(book.spent.day, (this.spent.get(book.spent.day) ?? BigInt(book.spent.amount)) - BigInt(book.spent.amount));
    const { terms } = book.state;
    const { state, block: _block, ...rest } = structuredClone(to); // eslint-disable-line @typescript-eslint/no-unused-vars
    book.state = { ...state, terms } as EscrowState;
    for (const k of ['acceptance', 'agree', 'delivery', 'carried', 'spent', 'posted'] as const) delete book[k];
    for (const [k, v] of Object.entries(rest)) if (v !== undefined) Object.assign(book, { [k]: v });
  }

  private txsOf(landed: readonly string[]): { txs?: string[] } {
    return this.sequenced && landed.length ? { txs: landed.map(lc) } : {};
  }

  private forgetAnswers(book: Book, gone: readonly string[]): void {
    const removed = new Set(gone.map(lc));
    for (const [key, r] of Object.entries(book.replays ?? {})) {
      const txs = [...(r.txs ?? []), ...r.result.events.map((e) => e.payload['tx']).filter((t) => typeof t === 'string')];
      if (!txs.some((t) => removed.has(lc(t)))) continue;
      delete book.replays![key];
      this.idempotency.delete(key);
    }
  }

  reopenedSince(n: number): { ids: Hex32[]; next: number } {
    return { ids: this.reopened.slice(n), next: this.reopened.length };
  }

  takenBack(id: Hex32): string | null {
    const t = this.books.get(id)?.takenBack;
    return t ? `The chain took back this deal's last steps, which this node noticed at ${t.at}; the contract then held it ${t.stage}. The state shown is what the contract holds. A signed message whose step was taken back can be sent again, with the same Idempotency-Key or a new one.` : null;
  }

  async settledForGood(id: Hex32): Promise<boolean> {
    const book = this.books.get(id);
    if (!this.sequenced || !book) return true;
    const final = await this.world.finalBlock?.();
    if (!final || final.number < this.world.deployment.fromBlock) return false;
    if (book.state.kind === 'Expired') return final.timestamp >= secs(book.state.terms.timing.offerExpiresAt) && (await this.stage(id, final.number)).stage === 'None';
    const last = book.steps?.at(-1);
    if (last && BigInt(last.block) > final.number) return false;
    return CHAIN_FINAL.includes((await this.stage(id, final.number)).stage);
  }

  openDeals(): { recent: number; idle: number } {
    const now = Date.parse(this.now());
    const out = { recent: 0, idle: 0 };
    for (const b of this.books.values()) {
      const s = b.state;
      if (this.sequenced && (s.kind === 'Expired' || CHAIN_FINAL.includes(b.behind?.stage ?? s.kind))) {
        if (isPruned(s.terms as AnyCommitmentTerms | PrunedCommitmentTerms)) continue;
        if (s.kind !== 'Expired' && now - Date.parse(b.updatedAt) < SETTLED_WATCH_MS) out.recent++;
        else out.idle++;
        continue;
      }
      if (s.kind === 'Offered' || s.kind === 'Expired' || s.kind === 'Settled' || this.finalAt(b) !== null) continue;
      const t = s.terms.timing;
      const deadlines = PRE_FUNDING.includes(s.kind) ? [Math.min(Date.parse(t.offerExpiresAt), Date.parse(t.fundBy))] : [t.deliverBy, t.judgeBy, t.fallbackBy].map(Date.parse);
      if (s.kind === 'Escalated') deadlines.push(Date.parse(s.escalation.appealDecideBy));
      if (s.kind === 'Rejected') deadlines.push(Date.parse(s.graceEndsAt));
      if (now >= Math.max(...deadlines) + OPEN_GRACE_MS) continue;
      const quiet = now - Date.parse(b.updatedAt);
      const recent = PRE_FUNDING.includes(s.kind) ? quiet < OPEN_GRACE_MS : deadlines.some((d) => Math.abs(now - d) < OPEN_GRACE_MS) || quiet < RECENT_MS || !!b.posted?.confirmed;
      if (recent) out.recent++;
      else out.idle++;
    }
    return out;
  }

  lag(id: Hex32): string | null {
    const book = this.books.get(id);
    const b = book?.behind;
    const r = book?.retry;
    if (!b && r) return `Catching up with the chain: ${r.reason}. This node tries again at ${toTimestamp(Math.ceil(r.nextAt / 1000) * 1000)} (try ${r.tries + 1}), for up to ${RETRY_FOR_MS / 60_000} minutes from the first try; until then the state shown may trail the contract's.`;
    if (!b) return null;
    const shown = `The state shown is the contract's (dealOf: ${b.stage}); this node's events stop before transaction ${b.tx}.`;
    return b.waiting
      ? `Behind the chain: ${b.reason} ${shown} The seller posts the same signed delivery to POST /v1/commitments/${id}/deliveries; this node then joins it to the deal with no second transaction, and the adjudicators get their envelopes.`
      : `Behind the chain: ${b.reason} ${shown}`;
  }

  async observe(txs: readonly ChainTx[], stages: ReadonlyMap<Hex32, { stage: string }>, mark = this.log_.length): Promise<ObserveReport> {
    const report: ObserveReport = { applied: 0, seen: 0, behind: 0, retry: 0, unknown: 0 };
    for (const [id, book] of this.books) {
      if (!book.retry || book.behind || this.nowMs() < book.retry.nextAt) continue;
      await this.enqueue(id, async () => {
        if (!book.retry || book.behind || this.nowMs() < book.retry.nextAt) return;
        const before = book.retry;
        let r = await this.catchUp(id).catch((e: unknown) => this.retryFailed(id, book, e));
        if (book.retry === before && !book.behind) r = this.retryMissed(id, book);
        for (const k of ['applied', 'behind', 'retry'] as const) report[k] += r[k];
      });
    }
    for (const [id, book] of this.books) {
      if (!book.posted) continue;
      await this.enqueue(id, async () => {
        if (book.state.kind === 'Held' && !book.behind && !book.retry) {
          const r = await this.catchUp(id).catch(() => null);
          if (r) for (const k of ['applied', 'behind', 'retry'] as const) report[k] += r[k];
        }
        await this.settlePosted(id, book).catch(() => undefined);
      });
    }
    const last = new Map<Hex32, Hex>();
    for (const tx of txs) {
      for (const id of idsOf(this.world, tx.logs)) {
        if (!this.books.has(id)) {
          report.unknown++;
          continue;
        }
        report[await this.enqueue(id, async () => this.follow(id, tx, stages.get(id)))]++;
        last.set(id, tx.hash);
      }
    }
    for (const [id, stage] of stages) {
      const book = this.books.get(id);
      if (!book || book.behind || book.retry || (this.relayedAt.get(id) ?? -1) > mark) continue;
      const s = book.state;
      const expect = chainStageOf(s.kind);
      if (stage.stage !== expect) {
        this.fallBehind(id, book, { hash: last.get(id) ?? ('0x' as Hex) }, stage, `the contract holds this deal ${stage.stage}, while this node's book rebuilt it to ${s.kind}.`);
        report.behind++;
      }
    }
    return report;
  }

  private async follow(id: Hex32, tx: ChainTx, stage: { stage: string } | undefined, known?: Delivery): Promise<keyof Omit<ObserveReport, 'unknown'>> {
    const book = this.books.get(id)!;
    const note = this.noteOf(tx.hash, id);
    const pending = book.retry;
    if (pending && !book.behind && !this.applied(id, tx.hash) && (lc(pending.tx) !== lc(tx.hash) || this.nowMs() < pending.nextAt)) return 'retry';
    if (this.applied(id, tx.hash)) {
      if (note) {
        await this.answer(id, book, note, this.log_.filter((e) => e.commitmentId === id && lc(String(e.payload['tx'])) === lc(tx.hash)), tx.hash);
        this.done(tx.hash);
      }
      if (book.posted) await this.settlePosted(id, book).catch(() => undefined);
      return 'seen';
    }
    this.keepBase(id);
    this.seen(id, tx.hash, book);
    this.addStep(id, book, { tx: tx.hash, block: tx.block, to: tx.to, data: tx.input });
    if (book.behind) {
      const mark = this.log_.length;
      this.stillBehind(id, book, tx, stage);
      if (note) {
        await this.answer(id, book, note, this.log_.slice(mark).filter((e) => e.commitmentId === id), tx.hash);
        this.done(tx.hash);
      }
      return 'behind';
    }
    const from = this.log_.length;
    let r: 'applied' | 'behind' | 'retry';
    try {
      r = await this.step(id, book, tx, stage, known ?? (note ? deliveryOf(note) : undefined), note);
      if (book.retry) {
        delete book.retry;
        this.dirty.add(id);
      }
    } catch (e) {
      r = transportFailed(e) ? this.retryLater(id, book, tx, stage, e) : this.fallBehind(id, book, tx, stage, `this node could not rebuild transaction ${tx.hash}: ${(e as Error).message}.`);
    }
    if (r === 'retry') return r;
    if (note) {
      if (r === 'applied') {
        this.feeNote(id, note);
        await this.answer(id, book, note, this.log_.slice(from).filter((e) => e.commitmentId === id), tx.hash);
      }
      this.done(tx.hash);
    }
    if (book.posted) await this.settlePosted(id, book).catch(() => undefined);
    return r;
  }

  private stillBehind(id: Hex32, book: Book, tx: ChainTx, stage: { stage: string } | undefined): void {
    if (stage) Object.assign(book.behind!, stage);
    this.seenFinal(book.behind!);
    if (book.behind!.waiting) this.wait(id, book.behind!.waiting, tx);
    this.dirty.add(id);
    this.custodyBehind(id, book, tx);
  }

  private noteOf(hash: string, id: Hex32): RelayNote | undefined {
    const note = this.world.rowOf?.(hash)?.note;
    return note && lc(note.commitmentId) === lc(id) ? note : undefined;
  }

  private feeNote(id: Hex32, note: RelayNote): void {
    const s = note.submission;
    if (note.feePaid === undefined || s.kind !== 'agree_and_fund' || !s.operatorFee) return;
    const fee = s.operatorFee;
    this.emit('fee.operator', id, s.funding.from, note.via, { source: 'adapter', from: lc(fee.from), to: lc(fee.to), amount: this.amount(BigInt(fee.value)), paid: note.feePaid }, false);
  }

  private async answer(id: Hex32, book: Book, note: RelayNote, events: SettlementEvent[], tx?: string): Promise<void> {
    const key = note.idempotencyKey;
    if (key === undefined || note.body === undefined || this.idempotency.has(key)) return;
    const result: Extract<SubmitResult, { ok: true }> = { ok: true, commitmentId: id, state: await this.view(id, book, { bestEffort: true }), events, replayed: false, dryRun: false, signatureCheck: note.submission.kind === 'trigger' ? 'none' : 'verified' };
    this.idempotency.set(key, { body: note.body, result: structuredClone(result) });
    this.keepAnswer(book, key, { body: note.body, result: structuredClone(result), ...this.txsOf(tx ? [tx] : []) });
    this.dirty.add(id);
  }

  async recover(): Promise<RecoverReport> {
    const report: RecoverReport = { applied: 0, seen: 0, behind: 0, retry: 0, reverted: 0, dropped: 0, unknown: 0, failed: 0, errors: [] };
    const bySender = new Map<string, LaneRow[]>();
    for (const row of this.world.inFlight?.() ?? []) bySender.set(lc(row.from), [...(bySender.get(lc(row.from)) ?? []), row]);
    await Promise.all(
      [...bySender.values()].map(async (rows) => {
        for (const row of rows) {
          try {
            report[await this.enqueue(row.note?.commitmentId ?? '', () => this.land(row))]++;
          } catch (e) {
            report.failed++;
            report.errors.push((e as Error).message);
          }
        }
      }),
    );
    return report;
  }

  private async land(row: LaneRow): Promise<Exclude<keyof RecoverReport, 'failed' | 'errors'>> {
    const mined = await this.world.resume!(row);
    if (!mined) return 'dropped';
    const note = row.note;
    const id = note?.commitmentId;
    const book = id ? this.books.get(id) : undefined;
    if (mined.status !== 'success' || !note || !id || !book) {
      if (mined.status !== 'success' && note?.call === 'deliver' && id && book) await this.keepLanded(id, book, note, mined).catch(() => undefined);
      this.done(mined.hash);
      return mined.status !== 'success' ? 'reverted' : 'unknown';
    }
    if (note.call === 'transferWithAuthorization') {
      const s = note.submission;
      if (this.applied(id, mined.hash) || s.kind !== 'agree_and_fund' || !s.operatorFee) {
        this.done(mined.hash);
        return 'seen';
      }
      const from = this.log_.length;
      this.landFee(id, s.operatorFee, mined, note.via);
      await this.answer(id, book, note, this.log_.slice(from).filter((e) => e.commitmentId === id), mined.hash);
      this.done(mined.hash);
      return 'applied';
    }
    const t = parseTransaction(row.raw);
    const tx = chainTx(mined, t.to ? getAddress(t.to) : null, t.data ?? '0x');
    const r = await this.follow(id, tx, await this.stage(id).catch(() => undefined));
    this.relayedAt.set(id, this.log_.length);
    return r;
  }

  private custodyBehind(id: Hex32, book: Book, tx?: ChainTx): void {
    const behind = book.behind!;
    const at = tx ? toTimestamp(tx.timestamp * 1000) : this.now();
    const mine = (tx?.logs ?? []).filter((l) => l.topics[1] === id && lc(l.address) === lc(this.world.deployment.rules));
    for (const l of this.decode(mine as unknown as Log[])) {
      if (l.eventName !== 'KeyReleased') continue;
      const a = l.args as { recipient: Address; path: number; scheme: string; ciphertext: string };
      const envelope = { recipient: getAddress(a.recipient), scheme: a.scheme, ciphertext: a.ciphertext } as EncryptedKey;
      if (book.released.some((k) => lc(k.recipient) === lc(envelope.recipient) && k.ciphertext === envelope.ciphertext)) continue;
      book.released.push(envelope);
      this.emit('key.released', id, 'anyone', 'direct', { recipient: envelope.recipient, envelope, path: KEY_PATHS[a.path] ?? String(a.path), tx: tx!.hash, block: tx!.block, sender: lc(tx!.from), gasUsed: tx!.gasUsed }, true, at);
    }
    const a = book.state.terms.adjudication;
    const turns: Array<[Address, string]> = [];
    if (behind.stage === 'FallbackJudging') turns.push([a.fallbackAdjudicator, 'fallback takeover']);
    if (behind.stage === 'Escalated') turns.push([a.appealAdjudicator, 'escalation']);
    for (const [recipient, path] of turns) if (!book.released.some((k) => lc(k.recipient) === lc(recipient))) this.releaseHeld(book, id, recipient, 'anyone', 'direct', path, at);
    this.dirty.add(id);
  }

  private async step(id: Hex32, book: Book, tx: ChainTx, stage: { stage: string } | undefined, known?: Delivery, note?: RelayNote): Promise<'applied' | 'behind'> {
    const logs = this.decode(tx.logs.filter((l) => l.topics[1] === id && lc(l.address) === lc(this.world.deployment.rules)) as unknown as Log[]);
    const timeouts = this.timeoutsFromLogs(book.state, logs);
    if (timeouts) {
      for (const t of timeouts) {
        const r = this.applyRebuilt(id, book, tx, stage, { fn: t.fn, steps: t.steps, actor: 'anyone', ctx: {}, signed: async () => true }, t.logs, note);
        if (r === 'behind') return r;
      }
      return 'applied';
    }
    const rulesLogs = logs.filter((l) => lc(l.address) === lc(this.world.deployment.rules) && l.eventName !== 'Redelivered');
    if (rulesLogs.length === 1 && rulesLogs[0]!.eventName === 'JobSubmitted' && book.state.kind === 'Held') {
      const landed = rulesLogs[0]!.args['deliverable'] as Hex32;
      const d = this.copies(book, known).find((x) => deliveryHash(x) === landed);
      if (!d) return this.fallBehind(id, book, tx, stage, `the seller's delivery landed in transaction ${tx.hash} without passing through this node, and the contract keeps only its hash (${landed}), so this node holds no envelopes for the adjudicators.`, [tx]);
      return this.applyRebuilt(id, book, tx, stage, { fn: 'deliver', steps: (at) => [{ type: 'deliver', at, delivery: d }], actor: book.state.terms.seller, ctx: { delivery: d }, signed: async () => true }, logs, note);
    }
    const view = termsView(book.state.terms);
    const readable = rulesCalls(this.world, tx);
    const seenCall = new Set<string>();
    const candidates = (readable ?? embeddedCalls(this.world, tx.input, view)).filter((c) => {
      const k = JSON.stringify(toJson(c));
      if (TIMEOUTS.has(c.fn) || !sameView(c.args[0], view) || seenCall.has(k)) return false;
      seenCall.add(k);
      return true;
    });
    if (readable && candidates.length !== 1) return this.fallBehind(id, book, tx, stage, `transaction ${tx.hash} made ${candidates.length} signed calls for this deal; this node rebuilds one signed call per transaction.`);
    const accepted: Array<Exclude<Rebuilt, { wait: string } | { fail: string }>> = [];
    const waits: string[] = [];
    let why = readable ? '' : `transaction ${tx.hash} called contract ${tx.to}, and its calldata shows no call for this deal that its logs and signatures confirm.`;
    for (const c of candidates) {
      const r = this.rebuild(id, book, c, tx, known, note);
      if ('wait' in r) {
        if (this.waitUnconfirmed(c, logs, book.state.terms) || (!readable && !(await this.waitSigned(id, book, c, BigInt(tx.block))))) continue;
        waits.push(r.wait);
      }
      else if ('fail' in r) why = r.fail;
      else {
        const off = this.unconfirmed(r, logs, book.state.terms);
        if (off) why = `transaction ${tx.hash}'s logs do not show the ${r.fn} this node read from its calldata: ${off}.`;
        else if (!readable && !(await r.signed())) why = `the ${r.fn} written in transaction ${tx.hash}'s calldata does not carry valid signatures: the parties' were read by their keys or, for a contract, its ERC-1271 answer at that block.`;
        else accepted.push(r);
      }
    }
    if (accepted.length === 1) {
      const r = accepted[0]!;
      const fee = this.feeLeg(id, book.state.terms.buyerPaymentAddress, tx);
      if (fee) r.ctx = { ...r.ctx, operatorFee: fee };
      return this.applyRebuilt(id, book, tx, stage, r, logs, note);
    }
    if (accepted.length === 0 && waits.length === 1) return this.fallBehind(id, book, tx, stage, waits[0]!, [tx]);
    return this.fallBehind(id, book, tx, stage, accepted.length > 1 ? `transaction ${tx.hash} carries ${accepted.length} calls for this deal that its logs confirm; this node cannot tell which ran.` : why);
  }

  private waitUnconfirmed(c: RulesCall, logs: readonly DecodedLog[], terms: AnyCommitmentTerms): string | null {
    const has = (name: string) => logs.find((l) => l.eventName === name && lc(l.address) === lc(this.world.deployment.rules));
    const v = c.args[1] as Record<string, unknown>;
    if (c.fn === 'decide') {
      const d = has('Decided');
      return d && Number(d.args['role']) === Number(v['role']) && Number(d.args['outcome']) === Number(v['outcome']) && lc(String(d.args['judgmentRecordHash'])) === lc(String(v['judgmentRecordHash'])) && lc(String(d.args['seed'])) === lc(String(v['seed'])) ? null : 'no matching Decided';
    }
    if (c.fn === 'earlyAccept') {
      const done = has('JobCompleted');
      return done && !has('Decided') && lc(String(done.args['evaluator'])) === lc(terms.buyer) ? null : 'no early acceptance by the buyer';
    }
    if (c.fn === 'mutualSettle') {
      const s = has('MutuallySettled');
      return s && s.args['keyReleased'] === true && v['releaseKey'] === true && v['hasDelivery'] === true ? null : 'no settlement that released a key';
    }
    return `${c.fn} carries no delivery`;
  }

  private async waitSigned(id: Hex32, book: Book, c: RulesCall, block: bigint): Promise<boolean> {
    const v = c.args[1] as Record<string, unknown>;
    if (c.fn === 'decide') {
      const m = this.decisionFrom(id, book, v);
      return typeof m !== 'string' && verifyMessage(this.domain, m, m.adjudicator);
    }
    if (c.fn === 'earlyAccept') {
      const buyer = book.state.terms.buyer;
      const m: EarlyAccept = { type: 'EarlyAccept', commitmentId: id, buyer, attempt: Number(v['attempt']), deliveryHash: v['deliveryHash'] as Hex32, afterReject: Boolean(v['afterReject']), nonce: v['nonce'] as Hex32, expiresAt: chainTime(v['expiresAt']), signature: v['signature'] as Hex };
      return verifyMessage(this.domain, m, buyer, this.minedCheck(block));
    }
    if (c.fn === 'mutualSettle') {
      const { buyer, seller } = book.state.terms;
      const m: MutualSettlement = {
        type: 'MutualSettlement',
        commitmentId: id,
        deliveryHash: v['hasDelivery'] ? (v['deliveryHash'] as Hex32) : null,
        payouts: (v['payouts'] as Array<{ to: Address; amount: bigint }>).map((p) => ({ to: getAddress(p.to), amount: this.amount(BigInt(p.amount)) })),
        releaseKey: Boolean(v['releaseKey']),
        afterReject: Boolean(v['afterReject']),
        nonce: v['nonce'] as Hex32,
        expiresAt: chainTime(v['expiresAt']),
        buyerSignature: v['buyerSignature'] as Hex,
        sellerSignature: v['sellerSignature'] as Hex,
      };
      return verifyMutualSettlement(this.domain, m, buyer, seller, this.minedCheck(block));
    }
    return false;
  }

  private feeLeg(id: Hex32, payer: Address, tx: ChainTx): { from: string; to: string; amount: TokenAmount } | null {
    const leg = feeLegs(this.world, tx).find((f) => f.nonce === operatorFeeNonce(id) && lc(f.from) === lc(payer));
    if (!leg) return null;
    const moved = this.decode(tx.logs.filter((l) => lc(l.address) === lc(this.world.deployment.token)) as unknown as Log[]).some(
      (l) => l.eventName === 'Transfer' && lc(String(l.args['from'])) === lc(payer) && lc(String(l.args['to'])) === lc(leg.to) && BigInt(String(l.args['amount'] ?? l.args['value'] ?? 0)) === leg.value,
    );
    return moved ? { from: lc(leg.from), to: lc(leg.to), amount: this.amount(leg.value) } : null;
  }

  private applyRebuilt(id: Hex32, book: Book, tx: ChainTx, stage: { stage: string } | undefined, r: Exclude<Rebuilt, { wait: string } | { fail: string }>, logs: readonly DecodedLog[], note?: RelayNote): 'applied' | 'behind' {
    const before = book.state;
    const blockAt = toTimestamp(tx.timestamp * 1000);
    let after: EscrowState;
    try {
      after = this.mirrored(before, r.steps(blockAt), r.fn);
    } catch (e) {
      return this.fallBehind(id, book, tx, stage, `${(e as Error).message}.`);
    }
    this.record(id, book, r.fn, before, after, logs, { hash: tx.hash, from: tx.from, blockNumber: BigInt(tx.block), gasUsed: BigInt(tx.gasUsed) }, blockAt, note?.via ?? 'direct', r.actor, { ...r.ctx, synced: !note });
    const events = this.log_.filter((e) => e.commitmentId === id);
    book.lastEventSeq = events.at(-1)?.seq ?? book.lastEventSeq;
    book.updatedAt = this.now();
    this.dirty.add(id);
    return 'applied';
  }

  private timeoutsFromLogs(state: EscrowState, logs: readonly DecodedLog[]): Array<{ fn: string; steps: (at: Timestamp) => EscrowEvent[]; logs: DecodedLog[] }> | null {
    const rules = logs.filter((l) => lc(l.address) === lc(this.world.deployment.rules));
    if (rules.length === 0) return null;
    const out: Array<{ fn: string; steps: (at: Timestamp) => EscrowEvent[]; logs: DecodedLog[] }> = [];
    let kind: EscrowStateKind = state.kind;
    for (let i = 0; i < rules.length; i++) {
      const l = rules[i]!;
      const next = rules[i + 1];
      if (l.eventName === 'FallbackTriggered') {
        out.push({ fn: 'triggerFallback', steps: (at) => [{ type: 'trigger_fallback', at }], logs: [l] });
        kind = 'FallbackJudging';
      } else if (l.eventName === 'Defaulted') {
        const refunded = next?.eventName === 'Refunded' ? [next] : [];
        out.push({ fn: 'triggerDefault', steps: (at) => [{ type: 'trigger_default', at }, { type: 'apply_default_outcome', at }], logs: [l, ...refunded] });
        i += refunded.length;
        kind = 'Refunded';
      } else if (kind === 'Rejected' && l.eventName === 'RejectGraceEnded') {
        const refunded = next?.eventName === 'Refunded' ? [next] : [];
        out.push({ fn: 'triggerRefund', steps: (at) => [{ type: 'trigger_refund', at }], logs: [l, ...refunded] });
        i += refunded.length;
        kind = 'Refunded';
      } else if (kind === 'Held' && (l.eventName === 'JobExpired' || (l.eventName === 'Refunded' && next?.eventName === 'JobExpired'))) {
        const pair = l.eventName === 'Refunded' ? [l, next!] : [l];
        out.push({ fn: 'reclaim', steps: (at) => [{ type: 'reclaim', at }], logs: pair });
        i += pair.length - 1;
        kind = 'Refunded';
      } else {
        return null;
      }
    }
    return out;
  }

  private unconfirmed(r: Exclude<Rebuilt, { wait: string } | { fail: string }>, logs: readonly DecodedLog[], terms: AnyCommitmentTerms): string | null {
    const has = (name: string) => logs.find((l) => l.eventName === name && lc(l.address) === lc(this.world.deployment.rules));
    const same = (a: unknown, b: unknown) => lc(String(a)) === lc(String(b));
    switch (r.fn) {
      case 'agreeAndFund':
        return has('JobFunded') ? null : 'no JobFunded';
      case 'deliver':
        return has('JobSubmitted') ? null : 'no JobSubmitted';
      case 'decide': {
        const d = has('Decided');
        const m = r.ctx.decision!;
        if (!d) return 'no Decided';
        if (m.outcome !== 'accept' && has('JobCompleted')) return 'the same transaction also released the deal, which this decision does not';
        const a = d.args;
        return same(a['adjudicator'], m.adjudicator) && Number(a['role']) === ROLES.indexOf(m.role) && Number(a['outcome']) === OUTCOMES.indexOf(m.outcome) && same(a['judgmentRecordHash'], m.judgmentRecordHash) && same(a['seed'], m.seed) ? null : 'its Decided names another decision';
      }
      case 'earlyAccept': {
        const c = has('JobCompleted');
        return c && !has('Decided') && same(c.args['evaluator'], terms.buyer) ? null : 'no early acceptance by the buyer';
      }
      case 'mutualSettle': {
        const s = has('MutuallySettled');
        const m = r.settlement!;
        if (!s || Boolean(s.args['keyReleased']) !== m.releaseKey) return 'no matching MutuallySettled';
        const toSeller = m.payouts.filter((p) => same(p.to, terms.sellerPayoutAddress)).reduce((n, p) => n + BigInt(p.amount.amount), 0n);
        const released = logs.find((l) => l.eventName === 'PaymentReleased');
        if ((released ? BigInt(released.args['amount'] as bigint) : 0n) !== toSeller) return 'its payout to the seller differs';
        return m.payouts.every((p) => same(p.to, terms.sellerPayoutAddress) || same(p.to, terms.buyerPaymentAddress)) ? null : "it names a payee other than the buyer's payment address and the seller's payout address";
      }
      case 'reclaim':
        return has('JobExpired') ? null : 'no JobExpired';
      case 'cancel': {
        const c = has('Cancelled');
        return c && same(c.args['cancelHash'], cancelHash(r.ctx.cancel!)) ? null : 'no Cancelled for this cancel';
      }
      case 'triggerFallback':
        return has('FallbackTriggered') ? null : 'no FallbackTriggered';
      case 'triggerDefault':
        return has('Defaulted') ? null : 'no Defaulted';
      case 'triggerRefund':
        return has('RejectGraceEnded') ? null : 'no RejectGraceEnded';
      default:
        return `this node does not check ${r.fn} against logs`;
    }
  }

  private nowMs(): number {
    return Date.parse(this.now());
  }

  private retryLater(id: Hex32, book: Book, tx: ChainTx, stage: { stage: string } | undefined, e: unknown): 'retry' | 'behind' {
    const now = this.nowMs();
    const prev = book.retry && lc(book.retry.tx) === lc(tx.hash) ? book.retry : undefined;
    const since = prev?.since ?? now;
    const tries = (prev?.tries ?? 0) + 1;
    const reason = `this node could not read the chain to rebuild transaction ${tx.hash}: ${String((e as Error)?.message ?? e).replace(/\s+/g, ' ').slice(0, 300)}`;
    if (now - since >= RETRY_FOR_MS) {
      delete book.retry;
      return this.fallBehind(id, book, tx, stage, `${reason}. It tried ${tries} times over ${Math.round((now - since) / 1000)} s.`);
    }
    this.unsee(id, tx.hash, book);
    book.retry = { tx: tx.hash, stage: stage?.stage ?? prev?.stage ?? chainStageOf(book.state.kind), since, tries, nextAt: now + backoffMs(tries), reason };
    this.dirty.add(id);
    return 'retry';
  }

  private retryAgain(id: Hex32, book: Book, why: string): Omit<ObserveReport, 'unknown'> {
    const r = book.retry!;
    const none = { applied: 0, seen: 0, behind: 0, retry: 0 };
    const now = this.nowMs();
    const tries = r.tries + 1;
    if (now - r.since >= RETRY_FOR_MS) {
      delete book.retry;
      this.fallBehind(id, book, { hash: r.tx }, { stage: r.stage }, `${r.reason}. It tried ${tries} times over ${Math.round((now - r.since) / 1000)} s; ${why}.`);
      return { ...none, behind: 1 };
    }
    book.retry = { ...r, tries, nextAt: now + backoffMs(tries) };
    this.dirty.add(id);
    return { ...none, retry: 1 };
  }

  private retryFailed(id: Hex32, book: Book, e: unknown): Omit<ObserveReport, 'unknown'> {
    if (!book.retry || book.behind) return { applied: 0, seen: 0, behind: 0, retry: 0 };
    return this.retryAgain(id, book, `the last pass could not read this deal's transactions: ${String((e as Error)?.message ?? e).replace(/\s+/g, ' ').slice(0, 300)}`);
  }

  private retryMissed(id: Hex32, book: Book): Omit<ObserveReport, 'unknown'> {
    return this.retryAgain(id, book, `the last pass did not find transaction ${book.retry!.tx} among this deal's logs`);
  }

  private unsee(id: Hex32, hash: string, book: Book): void {
    const h = lc(hash);
    this.appliedTxs.get(id)?.delete(h);
    if ((book.chainTxs ?? []).includes(h)) book.chainTxs = book.chainTxs!.filter((x) => x !== h);
    if (book.steps) book.steps = book.steps.filter((x) => lc(x.tx) !== h);
    this.dirty.add(id);
  }

  private fallBehind(id: Hex32, book: Book, tx: Pick<ChainTx, 'hash'> & Partial<ChainTx>, stage: { stage: string; t1?: number } | undefined, reason: string, waiting?: ChainTx[]): 'behind' {
    const seen = book.behind?.finalSeenAt;
    book.behind = { stage: stage?.stage ?? 'unknown', ...(stage?.t1 ? { t1: stage.t1 } : {}), tx: tx.hash, reason, ...(waiting ? { waiting: [] } : {}), ...(seen ? { finalSeenAt: seen } : {}) };
    for (const x of waiting ?? []) this.wait(id, book.behind.waiting!, x);
    this.seenFinal(book.behind);
    if (!waiting) delete book.posted;
    this.dirty.add(id);
    this.custodyBehind(id, book, tx.logs ? (tx as ChainTx) : undefined);
    return 'behind';
  }

  private seenFinal(b: Behind): void {
    if (!b.finalSeenAt && CHAIN_FINAL.includes(b.stage)) b.finalSeenAt = this.now();
  }

  private rebuild(id: Hex32, book: Book, call: RulesCall, tx: ChainTx, known?: Delivery, note?: RelayNote): Rebuilt {
    const s = book.state;
    const terms = s.terms;
    const a = terms.adjudication;
    const args = call.args as readonly Record<string, unknown>[];
    const ts = chainTime;
    const hex = (v: unknown) => v as Hex32;
    const sub = note?.submission;
    const signedAs = (m: { signature: string } | undefined, v: unknown) => !!m && lc(m.signature) === lc(String(v));
    const via = note?.via ?? 'direct';
    const landed = this.decode(tx.logs.filter((l) => l.topics[1] === id && lc(l.address) === lc(this.world.deployment.rules)) as unknown as Log[]).find((l) => l.eventName === 'JobSubmitted')?.args['deliverable'] as Hex32 | undefined;
    const delivery = (): Delivery | null => this.copies(book, known).find((d) => deliveryHash(d) === landed) ?? null;
    const unread = `the seller's delivery landed in transaction ${tx.hash} without passing through this node, and the contract keeps only its hash (${landed}), so this node holds no envelopes for the adjudicators.`;
    const carrying = (): Delivery | null | undefined => (s.kind === 'Held' && !(landed === undefined && s.returned) ? delivery() : undefined);
    const yes = async () => true;
    switch (call.fn) {
      case 'agreeAndFund': {
        if (!PRE_FUNDING.includes(s.kind)) return { fail: `a funding in transaction ${tx.hash} found this node's book ${s.kind}.` };
        const [, , acc, ag, f] = args as [unknown, unknown, Record<string, unknown>, Record<string, unknown>, Record<string, unknown>];
        const acceptance: AdjudicatorAcceptance =
          book.acceptance && lc(book.acceptance.signature) === lc(String(acc['signature']))
            ? book.acceptance
            : { type: 'AdjudicatorAcceptance', commitmentId: id, adjudicator: a.adjudicator, seedCommitment: hex(acc['seedCommitment']), policyHash: a.policyHash, registryHash: a.registryHash, fee: a.fee, bondReserved: this.amount(BigInt(acc['bondReserved'] as bigint)), nonce: hex(acc['nonce']), expiresAt: ts(acc['expiresAt']), signature: acc['signature'] as Hex };
        const relayed = sub?.kind === 'agree_and_fund' ? { agree: sub.agree, funding: sub.funding } : sub?.kind === 'fund' ? { funding: sub.message } : undefined;
        const agree: Agree =
          relayed?.agree && signedAs(relayed.agree, ag['signature'])
            ? relayed.agree
            : book.agree && lc(book.agree.signature) === lc(String(ag['signature']))
              ? book.agree
              : { type: 'Agree', commitmentId: id, buyer: terms.buyer, nonce: hex(ag['nonce']), expiresAt: ts(ag['expiresAt']), signature: ag['signature'] as Hex };
        const typed = this.fundingTypedData(terms);
        const funding: FundingAuthorization = signedAs(relayed?.funding, f['signature'])
          ? relayed!.funding
          : {
              type: 'FundingAuthorization',
              scheme: 'erc3009',
              commitmentId: id,
              from: terms.buyerPaymentAddress,
              value: typed.typedData.message['value']!,
              token: this.token,
              validAfter: typed.validAfter,
              validBefore: terms.timing.fundBy,
              nonce: typed.nonce,
              expiresAt: terms.timing.fundBy,
              signature: f['signature'] as Hex,
            };
        const wide: Scope = { roles: ['buyer', 'seller'], maxPerCommitment: terms.price, maxDaily: { token: terms.price.token, amount: UINT256_MAX } as TokenAmount, expiresAt: '9999-12-31T23:59:59Z' };
        const zero = this.amount(0n);
        const steps = (at: Timestamp): EscrowEvent[] => [
          ...(s.kind === 'Offered' ? [{ type: 'adjudicator_accept' as const, at, message: acceptance }] : []),
          ...(s.kind !== 'Agreed' ? [{ type: 'agree' as const, at, message: agree, buyerScope: wide, spentToday: zero, memberAdmitted: true }] : []),
          { type: 'fund', at, message: funding, buyerScope: wide, balance: this.amount(BigInt(funding.value)), gasBuffer: zero },
        ];
        const mined = () => {
          for (const n of [`${lc(a.adjudicator)}:${acceptance.nonce}`, `${lc(terms.buyer)}:${agree.nonce}`]) {
            if (this.nonces.has(n)) continue;
            this.nonces.add(n);
            book.nonces.push(n);
          }
          book.acceptance = acceptance;
          book.agree = agree;
          if (s.kind === 'Offered') this.emit('adjudicator.accepted', id, a.adjudicator, via, { source: 'chain', seedCommitment: acceptance.seedCommitment, bondRequired: acceptance.bondReserved, acceptance }, false, ts(tx.timestamp));
          if (s.kind !== 'Agreed') this.emit('commitment.agreed', id, agree.buyer, via, { source: relayed?.agree ? 'adapter' : 'chain', termsHash: agree.commitmentId }, false, ts(tx.timestamp));
          if (relayed?.agree && !book.spent) {
            const day = `${lc(terms.buyer)}|${ts(tx.timestamp).slice(0, 10)}`;
            book.spent = { day, amount: terms.price.amount };
            this.spent.set(day, (this.spent.get(day) ?? 0n) + BigInt(terms.price.amount));
          }
        };
        const signed = async () => (await verifyMessage(this.domain, acceptance, a.adjudicator)) && (await verifyMessage(this.domain, agree, terms.buyer, this.minedCheck(BigInt(tx.block))));
        return { fn: call.fn, steps, actor: relayed ? funding.from : terms.buyerPaymentAddress, ctx: { mined }, signed };
      }
      case 'deliver': {
        if (s.kind !== 'Held') return { fail: `a delivery in transaction ${tx.hash} found this node's book ${s.kind}.` };
        const d = delivery();
        if (!d) return { wait: unread };
        return { fn: call.fn, steps: (at) => [{ type: 'deliver', at, delivery: d }], actor: terms.seller, ctx: { delivery: d }, signed: yes };
      }
      case 'decide': {
        const carry = carrying();
        if (carry === null) return { wait: unread };
        const m = [sub?.kind === 'decide' ? sub.message : undefined, ...(book.kept?.decisions ?? [])].find((x) => signedAs(x, args[1]!['signature'])) ?? this.decisionFrom(id, book, args[1]!);
        if (typeof m === 'string') return { fail: m };
        const beacon = m.role === 'primary' || !m.beacon ? null : { round: m.beacon.round, value: m.beacon.value };
        const steps = (at: Timestamp): EscrowEvent[] => [...(carry ? [{ type: 'deliver' as const, at, delivery: carry }] : []), { type: 'decide', at, message: m, beacon }];
        return { fn: call.fn, steps, actor: m.adjudicator, ctx: { decision: m, ...(carry ? { delivery: carry } : {}) }, signed: () => verifyMessage(this.domain, m, m.adjudicator) };
      }
      case 'earlyAccept': {
        const carry = carrying();
        if (carry === null) return { wait: unread };
        const v = args[1]!;
        const m: EarlyAccept =
          sub?.kind === 'early_accept' && signedAs(sub.message, v['signature'])
            ? sub.message
            : { type: 'EarlyAccept', commitmentId: id, buyer: terms.buyer, attempt: Number(v['attempt']), deliveryHash: hex(v['deliveryHash']), afterReject: Boolean(v['afterReject']), nonce: hex(v['nonce']), expiresAt: ts(v['expiresAt']), signature: v['signature'] as Hex };
        const steps = (at: Timestamp): EscrowEvent[] => [...(carry ? [{ type: 'deliver' as const, at, delivery: carry }] : []), { type: 'early_accept', at, message: m, released: args[4] as unknown as SealedKey }];
        return { fn: call.fn, steps, actor: m.buyer, ctx: carry ? { delivery: carry } : {}, signed: () => verifyMessage(this.domain, m, terms.buyer, this.minedCheck(BigInt(tx.block))) };
      }
      case 'mutualSettle': {
        const v = args[1]!;
        const m: MutualSettlement = sub?.kind === 'mutual_settle' && lc(sub.message.buyerSignature) === lc(String(v['buyerSignature'])) ? sub.message : {
          type: 'MutualSettlement',
          commitmentId: id,
          deliveryHash: v['hasDelivery'] ? hex(v['deliveryHash']) : null,
          payouts: (v['payouts'] as Array<{ to: Address; amount: bigint }>).map((p) => ({ to: getAddress(p.to), amount: this.amount(BigInt(p.amount)) })),
          releaseKey: Boolean(v['releaseKey']),
          afterReject: Boolean(v['afterReject']),
          nonce: hex(v['nonce']),
          expiresAt: ts(v['expiresAt']),
          buyerSignature: v['buyerSignature'] as Hex,
          sellerSignature: v['sellerSignature'] as Hex,
        };
        let late: Delivery | undefined;
        if (s.kind === 'Held' && m.releaseKey && m.deliveryHash && (!s.returned || lc(m.deliveryHash) !== lc(deliveryHash(s.returned)))) {
          const want = lc(m.deliveryHash);
          late = this.copies(book, known ?? (sub?.kind === 'mutual_settle' ? sub.delivery : undefined)).find((d) => lc(deliveryHash(d)) === want);
          if (!late) return { wait: `a settlement in transaction ${tx.hash} released the key of delivery ${m.deliveryHash}, which was never posted and did not pass through this node, so this node holds no copy of it.` };
        }
        const carriedBy = late;
        return { fn: call.fn, steps: (at) => [{ type: 'mutual_settle', at, message: m, rule: { allowed: true, payoutsTo: 'parties' }, ...(carriedBy ? { delivery: carriedBy } : {}), ...(m.releaseKey ? { released: args[3] as unknown as SealedKey } : {}) }], actor: 'anyone', ctx: {}, signed: () => verifyMutualSettlement(this.domain, m, terms.buyer, terms.seller, this.minedCheck(BigInt(tx.block))), settlement: m };
      }
      case 'reclaim':
        return { fn: call.fn, steps: (at) => [{ type: 'reclaim', at }], actor: 'anyone', ctx: {}, signed: yes };
      case 'cancel': {
        const v = args[1]!;
        const relayed = sub?.kind === 'cancel' && signedAs(sub.message, v['signature']) ? sub.message : undefined;
        const reason = hex(v['reasonCode']);
        const m: Cancel = relayed ?? { type: 'Cancel', commitmentId: id, seller: terms.seller, ...(BigInt(reason) !== 0n ? { reasonCode: reason } : {}), nonce: hex(v['nonce']), expiresAt: ts(v['expiresAt']), signature: v['signature'] as Hex };
        return { fn: call.fn, steps: (at) => [{ type: 'cancel', at, message: m }], actor: terms.seller, ctx: { cancel: m }, signed: () => verifyMessage(this.domain, m, terms.seller, this.minedCheck(BigInt(tx.block))) };
      }
      case 'triggerFallback':
        return { fn: call.fn, steps: (at) => [{ type: 'trigger_fallback', at }], actor: 'anyone', ctx: {}, signed: yes };
      case 'triggerDefault':
        return { fn: call.fn, steps: (at) => [{ type: 'trigger_default', at }, { type: 'apply_default_outcome', at }], actor: 'anyone', ctx: {}, signed: yes };
      case 'triggerRefund':
        return { fn: call.fn, steps: (at) => [{ type: 'trigger_refund', at }], actor: 'anyone', ctx: {}, signed: yes };
      default:
        return { fail: `transaction ${tx.hash} called ${call.fn}, which this node does not rebuild.` };
    }
  }

  private decisionFrom(id: Hex32, book: Book, v: Record<string, unknown>): Decision | string {
    const terms = book.state.terms;
    const role = ROLES[Number(v['role'])];
    const outcome = OUTCOMES[Number(v['outcome'])];
    if (!role || !outcome) return `a decision names role ${String(v['role'])} and outcome ${String(v['outcome'])}, which core does not know.`;
    const adjudicator = role === 'primary' ? terms.adjudication.adjudicator : role === 'fallback' ? terms.adjudication.fallbackAdjudicator : terms.adjudication.appealAdjudicator;
    let beacon: Decision['beacon'];
    if (v['beaconSourceHash'] !== str('')) {
      const source = BEACON_SOURCES.find((x) => str(x) === v['beaconSourceHash']);
      if (!source) return `a decision names a beacon source whose hash ${String(v['beaconSourceHash'])} is none this node knows.`;
      const signature = v['beaconSignature'] as Hex;
      beacon = { source, round: Number(v['beaconRound']), value: v['beaconValue'] as Hex32, ...(signature && signature !== '0x' ? { signature } : {}) };
    }
    const ground = APPEAL_GROUNDS.find((g) => str(g) === v['appealGroundHash']);
    const m: Decision = {
      type: 'Decision',
      commitmentId: id,
      attempt: Number(v['attempt']),
      deliveryHash: v['deliveryHash'] as Hex32,
      adjudicator,
      role,
      outcome,
      seed: v['seed'] as Hex32,
      policyHash: terms.adjudication.policyHash,
      registryHash: terms.adjudication.registryHash,
      judgmentRecordHash: v['judgmentRecordHash'] as Hex32,
      nonce: v['nonce'] as Hex32,
      expiresAt: chainTime(v['expiresAt']),
      signature: v['signature'] as Hex,
      ...(v['keyScheme'] ? { keyForBuyer: { scheme: v['keyScheme'] as 'x25519-xsalsa20poly1305', ciphertext: String(v['keyCiphertext']) } } : {}),
      ...(ground ? { appealGround: ground } : {}),
      ...(beacon ? { beacon } : {}),
    };
    const held = book.held.find((k) => lc(k.recipient) === lc(terms.adjudication.appealAdjudicator));
    if (held && decisionView({ ...m, encryptedKeys: [held] }).encryptedKeysHash === v['encryptedKeysHash']) m.encryptedKeys = [held];
    return m;
  }

  private async catchUp(id: Hex32, known?: Delivery, atLeast?: bigint): Promise<Omit<ObserveReport, 'unknown'>> {
    const { txs, stages } = await commitmentTxs(this, id, atLeast);
    const report = { applied: 0, seen: 0, behind: 0, retry: 0 };
    for (const tx of txs) report[await this.follow(id, tx, stages.get(id), known)]++;
    this.relayedAt.set(id, this.log_.length);
    return report;
  }

  private async landedDelivery(id: Hex32, atLeast?: bigint, retry = false): Promise<Landed> {
    const zero = (h: Hex32) => BigInt(h) === 0n;
    const read = async () => {
      const latest = await this.world.publicClient.getBlockNumber({ cacheTime: 0 });
      const block = atLeast !== undefined && latest < atLeast ? atLeast : latest;
      const hash = await this.read<Hex32>(this.world.deployment.rules, this.world.abis.rules, 'deliveryHashOf', [id], block);
      const held = retry && zero(hash) ? (await this.stage(id, block)).stage === 'Held' : false;
      return { hash, block, held };
    };
    try {
      const r = retry ? await this.atReceipt(read, (x) => !zero(x.hash) || !x.held || atLeast !== undefined) : await read();
      if (!zero(r.hash)) return { kind: 'landed', hash: r.hash, block: r.block };
      return retry && r.held && atLeast === undefined ? { kind: 'unread' } : { kind: 'none' };
    } catch {
      return { kind: 'unread' };
    }
  }

  private async joinLanded(book: Book, d: Delivery, landed: { hash: Hex32; block: bigint }, options: Relay, dryRun: boolean): Promise<'joined' | Kept> {
    const id = d.commitmentId;
    await this.check({ ...d, type: 'Delivery' }, book.state.terms.seller, 'Delivery', this.signerCheck());
    const want = deliveryHash(d);
    if (lc(landed.hash) !== lc(want)) refuse('invalid_state', `the delivery that landed on chain for this deal is ${landed.hash}, not this one (${want})`);
    if (dryRun) return 'joined';
    const kept = options.note ? this.keepPosted(id, book, options.note, true) : 'kept';
    const deadline = Date.now() + RECEIPT_READ_BUDGET_MS;
    for (let tries = 0; ; tries++) {
      await this.catchUp(id, d, landed.block).catch(() => undefined);
      if (book.behind?.waiting) {
        await this.join(book, d, false);
        return 'joined';
      }
      if (this.joined(book, want)) return 'joined';
      if (book.behind) return refuse('invalid_state', this.lag(id)!);
      const ms = this.readRetryMs[tries];
      if (ms === undefined || Date.now() + ms > deadline) return kept;
      if (this.wall) await sleep(ms);
    }
  }

  private keptNotice(d: Delivery, kept: Kept, block?: bigint): string {
    const held = `the contract holds this delivery (deliveryHashOf is ${deliveryHash(d)}${block !== undefined ? ` at block ${block}` : ''}), and this node has not read the transaction that landed it yet.`;
    return kept === 'kept'
      ? `${held} It keeps this signed copy and joins it at its next pass over the chain, within about a minute; the adjudicators then get their envelopes. Retry with the same Idempotency-Key for that answer.`
      : `${held} It keeps a signed copy of it and joins it at its next pass over the chain, within about a minute, but it already holds ${POSTED_KEYS_MAX} other Idempotency-Keys for that copy, so this key gets no stored answer: read the deal's state after the next pass.`;
  }

  private unconfirmedNotice(kept: Kept): string {
    if (kept === 'other') return 'This node could not confirm the deal at that block, and it already keeps another signed copy for this deal, so it keeps none of this one: if the contract holds this delivery, post it again after its next pass over the chain';
    const retry = kept === 'kept' ? 'a retry with the same Idempotency-Key then answers it' : `this Idempotency-Key gets no stored answer (${POSTED_KEYS_MAX} others are held for this copy)`;
    return `This node could not confirm the deal at that block, and keeps this signed copy: if the contract holds this delivery, its next pass over the chain joins it, and ${retry}`;
  }

  private keepPosted(id: Hex32, book: Book, note: RelayNote, confirmed: boolean): Kept {
    const want = deliveryHash(deliveryOf(note)!);
    const held = book.posted;
    this.dirty.add(id);
    if (!held || (confirmed && !this.sameCopy(held, want))) {
      book.posted = { note: { ...note, call: 'deliver' }, keys: [], confirmed, asked: false };
      return 'kept';
    }
    if (!this.sameCopy(held, want)) return 'other';
    if (confirmed) held.confirmed = true;
    const k = note.idempotencyKey;
    if (k === undefined || note.body === undefined || [held.note, ...held.keys].some((x) => x.idempotencyKey === k)) return 'kept';
    if (held.keys.length >= POSTED_KEYS_MAX) return 'full';
    held.keys.push({ idempotencyKey: k, body: note.body });
    return 'kept';
  }

  private async settlePosted(id: Hex32, book: Book): Promise<void> {
    const p = book.posted;
    if (!p) return;
    if (book.state.kind === 'Held' && !book.behind) {
      if (!p.confirmed && this.surelyPast(Date.parse(book.state.terms.timing.deliverBy) + OPEN_GRACE_MS)) {
        delete book.posted;
        this.dirty.add(id);
      }
      return;
    }
    if (book.delivery && this.sameCopy(p, deliveryHash(book.delivery))) {
      const events = this.log_.filter((e) => e.commitmentId === id && (e.type === 'delivery.submitted' || (e.type === 'key.released' && e.payload['path'] === 'delivery')));
      for (const k of [p.note, ...p.keys.map((x) => ({ ...p.note, idempotencyKey: x.idempotencyKey, body: x.body }))]) await this.answer(id, book, k, events);
    }
    delete book.posted;
    this.dirty.add(id);
  }

  private async keepLanded(id: Hex32, book: Book, note: RelayNote, mined: Pick<Mined, 'blockNumber' | 'timestamp'>): Promise<void> {
    const d = deliveryOf(note);
    if (!d || book.state.kind !== 'Held' || book.behind) return;
    const landed = await this.landedDelivery(id, mined.blockNumber, true);
    if (landed.kind === 'landed' ? lc(landed.hash) !== lc(deliveryHash(d)) : mined.timestamp >= secs(book.state.terms.timing.deliverBy)) return;
    if (!(await verifyMessage(this.domain, { ...d, type: 'Delivery' }, book.state.terms.seller, this.minedCheck(mined.blockNumber)))) return;
    this.keepPosted(id, book, note, landed.kind === 'landed');
    if (book.posted && this.sameCopy(book.posted, deliveryHash(d))) book.posted.asked = true;
  }

  private async join(book: Book, d: Delivery, dryRun: boolean): Promise<Hex32> {
    const id = d.commitmentId;
    const behind = book.behind!;
    const waiting = behind.waiting!;
    if (isPruned(book.state.terms as AnyCommitmentTerms | PrunedCommitmentTerms)) refuse('invalid_state', `the contract holds this deal ${behind.stage}, a final stage, and this node deleted its terms body then (ADR-0058); its book stays behind the chain`);
    await this.check({ ...d, type: 'Delivery' }, book.state.terms.seller, 'Delivery', this.signerCheck());
    const landed = this.decode(waiting[0]!.logs.filter((l) => l.topics[1] === id && lc(l.address) === lc(this.world.deployment.rules)) as unknown as Log[]).find((l) => l.eventName === 'JobSubmitted')?.args['deliverable'];
    if (landed !== undefined && landed !== deliveryHash(d)) refuse('invalid_state', `the delivery that landed on chain for this deal is ${String(landed)}, not this one (${deliveryHash(d)})`);
    if (dryRun) return id;
    const read = new Map<Hex, ChainTx>();
    for (let x; (x = waiting.find((w) => w.cut && !read.has(w.hash))); ) read.set(x.hash, (await stepTxs(this.world, [{ tx: x.hash, block: x.block }]))[0]!);
    if (book.behind !== behind) throw new Error(`the record of ${id} changed while this node read its transactions from the chain again; nothing was sent`);
    const whole = waiting.map((x) => read.get(x.hash) ?? x);
    delete book.behind;
    this.dirty.add(id);
    const stage = { stage: behind.stage };
    const chainOrder = (x: ChainTx, y: ChainTx) => Number(BigInt(x.block) - BigInt(y.block)) || (x.logs[0]?.logIndex ?? 0) - (y.logs[0]?.logIndex ?? 0);
    for (const tx of whole.sort(chainOrder)) {
      const again = book.behind as Behind | undefined;
      if (again) {
        if (again.waiting) this.wait(id, again.waiting, tx);
      } else await this.step(id, book, tx, stage, d).catch((e: unknown) => this.fallBehind(id, book, tx, stage, `this node could not rebuild transaction ${tx.hash}: ${(e as Error).message}.`));
    }
    this.relayedAt.set(id, this.log_.length);
    return id;
  }

  private fundedBy(id: Hex32, signature: string): boolean {
    const s = this.books.get(id)?.state;
    return !!s && 'hold' in s && lc(s.hold.funding.signature) === lc(signature);
  }

  private async feeAlone(id: Hex32, s: Extract<Submission, { kind: 'agree_and_fund' }>, options: Relay, dryRun: boolean): Promise<Hex32> {
    const fee = s.operatorFee;
    if (!fee || dryRun) return id;
    const book = this.bookOf(id);
    if (lc(fee.from) !== lc(book.state.terms.buyerPaymentAddress) || lc(fee.token) !== this.token || lc(fee.to) === lc(fee.from) || fee.nonce !== operatorFeeNonce(id)) refuse('invalid_terms', "the operator fee must come from the buyer's payment address, in the price token, with the nonce bound to the commitment");
    const { token } = this.world.deployment;
    const data = encodeFunctionData({ abi: this.world.abis.token, functionName: 'transferWithAuthorization', args: [getAddress(fee.from), getAddress(fee.to), BigInt(fee.value), BigInt(secs(fee.validAfter)), BigInt(secs(fee.validBefore)), fee.nonce, fee.signature] });
    if (await this.nonceUsed(id, token, data)) return id;
    let mined: Mined;
    try {
      const note = options.sender || !options.note ? undefined : { ...options.note, call: 'transferWithAuthorization' };
      mined = await this.world.send({ ...(options.sender ? { key: options.sender } : { lane: id }), to: token, data, ...(note ? { note } : {}), ...broadcast(options) }, this.wall ? undefined : secs(this.now()));
    } catch (e) {
      if (e instanceof RelayRefused) refuse('relay_refused', `this operator cannot relay the operator fee now: ${e.message}`);
      throw e;
    }
    this.done(mined.hash, options);
    if (mined.status !== 'success') refuse('invalid_state', `the operator fee transfer reverted on chain in ${mined.hash}; the deal is funded`);
    this.landFee(id, fee, mined, options.via ?? 'direct');
    return id;
  }

  private landFee(id: Hex32, fee: TransferAuthorization, mined: Pick<Mined, 'hash' | 'from' | 'blockNumber' | 'gasUsed' | 'timestamp'>, via: string): void {
    this.balanceCache.clear();
    const blockAt = toTimestamp(mined.timestamp * 1000);
    this.seen(id, mined.hash, this.books.get(id));
    this.txs.push({ commitmentId: id, call: 'transferWithAuthorization', hash: mined.hash, from: mined.from, via, gasUsed: mined.gasUsed, at: blockAt });
    this.emit('fee.operator', id, getAddress(fee.from), via, { from: lc(fee.from), to: lc(fee.to), amount: this.amount(BigInt(fee.value)), tx: mined.hash, block: mined.blockNumber, sender: lc(mined.from), gasUsed: mined.gasUsed }, true, blockAt);
    this.relayedAt.set(id, this.log_.length);
  }

  private async view(id: Hex32, rec: Book, o: { bestEffort?: boolean } & StateOptions = {}): Promise<CommitmentStateView> {
    const s = rec.state;
    const t = s.terms.timing;
    const deadlines: Record<string, Timestamp> = { offerExpiresAt: t.offerExpiresAt, fundBy: t.fundBy, deliverBy: t.deliverBy, judgeBy: t.judgeBy, fallbackBy: t.fallbackBy };
    const appealState: CommitmentStateView['appealState'] = 'none';
    if (s.kind === 'Escalated') deadlines['appealDecideBy'] = s.escalation.appealDecideBy;
    if (s.kind === 'Rejected') deadlines['rejectGraceEndsAt'] = s.graceEndsAt;
    const hold = 'hold' in s ? { hold: { amount: s.hold.amount, railRef: `evm:${this.world.chainId}:${lc(this.world.deployment.rules)}:${id}` } } : {};
    const attempt = 'delivery' in s ? s.delivery.attempt : s.kind === 'Released' || s.kind === 'Refunded' || s.kind === 'Settled' ? 1 : 0;
    const amount = async (a: Address): Promise<TokenAmount> => ({ token: this.token, amount: (await this.tokenBalance(a)).toString() as TokenAmount['amount'] });
    const posted = postedDeliveryHash(s);
    let balances: Record<Address, TokenAmount> | undefined;
    if (o.balances !== false) {
      try {
        balances = { [s.terms.buyerPaymentAddress]: await amount(s.terms.buyerPaymentAddress), [s.terms.sellerPayoutAddress]: await amount(s.terms.sellerPayoutAddress) };
      } catch (e) {
        if (!o.bestEffort) throw e;
      }
    }
    const view: CommitmentStateView = {
      commitmentId: id,
      escrowState: s.kind,
      appealState,
      attempt: s.kind === 'Released' || s.kind === 'Refunded' ? (s.via.kind === 'reclaim' ? 0 : 1) : attempt,
      ...(posted ? { deliveryHash: posted } : {}),
      ...hold,
      deadlines,
      ...(balances ? { balances } : {}),
      settledAt: s.kind === 'Released' || s.kind === 'Refunded' || s.kind === 'Settled' ? s.settledAt : null,
      finalAt: this.finalAt(rec),
      lastEventSeq: rec.lastEventSeq,
      updatedAt: rec.updatedAt,
    };
    if (s.kind === 'Settled') view.settled = { payouts: s.payouts, keyReleased: s.keyReleased };
    const behind = rec.behind;
    if (behind && behind.stage !== 'None' && (STAGES as readonly string[]).includes(behind.stage)) {
      view.escrowState = behind.stage as EscrowStateKind;
      if (behind.stage === 'Rejected' && s.kind !== 'Rejected') {
        if (behind.t1) deadlines['rejectGraceEndsAt'] = toTimestamp((behind.t1 + t.rejectGraceSec) * 1000);
        if (view.hold) view.hold = { ...view.hold, amount: s.terms.price };
      }
    }
    return view;
  }

  private finalAt(rec: Book): Timestamp | null {
    const s = rec.state;
    switch (s.kind) {
      case 'Expired':
        return s.expiredAt;
      case 'Settled':
      case 'Released':
      case 'Refunded':
        return s.settledAt;
      default:
        return null;
    }
  }
}

export interface Erc3009TypedData {
  domain: { name: string; version: string; chainId: number; verifyingContract: Address };
  types: Record<string, Array<{ name: string; type: string }>>;
  primaryType: string;
  message: Record<string, string>;
}

export const ERC3009_FIELDS = [
  { name: 'from', type: 'address' },
  { name: 'to', type: 'address' },
  { name: 'value', type: 'uint256' },
  { name: 'validAfter', type: 'uint256' },
  { name: 'validBefore', type: 'uint256' },
  { name: 'nonce', type: 'bytes32' },
];
const DOMAIN_FIELDS = [
  { name: 'name', type: 'string' },
  { name: 'version', type: 'string' },
  { name: 'chainId', type: 'uint256' },
  { name: 'verifyingContract', type: 'address' },
];

function erc3009Typed(primaryType: 'ReceiveWithAuthorization' | 'TransferWithAuthorization', domain: Erc3009TypedData['domain'], message: Record<string, string>): { typedData: Erc3009TypedData; digest: Hex32 } {
  const typedData = { domain, types: { EIP712Domain: DOMAIN_FIELDS, [primaryType]: ERC3009_FIELDS }, primaryType, message };
  const m = { ...message, value: BigInt(message['value']!), validAfter: BigInt(message['validAfter']!), validBefore: BigInt(message['validBefore']!) };
  const digest = hashTypedData({ domain, types: { [primaryType]: ERC3009_FIELDS }, primaryType, message: m } as Parameters<typeof hashTypedData>[0]);
  return { typedData, digest };
}

function chainTx(mined: Mined, to: Address | null, input: Hex): ChainTx {
  const logs = mined.logs.map((l) => ({ address: getAddress(l.address), topics: [...l.topics] as Hex[], data: l.data, logIndex: Number(l.logIndex) }));
  return { hash: mined.hash, from: getAddress(mined.from), to, input, block: mined.blockNumber.toString(), timestamp: mined.timestamp, gasUsed: mined.gasUsed.toString(), logs };
}

function sameView(a: unknown, b: unknown): boolean {
  const norm = (x: unknown): unknown => {
    if (typeof x === 'bigint' || typeof x === 'number') return String(x);
    if (typeof x === 'string') return x.toLowerCase();
    if (Array.isArray(x)) return x.map(norm);
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).sort(([k], [l]) => (k < l ? -1 : 1)).map(([k, v]) => [k, norm(v)]));
    return x;
  };
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

function sameStep(a: FoundStep, b: FoundStep): boolean {
  return lc(a.tx) === lc(b.tx) && a.block === b.block && (!a.hash || !b.hash || lc(a.hash) === lc(b.hash));
}

function deliveryOf(note: RelayNote): Delivery | undefined {
  return note.delivery ?? (note.submission.kind === 'deliver' ? note.submission.delivery : undefined);
}

function postedOf(book: Book): Delivery | undefined {
  return book.posted ? deliveryOf(book.posted.note) : undefined;
}

function submissionCommitmentId(s: Submission): string {
  switch (s.kind) {
    case 'offer':
      return s.commitment.id;
    case 'agree_and_fund':
      return s.agree.commitmentId;
    case 'deliver':
      return s.delivery.commitmentId;
    case 'trigger':
      return s.commitmentId;
    default:
      return s.message.commitmentId;
  }
}
