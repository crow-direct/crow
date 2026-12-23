import { told } from './voice.ts';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { concat, isAddressEqual, keccak256, recoverMessageAddress, recoverTypedDataAddress, stringToHex, type Hex } from 'viem';
import { generatePrivateKey, toAccount } from 'viem/accounts';
import { holdUntil, preflightDelivery } from '@holdback/judgment';
import { refusedBy, stateName, takeIn, wordsIn } from './answers.ts';
import { plain, quotedWords } from './plain.ts';
import { Agent } from './agent.ts';
import { convertReport, parseReportMapping, ReportNotConverted, type ReportMapping } from './report-converter.ts';
import { DELIVERY_CAP_BYTES, FilesNotAdded, isRedirect, QuoteBusy, QuoteFailed, QuoteRefused, sellerApiClient, startNotMade, WrongScope, WrongWorkspace, type SellerApi, type SellerApiConfig, type Values } from './seller-adapter-api.ts';
import { UNPINNED_HINT } from './release.ts';
import { reasonLine, reasonOf, type RefusalDetail, type RefusalReason } from './seller-refusal.ts';
import { refusedChecks, refusedText } from './refused-checks.ts';
import { cardOf, DECLINES_PER_DAY, INBOX_PAGE, INBOX_QUOTE_ATTEMPTS, InboxReader, inboxConfigFrom, inboxRetry, intakeKeys, priceFor, NOTE_DAYS, NOTES_KEPT, NOTES_PER_DAY, NOTES_PER_SENDER, readRow, sendDecline, sendNote, type InboxConfig, type Note, type Posted } from './seller-inbox.ts';
import { holdbackDomain } from '@holdback/core';
import { checkServedSettlement, commitmentIdOf, deliveryHashOf, domainKey, freshNonce, isAddressText, jcs, jcsHash, knownPins, LEVELS, moneyAddressWarnings, operatorFeeOf, publicOfferTerms, receiptSigner, servedDomain, typedDataFile, typedOf, verifyPrepared } from './verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export type ScopeRule =
  | { type: 'string'; pattern: string }
  | { type: 'strings'; pattern: string; min: number; max: number }
  | { type: 'integer'; min: number; max: number };

export type OptionRule = ScopeRule | { type: 'boolean' };

export type Condition = { field: string; equals: string | number | boolean } | { field: string; atLeast?: number; atMost?: number };

export interface TermsRule {
  when: Condition[];
  refuse?: string;
  timing?: Partial<SellerAdapterConfig['timing']>;
  dropChecks?: string[];
  checks?: J[];
  describe?: string;
  rubric?: boolean;
}

export interface QuoteLimit {
  requests: number;
  windowSec: number;
}

export interface SellerAdapterConfig {
  port: number;
  quoteAuth?: { kind: 'bearer'; env: string };
  quoteRateLimit?: { overall?: QuoteLimit };
  sellerApi: SellerApiConfig;
  template: string;
  reportMapping?: string;
  reportSalt?: boolean;
  alerts?: { callback?: string; secretEnv?: string; timeoutMs?: number };
  redelivery?: { refetchEverySec?: number; readyAuth?: { kind: 'bearer'; env: string } };
  shareDelivery?: 'held-reject' | 'delivered' | 'never';
  inbox?: InboxConfig;
  scope: Record<string, ScopeRule>;
  options?: Record<string, OptionRule>;
  termsRules?: TermsRule[];
  payoutAddress?: string;
  clubId?: string;
  adjudicators?: { primary: string; fallback: string; appeal: string };
  mandate?: { fromFaucet?: boolean; renewBeforeSec?: number };
  signingKey?: 'standing' | 'per-deal';
  disclosure?: 'as-asked' | 'public';
  timing: { offerExpiresInSec: number; fundWithinSec: number; deliverWithinSec: number; judgeWithinSec: number; fallbackWithinSec: number; appealWindowSec: number; appealDecideSec: number };
  rubricTiming?: Partial<SellerAdapterConfig['timing']>;
  journal: string;
  events?: string;
  pollMs: number;
  mode?: 'guided-pilot' | 'unattended';
  samples?: { good: string; bad: string };
  probe?: { scope: J; options?: J };
  log?: (line: string) => void;
}

export const DEFAULTS: Omit<SellerAdapterConfig, 'template'> = {
  port: 8791,
  sellerApi: {
    quote: 'http://127.0.0.1:8790/quote',
    start: 'http://127.0.0.1:8790/jobs',
    result: 'http://127.0.0.1:8790/jobs/{jobId}/result',
  },
  scope: {
    commit: { type: 'string', pattern: '^[0-9a-f]{40}$' },
    files: { type: 'strings', pattern: '^[A-Za-z0-9_./-]{1,200}$', min: 1, max: 50 },
    lines: { type: 'integer', min: 1, max: 10_000_000 },
  },
  options: { proofPerFinding: { type: 'boolean' }, panel: { type: 'boolean' } },
  termsRules: [
    { when: [{ field: 'scope.lines', atLeast: 20_000 }], timing: { deliverWithinSec: 1_209_600 } },
    {
      when: [{ field: 'options.proofPerFinding', equals: true }],
      checks: [{ id: 'proof-all', type: 'json_schema', required: true, schema: { type: 'object', required: ['findings'], properties: { findings: { type: 'array', items: { type: 'object', required: ['pocFiles'] } } } } }],
      describe: 'Every finding, whatever its severity, carries the proof-of-concept files that show it.',
    },
    { when: [{ field: 'options.panel', equals: true }], rubric: true },
  ],
  timing: { offerExpiresInSec: 900, fundWithinSec: 1800, deliverWithinSec: 604_800, judgeWithinSec: 120, fallbackWithinSec: 120, appealWindowSec: 0, appealDecideSec: 300 },
  rubricTiming: { judgeWithinSec: 87_000, appealDecideSec: 87_000 },
  journal: 'seller-adapter.journal.json',
  pollMs: 5000,
  redelivery: { refetchEverySec: 600 },
};

export const FILE_KEYS = ['port', 'sellerApi', 'template', 'reportMapping', 'reportSalt', 'scope', 'options', 'termsRules', 'payoutAddress', 'clubId', 'adjudicators', 'mandate', 'signingKey', 'disclosure', 'events', 'timing', 'rubricTiming', 'journal', 'pollMs', 'quoteAuth', 'quoteRateLimit', 'alerts', 'redelivery', 'shareDelivery', 'inbox', 'mode', 'samples', 'probe'];
const REMOVED: Array<[string, (c: J) => boolean, string]> = [
  ['stream', (c) => c?.stream !== undefined, 'the adapter learns of a funded hold by polling every pollMs; remove the field'],
  ['host', (c) => c?.host !== undefined, 'the adapter listens on 127.0.0.1 only, behind your proxy; remove the field'],
  ['trustProxy', (c) => c?.trustProxy !== undefined, 'it served quoteRateLimit.perClient, which is gone too; remove the field'],
  ['quoteRateLimit.perClient', (c) => c?.quoteRateLimit?.perClient !== undefined, 'limit per client in your proxy, and keep quoteRateLimit.overall and quoteAuth here'],
];
export function removedError(where: string, c: J): string | null {
  const hit = REMOVED.find(([, set]) => set(c));
  return hit ? `${where}: ${hit[0]} was removed (T-331): ${hit[2]}` : null;
}
const httpAddress = (v: J): boolean => {
  try {
    const u = new URL(v);
    return typeof v === 'string' && (u.protocol === 'http:' || u.protocol === 'https:');
  } catch {
    return false;
  }
};
const wholeAtLeast = (v: J, min: number) => Number.isSafeInteger(v) && v >= min;

export interface ConfigFiles {
  beside(path: string): string;
  readText(path: string): string;
  shippedTemplate: string;
}

export function configFrom(f: J, file: string, files: ConfigFiles): SellerAdapterConfig {
  if (!isRecord(f)) throw new Error(`${file} must hold one JSON object`);
  const removed = removedError(file, f);
  if (removed) throw new Error(removed);
  for (const k of Object.keys(f)) if (!FILE_KEYS.includes(k)) throw new Error(`${file} has a field the adapter does not take: ${plain(k).slice(0, 60)}`);
  const api = f.sellerApi;
  if (!isRecord(api)) throw new Error(`${file}: sellerApi is required: your API's quote, start and result addresses`);
  for (const k of ['quote', 'start', 'result']) if (!isRecord(api[k]) && !httpAddress(api[k])) throw new Error(`${file}: sellerApi.${k} must be an http or https address, or a call mapping`);
  for (const k of Object.keys(api)) if (!['quote', 'start', 'result', 'baseUrl', 'auth', 'workspace'].includes(k)) throw new Error(`${file}: sellerApi has a field the adapter does not take: ${plain(k).slice(0, 60)}`);
  const beside = (p: J, at: string): string => {
    if (typeof p !== 'string' || p === '') throw new Error(`${file}: ${at} must be a file path`);
    return files.beside(p);
  };
  const own = f.template !== undefined;
  if (own && f.scope === undefined) throw new Error(`${file}: scope is required with your own template: the fields a buyer's scope must have`);
  for (const field of ['timing', 'rubricTiming'] as const) {
    if (f[field] === undefined) continue;
    if (!isRecord(f[field])) throw new Error(`${file}: ${field} must be an object of windows`);
    for (const [k, v] of Object.entries(f[field])) {
      if (!(WINDOWS as readonly string[]).includes(k)) throw new Error(`${file}: ${field} has a window the offer does not take: ${plain(k).slice(0, 60)}`);
      if (!wholeAtLeast(v, 0)) throw new Error(`${file}: ${field}.${k} must be a whole number of seconds, 0 or more`);
    }
  }
  if (f.port !== undefined && !(wholeAtLeast(f.port, 0) && f.port <= 65_535)) throw new Error(`${file}: port must be a whole number from 0 to 65535`);
  if (f.pollMs !== undefined && !wholeAtLeast(f.pollMs, 1)) throw new Error(`${file}: pollMs must be a positive whole number of milliseconds`);
  if (f.journal !== undefined && (typeof f.journal !== 'string' || f.journal === '')) throw new Error(`${file}: journal must be a file path`);
  if (f.events !== undefined && (typeof f.events !== 'string' || f.events === '')) throw new Error(`${file}: events must be a file path`);
  if (f.reportSalt !== undefined && typeof f.reportSalt !== 'boolean') throw new Error(`${file}: reportSalt must be true or false`);
  if (f.signingKey !== undefined && f.signingKey !== 'standing' && f.signingKey !== 'per-deal') throw new Error(`${file}: signingKey must be "standing" or "per-deal"`);
  if (f.disclosure !== undefined && f.disclosure !== 'as-asked' && f.disclosure !== 'public') throw new Error(`${file}: disclosure must be "as-asked" or "public"`);
  if (f.shareDelivery !== undefined && !['held-reject', 'delivered', 'never'].includes(f.shareDelivery)) throw new Error(`${file}: shareDelivery must be "held-reject", "delivered" or "never"`);
  if (f.mode !== undefined && f.mode !== 'guided-pilot' && f.mode !== 'unattended') throw new Error(`${file}: mode must be "guided-pilot" or "unattended"`);
  if (f.samples !== undefined && (!isRecord(f.samples) || Object.keys(f.samples).some((k) => k !== 'good' && k !== 'bad'))) throw new Error(`${file}: samples is {"good": "<file>", "bad": "<file>"}: a report your checks pass and one they fail`);
  if (f.probe !== undefined && (!isRecord(f.probe) || !isRecord(f.probe.scope) || Object.keys(f.probe).some((k) => !['scope', 'options'].includes(k)))) throw new Error(`${file}: probe is {"scope": {...}, "options": {...}}: the order the setup check places once with your API`);
  if (own && Array.isArray(f.termsRules) && f.termsRules.some((r: J) => r?.rubric === true)) {
    let t: J;
    try {
      t = JSON.parse(files.readText(beside(f.template, 'template')));
    } catch {
      t = undefined;
    }
    const i = f.termsRules.findIndex((r: J) => r?.rubric === true);
    if (isRecord(t) && t.optionalRubric === undefined) throw new Error(`${file}: termsRules[${i}].rubric: the template has no optionalRubric for the rule to add`);
  }
  const pass = (k: string) => (f[k] === undefined ? {} : { [k]: f[k] });
  return {
    port: f.port ?? DEFAULTS.port,
    sellerApi: { ...(api.baseUrl === undefined ? {} : { baseUrl: api.baseUrl }), ...(api.auth === undefined ? {} : { auth: api.auth }), ...(api.workspace === undefined ? {} : { workspace: api.workspace }), quote: api.quote, start: api.start, result: api.result },
    template: own ? beside(f.template, 'template') : files.shippedTemplate,
    ...(f.reportMapping === undefined ? {} : { reportMapping: beside(f.reportMapping, 'reportMapping') }),
    ...pass('reportSalt'), ...pass('signingKey'), ...pass('disclosure'), ...pass('shareDelivery'),
    scope: f.scope ?? DEFAULTS.scope,
    ...(own ? { ...pass('options'), ...pass('termsRules') } : { options: f.options ?? DEFAULTS.options, termsRules: f.termsRules ?? DEFAULTS.termsRules }),
    timing: { ...DEFAULTS.timing, ...(f.timing ?? {}) },
    rubricTiming: f.rubricTiming !== undefined ? { ...f.rubricTiming } : Object.fromEntries(Object.entries(DEFAULTS.rubricTiming ?? {}).filter(([k]) => !(isRecord(f.timing) && Object.hasOwn(f.timing, k)))),
    journal: f.journal ?? DEFAULTS.journal,
    ...(f.events === undefined ? {} : { events: f.events }),
    pollMs: f.pollMs ?? DEFAULTS.pollMs,
    redelivery: f.redelivery ?? DEFAULTS.redelivery,
    ...pass('payoutAddress'), ...pass('clubId'), ...pass('adjudicators'), ...pass('mandate'), ...pass('quoteAuth'), ...pass('quoteRateLimit'), ...pass('alerts'),
    ...(f.inbox === undefined ? {} : { inbox: inboxConfigFrom(f.inbox, file, (p) => beside(p, 'inbox.card')) }),
    ...pass('mode'), ...pass('probe'),
    ...(f.samples === undefined ? {} : { samples: { good: beside(f.samples.good, 'samples.good'), bad: beside(f.samples.bad, 'samples.bad') } }),
  } as SellerAdapterConfig;
}

export class SaltNotAdded extends Error {}
export function addSalt(report: Uint8Array, salt: string): Uint8Array {
  let text: string;
  let value: J;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(report);
  } catch {
    throw new SaltNotAdded('the report is not UTF-8 text');
  }
  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new SaltNotAdded('the report is not JSON');
  }
  if (!isRecord(value)) throw new SaltNotAdded('the report is not a JSON object');
  if (Object.hasOwn(value, 'salt')) throw new SaltNotAdded('the report already has a top-level salt');
  const open = text.indexOf('{') + 1;
  const rest = text.slice(open);
  const lead = /^\s*/.exec(rest)![0];
  const field = `"salt": ${JSON.stringify(salt)}`;
  const salted = rest.slice(lead.length).startsWith('}') ? `${text.slice(0, open)}${field}${rest}` : `${text.slice(0, open)}${lead}${field},${rest}`;
  return new TextEncoder().encode(salted);
}

export type Stage = 'offered' | 'starting' | 'start-unknown' | 'started' | 'refused' | 'delivering' | 'delivered' | 'closed';
export interface Deal {
  id: Hex;
  stage: Stage;
  terms: J;
  scope: J;
  options?: J;
  quoteId?: string;
  jobId?: string;
  note?: string;
  refusals?: number;
  salt?: string;
  refusedSha256?: string;
  nextFetchAt?: string | undefined;
  ready?: boolean;
  startAttempts?: number;
  lookingForJob?: boolean | undefined;
  startConfig?: string;
  times?: Partial<Record<Stage | 'jobDone', string>>;
  jobStatus?: string;
  signedDelivery?: { path: string; body: J; ciphertext?: string; sealedTo?: Array<{ address: string; encryptionPublicKey: string }> };
  outcome?: string;
  keepUntil?: string;
  offerPosted?: { path: string; body: J };
  alerted?: string[];
  behindSince?: string | undefined;
  receipts?: { delivery?: J[]; end?: J[] };
  existingJob?: { jobId: string; from?: Hex; at: string };
  jobMovedTo?: Hex;
  reason?: RefusalReason;
  refund?: { path: string; body: J; at: string };
  requestId?: string;
}
export interface InboxEntry {
  at: string;
  outcome: 'offered' | 'countered' | 'ignored' | 'pending' | 'declined' | 'waiting' | 'note' | 'note-sent';
  note?: Note;
  attempts?: number;
  retryAt?: string;
  commitmentId?: string;
  why?: string;
  expiresAt?: string;
  from?: string;
  proposal?: { buyer: string; buyerEncryptionPublicKey: string; buyerPaymentAddress?: string; scope: J; options?: J; price: { token: string; amount: string }; want?: string };
  by?: string;
  catalogue?: { token: string; amount: string };
  price?: { token: string; amount: string };
  sellerReason?: string;
  declineSent?: { id: string; accepted: number; at: string };
}
export interface Journal {
  deals: Record<string, Deal>;
  quotes: Record<string, { bodyHash: string; answer: J }>;
  mandatesSeen?: string[];
  apiCheck?: { startConfig: string; at: string; probeId: string; jobId: string; deliverWithinSec: number; recoverySec: number; receiptSigners: string[] };
  inbox?: Record<string, InboxEntry>;
}

export interface RunningAdapter {
  url: string;
  deals(): Deal[];
  refusals(): PublicRefusal[];
  close(): Promise<void>;
}

export type PriceCause = { code: 'api_refused' | 'api_busy' | 'api_status' | 'api_unreachable' | 'api_answer' | 'token_mismatch' | 'price_unreadable' | 'timing_unreadable' | 'seller_setup'; apiStatus?: number; retryAfterSec?: number };

class Refused extends Error {
  readonly status: number;
  readonly type: string;
  readonly headers: Record<string, string>;
  readonly sellerReason: string | undefined;
  readonly busy: QuoteBusy | undefined;
  readonly priceCause: PriceCause | undefined;
  constructor(status: number, type: string, detail: string, headers: Record<string, string> = {}, sellerReason?: string, busy?: QuoteBusy, cause?: PriceCause) {
    super(detail);
    this.status = status;
    this.type = type;
    this.headers = headers;
    this.sellerReason = sellerReason;
    this.busy = busy;
    this.priceCause = cause;
  }
  body(): { type: string; detail: string; sellerReason?: string; cause?: PriceCause } {
    return { type: this.type, detail: this.message, ...(this.sellerReason === undefined ? {} : { sellerReason: this.sellerReason }), ...(this.priceCause === undefined ? {} : { cause: this.priceCause }) };
  }
}

export function causeWords(c: PriceCause, symbol: string): string {
  if (c.code === 'api_refused') return "the seller's API refused to price it";
  if (c.code === 'api_busy') return `the seller's API is busy; ask again ${c.retryAfterSec === undefined ? 'later' : `in ${c.retryAfterSec} s`}`;
  if (c.code === 'api_status') return `the seller's API answered HTTP ${c.apiStatus}`;
  if (c.code === 'api_unreachable') return "the seller's API did not answer";
  if (c.code === 'api_answer') return "the seller's API sent an answer the seller cannot read";
  if (c.code === 'token_mismatch') return `the seller's API priced in another token than ${plain(symbol).slice(0, 20)}`;
  if (c.code === 'price_unreadable') return "the seller's API sent a price that is not base units";
  if (c.code === 'timing_unreadable') return "the seller's API sent a delivery or validity time that is not whole seconds";
  return "the seller's adapter could not ask its API";
}

function cannotPrice(cause: PriceCause, symbol: string, sellerReason?: string, busy?: QuoteBusy): Refused {
  return new Refused(502, 'seller_api_failed', `the seller could not price this scope: ${causeWords(cause, symbol)}`, {}, sellerReason, busy, cause);
}

function notPriced(e: unknown, log: (line: string) => void, symbol: string): Refused {
  if (e instanceof QuoteRefused) {
    log(`Quote refused by the seller API: "${e.reason}".`);
    return cannotPrice({ code: 'api_refused' }, symbol, e.reason);
  }
  log(`Quote failed: ${plain(told(e))}.`);
  if (e instanceof QuoteBusy) return cannotPrice({ code: 'api_busy', ...(e.retryAfterSec === undefined ? {} : { retryAfterSec: e.retryAfterSec }) }, symbol, undefined, e);
  if (e instanceof QuoteFailed) return cannotPrice({ code: e.fault, ...(e.apiStatus === undefined ? {} : { apiStatus: e.apiStatus }) }, symbol);
  return cannotPrice({ code: 'seller_setup' }, symbol);
}

const BASE_UNITS = /^(0|[1-9][0-9]{0,77})$/;
const WHOLE_PLACEHOLDER = /^\{\{([A-Za-z][A-Za-z0-9]*)(\.length)?\}\}$/;
const BEFORE_HOLD = ['Offered', 'AcceptedByAdjudicator', 'Agreed'];
const MAX_BODY_BYTES = 65_536;
const WINDOWS = ['offerExpiresInSec', 'fundWithinSec', 'deliverWithinSec', 'judgeWithinSec', 'fallbackWithinSec', 'appealWindowSec', 'appealDecideSec'] as const;
const RULE_KEYS = ['when', 'refuse', 'timing', 'dropChecks', 'checks', 'describe', 'rubric'];
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const isRecord = (v: J): boolean => v !== null && typeof v === 'object' && !Array.isArray(v);

