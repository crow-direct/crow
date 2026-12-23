import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import nacl from 'tweetnacl';
import { recoverTypedDataAddress, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Agent, CALL_ATTEMPTS } from './agent.ts';
import { command } from './entry.ts';
import { dealRecord, type DealRecord } from './deal-record.ts';
import { ownValue, problem, routeOf, stateName, takeIn, theirWords, withWords } from './answers.ts';
import { UNPINNED_HINT } from './release.ts';
import { agreedBodies, checkServedSettlement, commitmentIdOf, CREATED_AT_BAND, deliveryHashOf, digestOfFile, freshNonce, type Intent, isAddressText, jcs, jcsHash, knownPins, LEVELS, moneyAddressWarnings, openEnvelopeKey, operatorFeeOf, paymentSentence, type Pin, receiptSigner, Refusal, servedDomain, servedTerms, typedDataFile, typedOf } from './verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export type Money = { token: string; amount: string };
export type Fees = { adjudication: Money; operator: Money; total: Money };
export type Quote = { commitmentId: Hex; price: Money; fees: J; expiresAt: string };
export type Offer = {
  commitmentId: Hex;
  seller: string;
  price: Money;
  fees: Fees;
  deliverable: J;
  checks: J[];
  rubric: J;
  deadlines: J;
  windows: Record<Window, number>;
  maxSubmissions: number;
  adjudicators: { primary: string; fallback: string; appeal: string };
  settlement: { mode: string };
  disclosure: { level: string };
  clubId: string;
  rulebookHash: Hex;
  policyId: string;
  policyHash: Hex;
  registryHash: Hex;
  buyerPaymentAddress: string;
  sellerPayoutAddress: string;
  schemaVersion: string;
  remedy: { onReject: string };
  nonce: Hex;
  createdAt: string;
  token: { id: string; symbol: string; decimals: number };
  timeline?: Record<string, { at: string; fromNow: string }>;
  differences?: Difference[];
};
type Signed = 'settlement' | 'disclosure' | 'clubId' | 'rulebookHash' | 'policyId' | 'policyHash' | 'registryHash' | 'maxSubmissions';
export type Approved = Pick<Offer, 'price' | 'deliverable' | 'checks' | 'deadlines' | 'adjudicators'> & Partial<Pick<Offer, Signed>> & {
  fees: { adjudication: Money; operator: Money; total?: Money };
  seller?: string;
  sellerPayoutAddress?: string;
  rubric?: J;
  commitmentId?: Hex;
  differences?: Difference[];
};
export type Expect = {
  settlementMode?: string;
  clubId?: string;
  rulebookHash?: string;
  policyId?: string;
  policyHash?: string;
  registryHash?: string;
  disclosure?: string;
};
export type Window = 'offerExpiresInSec' | 'fundWithinSec' | 'deliverWithinSec' | 'judgeWithinSec' | 'fallbackWithinSec' | 'appealWindowSec' | 'appealDecideSec';
const WINDOWS: Window[] = ['offerExpiresInSec', 'fundWithinSec', 'deliverWithinSec', 'judgeWithinSec', 'fallbackWithinSec', 'appealWindowSec', 'appealDecideSec'];
export type Defaults = {
  deliverable: J; checks: J[]; rubric?: J; timing: Partial<Record<Window, number>>; fee?: Money;
  adjudicators?: Partial<Offer['adjudicators']>;
  maxSubmissions?: number;
};
export type Difference = { field: string; old: J; new: J };
export type PaymentFile = { name: 'funding' | 'operator-fee'; slot: string; path: string; digest: Hex; summary: string; check: string };
export type PaymentSignatures = { funding: string; operatorFee?: string | undefined; signed?: { funding?: J; operatorFee?: J } | undefined };
export type Paid = { total: Money; hold: Money; operatorFee: Money; receipt: J | null };
export type Delivery = {
  outcome: 'Released' | 'Refunded' | 'Settled';
  work: string | null;
  plaintextSha256: string | null;
  settlement?: { payouts: J[]; keyReleased: boolean; note: string | null; deliveryHash?: string };
  receipt: { commitmentId: Hex; outcome: string; paid: Money; funded: J | null; events: Array<{ seq: number; type: string; hash: string }>; finalAt: string | null };
  transactions: Array<{ step: string; tx: string; url: string | null }>;
};
export type Options = {
  operators?: string[];
  quoteCredentialEnv?: string | undefined;
  expect?: Expect | undefined;
  disclosure?: 'private' | 'judgment' | 'public' | undefined;
  clock?: (() => number) | undefined;
  log?: ((line: string) => void) | undefined;
};
export type KeyOptions = Options & {
  paymentAddress?: string | undefined;
  seller?: string | undefined;
};
export type Report =
  | { kind: 'deliverBy-passed'; commitmentId: Hex; deliverBy: string; settlementTime: string }
  | { kind: 'released'; commitmentId: Hex; finalAt: string | null }
  | { kind: 'refunded'; commitmentId: Hex; reclaimed: boolean; finalAt: string | null }
  | { kind: 'settled'; commitmentId: Hex; payouts: J[]; keyReleased: boolean; finalAt: string | null }
  | { kind: 'unconfirmed'; commitmentId: Hex; state: 'Released' | 'Refunded' | 'Settled'; agreeing: number; answered: number; required: number };
export type WatchOptions = {
  onReport?: (report: Report) => void | Promise<void>;
  timeoutMs?: number;
  pollMs?: number;
  confirmations?: number;
  reclaimRetryMs?: number;
};
export type Outcome = {
  commitmentId: Hex;
  outcome: 'Released' | 'Refunded' | 'Settled';
  reclaimed: boolean;
  finalAt: string | null;
  settlement?: { payouts: J[]; keyReleased: boolean };
};

type Saved = {
  version: 1;
  address: string;
  privateKey: Hex;
  encryptionSecretKey: string;
  createdAt: string;
  paymentAddress?: string;
  seller?: string;
  quoteKey?: string;
  commitmentId?: Hex;
  quote?: Quote;
  scope?: J;
  options?: J;
  shown?: { commitmentId: Hex; offer: Offer; defaults: Defaults | null };
  checked?: { terms: J; offer: Offer };
  funding?: { commitmentId: Hex; nonces: { agreeNonce: Hex; fundingNonce: Hex; operatorFeeNonce?: Hex }; files: PaymentFile[] };
  paid?: Paid;
  approval?: Approval;
  pending?: Pending;
  closed?: string;
  domain?: string;
};
type Nonces = { agreeNonce: Hex; fundingNonce: Hex; operatorFeeNonce?: Hex };
const APPROVAL_MS = 60 * 60_000;
type Approval = { commitmentId: Hex; offerHash: Hex; budget: string; feeCap: string; expiresAt: string; nonces: Nonces; requestKey: string; at: string };
const TEST_NETWORK_CHAIN_IDS: readonly number[] = [31337, 84532, 11155111];
const onTestNetwork = (pin: Pin): boolean => pin.chain === undefined || TEST_NETWORK_CHAIN_IDS.includes(pin.domain.chainId);
type Pending = { commitmentId: Hex; nonces: Nonces; requestKey: string; bodyHash: Hex };

export class PendingFunding extends Error {
  readonly commitmentId: string;
  constructor(commitmentId: string, why: string) {
    super(`${commitmentId} is pending: ${why}. Nothing more is signed or paid. Run the same command again in a minute; if it stays pending, tell your principal`);
    this.commitmentId = commitmentId;
  }
}
export const sentElsewhere = (commitmentId: string): PendingFunding => new PendingFunding(commitmentId, 'another run with this key store sent an agreement and funding, and no funding with a signed receipt is recorded yet');

type Watched = {
  version: 1;
  commitmentId: Hex;
  reported: Report['kind'][];
  reclaim?: { idempotencyKey: string; from: number; answeredBy?: string; answeredAt?: number };
  outcome?: Outcome;
};
const watchFile = (store: string, address: string) => join(store, `${address}.watch.json`);
function readWatched(store: string, address: string, id: Hex): Watched {
  const file = watchFile(store, address);
  if (!existsSync(file)) return { version: 1, commitmentId: id, reported: [] };
  const w = JSON.parse(readFileSync(file, 'utf8')) as Watched;
  if (w.version !== 1 || w.commitmentId !== id) throw new Error(`${file} is not this file's record of ${id}`);
  return w;
}
const STALE_PART_MS = 10 * 60_000;
function sweep(dir: string): void {
  for (const f of readdirSync(dir)) {
    const old = /^0x[0-9a-f]{40}(\.watch)?\.json\.[0-9]+\.tmp$/.test(f) ? STALE_PART_MS : /^0x[0-9a-f]{40}\.json\.lock\.break$/.test(f) ? LOCK_STALE_MS : null;
    if (old === null) continue;
    try {
      if (Date.now() - statSync(join(dir, f)).mtimeMs > old) rmSync(join(dir, f), { force: true });
    } catch {}
  }
}
function saveWatched(store: string, address: string, w: Watched): void {
  const file = watchFile(store, address);
  const part = `${file}.${process.pid}.tmp`;
  writeFileSync(part, `${JSON.stringify(w, null, 2)}\n`, { mode: 0o600 });
  renameSync(part, file);
  sweep(dirname(file));
}

