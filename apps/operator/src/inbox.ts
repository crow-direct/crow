import { isAddressEqual } from 'viem';
import { parseMessage, parseReadTokenHeader, requestId, verifyMessage, type Address, type Hex32, type HoldbackDomain, type InboxRequest, type Timestamp } from '@holdback/core';
import { fieldOf, type ApiProblem } from './problems.js';

/** ADR-0057: one operator's service limits for its request inbox, published in discovery as `limits.requests`. */
export const INBOX_LIMITS = { maxBodyBytes: 24_576, retentionSec: 604_800 } as const;

export interface InboxLimits {
  maxBodyBytes: number;
  retentionSec: number;
}

export interface StoredRequest {
  id: Hex32;
  request: InboxRequest;
  receivedAt: Timestamp;
  retentionUntil: Timestamp;
  seq: number;
}

export type NewRequest = Omit<StoredRequest, 'seq'>;

/**
 * Where an operator keeps requests until they expire. Two operators may share one store (the live nodes do) or keep
 * their own; a request posted twice under one ID is kept once either way. A store holds no client address.
 */
export interface InboxStore {
  get(id: Hex32): Promise<StoredRequest | undefined>;
  put(row: NewRequest): Promise<{ row: StoredRequest; stored: boolean }>;
  /** Requests addressed to `to` that have not passed `retentionUntil` at `now` (ms), in the order they arrived. */
  list(to: Address, now: number): Promise<StoredRequest[]>;
  /** The highest `seq` of any request kept for `to`, or -1: a cheap check a stream makes each pass before it lists. */
  latest(to: Address): Promise<number>;
}

const lc = (a: string) => a.toLowerCase();
const passed = (row: StoredRequest, now: number) => Date.parse(row.retentionUntil) <= now;

export class MemoryInboxStore implements InboxStore {
  private readonly rows = new Map<string, StoredRequest>();
  private readonly byTo = new Map<string, StoredRequest[]>();
  private next = 0;

  async get(id: Hex32): Promise<StoredRequest | undefined> {
    const r = this.rows.get(id);
    return r && structuredClone(r);
  }

  async put(row: NewRequest): Promise<{ row: StoredRequest; stored: boolean }> {
    const was = this.rows.get(row.id);
    if (was && !passed(was, Date.parse(row.receivedAt))) return { row: structuredClone(was), stored: false };
    if (was) this.byTo.set(lc(was.request.to), (this.byTo.get(lc(was.request.to)) ?? []).filter((r) => r.id !== was.id));
    const kept: StoredRequest = { ...structuredClone(row), seq: this.next++ };
    this.rows.set(kept.id, kept);
    const to = lc(kept.request.to);
    this.byTo.set(to, [...(this.byTo.get(to) ?? []), kept]);
    return { row: structuredClone(kept), stored: true };
  }

  async list(to: Address, now: number): Promise<StoredRequest[]> {
    const key = lc(to);
    const all = this.byTo.get(key) ?? [];
    const live = all.filter((r) => !passed(r, now));
    if (live.length !== all.length) {
      for (const r of all) if (passed(r, now)) this.rows.delete(r.id);
      this.byTo.set(key, live);
    }
    return live.map((r) => structuredClone(r));
  }

  async latest(to: Address): Promise<number> {
    return this.byTo.get(lc(to))?.at(-1)?.seq ?? -1;
  }
}

export class InboxError extends Error {
  constructor(readonly problem: ApiProblem) {
    super(problem.detail);
  }
}
const refuse = (problem: ApiProblem): never => {
  throw new InboxError(problem);
};

const wholeSecond = (ms: number): Timestamp => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z') as Timestamp;

/** Checks a posted request: its shape, its signature by `from` (ECDSA, no chain call) and its expiry. Returns it with its ID. */
export async function checkRequest(raw: unknown, c: { domain: HoldbackDomain; now: number }): Promise<{ id: Hex32; request: InboxRequest }> {
  const r = parseMessage(raw);
  if (!r.ok) refuse({ type: r.error.type, detail: r.error.detail, ...(fieldOf(r.error.detail) ? { field: fieldOf(r.error.detail)! } : {}) });
  const m = (r as Extract<typeof r, { ok: true }>).value;
  if (m.type !== 'Request') refuse({ type: 'invalid_terms', detail: `POST /v1/requests takes a Request, not a ${m.type}`, field: 'type' });
  const request = m as InboxRequest;
  if (!(await verifyMessage(c.domain, request, request.from).catch(() => false))) {
    refuse({ type: 'invalid_signature', detail: 'signature is not a Request {from, to, bodyHash, nonce, expiresAt} signed by from under the Holdback domain; bodyHash is keccak256 of the RFC 8785 JSON of sealed', field: 'signature' });
  }
  if (!(Date.parse(request.expiresAt) > c.now)) refuse({ type: 'deadline_passed', detail: `the request expired at ${request.expiresAt}; sign it again with a later expiresAt`, field: 'expiresAt' });
  return { id: requestId(c.domain, request), request };
}

export function newRow(id: Hex32, request: InboxRequest, now: number, limits: InboxLimits): NewRequest {
  const until = Math.min(Date.parse(request.expiresAt), Math.floor(now / 1000) * 1000 + limits.retentionSec * 1000);
  return { id, request, receivedAt: wholeSecond(now), retentionUntil: wholeSecond(until) };
}

const ZERO32 = `0x${'00'.repeat(32)}`;

/**
 * The viewer a list read is for: a ReadToken with a zero commitmentId, audience this operator, unexpired, signed by its
 * viewer (ADR-0057). The audience is required here, so a token one operator saw cannot list at another.
 */
export async function listViewer(header: string | undefined, c: { domain: HoldbackDomain; operator: Address; now: number }): Promise<{ viewer: Address; expiresAt: Timestamp }> {
  const no = (detail: string): never => refuse({ type: 'unauthorized', detail });
  if (header === undefined || header === '') no('listing requests takes the seller\'s ReadToken: Authorization: Holdback-ReadToken <base64url JSON>, with viewer the address requests are sent to, commitmentId 32 zero bytes and audience this operator\'s receiptSigner');
  const parsed = parseReadTokenHeader(header!);
  if (!parsed.ok) no(parsed.error.detail);
  const t = (parsed as Extract<typeof parsed, { ok: true }>).value;
  if (t.commitmentId !== ZERO32) no('a list read takes a ReadToken whose commitmentId is 32 zero bytes; this one names a deal');
  if (t.audience === undefined || !isAddressEqual(t.audience, c.operator)) no(`a list read takes a ReadToken with audience this operator's receiptSigner, ${c.operator}`);
  if (!(c.now < Date.parse(t.expiresAt))) no(`the read token expired at ${t.expiresAt}`);
  if (!(await verifyMessage(c.domain, t, t.viewer).catch(() => false))) no('the read token signature does not recover to its viewer');
  return { viewer: t.viewer, expiresAt: t.expiresAt };
}

/** A stream reads a list token only under its own scheme, so a follower that sends another Authorization header is unchanged. */
export const isListTokenHeader = (h: unknown): h is string => typeof h === 'string' && /^Holdback-ReadToken /.test(h);