function valueError(at: string, v: J, rule: OptionRule): string | null {
  if (rule.type === 'boolean') return typeof v === 'boolean' ? null : `${at} must be true or false`;
  if (rule.type === 'integer') return typeof v === 'number' && Number.isSafeInteger(v) && v >= rule.min && v <= rule.max ? null : `${at} must be a whole number from ${rule.min} to ${rule.max}`;
  if (rule.type === 'string') return typeof v === 'string' && new RegExp(rule.pattern).test(v) ? null : `${at} must be a string matching ${rule.pattern}`;
  const re = new RegExp(rule.pattern);
  const ok = Array.isArray(v) && v.length >= rule.min && v.length <= rule.max && v.every((s) => typeof s === 'string' && re.test(s)) && new Set(v).size === v.length;
  return ok ? null : `${at} must be ${rule.min} to ${rule.max} distinct strings, each matching ${rule.pattern}`;
}

function fieldsError(what: 'scope' | 'options', given: J, rules: Record<string, OptionRule>): string | null {
  if (!isRecord(given)) return `${what} must be an object`;
  for (const k of Object.keys(given)) if (!Object.hasOwn(rules, k)) return `${what} has a field this seller does not take: ${plain(k).slice(0, 60)}`;
  for (const [k, rule] of Object.entries(rules)) {
    if (what === 'options' && given[k] === undefined) continue;
    const wrong = valueError(`${what}.${k}`, given[k], rule);
    if (wrong) return wrong;
  }
  return null;
}

export function fill(node: J, scope: J): J {
  const value = (name: string, length: string | undefined): J => (length ? scope[name].length : scope[name]);
  if (typeof node === 'string') {
    const whole = WHOLE_PLACEHOLDER.exec(node);
    if (whole) return structuredClone(value(whole[1]!, whole[2]));
    return node.replace(ANY_PLACEHOLDER, (m: string, escaped: string, inner: string) => {
      if (escaped) return m.slice(1);
      const shape = /^([A-Za-z][A-Za-z0-9]*)(\.length)?$/.exec(inner);
      if (!shape) return m;
      const v = value(shape[1]!, shape[2]);
      return Array.isArray(v) ? v.join(', ') : String(v);
    });
  }
  if (Array.isArray(node)) return node.map((n) => fill(n, scope));
  if (node && typeof node === 'object') return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, fill(v, scope)]));
  return node;
}

const ANY_PLACEHOLDER = /(\\?)\{\{([^{}]*)\}\}/g;

export function checkPlaceholders(where: string, node: J, scope: Record<string, ScopeRule>, path = ''): void {
  if (typeof node === 'string') {
    for (const [, escaped, inner] of node.matchAll(ANY_PLACEHOLDER)) {
      if (escaped) continue;
      const shape = /^([A-Za-z][A-Za-z0-9]*)(\.length)?$/.exec(inner!);
      const at = path ? ` at ${path}` : '';
      const fields = Object.keys(scope).join(', ');
      if (!shape) throw new Error(`${where}: {{${plain(inner!).slice(0, 60)}}}${at} is not a placeholder the filler can read: a name of letters and digits, with or without .length (scope fields: ${fields})`);
      const [, name, length] = shape;
      const rule = scope[name!];
      if (!rule) throw new Error(`${where}: {{${name}}}${at} is not a field the scope gives (scope fields: ${fields})`);
      if (length && rule.type !== 'strings') throw new Error(`${where}: {{${name}.length}}${at} needs a list, and ${name} is not a list`);
    }
  } else if (Array.isArray(node)) {
    node.forEach((v, i) => checkPlaceholders(where, v, scope, `${path}[${i}]`));
  } else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) checkPlaceholders(where, v, scope, path ? `${path}.${k}` : k);
  }
}

function loadTemplate(c: SellerAdapterConfig, token: { id: string; symbol: string }, readText: (path: string) => string): J {
  const template = JSON.parse(readText(c.template));
  if (!template.deliverable || !Array.isArray(template.checks)) throw new Error(`${c.template} needs "deliverable" and "checks"`);
  checkPlaceholders(c.template, template, c.scope);
  const fee = template.fee;
  if (fee !== undefined && !(isRecord(fee) && typeof fee.amount === 'string' && BASE_UNITS.test(fee.amount) && (fee.token === undefined || typeof fee.token === 'string'))) {
    throw new Error(`${c.template}: fee must be {amount} or {token, amount}, with the amount in base units as a decimal string`);
  }
  if (fee?.token !== undefined && fee.token.toLowerCase() !== token.id.toLowerCase()) {
    throw new Error(`${c.template}: fee names the token ${plain(fee.token).slice(0, 80)}, and these operators settle in ${token.id} (${token.symbol}) only: name that token, or leave the token out to take it from discovery`);
  }
  if (fee !== undefined) template.fee = { token: token.id, amount: fee.amount };
  if (template.rubric !== undefined && !(isRecord(template.rubric) && Array.isArray(template.rubric.criteria))) throw new Error(`${c.template}: rubric must be a rubric, an object with criteria`);
  if (template.optionalRubric !== undefined && !(isRecord(template.optionalRubric) && Array.isArray(template.optionalRubric.criteria) && template.optionalRubric.criteria.length > 0)) throw new Error(`${c.template}: optionalRubric must be a rubric, an object with one or more criteria`);
  return template;
}

const HAS_PLACEHOLDER = /\{\{[^{}]*\}\}/;

function runnableChecks(c: SellerAdapterConfig, template: J): void {
  const lists: Array<[string, J]> = [[`${c.template}: checks`, template.checks], ...(c.termsRules ?? []).map((r, i): [string, J] => [`termsRules[${i}].checks`, r.checks])];
  for (const [where, checks] of lists) {
    const [first] = refusedChecks(checks, (k) => HAS_PLACEHOLDER.test(JSON.stringify(k)));
    if (first) throw new Error(`${where}[${first.at}]: ${refusedText(first)}. The seller offers no terms its own check run refuses: fix the check, then start again`);
  }
}

function checkRules(c: SellerAdapterConfig): void {
  const options = c.options ?? {};
  if (!isRecord(options)) throw new Error('options must be an object of option rules');
  for (const [k, rule] of Object.entries(options)) {
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(k)) throw new Error(`options.${plain(k).slice(0, 60)}: an option's name is letters and digits, starting with a letter`);
    if (!['boolean', 'string', 'strings', 'integer'].includes((rule as J)?.type)) throw new Error(`options.${k}.type must be boolean, string, strings or integer`);
  }
  const rules = c.termsRules ?? [];
  if (!Array.isArray(rules)) throw new Error('termsRules must be a list');
  const whole = (v: J) => Number.isSafeInteger(v) && v >= 0;
  rules.forEach((r: J, i) => {
    const at = `termsRules[${i}]`;
    if (!isRecord(r)) throw new Error(`${at} must be an object`);
    for (const k of Object.keys(r)) if (!RULE_KEYS.includes(k)) throw new Error(`${at} has a field rules do not take: ${plain(k).slice(0, 60)}`);
    if (!Array.isArray(r.when)) throw new Error(`${at}.when must be a list of conditions`);
    r.when.forEach((w: J, j: number) => {
      const where = `${at}.when[${j}]`;
      const m = /^(scope|options)\.([A-Za-z][A-Za-z0-9]*)(\.length)?$/.exec(String(w?.field));
      if (!m) throw new Error(`${where}: field must be scope.<name>, scope.<name>.length or options.<name>`);
      const rule = (m[1] === 'scope' ? c.scope : options)[m[2]!];
      if (!rule) throw new Error(`${where}: ${m[1]}.${m[2]} is not a field of the ${m[1] === 'scope' ? 'scope' : 'option'} rules`);
      if (m[3] && rule.type !== 'strings') throw new Error(`${where}: ${m[1]}.${m[2]} is not a list`);
      const keys = Object.keys(w).filter((k) => k !== 'field');
      const equals = keys.length === 1 && keys[0] === 'equals' && ['string', 'number', 'boolean'].includes(typeof w.equals);
      const range = keys.length > 0 && keys.every((k) => (k === 'atLeast' || k === 'atMost') && Number.isSafeInteger(w[k]));
      if (!equals && !range) throw new Error(`${where} needs equals (a string, number or boolean), or atLeast and atMost (whole numbers)`);
    });
    if (r.refuse !== undefined && typeof r.refuse !== 'string') throw new Error(`${at}.refuse must be text`);
    if (r.describe !== undefined && typeof r.describe !== 'string') throw new Error(`${at}.describe must be text`);
    if (r.rubric !== undefined && typeof r.rubric !== 'boolean') throw new Error(`${at}.rubric must be true or false`);
    if (r.timing !== undefined) {
      if (!isRecord(r.timing)) throw new Error(`${at}.timing must be an object of windows`);
      for (const [k, v] of Object.entries(r.timing)) {
        if (!(WINDOWS as readonly string[]).includes(k)) throw new Error(`${at}.timing has a window the offer does not take: ${plain(k).slice(0, 60)}`);
        if (!whole(v)) throw new Error(`${at}.timing.${k} must be a whole number of seconds, 0 or more`);
      }
    }
    if (r.dropChecks !== undefined && !(Array.isArray(r.dropChecks) && r.dropChecks.every((d: J) => typeof d === 'string'))) throw new Error(`${at}.dropChecks must be a list of check ids`);
    if (r.checks !== undefined) {
      if (!Array.isArray(r.checks)) throw new Error(`${at}.checks must be a list of checks`);
      r.checks.forEach((k: J, j: number) => {
        if (!isRecord(k) || typeof k.id !== 'string' || typeof k.type !== 'string') throw new Error(`${at}.checks[${j}] needs a string id and type`);
      });
    }
    checkPlaceholders(at, { checks: r.checks, describe: r.describe }, c.scope);
  });
}

function holds(w: J, scope: J, options: J): boolean {
  const [, from, name, length] = /^(scope|options)\.([A-Za-z][A-Za-z0-9]*)(\.length)?$/.exec(w.field)!;
  let v = (from === 'scope' ? scope : (options ?? {}))[name!];
  if (v === undefined) return false;
  if (length) v = v.length;
  if ('equals' in w) return v === w.equals;
  return typeof v === 'number' && (w.atLeast === undefined || v >= w.atLeast) && (w.atMost === undefined || v <= w.atMost);
}

const hasCriteria = (rubric: J): boolean => isRecord(rubric) && Array.isArray(rubric.criteria) && rubric.criteria.length > 0;

function termsFor(c: SellerAdapterConfig, template: J, scope: J, options: J, deliverWithinSec: number | undefined): { deliverable: J; checks: J[]; rubric?: J; timing: SellerAdapterConfig['timing'] } {
  const filled = fill(template, scope);
  let checks: J[] = filled.checks;
  const deliverable = { ...filled.deliverable };
  const timing = { ...c.timing };
  const ruled: Partial<SellerAdapterConfig['timing']> = {};
  let rubric: J = filled.rubric;
  for (const r of c.termsRules ?? []) {
    if (!r.when.every((w) => holds(w, scope, options))) continue;
    if (r.refuse !== undefined) throw new Refused(400, 'invalid_request', `${r.when.map((w) => w.field).join(' and ')}: ${r.refuse}`);
    Object.assign(ruled, r.timing);
    if (r.dropChecks) checks = checks.filter((k) => !r.dropChecks!.includes(k.id));
    for (const k of fill(r.checks ?? [], scope)) {
      const at = checks.findIndex((x) => x.id === k.id);
      checks = at < 0 ? [...checks, k] : checks.map((x, i) => (i === at ? k : x));
    }
    if (r.describe) deliverable.description = `${deliverable.description} ${fill(r.describe, scope)}`;
    if (r.rubric !== undefined) rubric = r.rubric ? filled.optionalRubric : undefined;
  }
  if (hasCriteria(rubric)) Object.assign(timing, c.rubricTiming ?? {});
  if (deliverWithinSec !== undefined) timing.deliverWithinSec = deliverWithinSec;
  Object.assign(timing, ruled);
  return { deliverable, checks, ...(rubric === undefined ? {} : { rubric }), timing };
}

function refusalFor(c: SellerAdapterConfig, template: J, scope: J, options: J): void {
  for (const r of c.termsRules ?? []) {
    if (!r.when.every((w) => holds(w, scope, options))) continue;
    const fields = r.when.map((w) => w.field).join(' and ');
    if (r.refuse !== undefined) throw new Refused(400, 'invalid_request', `${fields}: ${r.refuse}`);
    if (r.rubric === true && template.optionalRubric === undefined) throw new Refused(400, 'invalid_request', `${fields || 'this quote'}: this seller's template has no optional rubric to add`);
  }
}

async function bodyOf(req: Request, cap: number): Promise<Uint8Array | null> {
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > cap) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) out.set(c, (at += c.length) - c.length);
  return out;
}

async function readJson(req: Request): Promise<J> {
  const bytes = await bodyOf(req, MAX_BODY_BYTES);
  if (bytes === null) throw new Refused(413, 'invalid_request', `the request is larger than ${MAX_BODY_BYTES} bytes`);
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Refused(400, 'invalid_request', 'the request body is not JSON');
  }
}

function counter(limit: QuoteLimit): (now: number) => number {
  const windowMs = limit.windowSec * 1000;
  let w = { start: -Infinity, count: 0 };
  return (now) => {
    if (now - w.start >= windowMs) w = { start: now, count: 0 };
    if (w.count >= limit.requests) return Math.max(1, Math.ceil((w.start + windowMs - now) / 1000));
    w.count++;
    return 0;
  };
}

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest();

