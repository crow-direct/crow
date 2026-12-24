import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  canonicalJson,
  bodyKey,
  canonicalKeccak,
  holdbackDomain,
  hidesBodies,
  isSealed,
  LEVEL_RANK,
  openPart,
  operatorFeeDue,
  parseAnyCommitment,
  // Party appeals are not in phase one, nor on SimChain (crow-spec ADR-0072): the appeals route parses one to refuse it.
  parseAppeal,
  parseDisclosure,
  parseMessage,
  PHASE_ONE_NO_APPEAL,
  problem,
  projectionOf,
  signMessage,
  trimTrailingSlashes,
  verifyCoSigned,
  verifyDealKey,
  verifyMessage,
  verifyTerms,
  isTakeSignature,
  type AcceptanceSpec,
  type Address,
  type AnyCommitment,
  type Appeal,
  type AnyCommitmentTerms,
  type DealKey,
  type Deliverable,
  type Delivery,
  type MutualSettlement,
  type DisclosureLevel,
  type SettlementProjection,
  type CommitmentStateView,
  type Hex32,
  type OperatorFeeSchedule,
  type OperatorStatus,
  type Page,
  type Problem,
  type Receipt,
  type Result,
  type SettlementEvent,
} from '@holdback/core';
import { commitmentIdOf, operationOf, previewSubmission, submissionKeys, submissionsOf, type Operation } from '@holdback/sdk';
import type { PolicyContext, RelayPolicy } from './policy.js';
import { MAX_PARTY_SIGNATURE_BYTES, NothingSent, oversizedPartySignature, type DryRunSubmission, type Settlement, type SubmitResult } from '@holdback/settlement';
import { privateKeyToAccount } from 'viem/accounts';
import type { Sha256, Signature, SignerCheck, Timestamp, TokenAmount } from '@holdback/core';
import { CryptoError, sha256 } from '@holdback/core/crypto';
import { MAX_CIPHERTEXT_BYTES, StoreError, type CiphertextStore } from '@holdback/core/store';
import { JUDGED_MAX_PLAINTEXT_BYTES, listedNumbers } from '@holdback/judgment';
import { ENVELOPE_SPEC } from './envelope-spec.js';
import { FeedbackDesk, FeedbackError, MAX_REPORT_BYTES, parseReport, type FeedbackOptions } from './feedback.js';
import { startupGuards } from './guards.js';
import { tokenRefusal, type AcceptedToken } from './token.js';
import { amountText, operatorFeeText, prepare, PrepareError, refusedCheckNotices, turnNotices, type Erc3009Signing, type PrepareContext } from './prepare.js';
import { firstStored, MAX_REGISTRATION_BYTES, register, RegistrationError, type StoredRegistration } from './registrations.js';
import { IdempotencyStore, fingerprint, type Gone, type StoredResponse } from './idempotency.js';
import { parseTag, TAG_HEADER, type DealTags } from './tags.js';
import { readerOf, type Reader } from './read-auth.js';
import { deliveryIn } from './delivery-reader.js';
import { checkRequest, INBOX_LIMITS, InboxError, isListTokenHeader, listViewer, newRow, type InboxLimits, type InboxStore, type StoredRequest } from './inbox.js';
import { describeCause } from './describe-cause.js';
import { llmsTxt, openApiDocument, plannedRoute, routeOf } from './openapi/index.js';
import { fieldOf, problemBody, problemHeaders, statusOf, type ApiProblem, type ApiProblemType, type ProblemMembers } from './problems.js';
import { noBond, type Registry } from './registry.js';

export { statusOf } from './problems.js';
export const API_VERSION = 'v1';
export const SCHEMA_VERSION = '0.30';
const MAX_BODY_BYTES = 1_048_576;
export const BODY_READ_ON_BYTES = 1_048_576;
export const bodyCeiling = (limit: number): number => Math.min(MAX_CIPHERTEXT_BYTES, limit + BODY_READ_ON_BYTES);
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const SSE_POLL_MS = 50;

export type NoticeSubject =
  | { kind: 'prepare'; prepareKind: string; input: unknown }
  | { kind: 'write'; op: Operation }
  | { kind: 'state'; commitmentId: Hex32 };

export interface DemoFacts {
  clubId: string;
  token: { id: string; decimals: number };
  adjudicators: Array<{ role: 'primary' | 'fallback' | 'appeal'; address: Address; name: string }>;
  faucet: { path: '/v1/faucet'; grant: TokenAmount; maxGrant?: TokenAmount; perAddressEverySec?: number; perClientPerWindow?: number };
  operators?: string[];
  minWindowSec?: number;
  judges?: Record<string, unknown>;
}

export interface RateLimit {
  writes: number;
  reads: number;
  windowMs: number;
}

export interface LogEntry {
  requestId: string;
  method: string;
  path: string;
  route: string;
  status: number;
  problem?: ApiProblemType;
  ms: number;
  traceparent?: string;
  tag?: string;
}

export interface InternalFailure {
  requestId: string;
  method: string;
  route: string;
  nothingSent: boolean;
  cause: string;
}

const RETRY_UNSENT_SEC = 5;
export const CONTRACT_READS = { perClient: 60, atOnce: 16, atOncePerDeal: 6, atOncePerClient: 2, waitMs: 5_000 } as const;

export type QuotaSubject = { client: string } & (
  | { kind: 'relay'; idempotencyKey: string; path: string; body: unknown; op: Operation; tag?: string }
  | { kind: 'ciphertext'; id: Sha256; bytes: number }
  | { kind: 'request'; id: Hex32; bytes: number }
  | { kind: 'verdict'; what: 'terms' | 'work' }
);

export type QuotaTake = { refuse: ApiProblem } | { settle: (accepted: boolean) => Promise<void> } | undefined;

export interface VerdictService {
  post(raw: unknown, admit: (what: 'terms' | 'work') => Promise<Result<(counted: boolean) => Promise<void>, ApiProblemOf>>): Promise<Result<unknown, ApiProblemOf>>;
  read(authorization: string | undefined, termsId: Hex32): Promise<Result<unknown, ApiProblemOf>>;
  discovery(): Promise<Record<string, unknown>> | Record<string, unknown>;
}
type ApiProblemOf = Problem & ProblemMembers;

export interface OperatorOptions {
  settlement: Settlement;
  registry: Registry;
  signerKey: `0x${string}`;
  operatorId: string;
  env: Readonly<Record<string, string | undefined>>;
  rateLimit?: RateLimit;
  contractReadMs?: number;
  quota?: (about: QuotaSubject) => Promise<QuotaTake>;
  log?: (entry: LogEntry) => void;
  onInternal?: (failure: InternalFailure) => void;
  policy?: RelayPolicy;
  store?: CiphertextStore;
  inbox?: InboxStore;
  inboxLimits?: InboxLimits;
  verdicts?: VerdictService;
  maxCiphertextBytes?: number;
  baseUrl?: string;
  notes?: readonly string[];
  fee?: OperatorFeeSchedule;
  erc3009?: Erc3009Signing;
  contracts?: ReadonlyArray<{ name: string; address: Address }>;
  token?: AcceptedToken;
  notices?: (about: NoticeSubject) => readonly string[] | Promise<readonly string[]>;
  demo?: () => DemoFacts | Promise<DemoFacts>;
  chainLagSec?: () => number | null;
  feedback?: FeedbackOptions;
  dealKeys?: (commitmentId: Hex32) => Promise<readonly DealKey[]>;
  tags?: DealTags;
  tagRate?: { reads: number; writes: number };
  tagLimits?: Readonly<Record<string, unknown>>;
  dropResponses?: boolean;
  now?: () => number;
}

class HttpProblem extends Error {
  constructor(
    readonly problem: ApiProblem,
    readonly headers: Record<string, string> = {},
  ) {
    super(problem.detail);
  }
}
const fail = (type: ApiProblemType, detail: string, members: ProblemMembers = {}, headers?: Record<string, string>): never => {
  throw new HttpProblem({ type, detail, ...members }, headers);
};

const goneProblem = (g: Gone): never =>
  fail('invalid_state', `${g.commitmentId} reached ${g.state} and Crow's servers deleted its readable content, so this operator keeps no disclosure for it and no stored response that carried one; the signed deletion record is at GET /v1/commitments/${g.commitmentId}/deletion (ADR-0058)`, { state: g.state });

const encodeCursor = (seq: number): string => Buffer.from(`s${seq}`).toString('base64url');
function decodeCursor(cursor: string): number {
  if (!/^[A-Za-z0-9_-]{1,512}$/.test(cursor)) fail('invalid_cursor', 'cursor is not one this operator issued');
  const m = /^s(\d{1,15})$/.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (!m) fail('invalid_cursor', 'cursor is not one this operator issued');
  return Number(m![1]);
}

function pageWindow(q: URLSearchParams): { limit: number; below: number } {
  const rawLimit = q.get('limit');
  const limit = rawLimit === null ? DEFAULT_LIMIT : /^\d{1,3}$/.test(rawLimit) ? Number(rawLimit) : NaN;
  if (!(limit >= 1 && limit <= MAX_LIMIT)) fail('invalid_terms', `limit must be an integer from 1 to ${MAX_LIMIT}`, { field: 'limit' });
  const cursor = q.get('cursor');
  return { limit, below: cursor === null ? Infinity : decodeCursor(cursor) };
}

function paginate<T>(items: readonly T[], seq: (t: T) => number, q: URLSearchParams): Page<T> {
  const { limit, below } = pageWindow(q);
  const sorted = [...items].sort((a, b) => seq(b) - seq(a)).filter((t) => seq(t) < below);
  const page = sorted.slice(0, limit);
  return { items: page, nextCursor: sorted.length > limit ? encodeCursor(seq(page.at(-1)!)) : null };
}

const ZERO_SIGNATURE = `0x${'00'.repeat(65)}` as const;
const withSig = <T extends object>(m: T, ...keys: string[]): T => {
  const out = { ...m } as Record<string, unknown>;
  for (const k of keys) if (out[k] === undefined || out[k] === null) out[k] = ZERO_SIGNATURE;
  return out as T;
};

function placeholderSigned(op: Operation): Operation {
  switch (op.kind) {
    case 'offer':
      return { ...op, commitment: { ...op.commitment, signatures: withSig(op.commitment.signatures ?? {}, 'seller') } };
    case 'hold':
      return { ...op, commitment: { ...op.commitment, signatures: withSig(op.commitment.signatures ?? {}, 'seller') }, agree: withSig(op.agree, 'signature'), funding: withSig(op.funding, 'signature') };
    case 'agree':
      return op.fund
        ? { ...op, message: withSig(op.message, 'signature'), fund: withSig(op.fund, 'signature'), ...(op.operatorFee ? { operatorFee: withSig(op.operatorFee, 'signature') } : {}) }
        : { ...op, message: withSig(op.message, 'signature') };
    case 'fund':
    case 'early_accept':
    case 'cancel':
      return { ...op, message: withSig(op.message, 'signature') } as Operation;
    case 'deliver':
      return { ...op, delivery: withSig(op.delivery, 'signature') };
    case 'settle':
      return { ...op, message: withSig(op.message, 'buyerSignature', 'sellerSignature') };
    default:
      return op;
  }
}

const refusal = (p: Problem, prefix?: string): never => {
  const field = p.type === 'invalid_terms' ? fieldOf(p.detail, prefix) : undefined;
  return fail(p.type, p.detail, field ? { field } : {});
};
function message<T>(value: unknown, type: string, prefix?: string): T {
  const r = parseMessage(value);
  if (!r.ok) refusal(r.error, prefix);
  if (r.ok && r.value.type !== type) fail('invalid_terms', `expected a ${type}, got ${r.value.type}`, { field: prefix ? `${prefix}.type` : 'type' });
  return (r as Extract<typeof r, { ok: true }>).value as T;
}
function parsed<T>(r: Result<T, Problem>, prefix?: string): T {
  if (!r.ok) refusal(r.error, prefix);
  return (r as Extract<typeof r, { ok: true }>).value;
}