const DEC = /^(0|[1-9][0-9]{0,77})$/;
const ID = /^0x[0-9a-f]{64}$/;
const EMPTY_RUBRIC = { criteria: [], passThreshold: 0 };
const isMoney = (m: J): m is Money => typeof m?.token === 'string' && typeof m?.amount === 'string' && DEC.test(m.amount);
const lowerHex = (v: J): J => JSON.parse(JSON.stringify(v ?? null), (_k, x) => (typeof x === 'string' && /^0x[0-9a-fA-F]+$/.test(x) ? x.toLowerCase() : x));
const same = (a: J, b: J) => jcs(lowerHex(a)) === jcs(lowerHex(b));
const refuse = (why: string): never => {
  throw new Refusal(`refusing to sign: ${why}`);
};
const HIDDEN = /^[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]$/u;
export const printable = (json: string): string =>
  [...json].map((c) => (HIDDEN.test(c) ? [...Array(c.length).keys()].map((i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, '0')}`).join('') : c)).join('');
const shown = (v: J) => printable(ownValue([...jcs(lowerHex(v))].slice(0, 200).join('')));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class FaucetLimited extends Error {
  readonly detail: string;
  readonly retryAfterSec: number | null;
  constructor(retryAfterSec: number | null) {
    const detail = 'this address or this network took its grants for now';
    super(`POST /v1/faucet: rate_limited: ${detail}`);
    this.detail = detail;
    this.retryAfterSec = retryAfterSec;
  }
}

export const AGREE_PAUSES_MS: readonly number[] = [1000, 2000, 4000, 8000];
export const FUNDED_MEANWHILE_PAUSES_MS: readonly number[] = [500, 1000, 2000, 4000];
const FUNDED_MEANWHILE_MS = 10_000;
const PAST_FUNDING: readonly unknown[] = ['Held', 'Delivered', 'Disputed', 'FallbackJudging', 'Escalated', 'Released', 'Refunded', 'Settled', 'Defaulted', 'Expired'];
export async function agreeing<T>(read: (attempt: number) => Promise<T>, pauses: readonly number[] = AGREE_PAUSES_MS): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await read(i);
    } catch (e) {
      if (i >= pauses.length || !/^operators disagree on /.test(String((e as Error)?.message))) throw e;
      await sleep(pauses[i]!);
    }
  }
}
const isRecord = (v: J): boolean => v !== null && typeof v === 'object' && !Array.isArray(v);

const PLACEHOLDER = /(\\?)\{\{([A-Za-z][A-Za-z0-9]*)(\.length)?\}\}/g;
const WHOLE_PLACEHOLDER = /^\{\{([A-Za-z][A-Za-z0-9]*)(\.length)?\}\}$/;
function fillWith(node: J, scope: J): J {
  const value = (name: string, length: string | undefined): J => {
    const v = isRecord(scope) && Object.hasOwn(scope, name) ? scope[name] : undefined;
    if (v === undefined || (length && !Array.isArray(v))) throw new Error(`the defaults use {{${name}${length ?? ''}}}, which the scope this key sent does not hold`);
    return length ? v.length : v;
  };
  if (typeof node === 'string') {
    const whole = WHOLE_PLACEHOLDER.exec(node);
    if (whole) return structuredClone(value(whole[1]!, whole[2]));
    return node.replace(PLACEHOLDER, (m: string, escaped: string, name: string, length?: string) => {
      if (escaped) return m.slice(1);
      const v = value(name, length);
      return Array.isArray(v) ? v.join(', ') : String(v);
    });
  }
  if (Array.isArray(node)) return node.map((n) => fillWith(n, scope));
  if (isRecord(node)) return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, fillWith(v, scope)]));
  return node;
}

function defaultsOf(d: J): Defaults {
  if (!isRecord(d) || !isRecord(d.deliverable) || !Array.isArray(d.checks) || !d.checks.every((c: J) => isRecord(c) && typeof c.id === 'string') || !isRecord(d.timing)) {
    throw new Error('the defaults are not {deliverable, checks (each with an id), timing}');
  }
  for (const [k, v] of Object.entries(d.timing)) if (!(WINDOWS as string[]).includes(k) || !Number.isSafeInteger(v) || (v as number) < 0) throw new Error(`the defaults' timing.${k.slice(0, 40)} is not a window in whole seconds`);
  if (d.rubric !== undefined && !isRecord(d.rubric)) throw new Error('the defaults\' rubric is not an object');
  if (d.fee !== undefined && !isMoney(d.fee)) throw new Error('the defaults\' fee is not {token, amount} in base units');
  const roles = ['primary', 'fallback', 'appeal'];
  if (d.adjudicators !== undefined && (!isRecord(d.adjudicators) || !Object.entries(d.adjudicators).every(([k, v]) => roles.includes(k) && typeof v === 'string'))) throw new Error('the defaults\' adjudicators are not {primary?, fallback?, appeal?} addresses');
  if (d.maxSubmissions !== undefined && (!Number.isSafeInteger(d.maxSubmissions) || d.maxSubmissions < 0)) throw new Error('the defaults\' maxSubmissions is not a whole number');
  return {
    deliverable: d.deliverable, checks: d.checks, timing: d.timing, ...(d.rubric === undefined ? {} : { rubric: d.rubric }), ...(d.fee === undefined ? {} : { fee: { token: d.fee.token, amount: d.fee.amount } }),
    ...(d.adjudicators === undefined ? {} : { adjudicators: { ...d.adjudicators } }), ...(d.maxSubmissions === undefined ? {} : { maxSubmissions: d.maxSubmissions }),
  };
}

const CLOCK_FIELDS = ['createdAt', 'settlementTime'];
export function fromNow(sec: number): string {
  const r = Math.abs(Math.round(sec));
  const a = r >= 86_400 ? Math.round(r / 60) * 60 : r;
  const y = Math.floor(a / (365 * 86_400)), d = Math.floor((a % (365 * 86_400)) / 86_400), h = Math.floor((a % 86_400) / 3600), m = Math.floor((a % 3600) / 60);
  const n = (v: number, unit: string) => `${v} ${unit}${v === 1 ? '' : 's'}`;
  const text = y ? [n(y, 'year'), ...(d ? [n(d, 'day')] : [])].join(' ') : d ? [n(d, 'day'), ...(h ? [`${h} h`] : [])].join(' ') : h ? `${h} h ${m} min` : m ? `${m} min` : `${a} s`;
  return a === 0 ? 'now' : sec > 0 ? `in ${text}` : `${text} ago`;
}

export function differencesOf(defaults: Defaults, offer: Offer): Difference[] {
  const out: Difference[] = [];
  const add = (field: string, old: J, now: J) => {
    if (jcs(old ?? null) !== jcs(now ?? null)) out.push({ field, old: old ?? null, new: now ?? null });
  };
  for (const k of [...new Set([...Object.keys(defaults.deliverable), ...Object.keys(offer.deliverable ?? {})])]) add(`deliverable.${k}`, defaults.deliverable[k], offer.deliverable?.[k]);
  const ids = (list: J[]) => list.map((c) => String(c.id));
  const withId = (list: J[], id: string) => list.filter((c) => c.id === id);
  const one = (list: J[]) => (list.length === 0 ? null : list.length === 1 ? list[0] : list);
  for (const id of [...new Set([...ids(defaults.checks), ...ids(offer.checks)])]) add(`checks.${id}`, one(withId(defaults.checks, id)), one(withId(offer.checks, id)));
  const common = (list: J[], other: J[]) => [...new Set(ids(list))].filter((id) => ids(other).includes(id));
  if (jcs(common(defaults.checks, offer.checks)) !== jcs(common(offer.checks, defaults.checks))) out.push({ field: 'checks', old: ids(defaults.checks), new: ids(offer.checks) });
  add('rubric', defaults.rubric ?? EMPTY_RUBRIC, offer.rubric);
  if (defaults.fee) add('fees.adjudication', defaults.fee, offer.fees.adjudication);
  for (const w of WINDOWS) if (defaults.timing[w] !== undefined) add(`deadlines.${w}`, defaults.timing[w], offer.windows[w]);
  if (defaults.maxSubmissions !== undefined) add('deadlines.maxSubmissions', defaults.maxSubmissions, offer.maxSubmissions);
  for (const role of ['primary', 'fallback', 'appeal'] as const) {
    const d = defaults.adjudicators?.[role];
    if (d !== undefined) add(`adjudicators.${role}`, d.toLowerCase(), String(offer.adjudicators[role]).toLowerCase());
  }
  return out;
}
const OFFER_FIELDS: Array<[string, (o: Offer) => J]> = [
  ['commitmentId', (o) => o.commitmentId], ['seller', (o) => o.seller], ['price', (o) => o.price],
  ['fees.adjudication', (o) => o.fees.adjudication], ['fees.operator', (o) => o.fees.operator], ['fees.total', (o) => o.fees.total],
  ['deliverable', (o) => o.deliverable], ['checks', (o) => o.checks], ['rubric', (o) => o.rubric], ['deadlines', (o) => o.deadlines],
  ['windows', (o) => o.windows], ['maxSubmissions', (o) => o.maxSubmissions], ['adjudicators', (o) => o.adjudicators],
  ['settlement.mode', (o) => o.settlement?.mode], ['disclosure.level', (o) => o.disclosure?.level], ['clubId', (o) => o.clubId], ['rulebookHash', (o) => o.rulebookHash],
  ['policyId', (o) => o.policyId], ['policyHash', (o) => o.policyHash], ['registryHash', (o) => o.registryHash],
  ['buyerPaymentAddress', (o) => o.buyerPaymentAddress], ['sellerPayoutAddress', (o) => o.sellerPayoutAddress],
  ['schemaVersion', (o) => o.schemaVersion], ['token', (o) => o.token], ['remedy.onReject', (o) => o.remedy?.onReject], ['nonce', (o) => o.nonce], ['createdAt', (o) => o.createdAt],
  ['differences', (o) => o.differences ?? null],
];
const SIGNED_FIELDS = OFFER_FIELDS.filter(([f]) => ['settlement.mode', 'disclosure.level', 'clubId', 'rulebookHash', 'policyId', 'policyHash', 'registryHash', 'maxSubmissions'].includes(f));
const sha256 = async (b: Uint8Array) => `sha256:${Buffer.from(await crypto.subtle.digest('SHA-256', new Uint8Array(b))).toString('hex')}`;
export const defaultOperators = () => (process.env['HOLDBACK_OPERATORS'] || 'https://api.crow.direct,https://api2.crow.direct').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);

const EXPECT_KEYS = ['settlementMode', 'clubId', 'rulebookHash', 'policyId', 'policyHash', 'registryHash', 'disclosure'];
function expectOf(e: unknown): Expect {
  if (e === undefined) return {};
  if (!isRecord(e)) throw new Error(`expect is not an object of ${EXPECT_KEYS.join(', ')}`);
  for (const [k, v] of Object.entries(e as J)) {
    if (!EXPECT_KEYS.includes(k)) throw new Error(`expect.${printable(JSON.stringify(k.slice(0, 40)))} is not a setting: the settings are ${EXPECT_KEYS.join(', ')}`);
    if (typeof v !== 'string') throw new Error(`expect.${k} is not a string`);
  }
  return { ...(e as Expect) };
}

function signedFileDiffers(name: string, got: J, mine: J): string | null {
  let digest: string;
  try {
    digest = digestOfFile(got);
  } catch {
    return `the signed ${name} file is not EIP-712 typed data`;
  }
  if (digest === digestOfFile(mine)) return null;
  const g = isRecord(got?.message) ? got.message : {}, m = mine.message;
  const lc = (v: J) => String(v).toLowerCase();
  if (lc(g.from) !== lc(m.from)) return `the signed ${name} message pays from ${shown(g.from ?? null)}, not the payment address ${m.from}`;
  if (m.commitmentId !== undefined && lc(g.commitmentId) !== lc(m.commitmentId)) return `the signed ${name} message is for another deal: ${shown(g.commitmentId ?? null)}, not ${m.commitmentId}`;
  if (lc(g.nonce) !== lc(m.nonce)) return m.commitmentId !== undefined ? `the signed ${name} message has the nonce ${shown(g.nonce ?? null)}, not the ${m.nonce} the signer wrote for this deal: sign the file it wrote last` : `the signed ${name} message is for another deal: its nonce ${shown(g.nonce ?? null)} is not this deal's ${m.nonce}`;
  if (DEC.test(String(g.value)) && BigInt(g.value) > BigInt(m.value)) return `the signed ${name} message pays ${g.value} base units, more than the approved ${m.value}`;
  return `the signed ${name} message is not the one the signer wrote (its domain, types, recipient, amount or dates differ)`;
}