function gate(c: SellerAdapterConfig, env: Readonly<Record<string, string | undefined>>): (req: Request) => Refused | null {
  const limits = c.quoteRateLimit ?? {};
  if (!isRecord(limits)) throw new Error('quoteRateLimit must be an object');
  for (const k of Object.keys(limits)) if (k !== 'overall') throw new Error(`quoteRateLimit has a field the adapter does not take: ${plain(k).slice(0, 60)}`);
  const l = limits.overall;
  if (l && !(Number.isSafeInteger(l.requests) && l.requests > 0 && Number.isSafeInteger(l.windowSec) && l.windowSec > 0)) {
    throw new Error('quoteRateLimit.overall needs requests and windowSec as positive whole numbers');
  }
  let accepted: Buffer[] | null = null;
  if (c.quoteAuth) {
    if (c.quoteAuth.kind !== 'bearer') throw new Error('quoteAuth.kind must be "bearer"');
    const list = (env[c.quoteAuth.env] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (list.length === 0) throw new Error(`set ${c.quoteAuth.env} to one or more quote credentials, comma-separated`);
    accepted = list.map(sha256);
  }
  const overall = limits.overall ? counter(limits.overall) : null;
  const limited = (wait: number) => new Refused(429, 'rate_limited', `too many quote requests; try again in ${wait} s`, { 'retry-after': String(wait) });
  return (req) => {
    if (accepted) {
      const given = /^bearer ([\x21-\x7e]+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
      const digest = given === undefined ? null : sha256(given);
      if (!digest || !accepted.some((a) => timingSafeEqual(a, digest))) {
        return new Refused(401, 'unauthorized', 'this quote route needs Authorization: Bearer <credential>', { 'www-authenticate': 'Bearer realm="quote"' });
      }
    }
    const waitAll = overall?.(Date.now()) ?? 0;
    return waitAll ? limited(waitAll) : null;
  };
}

function bearerOk(req: Request, accepted: Buffer[]): boolean {
  const given = /^bearer ([\x21-\x7e]+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
  const digest = given === undefined ? null : sha256(given);
  return digest !== null && accepted.some((a) => timingSafeEqual(a, digest));
}

function refusalSettings(c: SellerAdapterConfig, env: Readonly<Record<string, string | undefined>>) {
  const a = c.alerts ?? {};
  let callback: string | undefined;
  if (a.callback !== undefined) {
    let url: URL | undefined;
    try {
      url = new URL(a.callback);
    } catch {
    }
    if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) throw new Error('alerts.callback must be an http or https address');
    callback = url.href;
  }
  if (a.timeoutMs !== undefined && !(Number.isSafeInteger(a.timeoutMs) && a.timeoutMs > 0)) throw new Error('alerts.timeoutMs must be a positive whole number of milliseconds');
  let secret: string | undefined;
  if (a.secretEnv !== undefined) {
    secret = env[a.secretEnv];
    if (!secret) throw new Error(`set ${a.secretEnv} to the alert callback's signing secret`);
  }
  const r = c.redelivery ?? {};
  if (r.refetchEverySec !== undefined && !(Number.isSafeInteger(r.refetchEverySec) && r.refetchEverySec >= 0)) throw new Error('redelivery.refetchEverySec must be a whole number of seconds, 0 or more');
  let ready: Buffer[] | null = null;
  if (r.readyAuth) {
    if (r.readyAuth.kind !== 'bearer') throw new Error('redelivery.readyAuth.kind must be "bearer"');
    const list = (env[r.readyAuth.env] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (list.length === 0) throw new Error(`set ${r.readyAuth.env} to one or more ready credentials, comma-separated`);
    ready = list.map(sha256);
  }
  return { callback, secret, timeoutMs: a.timeoutMs ?? 10_000, refetchEverySec: r.refetchEverySec, ready };
}

export type FailedCheck = { checkId: string; required: boolean; outcome: 'fail' | 'open'; detail?: string };
const checkLine = (f: FailedCheck) => `${f.outcome === 'open' ? 'OPEN' : 'FAIL'} ${plain(f.checkId)} (${f.required ? 'required' : 'optional'})${f.detail === undefined ? '' : `: ${plain(f.detail)}`}`;

export interface Refusal {
  refused: true;
  steps: string[];
  sha256: string;
  detail: RefusalDetail;
  why: string;
}

export function resultRefusal(e: unknown): Refusal | undefined {
  const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
  if (e instanceof WrongScope) return { refused: true, steps: [], sha256: hash(`wrong-scope ${e.message}`), detail: { result: 'wrong_scope', scope: e.message, ...(e.field === undefined ? {} : { scopeField: e.field }), checks: [] }, why: `the job's request is not the deal's scope: ${e.message}` };
  if (e instanceof FilesNotAdded) return { refused: true, steps: [], sha256: hash(`files-not-added ${e.message}`), detail: { result: 'files_not_added', files: e.message, checks: [] }, why: `its artifacts could not be added: ${e.message}` };
  if (e instanceof WrongWorkspace) return { refused: true, steps: [], sha256: hash(`wrong-workspace ${e.message}`), detail: { result: 'wrong_workspace', workspace: e.message, checks: [] }, why: `the job did not run in the pinned workspace: ${e.message}` };
  return undefined;
}

export interface Deliverable {
  refused: false;
  bytes: Uint8Array;
  pre: ReturnType<typeof preflightDelivery>;
  failed: FailedCheck[];
  steps: string[];
}

export async function checkResult(api: Pick<SellerApi, 'withFiles'>, result: Uint8Array, values: Values, o: { reportMapping?: ReportMapping | undefined; salt?: string | undefined; terms: J }): Promise<Deliverable | Refusal> {
  const resultSha256 = createHash('sha256').update(result).digest('hex');
  const steps: string[] = [];
  let bytes = result;
  try {
    bytes = await api.withFiles(result, values);
    if (bytes !== result) steps.push(`added the result's files: ${result.length} bytes to ${bytes.length} bytes`);
  } catch (e) {
    if (!(e instanceof FilesNotAdded)) throw e;
    return { refused: true, steps, sha256: resultSha256, detail: { result: 'files_not_added', files: e.message, checks: [] }, why: `its files could not be added: ${e.message}` };
  }
  if (o.reportMapping) {
    try {
      const before = bytes;
      bytes = convertReport(o.reportMapping, before);
      steps.push(`converted the result with the report mapping: ${before.length} bytes to ${bytes.length} bytes`);
    } catch (e) {
      if (!(e instanceof ReportNotConverted)) throw e;
      return { refused: true, steps, sha256: resultSha256, detail: { result: 'not_converted', conversion: e.message, conversionField: e.safeField, conversionSafe: e.safe, checks: [] }, why: `the report mapping cannot convert it: ${e.message}` };
    }
  }
  if (o.salt !== undefined) {
    try {
      const before = bytes.length;
      bytes = addSalt(bytes, o.salt);
      steps.push(`added the report's salt: ${before} bytes to ${bytes.length} bytes`);
    } catch (e) {
      if (!(e instanceof SaltNotAdded)) throw e;
      return { refused: true, steps, sha256: resultSha256, detail: { result: 'not_salted', salt: e.message, checks: [] }, why: `the salt cannot be added: ${e.message}` };
    }
  }
  const format = o.terms.deliverable.format;
  const pre = preflightDelivery({ plaintext: bytes, mime: format, format, acceptance: o.terms.acceptance });
  const open = new Set(pre.inconclusive);
  const failed: FailedCheck[] = pre.deterministic
    .filter((x) => !x.passed || open.has(x.checkId))
    .map((x) => ({ checkId: x.checkId, required: x.required, outcome: open.has(x.checkId) ? 'open' : 'fail', ...(x.detail === undefined ? {} : { detail: x.detail }) }));
  if (pre.result !== 'accept' && pre.result !== 'panel') {
    const why = pre.result === 'reject' ? 'the adjudicator would reject it and refund the buyer' : 'a check cannot be decided, so the deal would escalate';
    return { refused: true, steps, sha256: resultSha256, detail: { result: pre.result, plaintextSha256: pre.plaintextSha256, bytes: pre.bytes, ...(pre.refused ? { refused: { code: pre.refused.code, detail: pre.refused.detail } } : {}), checks: failed }, why };
  }
  return { refused: false, bytes, pre, failed, steps };
}

export function acceptanceFor(c: SellerAdapterConfig, template: J, scope: J, options: J): { deliverable: J; acceptance: J } {
  const built = termsFor(c, template, scope, options, undefined);
  const panel = Array.isArray(built.rubric?.criteria) && built.rubric.criteria.length > 0;
  return { deliverable: built.deliverable, acceptance: { deterministicChecks: built.checks ?? [], rubric: panel ? built.rubric : { criteria: [], passThreshold: 0 } } };
}

export interface Discovered {
  clubId: string | null;
  adjudicators: { primary: string | null; fallback: string | null; appeal: string | null };
  faucet: boolean;
}

const SECP256K1_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
export function derivedKey(key: Hex, label: string, nonce?: Hex): Hex {
  const k = keccak256(concat([key, stringToHex(label), ...(nonce === undefined ? [] : [nonce])]));
  const n = BigInt(k);
  if (n === 0n || n >= SECP256K1_ORDER) throw new Error(`the key derived for ${label} is not a valid secp256k1 key; draw another nonce`);
  return k;
}
export const dealKeyOf = (key: Hex, nonce: Hex): Hex => derivedKey(key, 'crow.seller-adapter.deal-key/1', nonce);
export const termsKeyOf = (key: Hex): Uint8Array => new Uint8Array(Buffer.from(derivedKey(key, 'crow.seller-adapter.terms-key/1').slice(2), 'hex'));
export const holdingKeyOf = (key: Hex): Hex => derivedKey(key, 'crow.seller-adapter.faucet-holding/1');
export function signerFor(key: Hex, operators: string[], pin: ReturnType<typeof knownPins>[number], terms: J): Agent {
  const seller = String(terms?.seller ?? '').toLowerCase();
  const standing = new Agent(operators, key, termsKeyOf(key), pin.domain, pin.chain);
  if (seller === standing.address) return standing;
  const nonce = terms?.nonce;
  if (typeof nonce === 'string' && /^0x[0-9a-fA-F]{64}$/.test(nonce)) {
    const deal = new Agent(operators, dealKeyOf(key, nonce as Hex), termsKeyOf(key), pin.domain, pin.chain);
    if (seller === deal.address) return deal;
  }
  throw new Error(`the terms name the seller ${plain(seller).slice(0, 60)}, which is neither HOLDBACK_KEY's address nor the deal key their nonce derives from it`);
}

export async function pinnedSeller(operators: string[], key: string | undefined): Promise<{ seller: Agent; pin: ReturnType<typeof knownPins>[number]; discovered: Discovered }> {
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('set HOLDBACK_KEY to the seller\'s signing key (0x and 64 hex characters)');
  const reader = new Agent(operators, key as Hex, new Uint8Array(32));
  reader.sources();
  const role = (x: J, r: string) => {
    const a = Array.isArray(x?.demo?.adjudicators) ? x.demo.adjudicators.find((d: J) => d?.role === r)?.address : undefined;
    return typeof a === 'string' ? a : null;
  };
  const served = await reader.trusted('/.well-known/holdback.json', (x) => ({
    domain: x?.domain ?? null,
    settlement: x?.settlement ?? null,
    clubId: typeof x?.demo?.clubId === 'string' ? x.demo.clubId : null,
    adjudicators: { primary: role(x, 'primary'), fallback: role(x, 'fallback'), appeal: role(x, 'appeal') },
    faucet: x?.demo?.faucet?.path === '/v1/faucet',
  }));
  const pins = knownPins();
  const pin = pins.find((p) => domainKey(p.domain) === domainKey(served.domain));
  if (!pin) throw new Error(`the operators serve ${servedDomain(served.domain, pins)}, not one pinned in verify.ts (${pins.map((p) => jcs(p.domain)).join(' or ')}). ${UNPINNED_HINT}`);
  checkServedSettlement(pin, served.settlement);
  return { seller: new Agent(operators, key as Hex, termsKeyOf(key as Hex), pin.domain, pin.chain), pin, discovered: { clubId: served.clubId, adjudicators: served.adjudicators, faucet: served.faucet } };
}

export interface RemoteSigner {
  address: string;
  sign(request: { kind: 'offer'; terms: J } | { kind: 'delivery'; terms: J; file: J; plaintext: string }): Promise<Hex>;
}

export interface AdapterIO {
  readText(path: string): string;
  shippedTemplate?: string;
  loadJournal(): Journal | undefined | Promise<Journal | undefined>;
  saveJournal(journal: Journal): void;
  appendEvent?(line: string): void;
  journalPath?: string;
  signer?: RemoteSigner;
  maxRecordBytes?: number;
}

const nothingSigned = (address: string) =>
  toAccount({
    address: address as Hex,
    signMessage: async () => Promise.reject(new Error('this adapter signs nothing itself: its signer holds the key')),
    signTransaction: async () => Promise.reject(new Error('this adapter signs nothing itself: its signer holds the key')),
    signTypedData: async () => Promise.reject(new Error('this adapter signs nothing itself: its signer holds the key')),
  });
const base64 = (b: Uint8Array) => {
  let out = '';
  for (let i = 0; i < b.length; i += 0x8000) out += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(out);
};

export interface SellerAdapterCore {
  handle(request: Request, path?: string): Promise<Response>;
  wake(): void;
  idle(): Promise<void>;
  hasOpen(): boolean;
  deals(): Deal[];
  refusals(): PublicRefusal[];
  announce(where: string): void;
  close(): Promise<void>;
  pollMs: number;
  address: string;
  perDealKeys: boolean;
  chainId: number;
  card?: J;
  inboxToken?(api: string): Promise<string>;
}

export type PublicRefusal = RefusalReason & { refusals: number; since?: string };
const publicRefusal = (d: Deal, withTime: boolean): PublicRefusal | undefined =>
  d.stage !== 'refused' || d.reason === undefined ? undefined : { ...d.reason, refusals: d.refusals ?? 0, ...(withTime && d.times?.refused !== undefined ? { since: d.times.refused } : {}) };

function readMapping(file: string, readText: (path: string) => string): ReportMapping {
  let value: unknown;
  try {
    value = JSON.parse(readText(file));
  } catch (e) {
    throw new Error(e instanceof SyntaxError ? `${file} is not JSON` : `${file} cannot be read: ${(e as Error).message}`);
  }
  try {
    return parseReportMapping(value);
  } catch (e) {
    throw new Error(`${file}: ${(e as Error).message}`);
  }
}

export const SHELL_VARIABLES: readonly string[] = ['HOLDBACK_KEY', 'HOLDBACK_OPERATORS', 'HOLDBACK_DEPLOYMENT'];
const SHELL_MEANING: Record<string, string> = { HOLDBACK_KEY: "the seller's signing key", HOLDBACK_OPERATORS: "the operators' addresses", HOLDBACK_DEPLOYMENT: 'the settlement deployment the adapter pins' };

const OPEN_STAGES: readonly Stage[] = ['offered', 'starting', 'start-unknown', 'started', 'refused', 'delivering'];
const watched = (d: Deal): boolean => OPEN_STAGES.includes(d.stage) || (d.stage === 'delivered' && (d.outcome === undefined || d.signedDelivery?.ciphertext !== undefined));
const ENDED: readonly string[] = ['Released', 'Refunded', 'Settled', 'Expired'];
export const RECORD_LIMIT_BYTES = 2_000_000;
const RECOVERY_SEC = 2700;
const BEHIND_POLLS = 120;
const KEEP_AFTER_END_MS = 86_400_000;
const SLOW_POLLS = 12;
const LATE_JOB_SHARE = 4;
const SLOWEST_MS = 3_600_000;
const QUIET_REPOSTS = 3;
const unbase64 = (text: string): Uint8Array => Uint8Array.from(atob(text), (ch) => ch.charCodeAt(0));

export async function createSellerAdapter(c: SellerAdapterConfig, env: Readonly<Record<string, string | undefined>>, io: AdapterIO): Promise<SellerAdapterCore> {
  const removed = removedError('the configuration', c);
  if (removed) throw new Error(removed);
  const blocks: Array<[string, J, string[]]> = [
    ['adjudicators', c.adjudicators, ['primary', 'fallback', 'appeal']],
    ['mandate', c.mandate, ['fromFaucet', 'renewBeforeSec']],
    ['quoteAuth', c.quoteAuth, ['kind', 'env']],
    ['alerts', c.alerts, ['callback', 'secretEnv', 'timeoutMs']],
    ['redelivery', c.redelivery, ['refetchEverySec', 'readyAuth']],
    ['redelivery.readyAuth', c.redelivery?.readyAuth, ['kind', 'env']],
  ];
  for (const [at, block, keys] of blocks) {
    if (block === undefined) continue;
    if (!isRecord(block)) throw new Error(`${at} must be an object`);
    for (const k of Object.keys(block)) if (!keys.includes(k)) throw new Error(`${at} has a field the adapter does not take: ${plain(k).slice(0, 60)}`);
  }
  const credentialVars: Array<[string, unknown]> = [
    ['sellerApi.auth.env', isRecord(c.sellerApi) && isRecord(c.sellerApi.auth) ? (c.sellerApi.auth as { env?: unknown }).env : undefined],
    ['quoteAuth.env', isRecord(c.quoteAuth) ? (c.quoteAuth as { env?: unknown }).env : undefined],
    ['alerts.secretEnv', isRecord(c.alerts) ? (c.alerts as { secretEnv?: unknown }).secretEnv : undefined],
    ['redelivery.readyAuth.env', isRecord(c.redelivery) && isRecord(c.redelivery!.readyAuth) ? (c.redelivery!.readyAuth as { env?: unknown }).env : undefined],
    ['inbox.approveAuth.env', isRecord(c.inbox) && isRecord(c.inbox!.approveAuth) ? (c.inbox!.approveAuth as { env?: unknown }).env : undefined],
  ];
  const seenVar = new Map<string, string>();
  for (const [at, name] of credentialVars) {
    if (name === undefined) continue;
    if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`${at} must name an environment variable: letters, digits and underscores`);
    const shell = SHELL_VARIABLES.find((v) => v.toUpperCase() === name.toUpperCase());
    if (shell) throw new Error(`${at} names ${name}, which holds ${SHELL_MEANING[shell]}: name a variable of its own`);
    const other = seenVar.get(name.toUpperCase());
    if (other) throw new Error(`${at} and ${other} both name ${name}: each credential needs a variable of its own, so one secret never reaches two audiences`);
    seenVar.set(name.toUpperCase(), at);
  }
  const startConfig = createHash('sha256').update(jcs({ baseUrl: isRecord(c.sellerApi) ? (c.sellerApi.baseUrl ?? null) : null, start: isRecord(c.sellerApi) ? (c.sellerApi.start ?? null) : null, workspace: isRecord(c.sellerApi) ? (c.sellerApi.workspace ?? null) : null }), 'utf8').digest('hex');
  const sellerApi = sellerApiClient(c.sellerApi, env, { scope: Object.keys(c.scope ?? {}), options: Object.keys(isRecord(c.options) ? c.options! : {}) });
  const resultCall: J = isRecord(c.sellerApi) ? c.sellerApi.result : undefined;
  const mergeMax: unknown = isRecord(resultCall) && isRecord(resultCall.merge) ? resultCall.merge.maxBytes : undefined;
  if (typeof mergeMax === 'number' && mergeMax > DELIVERY_CAP_BYTES && c.reportMapping === undefined) throw new Error(`sellerApi.result.merge.maxBytes above the delivery cap of ${DELIVERY_CAP_BYTES} needs a reportMapping, which trims the result before the checks; without one, the result is delivered as merged`);
  const mode = c.mode ?? 'guided-pilot';
  const samples = c.samples === undefined ? undefined : { good: io.readText(c.samples.good), bad: io.readText(c.samples.bad) };
  if (mode === 'unattended') {
    const missing = [
      samples === undefined ? 'samples: a known-good and a known-bad report' : null,
      c.probe === undefined ? 'probe: the order the setup check places once with your API' : null,
      !sellerApi.startRepeatable && !sellerApi.findsJob ? `a start the adapter can repeat safely (sellerApi.start.idempotencyHeader) or find by the deal's ID (sellerApi.start.find); this one ${sellerApi.startOneShotBecause}` : null,
    ].filter((x): x is string => x !== null);
    if (missing.length) throw new Error(`mode "unattended" needs ${missing.join('; ')}. Without them use mode "guided-pilot": a person watches, and names a job whose start answer was lost with POST /deals/<commitmentId>/job, the guided-pilot fallback`);
  }
  const admit = gate(c, env);
  const refusal = refusalSettings(c, env);
  const valuesOf = (name: unknown, list: boolean): string[] => (typeof name === 'string' ? (list ? (env[name] ?? '').split(',').map((v) => v.trim()) : [env[name] ?? '']).filter(Boolean) : []);
  const held = new Map<string, string>();
  const holders: Array<[string, string[]]> = [
    ['HOLDBACK_KEY', valuesOf('HOLDBACK_KEY', false).map((v) => v.toLowerCase())],
    ...credentialVars.map(([at, name]) => [at, valuesOf(name, at === 'quoteAuth.env' || at === 'redelivery.readyAuth.env' || at === 'inbox.approveAuth.env')] as [string, string[]]),
  ];
  for (const [at, values] of holders) {
    for (const v of values) {
      const digest = sha256(v).toString('hex');
      const other = held.get(digest);
      if (other && other !== at) throw new Error(`${at} and ${other} hold the same value: each credential needs a value of its own`);
      held.set(digest, at);
    }
  }
  const m = c.mandate ?? {};
  if (!isRecord(m) || (m.fromFaucet !== undefined && typeof m.fromFaucet !== 'boolean')) throw new Error('mandate.fromFaucet must be true or false');
  if (m.renewBeforeSec !== undefined && !wholeAtLeast(m.renewBeforeSec, 0)) throw new Error('mandate.renewBeforeSec must be a whole number of seconds, 0 or more');
  const operators = (env['HOLDBACK_OPERATORS'] ?? '').split(',').filter(Boolean);
  const remote = io.signer;
  if (remote) {
    if (!isAddressText(remote.address)) throw new Error('the signer serves no selling address');
    if (env['HOLDBACK_KEY']) throw new Error('with a signer the adapter holds no key: unset HOLDBACK_KEY');
    if (c.signingKey === 'per-deal') throw new Error('signingKey "per-deal" derives each deal key from HOLDBACK_KEY; with a signer, its selling key signs every deal: leave signingKey out');
  }
  const { seller, pin, discovered } = await pinnedSeller(operators, remote ? generatePrivateKey() : env['HOLDBACK_KEY']);
  if (remote) Object.defineProperty(seller, 'account', { value: nothingSigned(remote.address.toLowerCase()), writable: false });
  const token = pin.token;
  if (c.payoutAddress !== undefined && !isAddressText(c.payoutAddress)) throw new Error('payoutAddress must be an address: 0x and 40 hex characters, with a valid checksum if in mixed case');
  const payout = (c.payoutAddress ?? seller.address).toLowerCase();

  const clubId = c.clubId ?? discovered.clubId;
  if (typeof clubId !== 'string' || clubId === '') throw new Error('name clubId in the configuration: these operators\' discovery names no demo club');
  const named = c.adjudicators ?? discovered.adjudicators;
  if (!isRecord(named)) throw new Error('adjudicators must name primary, fallback and appeal');
  for (const r of ['primary', 'fallback', 'appeal'] as const) {
    const a = named[r];
    if (a === null && !c.adjudicators) throw new Error(`name adjudicators in the configuration: these operators' discovery names no ${r} adjudicator`);
    if (typeof a !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(a)) throw new Error(`adjudicators.${r} must be an address: 0x and 40 hex characters`);
    if (a.toLowerCase() === ZERO_ADDRESS) throw new Error(`adjudicators.${r} is the zero address: name your ${r} adjudicator, or leave adjudicators out to take the ones discovery names`);
  }
  const adjudicators = { primary: named.primary!, fallback: named.fallback!, appeal: named.appeal! };
  const fromDiscovery = { club: c.clubId === undefined, adjudicators: c.adjudicators === undefined };
  checkRules(c);
  const template = loadTemplate(c, token, io.readText);
  runnableChecks(c, template);
  const defaults = JSON.stringify({
    version: 1, deliverable: template.deliverable, checks: template.checks, ...(template.rubric === undefined ? {} : { rubric: template.rubric }),
    ...(template.optionalRubric === undefined ? {} : { optionalRubric: template.optionalRubric }),
    timing: hasCriteria(template.rubric) ? { ...c.timing, ...(c.rubricTiming ?? {}) } : c.timing, ...(c.rubricTiming && Object.keys(c.rubricTiming).length ? { rubricTiming: c.rubricTiming } : {}),
    ...(template.fee === undefined ? {} : { fee: template.fee }), scope: c.scope, options: c.options ?? {},
  });
  const reportMapping = c.reportMapping === undefined ? undefined : readMapping(c.reportMapping, io.readText);
  const salting = c.reportSalt ?? io.shippedTemplate === c.template;
  if (salting && template.deliverable?.format !== 'application/json') {
    throw new Error(`reportSalt adds a field to a JSON report, and the template's deliverable is ${plain(String(template.deliverable?.format)).slice(0, 60)}: set reportSalt to false`);
  }
  const log = (line: string) => (c.log ?? console.log)(`${new Date().toISOString()} ${line}`);
  const journal: Journal = (await io.loadJournal()) ?? { deals: {}, quotes: {} };
  if (remote) {
    const foreign = Object.values(journal.deals).filter((d) => OPEN_STAGES.includes(d.stage) && String(d.terms?.seller).toLowerCase() !== remote.address.toLowerCase());
    if (foreign.length) throw new Error(`the journal holds ${foreign.length} open deals another key offered (${foreign[0]!.id} first): finish them with that key before the signer signs`);
  }
  const save = () => io.saveJournal(journal);
  const attaching = new Set<string>();
  const advancing = new Set<string>();
  const refunding = new Map<string, Promise<{ status: number; body: J }>>();
  let eventsBroken = false;
  const emit = (type: string, fields: Record<string, unknown>) => {
    if (!io.appendEvent) return;
    try {
      io.appendEvent(`${JSON.stringify({ schema: 'crow.seller-adapter.event/1', at: new Date().toISOString(), type, ...fields })}\n`);
    } catch (e) {
      if (!eventsBroken) log(`Events: cannot write ${plain(String(c.events ?? 'the event log'))} (${plain(told(e))}); the adapter goes on without them.`);
      eventsBroken = true;
    }
  };
  const secBetween = (from: string | undefined, to: string) => (from === undefined ? null : Math.round((Date.parse(to) - Date.parse(from)) / 1000));
  const record = (deal: Deal, change: Partial<Deal>) => {
    const from = deal.stage;
    Object.assign(deal, change);
    const now = new Date().toISOString();
    const moved = change.stage !== undefined && change.stage !== from;
    if (moved) deal.times = { ...deal.times, [deal.stage]: deal.times?.[deal.stage] ?? now };
    save();
    log(`${deal.id} is ${deal.stage}${deal.note ? `: ${plain(deal.note)}` : ''}.`);
    if (moved) emit('deal.stage', { commitmentId: deal.id, stage: deal.stage, from, secSinceOffered: secBetween(deal.times?.offered, now), secSincePrevious: secBetween(deal.times?.[from], now), ...(deal.stage === 'started' ? { startAttempts: deal.startAttempts ?? null } : {}), ...(deal.stage === 'refused' || deal.stage === 'delivered' || deal.stage === 'closed' ? { refusals: deal.refusals ?? 0 } : {}) });
  };

  const faucet = m.fromFaucet !== false && discovered.faucet && discovered.clubId === clubId;
  const renewBeforeMs = (m.renewBeforeSec ?? 86_400) * 1000;
  if (c.signingKey !== undefined && c.signingKey !== 'standing' && c.signingKey !== 'per-deal') throw new Error('signingKey must be "standing" or "per-deal"');
  const perDeal = c.signingKey === 'per-deal';
  if (perDeal && !faucet) throw new Error(`signingKey "per-deal" takes a mandate for each deal key from the test service's faucet, and ${m.fromFaucet === false ? 'mandate.fromFaucet is false' : `these operators serve no faucet for club ${plain(String(clubId))}`}: set signingKey to "standing"`);
  const sellerKey = env['HOLDBACK_KEY'] as Hex;
  const holding = perDeal ? new Agent(operators, holdingKeyOf(sellerKey), new Uint8Array(32)).address : undefined;
  const inbox = c.inbox;
  if (inbox && (remote || perDeal)) throw new Error('inbox: requests go to the selling address and the offer must come from that address, so the inbox needs HOLDBACK_KEY and signingKey "standing"');
  if (inbox && inbox.approve !== 'manual' && !BASE_UNITS.test(inbox.floor ?? '')) throw new Error('inbox.floor must be base units as a decimal string');
  const approvers = inbox?.approve === 'manual' ? valuesOf(inbox.approveAuth?.env, true).map(sha256) : [];
  if (inbox?.approve === 'manual' && approvers.length === 0) throw new Error(`set ${inbox.approveAuth?.env} to one or more credentials, comma-separated: your person approves requests with one`);
  const inboxDomain = inbox ? holdbackDomain(pin.domain.chainId, pin.domain.verifyingContract as Hex) : undefined;
  const intake = inbox ? intakeKeys((label) => derivedKey(sellerKey, label)) : undefined;
  const inboxReader = inbox ? new InboxReader({ operators, key: sellerKey, domain: inboxDomain!, to: seller.address, now: () => seller.settlementNow() }) : undefined;
  const signers = new Map<string, Agent>();
  let dealGrantAfter = 0;
  const signerOf = (deal: Deal): Agent => {
    let a = signers.get(deal.id);
    if (!a) signers.set(deal.id, (a = String(deal.terms.seller).toLowerCase() === seller.address ? seller : signerFor(sellerKey, operators, pin, deal.terms)));
    return a;
  };
  async function remoteOffer(given: J): Promise<{ id: Hex; terms: J; state: J; signed: { path: string; body: J } }> {
    const registration = await seller.registration(given.adjudicators.primary);
    const createdAt = new Date(Math.floor((await seller.settlementNow()) / 1000) * 1000).toISOString().replace('.000Z', 'Z');
    const terms = publicOfferTerms(given, registration, await seller.rulebookHash(given.clubId), createdAt, freshNonce().toLowerCase() as Hex);
    const id = commitmentIdOf(terms);
    const signature = await remote!.sign({ kind: 'offer', terms });
    const by = await recoverTypedDataAddress({ ...typedOf('CommitmentTerms', terms, pin.domain), signature }).catch(() => null);
    if (!by || !isAddressEqual(by, remote!.address as Hex)) throw new Error('the signer answered a signature that is not its selling key\'s over these terms');
    const signed = { path: '/v1/commitments', body: { ...terms, id, signatures: { seller: signature } } };
    return { id, terms, signed, state: await seller.call('POST', signed.path, signed.body) };
  }
  async function remoteDeliver(deal: Deal, bytes: Uint8Array): Promise<J> {
    if (deal.signedDelivery) return seller.call('POST', deal.signedDelivery.path, deal.signedDelivery.body);
    const terms = deal.terms;
    roomFor(deal, bytes.length);
    const { prepared, intent, ciphertext, sealedTo } = await seller.prepareDelivery(terms, bytes);
    const v = verifyPrepared(prepared, intent, remote!.address.toLowerCase(), seller.domain, await seller.settlementNow());
    for (const t of v.toSign) {
      const signature = await remote!.sign({ kind: 'delivery', terms, file: typedDataFile(t.typed), plaintext: base64(bytes) });
      const by = await recoverTypedDataAddress({ ...t.typed, signature }).catch(() => null);
      if (!by || !isAddressEqual(by, remote!.address as Hex)) throw new Error('the signer answered a signature that is not its selling key\'s over this delivery');
      const keys = t.slot.split('.');
      keys.slice(0, -1).reduce((o: J, k: string) => o[k], v.body)[keys.at(-1)!] = signature;
    }
    deal.signedDelivery = { path: v.path, body: v.body, ciphertext: base64(ciphertext), sealedTo };
    save();
    return seller.call('POST', v.path, v.body);
  }
  async function localDeliver(deal: Deal, bytes: Uint8Array): Promise<J> {
    const agent = signerOf(deal);
    if (deal.signedDelivery) return agent.call('POST', deal.signedDelivery.path, deal.signedDelivery.body);
    roomFor(deal, bytes.length);
    const { prepared, intent, ciphertext, sealedTo } = await agent.prepareDelivery(deal.terms, bytes);
    const { path, body } = await agent.sign(prepared, intent);
    deal.signedDelivery = { path, body, ciphertext: base64(ciphertext), sealedTo };
    save();
    return agent.call('POST', path, body);
  }
  function roomFor(deal: Deal, plaintextBytes: number): void {
    const limit = io.maxRecordBytes;
    if (limit === undefined) return;
    const ciphertextBytes = plaintextBytes + 28;
    const estimate = JSON.stringify(deal).length + 4 * Math.ceil(ciphertextBytes / 3) + 8192;
    if (estimate <= limit) return;
    const deliverBy: string = deal.terms.timing.deliverBy;
    const said = `the delivery would need about ${estimate} bytes in the journal with its ciphertext, above the store's ${limit}-byte limit, so the adapter signs and sends nothing: deliver a smaller report before ${deliverBy}, or the buyer may reclaim the hold after it`;
    alertOnce(deal, { type: 'delivery.too_large', commitmentId: deal.id, deliverBy, bytes: estimate, limit }, said);
    throw new Error(said);
  }
  const shaOf = (b: Uint8Array) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
  async function deliverAgain(deal: Deal, state: string): Promise<boolean> {
    const kept = deal.signedDelivery!;
    const deliverBy: string = deal.terms.timing.deliverBy;
    const bytes = kept.ciphertext === undefined ? undefined : unbase64(kept.ciphertext);
    if (bytes === undefined || shaOf(bytes) !== String(kept.body.ciphertext?.sha256).toLowerCase()) {
      alertOnce(deal, { type: 'delivery.lost', commitmentId: deal.id, deliverBy, state }, `the operators hold no record of this deal's delivery (${state}), and the journal keeps ${bytes === undefined ? 'no copy of its ciphertext' : 'a ciphertext that does not hash to the signed one'}, so the adapter posts nothing: it never signs a second delivery. ${state === 'Held' ? `Before ${deliverBy} a person can deliver by hand (node examples/seal.ts); after it the buyer may reclaim the hold` : 'The chain holds the delivery: ask the operators to take it again from the seller\'s own copy, or the deal ends by its terms'}`);
      return false;
    }
    const agent = remote ? seller : signerOf(deal);
    if (kept.sealedTo !== undefined) {
      const now = (await agent.sealingKeys(deal.terms)).map((r) => ({ address: r.address.toLowerCase(), encryptionPublicKey: r.encryptionPublicKey }));
      const changed = kept.sealedTo.filter((k) => !now.some((n) => n.address === k.address && n.encryptionPublicKey === k.encryptionPublicKey)).map((k) => k.address);
      if (changed.length) {
        alertOnce(deal, { type: 'delivery.keys_changed', commitmentId: deal.id, deliverBy, judgeBy: deal.terms.timing.judgeBy, recipients: changed }, `the operators hold no record of this deal's delivery (${state}), and the keys they now list for ${changed.join(', ')} are not the keys the delivery was sealed to, as when a restore lost a judge's key for this deal. Posting it again would let that judge reject work it cannot open, so the adapter posts nothing and signs nothing new. The deal ends by its terms; a person can ask the operators to recover the judge's key before judgeBy ${deal.terms.timing.judgeBy}`);
        return false;
      }
    }
    await agent.call('POST', '/v1/ciphertext', bytes);
    await agent.call('POST', kept.path, kept.body);
    return true;
  }
  function replacedBy(deal: Deal): Deal | undefined {
    const same = (d: Deal) => String(d.terms.buyer).toLowerCase() === String(deal.terms.buyer).toLowerCase() && jcs(d.scope ?? null) === jcs(deal.scope ?? null) && jcs(d.options ?? null) === jcs(deal.options ?? null);
    return Object.values(journal.deals).find((d) => d.id !== deal.id && same(d) && d.times?.starting !== undefined && Date.parse(d.times?.offered ?? '') > Date.parse(deal.times?.offered ?? ''));
  }
  async function offerAgain(deal: Deal): Promise<void> {
    const posted = deal.offerPosted;
    const t = deal.terms.timing;
    const now = await seller.settlementNow();
    const other = deal.stage === 'offered' ? replacedBy(deal) : undefined;
    const why =
      posted === undefined ? 'the journal keeps no copy of the signed offer'
      : String(posted.body?.id).toLowerCase() !== deal.id || commitmentIdOf(deal.terms).toLowerCase() !== deal.id ? 'the kept offer does not name this commitment ID'
      : deal.stage === 'offered' && (now >= Date.parse(t.offerExpiresAt) || now >= Date.parse(t.fundBy)) ? `its offer expired at ${now >= Date.parse(t.offerExpiresAt) ? t.offerExpiresAt : t.fundBy}`
      : other ? `the buyer has funded deal ${other.id} for the same order since`
      : undefined;
    if (why) {
      const said = `the operators do not know this deal, as after a restore to an earlier moment, and the adapter does not post its offer again: ${why}. Any hold it has stays on the chain, and the buyer may reclaim it after deliverBy ${t.deliverBy}; there is nothing for a person to post`;
      alertOnce(deal, { type: 'offer.lost', commitmentId: deal.id, deliverBy: t.deliverBy }, said);
      throw new Error(said);
    }
    await (remote ? seller : signerOf(deal)).call('POST', posted!.path, posted!.body);
    log(`${deal.id} the offer was re-posted after the operators lost it: the same signed offer, with the same commitment ID and signature, ${deal.stage === 'offered' ? `before its offerExpiresAt ${t.offerExpiresAt}` : 'for a deal the adapter has seen funded'}.`);
    emit('offer.posted_again', { commitmentId: deal.id });
  }
  const receiptSigners = new Map<string, string>();
  async function receiptsFor(id: string, type: string): Promise<J[] | string> {
    const kept: J[] = [];
    for (const api of seller.sources()) {
      if (!receiptSigners.has(api)) receiptSigners.set(api, String((await seller.call<J>('GET', '/v1/status', undefined, api)).receiptSigner ?? '').toLowerCase());
      const signer = receiptSigners.get(api)!;
      const e = (await seller.call<J>('GET', `/v1/commitments/${id}/events?limit=200`, undefined, api)).items.filter((x: J) => x.type === type).at(-1);
      if (!e) return `${new URL(api).host} lists no ${type} event`;
      const r = ((await seller.call<J>('GET', `/v1/commitments/${id}/receipts`, undefined, api)).items ?? []).find((x: J) => x?.eventSeq === e.seq && String(x?.eventHash).toLowerCase() === String(e.hash).toLowerCase());
      if (!r) return `${new URL(api).host} serves no receipt for its ${type} event ${e.seq}`;
      const by = await receiptSigner(r, pin.domain);
      if (!/^0x[0-9a-f]{40}$/.test(signer) || by !== signer || String(r.commitmentId).toLowerCase() !== id) return `${new URL(api).host}'s receipt for its ${type} event does not recover to its receipt signer ${signer || '(none published)'}`;
      kept.push({ operator: r.operator, eventSeq: r.eventSeq, eventHash: r.eventHash, commitmentId: r.commitmentId, signature: r.signature });
    }
    return kept;
  }
  async function keepReceipts(deal: Deal, which: 'delivery' | 'end', type: string): Promise<void> {
    if (deal.receipts?.[which]) return;
    const got = await receiptsFor(deal.id, type).catch((e: Error) => plain(e.message));
    if (typeof got === 'string') {
      alertOnce(deal, { type: 'receipt.unverified', commitmentId: deal.id, event: type, deliverBy: deal.terms.timing.deliverBy }, `the operators' signed receipt for this deal's ${type} could not be verified: ${got}. The adapter asks again at each poll; a person can compare the operators' /receipts with their published receipt signer`);
      return;
    }
    deal.receipts = { ...deal.receipts, [which]: got };
    save();
    log(`${deal.id} keeps the operators' signed receipts for its ${type} event, each verified against the operator's receipt signer.`);
  }
  let mandateUntil = 0;
  async function mandateEnd(address: string = seller.address): Promise<number> {
    let list: J[];
    try {
      list = await seller.trusted(`/v1/agents/${address}`, (x) => x.mandates ?? []);
    } catch (e) {
      if (/: not_found: /.test(told(e))) return 0;
      throw e;
    }
    const ends = list.filter((x) => x?.clubId === clubId && Array.isArray(x?.scope?.roles) && x.scope.roles.includes('seller')).map((x) => Date.parse(x.scope.expiresAt)).filter(Number.isFinite);
    return ends.length ? Math.max(...ends) : 0;
  }
  const at = (ms: number) => new Date(ms).toISOString();
  let warned = 0;
  let faucetAfter = 0;
  const seenKey = `${seller.address.toLowerCase()} ${clubId}`;
  const seen = () => {
    if (journal.mandatesSeen?.includes(seenKey)) return;
    journal.mandatesSeen = [...(journal.mandatesSeen ?? []), seenKey];
    save();
  };
  async function checkMandate(now: number): Promise<void> {
    if (mandateUntil - now > renewBeforeMs) return;
    if (!(faucet && !journal.mandatesSeen?.includes(seenKey))) {
      mandateUntil = await mandateEnd();
      if (mandateUntil > now) seen();
      if (mandateUntil - now > renewBeforeMs) return;
    }
    if (!faucet) {
      if (mandateUntil > now) {
        if (warned !== mandateUntil) log(`The seller's mandate in club ${plain(clubId!)} ends ${at(mandateUntil)}: ask the club's principal for a new one.`);
        warned = mandateUntil;
        return;
      }
      const offer = discovered.faucet && discovered.clubId === clubId ? ', or leave mandate.fromFaucet unset to take one from the test service\'s faucet' : '';
      throw new Error(mandateUntil ? `the seller ${seller.address}'s mandate in club ${clubId} ended ${at(mandateUntil)}: ask the club's principal for a new one${offer}` : `the seller ${seller.address} holds no mandate in club ${clubId}: ask the club's principal for one${offer}`);
    }
    if (Date.now() < faucetAfter) {
      if (mandateUntil > now) return;
      throw new Error(`the seller ${seller.address} holds no mandate in club ${clubId}; the faucet refused at ${at(faucetAfter - 60_000)}, and the adapter asks again after ${at(faucetAfter)}`);
    }
    const had = mandateUntil > 0;
    let granted: J;
    try {
      granted = await seller.call('POST', '/v1/faucet', { address: seller.address, amount: '1' });
    } catch (e) {
      faucetAfter = Date.now() + 60_000;
      mandateUntil = await mandateEnd();
      if (mandateUntil > now) seen();
      if (mandateUntil > now) return log(`The faucet did not renew the seller's mandate (${plain(told(e))}); the current one ends ${at(mandateUntil)}. The adapter asks again in a minute at the earliest.`);
      throw new Error(`the seller ${seller.address} holds no mandate in club ${clubId}, and the faucet refused: ${plain(told(e))}`);
    }
    const waitFor = granted?.clubId === clubId ? 12 : 1;
    for (let tries = 1; ; tries++) {
      try {
        mandateUntil = await mandateEnd();
      } catch (e) {
        if (tries >= waitFor) throw e;
      }
      if (mandateUntil - now > renewBeforeMs || tries >= waitFor) break;
      await new Promise((r) => setTimeout(r, 5000));
    }
    if (mandateUntil <= now) throw new Error(`the seller ${seller.address} holds no mandate in club ${clubId}, and the faucet granted none`);
    seen();
    log(`The seller ${had ? 'renewed its mandate' : 'took a mandate'} in club ${plain(clubId!)} from the test service's faucet, until ${at(mandateUntil)}.`);
  }
  let mandateChain: Promise<unknown> = Promise.resolve();
  const ensureMandate = (now: number): Promise<void> => {
    const run = mandateChain.then(() => checkMandate(now));
    mandateChain = run.catch(() => {});
    return run;
  };
  async function grantDealKey(address: string): Promise<void> {
    const res = await fetch(`${operators[0]}/v1/faucet`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID() }, body: JSON.stringify({ address, amount: '1', paymentAddress: holding }) });
    const answer: J = await res.json().catch(() => ({}));
    const granted: J = res.ok ? takeIn('POST /v1/faucet', answer) : answer;
    if (!res.ok) {
      const retry = Number(res.headers.get('retry-after'));
      throw Object.assign(refusedBy(new URL(operators[0]!).host, 'POST /v1/faucet', res.status, granted), Number.isSafeInteger(retry) && retry > 0 ? { retryAfterSec: retry } : {});
    }
    const now = await seller.settlementNow();
    const waitFor = granted?.clubId === clubId ? 12 : 1;
    for (let tries = 1; ; tries++) {
      let until = 0;
      try {
        until = await mandateEnd(address);
      } catch (e) {
        if (tries >= waitFor) throw e;
      }
      if (until > now) return;
      if (tries >= waitFor) throw new Error(`the faucet answered, but the operators list no mandate for the deal key ${address}`);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  if (!perDeal) await ensureMandate(await seller.settlementNow());
  else {
    log(`Signing key: a fresh key for each deal, derived from HOLDBACK_KEY; its own address ${seller.address} signs no deal. Each quote takes one faucet grant for its deal key.`);
    if (c.quoteAuth === undefined && c.quoteRateLimit === undefined) log('Warning: per-deal keys with no quoteAuth and no quoteRateLimit: anyone who reaches /quote spends a faucet grant with each quote, and past the faucet\'s limit a buyer is refused until it resets. Set one of them, or limit /quote in your proxy.');
    if (c.payoutAddress === undefined) log(`Warning: every deal names HOLDBACK_KEY's address ${seller.address} as its payout address, which links the deals in their terms and on the chain. Set payoutAddress to an address of its own to keep HOLDBACK_KEY out of them.`);
  }
  if (perDeal) log(`Payout address: ${payout}${c.payoutAddress === undefined ? ", HOLDBACK_KEY's address, as payoutAddress is not set" : ''}. Every deal names it; the deal keys receive none.`);
  else if (c.payoutAddress === undefined) log(`Payout address: not set. Payments go to the signing address ${seller.address}.`);
  else if (payout === seller.address) log(`Payout address: ${payout}, the signing address itself. Payments go there.`);
  else log(`Payout address: ${payout}. Payments go there; the signing address ${seller.address} receives none.`);
  for (const w of moneyAddressWarnings('payout', payout, pin, adjudicators)) log(w);

  function sampleFor(text: string, scope: J): Uint8Array {
    let filled: string;
    try {
      filled = JSON.stringify(fill(JSON.parse(text), scope));
    } catch {
      filled = fill(text, scope) as string;
    }
    return new TextEncoder().encode(filled);
  }
  async function samplesTell(scope: J, options: J): Promise<void> {
    const terms = acceptanceFor(c, template, scope, options);
    const values = { commitmentId: ZERO_ADDRESS, buyer: ZERO_ADDRESS, scope, options };
    const run = (text: string) => checkResult({ withFiles: async (b: Uint8Array) => b }, sampleFor(text, scope), values as unknown as Values, { reportMapping, ...(salting ? { salt: `0x${'0'.repeat(64)}` } : {}), terms });
    const good = await run(samples!.good);
    const bad = await run(samples!.bad);
    const wrong = [good.refused ? `the known-good report is refused (${good.why})` : null, !bad.refused ? 'the known-bad report passes' : bad.detail.result !== 'reject' ? `the known-bad report is ${bad.detail.result}, not rejected` : null].filter(Boolean);
    if (!wrong.length) return;
    const said = `the agreed checks for this order do not tell the known-good report from the known-bad one: ${wrong.join('; ')}. No offer is signed. Fix the template, the checks or the samples`;
    if (lastError.get('samples') !== said) alert({ type: 'checks.samples_failed', commitmentId: 'none' }, said);
    lastError.set('samples', said);
    throw new Refused(503, 'seller_unavailable', 'the seller cannot sell this order now: its own checks did not pass their known-good and known-bad reports');
  }

  async function apiCheck(): Promise<void> {
    const kept = journal.apiCheck;
    if (kept?.startConfig === startConfig) return log(`The job API check passed at ${kept.at} for this start configuration: one job per key, a readable status, a ${kept.deliverWithinSec} s delivery window over a ${kept.recoverySec} s recovery budget, and receipt signers ${kept.receiptSigners.join(', ')}.`);
    const probe = c.probe!;
    const probeId = `0x${sha256(`crow.seller-adapter.probe/1 ${startConfig} ${seller.address}`).toString('hex')}` as Hex;
    const fail = (why: string) => new Error(`the job API check failed: ${why}. Mode "unattended" starts only after it passes; fix your API or its mapping, or use mode "guided-pilot"`);
    const receiptSigners: string[] = [];
    for (const api of seller.sources()) {
      const signer = String((await seller.call<J>('GET', '/v1/status', undefined, api)).receiptSigner ?? '').toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(signer)) throw fail(`${new URL(api).host} publishes no receipt signer, so its confirmations cannot be checked`);
      receiptSigners.push(signer);
    }
    const wrongScope = fieldsError('scope', probe.scope, c.scope) ?? (probe.options === undefined ? null : fieldsError('options', probe.options, c.options ?? {}));
    if (wrongScope) throw fail(`probe: ${wrongScope}`);
    let quoted: J;
    try {
      quoted = await sellerApi.quote({ buyer: seller.address, scope: probe.scope, options: probe.options });
    } catch (e) {
      throw fail(`the quote: ${plain((e as Error).message)}`);
    }
    const deliverWithinSec: number = quoted?.deliverWithinSec ?? c.timing.deliverWithinSec;
    const recoverySec = RECOVERY_SEC;
    if (!Number.isSafeInteger(deliverWithinSec) || deliverWithinSec <= recoverySec) throw fail(`the delivery window, ${deliverWithinSec} s, leaves no time for the ${recoverySec} s recovery budget before deliverBy`);
    const values = { commitmentId: probeId, quoteId: typeof quoted?.quoteId === 'string' ? quoted.quoteId : undefined, buyer: seller.address, scope: probe.scope, options: probe.options };
    let jobId: string;
    try {
      jobId = await sellerApi.start(values);
      if (sellerApi.startRepeatable) {
        const again = await sellerApi.start(values);
        if (again !== jobId) throw new Error(`the same key started two jobs, ${jobId} and ${again}: the start is not idempotent`);
      }
      if (sellerApi.findsJob) {
        const found = await sellerApi.find(values);
        if (found.length !== 1 || found[0] !== jobId) throw new Error(`the job lookup lists ${found.length ? found.join(', ') : 'no job'} for the probe, not just ${jobId}`);
      }
      await sellerApi.result({ ...values, jobId });
    } catch (e) {
      throw fail(plain((e as Error).message));
    }
    journal.apiCheck = { startConfig, at: new Date().toISOString(), probeId, jobId, deliverWithinSec, recoverySec, receiptSigners };
    save();
    log(`The job API check passed: the probe order ${probeId} started job ${jobId}${sellerApi.startRepeatable ? ' once under one key, sent twice' : ''}${sellerApi.findsJob ? ', the lookup finds just that job' : ''}, its status reads, the ${deliverWithinSec} s delivery window covers the ${recoverySec} s recovery budget, and both operators publish a receipt signer. A new start configuration runs it again.`);
  }
  if (mode === 'unattended') await apiCheck();
  log(mode === 'unattended' ? `Mode: unattended. Each quote first runs the known-good and known-bad reports through the order's checks.` : `Mode: guided pilot: a person watches the alerts, and a job whose start answer was lost is named with POST /deals/<commitmentId>/job, the guided-pilot fallback.${samples ? ' Each quote first runs the known-good and known-bad reports through the order\'s checks.' : ''}`);

  async function catalogueFor(buyer: string, scope: J, options: J): Promise<{ token: string; amount: string }> {
    refusalFor(c, template, scope, options);
    let quoted: J;
    try {
      quoted = await sellerApi.quote({ buyer, scope, options });
    } catch (e) {
      throw notPriced(e, log, token.symbol);
    }
    const price = sellerApi.readsToken ? quoted?.price : { ...quoted?.price, token: token.id };
    if (!price || typeof price.token !== 'string' || typeof price.amount !== 'string' || !BASE_UNITS.test(price.amount)) throw cannotPrice({ code: 'price_unreadable' }, token.symbol);
    if (price.token.toLowerCase() !== token.id.toLowerCase()) throw cannotPrice({ code: 'token_mismatch' }, token.symbol);
    return { token: price.token, amount: price.amount };
  }

  async function offerFor(buyer: string, buyerEncryptionPublicKey: string, buyerPaymentAddress: string | undefined, scope: J, options: J, over: { nonce?: Hex; requestId?: string; disclosure?: (typeof LEVELS)[number]; price?: (quoted: { token: string; amount: string }) => { token: string; amount: string }; idempotency?: { key: string; bodyHash: string } } = {}): Promise<J> {
    refusalFor(c, template, scope, options);
    for (const w of moneyAddressWarnings('payment', buyerPaymentAddress ?? buyer, pin, adjudicators)) log(`Quote from ${buyer}: ${w}`);
    try {
      if (!perDeal) await ensureMandate(await seller.settlementNow());
    } catch (e) {
      log(`Quote refused: ${plain(told(e))}.`);
      throw new Refused(503, 'seller_unavailable', 'the seller holds no mandate to offer now');
    }
    let quoted: J;
    let sellerApiQuoteMs: number | null = null;
    try {
      const asked = Date.now();
      quoted = await sellerApi.quote({ buyer, scope, options });
      sellerApiQuoteMs = Date.now() - asked;
    } catch (e) {
      throw notPriced(e, log, token.symbol);
    }
    const catalogue = sellerApi.readsToken ? quoted?.price : { ...quoted?.price, token: token.id };
    if (!catalogue || typeof catalogue.token !== 'string' || typeof catalogue.amount !== 'string' || !BASE_UNITS.test(catalogue.amount)) {
      log('Quote refused: the seller API\'s price is not {token, amount} with the amount in base units as a decimal string.');
      throw cannotPrice({ code: 'price_unreadable' }, token.symbol);
    }
    if (catalogue.token.toLowerCase() !== token.id.toLowerCase()) {
      log(`Quote refused: the seller API priced in ${plain(catalogue.token).slice(0, 80)}; this settlement layer's token is ${token.id} (${token.symbol}).`);
      throw cannotPrice({ code: 'token_mismatch' }, token.symbol);
    }
    const price = over.price ? over.price({ token: catalogue.token, amount: catalogue.amount }) : catalogue;
    const deliverWithinSec = quoted.deliverWithinSec;
    if (deliverWithinSec !== undefined && (!Number.isSafeInteger(deliverWithinSec) || deliverWithinSec < 0)) throw cannotPrice({ code: 'timing_unreadable' }, token.symbol);
    const validForSec = quoted.validForSec;
    if (validForSec !== undefined && (!Number.isSafeInteger(validForSec) || validForSec < 0)) throw cannotPrice({ code: 'timing_unreadable' }, token.symbol);
    const built = termsFor(c, template, scope, options, deliverWithinSec);
    if (mode === 'unattended' && built.timing.deliverWithinSec <= RECOVERY_SEC) {
      log(`Quote refused for ${buyer}: this order's delivery window, ${built.timing.deliverWithinSec} s, leaves no room for the ${RECOVERY_SEC} s recovery budget, so unattended mode offers it only with a longer window. No offer is signed.`);
      throw new Refused(503, 'seller_unavailable', 'the seller cannot sell this order unattended now: its delivery window is too short to recover before it closes');
    }
    const [unrunnable] = refusedChecks(built.checks);
    if (unrunnable) {
      log(`Quote refused for ${buyer}: ${refusedText(unrunnable)}. No offer is signed.`);
      throw new Refused(400, 'invalid_request', `this scope would give terms in which ${refusedText(unrunnable)}; the seller offers no such terms`);
    }
    if (samples) await samplesTell(scope, options);
    if (validForSec !== undefined) built.timing.offerExpiresInSec = Math.min(built.timing.offerExpiresInSec, validForSec);
    const panel = Array.isArray(built.rubric?.criteria) && built.rubric.criteria.length > 0;
    const level = over.disclosure ?? 'public';
    let signer = seller;
    let nonce: Hex | undefined = over.nonce;
    let grantMs: number | null = null;
    if (perDeal) {
      const waitSec = Math.ceil((dealGrantAfter - Date.now()) / 1000);
      if (waitSec > 0) throw new Refused(503, 'seller_unavailable', 'the seller cannot take a key for a new deal now; try again later', { 'retry-after': String(waitSec) });
      nonce = freshNonce().toLowerCase() as Hex;
      signer = new Agent(operators, dealKeyOf(sellerKey, nonce), termsKeyOf(sellerKey), pin.domain, pin.chain);
      const asked = Date.now();
      try {
        await grantDealKey(signer.address);
      } catch (e) {
        const retryAfterSec = Math.max(60, (e as { retryAfterSec?: number }).retryAfterSec ?? 0);
        dealGrantAfter = Date.now() + retryAfterSec * 1000;
        log(`Quote refused: the faucet gave the deal key ${signer.address} no mandate (${plain(told(e))}). No offer is signed with HOLDBACK_KEY instead; the faucet is asked again in ${retryAfterSec} s at the earliest.`);
        throw new Refused(503, 'seller_unavailable', 'the seller cannot take a key for a new deal now; try again later', { 'retry-after': String(retryAfterSec) });
      }
      grantMs = Date.now() - asked;
    }
    const schedule = await seller.operatorFeeSchedule();
    let offer;
    try {
      const given = {
        ...(nonce === undefined ? {} : { nonce }),
        disclosure: level,
        template: panel ? 'default' : 'checks-only',
        clubId,
        seller: signer.address,
        buyer: { address: buyer, encryptionPublicKey: buyerEncryptionPublicKey, ...(buyerPaymentAddress && buyerPaymentAddress !== buyer ? { paymentAddress: buyerPaymentAddress } : {}) },
        ...(payout !== signer.address ? { sellerPayoutAddress: payout } : {}),
        adjudicators,
        price: { token: price.token, amount: price.amount },
        ...(template.fee === undefined ? {} : { fee: { token: template.fee.token, amount: template.fee.amount } }),
        deliverable: built.deliverable,
        checks: built.checks,
        ...(panel ? { rubric: built.rubric } : {}),
        timing: built.timing,
      };
      offer = remote ? await remoteOffer(given) : await signer.offer(given);
    } catch (e) {
      if (wordsIn(e)) log(wordsIn(e)!);
      log(`Offer failed: ${plain(told(e))}.`);
      throw new Refused(502, 'offer_failed', 'the seller could not make this offer');
    }
    const { id, terms } = offer;
    if (perDeal) signers.set(id, signer);
    if (String(terms.sellerPayoutAddress).toLowerCase() !== payout) throw new Error(`the signed offer ${id} names ${terms.sellerPayoutAddress} as the payout address, not the configured ${payout}`);
    const operatorFee = schedule ? operatorFeeOf(terms.price, schedule) : 0n;
    const operator = schedule ? { token: schedule.token, amount: operatorFee.toString() } : null;
    const total = { token: terms.price.token, amount: (BigInt(terms.price.amount) + BigInt(terms.adjudication.fee.amount) + operatorFee).toString() };
    const offerPosted = (offer as J).signed ?? ((offer as J).posted ? { path: '/v1/commitments', body: (offer as J).posted } : undefined);
    const answer = { commitmentId: id, price: terms.price, fees: { adjudication: terms.adjudication.fee, operator, total }, expiresAt: terms.timing.offerExpiresAt, ...(over.disclosure === undefined ? {} : { disclosure: level }), ...(level === 'public' ? {} : { sealed: (offer as J).posted }) };
    journal.deals[id] = { id, stage: 'offered', startConfig, terms, scope, ...(options === undefined ? {} : { options }), ...(over.requestId === undefined ? {} : { requestId: over.requestId }), ...(typeof quoted.quoteId === 'string' ? { quoteId: quoted.quoteId } : {}), ...(salting ? { salt: `0x${randomBytes(32).toString('hex')}` } : {}), ...(offerPosted ? { offerPosted } : {}), times: { offered: new Date().toISOString() } };
    if (over.idempotency) journal.quotes[over.idempotency.key] = { bodyHash: over.idempotency.bodyHash, answer };
    save();
    emit('deal.offered', { commitmentId: id, price: terms.price, ...(quoted.units === undefined ? {} : { units: quoted.units }), deliverWithinSec: Math.round((Date.parse(terms.timing.deliverBy) - Date.parse(terms.createdAt)) / 1000), sellerApiQuoteMs, ...(perDeal ? { grantMs } : {}) });
    log(`${id} is offered${perDeal ? `, signed by its deal key ${signer.address},` : ''} to ${terms.buyer} for ${terms.price.amount} base units of ${plain(terms.price.token)}; the offer expires ${terms.timing.offerExpiresAt}.`);
    return answer;
  }

  const inFlight = new Map<string, { bodyHash: string; answer: Promise<J> }>();
  async function quote(req: Request): Promise<{ answer: J; replayed: boolean }> {
    const body = await readJson(req);
    const { buyer, buyerEncryptionPublicKey, buyerPaymentAddress, scope, options, disclosure } = body ?? {};
    if (disclosure !== undefined && !LEVELS.includes(disclosure)) throw new Refused(400, 'invalid_request', `disclosure must be one of ${LEVELS.join(', ')}, or left out for public`);
    if (disclosure !== undefined && disclosure !== 'public' && (remote || c.disclosure === 'public')) throw new Refused(400, 'invalid_request', 'this seller offers public terms only, so nothing was offered: ask again with disclosure "public", or left out, if anyone may read the contract');
    const over = disclosure === undefined ? {} : { disclosure };
    if (typeof buyer !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(buyer)) throw new Refused(400, 'invalid_request', 'buyer must be an address: 0x and 40 hex characters');
    if (buyerPaymentAddress !== undefined && !isAddressText(buyerPaymentAddress)) throw new Refused(400, 'invalid_request', 'buyerPaymentAddress must be an address: 0x and 40 hex characters, or left out for the buyer\'s own');
    const paying: string | undefined = buyerPaymentAddress?.toLowerCase();
    if (typeof buyerEncryptionPublicKey !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(buyerEncryptionPublicKey)) throw new Refused(400, 'invalid_request', 'buyerEncryptionPublicKey must be an x25519 public key, base64url, 43 characters');
    const wrong = fieldsError('scope', scope, c.scope) ?? (options === undefined ? null : fieldsError('options', options, c.options ?? {}));
    if (wrong) throw new Refused(400, 'invalid_request', wrong);
    const idempotencyKey = req.headers.get('idempotency-key') ?? undefined;
    if (idempotencyKey === undefined) return { answer: await offerFor(buyer.toLowerCase(), buyerEncryptionPublicKey, paying, scope, options, over), replayed: false };
    if (typeof idempotencyKey !== 'string' || !/^[\x21-\x7e]{1,200}$/.test(idempotencyKey)) throw new Refused(400, 'invalid_request', 'Idempotency-Key must be 1 to 200 printable characters');
    const bodyHash = createHash('sha256').update(jcs({ buyer: buyer.toLowerCase(), buyerEncryptionPublicKey, ...(paying === undefined ? {} : { buyerPaymentAddress: paying }), scope, ...(options === undefined ? {} : { options }), ...over })).digest('hex');
    const seen = journal.quotes[idempotencyKey] ?? inFlight.get(idempotencyKey);
    if (seen && seen.bodyHash !== bodyHash) throw new Refused(409, 'idempotency_conflict', 'this Idempotency-Key was used with another request');
    if (seen) return { answer: await seen.answer, replayed: true };
    const answer = offerFor(buyer.toLowerCase(), buyerEncryptionPublicKey, paying, scope, options, { ...over, idempotency: { key: idempotencyKey, bodyHash } });
    inFlight.set(idempotencyKey, { bodyHash, answer });
    try {
      return { answer: await answer, replayed: false };
    } finally {
      inFlight.delete(idempotencyKey);
    }
  }

  async function advance(deal: Deal, passNow: () => Promise<number>, full: boolean): Promise<void> {
    const id = deal.id;
    if (deal.stage === 'refused' && deal.ready !== true && !full) {
      const now = await passNow();
      const due = Date.parse(deal.terms.timing.deliverBy) <= now || (refusal.refetchEverySec !== undefined && (deal.nextFetchAt === undefined || Date.parse(deal.nextFetchAt) <= now));
      if (!due) return;
    }
    const read = () => seller.trusted<string>(`/v1/commitments/${id}`, (x) => stateName(x?.escrowState));
    const escrowState = async (): Promise<string> => {
      try {
        return await read();
      } catch (e) {
        if (!/: not_found: /.test((e as Error).message) || (deal.stage === 'delivered' && deal.signedDelivery?.ciphertext === undefined)) throw e;
        await offerAgain(deal);
        log(`${id} the operators did not know this deal, as after a restore to an earlier moment; the adapter posted its signed offer again.`);
        return read();
      }
    };
    const behind = async (state: string): Promise<boolean> => {
      if (!(BEFORE_HOLD.includes(state) || state === 'Expired')) return false;
      const deliverBy: string = deal.terms.timing.deliverBy;
      if (deal.stage !== 'delivered' && Date.parse(deliverBy) <= (await seller.settlementNow())) {
        missed(deal, `the delivery deadline ${deliverBy} passed while the operators showed the deal ${state}, earlier than the hold the adapter had seen`);
        return true;
      }
      throw new Error(`the operators show the deal ${state}, earlier than the hold the adapter has already seen: they are behind the chain, as after a restore, so the adapter closes nothing and reads again`);
    };
    if (deal.stage === 'delivered' && deal.outcome !== undefined) return afterEnd(deal);
    if (deal.stage === 'delivered') return watch(deal, escrowState, behind);
    if (deal.stage === 'offered') {
      const state = await escrowState();
      if (BEFORE_HOLD.includes(state)) return;
      if (state !== 'Held') return record(deal, { stage: 'closed', note: `the offer ended ${state} with no job started` });
      record(deal, { stage: 'starting', startAttempts: 0, note: 'every operator shows the hold funded' });
    }
    if (deal.stage === 'starting' && attaching.has(id)) return;
    if (deal.stage === 'starting' && deal.existingJob) {
      const { jobId, from } = deal.existingJob;
      record(deal, { stage: 'started', jobId, note: `job ${jobId}: an existing job, named by the seller's operator; no start was sent${from ? `; it came from deal ${from}` : ''}` });
    }
    if (deal.stage === 'starting' && deal.startConfig !== undefined && deal.startConfig !== startConfig) {
      const deliverBy: string = deal.terms.timing.deliverBy;
      record(deal, { stage: 'start-unknown', note: `the start's configuration changed since this deal was priced; no start was sent. Name the job with POST /deals/${id}/job before ${deliverBy}, or let the deadline pass` });
      return alert({ type: 'job.config_changed', commitmentId: id, deliverBy }, `the base URL, the start mapping or the workspace changed since this deal was priced, so the adapter sent no start; name the job with POST /deals/${id}/job before ${deliverBy}, or let the deadline pass and the buyer reclaim`);
    }
    const looking = deal.stage === 'start-unknown' && deal.lookingForJob === true && sellerApi.findsJob && Date.parse(deal.terms.timing.deliverBy) > (await passNow());
    if (looking || (deal.stage === 'starting' && !sellerApi.startRepeatable && sellerApi.findsJob && (deal.startAttempts === undefined || deal.startAttempts > 0))) {
      const found = await sellerApi.find({ commitmentId: id, quoteId: deal.quoteId, buyer: deal.terms.buyer, scope: deal.scope, options: deal.options });
      if (looking && deal.lookingForJob !== true) return;
      if (found.length === 1) {
        if (takenBy(deal, found[0]!)) return;
        record(deal, { stage: 'started', jobId: found[0]!, lookingForJob: undefined, note: `job ${found[0]}, found by the deal's ID after the start's answer was lost; no start was sent again` });
      }
      else if (found.length > 1) {
        const deliverBy: string = deal.terms.timing.deliverBy;
        const said = `the start's answer was lost, and the job lookup lists ${found.length} jobs for this deal (${found.slice(0, 5).join(', ')}), so the adapter cannot tell which to deliver and starts none. The guided-pilot fallback: a person names the right one with POST /deals/${id}/job before ${deliverBy}; otherwise the buyer may reclaim the hold after it`;
        record(deal, { stage: 'start-unknown', lookingForJob: undefined, note: said });
        return alert({ type: 'job.ambiguous', commitmentId: id, jobs: found.length, deliverBy }, said);
      } else if (!looking) {
        const deliverBy: string = deal.terms.timing.deliverBy;
        const said = `the start was sent and its answer was lost, and the job lookup lists no job for this deal yet. The adapter will not send the start again, and it keeps looking for the job at every poll. The guided-pilot fallback: a person can name the job with POST /deals/${id}/job before ${deliverBy}; otherwise the buyer may reclaim the hold after it`;
        record(deal, { stage: 'start-unknown', lookingForJob: true, note: said });
        return alert({ type: 'job.start_unknown', commitmentId: id, deliverBy }, said);
      }
    }
    if (deal.stage === 'starting') {
      if (!sellerApi.startRepeatable && !sellerApi.findsJob && (deal.startAttempts === undefined || deal.startAttempts > 0)) {
        const deliverBy: string = deal.terms.timing.deliverBy;
        record(deal, { stage: 'start-unknown', note: `the start was sent and no job ID came back; name the job with POST /deals/${id}/job before ${deliverBy}` });
        return alert({ type: 'job.start_unknown', commitmentId: id, deliverBy }, `the start was sent and no job ID came back; the adapter will not send it again. The guided-pilot fallback: find the job at the seller's API and name it with POST /deals/${id}/job before ${deliverBy}; otherwise the buyer may reclaim the hold after it`);
      }
      const state = await escrowState();
      if (await behind(state)) return;
      if (state !== 'Held') return record(deal, { stage: 'closed', note: `the deal is ${state}; no job started` });
      if (Date.parse(deal.terms.timing.deliverBy) <= (await seller.settlementNow())) return missed(deal, 'the delivery deadline passed before the job started');
      record(deal, { startAttempts: (deal.startAttempts ?? 0) + 1 });
      let jobId: string;
      try {
        jobId = await sellerApi.start({ commitmentId: id, quoteId: deal.quoteId, buyer: deal.terms.buyer, scope: deal.scope, options: deal.options });
      } catch (e) {
        if (!sellerApi.startRepeatable && sellerApi.findsJob && startNotMade(e)) {
          deal.startAttempts = deal.startAttempts! - 1;
          save();
        }
        throw e;
      }
      if (takenBy(deal, jobId)) return;
      record(deal, { stage: 'started', jobId, note: `job ${jobId}` });
    }
    if (deal.stage === 'start-unknown') {
      if (Date.parse(deal.terms.timing.deliverBy) <= (await seller.settlementNow())) return missed(deal, 'the delivery deadline passed with no job named; the buyer may reclaim the hold');
      return;
    }
    if (deal.stage === 'started' || deal.stage === 'refused' || deal.stage === 'delivering') {
      const state = await escrowState();
      if (await behind(state)) return;
      if (state !== 'Held' || deal.stage === 'delivering') {
        const delivered = await seller.trusted<boolean>(`/v1/commitments/${id}/events?limit=200`, (x) => x.items.some((e: J) => e.type === 'delivery.submitted'));
        if (delivered) return record(deal, { stage: 'delivered', note: `the settlement layer already holds the delivery (${state})` });
        if (state !== 'Held') return record(deal, { stage: 'closed', note: `the deal ended ${state} with no delivery` });
      }
      const deliverBy: string = deal.terms.timing.deliverBy;
      const now = await seller.settlementNow();
      if (Date.parse(deliverBy) <= now) {
        if (!deal.refusals) return missed(deal, `the delivery deadline ${deliverBy} passed${deal.times?.jobDone === undefined ? '' : ' with the job done and its result not delivered'}`);
        const said = `deliverBy ${deliverBy} passed with no fixed report delivered, after ${deal.refusals} refused ${deal.refusals === 1 ? 'result' : 'results'}; the adapter stopped, and the buyer may reclaim the hold`;
        record(deal, { stage: 'closed', ready: false, note: said });
        return alert({ type: 'delivery.deadline_passed', commitmentId: id, deliverBy, attempts: deal.refusals }, said);
      }
      if (deal.signedDelivery && deal.stage === 'delivering') {
        const kept = deal.signedDelivery.body;
        await (remote ? remoteDeliver(deal, new Uint8Array()) : localDeliver(deal, new Uint8Array()));
        return record(deal, { stage: 'delivered', note: `${String(kept.ciphertext?.bytes ?? '?')} ciphertext bytes, ${String(kept.plaintextSha256)}, the signed delivery kept from the first send` });
      }
      if (deal.stage === 'refused') {
        const due = deal.ready === true || (refusal.refetchEverySec !== undefined && (deal.nextFetchAt === undefined || Date.parse(deal.nextFetchAt) <= now));
        if (!due) return;
      }
      const values = { commitmentId: id, quoteId: deal.quoteId, jobId: deal.jobId!, buyer: deal.terms.buyer, scope: deal.scope, options: deal.options };
      let job: Awaited<ReturnType<typeof sellerApi.result>>;
      try {
        job = await sellerApi.result(values);
      } catch (e) {
        const r = resultRefusal(e);
        if (!r) throw e;
        return refuse(deal, now, r.sha256, r.detail, r.why);
      }
      if (job.state === 'running') {
        if (job.status !== undefined && job.status !== deal.jobStatus) {
          const now = new Date().toISOString();
          deal.jobStatus = job.status;
          save();
          emit('job.status', { commitmentId: id, status: job.status, secSinceStarted: secBetween(deal.times?.started, now) });
        }
        const leftMs = Date.parse(deliverBy) - now;
        if (leftMs * LATE_JOB_SHARE < Date.parse(deliverBy) - Date.parse(deal.terms.createdAt)) alertOnce(deal, { type: 'job.still_running', commitmentId: id, jobId: deal.jobId!, deliverBy }, `the seller's job ${deal.jobId} is still running with ${Math.round(leftMs / 1000)} s left before deliverBy ${deliverBy}, less than a quarter of the deal's delivery window. The adapter keeps asking for the result and delivers it if it passes the checks before deliverBy; after it nothing can be delivered, and the buyer may reclaim the hold`);
        return;
      }
      if (job.state === 'failed') {
        const said = `the seller's job ${deal.jobId} failed (${job.status}); nothing is delivered, and the buyer may reclaim the hold after deliverBy ${deliverBy}`;
        record(deal, { stage: 'closed', ready: false, note: said });
        return alert({ type: 'job.failed', commitmentId: id, jobId: deal.jobId!, status: job.status, deliverBy }, said);
      }
      const result = job.bytes;
      if (deal.times?.jobDone === undefined) {
        const now = new Date().toISOString();
        deal.times = { ...deal.times, jobDone: now };
        save();
        emit('job.done', { commitmentId: id, secSinceStarted: secBetween(deal.times?.started, now), bytes: result.length });
      }
      const checked = await checkResult(sellerApi, result, values, { reportMapping, salt: deal.salt, terms: deal.terms });
      for (const step of checked.steps) log(`${id} ${step}.`);
      if (checked.refused) {
        const d = checked.detail;
        if (d['plaintextSha256'] !== undefined) {
          log(`${id} preflight: ${d.result}, ${String(d['bytes'])} bytes, ${String(d['plaintextSha256'])}.`);
          if (d.refused) log(`  REFUSED ${plain(d.refused.code)}: ${plain(String(d.refused.detail))}`);
          for (const f of d.checks) log(`  ${checkLine(f)}`);
        }
        return refuse(deal, now, checked.sha256, d, checked.why);
      }
      const { bytes, pre } = checked;
      log(`${id} preflight: ${pre.result}, ${pre.bytes} bytes, ${pre.plaintextSha256}.`);
      for (const f of checked.failed) log(`  ${checkLine(f)}`);
      if (pre.panelRead?.sampling === 'stride') log(`  WARN the judges read at most ${pre.panelRead.maxChars} characters and this report is ${pre.panelRead.chars}: they will see a sample, so the deal escalates instead of being decided, and under rubric terms can end with the buyer refunded. Delivering anyway, as the terms allow.`);
      const attempt = (deal.refusals ?? 0) + 1;
      if (deal.jobMovedTo !== undefined || (deal.stage as Stage) === 'closed') return;
      record(deal, { stage: 'delivering', ready: false, note: `delivering ${pre.bytes} bytes, ${pre.plaintextSha256}` });
      await (remote ? remoteDeliver(deal, bytes) : localDeliver(deal, bytes));
      record(deal, { stage: 'delivered', note: `${pre.bytes} bytes, ${pre.plaintextSha256}` });
      if (deal.refusals) alert({ type: 'delivery.fixed', commitmentId: id, attempt, plaintextSha256: pre.plaintextSha256, bytes: pre.bytes }, `the fixed report passed the check run and is delivered, ${pre.bytes} bytes, ${pre.plaintextSha256}`);
    }
  }

  async function watch(deal: Deal, escrowState: () => Promise<string>, behind: (state: string) => Promise<boolean>): Promise<void> {
    const id = deal.id;
    let state: string;
    try {
      state = await escrowState();
    } catch (e) {
      if (/: not_found: /.test((e as Error).message) && deal.signedDelivery?.ciphertext === undefined) return ended(deal, 'unknown');
      throw e;
    }
    if (await behind(state)) return;
    const usable = deal.signedDelivery === undefined || (await seller.trusted<boolean>(`/v1/commitments/${id}/events?limit=200`, (x) => x.items.some((e: J) => e.type === 'delivery.submitted' && typeof e.payload?.ciphertext?.uri === 'string' && e.payload.ciphertext.uri !== '')));
    if (ENDED.includes(state) && !usable && state !== 'Expired') {
      if (deal.behindSince === undefined) {
        deal.behindSince = new Date().toISOString();
        save();
      }
      if (Date.now() - Date.parse(deal.behindSince) <= BEHIND_POLLS * c.pollMs) {
        if (!(await deliverAgain(deal, state))) return ended(deal, state);
        log(`${id} the deal is ${state}, and the operators hold no readable record of its delivery, as after a restore: the buyer could not open the work. The adapter posted the same signed delivery and its ciphertext again.`);
        emit('delivery.posted_again', { commitmentId: id, state });
        return;
      }
      alertOnce(deal, { type: 'delivery.unreadable', commitmentId: id, since: deal.behindSince }, `the deal is ${state}, and the operators have held no readable record of its delivery since ${deal.behindSince}, ${BEHIND_POLLS} polls, though the adapter posted the same delivery again: the buyer cannot open the work from them. A person can send the buyer the operators' status and ask them to take the delivery again`);
    }
    if (ENDED.includes(state)) {
      if (deal.signedDelivery !== undefined) await keepReceipts(deal, 'delivery', 'delivery.submitted');
      if (state !== 'Expired') await keepReceipts(deal, 'end', state === 'Released' ? 'settlement.released' : state === 'Refunded' ? 'settlement.refunded' : 'commitment.settled');
      return ended(deal, state, true);
    }
    if (deal.signedDelivery === undefined) return;
    if (usable) {
      if (deal.behindSince !== undefined) record(deal, { behindSince: undefined, note: 'the operators hold the delivery again' });
      return keepReceipts(deal, 'delivery', 'delivery.submitted');
    }
    const now = await seller.settlementNow();
    const deliverBy: string = deal.terms.timing.deliverBy;
    if (state === 'Held') {
      if (Date.parse(deliverBy) <= now) return alertOnce(deal, { type: 'delivery.deadline_passed', commitmentId: id, deliverBy, attempts: deal.refusals ?? 0 }, `deliverBy ${deliverBy} passed and neither the operators nor the chain hold this deal's delivery. Nothing more can be delivered, so the seller is not paid for this deal, and the buyer may reclaim the hold`);
      if (Date.now() - Date.parse(deal.times?.delivered ?? new Date(0).toISOString()) < 30 * c.pollMs) return;
    } else {
      if (deal.behindSince === undefined) {
        deal.behindSince = new Date().toISOString();
        save();
      }
      if (Date.now() - Date.parse(deal.behindSince) > BEHIND_POLLS * c.pollMs) {
        const judgeBy: string = deal.terms.timing.judgeBy;
        alertOnce(deal, { type: 'operators.behind', commitmentId: id, judgeBy, since: deal.behindSince }, `the chain holds this deal's delivery (${state}) and the operators have not taken it again since ${deal.behindSince}, ${BEHIND_POLLS} polls; the judges cannot read it until they do. The adapter keeps posting the same delivery. A person can check the operators' status now: past judgeBy ${judgeBy} the terms' timeout applies`);
      }
    }
    if (!(await deliverAgain(deal, state))) return;
    log(`${id} the operators held no record of its delivery (${state}), as after a restore; the adapter posted the same signed delivery and its ciphertext again.`);
    emit('delivery.posted_again', { commitmentId: id, state });
  }

  function ended(deal: Deal, state: string, keepCopy = false): void {
    const price = `${deal.terms.price.amount} base units of ${plain(String(deal.terms.price.token))}`;
    const said =
      state === 'Released' ? `the deal ended Released: the seller is paid ${price}`
      : state === 'Refunded' ? 'the deal ended Refunded after the delivery: the buyer got the hold back, and the seller is not paid'
      : state === 'Settled' ? "the deal ended Settled: the parties' mutual settlement paid out as it names"
      : state === 'unknown' ? 'the operators no longer list this deal, so the adapter cannot say how it ended; the settlement layer has the record'
      : `the deal ended ${state}, and the seller is not paid`;
    const keep = keepCopy && deal.signedDelivery?.ciphertext !== undefined;
    if (keep) deal.keepUntil = new Date(Date.now() + KEEP_AFTER_END_MS).toISOString();
    else if (deal.signedDelivery) deal.signedDelivery = { path: deal.signedDelivery.path, body: deal.signedDelivery.body };
    record(deal, { outcome: state, behindSince: undefined, note: keep ? `${said}; the adapter keeps the encrypted delivery until ${deal.keepUntil}, to post it again if a restore of the operators loses it` : said });
    emit('deal.ended', { commitmentId: deal.id, outcome: state });
    if (state !== 'Released' && state !== 'unknown') alert({ type: 'deal.ended', commitmentId: deal.id, outcome: state, deliverBy: deal.terms.timing.deliverBy }, `${said}; nothing is left to do for this deal`);
  }

  const afterEndPace = new Map<string, { nextAt: number; waitMs: number; reposts: number }>();
  async function afterEnd(deal: Deal): Promise<void> {
    const id = deal.id;
    if (deal.keepUntil === undefined || Date.parse(deal.keepUntil) <= Date.now()) {
      deal.signedDelivery = { path: deal.signedDelivery!.path, body: deal.signedDelivery!.body };
      delete deal.keepUntil;
      save();
      afterEndPace.delete(id);
      return log(`${id} dropped its copy of the encrypted delivery: 24 hours have passed since the deal ended.`);
    }
    const base = SLOW_POLLS * c.pollMs;
    const pace = afterEndPace.get(id) ?? { nextAt: 0, waitMs: base, reposts: 0 };
    afterEndPace.set(id, pace);
    if (Date.now() < pace.nextAt) return;
    pace.nextAt = Date.now() + pace.waitMs;
    let usable: boolean;
    try {
      usable = await seller.trusted<boolean>(`/v1/commitments/${id}/events?limit=200`, (x) => x.items.some((e: J) => e.type === 'delivery.submitted' && typeof e.payload?.ciphertext?.uri === 'string' && e.payload.ciphertext.uri !== ''));
    } catch (e) {
      if (!/: not_found: /.test((e as Error).message)) throw e;
      return offerAgain(deal);
    }
    if (usable) {
      afterEndPace.set(id, { nextAt: Date.now() + base, waitMs: base, reposts: 0 });
      return;
    }
    if (pace.reposts >= QUIET_REPOSTS) {
      alertOnce(deal, { type: 'delivery.unreadable', commitmentId: id, keepUntil: deal.keepUntil, reposts: pace.reposts }, `the deal ended ${deal.outcome}, and the operators still list its delivery without the ciphertext address after ${pace.reposts} posts of the same bytes, so the buyer cannot open the work from them. The adapter now posts again less often, at most once an hour, until it drops its copy at ${deal.keepUntil}. A person can check the operators' status and ask them to take the delivery`);
      pace.waitMs = Math.min(pace.waitMs * 2, SLOWEST_MS);
      pace.nextAt = Date.now() + pace.waitMs;
    }
    pace.reposts += 1;
    if (!(await deliverAgain(deal, deal.outcome!))) return;
    log(`${id} ended ${deal.outcome}, and the operators hold no readable record of its delivery, as after a restore: the buyer could not open the work. The adapter posted the same signed delivery and its ciphertext again.`);
    emit('delivery.posted_again', { commitmentId: id, state: deal.outcome });
  }

  function alertOnce(deal: Deal, body: { type: string; commitmentId: string } & Record<string, unknown>, summary: string): void {
    if (deal.alerted?.includes(body.type)) return;
    deal.alerted = [...(deal.alerted ?? []), body.type];
    save();
    alert(body, summary);
  }

  function takenBy(deal: Deal, jobId: string): boolean {
    const holder = Object.values(journal.deals).find((d) => d.id !== deal.id && d.jobMovedTo === undefined && (d.jobId === jobId || d.existingJob?.jobId === jobId));
    if (!holder) return false;
    const deliverBy: string = deal.terms.timing.deliverBy;
    const said = `the seller API named job ${jobId} for this deal, and deal ${holder.id} already holds it, so nothing of that job is delivered for this deal. The guided-pilot fallback: find this deal's own job and name it with POST /deals/${deal.id}/job before ${deliverBy}; otherwise the buyer may reclaim the hold after it`;
    record(deal, { stage: 'start-unknown', lookingForJob: undefined, note: said });
    alert({ type: 'job.taken', commitmentId: deal.id, jobId, holder: holder.id, deliverBy }, said);
    return true;
  }

  function missed(deal: Deal, note: string): void {
    const deliverBy: string = deal.terms.timing.deliverBy;
    record(deal, { stage: 'closed', ready: false, note });
    alertOnce(deal, { type: 'delivery.deadline_passed', commitmentId: deal.id, deliverBy, attempts: deal.refusals ?? 0 }, `${note}. Nothing was delivered, so the seller is not paid for this deal, and the buyer may reclaim the hold; nothing is left for a person to do`);
  }

  const alertsAbort = new AbortController();
  const alertsInFlight = new Set<Promise<void>>();
  function alert(body: { type: string; commitmentId: string; attempt?: number } & Record<string, unknown>, summary: string): void {
    log(`ALERT ${body.commitmentId} ${body.type}${body.attempt === undefined ? '' : ` (attempt ${body.attempt})`}: ${summary}`);
    if (!refusal.callback) return;
    const text = JSON.stringify(body);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (refusal.secret) headers['x-crow-signature'] = `sha256=${createHmac('sha256', refusal.secret).update(text, 'utf8').digest('hex')}`;
    const sent: Promise<void> = fetch(refusal.callback, { method: 'POST', headers, body: text, redirect: 'manual', signal: AbortSignal.any([alertsAbort.signal, AbortSignal.timeout(refusal.timeoutMs)]) })
      .then(async (res) => {
        await res.body?.cancel();
        if (isRedirect(res)) log(`${body.commitmentId} the alert callback answered ${res.status} to ${body.type}, a redirect, which the adapter never follows; the ALERT line is the record.`);
        else if (!res.ok) log(`${body.commitmentId} the alert callback answered ${res.status} to ${body.type}; the ALERT line is the record.`);
      })
      .catch((e: Error & { cause?: { code?: string } }) => {
        if (alertsAbort.signal.aborted) return;
        log(`${body.commitmentId} the alert callback failed for ${body.type}: ${plain(e.message)}${e.cause?.code ? ` (${plain(e.cause.code)})` : ''}; the ALERT line is the record.`);
      })
      .finally(() => alertsInFlight.delete(sent));
    alertsInFlight.add(sent);
  }

  function refuse(deal: Deal, now: number, resultSha256: string, detail: RefusalDetail, why: string): void {
    if (deal.jobMovedTo !== undefined) return;
    const reason = reasonOf(detail, deal.terms.acceptance);
    const changed = JSON.stringify(reason) !== JSON.stringify(deal.reason);
    log(changed ? `${deal.id} REASON refused at ${reasonLine(reason)}` : `${deal.id} still refused, for the same reason (${reason.stage})${reason.checks.length ? '' : `: ${plain(why)}`}.`);
    const deliverBy: string = deal.terms.timing.deliverBy;
    const every = refusal.refetchEverySec;
    const nextFetchAt = every === undefined ? undefined : new Date(now + every * 1000).toISOString();
    const ways = [every === undefined ? null : `fetches the result again at ${nextFetchAt}`, refusal.ready ? `fetches it when you POST /deals/${deal.id}/ready` : null].filter(Boolean);
    const waits = ways.length
      ? `The adapter holds the delivery until ${deliverBy} and ${ways.join(', and ')}`
      : io.journalPath === undefined
        ? `The adapter holds the delivery until ${deliverBy}; set redelivery to have it fetch a fixed report`
        : `The adapter holds the delivery until ${deliverBy}; set redelivery to have it fetch a fixed report, or deliver a fixed file by hand: node examples/check-delivery.ts <terms.json> <file>, then node examples/seal.ts ${io.journalPath} <file> ${deal.id}`;
    if (deal.refusedSha256 === resultSha256) {
      Object.assign(deal, { stage: 'refused', ready: false, nextFetchAt, reason });
      save();
      return;
    }
    const attempt = (deal.refusals ?? 0) + 1;
    record(deal, { stage: 'refused', refusals: attempt, refusedSha256: resultSha256, ready: false, nextFetchAt, reason, note: `the result is not delivered: ${why}. ${waits}` });
    const reasons = [
      ...(typeof detail['refused'] === 'object' && detail['refused'] ? [`REFUSED ${plain(String((detail['refused'] as J).code))}: ${plain(String((detail['refused'] as J).detail))}`] : []),
      ...detail.checks.map(checkLine),
      ...(typeof detail['conversion'] === 'string' ? [`NOT CONVERTED ${plain(detail['conversion'])}`] : []),
      ...(typeof detail['files'] === 'string' ? [`FILES NOT ADDED ${plain(detail['files'])}`] : []),
    ];
    emit('delivery.refused', { commitmentId: deal.id, attempt, failedChecks: Array.isArray((detail as J).checks) ? (detail as J).checks.filter((x: J) => x.outcome !== 'pass').map((x: J) => String(x.checkId)) : [], refusedCode: (detail as J).refused?.code ?? null });
    alert({ type: 'delivery.refused', commitmentId: deal.id, deliverBy, attempt, ...detail, nextFetchAt: nextFetchAt ?? null }, `${reasons.join('; ') || plain(why)}. ${waits}.`);
  }

  let closed = false;
  let running: Promise<void> | undefined;
  let again = false;
  const lastError = new Map<string, string>();
  let firstPass = true;
  let mandateCheckedAt = Date.now();
  async function pass(): Promise<void> {
    const full = firstPass;
    firstPass = false;
    let now: Promise<number> | undefined;
    const passNow = () => (now ??= seller.settlementNow());
    if (!perDeal && Date.now() - mandateCheckedAt >= 60_000) {
      mandateCheckedAt = Date.now();
      try {
        await ensureMandate(await passNow());
        lastError.delete('mandate');
      } catch (e) {
        const message = plain(told(e));
        if (lastError.get('mandate') !== message) log(`The mandate check failed: ${message}. The adapter tries again in a minute.`);
        lastError.set('mandate', message);
      }
    }
    if (inboxReader) {
      try {
        await answerRequests(passNow);
        lastError.delete('inbox');
      } catch (e) {
        const message = plain(told(e));
        if (lastError.get('inbox') !== message) log(`The inbox pass failed: ${message}. The adapter tries again at the next poll.`);
        lastError.set('inbox', message);
      }
    }
    for (const deal of Object.values(journal.deals)) {
      if (closed) return;
      if (!watched(deal)) continue;
      if (refunding.has(deal.id)) continue;
      advancing.add(deal.id);
      try {
        await advance(deal, passNow, full);
        lastError.delete(deal.id);
      } catch (e) {
        const message = plain(told(e));
        if (!closed && lastError.get(deal.id) !== message && wordsIn(e)) log(wordsIn(e)!);
        if (!closed && lastError.get(deal.id) !== message) log(`${deal.id} waits at ${deal.stage}: ${message}. The adapter tries again at the next poll.`);
        lastError.set(deal.id, message);
      } finally {
        advancing.delete(deal.id);
      }
    }
  }
  async function answerRequests(passNow: () => Promise<number>): Promise<void> {
    const seen = (journal.inbox ??= {});
    const { rows, failures, more } = await inboxReader!.list();
    for (const api of operators) {
      const host = new URL(api).host;
      const key = `inbox pages ${host}`;
      if (!more.includes(host)) lastError.delete(key);
      else if (!lastError.has(key)) {
        log(`The inbox at ${host} holds more requests than one pass reads; the adapter reads the newest at every poll and the older ones over the next polls.`);
        lastError.set(key, host);
      }
    }
    for (const f of failures) {
      const key = `inbox ${f.split(':')[0]}`;
      if (lastError.get(key) !== f) log(`The inbox at ${f} could not be read; the adapter lists the other operators and tries again at the next poll.`);
      lastError.set(key, f);
    }
    const now = await passNow();
    let changed = false;
    for (const [id, e] of Object.entries(seen)) {
      if (Date.parse(e.expiresAt ?? e.at) + 86_400_000 < now) {
        delete seen[id];
        changed = true;
      }
    }
    const settled = (e: InboxEntry | undefined) => e !== undefined && !(e.outcome === 'waiting' && Date.parse(e.retryAt ?? '') <= now);
    const busyFor = (id: string, e: unknown, expiresAt: string, at: string): boolean => {
      const busy = e instanceof Refused ? e.busy : undefined;
      if (!busy) return false;
      const attempts = (seen[id]?.attempts ?? 0) + 1;
      const next = inboxRetry(attempts, busy.retryAfterSec, now, Date.parse(expiresAt));
      if ('giveUp' in next) {
        const why = `${next.giveUp} (${plain(busy.message).slice(0, 120)})`;
        seen[id] = { at, outcome: 'ignored', why, expiresAt, attempts };
        log(`Request ${id} gets no offer: ${why}.`);
        emit('request.ignored', { requestId: id, why });
        return true;
      }
      seen[id] = { at, outcome: 'waiting', why: plain(busy.message).slice(0, 160), expiresAt, attempts, retryAt: new Date(next.retryAt).toISOString() };
      log(`Request ${id} waits: ${plain(busy.message)}. The adapter asks again in ${next.delaySec} s (attempt ${attempts + 1} of at most ${INBOX_QUOTE_ATTEMPTS}, before the request expires at ${expiresAt}).`);
      emit('request.waiting', { requestId: id, attempts, retryAt: seen[id]!.retryAt });
      return true;
    };
    for (const row of rows) {
      if (closed) break;
      if (changed) save();
      changed = false;
      if (typeof row.id === 'string' && settled(seen[row.id])) continue;
      const r = await readRow(row, { domain: inboxDomain!, to: seller.address, now, secretKey: intake!.secretKey });
      if (settled(seen[r.id])) continue;
      const at = new Date().toISOString();
      if (!r.ok) {
        seen[r.id] = { at, outcome: 'ignored', why: r.why };
        changed = true;
        log(`Request ${r.id} is ignored: ${r.why}.`);
        emit('request.ignored', { requestId: r.id, why: r.why });
        continue;
      }
      if ('note' in r) {
        const from = String(row.request.from).toLowerCase();
        const waiting = Object.values(seen).filter((x) => x.outcome === 'note');
        const why = waiting.length >= NOTES_KEPT ? `${NOTES_KEPT} notes wait already` : waiting.filter((x) => x.from === from).length >= NOTES_PER_SENDER ? `${NOTES_PER_SENDER} notes from its sender wait already` : undefined;
        seen[r.id] = why === undefined ? { at, outcome: 'note', expiresAt: r.expiresAt, from, note: r.note } : { at, outcome: 'ignored', why, expiresAt: r.expiresAt };
        changed = true;
        log(why === undefined ? `Note ${r.id} from ${from} waits: read it ${inbox!.approve === 'manual' ? 'at GET /inbox' : 'with node examples/note.ts read and this seller\'s key'}. It binds nobody.` : `Note ${r.id} from ${from} is dropped: ${why}.`);
        emit(why === undefined ? 'note.received' : 'request.ignored', { requestId: r.id, ...(why === undefined ? { from } : { why }) });
        continue;
      }
      const p = r.proposal;
      const made = Object.values(journal.deals).find((d) => d.requestId === r.id);
      if (made) {
        seen[r.id] = { at, outcome: 'offered', commitmentId: made.id, expiresAt: r.expiresAt, from: String(row.request.from).toLowerCase(), proposal: p, price: made.terms.price };
        changed = true;
        log(`Request ${r.id} has its offer ${made.id} already.`);
        continue;
      }
      if (inbox!.approve === 'manual') {
        try {
          const catalogue = await catalogueFor(p.buyer, p.scope, p.options);
          seen[r.id] = { at, outcome: 'pending', expiresAt: r.expiresAt, from: String(row.request.from).toLowerCase(), proposal: p, catalogue };
          log(`Request ${r.id} waits for your approval: ${p.buyer} (from ${String(row.request.from).toLowerCase()}) proposes ${p.price.amount} base units; your price is ${catalogue.amount}. Approve or decline it at GET /inbox, or POST /requests/${r.id}/approve or /decline.`);
          emit('request.held', { requestId: r.id, proposed: p.price, catalogue });
        } catch (e) {
          if (e instanceof Refused && e.status === 503) continue;
          if (busyFor(r.id, e, r.expiresAt, at)) {
            changed = true;
            continue;
          }
          const why = plain(told(e)).slice(0, 300);
          const sellerReason = e instanceof Refused ? e.sellerReason : undefined;
          seen[r.id] = { at, outcome: 'ignored', why, expiresAt: r.expiresAt, ...(sellerReason ? { sellerReason } : {}) };
          log(`Request ${r.id} from ${p.buyer} is not held: ${why}.`);
          emit('request.ignored', { requestId: r.id, why });
          if (sellerReason) {
            save();
            const declineSent = await declineWith(r.id, String(row.request.from), p, r.expiresAt, sellerReason, now);
            if (declineSent) seen[r.id] = { ...seen[r.id]!, declineSent };
          }
        }
        changed = true;
        continue;
      }
      let countered = false;
      try {
        const answer = await offerFor(p.buyer, p.buyerEncryptionPublicKey, p.buyerPaymentAddress, p.scope, p.options, {
          nonce: r.id as Hex,
          requestId: r.id,
          price: (catalogue) => {
            const d = priceFor(p.price, catalogue, inbox!.floor!);
            countered = d.countered;
            return d.price;
          },
        });
        seen[r.id] = { at, outcome: countered ? 'countered' : 'offered', commitmentId: answer.commitmentId, expiresAt: r.expiresAt };
        log(`Request ${r.id} from ${p.buyer} proposed ${p.price.amount} base units; ${countered ? `below the floor, so the offer ${answer.commitmentId} counters at the catalogue price ${answer.price.amount}` : `the offer ${answer.commitmentId} takes that price`}.`);
        emit('request.answered', { requestId: r.id, commitmentId: answer.commitmentId, proposed: p.price, price: answer.price, countered });
      } catch (e) {
        if (e instanceof Refused && e.status === 503) {
          log(`Request ${r.id} waits: ${plain(e.message)}. The adapter tries again at the next poll.`);
          continue;
        }
        if (busyFor(r.id, e, r.expiresAt, at)) {
          changed = true;
          continue;
        }
        const why = plain(told(e)).slice(0, 300);
        const sellerReason = e instanceof Refused ? e.sellerReason : undefined;
        seen[r.id] = { at, outcome: 'ignored', why, expiresAt: r.expiresAt, ...(sellerReason ? { sellerReason } : {}) };
        log(`Request ${r.id} from ${p.buyer} gets no offer: ${why}.`);
        emit('request.ignored', { requestId: r.id, why });
        if (sellerReason) {
          save();
          const declineSent = await declineWith(r.id, String(row.request.from), p, r.expiresAt, sellerReason, now);
          if (declineSent) seen[r.id] = { ...seen[r.id]!, declineSent };
        }
      }
      changed = true;
    }
    if (changed) save();
  }

  const wake = () => {
    if (closed) return;
    if (running) return void (again = true);
    running = (async () => {
      do {
        again = false;
        await pass();
      } while (again && !closed);
    })().finally(() => (running = undefined));
  };

  type Send = (status: number, body: unknown, headers?: Record<string, string>) => Response;

  const approving = new Set<string>();
  const statusOf = (e: InboxEntry): string => (e.outcome === 'countered' ? 'offered' : e.outcome);
  async function declineWith(id: string, from: string | undefined, p: { buyerEncryptionPublicKey: string }, expiresAt: string | undefined, reason: string, now: number): Promise<InboxEntry['declineSent']> {
    const seen = (journal.inbox ??= {});
    const sentToday = Object.values(seen).filter((x) => x.declineSent && x.declineSent.accepted > 0 && Date.parse(x.declineSent.at) > Date.now() - 86_400_000).length;
    if (sentToday >= DECLINES_PER_DAY) {
      log(`Request ${id}: no decline is sent: ${DECLINES_PER_DAY} were sent in the last 24 hours.`);
      return undefined;
    }
    if (!from || !expiresAt || !(Date.parse(expiresAt) > now + 60_000)) {
      log(`Request ${id}: no decline is sent: the request ${!from ? 'names no sender' : 'expires within a minute'}.`);
      return undefined;
    }
    try {
      const sent = await sendDecline({ operators, key: sellerKey, domain: inboxDomain!, from: seller.address, to: from, buyerEncryptionPublicKey: p.buyerEncryptionPublicKey, requestId: id, reason, expiresAt });
      log(`Request ${id}: the decline ${sent.id} with your reason went to ${from}: ${sent.statuses.join(', ')}.`);
      emit('request.decline_sent', { requestId: id, accepted: sent.accepted });
      return { id: sent.id, accepted: sent.accepted, at: new Date().toISOString() };
    } catch (e) {
      log(`Request ${id}: the decline was not sent: ${plain(told(e)).slice(0, 200)}.`);
      return undefined;
    }
  }
  let sendingNotes = 0;
  async function notesRoute(req: Request, path: string, seen: Record<string, InboxEntry>, now: number, json: (status: number, body: unknown) => Response): Promise<Response> {
    if (path !== '/notes') {
      const id = /^\/notes\/(0x[0-9a-f]{64})\/dismiss$/.exec(path)?.[1];
      if (!id || req.method !== 'POST') return json(404, { type: 'not_found', detail: 'GET /notes, POST /notes or POST /notes/<noteId>/dismiss' });
      const e = seen[id];
      if (e?.outcome !== 'note') return json(404, { type: 'not_found', detail: `no note ${id} waits here` });
      seen[id] = { at: e.at, outcome: 'ignored', why: 'dismissed', ...(e.expiresAt === undefined ? {} : { expiresAt: e.expiresAt }) };
      save();
      return json(200, { noteId: id, status: 'dismissed' });
    }
    if (req.method === 'GET') {
      const items = Object.entries(seen).filter(([, e]) => e.outcome === 'note').map(([id, e]) => ({ noteId: id, from: e.from, receivedAt: e.at, expiresAt: e.expiresAt, ...e.note! })).sort((a, b) => (a.receivedAt < b.receivedAt ? 1 : -1));
      return json(200, { items });
    }
    if (req.method !== 'POST') return json(405, { type: 'method_not_allowed', detail: 'GET /notes lists the notes, and POST /notes sends one' });
    const text = await req.text();
    const shape = 'the body is {"to": "0x<address>", "toKey": "<x25519 key>", "text": "<your words>", "about": "0x<deal or request ID, optional>"}';
    if (text.length > 65_536) return json(413, { type: 'payload_too_large', detail: 'the body is at most 65,536 characters' });
    let body: J;
    try {
      body = JSON.parse(text);
    } catch {
      return json(400, { type: 'invalid_body', detail: shape });
    }
    if (!isRecord(body) || Object.keys(body).some((k) => !['to', 'toKey', 'text', 'about'].includes(k))) return json(400, { type: 'invalid_body', detail: shape });
    if (Object.values(seen).filter((x) => x.outcome === 'note-sent' && Date.parse(x.at) > Date.now() - 86_400_000).length + sendingNotes >= NOTES_PER_DAY) return json(429, { type: 'rate_limited', detail: `this seller sends at most ${NOTES_PER_DAY} notes in 24 hours` });
    const expiresAt = new Date(Math.floor(now / 1000) * 1000 + NOTE_DAYS * 86_400_000).toISOString().replace('.000Z', 'Z');
    let sent: Posted;
    sendingNotes++;
    try {
      sent = await sendNote({ operators, key: sellerKey, domain: inboxDomain!, from: seller.address, to: String(body.to), toKey: String(body.toKey), expiresAt, note: { text: body.text, replyKey: intake!.publicKey, ...(body.about === undefined ? {} : { about: body.about }) } });
      if (sent.accepted > 0) seen[sent.id] = { at: new Date().toISOString(), outcome: 'note-sent', expiresAt };
    } catch (e) {
      return json(400, { type: 'invalid_body', detail: plain(told(e)).slice(0, 300) });
    } finally {
      sendingNotes--;
    }
    if (sent.accepted === 0) return json(502, { type: 'not_sent', detail: `no operator took the note: ${sent.statuses.join(', ')}` });
    save();
    log(`Note ${sent.id} went to ${String(body.to).toLowerCase()}: ${sent.statuses.join(', ')}.`);
    emit('note.sent', { requestId: sent.id, accepted: sent.accepted });
    return json(200, { noteId: sent.id, accepted: sent.accepted, expiresAt });
  }
  async function inboxRoute(req: Request, path: string): Promise<Response | undefined> {
    if (inbox?.approve !== 'manual') return undefined;
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });
    if (path === '/inbox') {
      if (req.method !== 'GET') return json(405, { type: 'method_not_allowed', detail: 'GET /inbox serves the approval page' });
      return new Response(INBOX_PAGE, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'", 'x-content-type-options': 'nosniff' } });
    }
    if (path !== '/notes' && !path.startsWith('/notes/') && path !== '/requests' && !path.startsWith('/requests/')) return undefined;
    if (!bearerOk(req, approvers)) return json(401, { type: 'unauthorized', detail: `this route needs Authorization: Bearer <a credential from ${inbox.approveAuth!.env}>` }, { 'www-authenticate': 'Bearer realm="requests"' });
    const seen = (journal.inbox ??= {});
    const now = await seller.settlementNow();
    if (path === '/notes' || path.startsWith('/notes/')) return notesRoute(req, path, seen, now, json);
    if (path === '/requests') {
      if (req.method !== 'GET') return json(405, { type: 'method_not_allowed', detail: 'GET /requests lists the requests' });
      const items = Object.entries(seen)
        .filter(([, e]) => e.proposal !== undefined)
        .map(([id, e]) => ({ requestId: id, status: statusOf(e) === 'pending' && Date.parse(e.expiresAt ?? '') <= now ? 'expired' : statusOf(e), from: e.from, buyer: e.proposal!.buyer, scope: e.proposal!.scope, ...(e.proposal!.options === undefined ? {} : { options: e.proposal!.options }), ...(e.proposal!.want === undefined ? {} : { want: e.proposal!.want }), proposed: e.proposal!.price, catalogue: e.catalogue, ...(e.price ? { price: e.price } : {}), ...(e.commitmentId ? { commitmentId: e.commitmentId } : {}), ...(e.by ? { by: e.by } : {}), ...(e.sellerReason ? { sellerReason: e.sellerReason, buyerTold: Boolean(e.declineSent && e.declineSent.accepted > 0) } : {}), receivedAt: e.at, expiresAt: e.expiresAt }))
        .sort((a, b) => (a.receivedAt < b.receivedAt ? 1 : -1));
      return json(200, { items });
    }
    const m = /^\/requests\/(0x[0-9a-f]{64})\/(approve|decline)$/.exec(path);
    if (!m) return json(404, { type: 'not_found', detail: 'POST /requests/<requestId>/approve or /decline' });
    if (req.method !== 'POST') return json(405, { type: 'method_not_allowed', detail: 'this route takes POST' });
    const id = m[1]!;
    const e = seen[id];
    if (!e || e.proposal === undefined) return json(404, { type: 'not_found', detail: `no request ${id} waits here` });
    let body: J = {};
    const text = await req.text();
    if (text.length > 4096) return json(413, { type: 'payload_too_large', detail: 'the body is at most 4096 bytes' });
    if (text.trim() !== '') {
      try {
        body = JSON.parse(text);
      } catch {
        return json(400, { type: 'invalid_body', detail: 'the body is {}, or {"price": "<base units>", "by": "<who>"}' });
      }
    }
    const byOk = (v: J) => v === undefined || (typeof v === 'string' && /^[\x20-\x7e]{1,200}$/.test(v));
    if (!isRecord(body) || !byOk(body.by)) return json(400, { type: 'invalid_body', detail: 'by, when given, is up to 200 printable ASCII characters naming who decided' });
    const by = typeof body.by === 'string' ? { by: body.by } : {};
    if (m[2] === 'decline') {
      if (body.reason !== undefined && body.reason !== null && typeof body.reason !== 'string') return json(400, { type: 'invalid_body', detail: 'reason, when given, is text for the buyer: at most 200 characters are kept' });
      const reason = quotedWords(body.reason);
      if (e.outcome !== 'pending') return json(409, { type: 'invalid_state', detail: `request ${id} is ${statusOf(e)}` });
      seen[id] = { ...e, ...by, outcome: 'declined', at: new Date().toISOString(), ...(reason === undefined ? {} : { sellerReason: reason }) };
      save();
      log(`Request ${id} is declined${body.by ? ` by ${plain(body.by)}` : ''}: no offer is sent${reason === undefined ? ', and nothing tells the buyer' : ''}.`);
      emit('request.declined', { requestId: id });
      const declineSent = reason === undefined ? undefined : await declineWith(id, e.from, e.proposal, e.expiresAt, reason, now);
      if (declineSent) {
        seen[id] = { ...seen[id]!, declineSent };
        save();
      }
      return json(200, { requestId: id, status: 'declined', ...(reason === undefined ? {} : { sellerReason: reason, buyerTold: Boolean(declineSent && declineSent.accepted > 0) }) });
    }
    if (e.outcome === 'offered' || e.outcome === 'countered') return json(200, { requestId: id, status: 'offered', commitmentId: e.commitmentId, price: e.price });
    if (e.outcome !== 'pending') return json(409, { type: 'invalid_state', detail: `request ${id} is ${statusOf(e)}` });
    if (!(Date.parse(e.expiresAt ?? '') > now)) return json(409, { type: 'deadline_passed', detail: `request ${id} expired at ${e.expiresAt}` });
    if (Object.keys(body).some((k) => k !== 'price' && k !== 'by') || (body.price !== undefined && (typeof body.price !== 'string' || !BASE_UNITS.test(body.price)))) return json(400, { type: 'invalid_body', detail: 'the body is {} or {"price": "<base units as a decimal string>"}' });
    const p = e.proposal;
    const sameToken = p.price.token.toLowerCase() === token.id.toLowerCase();
    if (body.price === undefined && !sameToken) return json(400, { type: 'invalid_body', detail: `the proposal is in ${plain(p.price.token).slice(0, 60)}, not ${token.id}: approve with {"price": "<base units>"}` });
    const amount: string = body.price ?? p.price.amount;
    if (approving.has(id)) return json(409, { type: 'in_progress', detail: `request ${id} is being offered now` });
    approving.add(id);
    try {
      const answer = await offerFor(p.buyer, p.buyerEncryptionPublicKey, p.buyerPaymentAddress, p.scope, p.options, { nonce: id as Hex, requestId: id, price: (catalogue) => ({ token: catalogue.token, amount }) });
      seen[id] = { ...e, ...by, outcome: 'offered', commitmentId: answer.commitmentId, price: answer.price, at: new Date().toISOString() };
      save();
      log(`Request ${id} is approved${body.by ? ` by ${plain(body.by)}` : ''}: the offer ${answer.commitmentId} to ${p.buyer} is ${answer.price.amount} base units.`);
      emit('request.answered', { requestId: id, commitmentId: answer.commitmentId, proposed: p.price, price: answer.price, approved: true });
      return json(200, { requestId: id, status: 'offered', commitmentId: answer.commitmentId, price: answer.price, expiresAt: answer.expiresAt });
    } catch (err) {
      if (err instanceof Refused) return json(err.status, err.body(), err.headers);
      throw err;
    } finally {
      approving.delete(id);
    }
  }
  const send: Send = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });

  function readySignal(req: Request, commitmentId: string): Response {
    if (req.method !== 'POST') return send(405, { type: 'method_not_allowed', detail: 'this route takes POST' });
    if (!bearerOk(req, refusal.ready!)) return send(401, { type: 'unauthorized', detail: 'this route needs Authorization: Bearer <credential>' }, { 'www-authenticate': 'Bearer realm="ready"' });
    const id = commitmentId.toLowerCase();
    const deal = Object.hasOwn(journal.deals, id) ? journal.deals[id]! : undefined;
    if (!deal) return send(404, { type: 'not_found', detail: 'this adapter holds no such deal' });
    if (deal.stage !== 'refused') return send(409, { type: 'not_waiting', detail: `the deal is ${deal.stage}, not waiting for a fixed report` });
    deal.ready = true;
    save();
    log(`${id} the seller says a fixed report is ready; the adapter fetches the result now.`);
    wake();
    return send(202, { commitmentId: id, stage: deal.stage, detail: 'the adapter fetches the result again now' });
  }

  async function jobNamed(req: Request, commitmentId: string): Promise<Response> {
    if (req.method !== 'POST') return send(405, { type: 'method_not_allowed', detail: 'this route takes POST' });
    if (!bearerOk(req, refusal.ready!)) return send(401, { type: 'unauthorized', detail: 'this route needs Authorization: Bearer <credential>' }, { 'www-authenticate': 'Bearer realm="job"' });
    const bytes = await bodyOf(req, 4096);
    if (bytes === null) return send(413, { type: 'too_large', detail: 'the body is a JSON object with one jobId' });
    let body: J;
    try {
      body = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return send(400, { type: 'invalid_body', detail: 'the body is JSON: {"jobId": "<the job\'s ID>"}' });
    }
    let jobId: unknown = isRecord(body) ? body.jobId : undefined;
    if (Number.isSafeInteger(jobId) && (jobId as number) >= 0) jobId = String(jobId);
    if (typeof jobId !== 'string' || !/^[\x21-\x7e]{1,200}$/.test(jobId)) return send(400, { type: 'invalid_body', detail: 'jobId is the job\'s ID: 1 to 200 printable characters, or a whole number' });
    const existing: unknown = body.existing;
    const fromRaw: unknown = body.from;
    if (existing !== undefined && typeof existing !== 'boolean') return send(400, { type: 'invalid_body', detail: 'existing is true or false' });
    if (fromRaw !== undefined && (existing !== true || typeof fromRaw !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(fromRaw))) return send(400, { type: 'invalid_body', detail: 'from, with existing true, is the commitment ID of the deal that holds the job' });
    const id = commitmentId.toLowerCase();
    const deal = Object.hasOwn(journal.deals, id) ? journal.deals[id]! : undefined;
    if (!deal) return send(404, { type: 'not_found', detail: 'this adapter holds no such deal' });
    const holderOf = (job: string) => Object.values(journal.deals).find((d) => d.id !== deal.id && d.jobMovedTo === undefined && (d.jobId === job || d.existingJob?.jobId === job));
    if (existing === true) return existingJobNamed(deal, jobId, fromRaw === undefined ? undefined : (fromRaw.toLowerCase() as Hex), holderOf);
    if (deal.stage !== 'start-unknown') return send(409, { type: 'not_waiting', detail: `the deal is ${deal.stage}, not waiting for its job's ID` });
    const holder = holderOf(jobId);
    if (holder) return send(409, { type: 'job_taken', detail: `job ${jobId} belongs to another deal in this journal, ${holder.id}` });
    record(deal, { stage: 'started', jobId, lookingForJob: undefined, note: `job ${jobId}, named by the seller's operator` });
    wake();
    return send(202, { commitmentId: id, stage: deal.stage, jobId });
  }

  async function existingJobNamed(deal: Deal, jobId: string, from: Hex | undefined, holderOf: (job: string) => Deal | undefined): Promise<Response> {
    const id = deal.id;
    const open = () => deal.stage === 'offered' || (deal.stage === 'starting' && !(deal.startAttempts! > 0));
    if (deal.stage !== 'offered') return send(409, { type: 'not_waiting', detail: `the deal is ${deal.stage}: an existing job is named only before the deal is funded, while no start has been sent` });
    const named = deal.existingJob?.jobId ?? (attaching.has(id) ? '(being checked)' : undefined);
    if (named !== undefined) return send(409, { type: 'already_named', detail: `the deal already has job ${named} named` });
    if (!sellerApi.checksJob) return send(409, { type: 'cannot_check', detail: `this seller cannot check an existing job: ${sellerApi.checksJobNot}` });
    const taken = (): Response | undefined => {
      const holder = holderOf(jobId);
      if (!holder) return from === undefined ? undefined : send(409, { type: 'not_holder', detail: `deal ${from} does not hold job ${jobId} in this journal` });
      if (from !== holder.id) return send(409, { type: 'job_taken', detail: `job ${jobId} belongs to deal ${holder.id}; name it as "from" to move the job from that deal` });
      if (holder.stage !== 'refused' && holder.stage !== 'closed') return send(409, { type: 'job_taken', detail: `job ${jobId} belongs to deal ${holder.id}, which is ${holder.stage}: a job moves only from a refused or closed deal` });
      if (advancing.has(holder.id)) return send(409, { type: 'holder_busy', detail: `deal ${holder.id} is being worked on now; send the request again in a few seconds` });
      return undefined;
    };
    const before = taken();
    if (before) return before;
    attaching.add(id);
    let job: Awaited<ReturnType<typeof sellerApi.result>> | 'checked';
    try {
      job = await sellerApi.result({ commitmentId: id, quoteId: deal.quoteId, jobId, buyer: deal.terms.buyer, scope: deal.scope, options: deal.options });
    } catch (e) {
      if (e instanceof WrongWorkspace) return send(409, { type: 'wrong_workspace', detail: plain(e.message) });
      if (e instanceof WrongScope) return send(409, { type: 'wrong_scope', detail: plain(e.message) });
      if (e instanceof FilesNotAdded) job = 'checked';
      else return send(502, { type: 'seller_api', detail: `the job could not be read: ${plain(told(e))}` });
    } finally {
      attaching.delete(id);
    }
    if (job !== 'checked' && job.state === 'running') return send(409, { type: 'not_finished', detail: `job ${jobId} is not done${job.status ? ` (${plain(job.status)})` : ''}: name a finished job` });
    if (job !== 'checked' && job.state === 'failed') return send(409, { type: 'job_failed', detail: `job ${jobId} failed (${plain(job.status)})` });
    if (!open()) return send(409, { type: 'not_waiting', detail: `the deal became ${deal.stage} while the job was read; nothing was named` });
    if (deal.existingJob) return send(409, { type: 'already_named', detail: `the deal already has job ${deal.existingJob.jobId} named` });
    const after = taken();
    if (after) return after;
    const holder = from === undefined ? undefined : holderOf(jobId);
    deal.existingJob = { jobId, ...(holder ? { from: holder.id } : {}), at: new Date().toISOString() };
    if (holder) record(holder, { stage: 'closed', ready: false, jobMovedTo: id, note: `its job ${jobId} moved to deal ${id}, named by the seller's operator; this deal delivers nothing, and its buyer may reclaim the hold after deliverBy ${holder.terms.timing.deliverBy}` });
    else save();
    log(`${id} job ${jobId} is named as an existing job by the seller's operator${holder ? `, moved from deal ${holder.id}` : ''}; once funded, the deal follows it and sends no start.`);
    emit('job.attached', { commitmentId: id, from: holder?.id ?? null });
    wake();
    return send(202, { commitmentId: id, stage: deal.stage, jobId, ...(holder ? { from: holder.id } : {}) });
  }

  function dealState(req: Request, commitmentId: string): Response {
    if (req.method !== 'GET') return send(405, { type: 'method_not_allowed', detail: 'this route takes GET' });
    const none = () => send(404, { type: 'not_found', detail: 'this adapter holds no such deal' });
    if (perDeal && !(refusal.ready && bearerOk(req, refusal.ready))) return none();
    const id = commitmentId.toLowerCase();
    const deal = Object.hasOwn(journal.deals, id) ? journal.deals[id]! : undefined;
    if (!deal) return none();
    const quiet = deal.terms.disclosure?.level !== 'public' && !(refusal.ready && bearerOk(req, refusal.ready));
    const why = quiet ? undefined : publicRefusal(deal, true);
    return send(200, { commitmentId: id, stage: deal.stage, ...(why === undefined ? {} : { refusal: why }) });
  }

  const DELIVERY_REQUEST_MAX_AGE_SEC = 300;
  const SHARE_REFUSAL_MS = 10_000;
  const SHARE_REQUESTS_PER_MIN = 10;
  const shareDecisions = new Map<string, { until: number; ok: Promise<boolean> }>();
  const shareRequests = new Map<string, number[]>();
  const usedRequests = new Map<string, number>();
  async function mayShare(deal: Deal, mode: 'held-reject' | 'delivered'): Promise<boolean> {
    const id = deal.id;
    const cached = shareDecisions.get(id);
    if (cached && Date.now() < cached.until) return cached.ok;
    const decide = async (): Promise<boolean> => {
      const state = await seller.trusted<string>(`/v1/commitments/${id}`, (x) => stateName(x?.escrowState));
      if (state !== 'Delivered') return false;
      if (mode === 'delivered') return true;
      const terms = deal.terms;
      const at = `/v1/commitments/${id}/judgment`;
      const record = terms.disclosure.level === 'private' ? await signerOf(deal).trustedPrivate<J>(at, id as Hex) : await seller.trusted<J>(at, (x) => x);
      const body = { ...record };
      delete body.recordHash;
      delete body.signature;
      delete body.recordUri;
      if (record?.role !== 'primary' || record?.aggregate?.decision !== 'reject') return false;
      if (String(record.commitmentId).toLowerCase() !== id || String(record.deliveryHash).toLowerCase() !== deliveryHashOf(deal.signedDelivery!.body)) return false;
      if (jcsHash(body) !== String(record.recordHash).toLowerCase()) return false;
      const by = await recoverMessageAddress({ message: { raw: record.recordHash as Hex }, signature: record.signature as Hex }).catch(() => null);
      if (!by || !isAddressEqual(by, terms.adjudication.adjudicator as Hex)) return false;
      const until = holdUntil({ commitment: terms, role: 'primary', deadline: terms.timing.judgeBy }, 'reject', record.decidedAt);
      return until !== null && (await seller.settlementNow()) < Date.parse(until);
    };
    const ok = decide().catch(() => false);
    const entry = { until: Infinity, ok };
    shareDecisions.set(id, entry);
    void ok.then((yes) => {
      entry.until = yes ? 0 : Date.now() + SHARE_REFUSAL_MS;
    });
    return ok;
  }
  async function deliveryShared(req: Request, commitmentId: string): Promise<Response> {
    if (req.method !== 'GET') return send(405, { type: 'method_not_allowed', detail: 'this route takes GET' });
    const none = () => send(404, { type: 'not_found', detail: 'this adapter shares no such delivery with this signer now' });
    const id = commitmentId.toLowerCase();
    const q = new URL(req.url).searchParams;
    const at = Number(q.get('at'));
    const nonce = (q.get('nonce') ?? '').toLowerCase();
    const signature = (q.get('signature') ?? '').toLowerCase();
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(at) || at > nowSec + 5 || nowSec - at > DELIVERY_REQUEST_MAX_AGE_SEC || !/^[0-9a-f]{16,64}$/.test(nonce) || !/^0x[0-9a-f]{130}$/.test(signature)) return none();
    const by = await recoverMessageAddress({ message: `crow.delivery:${id}:${at}:${nonce}`, signature: signature as Hex }).catch(() => null);
    for (const [sig, until] of usedRequests) if (until < nowSec) usedRequests.delete(sig);
    if (!by || usedRequests.has(signature)) return none();
    const deal = Object.hasOwn(journal.deals, id) ? journal.deals[id]! : undefined;
    const mode = c.shareDelivery ?? 'held-reject';
    if (!deal?.signedDelivery || mode === 'never' || !isAddressEqual(by, deal.terms.buyer as Hex)) return none();
    usedRequests.set(signature, at + DELIVERY_REQUEST_MAX_AGE_SEC);
    const recent = (shareRequests.get(id) ?? []).filter((t) => Date.now() - t < 60_000);
    if (recent.length >= SHARE_REQUESTS_PER_MIN && shareDecisions.get(id)?.until !== Infinity) return send(429, { type: 'rate_limited', detail: 'too many delivery requests for this deal; try again in a minute' }, { 'retry-after': '60' });
    recent.push(Date.now());
    shareRequests.set(id, recent);
    if (!(await mayShare(deal, mode))) return none();
    const b = deal.signedDelivery.body;
    log(`${id} told the buyer ${deal.terms.buyer} its delivery's hashes, no envelope (${mode}).`);
    return send(200, {
      commitmentId: id,
      deliveryHash: deliveryHashOf(b),
      attempt: b.attempt,
      plaintextSha256: b.plaintextSha256,
      ...(b.plaintextMime === undefined ? {} : { plaintextMime: b.plaintextMime }),
      ciphertext: b.ciphertext,
      envelopes: Array.isArray(b.encryptedKeys) ? b.encryptedKeys.length : 0,
      note: 'the seller signed a delivery with these hashes; its envelopes are withheld, and the buyer gets its key with its accept',
    });
  }

  const REFUND_REUSE_MS = 600_000;
  const REFUND_VALID_MS = 23 * 3_600_000;
  type Answer = { status: number; body: J };
  const refundAnswer = (id: string, r: NonNullable<Deal['refund']>, replayed: boolean): J => ({
    commitmentId: id,
    settlement: r.body,
    submit: r.path,
    expiresAt: r.body.expiresAt,
    replayed,
    detail: `the seller signed this full refund. The buyer signs buyerSignature over the same MutualSettlement (POST /v1/prepare/settlement with this nonce, these payouts, releaseKey false and this expiresAt gives its typed data), then either party POSTs it with both signatures to ${r.path} before expiresAt`,
  });

  function refundSigned(req: Request, commitmentId: string): Promise<Response> {
    const now = (status: number, body: J, headers?: Record<string, string>) => Promise.resolve(send(status, body, headers));
    if (req.method !== 'POST') return now(405, { type: 'method_not_allowed', detail: 'this route takes POST' });
    if (!bearerOk(req, refusal.ready!)) return now(401, { type: 'unauthorized', detail: 'this route needs Authorization: Bearer <credential>' }, { 'www-authenticate': 'Bearer realm="refund"' });
    const id = commitmentId.toLowerCase();
    const deal = Object.hasOwn(journal.deals, id) ? journal.deals[id]! : undefined;
    if (!deal) return now(404, { type: 'not_found', detail: 'this adapter holds no such deal' });
    const running = refunding.get(id);
    if (running) return running.then((a) => send(a.status, a.body));
    if (remote) return now(409, { type: 'cannot_sign', detail: "this adapter's signer signs offers and deliveries only: sign the refund where the selling key is held" });
    if (advancing.has(id)) return now(409, { type: 'deal_busy', detail: 'the deal is being worked on now; send the request again in a few seconds' });
    if (deal.stage === 'delivering' || deal.stage === 'delivered' || deal.signedDelivery !== undefined) return now(409, { type: 'delivered', detail: `the deal is ${deal.stage}: the seller signs a refund only for a deal it delivered nothing into` });
    const work = (async (): Promise<Answer> => {
      try {
        const t = deal.terms;
        if (commitmentIdOf(t).toLowerCase() !== id) return { status: 409, body: { type: 'terms_mismatch', detail: "the journal's terms for this deal do not hash to its commitment ID; nothing was signed" } };
        if (!/^[1-9][0-9]{0,77}$/.test(String(t.price?.amount))) return { status: 409, body: { type: 'nothing_to_refund', detail: 'the price is 0: a settlement needs a positive payout' } };
        const to = String(t.buyerPaymentAddress).toLowerCase();
        if (!isAddressText(to)) return { status: 409, body: { type: 'terms_mismatch', detail: "the terms name no buyer's payment address; nothing was signed" } };
        const state = await seller.trusted<string>(`/v1/commitments/${id}`, (x) => stateName(x?.escrowState));
        if (state !== 'Held') return { status: 409, body: { type: 'not_held', detail: `every operator reads the deal ${plain(String(state))}: the seller signs a refund only while it is Held, with nothing delivered` } };
        const settlementNow = await seller.settlementNow();
        const kept = deal.refund;
        if (kept && Date.parse(String(kept.body.expiresAt)) - settlementNow >= REFUND_REUSE_MS) return { status: 200, body: refundAnswer(id, kept, true) };
        const signer = signerOf(deal);
        if (signer.address !== String(t.seller).toLowerCase()) return { status: 409, body: { type: 'cannot_sign', detail: `the terms name the seller ${plain(String(t.seller))}, which this adapter's key does not sign for` } };
        const nonce = freshNonce().toLowerCase() as Hex;
        const expiresAt = new Date(Math.floor((settlementNow + REFUND_VALID_MS) / 1000) * 1000).toISOString().replace('.000Z', 'Z');
        const payouts = [{ to, amount: { token: t.price.token, amount: t.price.amount } }];
        let signed: { path: string; body: J } | undefined;
        const why: string[] = [];
        for (const api of signer.sources()) {
          try {
            const prepared = await signer.call('POST', '/v1/prepare/settlement', { commitmentId: id, nonce, payouts, releaseKey: false, expiresAt }, api);
            const { path, body } = await signer.sign(prepared, { kind: 'settlement', terms: t, payouts, releaseKey: false, deliveryHash: null, nonce });
            const message = { type: 'MutualSettlement', commitmentId: body.commitmentId, deliveryHash: body.deliveryHash, payouts: body.payouts, releaseKey: body.releaseKey, nonce: body.nonce, expiresAt: body.expiresAt };
            const full = body.payouts?.length === 1 && String(body.payouts[0].to).toLowerCase() === to && body.payouts[0].amount?.token === t.price.token && body.payouts[0].amount?.amount === t.price.amount;
            const by = typeof body.sellerSignature === 'string' ? await recoverTypedDataAddress({ ...typedOf('MutualSettlement', message, signer.domain), signature: body.sellerSignature as Hex }) : undefined;
            if (!full || body.releaseKey !== false || body.deliveryHash !== null || body.buyerSignature !== null || String(body.commitmentId).toLowerCase() !== id || body.nonce !== nonce || body.expiresAt !== expiresAt || !by || !isAddressEqual(by, t.seller as Hex)) {
              throw new Error(`the signed settlement is not the full refund to the buyer, valid until ${expiresAt}, that this seller asked for`);
            }
            signed = { path, body };
            break;
          } catch (e) {
            why.push(`${new URL(api).host}: ${plain(told(e))}`);
          }
        }
        if (!signed) {
          log(`${id} no refund was signed: ${why.join('; ')}.`);
          return { status: 502, body: { type: 'not_signed', detail: `no operator prepared the refund this seller asks for, so nothing was kept or sent (${why.join('; ')})` } };
        }
        const { path, body } = signed;
        deal.refund = { path, body, at: new Date().toISOString() };
        log(`${id} the seller signed a full refund: ${t.price.amount} base units of ${plain(String(t.price.token))} to the buyer's payment address ${to}, no delivery named, no key released, nonce ${nonce}, valid until ${expiresAt}. The buyer signs buyerSignature over the same message, and either party submits it to ${path}. The signed settlement: ${jcs(body)}`);
        emit('refund.signed', { commitmentId: id });
        alert({ type: 'refund.signed', commitmentId: id, expiresAt }, `the seller signed a full refund of ${t.price.amount} base units to the buyer's payment address ${to}, valid until ${expiresAt}; the deal is closed and delivers nothing`);
        if (OPEN_STAGES.includes(deal.stage)) record(deal, { stage: 'closed', ready: false, note: `the seller signed a full refund to the buyer, valid until ${expiresAt}; this deal delivers nothing, and if the refund is not submitted its buyer may reclaim the hold after deliverBy ${t.timing.deliverBy}` });
        else save();
        return { status: 200, body: refundAnswer(id, deal.refund, false) };
      } catch (e) {
        log(`${id} no refund was signed: ${plain(told(e))}.`);
        return { status: 502, body: { type: 'not_signed', detail: `no refund was signed: ${plain(told(e))}` } };
      }
    })().finally(() => refunding.delete(id));
    refunding.set(id, work);
    return work.then((a) => send(a.status, a.body));
  }

  async function handle(req: Request, path: string = new URL(req.url).pathname): Promise<Response> {
    const fromInbox = await inboxRoute(req, path);
    if (fromInbox) return fromInbox;
    if (path === '/defaults' && req.method === 'GET') return new Response(defaults, { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'max-age=300' } });
    const readyFor = refusal.ready ? /^\/deals\/(0x[0-9a-fA-F]{64})\/ready$/.exec(path)?.[1] : undefined;
    if (readyFor) return readySignal(req, readyFor);
    const jobFor = refusal.ready ? /^\/deals\/(0x[0-9a-fA-F]{64})\/job$/.exec(path)?.[1] : undefined;
    if (jobFor) return jobNamed(req, jobFor).catch(() => send(400, { type: 'invalid_body', detail: 'the body could not be read' }));
    const refundFor = refusal.ready ? /^\/deals\/(0x[0-9a-fA-F]{64})\/refund$/.exec(path)?.[1] : undefined;
    if (refundFor) return refundSigned(req, refundFor);
    const deliveryFor = /^\/deals\/(0x[0-9a-fA-F]{64})\/delivery$/.exec(path)?.[1];
    if (deliveryFor) return deliveryShared(req, deliveryFor);
    const dealFor = /^\/deals\/(0x[0-9a-fA-F]{64})$/.exec(path)?.[1];
    if (dealFor) return dealState(req, dealFor);
    if (path !== '/quote') return send(404, { type: 'not_found', detail: 'this adapter serves POST /quote, GET /defaults and GET /deals/<commitmentId>' });
    if (req.method !== 'POST') return send(405, { type: 'method_not_allowed', detail: 'this adapter serves POST /quote' });
    const refused = admit(req);
    if (refused) {
      emit('quote.refused', { status: refused.status, reason: refused.type, ms: 0 });
      return send(refused.status, { type: refused.type, detail: refused.message }, refused.headers);
    }
    const asked = Date.now();
    try {
      const { answer, replayed } = await quote(req);
      emit('quote.answered', { commitmentId: answer.commitmentId, ms: Date.now() - asked, replayed });
      return send(200, answer, replayed ? { 'idempotent-replayed': 'true' } : {});
    } catch (err) {
      const e = err as Error;
      emit('quote.refused', { status: e instanceof Refused ? e.status : 500, reason: e instanceof Refused ? e.type : 'internal', ...(e instanceof Refused && e.priceCause ? { cause: e.priceCause.code } : {}), ms: Date.now() - asked });
      if (e instanceof Refused) return send(e.status, e.body(), e.headers);
      log(`Quote failed: ${plain(e.message)}.`);
      return send(500, { type: 'internal', detail: 'the adapter could not answer' });
    }
  }

  return {
    handle,
    wake,
    idle: async () => {
      while (running) await running;
    },
    hasOpen: () => Object.values(journal.deals).some(watched),
    deals: () => structuredClone(Object.values(journal.deals)),
    refusals: () =>
      Object.values(journal.deals)
        .map((d) => publicRefusal(d, false))
        .filter((r): r is PublicRefusal => r !== undefined)
        .sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0)),
    pollMs: c.pollMs,
    address: seller.address,
    perDealKeys: perDeal,
    chainId: pin.domain.chainId,
    ...(inbox ? { card: cardOf(seller.address, intake!.publicKey, inbox.offers), inboxToken: (api: string) => inboxReader!.token(api) } : {}),
    announce(where: string) {
      log(`Seller adapter for ${perDeal ? `a fresh key each deal, from HOLDBACK_KEY at ${seller.address},` : seller.address} ${where}, ${Object.keys(journal.deals).length} deals.`);
      const source = (yes: boolean) => (yes ? 'from discovery' : 'from the configuration');
      log(`Offers name club ${plain(clubId)} and its adjudicators ${fromDiscovery.club === fromDiscovery.adjudicators ? source(fromDiscovery.club) : `${source(fromDiscovery.adjudicators)}, the club ${source(fromDiscovery.club)}`}: primary ${adjudicators.primary}, fallback ${adjudicators.fallback}, appeal ${adjudicators.appeal}. ${perDeal ? 'Each deal key takes its own mandate from the faucet with its quote' : `The mandate ends ${at(mandateUntil)}${faucet ? '; the faucet renews it' : ''}`}.`);
      log(`A refused result alerts by the log${refusal.callback ? ' and the callback' : ''}${refusal.secret ? ', signed' : ''}; the adapter fetches it again ${refusal.refetchEverySec === undefined ? 'only when you say' : `every ${refusal.refetchEverySec} s`}${refusal.ready ? ', and on POST /deals/<commitmentId>/ready' : ''}, until deliverBy.`);
      if (!sellerApi.startRepeatable) log(`The seller API's start is never sent again once it may have reached the API: ${sellerApi.startOneShotBecause}. A start sent with no answer holds the deal at start-unknown${refusal.ready ? ', until you name the job with POST /deals/<commitmentId>/job' : '; with no ready credential set (redelivery.readyAuth) nobody can name the job, and the deal closes at deliverBy'}.${sellerApi.findsJob ? ' While the deal waits there, the adapter keeps looking for its job by the deal\'s ID and takes it when the lookup lists exactly one.' : ''}`);
      const limit = c.quoteRateLimit?.overall;
      log(sellerApi.describe);
      log(`The quote route takes ${c.quoteAuth ? `a bearer credential from ${plain(c.quoteAuth.env)}` : 'no credential'}; rate limit ${limit ? `${limit.requests} per ${limit.windowSec} s` : 'none'}.`);
      if (inbox) log(`The inbox ${inbox.approve === 'manual' ? `holds each proposal to ${seller.address} for your approval at GET /inbox (credential from ${plain(inbox.approveAuth!.env)})` : `answers proposals to ${seller.address}: at or above ${inbox.floor} base units an offer at the proposed price, below it an offer at the catalogue price`}; buyers seal to the intake key ${intake!.publicKey}, on the card ${plain(inbox.card)}.`);
    },
    close: async () => {
      closed = true;
      await running;
      alertsAbort.abort();
      await Promise.all([...alertsInFlight]);
    },
  };
}