function checkShape(op: Operation): void {
  switch (op.kind) {
    case 'offer':
      parsed(parseAnyCommitment(op.commitment));
      return;
    case 'acceptance':
      message(op.message, 'AdjudicatorAcceptance');
      return;
    case 'agree':
      message(op.message, 'Agree');
      if (op.fund) message(op.fund, 'FundingAuthorization', 'fund');
      if (op.operatorFee) message(op.operatorFee, 'TransferAuthorization', 'operatorFee');
      return;
    case 'hold':
      parsed(parseAnyCommitment(op.commitment), 'commitment');
      message(op.acceptance, 'AdjudicatorAcceptance', 'acceptance');
      message(op.agree, 'Agree', 'agree');
      message(op.funding, 'FundingAuthorization', 'funding');
      return;
    case 'fund':
      message(op.message, 'FundingAuthorization');
      return;
    case 'deliver':
      parsed(deliveryIn(op.delivery));
      return;
    case 'early_accept':
      message(op.message, 'EarlyAccept');
      return;
    case 'cancel':
      message(op.message, 'Cancel');
      return;
    case 'decide':
      message(op.message, 'Decision');
      return;
    case 'settle':
      message(op.message, 'MutualSettlement');
      if (op.delivery) parsed(deliveryIn(op.delivery), 'delivery');
      return;
    case 'trigger':
      return;
  }
}

const STORE_CHECK_MS = 2_000;

const MISSING_ID =
  'id is required: the commitment ID is the EIP-712 struct hash (hashStruct, primary type CommitmentTerms) of the terms, without id and signatures. ' +
  'POST /v1/prepare/offer returns it as commitmentId and in submit.body.id; to compute it yourself, see "Encodings" in https://crow.direct/ref/signing.txt';

function validateOnly(q: URLSearchParams): boolean {
  const values = q.getAll('validateOnly');
  if (values.length === 0) return false;
  if (values.length > 1 || (values[0] !== 'true' && values[0] !== 'false')) fail('invalid_terms', 'validateOnly must be true or false', { field: 'validateOnly' });
  return values[0] === 'true';
}

const SETTLE_STATES = ['Held', 'Delivered', 'FallbackJudging', 'Escalated', 'Rejected'];
export const NEEDS: Partial<Record<Operation['kind'], string[]>> = {
  acceptance: ['Offered'],
  agree: ['AcceptedByAdjudicator'],
  fund: ['Agreed'],
  deliver: ['Held'],
  early_accept: ['Delivered', 'Rejected'],
  cancel: ['Held'],
  decide: ['Delivered', 'FallbackJudging', 'Escalated'],
  settle: SETTLE_STATES,
};
export const TRIGGER_NEEDS: Record<string, string[]> = {
  expire_offer: ['Offered', 'AcceptedByAdjudicator', 'Agreed'],
  reclaim: ['Held'],
  fallback: ['Delivered'],
  default: ['FallbackJudging', 'Escalated'],
  refund: ['Rejected'],
  apply_default: ['Defaulted'],
  // Party appeals are not in phase one, nor on SimChain (crow-spec ADR-0072): the route refuses this trigger.
  appeal_expiry: ['Released', 'Refunded'],
  settle: ['Disputed'],
};
const needsOf = (op: Operation): string[] | undefined => (op.kind === 'trigger' ? TRIGGER_NEEDS[op.timeout] : NEEDS[op.kind]);

const TIME_MS = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.0+Z$/;
function wholeSeconds<T>(v: T): T {
  if (typeof v === 'string') return (TIME_MS.test(v) ? v.replace(TIME_MS, '$1Z') : v) as T;
  if (Array.isArray(v)) return v.map(wholeSeconds) as T;
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, wholeSeconds(x)])) as T;
  return v;
}

export function isTake(c: { signatures?: { seller?: string } }): boolean {
  const sig = c.signatures?.seller;
  if (typeof sig !== 'string') return false;
  const bytes = (sig.length - 2) / 2;
  return bytes !== 64 && bytes !== 65 && isTakeSignature(sig as `0x${string}`);
}

function signerOf(op: Operation): string | undefined {
  switch (op.kind) {
    case 'offer':
      if (isTake(op.commitment)) return lc(op.commitment.buyer) === lc(op.commitment.seller) ? undefined : op.commitment.buyer;
      return op.commitment.seller;
    case 'hold':
      return op.agree.buyer;
    case 'acceptance':
    case 'decide':
      return op.message.adjudicator;
    case 'agree':
    case 'early_accept':
      return op.message.buyer;
    case 'cancel':
      return op.message.seller;
    case 'fund':
      return op.message.from;
    default:
      return undefined;
  }
}

interface Indexed {
  offeredSeq: number;
  buyer: string;
  seller: string;
  adjudicators: string[];
  level: DisclosureLevel;
  events: SettlementEvent[];
}

interface Published {
  level: DisclosureLevel;
  disclosed: NonNullable<SettlementProjection['disclosed']>;
}

interface Ctx {
  requestId: string;
  method: string;
  url: URL;
  segments: string[];
  req: IncomingMessage;
  res: ServerResponse;
  unsent?: boolean;
  problem?: ApiProblemType;
}

const lc = (s: string) => s.toLowerCase();

function deepFreeze<T>(v: T): T {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) deepFreeze(x);
  }
  return v;
}
const isAddress = (s: string | undefined): s is Address => s !== undefined && /^0x[0-9a-fA-F]{40}$/.test(s);
const USES = new Set<string>(['adjudicator.accepted', 'judgment.decided']);
const LIST_TOP = 999_999_999_999_999;
const isHex32 = (s: string | undefined): s is Hex32 => s !== undefined && /^0x[0-9a-f]{64}$/.test(s);

export class Operator {
  private readonly domain;
  private readonly signer;
  private readonly idempotency = new IdempotencyStore();
  private readonly index = new Map<Hex32, Indexed>();
  private readonly disclosures = new Map<Hex32, Published>();
  private readonly receipts = new Map<Hex32, Map<number, Receipt>>();
  private readonly windows = new Map<string, { start: number; count: number }>();
  private readonly contractReads = new Map<string, number>();
  private readonly streams = new Set<ServerResponse>();
  private readonly lastUsed = new Map<string, Timestamp>();
  private head = -1;
  private syncing: Promise<void> = Promise.resolve();
  private readonly now: () => number;
  private readonly desk: FeedbackDesk | undefined;
  baseUrl: string;

  private get phaseOne(): boolean {
    const s = this.o.settlement as Settlement & { profile?: string };
    return s.kind !== 'sim' || s.profile === 'phase_one';
  }

  private readonly maxCiphertextBytes: number;
  constructor(private readonly o: OperatorOptions) {
    startupGuards({ env: o.env, chainId: o.registry.chainId });
    this.maxCiphertextBytes = o.maxCiphertextBytes ?? MAX_CIPHERTEXT_BYTES;
    if (!Number.isSafeInteger(this.maxCiphertextBytes) || this.maxCiphertextBytes < 1 || this.maxCiphertextBytes > MAX_CIPHERTEXT_BYTES) throw new Error(`maxCiphertextBytes must be a whole number of bytes from 1 to ${MAX_CIPHERTEXT_BYTES}, got ${String(o.maxCiphertextBytes)}`);
    this.baseUrl = trimTrailingSlashes(o.baseUrl ?? '');
    this.domain = holdbackDomain(o.registry.chainId, o.registry.verifyingContract);
    this.signer = privateKeyToAccount(o.signerKey).address;
    this.now = o.now ?? Date.now;
    this.desk = o.feedback
      ? new FeedbackDesk(o.feedback, {
          operatorId: o.operatorId,
          receiptSigner: this.signer,
          domain: this.domain,
          schemaVersion: SCHEMA_VERSION,
          now: this.now,
          eventSeq: async () => {
            await this.sync();
            return Math.max(this.head, 0);
          },
          commitment: async (id) => {
            const s = await o.settlement.state(id);
            return s ? { escrowState: s.escrowState, lastEventSeq: s.lastEventSeq } : null;
          },
        })
      : undefined;
  }

  get receiptSigner(): Address {
    return this.signer;
  }

  get feeSchedule(): OperatorFeeSchedule | undefined {
    return this.o.fee;
  }

  endStreams(): void {
    for (const s of this.streams) s.end();
    this.streams.clear();
  }

  private sync(): Promise<void> {
    const next = this.syncing.then(async () => {
      for await (const e of this.o.settlement.events(this.head + 1)) {
        if (USES.has(e.type) && e.actor && e.actor !== 'anyone') this.lastUsed.set(lc(e.actor), e.at);
        if (!e.commitmentId) {
          this.head = e.seq;
          continue;
        }
        let entry = this.index.get(e.commitmentId);
        if (e.type === 'commitment.offered') {
          const t = e.payload['terms'] as AnyCommitmentTerms;
          const a = t.adjudication;
          entry = { offeredSeq: e.seq, buyer: lc(t.buyer), seller: lc(t.seller), adjudicators: [a.adjudicator, a.fallbackAdjudicator, a.appealAdjudicator].map(lc), level: t.disclosure.level, events: [] };
          this.index.set(e.commitmentId, entry);
        }
        entry?.events.push(e);
        this.head = e.seq;
      }
    });
    this.syncing = next.catch(() => undefined);
    return next;
  }

  private async receiptFor(e: SettlementEvent): Promise<Receipt> {
    const body = { operator: this.signer, eventSeq: e.seq, eventHash: e.hash, ...(e.commitmentId ? { commitmentId: e.commitmentId } : {}) };
    const signature = await signMessage(this.o.signerKey, this.domain, { ...body, type: 'Receipt' });
    const receipt: Receipt = { ...body, signature };
    if (e.commitmentId) {
      const m = this.receipts.get(e.commitmentId) ?? new Map<number, Receipt>();
      m.set(e.seq, receipt);
      this.receipts.set(e.commitmentId, m);
    }
    return receipt;
  }

  readonly handle = (req: IncomingMessage, res: ServerResponse): void => {
    const started = this.now();
    const requestId = randomUUID();
    const url = new URL(req.url ?? '/', 'http://operator.invalid');
    const ctx: Ctx = { requestId, method: req.method ?? 'GET', url, segments: url.pathname.split('/').filter(Boolean), req, res };
    res.setHeader('Request-Id', requestId);
    res.setHeader('Holdback-Schema-Version', SCHEMA_VERSION);
    res.on('finish', () => {
      const tp = req.headers['traceparent'];
      const label = this.trafficLabel(ctx);
      this.o.log?.({
        requestId,
        method: ctx.method,
        path: url.pathname,
        route: routeOf(ctx.method, url.pathname),
        status: res.statusCode,
        ...(ctx.problem ? { problem: ctx.problem } : {}),
        ms: this.now() - started,
        ...(typeof tp === 'string' ? { traceparent: tp } : {}),
        ...(label ? { tag: label } : {}),
      });
    });
    this.route(ctx).catch((e: unknown) => {
      if (res.headersSent) return void res.end();
      if (e instanceof HttpProblem) return this.sendProblem(ctx, e.problem, e.headers);
      this.sendProblem(ctx, this.internalProblem(ctx, e));
    });
  };