const LOCK_STALE_MS = 30_000, LOCK_PAUSE_MS = 5, LOCK_GIVE_UP_MS = 90_000;
const nap = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const runs = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};
function lockAt(path: string): { raw: string; pid: number | null; at: number; token: string | null } | null {
  try {
    const raw = readFileSync(path, 'utf8'), since = statSync(path).mtimeMs;
    let l: J = null;
    try {
      l = JSON.parse(raw);
    } catch {}
    return { raw, pid: Number.isSafeInteger(l?.pid) ? l.pid : null, at: Number.isFinite(l?.at) ? l.at : since, token: typeof l?.token === 'string' ? l.token : null };
  } catch {
    return null;
  }
}
function lock(file: string): () => void {
  const path = `${file}.lock`, token = crypto.randomUUID();
  let seen: ReturnType<typeof lockAt> = null;
  for (const end = Date.now() + LOCK_GIVE_UP_MS; ; ) {
    try {
      writeFileSync(path, JSON.stringify({ pid: process.pid, at: Date.now(), token }), { flag: 'wx', mode: 0o600 });
      return () => {
        if (lockAt(path)?.token === token) rmSync(path, { force: true });
      };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw new Error(`${file} cannot be locked for an update (${code ?? 'no error code'}): nothing is saved`);
    }
    if (Date.now() > end) throw new Error(`${file} stays locked${seen ? ` by process ${seen.pid ?? 'unknown'} since ${new Date(seen.at).toISOString()}` : ''}: nothing is saved. If no run of this tool is going, remove ${path}`);
    const found = lockAt(path);
    if (!found) continue;
    seen = found;
    if (Date.now() - found.at <= LOCK_STALE_MS && (found.pid === null || runs(found.pid))) {
      nap(LOCK_PAUSE_MS);
      continue;
    }
    const breaking = `${path}.break`;
    try {
      writeFileSync(breaking, String(process.pid), { flag: 'wx', mode: 0o600 });
    } catch {
      try {
        if (Date.now() - statSync(breaking).mtimeMs > LOCK_STALE_MS) rmSync(breaking, { force: true });
      } catch {}
      nap(LOCK_PAUSE_MS);
      continue;
    }
    try {
      if (lockAt(path)?.raw === found.raw) rmSync(path, { force: true });
    } finally {
      rmSync(breaking, { force: true });
    }
  }
}

export function updateKeys(store: string, address: string, change: (s: Saved) => void, made?: Saved): Saved {
  mkdirSync(store, { recursive: true, mode: 0o700 });
  const file = join(store, `${address}.json`);
  const unlock = lock(file);
  try {
    if (made && existsSync(file)) throw new Error(`${file} exists already: a new key never replaces one`);
    const s = made ?? (JSON.parse(readFileSync(file, 'utf8')) as Saved);
    const { closed, pending, paid } = s;
    change(s);
    if (closed !== undefined) s.closed = closed;
    if (pending) s.pending = pending;
    if (paid && (!s.paid || (paid.receipt && !s.paid.receipt))) s.paid = paid;
    const part = `${file}.${process.pid}.tmp`;
    writeFileSync(part, `${JSON.stringify(s, null, 2)}\n`, { mode: 0o600 });
    chmodSync(part, 0o600);
    renameSync(part, file);
    sweep(dirname(file));
    return s;
  } finally {
    unlock();
  }
}

const canFinish = (s: Saved, id = s.commitmentId): boolean => id !== undefined && !s.closed && (s.paid !== undefined || s.pending !== undefined || (s.approval?.commitmentId === id && Date.now() < Date.parse(s.approval.expiresAt)));
const ended = (a: Approval): string => `the approval ended at ${a.expiresAt}, the earlier of fundBy and one hour after you approved`;
const onDisk = (store: string, address: string): Saved => JSON.parse(readFileSync(join(store, `${address}.json`), 'utf8')) as Saved;

const sellerDiffers = (got: string, want: string) => `seller is ${shown(got)}, not the expected ${shown(want)}: another key signed this offer. The address you expect is the one the seller gave you by its own channel; an offer signed by any other key is a copy`;

export class BuyerSigner {
  readonly address: string;
  readonly encryptionPublicKey: string;
  readonly store: string;
  readonly #operators: string[];
  readonly #quoteCredentialEnv: string | undefined;
  readonly #expect: Expect;
  readonly #disclosure: string;
  #saved: Saved;
  readonly #log: (line: string) => void;
  readonly #clockNow: () => number;
  #connected: Promise<{ agent: Agent; pin: Pin }> | undefined;

  get paymentAddress(): string {
    return this.#saved.paymentAddress ?? this.address;
  }
  get commitmentId(): Hex | undefined {
    return this.#saved.commitmentId;
  }
  get abandoned(): boolean {
    return this.#saved.closed === 'abandoned';
  }

  get approvalEndsAt(): string | undefined {
    return this.#saved.approval?.commitmentId === this.#saved.commitmentId ? this.#saved.approval?.expiresAt : undefined;
  }

  get shownOffer(): Offer | undefined {
    return this.#saved.shown ? structuredClone(this.#saved.shown.offer) : undefined;
  }
  get fundingSent(): boolean {
    return this.#saved.pending !== undefined && this.#saved.pending.commitmentId === this.#saved.commitmentId;
  }
  get paid(): Paid | undefined {
    return this.#saved.paid;
  }
  get expectedSeller(): string | undefined {
    return this.#saved.seller;
  }

  constructor(store: string, saved: unknown, options: Options = {}) {
    const s = saved as Saved;
    this.store = store;
    this.#saved = s;
    this.#operators = options.operators ?? defaultOperators();
    this.#quoteCredentialEnv = options.quoteCredentialEnv;
    this.#expect = expectOf(options.expect);
    this.#disclosure = options.disclosure ?? 'private';
    this.#log = options.log ?? ((line) => console.error(line));
    this.#clockNow = options.clock ?? Date.now;
    this.address = privateKeyToAccount(s.privateKey).address.toLowerCase();
    this.encryptionPublicKey = Buffer.from(nacl.box.keyPair.fromSecretKey(new Uint8Array(Buffer.from(s.encryptionSecretKey, 'base64url'))).publicKey).toString('base64url');
    if (s.version !== 1 || s.address !== this.address) throw new Error(`the key file for ${s.address} in ${store} is not one this file wrote`);
    if (s.paymentAddress !== undefined && !/^0x[0-9a-f]{40}$/.test(s.paymentAddress)) throw new Error(`the key file for ${s.address} in ${store} names a payment address that is not one`);
    if (s.seller !== undefined && !/^0x[0-9a-f]{40}$/.test(s.seller)) throw new Error(`the key file for ${s.address} in ${store} names a seller that is not an address`);
  }

  #connect(): Promise<{ agent: Agent; pin: Pin }> {
    this.#connected ??= (async () => {
      const secret = new Uint8Array(Buffer.from(this.#saved.encryptionSecretKey, 'base64url'));
      const boot = new Agent(this.#operators, this.#saved.privateKey, secret);
      const funded = this.#saved.funding !== undefined || this.#saved.paid !== undefined;
      const served = await this.#agreed(boot.sources(), '/.well-known/holdback.json', (x) => ({ domain: x.domain, settlement: x.settlement ?? null }), false, !funded);
      const found = served.domain;
      const pins = knownPins();
      const pin = pins.find((p) => same(p.domain, found)) ?? refuse(`the operators serve ${servedDomain(found, pins)}, not one pinned here (${pins.map((p) => jcs(p.domain)).join(' or ')}). ${UNPINNED_HINT}`);
      checkServedSettlement(pin, served.settlement);
      const domain = jcs(lowerHex(pin.domain));
      if (this.#saved.domain !== domain) {
        this.#save((s) => {
          if (s.domain !== undefined && s.domain !== domain) refuse(`the operators serve ${servedDomain(found)}, and this key agreed on ${s.domain}`);
          s.domain = domain;
        });
      }
      return { agent: new Agent(this.#operators, this.#saved.privateKey, secret, pin.domain, pin.chain), pin };
    })();
    return this.#connected;
  }

  async token(): Promise<Pin['token']> {
    const { agent, pin } = await this.#connect();
    const listed = await agent.trusted('/.well-known/holdback.json', (x) => (typeof x.demo?.token?.id === 'string' ? x.demo.token.id.toLowerCase() : null));
    if (listed !== null && listed !== pin.token.id.toLowerCase()) refuse(`the operators' discovery names the token ${shown(listed)}, and the pinned settlement layer holds ${pin.token.id} (${pin.token.symbol})`);
    return { ...pin.token };
  }

  async inToken<T>(terms: T): Promise<T> {
    const token = await this.token();
    const t = structuredClone(terms) as J;
    for (const k of ['price', 'fee']) {
      if (!isRecord(t?.[k])) continue;
      if (t[k].token !== undefined && String(t[k].token).toLowerCase() !== token.id.toLowerCase()) refuse(`your terms' ${k} names the token ${shown(t[k].token)}, and these operators settle in ${token.id} (${token.symbol}) only: name that token, or leave the token out`);
      t[k] = { token: token.id, amount: t[k].amount };
    }
    return t as T;
  }