  private internalProblem(ctx: Ctx, e: unknown): ApiProblem {
    const nothingSent = e instanceof NothingSent || ctx.unsent === true;
    try {
      this.o.onInternal?.({
        requestId: ctx.requestId,
        method: ctx.method,
        route: routeOf(ctx.method, ctx.url.pathname),
        nothingSent,
        cause: describeCause(e instanceof NothingSent ? e.cause : e),
      });
    } catch {
    }
    if (!nothingSent) return { type: 'internal', detail: 'the operator could not process this request; retry, or use another operator' };
    return {
      type: 'internal',
      detail:
        `this attempt failed before the operator sent any transaction for this request, so nothing was sent to the settlement layer. ` +
        `Send the same request again with the same Idempotency-Key in ${RETRY_UNSENT_SEC} seconds, or send it to another operator. ` +
        `If an earlier attempt of it was answered without retryAfterSec, read the commitment's state first: that attempt's transaction may still be mined`,
      retryAfterSec: RETRY_UNSENT_SEC,
    };
  }

  private send(ctx: Ctx, r: StoredResponse): void {
    if (ctx.res.writableEnded) return;
    ctx.res.writeHead(r.status, r.headers);
    ctx.res.end(r.body);
  }

  private problemResponse(ctx: Ctx, p: ApiProblem, headers: Record<string, string> = {}): StoredResponse {
    ctx.problem = p.type;
    const own = problemHeaders(p);
    const link = headers['link'] ? `${own['link']}, ${headers['link']}` : own['link']!;
    return { status: statusOf(p.type), headers: { ...own, ...headers, link }, body: JSON.stringify(problemBody(p, ctx.requestId)) };
  }

  private sendProblem(ctx: Ctx, p: ApiProblem, headers: Record<string, string> = {}): void {
    this.send(ctx, this.problemResponse(ctx, p, headers));
  }

  private ok(body: unknown, headers: Record<string, string> = {}): StoredResponse {
    return { status: 200, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) };
  }

  private client(ctx: Ctx): string {
    return ctx.req.socket.remoteAddress ?? 'unknown';
  }

  private trafficLabel(ctx: Ctx): string | undefined {
    const tags = this.o.tags;
    if (!tags) return undefined;
    const sent = ctx.req.headers[TAG_HEADER.toLowerCase()];
    const named = typeof sent === 'string' ? parseTag(sent, tags.labels) : undefined;
    if (named !== undefined && typeof named !== 'string') return named.label;
    const s = ctx.segments;
    return s[1] === 'commitments' && isHex32(s[2]) ? tags.of(s[2])?.split(':')[0] : undefined;
  }

  private tagBudget(ctx: Ctx): void {
    const rate = this.o.tagRate;
    const window = this.o.rateLimit;
    if (!rate || !window) return;
    const label = this.trafficLabel(ctx);
    if (!label) return;
    const read = ctx.method === 'GET' || ctx.segments[1] === 'prepare';
    const key = ctx.req.headers['idempotency-key'];
    if (!read && typeof key === 'string' && !ctx.url.searchParams.has('validateOnly') && this.idempotency.has(key)) return;
    const budget = read ? rate.reads : rate.writes;
    const w = this.window(`t:${read ? 'r' : 'w'}:${label}`);
    if (w.count >= budget) {
      const retryAfterSec = Math.max(1, Math.ceil((w.start + window.windowMs - this.now()) / 1000));
      fail('rate_limited', `requests that name the tag label ${label}, or act on a deal tagged with it, share ${budget} ${read ? 'reads' : 'writes'} per ${Math.round(window.windowMs / 1000)} s at this node across all clients (tags.limits in discovery), and they are used; retry later. Untagged requests are not counted here`, { retryAfterSec });
    }
    w.count++;
  }

  private sentTag(ctx: Ctx): string | undefined {
    const sent = ctx.req.headers[TAG_HEADER.toLowerCase()];
    if (sent === undefined) return undefined;
    const tags = this.o.tags ?? fail('invalid_terms', `this node keeps no deal tags, so it takes no ${TAG_HEADER} header; a node that does lists "tags" in /.well-known/holdback.json`, { field: TAG_HEADER });
    if (typeof sent !== 'string') return fail('invalid_terms', `send one ${TAG_HEADER} header`, { field: TAG_HEADER });
    const tag = parseTag(sent, tags!.labels);
    if (typeof tag === 'string') fail('invalid_terms', tag, { field: TAG_HEADER });
    return sent;
  }

  private tagOf(id: string | undefined): { tag?: string } {
    const tag = isHex32(id) ? this.o.tags?.of(id) : undefined;
    return tag ? { tag } : {};
  }

  private tagHeader(id: string | undefined): Record<string, string> {
    const { tag } = this.tagOf(id);
    return tag ? { [TAG_HEADER.toLowerCase()]: tag } : {};
  }

  private refuseTagAsId(id: string | undefined): void {
    const tags = this.o.tags;
    if (!tags || id === undefined) return;
    let named = id;
    try {
      named = decodeURIComponent(id);
    } catch {
      return;
    }
    if (typeof parseTag(named, tags.labels) === 'string') return;
    fail('invalid_terms', `${named} is a tag, not a commitment ID (0x and 64 hex characters); find the deal it names with GET /v1/commitments?tag=${named}`, { field: 'commitmentId' });
  }

  private tagFilter(q: URLSearchParams): (id: Hex32) => boolean {
    const tags = this.o.tags;
    const asked = q.getAll('tag');
    if (asked.length === 0) return (id) => tags?.of(id) === undefined;
    if (!tags) return fail('invalid_terms', 'this node keeps no deal tags, so its list takes no tag; a node that does lists "tags" in /.well-known/holdback.json', { field: 'tag' });
    if (asked.length > 1) fail('invalid_terms', 'tag is given once: a label, a label with a reference, or * for every tagged deal', { field: 'tag' });
    const want = asked[0]!;
    if (want === '*') return (id) => tags.of(id) !== undefined;
    const tag = parseTag(want, tags.labels);
    if (typeof tag === 'string') return fail('invalid_terms', `${tag}; or * for every tagged deal`, { field: 'tag' });
    if (tag.ref !== undefined) return (id) => tags.dealOf(want) === id;
    return (id) => tags.of(id) === want || tags.of(id)?.startsWith(`${want}:`) === true;
  }

  private refuseOtherTag(ctx: Ctx, id: Hex32): void {
    const sent = ctx.req.headers[TAG_HEADER.toLowerCase()];
    const tags = this.o.tags;
    if (typeof sent !== 'string' || !tags) return;
    const has = tags.of(id);
    if (has === sent || (has !== undefined && !sent.includes(':') && has.startsWith(`${sent}:`))) return;
    fail('invalid_terms', `commitment ${id} ${has ? `carries the tag ${has}` : 'has no tag'}, and this request names ${sent}; send the deal's own tag, its label alone, or no ${TAG_HEADER} header`, { field: TAG_HEADER });
  }

  private async tagRefusal(id: Hex32, tag: string | undefined, c?: AnyCommitment): Promise<'posted' | null> {
    const tags = this.o.tags;
    if (!tags) return null;
    if (tag !== undefined && c !== undefined && tags.seatsPanel?.(c)) {
      const t = c as { privateTerms?: unknown; acceptance?: { rubric?: { criteria?: unknown[] } } };
      const why = t.privateTerms !== undefined ? 'are sealed' : (t.acceptance?.rubric?.criteria?.length ?? 0) > 0 ? 'carry a rubric' : 'carry a check that is not required, and a delivery that fails it goes to the panel';
      fail('relay_refused', `this node relays a tagged deal only when no judge panel can sit on it: public terms with an empty rubric whose checks are all required. These terms ${why}. Post them without ${TAG_HEADER}, or offer checks-only terms whose checks are all required`);
    }
    if ((await this.o.settlement.state(id, { balances: false })) !== null) {
      const has = tags.of(id);
      if (tag !== undefined && tag !== has) fail('invalid_terms', `commitment ${id} was first posted ${has ? `with the tag ${has}` : 'with no tag'}; the first post of a deal sets its tag, and nothing changes it later`, { field: TAG_HEADER });
      return 'posted';
    }
    const other = tag === undefined ? undefined : tags.dealOf(tag);
    if (other && other !== id) fail('invalid_terms', `${tag} already names commitment ${other}; one tag reference names one deal, so choose a new reference`, { field: TAG_HEADER });
    return null;
  }

  private async firstPost(op: Operation, tag: string | undefined, run: () => Promise<StoredResponse>): Promise<StoredResponse> {
    const tags = this.o.tags;
    if (!tags || (op.kind !== 'offer' && op.kind !== 'hold')) return run();
    const id = op.commitment.id;
    return tags.firstPost(id, async () => {
      if ((await this.tagRefusal(id, tag, op.commitment)) === 'posted') return run();
      if (tag === undefined) await tags.unset(id);
      else await tags.set(id, tag);
      try {
        return await run();
      } finally {
        if (tag !== undefined && (await this.o.settlement.state(id, { balances: false }).catch(() => undefined)) === null) await tags.unset(id).catch(() => undefined);
      }
    });
  }

  private async noticesFor(about: NoticeSubject): Promise<{ notices?: string[] }> {
    const n = this.o.notices ? await this.o.notices(about) : [];
    return n.length ? { notices: [...n] } : {};
  }

  private window(bucket: string): { start: number; count: number } {
    const now = this.now();
    let w = this.windows.get(bucket);
    if (!w || now - w.start >= this.o.rateLimit!.windowMs) {
      w = { start: now, count: 0 };
      this.windows.set(bucket, w);
    }
    return w;
  }

  private admit(bucket: string, budget: number): void {
    if (!this.o.rateLimit) return;
    const w = this.window(bucket);
    if (w.count < budget) return;
    const retryAfterSec = Math.max(1, Math.ceil((w.start + this.o.rateLimit.windowMs - this.now()) / 1000));
    fail('rate_limited', 'too many requests; retry later or use another operator', { retryAfterSec });
  }

  private charge(bucket: string): void {
    if (this.o.rateLimit) this.window(bucket).count++;
  }

  private transfer(from: string, to: string): void {
    if (!this.o.rateLimit) return;
    const w = this.window(from);
    if (w.count > 0) w.count--;
    this.window(to).count++;
  }

  private throttle(bucket: string, budget: number): void {
    this.admit(bucket, budget);
    this.charge(bucket);
  }

  private async body(ctx: Ctx, limit = MAX_BODY_BYTES): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    const tooLarge = () => fail('payload_too_large', `request bodies are limited to ${limit} bytes here`, { maxBytes: limit });
    const ceiling = bodyCeiling(limit);
    for await (const chunk of ctx.req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > ceiling) tooLarge();
      if (size <= limit) chunks.push(chunk);
    }
    if (size > limit) tooLarge();
    const text = Buffer.concat(chunks).toString('utf8');
    if (text.trim() === '') return {};
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return fail('invalid_terms', 'the body is not JSON');
    }
  }

  private async route(ctx: Ctx): Promise<void> {
    const { method, segments: s } = ctx;
    const path = ctx.url.pathname;
    if (method === 'GET' && (path === '/.well-known/holdback.json' || path === '/')) return this.send(ctx, this.ok(await this.discovery()));
    if (method === 'GET' && path === '/llms.txt') return this.send(ctx, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: llmsTxt(this.baseUrl, this.o.notes) });
    this.tagBudget(ctx);
    const planned = plannedRoute(method, path);
    if (planned) {
      this.throttle(`r:${this.client(ctx)}`, this.o.rateLimit?.reads ?? 0);
      fail('not_implemented', `${method} ${planned.path} is planned, not built: ${planned.note}`, {}, { link: `<${planned.source}>; rel="describedby"` });
    }
    if (s[0] !== 'v1') fail('not_found', `no route ${path}`);
    if (s[1] === 'ciphertext') return this.ciphertext(ctx);
    if (s[1] === 'feedback') return this.feedback(ctx);
    if (s[1] === 'requests') return this.requests(ctx);
    if (s[1] === 'verdicts') return this.verdicts(ctx);
    if (method === 'POST' && s[1] === 'prepare' && s.length === 3) return this.prepare(ctx, s[2]!);
    if (method === 'POST') return this.write(ctx);
    if (method !== 'GET') fail('not_found', `no route ${method} ${path}`);
    this.throttle(`r:${this.client(ctx)}`, this.o.rateLimit?.reads ?? 0);
    if (s.length === 2 && s[1] === 'events') return this.stream(ctx);
    if (s[1] === 'commitments') this.sentTag(ctx);
    const body = await this.read(ctx);
    const link = s[1] === 'commitments' && s.length === 3 ? { link: `</v1/commitments/${s[2]}/terms>; rel="terms"` } : {};
    return this.send(ctx, this.ok(body, { ...link, ...(s[1] === 'commitments' ? this.tagHeader(s[2]) : {}) }));
  }

  private async write(ctx: Ctx): Promise<void> {
    const budget = this.o.rateLimit?.writes ?? 0;
    const client = `w:${this.client(ctx)}`;
    const known = this.knownKey(ctx);
    if (!known) this.throttle(client, budget);
    const s = ctx.segments;
    const raw = await this.countedIfRefused(known, client, budget, () => this.body(ctx, s.join('/') === 'v1/adjudicators' ? MAX_REGISTRATION_BYTES : MAX_BODY_BYTES));
    const sent = ctx.req.headers[TAG_HEADER.toLowerCase()];
    const posted = sent !== undefined && (s.join('/') === 'v1/commitments' || s.join('/') === 'v1/holds') ? { tag: sent, body: raw } : raw;
    if (known && this.replayed(ctx, posted)) return;
    if (known) this.throttle(client, budget);
    const tag = this.sentTag(ctx);
    const dryRun = validateOnly(ctx.url.searchParams);
    if (s.join('/') === 'v1/faucet') {
      if (dryRun) fail('invalid_terms', 'the faucet has no dry run', { field: 'validateOnly' });
      return this.idempotent(ctx, raw, () => this.faucet(ctx, raw, tag));
    }
    if (s.join('/') === 'v1/adjudicators') return this.registerAdjudicator(ctx, raw, dryRun);
    if (s.length === 4 && s[1] === 'commitments' && s[3] === 'disclosure') {
      if (dryRun) fail('invalid_terms', 'disclosure has no dry run', { field: 'validateOnly' });
      return this.idempotent(ctx, raw, () => this.disclose(s[2]!, raw), isHex32(s[2]) ? s[2] : undefined);
    }
    if (s[1] === 'commitments' && s.length >= 4 && !isHex32(s[2])) this.refuseTagAsId(s[2]);
    if (s.length === 4 && s[1] === 'commitments' && s[3] === 'appeals') return this.refusePartyAppeal(ctx, s[2] as Hex32, raw, dryRun, budget);
    const parsedOp = operationOf(s, raw);
    if (!parsedOp.ok) refusal(parsedOp.error);
    const op = (parsedOp as Extract<typeof parsedOp, { ok: true }>).value;
    ctx.unsent = true;
    if ((op.kind === 'offer' || op.kind === 'hold') && (op.commitment as { id?: unknown }).id === undefined) fail('invalid_terms', MISSING_ID, { field: 'id' });
    checkShape(dryRun ? placeholderSigned(op) : op);
    if (op.kind !== 'offer' && op.kind !== 'hold' && tag !== undefined && (await this.o.settlement.state(commitmentIdOf(op), { balances: false })) !== null) this.refuseOtherTag(ctx, commitmentIdOf(op));
    if (op.kind === 'settle' && op.delivery) await this.lateDeliveryRule(op.message, op.delivery);
    if (op.kind === 'offer' || op.kind === 'hold') {
      const otherToken = tokenRefusal(this.o.token, op.commitment, op.kind === 'hold' ? 'commitment.' : '');
      if (otherToken) fail(otherToken.type, otherToken.detail, { field: otherToken.field! });
    }
    if ((op.kind === 'offer' || op.kind === 'hold') && tag !== undefined && isTake(op.commitment)) {
      fail('invalid_terms', `a take of a standing offer carries no tag: its buyer posts it, and the seller, who signed the offer for any buyer, did not choose one. Post the take without ${TAG_HEADER}`, { field: TAG_HEADER });
    }
    if ((op.kind === 'offer' || op.kind === 'hold') && isTake(op.commitment)) await this.takeRule(op.commitment, op.kind === 'offer', dryRun);
    const signer = signerOf(op);
    const signerBucket = signer ? `w:${lc(signer)}` : undefined;
    if (signerBucket) this.admit(signerBucket, budget);
    const refused = this.o.policy?.(deepFreeze(structuredClone(op)), await this.policyContext(op));
    if (refused) fail(refused.type, refused.detail);
    if (dryRun) {
      await this.refuseUnstoredDelivery(op);
      if (op.kind === 'offer' || op.kind === 'hold') await this.tagRefusal(op.commitment.id, tag, op.commitment);
      return this.send(ctx, await this.dryRun(op));
    }
    return this.idempotent(ctx, posted, async (idempotencyKey) => {
      await this.refuseUnstoredDelivery(op);
      await this.chargeFee(op);
      const notices = await this.turnNoticesFor(op);
      const dealTag = this.o.tags?.of(commitmentIdOf(op)) ?? (op.kind === 'offer' || op.kind === 'hold' ? tag : undefined);
      const subject: QuotaSubject = { client: this.client(ctx), kind: 'relay', idempotencyKey, path: ctx.url.pathname, body: raw, op, ...(dealTag ? { tag: dealTag } : {}) };
      const r = await this.withinQuota(subject, () => this.firstPost(op, tag, () => this.relay(ctx, op, notices)));
      if (r.status < 300 && signerBucket) this.transfer(client, signerBucket);
      return r;
    }, undefined, commitmentIdOf(op));
  }

  private async refusePartyAppeal(ctx: Ctx, id: Hex32, raw: unknown, dryRun: boolean, budget: number): Promise<void> {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) fail('invalid_terms', 'the body must be a JSON object');
    const body = raw as Record<string, unknown>;
    if (body['commitmentId'] !== id) fail('invalid_terms', `the body names commitment ${String(body['commitmentId'])}, the path ${id}`);
    ctx.unsent = true;
    // Party appeals are not in phase one, nor on SimChain (crow-spec ADR-0072): the route refuses each one.
    const appeal = parsed(parseAppeal(dryRun ? withSig(body, 'signature') : body));
    const signer = appeal.appellantAddress;
    const long = oversizedPartySignature({ kind: 'appeal', appeal });
    this.admit(`w:${lc(signer)}`, budget);
    await this.sync();
    const entry = this.index.get(id);
    const policyContext: PolicyContext = { signer: lc(signer), ...(entry ? { parties: { buyer: entry.buyer, seller: entry.seller, adjudicators: entry.adjudicators } } : {}) };
    const unsigned = typeof body['signature'] !== 'string' || body['signature'] === '' || body['signature'] === '0x';
    const { signature: _placeholder, ...unsignedAppeal } = appeal; // eslint-disable-line @typescript-eslint/no-unused-vars
    // The relay policy sees the parsed party appeal first, as before crow-spec ADR-0072; not in phase one, nor on SimChain.
    const refusedByPolicy = this.o.policy?.(deepFreeze(structuredClone({ kind: 'appeal' as const, appeal: (dryRun && unsigned ? unsignedAppeal : appeal) as Appeal })), policyContext);
    if (refusedByPolicy) fail(refusedByPolicy.type, refusedByPolicy.detail);
    const refuse = async (): Promise<ApiProblem> => {
      if (long) return problem('payload_too_large', long);
      if (this.o.settlement.kind === 'sim' && !(dryRun && unsigned) && !(await verifyMessage(this.domain, { ...appeal, type: 'Appeal' }, signer, this.o.settlement.signerCheck?.()))) {
        return problem('invalid_signature', `Appeal signature does not recover to ${signer}`);
      }
      const s = await this.o.settlement.state(id).catch(() => null);
      return s ? { ...problem('invalid_state', PHASE_ONE_NO_APPEAL), state: s.escrowState } : problem('not_found', `no commitment ${id}`);
    };
    if (dryRun) throw new HttpProblem(await refuse());
    return this.idempotent(ctx, raw, async () => this.problemResponse(ctx, await refuse()));
  }

  private async takeRule(c: AnyCommitment, offer: boolean, dryRun: boolean): Promise<void> {
    if (c.disclosure.level !== 'public') fail('invalid_terms', `a take of a standing offer is a public deal (ADR-0040 §7); this one's disclosure is ${c.disclosure.level}`, { field: 'disclosure.level' });
    if (!offer) return;
    const by = c.signatures?.buyer;
    if (!by && dryRun) return;
    if (!by) return fail('invalid_terms', "a take of a standing offer is posted by its buyer: sign the terms as the buyer and send the signature as signatures.buyer, so this node charges the write to you, not to the seller", { field: 'signatures.buyer' });
    if ((by.length - 2) / 2 > MAX_PARTY_SIGNATURE_BYTES) fail('payload_too_large', `signatures.buyer is ${Math.ceil((by.length - 2) / 2)} bytes; this operator relays a party's signature of at most ${MAX_PARTY_SIGNATURE_BYTES} bytes`, { field: 'signatures.buyer' });
    if (!(await verifyTerms(this.domain, c, by as `0x${string}`, c.buyer, this.o.settlement.signerCheck?.()))) fail('invalid_signature', "signatures.buyer is not the buyer's signature over these terms", { field: 'signatures.buyer' });
  }

  private async lateDeliveryRule(m: MutualSettlement, d: Delivery): Promise<void> {
    if (!m.releaseKey) fail('invalid_terms', 'delivery travels with a settlement only to release its key: leave delivery out when releaseKey is false; the settlement names the delivery by deliveryHash alone', { field: 'delivery' });
    if (lc(d.commitmentId) !== lc(m.commitmentId)) fail('invalid_terms', `delivery is for ${d.commitmentId}, not ${m.commitmentId}`, { field: 'delivery.commitmentId' });
    const posted = await this.prepareContext().delivery(m.commitmentId);
    if (posted && lc(posted.deliveryHash) !== lc(m.deliveryHash ?? '')) fail('invalid_terms', `a delivery is posted for ${m.commitmentId} (${posted.deliveryHash}) and the settlement names ${m.deliveryHash}; prepare the settlement again, naming the posted delivery, and leave delivery out`, { field: 'delivery' });
  }

  private async turnNoticesFor(op: Operation): Promise<string[]> {
    return this.advisoryNotices(op).catch(() => []);
  }

  private async advisoryNotices(op: Operation): Promise<string[]> {
    const ctx = this.prepareContext();
    if (op.kind === 'offer' || op.kind === 'hold') return [...(await turnNotices(ctx, op.commitment)), ...refusedCheckNotices(op.commitment)];
    if (op.kind !== 'agree') return [];
    const terms = await ctx.commitment(op.message.commitmentId);
    const state = terms ? await this.o.settlement.state(terms.id) : null;
    const primaryAccepted = state !== null && state.escrowState !== 'Offered';
    return terms ? [...(await turnNotices(ctx, terms, { primaryAccepted })), ...refusedCheckNotices(terms)] : [];
  }

  private async chargeFee(op: Operation): Promise<void> {
    const schedule = this.o.fee;
    if (!schedule || op.kind !== 'agree' || !op.fund) return;
    const terms = await this.prepareContext().commitment(op.message.commitmentId);
    if (!terms) return;
    const due = operatorFeeDue(terms.price, schedule);
    if (due.amount === '0') return;
    const paid = op.operatorFee;
    if (paid && lc(paid.to) === lc(schedule.to) && paid.token === due.token && BigInt(paid.value) >= BigInt(due.amount)) return;
    const what = !paid ? 'carries no operatorFee' : lc(paid.to) !== lc(schedule.to) ? `pays its operatorFee to ${paid.to}, not to this operator` : `pays an operatorFee of ${amountText({ token: paid.token, amount: paid.value } as TokenAmount)}`;
    fail(
      'payment_required',
      `this operator relays a funded agreement for its operator fee of ${operatorFeeText(due, schedule)}, not refunded; this agree ${what}. ` +
        'Prepare it again with POST /v1/prepare/agree-and-fund and sign the operatorFee slot, or send the same signed agreement to another operator or directly to the settlement layer, where no fee of this operator applies',
      { fee: { to: schedule.to, token: due.token, amount: due.amount } },
    );
  }

  private async refuseUnstoredDelivery(op: Operation): Promise<void> {
    const store = this.o.store;
    if (!store || op.kind !== 'deliver') return;
    const state = await this.o.settlement.state(op.delivery.commitmentId).catch(() => null);
    if (state && state.escrowState !== 'Held') return;
    const { sha256: signed, uri } = op.delivery.ciphertext;
    const named = /(sha256:[0-9a-f]{64})$/.exec(uri)?.[1];
    for (const id of new Set([signed, ...(named ? [named] : [])])) {
      if (!(await this.lacks(store, id as Sha256))) continue;
      fail(
        'relay_refused',
        `this node's store holds no ciphertext ${id}, which this delivery names, so an adjudicator reading it here could not judge it. ` +
          'Upload the bytes with POST /v1/ciphertext (to this node, or to the store your adjudicators read) and send the same signed delivery again; ' +
          'or send it to another operator that holds them, or straight to the settlement layer',
      );
    }
  }

  private async lacks(store: CiphertextStore, id: Sha256): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([store.get(id), new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('store check timed out')), STORE_CHECK_MS)))]);
      return false;
    } catch (e) {
      return e instanceof StoreError && e.code === 'not_found';
    } finally {
      clearTimeout(timer);
    }
  }

  private async registerAdjudicator(ctx: Ctx, raw: unknown, dryRun: boolean): Promise<void> {
    const store = this.o.registry.registrations ?? fail('not_found', 'this operator stores no adjudicator registrations; post yours to another operator');
    const run = async () => {
      try {
        return await register(store!, raw, { domain: this.domain, now: this.settlementNow(), dryRun });
      } catch (e) {
        if (e instanceof RegistrationError) throw new HttpProblem(e.problem);
        throw e;
      }
    };
    if (dryRun) return this.send(ctx, this.ok(await this.listingOf((await run()).stored), { 'holdback-dry-run': 'true' }));
    return this.idempotent(ctx, raw, async () => {
      const { stored } = await run();
      await this.sync();
      return this.ok(await this.listingOf(stored));
    });
  }

  private async listingOf(stored: StoredRegistration): Promise<Record<string, unknown>> {
    const r = stored.record;
    const bond = noBond(r.fee.min.token);
    const defaults: Partial<Record<string, Address>> = this.o.registry.defaultAdjudicators ?? {};
    const defaultFor = (['primary', 'fallback', 'appeal'] as const).filter((role) => defaults[role] && lc(defaults[role]) === lc(r.address));
    return {
      ...r,
      pool: { ...bond, terms: r.pool.terms },
      bond,
      observed: {
        registeredAt: stored.registeredAt,
        lastUsedAt: this.lastUsed.get(lc(r.address)) ?? null,
        expired: !(Date.parse(this.settlementNow()) < Date.parse(r.registration.expiresAt)),
        bond: 'none',
        ...(defaultFor.length ? { defaultFor } : {}),
        panelNumbers: listedNumbers(r.policy),
      },
    };
  }

  private async adjudicatorPage(q: URLSearchParams): Promise<Page<Record<string, unknown>>> {
    const reg = this.o.registry;
    const stored = new Map(((await reg.registrations?.list()) ?? []).map((r) => [lc(r.record.address), r]));
    const own = reg.adjudicators();
    const ownSet = new Set(own.map((a) => lc(a.address)));
    const later = [...stored.values()].filter((r) => !ownSet.has(lc(r.record.address))).sort(firstStored);
    const rows: Array<{ seq: number; stored?: StoredRegistration; view?: (typeof own)[number] }> = [
      ...own.map((view, i) => ({ seq: LIST_TOP - i, view, ...(stored.has(lc(view.address)) ? { stored: stored.get(lc(view.address))! } : {}) })),
      ...later.map((r, i) => ({ seq: LIST_TOP - own.length - i, stored: r })),
    ];
    const page = paginate(rows, (r) => r.seq, q);
    return { items: await Promise.all(page.items.map((r) => (r.stored ? this.listingOf(r.stored) : this.unregisteredListing(r.view!)))), nextCursor: page.nextCursor };
  }

  private unregisteredListing(a: ReturnType<Registry['adjudicators']>[number]): Record<string, unknown> {
    const r = this.o.registry.registration?.(a.address);
    return r ? { ...r, ...a } : { ...a };
  }

  private async registrationOf(a: Address) {
    return (await this.o.registry.registrations?.get(a))?.record ?? this.o.registry.registration?.(a) ?? null;
  }

  private async refusalOf(op: Operation, p: Problem): Promise<ApiProblem> {
    if (p.type !== 'invalid_state') return p.type === 'invalid_terms' ? { ...p, ...(fieldOf(p.detail) ? { field: fieldOf(p.detail)! } : {}) } : p;
    const s = await this.o.settlement.state(commitmentIdOf(op)).catch(() => null);
    if (!s) return p;
    // Party appeals are not in phase one, nor on SimChain (crow-spec ADR-0072): the route refuses this trigger.
    if (op.kind === 'trigger' && op.timeout === 'appeal_expiry') return { ...p, state: s.escrowState };
    const needs = needsOf(op);
    return { ...p, state: s.escrowState, ...(needs && !needs.includes(s.escrowState) ? { needs } : {}) };
  }

  private async policyContext(op: Operation): Promise<PolicyContext> {
    const signer = signerOf(op);
    const out: PolicyContext = signer ? { signer: lc(signer) } : {};
    if (op.kind === 'offer' || op.kind === 'hold') {
      const t = op.commitment;
      const a = t.adjudication;
      return { ...out, parties: { buyer: lc(t.buyer), seller: lc(t.seller), adjudicators: [a.adjudicator, a.fallbackAdjudicator, a.appealAdjudicator].map(lc) } };
    }
    await this.sync();
    const entry = this.index.get(commitmentIdOf(op));
    return entry ? { ...out, parties: { buyer: entry.buyer, seller: entry.seller, adjudicators: entry.adjudicators } } : out;
  }

  private knownKey(ctx: Ctx): boolean {
    const key = ctx.req.headers['idempotency-key'];
    const known = typeof key === 'string' && !ctx.url.searchParams.has('validateOnly') && this.idempotency.has(key);
    if (known) this.throttle(`p:${this.client(ctx)}`, this.o.rateLimit?.writes ?? 0);
    return known;
  }

  private replayed(ctx: Ctx, raw: unknown): boolean {
    const stored = this.idempotency.replay(ctx.req.headers['idempotency-key'] as string, fingerprint('POST', ctx.url.pathname, raw));
    if (!stored) return false;
    if (stored.kind === 'gone') return goneProblem(stored.gone);
    if (this.o.dropResponses) ctx.res.socket?.destroy();
    else this.send(ctx, stored.response);
    return true;
  }

  private async countedIfRefused<T>(known: boolean, bucket: string, budget: number, read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (e) {
      if (known) this.throttle(bucket, budget);
      throw e;
    }
  }

  private async idempotent(ctx: Ctx, raw: unknown, handler: (key: string) => Promise<StoredResponse>, about?: Hex32, step?: Hex32): Promise<void> {
    const key = ctx.req.headers['idempotency-key'];
    if (typeof key !== 'string' || key.length < 1 || key.length > 255) fail('invalid_terms', 'mutating requests need an Idempotency-Key header (1 to 255 characters)', { field: 'Idempotency-Key' });
    const k = key as string;
    const outcome = await this.idempotency.run(k, fingerprint('POST', ctx.url.pathname, raw), async () => {
      try {
        return await handler(k);
      } catch (e) {
        if (e instanceof HttpProblem) return this.problemResponse(ctx, e.problem, e.headers);
        throw e;
      }
    }, about, step);
    if (outcome.kind === 'conflict') fail('idempotency_conflict', `Idempotency-Key ${k} was used with another request`);
    if (outcome.kind === 'gone') goneProblem(outcome.gone);
    const response = (outcome as Extract<typeof outcome, { response: StoredResponse }>).response;
    if (this.o.dropResponses) return void ctx.res.socket?.destroy();
    this.send(ctx, response);
  }

  private async withinQuota(about: QuotaSubject, run: () => Promise<StoredResponse>): Promise<StoredResponse> {
    if (!this.o.quota) return run();
    const take = await this.o.quota(deepFreeze(structuredClone(about)));
    if (take && 'refuse' in take) throw new HttpProblem(take.refuse);
    let accepted = false;
    try {
      const response = await run();
      accepted = response.status < 300;
      return response;
    } finally {
      await take?.settle(accepted);
    }
  }

  private async relay(ctx: Ctx, op: Operation, before: readonly string[] = []): Promise<StoredResponse> {
    const key = ctx.req.headers['idempotency-key'] as string;
    const subs = submissionsOf(op);
    const keys = submissionKeys(key, subs.length);
    let last: Extract<SubmitResult, { ok: true }> | undefined;
    for (const [i, sub] of subs.entries()) {
      ctx.unsent = false;
      const r = await this.o.settlement.submit(sub, { idempotencyKey: keys[i]!, via: this.o.operatorId });
      if (!r.ok) return this.problemResponse(ctx, await this.refusalOf(op, r.problem), this.tagHeader(commitmentIdOf(op)));
      last = r;
    }
    const event = last!.events.at(-1);
    const receipt = event ? await this.receiptFor(event) : undefined;
    const notices = [...before, ...((await this.noticesFor({ kind: 'write', op })).notices ?? [])];
    const id = commitmentIdOf(op);
    return this.ok({ ...wholeSeconds(last!.state), ...this.tagOf(id), ...(receipt ? { receipt } : {}), ...(notices.length ? { notices } : {}) }, this.tagHeader(id));
  }

  private async dryRun(op: Operation): Promise<StoredResponse> {
    const current = op.kind === 'hold' ? ((await this.o.settlement.state(op.commitment.id))?.escrowState ?? null) : null;
    let r: SubmitResult;
    try {
      r = await this.o.settlement.validate(previewSubmission(op, current) as DryRunSubmission);
    } catch {
      return fail('invalid_terms', 'the settlement layer could not read this message');
    }
    if (!r.ok) throw new HttpProblem(await this.refusalOf(op, r.problem));
    const ok = r as Extract<SubmitResult, { ok: true }>;
    return this.ok(wholeSeconds(ok.state), { 'holdback-dry-run': 'true', 'holdback-signature-check': ok.signatureCheck });
  }

  private async disclose(id: string, raw: unknown): Promise<StoredResponse> {
    const body = parsed(parseDisclosure(raw));
    if (!isHex32(id) || body.commitmentId !== id) fail('invalid_terms', 'commitmentId must be the commitment in the path', { field: 'commitmentId' });
    const c = (await this.prepareContext().commitment(id as Hex32)) ?? fail('not_found', `no commitment ${id}`);
    if (!hidesBodies(c!)) fail('invalid_terms', 'this commitment is public: its bodies are already served in the clear');
    this.refuseDeleted(c!.id);
    if (!isSealed(c!)) fail('invalid_state', 'this commitment reached its final state and this operator no longer holds its sealed bodies (ADR-0058)');
    const sealed = c as unknown as Extract<AnyCommitment, { privateTerms: unknown }>;
    const current = this.disclosures.get(sealed.id) ?? { level: sealed.disclosure.level, disclosed: {} };
    let level = current.level;
    const p = body.publish;
    if (p) {
      if (p.commitmentId !== sealed.id) fail('invalid_terms', 'the Publish names another commitment');
      if (LEVEL_RANK[p.level] < LEVEL_RANK[level]) fail('invalid_state', `the level is already ${level}; a Publish only raises it`);
      if (!(Date.parse(this.settlementNow()) < Date.parse(p.expiresAt))) fail('deadline_passed', `the Publish expired at ${p.expiresAt}`);
      for (const sig of [p.buyerSignature, p.sellerSignature]) if ((sig.length - 2) / 2 > MAX_PARTY_SIGNATURE_BYTES) fail('payload_too_large', `a Publish signature is ${Math.ceil((sig.length - 2) / 2)} bytes; this operator relays a party's signature of at most ${MAX_PARTY_SIGNATURE_BYTES} bytes`);
      if (!(await verifyCoSigned(this.domain, p, sealed.buyer, sealed.seller, this.o.settlement.signerCheck?.()))) fail('invalid_signature', 'the Publish is not signed by both the buyer and the seller of these terms');
      level = p.level;
    }
    if (body.keys.recordKeys?.length) fail('invalid_terms', 'recordKeys are reserved: sealed judgment records arrive in a later slice of T-207');
    const disclosed = { ...current.disclosed };
    const open = async (name: 'deliverable' | 'acceptance', key: string): Promise<unknown> => {
      try {
        return await openPart(sealed.privateTerms[name], sealed.id, name, bodyKey(key));
      } catch (e) {
        if (e instanceof CryptoError) return fail('invalid_terms', `the ${name}Key does not open the ${name} to the ${name}Hash the terms bind`);
        throw e;
      }
    };
    if (body.keys.acceptanceKey !== undefined) {
      if (LEVEL_RANK[level] < LEVEL_RANK.judgment) fail('invalid_state', 'at level private no body is published; post the keys with a co-signed Publish to judgment or public');
      disclosed.acceptance = (await open('acceptance', body.keys.acceptanceKey)) as AcceptanceSpec;
    }
    if (body.keys.deliverableKey !== undefined) {
      if (level !== 'public') fail('invalid_state', `at level ${level} only the acceptance is published; a co-signed Publish to public discloses the deliverable`);
      disclosed.deliverable = (await open('deliverable', body.keys.deliverableKey)) as Deliverable;
    }
    this.refuseDeleted(sealed.id);
    this.disclosures.set(sealed.id, { level, disclosed });
    return this.ok(this.projection(sealed));
  }

  reopen(id: Hex32): void {
    this.idempotency.reopen(id);
  }

  forget(id: Hex32, state: string): Array<{ kind: 'terms_body' | 'cached_response'; sha256: Sha256 }> {
    const pub = this.disclosures.get(id);
    const opened = pub && Object.keys(pub.disclosed).length > 0 ? pub : null;
    if (opened) this.disclosures.set(id, { level: opened.level, disclosed: {} });
    return [
      ...(opened ? [{ kind: 'terms_body' as const, sha256: sha256(new TextEncoder().encode(canonicalJson(opened.disclosed))) }] : []),
      ...this.idempotency.forget(id, state).map((h) => ({ kind: 'cached_response' as const, sha256: h })),
    ];
  }

  private refuseDeleted(id: Hex32): void {
    const gone = this.idempotency.gone(id);
    if (gone) goneProblem(gone);
    const deleted = this.o.registry.deletion?.(id, this.signer);
    if (deleted) goneProblem({ commitmentId: id, state: deleted.finalState });
  }

  private projection(c: AnyCommitment): SettlementProjection {
    const pub = this.disclosures.get(c.id);
    const p = projectionOf(c, pub?.disclosed);
    return pub ? { ...p, disclosure: { level: pub.level } } : p;
  }

  private levelOf(id: Hex32, signed: DisclosureLevel): DisclosureLevel {
    return this.disclosures.get(id)?.level ?? signed;
  }

  private settlementNow(): Timestamp {
    return this.o.registry.now?.() ?? (new Date(Math.floor(this.now() / 1000) * 1000).toISOString().replace('.000Z', 'Z') as Timestamp);
  }

  private async contractRead(ctx: Ctx, commitmentId: Hex32, ...asked: Parameters<SignerCheck>): Promise<boolean> {
    const check = this.o.settlement.signerCheck?.();
    if (!check) return false;
    const client = `c:${this.client(ctx)}`;
    this.admit(client, CONTRACT_READS.perClient);
    const places = [['all', CONTRACT_READS.atOnce], [client, CONTRACT_READS.atOncePerClient], [commitmentId, CONTRACT_READS.atOncePerDeal]] as const;
    const held = (place: string) => this.contractReads.get(place) ?? 0;
    if (places.some(([place, most]) => held(place) >= most)) fail('rate_limited', 'this operator is checking as many contract signatures as it takes at once; retry later or use another operator', { retryAfterSec: 1 });
    this.charge(client);
    for (const [place] of places) this.contractReads.set(place, held(place) + 1);
    const answer = check(...asked).finally(() => {
      for (const [place] of places) if (held(place) > 1) this.contractReads.set(place, held(place) - 1); else this.contractReads.delete(place);
    });
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new HttpProblem({ type: 'internal', detail: 'the chain did not say in time whether this contract accepts the signature; retry, or use another operator' })), this.o.contractReadMs ?? CONTRACT_READS.waitMs);
    });
    return Promise.race([answer, late]).finally(() => clearTimeout(timer));
  }

  private async readerFor(ctx: Ctx, c: AnyCommitment): Promise<Reader> {
    const header = ctx.req.headers['authorization'];
    const a = c.adjudication;
    const r = await readerOf(typeof header === 'string' ? header : undefined, {
      domain: this.domain,
      operator: this.signer,
      now: this.settlementNow(),
      commitmentId: c.id,
      parties: { buyer: c.buyer, seller: c.seller, adjudicator: a.adjudicator, fallbackAdjudicator: a.fallbackAdjudicator, appealAdjudicator: a.appealAdjudicator },
      state: await this.o.settlement.state(c.id),
      contractCheck: (digest, signature, signer) => this.contractRead(ctx, c.id, digest, signature, signer),
    });
    if (!r.ok) fail(r.problem.type, r.problem.detail);
    return (r as Extract<typeof r, { ok: true }>).reader;
  }

  private projectEvent(e: SettlementEvent): SettlementEvent {
    if (e.type !== 'commitment.offered' || !e.commitmentId) return e;
    const p = e.payload as unknown as { termsHash: Hex32; terms: AnyCommitmentTerms; sellerSignature: Signature };
    if (!hidesBodies(p.terms)) return e;
    const c = { ...p.terms, id: e.commitmentId, signatures: { seller: p.sellerSignature } } as AnyCommitment;
    return { ...e, payload: { termsHash: p.termsHash, projection: this.projection(c) } as unknown as SettlementEvent['payload'] };
  }

  private async faucet(ctx: Ctx, raw: unknown, tag?: string): Promise<StoredResponse> {
    const faucet = this.o.registry.faucet ?? fail('not_found', 'this node has no faucet: it does not serve a test network');
    const b = (raw && typeof raw === 'object' ? raw : {}) as { address?: unknown; amount?: unknown; paymentAddress?: unknown };
    if (!isAddress(b.address as string)) fail('invalid_terms', 'the faucet takes {"address": "0x<40 hex>"}: your own address; make your own keys', { field: 'address' });
    if (b.amount !== undefined && (typeof b.amount !== 'string' || !/^[1-9][0-9]{0,30}$/.test(b.amount))) fail('invalid_terms', 'amount, when given, is base units as a decimal string', { field: 'amount' });
    if (b.paymentAddress !== undefined && !isAddress(b.paymentAddress as string)) fail('invalid_terms', 'paymentAddress, when given, is the address that funds your holds ("0x<40 hex>"): the faucet sends the tokens there and the mandate to address', { field: 'paymentAddress' });
    const address = lc(b.address as string) as Address;
    const paymentAddress = b.paymentAddress === undefined ? undefined : (lc(b.paymentAddress as string) as Address);
    const r = await faucet(address, { ...(typeof b.amount === 'string' ? { amount: BigInt(b.amount) } : {}), ...(paymentAddress ? { paymentAddress } : {}), client: this.client(ctx), ...(tag ? { tag } : {}) });
    if (!r.ok) fail(r.problem.type, r.problem.detail, { ...(r.retryAfterSec !== undefined ? { retryAfterSec: r.retryAfterSec } : {}), ...(r.field !== undefined ? { field: r.field } : {}) });
    return this.ok({ address, ...(paymentAddress ? { paymentAddress } : {}), ...(r as Extract<typeof r, { ok: true }>).grant });
  }

  private async prepare(ctx: Ctx, kind: string): Promise<void> {
    this.throttle(`r:${this.client(ctx)}`, this.o.rateLimit?.reads ?? 0);
    const input = await this.body(ctx);
    let prepared;
    try {
      prepared = await prepare(kind, this.prepareContext(), input);
    } catch (e) {
      if (e instanceof PrepareError) throw new HttpProblem(e.problem);
      throw e;
    }
    const notices = [...(prepared.notices ?? []), ...((await this.noticesFor({ kind: 'prepare', prepareKind: kind, input })).notices ?? [])];
    return this.send(ctx, this.ok({ ...prepared, ...(notices.length ? { notices } : {}) }));
  }

  private prepareContext(): PrepareContext {
    const reg = this.o.registry;
    const eventsOf = async (id: Hex32) => {
      await this.sync();
      return this.index.get(id)?.events ?? [];
    };
    return {
      ...(this.phaseOne ? { phaseOne: true } : {}),
      domain: this.domain,
      now: () => reg.now?.() ?? (new Date(Math.floor(Date.now() / 1000) * 1000).toISOString().replace('.000Z', 'Z') as Timestamp),
      club: (id) => reg.clubs.find((c) => c.id === id),
      registration: (a) => this.registrationOf(a),
      ...(reg.defaultAdjudicators ? { defaultAdjudicators: reg.defaultAdjudicators } : {}),
      ...(reg.declines ? { declines: reg.declines } : {}),
      commitment: async (id) => {
        const offered = (await eventsOf(id)).find((e) => e.type === 'commitment.offered');
        if (!offered) return undefined;
        const p = offered.payload as unknown as { terms: AnyCommitmentTerms; sellerSignature: Signature };
        return { ...(this.o.settlement.terms?.(id) ?? p.terms), id, signatures: { seller: p.sellerSignature } } as AnyCommitment;
      },
      delivery: async (id) => (await eventsOf(id)).filter((e) => e.type === 'delivery.submitted').at(-1)?.payload as { deliveryHash: Hex32; attempt: number } | undefined,
      attempt: async (id) => (await this.o.settlement.state(id))?.attempt ?? 1,
      state: (id) => this.o.settlement.state(id),
      ...(this.o.fee ? { operatorFee: this.o.fee } : {}),
      ...(this.o.erc3009 ? { erc3009: this.o.erc3009 } : {}),
      ...(this.o.contracts ? { contracts: this.o.contracts } : {}),
      ...(this.o.token ? { token: this.o.token } : {}),
      beaconMarginSec: this.o.settlement.beaconMarginSec ?? 0,
      ...(this.o.settlement.blockSec !== undefined ? { blockSec: this.o.settlement.blockSec } : {}),
    };
  }

  private async ciphertext(ctx: Ctx): Promise<void> {
    const store = this.o.store ?? fail('not_found', 'this operator does not store ciphertext');
    const s = ctx.segments;
    if (ctx.method === 'GET' && s.length === 3) {
      this.throttle(`r:${this.client(ctx)}`, this.o.rateLimit?.reads ?? 0);
      let bytes: Uint8Array;
      try {
        bytes = await store!.get(decodeURIComponent(s[2]!) as Sha256);
      } catch {
        return fail('not_found', 'no ciphertext with this id');
      }
      ctx.res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(bytes.length), 'x-content-type-options': 'nosniff' });
      return void ctx.res.end(Buffer.from(bytes));
    }
    if (ctx.method !== 'POST' || s.length !== 2) fail('not_found', `no route ${ctx.method} ${ctx.url.pathname}`);
    const known = this.knownKey(ctx);
    if (!known) this.throttle(`w:${this.client(ctx)}`, this.o.rateLimit?.writes ?? 0);
    const bytes = await this.countedIfRefused(known, `w:${this.client(ctx)}`, this.o.rateLimit?.writes ?? 0, async () => {
      const chunks: Buffer[] = [];
      let size = 0;
      const tooLarge = () => fail('payload_too_large', `this node stores a ciphertext of at most ${this.maxCiphertextBytes} bytes (limits.maxCiphertextBytes in discovery)`, { maxBytes: this.maxCiphertextBytes });
      for await (const chunk of ctx.req as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > MAX_CIPHERTEXT_BYTES) tooLarge();
        if (size <= this.maxCiphertextBytes) chunks.push(chunk);
      }
      if (size > this.maxCiphertextBytes) tooLarge();
      const read = new Uint8Array(Buffer.concat(chunks));
      if (read.length === 0) fail('invalid_terms', 'POST the ciphertext bytes as the body (application/octet-stream)');
      return read;
    });
    const hash = sha256(bytes);
    if (known && this.replayed(ctx, { sha256: hash })) return;
    if (known) this.throttle(`w:${this.client(ctx)}`, this.o.rateLimit?.writes ?? 0);
    return this.idempotent(ctx, { sha256: hash }, () =>
      this.withinQuota({ client: this.client(ctx), kind: 'ciphertext', id: hash, bytes: bytes.length }, async () => {
        if (validateOnly(ctx.url.searchParams)) fail('invalid_terms', 'a ciphertext upload has no dry run', { field: 'validateOnly' });
        let id: Sha256;
        try {
          id = await store!.put(bytes);
        } catch (e) {
          if (e instanceof StoreError && e.code === 'too_large') return fail('payload_too_large', `this node's store refused a ciphertext of ${bytes.length} bytes as too large`);
          throw e;
        }
        return this.ok({ id, uri: `${this.baseUrl}/v1/ciphertext/${id}`, bytes: bytes.length });
      }),
    );
  }

  private async inboxCall<T>(f: () => Promise<T>): Promise<T> {
    try {
      return await f();
    } catch (e) {
      if (e instanceof InboxError) throw new HttpProblem(e.problem);
      throw e;
    }
  }

  private inboxNow(): number {
    return Date.parse(this.settlementNow());
  }

  private listViewerOf(ctx: Ctx): Promise<{ viewer: Address; expiresAt: Timestamp }> {
    const header = ctx.req.headers['authorization'];
    return this.inboxCall(() => listViewer(typeof header === 'string' ? header : undefined, { domain: this.domain, operator: this.signer, now: this.inboxNow() }));
  }

  private async requests(ctx: Ctx): Promise<void> {
    const inbox = this.o.inbox ?? fail('not_found', 'this operator keeps no request inbox; post the same signed request to another operator');
    const limits = this.o.inboxLimits ?? INBOX_LIMITS;
    if (ctx.segments.length !== 2) fail('not_found', `no route ${ctx.method} ${ctx.url.pathname}`);
    const receipt = (r: StoredRequest) => ({ id: r.id, receivedAt: r.receivedAt, retentionUntil: r.retentionUntil });
    if (ctx.method === 'GET') {
      this.throttle(`r:${this.client(ctx)}`, this.o.rateLimit?.reads ?? 0);
      const { viewer } = await this.listViewerOf(ctx);
      const page = await inbox!.page(viewer, this.inboxNow(), pageWindow(ctx.url.searchParams));
      return this.send(ctx, this.ok({ items: page.rows.map((r) => ({ ...receipt(r), request: r.request })), nextCursor: page.next === null ? null : encodeCursor(page.next) }));
    }
    if (ctx.method !== 'POST') fail('not_found', `no route ${ctx.method} ${ctx.url.pathname}`);
    const budget = this.o.rateLimit?.writes ?? 0;
    const client = `w:${this.client(ctx)}`;
    const known = this.knownKey(ctx);
    if (!known) this.throttle(client, budget);
    const raw = await this.countedIfRefused(known, client, budget, () => this.body(ctx, limits.maxBodyBytes));
    if (known && this.replayed(ctx, raw)) return;
    if (known) this.throttle(client, budget);
    if (ctx.url.searchParams.has('validateOnly')) fail('invalid_terms', 'a request has no dry run', { field: 'validateOnly' });
    const { id, request } = await this.inboxCall(() => checkRequest(raw, { domain: this.domain, now: this.inboxNow() }));
    const signer = `w:${lc(request.from)}`;
    return this.idempotent(ctx, raw, async () => {
      const was = await inbox!.get(id);
      if (was && Date.parse(was.retentionUntil) > this.inboxNow()) return this.ok(receipt(was));
      this.admit(signer, budget);
      const bytes = Buffer.byteLength(JSON.stringify(request.sealed));
      return this.withinQuota({ client: this.client(ctx), kind: 'request', id, bytes }, async () => {
        const { row, stored } = await inbox!.put(newRow(id, request, this.inboxNow(), limits));
        if (stored) this.charge(signer);
        return this.ok(receipt(row));
      });
    });
  }

  private async verdicts(ctx: Ctx): Promise<void> {
    const service = this.o.verdicts ?? fail('not_found', 'this operator offers no signed verdicts; send the same signed terms to the adjudicator they name, or to another operator');
    const s = ctx.segments;
    const orFail = (r: Result<unknown, ApiProblemOf>): unknown => {
      if (!r.ok) throw new HttpProblem(r.error);
      return r.value;
    };
    if (ctx.method === 'GET' && s.length === 3) {
      this.throttle(`r:${this.client(ctx)}`, this.o.rateLimit?.reads ?? 0);
      if (!isHex32(s[2])) fail('invalid_terms', 'the path takes the terms ID, 32 bytes as lowercase hex', { field: 'termsId' });
      const header = ctx.req.headers['authorization'];
      const view = orFail(await service!.read(typeof header === 'string' ? header : undefined, s[2] as Hex32));
      return this.send(ctx, this.ok(view, { 'cache-control': 'no-store' }));
    }
    if (ctx.method !== 'POST' || s.length !== 2) fail('not_found', `no route ${ctx.method} ${ctx.url.pathname}`);
    const budget = this.o.rateLimit?.writes ?? 0;
    const client = `w:${this.client(ctx)}`;
    const known = this.knownKey(ctx);
    if (!known) this.throttle(client, budget);
    const raw = await this.countedIfRefused(known, client, budget, () => this.body(ctx));
    if (known && this.replayed(ctx, raw)) return;
    if (known) this.throttle(client, budget);
    if (ctx.url.searchParams.has('validateOnly')) fail('invalid_terms', 'a signed verdict has no dry run', { field: 'validateOnly' });
    return this.idempotent(ctx, raw, async () => {
      const admit = async (what: 'terms' | 'work'): Promise<Result<(counted: boolean) => Promise<void>, ApiProblemOf>> => {
        const take = await this.o.quota?.({ client: this.client(ctx), kind: 'verdict', what });
        if (take && 'refuse' in take) return { ok: false, error: take.refuse as ApiProblemOf };
        return { ok: true, value: async (counted) => take?.settle(counted) };
      };
      return this.ok(orFail(await service!.post(raw, admit)));
    });
  }

  private async feedback(ctx: Ctx): Promise<void> {
    const desk = this.desk ?? fail('not_found', 'this operator takes no reports');
    const s = ctx.segments;
    const answer = async (f: () => Promise<Record<string, unknown>>, status = 200): Promise<StoredResponse> => {
      try {
        return { ...this.ok(await f()), status };
      } catch (e) {
        if (e instanceof FeedbackError) throw new HttpProblem(e.problem);
        throw e;
      }
    };
    if (ctx.method === 'GET' && s.length === 3) {
      this.throttle(`r:${this.client(ctx)}`, this.o.rateLimit?.reads ?? 0);
      return this.send(ctx, await answer(() => desk.status(s[2]!)));
    }
    if (ctx.method !== 'POST' || s.length !== 2) fail('not_found', `no route ${ctx.method} ${ctx.url.pathname}`);
    const known = this.knownKey(ctx);
    if (!known) this.throttle(`w:${this.client(ctx)}`, this.o.rateLimit?.writes ?? 0);
    const report = await this.countedIfRefused(known, `w:${this.client(ctx)}`, this.o.rateLimit?.writes ?? 0, async () => {
      const raw = await this.body(ctx, MAX_REPORT_BYTES);
      try {
        return parseReport(raw);
      } catch (e) {
        if (e instanceof FeedbackError) throw new HttpProblem(e.problem);
        throw e;
      }
    });
    if (known && this.replayed(ctx, report)) return;
    if (known) this.throttle(`w:${this.client(ctx)}`, this.o.rateLimit?.writes ?? 0);
    if (validateOnly(ctx.url.searchParams)) return this.send(ctx, await answer(() => desk.check(report, this.client(ctx))));
    return this.idempotent(ctx, report, () => answer(() => desk.submit(report, this.client(ctx)), 202));
  }

  private async read(ctx: Ctx): Promise<unknown> {
    const s = ctx.segments;
    const q = ctx.url.searchParams;
    const reg = this.o.registry;
    if (s.length === 2 && s[1] === 'status') return this.status();
    if (s.length === 2 && s[1] === 'openapi.json') return openApiDocument(this.baseUrl) ?? fail('not_found', 'this build has no spec/openapi.json');
    if (s[1] === 'clubs' && s.length === 3) return reg.clubs.find((c) => c.id === s[2]) ?? fail('not_found', `no club ${s[2]}`);
    if (s[1] === 'clubs' && s.length === 5 && s[3] === 'members') {
      const m = reg.members.find((x) => x.clubId === s[2] && lc(x.member) === lc(s[4]!));
      return m ? { clubId: m.clubId, member: m.member, status: 'admitted' } : fail('not_found', `${s[4]} is not an admitted member of ${s[2]}`);
    }
    if (s[1] === 'agents' && s.length === 3) {
      const mandates = reg.mandates.filter((m) => lc(m.agent) === lc(s[2]!));
      if (mandates.length === 0) fail('not_found', `no agent ${s[2]}`);
      return { address: mandates[0]!.agent, status: 'active', mandates: mandates.map((m) => ({ ...m, mandateHash: canonicalKeccak(m) })) };
    }
    if (s[1] === 'adjudicators' && s.length === 2) {
      await this.sync();
      return this.adjudicatorPage(q);
    }
    if (s[1] === 'adjudicators' && s.length === 3) {
      if (!isAddress(s[2])) fail('not_found', `no adjudicator ${s[2]}`);
      await this.sync();
      const stored = await reg.registrations?.get(s[2] as Address);
      if (stored) return this.listingOf(stored);
      const a = reg.adjudicators().find((x) => lc(x.address) === lc(s[2]!));
      return a ? this.unregisteredListing(a) : fail('not_found', `no adjudicator ${s[2]}`);
    }
    if (s[1] === 'balances' && s.length === 3) {
      if (!isAddress(s[2])) fail('invalid_terms', 'balances takes an address');
      return (await this.o.settlement.balances([s[2] as Address]))[s[2] as Address];
    }
    if (s[1] === 'commitments' && s.length === 2) return this.commitments(q);
    if (s[1] === 'commitments' && s.length >= 3) {
      const id = s[2];
      if (!isHex32(id)) this.refuseTagAsId(id);
      if (!isHex32(id)) fail('not_found', `no commitment ${id}`);
      await this.sync();
      const entry = this.index.get(id as Hex32);
      if (!entry) fail('not_found', `no commitment ${id}`);
      this.refuseOtherTag(ctx, id as Hex32);
      if (s.length === 3) {
        const state = (await this.o.settlement.state(id as Hex32)) ?? fail('not_found', `no commitment ${id}`);
        return { ...wholeSeconds(state), ...this.tagOf(id), ...(await this.noticesFor({ kind: 'state', commitmentId: id as Hex32 })) };
      }
      const terms = (await this.prepareContext().commitment(id as Hex32))!;
      const reader = hidesBodies(terms) ? await this.readerFor(ctx, terms) : ({ kind: 'party' } as const);
      const outsider = reader.kind === 'anonymous';
      if (s.length === 4 && s[3] === 'events') return paginate(outsider ? entry!.events.map((e) => this.projectEvent(e)) : entry!.events, (e) => e.seq, q);
      if (s.length === 4 && s[3] === 'receipts') {
        for (const e of entry!.events) if (!this.receipts.get(id as Hex32)?.has(e.seq)) await this.receiptFor(e);
        return paginate([...this.receipts.get(id as Hex32)!.values()], (r) => r.eventSeq, q);
      }
      if (s.length === 4 && s[3] === 'recipients') return this.recipients(id as Hex32);
      if (s.length === 4 && s[3] === 'terms') return outsider ? this.projection(terms) : terms;
      if (s.length === 4 && s[3] === 'judgment') {
        if (outsider && this.levelOf(terms.id, terms.disclosure.level) === 'private') {
          fail('unauthorized', 'this deal is private: its judgment record is served to a party or an involved adjudicator with a ReadToken (Authorization: Holdback-ReadToken)');
        }
        return reg.judgment?.(id as Hex32) ?? fail('not_found', `no judgment record for ${id} on this operator`);
      }
      if (s.length === 4 && s[3] === 'judgments') {
        if (outsider && this.levelOf(terms.id, terms.disclosure.level) === 'private') {
          fail('unauthorized', 'this deal is private: its judgment records are served to a party or an involved adjudicator with a ReadToken (Authorization: Holdback-ReadToken)');
        }
        const latest = reg.judgment?.(id as Hex32);
        const items = reg.judgments?.(id as Hex32) ?? (latest ? [latest] : []);
        if (!items.length) fail('not_found', `no judgment record for ${id} on this operator`);
        return { items };
      }
      if (s.length === 4 && s[3] === 'deletion') return reg.deletion?.(id as Hex32, this.signer) ?? fail('not_found', `no deletion record for ${id} on this operator: the rails delete a deal's readable content when it reaches its final state (ADR-0058)`);
      if (s.length === 4 && s[3] === 'key') {
        const recipient = q.get('recipient') ?? undefined;
        if (!isAddress(recipient)) fail('invalid_terms', 'key takes ?recipient=<address>');
        return { items: await this.o.settlement.keysFor(id as Hex32, recipient as Address), nextCursor: null };
      }
    }
    return fail('not_found', `no route GET ${ctx.url.pathname}`);
  }

  private async recipients(id: Hex32): Promise<unknown> {
    const c = (await this.prepareContext().commitment(id)) ?? fail('not_found', `no commitment ${id}`);
    const a = c!.adjudication;
    const published = (await this.o.dealKeys?.(id)) ?? [];
    const reg = async (role: string, address: Address) => {
      const r = await this.registrationOf(address);
      if (!r) fail('not_found', `the ${role} adjudicator ${address} has no published registration`);
      let dealKey: DealKey | undefined;
      for (const k of published) if (k.adjudicator.toLowerCase() === address.toLowerCase() && (await verifyDealKey(this.domain, k, { commitmentId: id, adjudicator: address }))) dealKey = k;
      return { role, address, encryptionPublicKey: r!.encryptionPublicKey, ...(dealKey ? { dealKey } : {}) };
    };
    return {
      commitmentId: id,
      recipients: [
        await reg('primary', a.adjudicator),
        await reg('fallback', a.fallbackAdjudicator),
        await reg('appeal', a.appealAdjudicator),
        { role: 'buyer', address: c!.buyer, encryptionPublicKey: c!.buyerEncryptionPublicKey },
      ],
      envelope: ENVELOPE_SPEC,
    };
  }

  private async commitments(q: URLSearchParams): Promise<Page<CommitmentStateView>> {
    await this.sync();
    const party = q.get('party');
    const role = q.get('role');
    const states = q.getAll('escrowState');
    if (party !== null && !isAddress(party)) fail('invalid_terms', 'party must be an address');
    if (role !== null && !['buyer', 'seller', 'adjudicator'].includes(role)) fail('invalid_terms', 'role is buyer, seller or adjudicator');
    const p = party === null ? null : lc(party);
    const matches = (e: Indexed) => {
      if (p === null) return true;
      if (role === 'buyer') return e.buyer === p;
      if (role === 'seller') return e.seller === p;
      if (role === 'adjudicator') return e.adjudicators.includes(p);
      return e.buyer === p || e.seller === p || e.adjudicators.includes(p);
    };
    const shown = this.tagFilter(q);
    const { limit, below } = pageWindow(q);
    const candidates = [...this.index].filter(([id, e]) => e.offeredSeq < below && matches(e) && shown(id)).sort(([, a], [, b]) => b.offeredSeq - a.offeredSeq);
    const rows: Array<{ seq: number; view: CommitmentStateView }> = [];
    for (const [id, e] of candidates) {
      const view = await this.o.settlement.state(id, { balances: false });
      if (view && (states.length === 0 || states.includes(view.escrowState))) rows.push({ seq: e.offeredSeq, view });
      if (rows.length > limit) break;
    }
    const page = rows.slice(0, limit);
    return { items: page.map((r) => ({ ...wholeSeconds(r.view), ...this.tagOf(r.view.commitmentId) })), nextCursor: rows.length > limit ? encodeCursor(page.at(-1)!.seq) : null };
  }

  private async discovery(): Promise<Record<string, unknown>> {
    const s = await this.status();
    const r = this.o.rateLimit;
    const windowSec = r ? Math.round(r.windowMs / 1000) : 0;
    const limits = {
      ...(r ? { reads: { limit: r.reads, windowSec, per: 'client' }, writes: { limit: r.writes, windowSec, per: 'signer' }, ...(this.o.settlement.signerCheck ? { contractReads: { limit: CONTRACT_READS.perClient, windowSec, per: 'client' } } : {}) } : {}),
      ...(this.o.store ? { maxCiphertextBytes: this.maxCiphertextBytes } : {}),
      ...(this.o.inbox ? { requests: { ...(this.o.inboxLimits ?? INBOX_LIMITS) } } : {}),
      maxJudgedPlaintextBytes: JUDGED_MAX_PLAINTEXT_BYTES,
      idempotency: { replays: 'success-only', retention: 'process' },
    };
    return {
      ...s,
      domain: { ...s.domain, chainId: Number(s.domain.chainId) },
      apiBaseUrl: this.baseUrl,
      settlementTime: this.settlementNow(),
      limits,
      ...(this.desk ? { feedback: this.desk.discovery() } : {}),
      ...(this.o.registry.defaultAdjudicators ? { defaultAdjudicators: { ...this.o.registry.defaultAdjudicators } } : {}),
      ...(this.o.token ? { token: { ...this.o.token } } : {}),
      ...(this.o.tags ? { tags: { header: TAG_HEADER, labels: [...this.o.tags.labels], ...this.tagLimits(windowSec) } } : {}),
      ...(this.o.demo ? { demo: await this.o.demo() } : {}),
      ...(this.o.verdicts ? { signedVerdicts: await this.o.verdicts.discovery() } : {}),
      ...(this.o.notes ? { notes: [...this.o.notes] } : {}),
    };
  }

  private tagLimits(windowSec: number): { limits?: Record<string, unknown> } {
    const rate = this.o.rateLimit ? this.o.tagRate : undefined;
    const limits = { ...(rate ? { reads: { limit: rate.reads, windowSec }, writes: { limit: rate.writes, windowSec } } : {}), ...this.o.tagLimits, ...(this.o.tags?.checksOnly ? { checksOnly: true } : {}) };
    return Object.keys(limits).length ? { limits } : {};
  }

  async status(): Promise<OperatorStatus> {
    await this.sync();
    const kind = this.o.settlement.kind;
    const chainId = String(this.o.registry.chainId);
    return {
      operatorId: this.o.operatorId,
      receiptSigner: this.signer,
      settlement: kind === 'sim' ? { kind: 'sim' } : { kind: 'chain', chainId },
      domain: { name: 'Holdback', version: this.domain.version, chainId, verifyingContract: this.domain.verifyingContract },
      apiVersion: API_VERSION,
      schemaVersion: SCHEMA_VERSION,
      head: { eventSeq: Math.max(this.head, 0), lagSec: this.o.chainLagSec?.() ?? 0 },
      settlementModes: ['guaranteed_on_decision'],
      ...(this.o.fee ? { fees: { operator: { ...this.o.fee } } } : {}),
    };
  }

  private async stream(ctx: Ctx): Promise<void> {
    const from = ctx.url.searchParams.get('from') ?? '0';
    if (!/^\d{1,15}$/.test(from)) fail('invalid_terms', 'from must be a sequence number', { field: 'from' });
    let next = Number(from);
    const inbox = this.o.inbox;
    const token = inbox && isListTokenHeader(ctx.req.headers['authorization']) ? await this.listViewerOf(ctx) : undefined;
    const viewer = token?.viewer;
    let heard = viewer ? await inbox!.latest(viewer) : -1;
    const { res } = ctx;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    this.streams.add(res);
    res.on('close', () => this.streams.delete(res));
    while (this.streams.has(res)) {
      for await (const e of this.o.settlement.events(next)) {
        res.write(`id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(this.projectEvent(e))}\n\n`);
        next = e.seq + 1;
      }
      if (viewer && this.inboxNow() < Date.parse(token!.expiresAt) && (await inbox!.latest(viewer)) > heard) {
        for (const r of await inbox!.list(viewer, this.inboxNow())) {
          if (r.seq <= heard) continue;
          res.write(`event: request.received\ndata: ${JSON.stringify({ id: r.id, to: r.request.to, receivedAt: r.receivedAt })}\n\n`);
          heard = r.seq;
        }
      }
      await new Promise((r) => setTimeout(r, SSE_POLL_MS));
    }
  }
}

export interface RunningOperator {
  url: string;
  operator: Operator;
  close(): Promise<void>;
}

export async function startOperator(o: OperatorOptions & { port?: number; host?: string }): Promise<RunningOperator> {
  const operator = new Operator(o);
  const server: Server = createServer(operator.handle);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.port ?? 0, o.host ?? '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  const url = `http://${o.host ?? '127.0.0.1'}:${port}`;
  if (!operator.baseUrl) operator.baseUrl = url;
  let closed: Promise<void> | undefined;
  return {
    url,
    operator,
    close: () =>
      (closed ??= new Promise<void>((resolve) => {
        operator.endStreams();
        server.close(() => resolve());
        server.closeAllConnections();
      })),
  };
}