  #save(change: (s: Saved) => void): void {
    this.#saved = updateKeys(this.store, this.address, change);
  }

  #bind(s: Saved, id: Hex): void {
    const bound = s.commitmentId;
    if (bound && bound !== id) throw new Error(`this key already serves ${bound}: one key, one deal. Call makeKeys for another deal`);
    s.commitmentId = id;
  }

  async #answers(sources: string[], path: string): Promise<Array<{ api: string; body: J }>> {
    const got = await Promise.all(
      sources.map(async (api) => {
        try {
          const res = await fetch(`${api}${path}`, { signal: AbortSignal.timeout(15_000) });
          return res.ok ? { api, body: takeIn(routeOf('GET', path), (await res.json()) as J) } : null;
        } catch {
          return null;
        }
      }),
    );
    return got.filter((a): a is { api: string; body: J } => a !== null);
  }

  async #agreed<T>(sources: string[], path: string, pick: (x: J) => T, again = false, all = false): Promise<T> {
    const answers = await this.#answers(sources, path);
    if (answers.length === 0) throw new Error(`no operator answered GET ${path} (${sources.join(', ')})`);
    if (all && answers.length < sources.length) throw new Error(`${answers.length} of ${sources.length} operators answered GET ${path}: this read needs every operator to answer and agree; do not proceed`);
    if (again && answers.length < 2) throw new Error(`operators disagree on ${path}; do not proceed (after they differed, ${answers.length} answered)`);
    const picked = answers.map((a) => pick(a.body));
    if (new Set(picked.map((p) => jcs(lowerHex(p)))).size !== 1) throw new Error(`operators disagree on ${path}; do not proceed`);
    return picked[0]!;
  }

  async #until(id: Hex, states: string[], timeoutMs: number): Promise<J> {
    const { agent } = await this.#connect();
    let seen: J[] = [];
    for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(400)) {
      seen = await Promise.all(agent.sources().map((api) => agent.call('GET', `/v1/commitments/${id}`, undefined, api)));
      if (seen.every((s) => states.includes(s.escrowState))) return seen[0];
      if (seen.every((s) => PAST_FUNDING.includes(s?.escrowState) && !states.includes(s.escrowState))) throw new Error(`${id} is ${seen.map((s) => stateName(s.escrowState)).join(' / ')}: it can no longer become ${states.join(' or ')}`);
    }
    throw new Error(`${id} is still ${seen.map((s) => stateName(s.escrowState)).join(' / ')} after ${timeoutMs / 1000} s, waiting for ${states.join(' or ')}`);
  }

  async quote(quoteUrl: string, scope: unknown, options?: unknown): Promise<Quote> {
    const asked = this.#expect.disclosure ?? this.#disclosure;
    if (this.#saved.commitmentId) throw new Error(`this key already serves ${this.#saved.commitmentId}: one key, one deal. Call makeKeys for another deal`);
    const u = new URL(quoteUrl);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))) throw new Error(`the quote URL must be https (or http on this machine), not ${u.protocol}//${u.hostname}`);
    const name = this.#quoteCredentialEnv;
    const credential = name === undefined ? undefined : process.env[name];
    if (name !== undefined && !credential) throw new Error(`quoteCredentialEnv names ${name}, which is not set: set it to the seller's quote credential`);
    if (this.#saved.paymentAddress === undefined) this.#log(`Payment address: not set. The signing address ${this.address} funds the hold, and refunds return to it.`);
    else this.#log(`Payment address: ${this.paymentAddress} funds the hold and the operator fee, and refunds return to it. The signing address ${this.address} receives none of the deal's money.`);
    this.#save((s) => {
      s.quoteKey ??= crypto.randomUUID();
      s.scope = scope;
      if (options === undefined) delete s.options;
      else s.options = options;
    });
    const ask = (disclosure: string | undefined) => fetch(quoteUrl, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/json', 'idempotency-key': this.#saved.quoteKey!, ...(credential ? { authorization: `Bearer ${credential}` } : {}) },
      body: JSON.stringify({ buyer: this.address, buyerEncryptionPublicKey: this.encryptionPublicKey, ...(this.#saved.paymentAddress === undefined ? {} : { buyerPaymentAddress: this.#saved.paymentAddress }), scope, ...(options === undefined ? {} : { options }), ...(disclosure === undefined ? {} : { disclosure }) }),
      signal: AbortSignal.timeout(120_000),
    });
    let res = await ask(asked);
    if (res.status === 400 && asked !== undefined && asked !== 'public' && this.#expect.disclosure === undefined) {
      this.#log(`The seller refused a quote that asks for ${asked} terms, so this asks again for public ones, which anyone can read through the operators until the deal ends. To refuse instead, set expect.disclosure to "private" (CROW_EXPECT).`);
      this.#save((s) => void (s.quoteKey = crypto.randomUUID()));
      res = await ask(undefined);
    }
    if (res.status >= 300 && res.status < 400) throw new Error(`the seller's quote route answered ${res.status}, a redirect: a quote comes from the URL you named only, so nothing is followed. Ask the seller for its quote URL`);
    const raw = (await res.json().catch(() => null)) as J;
    const q = res.ok && raw !== null ? takeIn('quote', raw) : raw;
    if (!res.ok || q === null) {
      const words = theirWords(`The seller at ${u.host}`, q?.detail);
      if (words) this.#log(words);
      throw withWords(new Error(`the seller's quote route answered ${res.status}`), words);
    }
    const id = String(q.commitmentId).toLowerCase() as Hex;
    if (!ID.test(id) || !isMoney(q.price) || typeof q.expiresAt !== 'string') throw new Error("the seller's quote is not {commitmentId, price, fees, expiresAt}");
    const quote: Quote = { commitmentId: id, price: { token: q.price.token, amount: q.price.amount }, fees: q.fees ?? null, expiresAt: q.expiresAt };
    this.#save((s) => {
      this.#bind(s, id);
      s.quote = quote;
    });
    return quote;
  }

  async testFunds(amount: string): Promise<Money> {
    if (!DEC.test(amount) || amount === '0') throw new Error('amount is base units as a decimal string, above 0');
    const { agent, pin } = await this.#connect();
    if (this.paymentAddress === this.address) {
      const held = await agreeing(() => agent.trusted(`/v1/balances/${this.address}`, (x) => x.amount)).catch(() => null);
      if (onTestNetwork(pin) && DEC.test(String(held)) && BigInt(held) >= BigInt(amount)) return { token: pin.token.id, amount: '0' };
      const grant = await this.#faucet(agent, { address: this.address, amount });
      return { token: grant.granted.token, amount: grant.granted.amount };
    }
    const heldNow = async () => String((await agreeing(() => agent.trusted(`/v1/balances/${this.paymentAddress}`, (x) => x.amount))) ?? '0');
    let grant: J = null;
    try {
      grant = await this.#faucet(agent, { address: this.address, amount, paymentAddress: this.paymentAddress });
    } catch (e) {
      const h = await heldNow();
      if (!(e instanceof FaucetLimited) || !DEC.test(h) || BigInt(h) < BigInt(amount)) throw e;
    }
    const held = await heldNow();
    if (!DEC.test(held) || BigInt(held) < BigInt(amount)) throw new Error(`the faucet did not fund the payment address ${this.paymentAddress} (it holds ${held} base units): these operators predate the faucet's payment address (T-378)`);
    return { token: grant?.granted?.token ?? pin.token.id, amount: grant?.granted?.amount ?? '0' };
  }

  async #faucet(agent: Agent, body: J): Promise<J> {
    const init = { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify(body) };
    let res: Response | undefined;
    for (let attempt = 1; !res; attempt++) {
      try {
        res = await fetch(`${agent.operators[0]}/v1/faucet`, init);
      } catch (e) {
        if (attempt >= CALL_ATTEMPTS) throw e;
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
    const raw = (await res.json().catch(() => null)) as J;
    const out = res.ok && raw !== null ? takeIn('POST /v1/faucet', raw) : raw;
    if (res.status === 429) {
      const header = res.headers.get('retry-after') ?? '', sec = /^[0-9]{1,9}$/.test(header) ? Number(header) : Number.isSafeInteger(out?.retryAfterSec) && out.retryAfterSec >= 0 ? out.retryAfterSec : null;
      throw new FaucetLimited(sec);
    }
    if (!res.ok || out === null) throw new Error(`POST /v1/faucet: ${problem(res.status, out)}`);
    return out;
  }

  async #clock(sources: string[], offer: Offer): Promise<{ clock: Difference[]; timeline: NonNullable<Offer['timeline']> }> {
    const answers = await this.#answers(sources, '/.well-known/holdback.json');
    const times = answers.map((a) => ({ api: a.api, at: Date.parse(String(a.body?.settlementTime)) })).filter((x) => Number.isFinite(x.at));
    if (times.length === 0) throw new Error('no operator reports its settlement time: the offer cannot be read against the clock');
    const { behindSec, aheadSec } = CREATED_AT_BAND;
    const clock: Difference[] = [];
    const spread = (Math.max(...times.map((t) => t.at)) - Math.min(...times.map((t) => t.at))) / 1000;
    if (spread > behindSec + aheadSec) clock.push({ field: 'settlementTime', old: `the operators' clocks within ${behindSec + aheadSec} s of each other`, new: Object.fromEntries(times.map((t) => [t.api, new Date(t.at).toISOString()])) });
    const created = Date.parse(String(offer.createdAt));
    const local = this.#clockNow();
    const offsets = [...times.map((t) => t.at), local].map((at) => (created - at) / 1000);
    if (!Number.isFinite(created) || offsets.some((o) => o > aheadSec || o < -behindSec)) clock.push({ field: 'createdAt', old: `within ${behindSec} s behind and ${aheadSec} s ahead of every operator's settlement time and of this machine's clock`, new: offer.createdAt });
    const now = local;
    const timeline: NonNullable<Offer['timeline']> = {};
    for (const [k, v] of [['createdAt', offer.createdAt], ...['offerExpiresAt', 'fundBy', 'deliverBy', 'judgeBy', 'fallbackBy'].map((k) => [k, offer.deadlines?.[k]])] as Array<[string, J]>) {
      const ms = Date.parse(String(v));
      timeline[k] = { at: String(v), fromNow: Number.isFinite(ms) ? fromNow((ms - now) / 1000) : 'not a date' };
    }
    return { clock, timeline };
  }

  async #served(id: Hex): Promise<{ terms: J; offer: Offer }> {
    const { agent, pin } = await this.#connect();
    const { id: servedId, terms, signed, sellerSignature } = servedTerms(await agent.readTerms(id));
    if (!LEVELS.includes(terms.disclosure?.level)) refuse(`disclosure.level is ${shown(terms.disclosure?.level ?? null)}, not one of ${LEVELS.join(', ')}`);
    const bodies = agreedBodies(terms);
    if (commitmentIdOf(signed) !== id || String(servedId).toLowerCase() !== id) refuse(`the commitment ID does not match the terms the operators serve (recomputed ${commitmentIdOf(signed)})`);
    const signer = await recoverTypedDataAddress({ ...typedOf('CommitmentTerms', signed, agent.domain), signature: sellerSignature as Hex }).catch(() => '');
    if (signer.toLowerCase() !== String(signed.seller).toLowerCase()) refuse("the seller's signature does not recover to the seller in the terms");
    const price: Money = terms.price, adjudication: Money = terms.adjudication.fee;
    if (!isMoney(price) || !isMoney(adjudication) || adjudication.token !== price.token || terms.settlement?.token !== price.token) refuse('the price, the adjudication fee and the settlement are not in one token');
    const listed = await agent.trusted('/.well-known/holdback.json', (x) => (typeof x.demo?.token?.id === 'string' ? x.demo.token.id.toLowerCase() : null));
    if (listed !== null && listed !== pin.token.id.toLowerCase()) refuse(`the operators' discovery names the token ${shown(listed)}, and the pinned settlement layer holds ${pin.token.id} (${pin.token.symbol})`);
    if (price.token.toLowerCase() !== pin.token.id.toLowerCase()) refuse(`the offer is in ${shown(price.token)}, and this settlement layer holds ${pin.token.id} (${pin.token.symbol}): the operators refuse any other`);
    const schedule = await agent.operatorFeeSchedule();
    const operator = schedule ? operatorFeeOf(price, schedule) : 0n;
    const a = terms.adjudication;
    const t = terms.timing, at = (s: J) => Date.parse(String(s)) / 1000;
    const windows: Record<Window, number> = {
      offerExpiresInSec: at(t.offerExpiresAt) - at(terms.createdAt), fundWithinSec: at(t.fundBy) - at(terms.createdAt), deliverWithinSec: at(t.deliverBy) - at(terms.createdAt),
      judgeWithinSec: at(t.judgeBy) - at(t.deliverBy), fallbackWithinSec: at(t.fallbackBy) - at(t.judgeBy), appealWindowSec: t.appealWindowSec, appealDecideSec: t.appealDecideSec,
    };
    const offer: Offer = {
      commitmentId: id, seller: String(terms.seller).toLowerCase(), price,
      fees: { adjudication, operator: { token: price.token, amount: operator.toString() }, total: { token: price.token, amount: (BigInt(price.amount) + BigInt(adjudication.amount) + operator).toString() } },
      deliverable: bodies.deliverable, checks: bodies.acceptance.deterministicChecks, rubric: bodies.acceptance.rubric, deadlines: terms.timing, windows, maxSubmissions: t.maxSubmissions,
      adjudicators: { primary: a.adjudicator, fallback: a.fallbackAdjudicator, appeal: a.appealAdjudicator },
      settlement: { mode: terms.settlement?.mode }, disclosure: { level: terms.disclosure?.level }, clubId: terms.clubId, rulebookHash: terms.rulebookHash,
      policyId: a.policyId, policyHash: a.policyHash, registryHash: a.registryHash,
      buyerPaymentAddress: String(terms.buyerPaymentAddress).toLowerCase(), sellerPayoutAddress: String(terms.sellerPayoutAddress).toLowerCase(),
      schemaVersion: terms.schemaVersion, remedy: { onReject: terms.remedy?.onReject }, nonce: String(terms.nonce).toLowerCase() as Hex, createdAt: terms.createdAt,
      token: { ...pin.token },
    };
    await this.#expected(agent, offer);
    return { terms, offer };
  }

  async #expected(agent: Agent, offer: Offer): Promise<void> {
    const e = this.#expect;
    const differs = (field: string, got: J, want: J, from: string) => {
      if (!same(got ?? null, want ?? null)) refuse(`${field} is ${shown(got ?? null)}, not ${from}`);
    };
    const mine = (field: string, got: J, key: keyof Expect) => {
      if (e[key] !== undefined) differs(field, got, e[key], `the expected ${shown(e[key])} (expect.${key})`);
    };
    const found = await agent.trusted('/.well-known/holdback.json', (x) => ({ modes: Array.isArray(x.settlementModes) ? x.settlementModes : [], clubId: typeof x.demo?.clubId === 'string' ? x.demo.clubId : null }));

    mine('disclosure.level', offer.disclosure.level, 'disclosure');
    const mode = offer.settlement.mode;
    if (e.settlementMode !== undefined) mine('settlement.mode', mode, 'settlementMode');
    else if (!found.modes.includes(mode)) refuse(`settlement.mode is ${shown(mode ?? null)}, not a mode every operator lists (${shown(found.modes)}): set expect.settlementMode to sign another`);

    if (e.clubId !== undefined) mine('clubId', offer.clubId, 'clubId');
    else if (found.clubId === null) refuse(`clubId is ${shown(offer.clubId ?? null)}, and the operators name no demo club: set expect.clubId to the club you expect`);
    else differs('clubId', offer.clubId, found.clubId, `the demo club every operator names (${shown(found.clubId)}): set expect.clubId to sign another`);
    const { rulebookHash } = await agent.club(offer.clubId);
    differs('rulebookHash', offer.rulebookHash, rulebookHash, `the hash every operator serves for club ${shown(offer.clubId)} (${shown(rulebookHash)})`);
    mine('rulebookHash', offer.rulebookHash, 'rulebookHash');

    const reg = await agent.registration(offer.adjudicators.primary);
    const theirs = (v: J) => `the primary adjudicator's as every operator serves it (${shown(v ?? null)})`;
    differs('policyId', offer.policyId, reg.policy?.id, theirs(reg.policy?.id));
    mine('policyId', offer.policyId, 'policyId');
    differs('policyHash', offer.policyHash, reg.policyHash, theirs(reg.policyHash));
    mine('policyHash', offer.policyHash, 'policyHash');
    differs('registryHash', offer.registryHash, reg.registry?.hash, theirs(reg.registry?.hash));
    mine('registryHash', offer.registryHash, 'registryHash');
  }

  async readOffer(commitmentId: string, options: { defaults?: Defaults | string } = {}): Promise<Offer> {
    const id = commitmentId.toLowerCase() as Hex;
    let defaults: Defaults | null = null;
    if (options.defaults !== undefined) {
      let given: J = options.defaults;
      if (typeof given === 'string') {
        const res = await fetch(given, { signal: AbortSignal.timeout(15_000) });
        if (!res.ok) throw new Error(`the seller's defaults at ${new URL(given).origin}${new URL(given).pathname.slice(0, 120)} answered ${res.status}`);
        given = takeIn('defaults', await res.json().catch(() => {
          throw new Error(`the seller's defaults at ${new URL(String(options.defaults)).host} are not JSON`);
        }));
      }
      defaults = fillWith(defaultsOf(given), this.#saved.scope) as Defaults;
    }
    const { offer } = await this.#served(id);
    if (this.#saved.seller !== undefined && offer.seller !== this.#saved.seller) refuse(sellerDiffers(offer.seller, this.#saved.seller));
    if (this.#disclosure === 'private' && offer.disclosure.level === 'public') this.#log('This seller offers at disclosure level public: anyone can read this contract through the operators until the deal ends. To buy only on private terms, set expect.disclosure to "private" (CROW_EXPECT).');
    const { pin, agent } = await this.#connect();
    for (const w of [...moneyAddressWarnings('payout', offer.sellerPayoutAddress, pin, offer.adjudicators), ...moneyAddressWarnings('payment', offer.buyerPaymentAddress, pin, offer.adjudicators)]) this.#log(w);
    const { clock, timeline } = await this.#clock(agent.sources(), offer);
    for (const d of clock) {
      this.#log(d.field === 'createdAt'
        ? `Warning: the offer's createdAt, ${shown(d.new)}, is ${timeline['createdAt']?.fromNow ?? 'off'} by this machine's clock, and every deadline moves with it: deliverBy is ${timeline['deliverBy']?.fromNow ?? 'unknown'}. An honest offer's createdAt is ${d.old}. Approve it only if you mean these deadlines.`
        : `Warning: the operators' clocks are further apart than ${CREATED_AT_BAND.behindSec + CREATED_AT_BAND.aheadSec} s (${shown(d.new)}): the offer's times cannot be read against one clock. Approve it only if you mean its deadlines.`);
    }
    const found = defaults ? differencesOf(defaults, offer) : [];
    const showing: Offer = { ...offer, timeline, ...(defaults || clock.length ? { differences: [...found, ...clock] } : {}) };
    this.#save((s) => void (s.shown = { commitmentId: id, offer: showing, defaults }));
    return showing;
  }

  async checkOffer(commitmentId: string, approved: Approved, options: { timeoutMs?: number } = {}): Promise<Offer> {
    const id = commitmentId.toLowerCase() as Hex;
    if (!ID.test(id)) throw new Error('commitmentId is 0x and 64 hex characters');
    const shownBefore = this.#saved.shown;
    if (shownBefore?.commitmentId !== id) return refuse(`readOffer has not shown ${id} with this key: show the buyer's agent the offer first`);
    const { terms, offer: read } = await this.#served(id);
    const clock = (shownBefore.offer.differences ?? []).filter((d) => CLOCK_FIELDS.includes(d.field));
    const offer: Offer = { ...read, ...(shownBefore.offer.timeline ? { timeline: shownBefore.offer.timeline } : {}), ...(shownBefore.defaults || clock.length ? { differences: [...(shownBefore.defaults ? differencesOf(shownBefore.defaults, read) : []), ...clock] } : {}) };
    for (const [field, of] of OFFER_FIELDS) if (!same(of(offer), of(shownBefore.offer))) refuse(`${field} is ${shown(of(offer))}, not the shown ${shown(of(shownBefore.offer))}`);
    if (this.#saved.seller !== undefined && offer.seller !== this.#saved.seller) refuse(sellerDiffers(offer.seller, this.#saved.seller));
    if (this.#saved.seller === undefined && this.#saved.quote?.commitmentId !== id) refuse(`seller: this key did not ask for ${id} with quote, so nothing shows that ${offer.seller} is the seller you mean. Give makeKeys the seller's address as the seller gave it by its own channel ({seller}): anyone can copy a public offer and sign the copy`);
    this.#bind(this.#saved, id);
    const want: Array<[string, J, J]> = [
      ['buyer', terms.buyer, this.address],
      ['buyerEncryptionPublicKey', terms.buyerEncryptionPublicKey, this.encryptionPublicKey],
      ['buyerPaymentAddress', offer.buyerPaymentAddress, this.paymentAddress],
      ...(approved.sellerPayoutAddress ? [['sellerPayoutAddress', offer.sellerPayoutAddress, approved.sellerPayoutAddress] as [string, J, J]] : []),
      ['price', offer.price, approved.price],
      ['fees.adjudication', offer.fees.adjudication, approved.fees?.adjudication],
      ['fees.operator', offer.fees.operator, approved.fees?.operator],
      ...(approved.fees?.total ? [['fees.total', offer.fees.total, approved.fees.total] as [string, J, J]] : []),
      ['deliverable', offer.deliverable, approved.deliverable],
      ['checks', offer.checks, approved.checks],
      ['rubric', offer.rubric, approved.rubric ?? EMPTY_RUBRIC],
      ['deadlines', offer.deadlines, approved.deadlines],
      ['adjudicators', offer.adjudicators, approved.adjudicators],
      ...(approved.seller !== undefined ? [['seller', offer.seller, String(approved.seller).toLowerCase()] as [string, J, J]] : []),
      ...(approved.commitmentId ? [['commitmentId', id, approved.commitmentId] as [string, J, J]] : []),
      ...(approved.differences ? [['differences', offer.differences ?? null, approved.differences] as [string, J, J]] : []),
      ...SIGNED_FIELDS.filter(([f]) => (approved as J)[f.split('.')[0]!] !== undefined).map(([f, of]) => [f, of(offer), of(approved as Offer)] as [string, J, J]),
    ];
    for (const [field, got, expected] of want) if (!same(got, expected)) refuse(`${field} is ${shown(got)}, not the approved ${shown(expected)}`);
    await this.#until(id, ['AcceptedByAdjudicator'], options.timeoutMs ?? 60_000);
    this.#save((s) => {
      this.#bind(s, id);
      s.checked = { terms, offer };
    });
    return offer;
  }

  async #prepareFunding(checked: { terms: J; offer: Offer }, nonces?: { agreeNonce: Hex; fundingNonce: Hex; operatorFeeNonce?: Hex }) {
    const { agent } = await this.#connect();
    const { price, fees } = checked.offer;
    const schedule = await agent.operatorFeeSchedule();
    const fee = schedule ? operatorFeeOf(price, schedule) : 0n;
    if (fee.toString() !== fees.operator.amount) refuse(`the operator fee is now ${fee} base units, not the approved ${fees.operator.amount}`);
    return agent.prepareAgreeAndFund(checked.terms, BigInt(fees.total.amount), { paymentAddress: this.paymentAddress, ...(nonces ? { nonces } : {}) });
  }

  async fundingFiles(commitmentId: string): Promise<PaymentFile[]> {
    const id = commitmentId.toLowerCase() as Hex;
    const checked = this.#saved.commitmentId === id ? this.#saved.checked : undefined;
    if (!checked) return refuse(`checkOffer has not passed for ${id} with this key`);
    if (this.paymentAddress === this.address) throw new Error('this key is its own payment address: agreeAndFund signs the funding itself');
    if (this.#saved.paid) throw new Error(`${id} is funded already`);
    const { agent, pin } = await this.#connect();
    const expires = Date.parse(String(checked.terms.timing.offerExpiresAt));
    if ((await agent.settlementNow()) >= expires) throw new Error(`the offer ${id} expired at ${checked.terms.timing.offerExpiresAt}: nothing can fund it now, so no files are written`);
    const saved = this.#saved.funding?.commitmentId === id ? this.#saved.funding : undefined;
    const { intent, slots } = await this.#prepareFunding(checked, saved?.nonces);
    const termsPath = join(this.store, `${this.address}.terms.json`);
    const sh = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);
    const out: Array<{ file: J } & PaymentFile> = slots.filter((x) => x.signer === this.paymentAddress).map((s) => {
      const name = s.slot === 'fund.signature' ? 'funding' : 'operator-fee';
      const file = typedDataFile(s.typed);
      const path = join(this.store, `${this.address}.${name}.typed.json`);
      const fee = name === 'operator-fee' ? ` --fee ${file.message.to} ${file.message.value}` : '';
      const check = `${command('pay-from-wallet', import.meta.url)} check ${sh(path)} ${sh(termsPath)} ${this.address}${fee}${pin.chain ? '' : ' --sim'}`;
      return { file, name, slot: s.slot, path, digest: s.digest, check, summary: `The ${name === 'funding' ? 'funding' : 'operator fee'} (digest ${s.digest}): ${paymentSentence(file, id, pin.token, checked.terms)}` };
    });
    const i = intent as Extract<Intent, { kind: 'agree-and-fund' }>;
    const files: PaymentFile[] = out.map(({ file: _f, ...f }) => f); // eslint-disable-line @typescript-eslint/no-unused-vars
    const mine: NonNullable<Saved['funding']> = { commitmentId: id, nonces: { agreeNonce: i.agreeNonce, fundingNonce: i.fundingNonce, ...(i.operatorFee ? { operatorFeeNonce: i.operatorFee.nonce } : {}) }, files };
    let kept = mine;
    this.#save((s) => {
      if (s.funding?.commitmentId === id && !same(s.funding.nonces, mine.nonces)) kept = s.funding;
      else s.funding = mine;
    });
    if (kept !== mine) return kept.files.map((f) => ({ ...f }));
    const write = (path: string, v: J) => {
      writeFileSync(`${path}.tmp`, `${JSON.stringify(v, null, 2)}\n`, { mode: 0o600 });
      renameSync(`${path}.tmp`, path);
    };
    write(termsPath, checked.terms);
    for (const f of out) write(f.path, f.file);
    return files.map((f) => ({ ...f }));
  }

  async agreeAndFund(commitmentId: string, signatures?: PaymentSignatures): Promise<Paid> {
    const id = commitmentId.toLowerCase() as Hex;
    const checked = this.#saved.commitmentId === id ? this.#saved.checked : undefined;
    if (!checked) return refuse(`checkOffer has not passed for ${id} with this key`);
    if (this.#saved.paid) return this.#saved.paid;
    const found = await this.recover(id);
    if (found) return found;
    const { agent } = await this.#connect();
    const { price, fees } = checked.offer;
    const hold = BigInt(price.amount) + BigInt(fees.adjudication.amount);
    const paid: Paid = { total: fees.total, hold: { token: price.token, amount: hold.toString() }, operatorFee: fees.operator, receipt: null };
    const apart = this.paymentAddress !== this.address;
    const written = this.#saved.funding?.commitmentId === id ? this.#saved.funding : undefined;
    if (apart && !written) throw new Error(`the payment address ${this.paymentAddress} signs the funding: call fundingFiles, sign its files with that wallet, and pass the signatures here`);
    if (!apart && signatures) throw new Error('this key is its own payment address: it signs the funding itself, and takes no signatures');
    const pending = this.#saved.pending?.commitmentId === id ? this.#saved.pending : undefined;
    const approval = this.#saved.approval?.commitmentId === id ? this.#saved.approval : undefined;
    const state = (await agreeing(() => agent.trusted(`/v1/commitments/${id}`, (x) => x.escrowState))) as string;
    if (state !== 'AcceptedByAdjudicator') {
      const meanwhile = await this.fundedMeanwhile(id);
      if (meanwhile) return meanwhile;
      if (this.fundingSent) throw new PendingFunding(id, `an agreement and funding was sent, the deal is ${stateName(state)}, and no funding from ${this.paymentAddress} with a signed receipt is recorded yet`);
      throw new Error(`${id} is ${stateName(state)} and no funding is recorded: there is nothing to fund`);
    }
    const stage = (nonces: Nonces, body: J): Pending => {
      const bodyHash = jcsHash(body);
      this.#save((s) => {
        if (s.closed) throw new Error(`${id} was abandoned while this run was finishing it: nothing is sent or paid`);
        const staged = s.pending?.commitmentId === id ? s.pending : undefined;
        if (staged && staged.bodyHash !== bodyHash) throw new PendingFunding(id, 'the operators now prepare another agreement and funding than the one this key sent, so it is not sent again');
        s.pending = staged ?? { commitmentId: id, nonces, requestKey: approval?.requestKey ?? crypto.randomUUID(), bodyHash };
      });
      return this.#saved.pending!;
    };
    let held: J;
    if (apart) {
      const { prepared, intent, slots } = await this.#prepareFunding(checked, written!.nonces);
      for (const f of written!.files) {
        if (slots.find((s) => s.slot === f.slot)?.digest !== f.digest) refuse(`the operators now prepare another ${f.name} message than the one in ${f.path}: call fundingFiles again, and sign the new file`);
      }
      held = await agent.submitAgreeAndFund(prepared, intent, this.#outsideSignatures(written!, signatures, slots), { before: (body) => stage(written!.nonces, body).requestKey });
    } else {
      const schedule = await agent.operatorFeeSchedule();
      const fee = schedule ? operatorFeeOf(price, schedule) : 0n;
      if (fee.toString() !== fees.operator.amount) refuse(`the operator fee is now ${fee} base units, not the approved ${fees.operator.amount}`);
      const saved = pending?.nonces ?? approval?.nonces;
      const { prepared, intent } = await agent.prepareAgreeAndFund(checked.terms, BigInt(fees.total.amount), saved ? { nonces: saved } : {});
      const i = intent as Extract<Intent, { kind: 'agree-and-fund' }>;
      const { path, body } = await agent.sign(prepared, intent);
      const p = stage({ agreeNonce: i.agreeNonce, fundingNonce: i.fundingNonce, ...(i.operatorFee ? { operatorFeeNonce: i.operatorFee.nonce } : {}) }, body);
      held = await agent.call('POST', path, body, undefined, { 'idempotency-key': p.requestKey });
    }
    if (held.escrowState !== 'Held' || held.hold?.amount?.amount !== paid.hold.amount) throw new Error(`expected Held with ${paid.hold.amount} base units, got ${stateName(held.escrowState)} ${shown(held.hold?.amount ?? null)}`);
    paid.receipt = held.receipt ?? null;
    this.#save((s) => void (s.paid = paid));
    return paid;
  }

  async fundedMeanwhile(commitmentId: string): Promise<Paid | null> {
    const id = commitmentId.toLowerCase() as Hex;
    if (this.#saved.commitmentId !== id) return null;
    if (this.#saved.paid) return this.#saved.paid;
    let funded = false;
    try {
      const fresh = onDisk(this.store, this.address);
      funded = fresh.commitmentId === id && fresh.paid !== undefined;
      delete fresh.paid;
      if (fresh.commitmentId === id) this.#saved = fresh;
    } catch {}
    const pauses = this.fundingSent || funded ? FUNDED_MEANWHILE_PAUSES_MS : [];
    const until = Date.now() + FUNDED_MEANWHILE_MS;
    for (let i = 0; ; i++) {
      try {
        const found = await this.recover(id);
        if (found) return found;
      } catch (e) {
        if (!(e instanceof PendingFunding) || i >= pauses.length || Date.now() > until) throw e;
      }
      if (i >= pauses.length || Date.now() > until) return null;
      await sleep(pauses[i]!);
    }
  }

  approve(commitmentId: string, budget: string): void {
    const id = commitmentId.toLowerCase() as Hex;
    const shownOffer = this.#saved.shown?.commitmentId === id ? this.#saved.shown.offer : undefined;
    if (!shownOffer) return refuse(`readOffer has not shown ${id} with this key: nothing is approved`);
    const abandoned = `you abandoned ${id} with this key, so it is not approved again: nothing is signed or paid. To buy this work, ask the seller for a new offer`;
    if (this.#saved.closed) return refuse(abandoned);
    if (!DEC.test(budget) || BigInt(shownOffer.fees.total.amount) > BigInt(budget)) return refuse(`the offer costs ${shownOffer.fees.total.amount} base units, above ${budget}: nothing is approved`);
    const offerHash = jcsHash(shownOffer);
    const at = Date.now(), fundBy = Date.parse(String(shownOffer.deadlines?.fundBy));
    const expiresAt = new Date(Math.min(at + APPROVAL_MS, Number.isFinite(fundBy) ? fundBy : at)).toISOString();
    this.#save((s) => {
      if (s.closed) refuse(abandoned);
      const kept = s.approval;
      if (kept?.commitmentId === id && kept.offerHash === offerHash && kept.budget === budget) s.approval = { ...kept, expiresAt, at: new Date(at).toISOString() };
      else s.approval = { commitmentId: id, offerHash, budget, feeCap: shownOffer.fees.total.amount, expiresAt, nonces: { agreeNonce: freshNonce(), fundingNonce: freshNonce(), operatorFeeNonce: freshNonce() }, requestKey: crypto.randomUUID(), at: new Date(at).toISOString() };
    });
  }

  async finishable(commitmentId: string): Promise<string | null> {
    const id = commitmentId.toLowerCase() as Hex;
    const abandoned = 'you abandoned it with this key. To buy this work, ask the seller for a new offer';
    const a = this.#saved.approval?.commitmentId === id ? this.#saved.approval : undefined;
    if (!a || !canFinish(this.#saved, id)) return this.#saved.closed ? abandoned : a ? ended(a) : 'no approval of it is saved: run its approve line to approve it';
    const shownOffer = this.#saved.shown?.commitmentId === id ? this.#saved.shown.offer : undefined;
    if (!shownOffer || jcsHash(shownOffer) !== a.offerHash) return 'the saved approval names another offer than the one shown';
    if (a.feeCap !== shownOffer.fees.total.amount || BigInt(a.feeCap) > BigInt(a.budget)) return `the offer costs ${shownOffer.fees.total.amount} base units, and the approval allows ${a.feeCap} within ${a.budget}`;
    if (this.paymentAddress !== this.address) return `the payment address ${this.paymentAddress} signs the funding: sign its files and run pay fund`;
    const { agent } = await this.#connect();
    const now = await agent.settlementNow();
    const fundBy = Date.parse(String(shownOffer.deadlines?.fundBy));
    if (!(now < Date.parse(a.expiresAt)) || !(now < fundBy)) return ended(a);
    const state = (await agreeing(() => agent.trusted(`/v1/commitments/${id}`, (x) => x.escrowState))) as string;
    if (state !== 'AcceptedByAdjudicator') return `the deal is ${stateName(state)}, not open for funding`;
    try {
      await this.checkOffer(id, shownOffer);
    } catch (e) {
      return `the offer the operators serve is not the approved one (${(e as Error).message})`;
    }
    return this.#saved.closed ? abandoned : null;
  }

  async abandon(commitmentId: string): Promise<void> {
    const id = commitmentId.toLowerCase() as Hex;
    if (this.#saved.commitmentId !== id && this.#saved.shown?.commitmentId !== id) throw new Error(`this key shows no deal ${id}`);
    if (this.#saved.paid || (await this.recover(id))) throw new Error(`${id} is funded: follow it with resume`);
    if (this.fundingSent) throw new Error(`an agreement and funding was sent for ${id}; it may still be funded until fundBy: follow it with resume`);
    this.#save((s) => {
      if (s.pending?.commitmentId === id || s.paid) throw new Error(`another run just sent the agreement and funding for ${id}; it may still be funded until fundBy: follow it with resume`);
      delete s.approval;
      s.closed = 'abandoned';
    });
  }

  async recover(commitmentId: string): Promise<Paid | null> {
    const id = commitmentId.toLowerCase() as Hex;
    if (this.#saved.commitmentId !== id) return null;
    if (this.#saved.paid) return this.#saved.paid;
    const checked = this.#saved.checked;
    if (!checked) return null;
    const { agent, pin } = await this.#connect();
    const sources = agent.sources();
    let funded: J[];
    try {
      funded = (await agreeing((n) => this.#agreed(sources, `/v1/commitments/${id}/events?limit=200`, (x) => (x.items as J[]).filter((e) => e?.type === 'hold.funded'), n > 0, true))) as J[];
    } catch (e) {
      throw new PendingFunding(id, `every operator must answer and agree on its funding before it counts as paid (${(e as Error).message})`);
    }
    if (funded.length === 0) return null;
    const { price, fees } = checked.offer;
    const hold = (BigInt(price.amount) + BigInt(fees.adjudication.amount)).toString();
    const payer = this.paymentAddress;
    const sameToken = (m: J) => m?.amount === hold && String(m?.token).toLowerCase() === String(price.token).toLowerCase();
    const mine = funded.filter((e) => (Array.isArray(e.payload?.postings) ? e.payload.postings.some((p: J) => String(p?.from).toLowerCase() === payer && sameToken(p?.amount)) : sameToken(e.payload?.amount) && /^0x[0-9a-f]{64}$/i.test(String(e.payload?.tx))));
    if (funded.length !== 1 || mine.length !== 1) throw new PendingFunding(id, `the operators record ${funded.length} funding events, ${mine.length} of them a hold of ${hold} base units${funded.some((e) => Array.isArray(e.payload?.postings)) ? ` from ${payer}` : ' in one chain transaction'}`);
    const { hash, ...event } = mine[0]!;
    if (jcsHash(event) !== String(hash).toLowerCase()) throw new PendingFunding(id, `its funding event does not hash to the hash it carries`);
    const signed = async (api: string): Promise<J> => {
      const signer = String((await agent.call('GET', '/.well-known/holdback.json', undefined, api))?.receiptSigner).toLowerCase();
      const r = ((await agent.call('GET', `/v1/commitments/${id}/receipts?limit=200`, undefined, api))?.items as J[] | undefined)?.find((x) => x?.eventSeq === event.seq && String(x?.eventHash).toLowerCase() === String(hash).toLowerCase());
      if (!r || String(r.operator).toLowerCase() !== signer || String(r.commitmentId).toLowerCase() !== id) return null;
      return (await receiptSigner(r, pin.domain)) === signer ? r : null;
    };
    const receipt = (await Promise.all(sources.map((api) => signed(api).catch(() => null)))).find(Boolean);
    if (!receipt) throw new PendingFunding(id, `no operator serves a receipt for its funding event signed by that operator's receipt signer`);
    const paid: Paid = { total: fees.total, hold: { token: price.token, amount: hold }, operatorFee: fees.operator, receipt };
    this.#save((s) => void (s.paid = paid));
    return paid;
  }

  #outsideSignatures(written: NonNullable<Saved['funding']>, given: PaymentSignatures | undefined, slots: Array<{ slot: string; typed: J }>): Record<string, Hex> {
    const out: Record<string, Hex> = {};
    const keys = written.files.map((f) => (f.name === 'funding' ? 'funding' : 'operatorFee'));
    for (const k of ['funding', 'operatorFee'] as const) if (given?.[k] !== undefined && !keys.includes(k)) refuse(`there is no ${k === 'funding' ? 'funding' : 'operator-fee'} message for the payment address to sign in this deal`);
    for (const f of written.files) {
      let onDisk: string | null = null;
      try {
        onDisk = digestOfFile(JSON.parse(readFileSync(f.path, 'utf8')));
      } catch {
        onDisk = existsSync(f.path) ? 'unreadable' : null;
      }
      if (onDisk !== null && onDisk !== f.digest) refuse(`${f.path} is not the file the signer wrote: it now hashes to ${onDisk}, not ${f.digest}. Someone replaced it; a signature over it pays for another message. Write the files again with fundingFiles, run the check where the wallet is, and sign the new ones`);
      const key = f.name === 'funding' ? 'funding' : 'operatorFee';
      const sig = given?.[key];
      if (typeof sig !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(sig.trim())) refuse(`the ${f.name} signature is missing or not 65 bytes as 0x and 130 hex characters: sign ${f.path} with the wallet that holds ${this.paymentAddress}`);
      const signed = given?.signed?.[key];
      if (signed !== undefined) {
        const why = signedFileDiffers(f.name, signed, typedDataFile(slots.find((s) => s.slot === f.slot)!.typed));
        if (why) refuse(why);
      }
      out[f.slot] = String(sig).trim() as Hex;
    }
    return out;
  }

  async watch(commitmentId: string, options: WatchOptions = {}): Promise<Outcome> {
    const id = commitmentId.toLowerCase() as Hex;
    const s = this.#saved;
    if (s.commitmentId !== id || !s.paid || !s.checked) throw new Error(`this key funded no hold for ${id}: call agreeAndFund first`);
    const w = readWatched(this.store, this.address, id);
    const keep = () => saveWatched(this.store, this.address, w);
    const unconfirmed = new Set<string>();
    const report = async (r: Report) => {
      if (r.kind === 'unconfirmed') {
        const k = `${r.state}/${r.agreeing}/${r.answered}`;
        if (unconfirmed.has(k)) return;
        await options.onReport?.(r);
        unconfirmed.add(k);
        return;
      }
      if (w.reported.includes(r.kind)) return;
      await options.onReport?.(r);
      w.reported.push(r.kind);
      keep();
    };
    const final = async (o: Outcome) => {
      await report(
        o.outcome === 'Released' ? { kind: 'released', commitmentId: id, finalAt: o.finalAt }
        : o.outcome === 'Settled' ? { kind: 'settled', commitmentId: id, payouts: o.settlement?.payouts ?? [], keyReleased: o.settlement?.keyReleased === true, finalAt: o.finalAt }
        : { kind: 'refunded', commitmentId: id, reclaimed: o.reclaimed, finalAt: o.finalAt },
      );
      return o;
    };
    if (w.outcome) return final(w.outcome);

    const { agent } = await this.#connect();
    const sources = agent.sources();
    const required = options.confirmations ?? sources.length;
    if (!Number.isSafeInteger(required) || required < 1 || required > sources.length) throw new Error(`confirmations is a whole number from 1 to the ${sources.length} configured operators`);
    const deliverBy = Date.parse(String(s.checked.terms.timing.deliverBy));
    const maxPause = Math.max(1, options.pollMs ?? 30_000);
    const end = options.timeoutMs === undefined ? Infinity : Date.now() + options.timeoutMs;
    let pause = Math.min(400, maxPause);
    let seen = 'no answer';
    for (;;) {
      const views = await this.#answers(sources, `/v1/commitments/${id}`);
      const stateOf = (v: { body: J }) => stateName(v.body?.escrowState);
      const states = [...new Set(views.map(stateOf))];
      seen = states.length ? states.join(' / ') : 'no answer';
      let wake = Infinity;
      let sent = false;
      for (const state of ['Released', 'Refunded', 'Settled'] as const) {
        const agreeing = views.filter((v) => stateOf(v) === state);
        if (agreeing.length === 0) continue;
        if (agreeing.length >= required && agreeing.length === views.length) {
          const events = await this.#answers(agreeing.map((v) => v.api), `/v1/commitments/${id}/events?limit=200`);
          const reclaimed = events.length > 0 && events.every((a) => Array.isArray(a.body?.items) && a.body.items.some((e: J) => e.type === 'settlement.reclaimed'));
          const settled = events.map((a) => (Array.isArray(a.body?.items) ? a.body.items : []).filter((e: J) => e.type === 'commitment.settled').at(-1)?.payload ?? null);
          const one = state === 'Settled' && events.length === agreeing.length && settled.every((p) => p !== null) && new Set(settled.map((p) => jcs(lowerHex({ payouts: p.payouts ?? null, keyReleased: p.keyReleased === true })))).size === 1;
          if (state !== 'Settled' || one) {
            w.outcome = { commitmentId: id, outcome: state, reclaimed, finalAt: agreeing[0]!.body.finalAt ?? null, ...(state === 'Settled' ? { settlement: { payouts: lowerHex(settled[0]!.payouts ?? []), keyReleased: settled[0]!.keyReleased === true } } : {}) };
            keep();
            return final(w.outcome);
          }
        }
        await report({ kind: 'unconfirmed', commitmentId: id, state, agreeing: agreeing.length, answered: views.length, required });
      }
      const held = views.filter((v) => stateOf(v) === 'Held').map((v) => v.api);
      if (held.length > 0) {
        const times = (await this.#answers(views.map((v) => v.api), '/.well-known/holdback.json')).map((a) => Date.parse(a.body?.settlementTime)).filter(Number.isFinite);
        if (times.length > 0) {
          const slowest = Math.min(...times), fastest = Math.max(...times);
          if (slowest > deliverBy) await report({ kind: 'deliverBy-passed', commitmentId: id, deliverBy: String(s.checked.terms.timing.deliverBy), settlementTime: new Date(slowest).toISOString() });
          if (fastest > deliverBy) sent = await this.#reclaim(w, keep, id, sources, held, options.reclaimRetryMs ?? 120_000);
          else wake = deliverBy - fastest + 1000;
        }
      }
      if (sent) {
        pause = Math.min(400, maxPause);
        continue;
      }
      if (Date.now() >= end) throw new Error(`${id} is still ${seen} after ${options.timeoutMs! / 1000} s, waiting for ${required} of ${sources.length} operators to report Released or Refunded`);
      await sleep(Math.max(0, Math.min(pause, wake, end - Date.now())));
      pause = Math.min(Math.ceil(pause * 1.5), maxPause);
    }
  }

  async #reclaim(w: Watched, keep: () => void, id: Hex, sources: string[], held: string[], retryMs: number): Promise<boolean> {
    const at = (api: string) => Math.max(0, sources.indexOf(api));
    if (w.reclaim?.answeredBy) {
      if (Date.now() - (w.reclaim.answeredAt ?? 0) < retryMs) return false;
      w.reclaim = { idempotencyKey: crypto.randomUUID(), from: at(w.reclaim.answeredBy) + 1 };
    }
    const r = (w.reclaim ??= { idempotencyKey: crypto.randomUUID(), from: 0 });
    keep();
    const order = sources.map((_, i) => sources[(r.from + i) % sources.length]!).filter((api) => held.includes(api));
    for (const api of order) {
      let res: Response;
      try {
        res = await fetch(`${api}/v1/commitments/${id}/triggers/reclaim`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': r.idempotencyKey }, body: '{}', signal: AbortSignal.timeout(60_000) });
      } catch {
        r.from = at(api) + 1;
        keep();
        return false;
      }
      if (res.ok) {
        r.answeredBy = api;
        r.answeredAt = Date.now();
        keep();
        return true;
      }
    }
    return false;
  }

  async openDelivery(commitmentId: string, options: WatchOptions & { delivery?: J } = {}): Promise<Delivery> {
    const id = commitmentId.toLowerCase() as Hex;
    const paid = this.#saved.commitmentId === id ? (this.#saved.paid ?? (await this.recover(id))) : undefined;
    if (!paid && this.#saved.pending?.commitmentId === id) throw new PendingFunding(id, `an agreement and funding was sent, and no funding from ${this.paymentAddress} with a signed receipt is recorded yet`);
    if (!paid) throw new Error(`this key funded no hold for ${id}: call agreeAndFund first`);
    const done = await this.watch(id, options);
    const { agent, pin } = await this.#connect();
    const sources = agent.sources();
    const path = `/v1/commitments/${id}/events?limit=200`;
    const events = (await agreeing((n) => this.#agreed(sources, path, (x) => x.items.map((e: J) => ({ seq: e.seq, type: e.type, hash: e.hash, tx: typeof e.payload?.tx === 'string' ? e.payload.tx : null, delivery: e.type === 'delivery.submitted' ? { uri: e.payload?.ciphertext?.uri, plaintextSha256: e.payload?.plaintextSha256 } : null })), n > 0))) as J[];
    events.sort((a, b) => a.seq - b.seq);
    let work: string | null = null;
    let plaintextSha256: string | null = null;
    let note: string | null = null;
    let lateHash: string | null = null;
    const posted = events.some((e) => e.delivery);
    if (done.outcome === 'Settled' && !done.settlement?.keyReleased) note = 'the settlement released no key: there is no work to open';
    else if (done.outcome === 'Settled' && !posted) {
      if (options.delivery === undefined) note = `the settlement released the key to late work no operator records as a delivery: pass the signed delivery the seller handed you, with this deal's ID (resume ${this.store} ${id} --delivery <file>), to open it`;
      else {
        work = await this.#openLate(id, options.delivery);
        plaintextSha256 = await sha256(new TextEncoder().encode(work));
        lateHash = deliveryHashOf(options.delivery).toLowerCase();
      }
    }
    if (done.outcome === 'Released' || (done.outcome === 'Settled' && done.settlement?.keyReleased && posted)) {
      const recorded = events.find((e) => e.delivery)?.delivery;
      if (typeof recorded?.uri !== 'string' || !sources.some((op) => new URL(op).origin === new URL(recorded.uri).origin)) throw new Error(`the operators record the delivery at ${shown(recorded?.uri)}, not on an operator`);
      const up = (await this.#answers(sources, path)).map((a) => a.api);
      const opener = new Agent([...up, ...sources.filter((op) => !up.includes(op))], this.#saved.privateKey, agent.encryptionSecretKey, pin.domain, pin.chain);
      const text = await opener.openDelivery(id);
      const hashOf = (t: string) => sha256(new TextEncoder().encode(t));
      work = (await hashOf(text)) === recorded.plaintextSha256 ? text : `\uFEFF${text}`;
      plaintextSha256 = await hashOf(work);
      if (plaintextSha256 !== recorded.plaintextSha256) throw new Error('the work is not UTF-8 text, or is not the delivery the operators record: this file returns text only');
    }
    const seen = new Set<string>();
    const transactions = events.filter((e) => e.tx && !seen.has(e.tx) && seen.add(e.tx)).map((e) => ({ step: e.type as string, tx: e.tx as string, url: pin.chain?.explorer ? `${pin.chain.explorer}/tx/${e.tx}` : null }));
    return {
      outcome: done.outcome, work, plaintextSha256, transactions,
      ...(done.outcome === 'Settled' ? { settlement: { payouts: done.settlement?.payouts ?? [], keyReleased: done.settlement?.keyReleased === true, note, ...(lateHash ? { deliveryHash: lateHash } : {}) } } : {}),
      receipt: { commitmentId: id, outcome: done.outcome, paid: paid.total, funded: paid.receipt, events: events.map((e) => ({ seq: e.seq, type: e.type, hash: e.hash })), finalAt: done.finalAt },
    };
  }

  async #openLate(id: Hex, d: J): Promise<string> {
    const { agent } = await this.#connect();
    const terms = this.#saved.checked!.terms;
    if (lowerHex(d?.commitmentId) !== id) throw new Error(`the delivery you passed is for ${shown(d?.commitmentId ?? null)}, not ${id}`);
    const signer = await recoverTypedDataAddress({ ...typedOf('Delivery', d, agent.domain), signature: d.signature }).catch(() => '');
    if (signer.toLowerCase() !== String(terms.seller).toLowerCase()) throw new Error("the delivery you passed is not signed by the deal's seller");
    const released = (await agreeing((n) => this.#agreed(agent.sources(), `/v1/commitments/${id}/key?recipient=${this.address}`, (x) => (Array.isArray(x?.items) ? x.items.map((k: J) => k.ciphertext) : []), n > 0))) as string[];
    const mine = (Array.isArray(d.encryptedKeys) ? d.encryptedKeys : []).filter((k: J) => String(k?.recipient).toLowerCase() === this.address);
    if (mine.length !== 1 || !released.includes(mine[0].ciphertext)) throw new Error('the key the settlement released is not your envelope in the delivery you passed: it is not the delivery that settled');
    const uri = String(d.ciphertext?.uri);
    if (!agent.sources().some((op) => new URL(op).origin === new URL(uri).origin)) throw new Error(`the delivery's ciphertext is at ${shown(uri)}, not on an operator`);
    const res = await fetch(uri, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`the ciphertext at ${shown(uri)} answered ${res.status}`);
    const ct = new Uint8Array(await res.arrayBuffer());
    if ((await sha256(ct)) !== d.ciphertext.sha256) throw new Error("the ciphertext does not match the delivery's signed ciphertext.sha256");
    const key = openEnvelopeKey(mine, this.address, new Uint8Array(Buffer.from(this.#saved.encryptionSecretKey, 'base64url')));
    const aes = await crypto.subtle.importKey('raw', new Uint8Array(key), 'AES-GCM', false, ['decrypt']);
    const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ct.slice(0, 12) }, aes, ct.slice(12)));
    if ((await sha256(plain)) !== d.plaintextSha256) throw new Error("the work does not match the delivery's signed plaintextSha256");
    return new TextDecoder('utf-8', { fatal: true }).decode(plain);
  }

  async record(operators: string[] = this.#operators): Promise<DealRecord> {
    const id = this.#saved.commitmentId;
    if (!id) throw new Error('this key serves no deal yet: quote or checkOffer binds one');
    const { agent } = await this.#connect();
    return dealRecord(id, { operators, party: 'buyer', encryptionSecretKey: this.#saved.encryptionSecretKey, readToken: (api) => agent.readToken(id, api) });
  }
}

export function sellerOf(fromEnv: string | undefined, fromTerms: unknown): string | undefined {
  for (const [name, a] of [['CROW_SELLER', fromEnv], ["the terms file's seller", fromTerms]] as const) {
    if (a !== undefined && !isAddressText(a)) throw new Error(`${name} is not an address: 0x and 40 hex characters, with a valid checksum if in mixed case`);
  }
  const env = fromEnv?.toLowerCase(), terms = typeof fromTerms === 'string' ? fromTerms.toLowerCase() : undefined;
  if (env !== undefined && terms !== undefined && env !== terms) throw new Error(`CROW_SELLER is ${env} and the terms file's seller is ${terms}: name one seller`);
  return env ?? terms;
}

export async function openDeals(store: string, options: Options = {}, finished: (commitmentId: Hex, outcome: Outcome) => boolean = () => true): Promise<BuyerSigner[]> {
  const open: BuyerSigner[] = [];
  sweep(store);
  for (const name of readdirSync(store).filter((f) => /^0x[0-9a-f]{40}\.json$/.test(f)).sort()) {
    const saved = JSON.parse(readFileSync(join(store, name), 'utf8')) as Saved;
    if (!saved.commitmentId || !canFinish(saved)) continue;
    const outcome = readWatched(store, saved.address, saved.commitmentId).outcome;
    if (!outcome || !finished(saved.commitmentId, outcome)) open.push(new BuyerSigner(store, saved, options));
  }
  return open;
}

export async function makeKeys(store: string, options: KeyOptions = {}): Promise<BuyerSigner> {
  const { paymentAddress, seller, ...rest } = options;
  if (paymentAddress !== undefined && !isAddressText(paymentAddress)) throw new Error('paymentAddress must be an address: 0x and 40 hex characters, with a valid checksum if in mixed case');
  if (seller !== undefined && !isAddressText(seller)) throw new Error("seller must be the seller's address: 0x and 40 hex characters, with a valid checksum if in mixed case");
  const privateKey = generatePrivateKey();
  const address = privateKeyToAccount(privateKey).address.toLowerCase();
  const paying = paymentAddress?.toLowerCase();
  const saved: Saved = { version: 1, address, privateKey, encryptionSecretKey: Buffer.from(nacl.randomBytes(32)).toString('base64url'), createdAt: new Date().toISOString(), ...(paying && paying !== address ? { paymentAddress: paying } : {}), ...(seller !== undefined ? { seller: seller.toLowerCase() } : {}) };
  updateKeys(store, address, () => {}, saved);
  return new BuyerSigner(store, saved, rest);
}

export async function loadKeys(store: string, commitmentIdOrAddress: string, options: Options = {}): Promise<BuyerSigner> {
  const want = commitmentIdOrAddress.toLowerCase();
  sweep(store);
  for (const name of readdirSync(store).filter((f) => /^0x[0-9a-f]{40}\.json$/.test(f))) {
    const saved = JSON.parse(readFileSync(join(store, name), 'utf8')) as Saved;
    if (saved.commitmentId === want || saved.address === want) return new BuyerSigner(store, saved, options);
  }
  throw new Error(`no key in ${store} for ${want}`);
}
