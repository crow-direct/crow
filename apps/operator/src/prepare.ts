import {
  NO_SEALED_KEY,
  committedKeyOf,
  sealedKeyHash,
  realInstant,
  deliveryHash,
  parseCommitment,
  plusSeconds,
  wholeSecond,
  commitmentId,
  isPruned,
  isSealed,
  eip712Types,
  messageDigest,
  operatorFeeDue,
  operatorFeeRule,
  splitBps,
  termsDigest,
  typedDataOf,
  typedTermsOf,
  type AdjudicatorRegistration,
  type AdjudicatorRole,
  type Address,
  type Club,
  type AnyCommitment,
  type AnyCommitmentTerms,
  type DisclosureLevel,
  type CommitmentStateView,
  type CommitmentTerms,
  type DeterministicCheck,
  type Delivery,
  type EncryptedKey,
  type Hex32,
  type HoldbackDomain,
  type MimeType,
  type OperatorFeeSchedule,
  type Payout,
  type RegisteredAdjudicator,
  type Sha256,
  type Timestamp,
  type ReleaseRule,
  type TokenAmount,
  type UnsignedMessage,
  validateTiming,
  APPEAL_WINDOW_PROBLEM,
  beaconClockOf,
  ZERO_HOLD_PROBLEM,
  PHASE_ONE_NO_APPEAL,
  RETURNED_ACCEPT_LATE,
} from '@holdback/core';
import { validateCheck, type JudgmentCheck } from '@holdback/judgment';
import { deliveryIn } from './delivery-reader.js';
import type { ApiProblem } from './problems.js';
import { checksOnlyTerms, completeTerms, defaultTerms, type AdjudicatorSlate, type RelativeTiming, type TermsDraft } from './terms.js';
import { amountTokenRefusal, tokenRefusal, type AcceptedToken } from './token.js';
import { formatTusd } from './units.js';

export const PREPARE_KINDS = ['offer', 'agree-and-fund', 'delivery', 'early-accept', 'appeal', 'settlement'] as const;
export type PrepareKind = (typeof PREPARE_KINDS)[number];

export interface TypedDataJson {
  domain: { name: string; version: string; chainId: number; verifyingContract: Address };
  types: Record<string, Array<{ name: string; type: string }>>;
  primaryType: string;
  message: Record<string, unknown>;
}

export interface Prepared {
  kind: PrepareKind;
  commitmentId: Hex32;
  sign: Array<{ slot: string; signer: Address; typedData: TypedDataJson; digest: Hex32 }>;
  submit: { method: 'POST'; path: string; body: Record<string, unknown> };
  check: string[];
  defaults: Record<string, unknown>;
  notices?: string[];
}

export { PHASE_ONE_NO_APPEAL };

export interface PrepareContext {
  phaseOne?: boolean;
  domain: HoldbackDomain;
  now(): Timestamp;
  club(id: string): Club | undefined;
  registration(address: Address): Promise<AdjudicatorRegistration | RegisteredAdjudicator | null>;
  defaultAdjudicators?: Record<AdjudicatorRole, Address>;
  declines?(address: Address, role: AdjudicatorRole, commitment: AnyCommitment): Promise<string | null | undefined>;
  commitment(id: Hex32): Promise<AnyCommitment | undefined>;
  delivery(id: Hex32): Promise<{ deliveryHash: Hex32; attempt: number } | undefined>;
  attempt(id: Hex32): Promise<number>;
  state(id: Hex32): Promise<CommitmentStateView | null>;
  operatorFee?: OperatorFeeSchedule;
  erc3009?: Erc3009Signing;
  contracts?: ReadonlyArray<{ name: string; address: Address }>;
  token?: AcceptedToken;
  beaconMarginSec?: number;
  blockSec?: number;
}

export interface Erc3009Signing {
  funding(terms: AnyCommitmentTerms): { typedData: TypedDataJson; digest: Hex32; nonce: Hex32; validAfter: Timestamp };
  operatorFee(o: { commitmentId: Hex32; from: Address; to: Address; value: string; validAfter: Timestamp; validBefore: Timestamp }): { typedData: TypedDataJson; digest: Hex32; nonce: Hex32 };
}

export function operatorFeeText(fee: TokenAmount, s: OperatorFeeSchedule): string {
  return `${amountText(fee)} to ${s.to} (${operatorFeeRule(s, (a) => amountText({ token: s.token, amount: a } as TokenAmount))})`;
}

export class PrepareError extends Error {
  constructor(readonly problem: ApiProblem) {
    super(problem.detail);
  }
}
function bad(detail: string, field?: string): never {
  throw new PrepareError({ type: 'invalid_terms', detail, ...(field ? { field } : {}) });
}
const notFound = (detail: string): never => {
  throw new PrepareError({ type: 'not_found', detail });
};

const DOMAIN_TYPE = [
  { name: 'name', type: 'string' },
  { name: 'version', type: 'string' },
  { name: 'chainId', type: 'uint256' },
  { name: 'verifyingContract', type: 'address' },
];
const ALL = eip712Types as Record<string, ReadonlyArray<{ name: string; type: string }>>;

export function typesFor(primaryType: string): TypedDataJson['types'] {
  const out: TypedDataJson['types'] = { EIP712Domain: DOMAIN_TYPE };
  const visit = (t: string) => {
    if (out[t] || !ALL[t]) return;
    out[t] = ALL[t]!.map((f) => ({ name: f.name, type: f.type }));
    for (const f of ALL[t]!) visit(f.type.replace(/\[\]$/, ''));
  };
  visit(primaryType);
  return out;
}

const jsonable = (v: unknown): unknown =>
  typeof v === 'bigint' || typeof v === 'number' ? v.toString() : Array.isArray(v) ? v.map(jsonable) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, jsonable(x)])) : v;

function typedData(domain: HoldbackDomain, primaryType: string, message: Record<string, unknown>): TypedDataJson {
  return {
    domain: { name: domain.name, version: domain.version, chainId: Number(domain.chainId), verifyingContract: domain.verifyingContract },
    types: typesFor(primaryType),
    primaryType,
    message: jsonable(message) as Record<string, unknown>,
  };
}

const forMessage = (domain: HoldbackDomain, m: UnsignedMessage) => {
  const t = typedDataOf(m);
  return { typedData: typedData(domain, t.primaryType, t.message as Record<string, unknown>), digest: messageDigest(domain, m) };
};

const lc = (a: string) => a.toLowerCase();
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isAddress = (v: unknown): v is Address => typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v);
const isHex32 = (v: unknown): v is Hex32 => typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v);
const ZERO_NONCE: Hex32 = `0x${'0'.repeat(64)}`;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const TIMING_KEYS: ReadonlyArray<keyof RelativeTiming> = ['offerExpiresInSec', 'fundWithinSec', 'deliverWithinSec', 'judgeWithinSec', 'fallbackWithinSec', 'appealWindowSec', 'appealDecideSec', 'rejectGraceSec'];

function timingIn(v: unknown): Partial<RelativeTiming> | undefined {
  if (v === undefined) return undefined;
  if (!isObj(v)) bad(`timing is an object of whole-second windows: ${TIMING_KEYS.join(', ')}`, 'timing');
  const out: Partial<RelativeTiming> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (!(TIMING_KEYS as readonly string[]).includes(k)) bad(`timing.${k} is not a known window (${TIMING_KEYS.join(', ')})`, `timing.${k}`);
    if (!Number.isSafeInteger(x) || (x as number) < 0) bad(`timing.${k} must be a non-negative whole number of seconds`, `timing.${k}`);
    out[k as keyof RelativeTiming] = x as number;
  }
  return out;
}

function representable(build: () => CommitmentTerms): CommitmentTerms {
  let terms: CommitmentTerms;
  try {
    terms = build();
  } catch (e) {
    return bad(`the windows give a deadline that cannot be represented as a timestamp (${(e as Error).message})`, 'timing');
  }
  const r = parseCommitment({ ...terms, id: ZERO_NONCE, signatures: { seller: `0x${'0'.repeat(130)}` } });
  if (!r.ok) bad(`these terms are not a valid commitment: ${r.error.detail}`);
  return terms;
}
const NAMED = new Map<string, string>([['tusd', 'tUSD']]);
export const nameToken = (id: string, symbol: string): void => void NAMED.set(id.toLowerCase(), symbol);
export const amountText = (a: TokenAmount) => {
  const symbol = NAMED.get(a.token.toLowerCase());
  return symbol ? formatTusd(a.amount, symbol) : `${a.amount} base units of ${a.token}`;
};

function timestamp(v: unknown, name: string): Timestamp | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !RFC3339.test(v) || realInstant(v.replace(/\.\d+/, '')) === undefined) bad(`${name} must be an RFC 3339 timestamp of a real date, e.g. 2026-11-01T09:00:00Z`, name);
  return wholeSecond(Date.parse(v as Timestamp));
}
function nonceIn(v: unknown, name: string): Hex32 {
  if (v === undefined) bad(`${name} is required: generate 32 random bytes yourself, send them as 0x-prefixed hex, and refuse a message with any other`, name);
  if (!isHex32(v)) bad(`${name} must be 32 bytes of hex (0x and 64 hex digits)`, name);
  return v as Hex32;
}
function fixedNonceIn(v: unknown, want: Hex32, name: string): Hex32 {
  if (v === undefined) return want;
  if (!isHex32(v) || lc(v as string) !== lc(want)) bad(`${name} on this settlement layer is fixed by the terms: ${want}; send that, or leave ${name} out`, name);
  return want;
}
function amountIn(v: unknown, name: string): TokenAmount {
  if (!isObj(v) || typeof v['token'] !== 'string' || typeof v['amount'] !== 'string' || !/^(0|[1-9]\d{0,77})$/.test(v['amount'])) {
    return bad(`${name} must be {"token": "<the token identifier>", "amount": "<base units as a decimal string>"}: the identifier is discovery's demo.token.id on these nodes (tUSD on SimChain, the token's lowercase address on a chain), and with 6 decimals 25 is "25000000"`, name);
  }
  return { token: v['token'], amount: v['amount'] } as TokenAmount;
}

async function commitmentIn(ctx: PrepareContext, input: Record<string, unknown>): Promise<AnyCommitment> {
  if (!isHex32(input['commitmentId'])) bad('commitmentId is required', 'commitmentId');
  const c = await ctx.commitment(input['commitmentId'] as Hex32);
  return c ?? notFound(`no commitment ${String(input['commitmentId'])}`);
}

const PLACEHOLDER_BODY = { deliverable: { kind: 'other', description: 'hash-only', format: 'text/plain' }, check: { id: 'hash-only', type: 'row_count_range', required: true, min: 0, max: 0 } } as const;

function cureCapIn(v: unknown): number {
  if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 4_294_967_295) bad('cureCap is how many returns for cure the deal allows, a whole number from 0 (waive cure) to 4294967295; leave it out for no cap', 'cureCap');
  return v as number;
}

const ON_DECISION_NOTICE = 'release on_decision: this deal can pay for work whose key the seller has not committed. An adjudicator that accepts then makes the key for the buyer, and nothing on chain checks it. It is for a standing delivery, one file sold to many buyers. For work made for one buyer, use on_decision_and_key, the default';
const releaseNotices = (c: Pick<AnyCommitmentTerms, 'settlement'>): string[] => (c.settlement.release === 'on_decision' ? [ON_DECISION_NOTICE] : []);
const releaseLine = (c: Pick<AnyCommitmentTerms, 'settlement'>): string =>
  c.settlement.release === 'on_decision' ? `release rule ${ON_DECISION_NOTICE.slice('release '.length)}` : "release rule on_decision_and_key: a payment releases only the key the delivery commits to the buyer (buyerSealedKeyHash)";
const RECLAIM_RACE = "as seller, know the risk before you sign: from deliverBy anyone may reclaim this hold, and this settlement shows the buyer's key to everyone when it is sent. If a reclaim lands first, the buyer has both the key and the whole refund, and you get nothing. Send it through a private relay where the chain has one, and only to a buyer you trust with that (hold.md 7.6)";
const FAILED_KEY_LINE = "if an adjudicator has published a reject of this delivery, read its signed record first: where its reasons name buyer_key_mismatch, the key this payment releases is the one that failed its check, and it may not open the work";

function releaseIn(v: unknown): ReleaseRule {
  if (v !== 'on_decision_and_key' && v !== 'on_decision') bad('release is "on_decision_and_key" (an accept pays only with the key your delivery commits to the buyer; the default) or "on_decision" (the adjudicator seals the key; for one file you sell to many buyers)', 'release');
  return v as ReleaseRule;
}

async function hashOnlyOffer(ctx: PrepareContext, input: Record<string, unknown>): Promise<Prepared> {
  for (const k of ['deliverable', 'acceptance', 'checks', 'rubric', 'cureCap', 'template']) if (input[k] !== undefined) bad(`a hash-only offer takes deliverableHash and acceptanceHash, not ${k}: the operator never sees a body`, k);
  for (const k of ['deliverableHash', 'acceptanceHash']) if (!isHex32(input[k])) bad('deliverableHash and acceptanceHash are keccak256 of the RFC 8785 JSON of each body (docs/api.md, the client-side recipe)', k);
  const level = input['disclosure'] as DisclosureLevel;
  if (level !== 'private' && level !== 'judgment') bad('a hash-only offer signs disclosure "private" (the bodies stay sealed to the parties and the adjudicators) or "judgment" (the acceptance is published with the decision); a public offer is prepared from the plain bodies instead', 'disclosure');
  const nonce = nonceIn(input['nonce'], 'nonce');
  const createdAt = timestamp(input['createdAt'], 'createdAt') ?? bad('createdAt is required for a hash-only offer: you encrypted the bodies under the commitment ID', 'createdAt');
  const plain = await offer(ctx, { ...input, hashOnly: undefined, deliverableHash: undefined, acceptanceHash: undefined, disclosure: 'public', template: 'checks-only', deliverable: PLACEHOLDER_BODY.deliverable, checks: [PLACEHOLDER_BODY.check], nonce, createdAt });
  const body = plain.submit.body as unknown as CommitmentTerms;
  const { deliverable: _d, acceptance: _a, id: _i, signatures: _s, ...rest } = body as CommitmentTerms & { id: unknown; signatures: unknown }; // eslint-disable-line @typescript-eslint/no-unused-vars
  const part = (hash: Hex32) => ({ hash, ciphertext: '', envelopes: [] as EncryptedKey[] });
  const terms = { ...rest, disclosure: { level }, privateTerms: { deliverable: part(lc(input['deliverableHash'] as string) as Hex32), acceptance: part(lc(input['acceptanceHash'] as string) as Hex32) } } as AnyCommitmentTerms;
  const id = commitmentId(terms);
  const { privateTerms: _p, ...wire } = terms as AnyCommitmentTerms & { privateTerms: unknown }; // eslint-disable-line @typescript-eslint/no-unused-vars
  return {
    kind: 'offer',
    commitmentId: id,
    sign: [{ slot: 'signatures.seller', signer: terms.seller, typedData: typedData(ctx.domain, 'CommitmentTerms', typedTermsOf(terms) as Record<string, unknown>), digest: termsDigest(ctx.domain, terms) }],
    submit: { method: 'POST', path: '/v1/commitments', body: { ...wire, id, signatures: { seller: null } } },
    check: [
      ...plain.check.filter((c) => !c.startsWith('deliverableHash') && !c.startsWith('disclosure.level')),
      `disclosure.level ${level}: add privateTerms {deliverable, acceptance} to submit.body, each {hash, ciphertext, envelopes} with the hashes you sent (${String(input['deliverableHash'])}, ${String(input['acceptanceHash'])}); the operator never saw the bodies`,
      'compare digest with your own: the client-side recipe needs no operator, this answer is a cross-check',
    ],
    defaults: plain.defaults,
    ...(plain.notices ? { notices: plain.notices } : {}),
  };
}

async function offer(ctx: PrepareContext, input: Record<string, unknown>): Promise<Prepared> {
  if (input['hashOnly'] === true) return hashOnlyOffer(ctx, input);
  if (input['disclosure'] !== 'public') {
    bad(
      input['disclosure'] === undefined
        ? 'disclosure is required: "public" (the terms bodies travel in the clear and every operator serves them), or "private" or "judgment" built with the client-side recipe and prepared with hashOnly: true (the operator never sees the bodies)'
        : `disclosure ${JSON.stringify(input['disclosure'])} cannot be prepared from plain bodies: send "public", or build a private or judgment offer with the client-side recipe and prepare it with hashOnly: true`,
      'disclosure',
    );
  }
  const template = input['template'] ?? 'default';
  if (template !== 'default' && template !== 'checks-only') bad('template is "default" (checks, then a judge panel on the rubric) or "checks-only"', 'template');
  if (!isAddress(input['seller'])) bad('seller (your address) is required', 'seller');
  const buyer = input['buyer'];
  if (!isObj(buyer) || !isAddress(buyer['address']) || typeof buyer['encryptionPublicKey'] !== 'string') bad('buyer is {"address", "encryptionPublicKey", "paymentAddress"?}, as the buyer gave them to you', 'buyer');
  if (buyer!['paymentAddress'] !== undefined && !isAddress(buyer!['paymentAddress'])) bad('buyer.paymentAddress, when given, is the address that funds the hold and receives every refund, as the buyer gave it to you', 'buyer.paymentAddress');
  if (input['sellerPayoutAddress'] !== undefined && !isAddress(input['sellerPayoutAddress'])) bad('sellerPayoutAddress, when given, is the address that receives every payment to you; take it from your own configuration', 'sellerPayoutAddress');
  const { slate, filled } = slateIn(ctx, input['adjudicators']);
  if (typeof input['clubId'] !== 'string') bad('clubId is required (GET /v1/clubs/{id})', 'clubId');
  const club = ctx.club(input['clubId'] as string) ?? bad(`no club ${String(input['clubId'])}`, 'clubId');
  if (!isObj(input['deliverable'])) bad('deliverable is {"kind", "description", "format"}', 'deliverable');
  const nonce = nonceIn(input['nonce'], 'nonce');
  for (const [k, field] of [['price', 'price.token'], ['fee', 'adjudication.fee.token']] as const) {
    const a = input[k];
    const early = isObj(a) && typeof a['token'] === 'string' ? amountTokenRefusal(ctx.token, a as unknown as TokenAmount, field) : null;
    if (early) throw new PrepareError(early);
  }
  const current = async (role: AdjudicatorRole) => {
    const r = (await ctx.registration(slate[role])) ?? notFound(`the ${role} adjudicator ${slate[role]} has no published registration`);
    const expiresAt = r.registration?.expiresAt;
    if (expiresAt && !(Date.parse(ctx.now()) < Date.parse(expiresAt))) notFound(`the ${role} adjudicator ${slate[role]} has no current registration: it expired at ${expiresAt}, and the adjudicator must register again`);
    return r;
  };
  const primary = await current('primary');
  await current('fallback');
  await current('appeal');
  const base = {
    clubId: club.id,
    buyer: {
      address: lc(buyer!['address'] as string) as Address,
      encryptionPublicKey: buyer!['encryptionPublicKey'] as string,
      ...(buyer!['paymentAddress'] !== undefined ? { paymentAddress: lc(buyer!['paymentAddress'] as string) as Address } : {}),
    },
    adjudicators: slate,
    price: amountIn(input['price'], 'price'),
    deliverable: input['deliverable'] as unknown as TermsDraft['deliverable'],
    ...(input['cureCap'] !== undefined ? { cureCap: cureCapIn(input['cureCap']) } : {}),
    ...(input['fee'] !== undefined ? { fee: amountIn(input['fee'], 'fee') } : {}),
    ...(input['release'] !== undefined ? { release: releaseIn(input['release']) } : {}),
    ...(input['timing'] !== undefined ? { timing: timingIn(input['timing'])! } : {}),
  };
  if ((base.timing?.appealWindowSec ?? 0) !== 0) bad(APPEAL_WINDOW_PROBLEM, 'timing.appealWindowSec');
  let draft: TermsDraft;
  try {
    draft =
      template === 'checks-only'
        ? checksOnlyTerms({ ...base, checks: (input['checks'] ?? []) as DeterministicCheck[] })
        : defaultTerms({ ...base, ...(input['checks'] ? { checks: input['checks'] as DeterministicCheck[] } : {}), ...(input['rubric'] ? { rubric: input['rubric'] as TermsDraft['acceptance']['rubric'] } : {}) });
  } catch (e) {
    return bad((e as Error).message);
  }
  const givenCreatedAt = timestamp(input['createdAt'], 'createdAt');
  const createdAt = givenCreatedAt ?? ctx.now();
  const resolved = {
    seller: lc(input['seller'] as string) as Address,
    ...(input['sellerPayoutAddress'] !== undefined ? { sellerPayoutAddress: lc(input['sellerPayoutAddress'] as string) as Address } : {}),
    rulebookHash: club.rulebookHash,
    policyId: primary.policy.id,
    policyHash: primary.policyHash,
    registryHash: primary.registry.hash,
    fee: primary.fee.min,
    createdAt,
  };
  const terms: CommitmentTerms = representable(() => completeTerms(draft, { ...resolved, nonce }));
  const otherToken = tokenRefusal(ctx.token, terms);
  if (otherToken?.field === 'adjudication.fee.token' && input['fee'] === undefined) {
    throw new PrepareError({ ...otherToken, detail: `the primary adjudicator ${slate.primary} registers its minimum fee in ${terms.adjudication.fee.token}; ${otherToken.detail.slice(otherToken.detail.indexOf('this deployment settles'))}. Name the fee yourself in fee, or choose a primary that registers its fee in this token`, field: 'adjudicators.primary' });
  }
  if (otherToken) throw new PrepareError(otherToken);
  if (ctx.phaseOne && BigInt(terms.price.amount) === 0n && BigInt(terms.adjudication.fee.amount) === 0n) bad(ZERO_HOLD_PROBLEM, 'price');
  if (ctx.phaseOne) {
    const timed = validateTiming(terms.timing, club.rulebook);
    if (!timed.ok) bad(timed.error.detail, 'timing');
  }
  const id = commitmentId(terms);
  const turns = await turnProblems(ctx, { ...terms, id, signatures: { seller: `0x${'0'.repeat(130)}` } } as AnyCommitment);
  for (const role of ['primary', 'fallback', 'appeal'] as const) {
    if (filled[role] && turns[role]) {
      bad(`this operator's default ${role} adjudicator ${slate[role]} would decline these terms: ${turns[role]}. Name a ${role} adjudicator yourself in adjudicators.${role}; you may still name this one`, `adjudicators.${role}`);
    }
  }
  const notices = [
    ...beaconWindowNotices(club, terms, ctx.beaconMarginSec ?? 0, ctx.blockSec),
    ...addressDefaultNotices(terms, { payment: buyer!['paymentAddress'] === undefined, payout: input['sellerPayoutAddress'] === undefined }),
    ...(input['deliverable'] !== PLACEHOLDER_BODY.deliverable && (input['deliverable'] as { sellerEncryptionPublicKey?: unknown }).sellerEncryptionPublicKey === undefined ? [SELLER_KEY_NOTICE] : []),
    ...moneyAddressNotices(ctx, terms),
    ...declineNotices(turns, terms),
    ...(await checkKindNotices(ctx, terms, turns)),
    ...refusedCheckNotices(terms),
    ...releaseNotices(terms),
  ];
  const total = BigInt(terms.price.amount) + BigInt(terms.adjudication.fee.amount);
  const named = (role: AdjudicatorRole) => (filled[role] ? `${role} ${filled[role]} (this operator's default)` : `${role} ${slate[role]}`);
  return {
    kind: 'offer',
    commitmentId: id,
    sign: [{ slot: 'signatures.seller', signer: terms.seller, typedData: typedData(ctx.domain, 'CommitmentTerms', typedTermsOf(terms) as Record<string, unknown>), digest: termsDigest(ctx.domain, terms) }],
    submit: { method: 'POST', path: '/v1/commitments', body: { ...terms, id, signatures: { seller: null } } },
    check: [
      `you are the seller ${terms.seller}; the buyer is ${terms.buyer}`,
      `payments to you go to sellerPayoutAddress ${terms.sellerPayoutAddress}, which must be the address in your own configuration; the buyer's payment address ${terms.buyerPaymentAddress} funds the hold and receives every refund`,
      `price ${amountText(terms.price)}; adjudication fee ${amountText(terms.adjudication.fee)} (the buyer holds ${amountText({ token: terms.price.token, amount: total.toString() } as TokenAmount)}; the fee is kept on a refund)`,
      `adjudicators: ${(['primary', 'fallback', 'appeal'] as const).map(named).join(', ')}`,
      `policy id ${quoted(terms.adjudication.policyId)} (the primary's own label, untrusted text), policyHash ${terms.adjudication.policyHash} = keccak256(JCS(policy)) of the primary's registration; registryHash ${terms.adjudication.registryHash}`,
      `deliverableHash and acceptanceHash in the typed data are keccak256 of the RFC 8785 JSON of submit.body.deliverable and submit.body.acceptance`,
      `deliver by ${terms.timing.deliverBy}; offer expires ${terms.timing.offerExpiresAt}`,
      releaseLine(terms),
      'disclosure.level public: the terms bodies (deliverable, checks, rubric) are public reads at every operator; the work itself stays encrypted',
    ],
    defaults: { ...(givenCreatedAt ? {} : { createdAt }), ...(Object.keys(filled).length ? { adjudicators: filled } : {}) },
    ...(notices.length ? { notices } : {}),
  };
}

const quoted = (s: string): string => JSON.stringify(s).replace(/[^\x20-\x7e]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);

function slateIn(ctx: PrepareContext, adj: unknown): { slate: AdjudicatorSlate; filled: Partial<Record<AdjudicatorRole, Address>> } {
  if (adj !== undefined && !isObj(adj)) bad('adjudicators is {"primary", "fallback", "appeal"} addresses (GET /v1/adjudicators)', 'adjudicators');
  const given = (adj ?? {}) as Record<string, unknown>;
  const slate = {} as AdjudicatorSlate;
  const filled: Partial<Record<AdjudicatorRole, Address>> = {};
  for (const role of ['primary', 'fallback', 'appeal'] as const) {
    const v = given[role];
    if (v !== undefined && !isAddress(v)) bad(`adjudicators.${role} is an address (GET /v1/adjudicators)`, `adjudicators.${role}`);
    const d = ctx.defaultAdjudicators?.[role];
    if (v === undefined && !d) bad('adjudicators is {"primary", "fallback", "appeal"} addresses (GET /v1/adjudicators); this operator has no default adjudicators', 'adjudicators');
    slate[role] = ((v as Address | undefined) ?? d)!;
    if (v === undefined) filled[role] = slate[role];
  }
  return { slate, filled };
}


const ROLE_OF: ReadonlyArray<[AdjudicatorRole, 'adjudicator' | 'fallbackAdjudicator' | 'appealAdjudicator']> = [
  ['primary', 'adjudicator'],
  ['fallback', 'fallbackAdjudicator'],
  ['appeal', 'appealAdjudicator'],
];

async function turnProblems(ctx: Pick<PrepareContext, 'declines'>, c: AnyCommitment): Promise<Partial<Record<AdjudicatorRole, string>>> {
  const out: Partial<Record<AdjudicatorRole, string>> = {};
  if (!ctx.declines) return out;
  for (const [role, field] of ROLE_OF) {
    const why = await ctx.declines(c.adjudication[field], role, c);
    if (why) out[role] = why;
  }
  return out;
}

export const CHAIN_BLOCK_SEC = 12;

export const escalationFloorSec = (marginSec: number, periodSec: number, blockSec = CHAIN_BLOCK_SEC): number => blockSec * (Math.floor((marginSec + periodSec) / blockSec) + 1) + 1;

export const fallbackFloorSec = (marginSec: number, periodSec: number, blockSec = CHAIN_BLOCK_SEC): number => marginSec + periodSec + blockSec;

export function beaconWindowNotices(club: Pick<Club, 'rulebook'>, t: Pick<AnyCommitmentTerms, 'timing'>, marginSec: number, blockSec = CHAIN_BLOCK_SEC): string[] {
  if (!(marginSec > 0)) return [];
  const clock = beaconClockOf(club.rulebook.randomness?.source);
  if (!clock) return [];
  const out: string[] = [];
  const esc = escalationFloorSec(marginSec, clock.period, blockSec);
  const w = t.timing.appealDecideSec;
  if (w < esc) {
    out.push(`timing.appealDecideSec is ${w} s, below the ${esc} s the appeal adjudicator needs on this deployment to decide an escalation after the beacon's round is public (its beacon margin is ${marginSec} s, ADR-0032): every escalation under these terms would end in the default outcome, a refund. A panel needs more; the repository's terms use 300 s. You may still choose it`);
  }
  const fb = fallbackFloorSec(marginSec, clock.period, blockSec);
  const fw = (Date.parse(t.timing.fallbackBy) - Date.parse(t.timing.judgeBy)) / 1000;
  if (fw < fb) {
    out.push(`the fallback window (fallbackBy − judgeBy) is ${fw} s, below the ${fb} s that can always be decided on this deployment once the beacon's round is public (its beacon margin is ${marginSec} s, ADR-0032): a fallback decision may not fit, and the deal would take its default outcome. The repository's terms use 120 s. You may still choose it`);
  }
  return out;
}

export const SELLER_KEY_NOTICE =
  "Seller key: not set. The judgment record seals each check's detail and the judges' written reasons to the deal's parties (ADR-0058); without deliverable.sellerEncryptionPublicKey (an x25519 public key, base64url) only the buyer can open them. The seller still reads every check's pass or fail and every score, and can compute each check's detail from its own delivery before it delivers";

function addressDefaultNotices(t: Pick<AnyCommitmentTerms, 'buyer' | 'seller'>, absent: { payment: boolean; payout: boolean }): string[] {
  return [
    ...(absent.payment ? [`Payment address: not set. The buyer's signing address ${t.buyer} funds the hold, and refunds return to it; the buyer may name buyer.paymentAddress`] : []),
    ...(absent.payout ? [`Payout address: not set. Payments go to the seller's signing address ${t.seller}; name sellerPayoutAddress so the key that signs never holds the income`] : []),
  ];
}

const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;

export function moneyAddressNotices(ctx: Pick<PrepareContext, 'contracts'>, t: Pick<AnyCommitmentTerms, 'buyerPaymentAddress' | 'sellerPayoutAddress' | 'adjudication'>): string[] {
  const out: string[] = [];
  const contracts = ctx.contracts ?? [];
  const adjudicators = ROLE_OF.map(([role, field]) => [role, t.adjudication[field]] as const);
  const check = (field: 'buyerPaymentAddress' | 'sellerPayoutAddress', a: Address) => {
    const payout = field === 'sellerPayoutAddress';
    if (lc(a) === ZERO_ADDRESS) out.push(payout ? `${field} is the zero address: payments to the seller would be lost or would revert, depending on the token` : `${field} is the zero address: no signature can fund this deal`);
    const own = contracts.find((c) => lc(c.address) === lc(a));
    if (own?.name === 'multicall3' && payout) out.push(`${field} ${a} is Multicall3: anyone could take the seller's payment, because Multicall3 makes any call it is asked to`);
    else if (own) out.push(payout ? `${field} ${a} is this deployment's ${own.name}: payments to the seller would be stranded there` : `${field} ${a} is this deployment's ${own.name}: no signature can fund this deal`);
    for (const [role, adj] of adjudicators) {
      if (lc(adj) === lc(a)) out.push(`${field} ${a} is the ${role} adjudicator: the adjudicator that decides would receive the price on ${payout ? 'an accept' : 'a reject'}`);
    }
  };
  check('sellerPayoutAddress', t.sellerPayoutAddress);
  check('buyerPaymentAddress', t.buyerPaymentAddress);
  return out.map((n) => `${n}. You may still choose it`);
}

const declineNotices = (turns: Partial<Record<AdjudicatorRole, string>>, c: Pick<AnyCommitmentTerms, 'adjudication'>): string[] =>
  ROLE_OF.filter(([role]) => turns[role]).map(([role, field]) => `this operator's ${role} adjudicator ${c.adjudication[field]} will decline its ${role} turn on these terms: ${turns[role]}. You may still choose it`);

const V012_KINDS = ['csv_columns_exact', 'row_count_range', 'unique_key', 'null_rate_max', 'regex_match_rate_min', 'iso8601_date_column', 'json_schema', 'reference_row_match_min', 'hidden_characters_max'];

export async function checkKindNotices(
  ctx: Pick<PrepareContext, 'registration'>,
  c: Pick<AnyCommitmentTerms, 'adjudication'> & { acceptance?: { deterministicChecks?: ReadonlyArray<{ id: string; type: string }> } },
  turns: Partial<Record<AdjudicatorRole, string>> = {},
): Promise<string[]> {
  const checks = c.acceptance?.deterministicChecks ?? [];
  if (checks.length === 0) return [];
  const out: string[] = [];
  for (const [role, field] of ROLE_OF) {
    if (turns[role]) continue;
    const address = c.adjudication[field];
    const reg = await ctx.registration(address).catch(() => null);
    if (!reg) continue;
    const listed = new Set((reg as { checkKinds?: string[] }).checkKinds ?? V012_KINDS);
    const unrun = checks.find((k) => !listed.has(k.type));
    if (unrun) out.push(`the ${role} adjudicator ${address} does not list the check kind ${unrun.type} in checkKinds, which check ${unrun.id} names, so it signs no decision on these terms and the deal runs to the next adjudicator or its default outcome. You may still choose it`);
  }
  return out;
}

export const REFUSED_CHECK_NOTICE = 'is one Crow\'s checker refuses';

export function refusedCheckNotices(c: object): string[] {
  const checks = (c as { acceptance?: { deterministicChecks?: unknown } }).acceptance?.deterministicChecks;
  if (!Array.isArray(checks)) return [];
  const out: string[] = [];
  for (const k of checks) {
    let why: string | undefined;
    try {
      why = validateCheck(k as JudgmentCheck);
    } catch {
      why = 'the checker could not read it';
    }
    if (why === undefined) continue;
    const id = typeof (k as { id?: unknown })?.id === 'string' ? quoted((k as { id: string }).id) : 'with no id';
    out.push(`the check ${id} ${REFUSED_CHECK_NOTICE} (${quoted(why)}), so no delivery can pass it. You may still choose it`);
  }
  return out;
}

export async function turnNotices(ctx: Pick<PrepareContext, 'declines'> & Partial<Pick<PrepareContext, 'registration'>>, c: AnyCommitment, o: { primaryAccepted?: boolean } = {}): Promise<string[]> {
  const turns = await turnProblems(ctx, c);
  if (o.primaryAccepted) delete turns.primary;
  return [...declineNotices(turns, c), ...(ctx.registration ? await checkKindNotices({ registration: ctx.registration }, c as never, turns) : [])];
}

async function agreeAndFund(ctx: PrepareContext, input: Record<string, unknown>): Promise<Prepared> {
  const c = await commitmentIn(ctx, input);
  const total = (BigInt(c.price.amount) + BigInt(c.adjudication.fee.amount)).toString();
  const agreeBody = { type: 'Agree', commitmentId: c.id, buyer: c.buyer, expiresAt: c.timing.offerExpiresAt } as const;
  const evm = ctx.erc3009;
  const funded = evm?.funding(c);
  const fundingBody = {
    type: 'FundingAuthorization',
    scheme: 'erc3009',
    commitmentId: c.id,
    from: c.buyerPaymentAddress,
    value: total,
    token: c.price.token,
    validAfter: funded ? funded.validAfter : c.createdAt,
    validBefore: c.timing.fundBy,
    expiresAt: c.timing.fundBy,
  } as const;
  const agreeNonce = nonceIn(input['agreeNonce'], 'agreeNonce');
  const fundingNonce = funded ? fixedNonceIn(input['fundingNonce'], funded.nonce, 'fundingNonce') : nonceIn(input['fundingNonce'], 'fundingNonce');
  const agree = { ...agreeBody, nonce: agreeNonce };
  const funding = { ...fundingBody, nonce: fundingNonce };
  const schedule = ctx.operatorFee;
  const due = schedule ? operatorFeeDue(c.price, schedule) : undefined;
  const feeBody =
    schedule && due && due.amount !== '0'
      ? ({
          type: 'TransferAuthorization',
          scheme: 'erc3009',
          purpose: 'operator_fee',
          commitmentId: c.id,
          from: c.buyerPaymentAddress,
          to: schedule.to,
          value: due.amount,
          token: due.token,
          validAfter: funded ? funded.validAfter : c.createdAt,
          validBefore: c.timing.fundBy,
          expiresAt: c.timing.fundBy,
        } as const)
      : undefined;
  const feeSigned = feeBody && evm ? evm.operatorFee({ commitmentId: c.id, from: c.buyerPaymentAddress, to: feeBody.to, value: feeBody.value, validAfter: feeBody.validAfter, validBefore: feeBody.validBefore }) : undefined;
  const feeNonce = feeBody ? (feeSigned ? fixedNonceIn(input['operatorFeeNonce'], feeSigned.nonce, 'operatorFeeNonce') : nonceIn(input['operatorFeeNonce'], 'operatorFeeNonce')) : undefined;
  const fee = feeBody ? { ...feeBody, nonce: feeNonce! } : undefined;
  const fixed = {
    ...(funded && input['fundingNonce'] === undefined ? { fundingNonce } : {}),
    ...(feeSigned && input['operatorFeeNonce'] === undefined ? { operatorFeeNonce: feeNonce } : {}),
  };
  const notices = [...refusedCheckNotices(c), ...releaseNotices(c)];
  return {
    kind: 'agree-and-fund',
    commitmentId: c.id,
    sign: [
      { slot: 'signature', signer: c.buyer, ...forMessage(ctx.domain, agree) },
      { slot: 'fund.signature', signer: c.buyerPaymentAddress, ...(funded ? { typedData: funded.typedData, digest: funded.digest } : forMessage(ctx.domain, funding)) },
      ...(fee ? [{ slot: 'operatorFee.signature', signer: c.buyerPaymentAddress, ...(feeSigned ? { typedData: feeSigned.typedData, digest: feeSigned.digest } : forMessage(ctx.domain, fee)) }] : []),
    ],
    submit: {
      method: 'POST',
      path: `/v1/commitments/${c.id}/agree`,
      body: { ...agree, signature: null, fund: { ...funding, signature: null }, ...(fee ? { operatorFee: { ...fee, signature: null } } : {}) },
    },
    check: [
      `you are the buyer ${c.buyer}; the seller is ${c.seller}`,
      `you authorize ${amountText({ token: c.price.token, amount: total } as TokenAmount)}: price ${amountText(c.price)} plus fee ${amountText(c.adjudication.fee)}; the fee is kept on a refund`,
      `the payment address ${c.buyerPaymentAddress} signs fund.signature${fee ? ' and operatorFee.signature' : ''}, funds the hold and receives every refund; it must be your own. The signing address ${c.buyer} signs the agreement. Payments to the seller go to its payout address ${c.sellerPayoutAddress}, which must be the one in the offer you approved (ADR-0033 §6)`,
      ...(fee && due
        ? [
            `you also pay this operator's operator fee of ${operatorFeeText(due, schedule!)}, the schedule in its discovery document's fees.operator; it is a separate transfer, never part of the hold, and not refunded, even on a refund. Another operator, or direct submission to the settlement layer, relays this agreement without it`,
          ]
        : []),
      `the terms name buyerEncryptionPublicKey ${c.buyerEncryptionPublicKey}: the seller seals the work's key to it, so confirm you hold the secret key for it (this operator cannot know your key)`,
      releaseLine(c),
      `adjudicators: primary ${c.adjudication.adjudicator}, fallback ${c.adjudication.fallbackAdjudicator}, appeal ${c.adjudication.appealAdjudicator}`,
      'the primary adjudicator must have accepted the offer first (escrowState AcceptedByAdjudicator)',
      ...(funded
        ? [
            `on this chain fund.signature is an ERC-3009 ReceiveWithAuthorization under the token's own EIP-712 domain (${funded.typedData.domain.name} ${funded.typedData.domain.version}, the token contract ${funded.typedData.domain.verifyingContract}): to the escrow's collector ${String(funded.typedData.message['to'])}, value price plus fee, valid from 0 until fundBy, nonce ${funding.nonce}, the payer-agnostic PaymentInfo hash of these terms, so it can fund this commitment only`,
          ]
        : []),
    ],
    defaults: fixed,
    ...(notices.length ? { notices } : {}),
  };
}

async function delivery(ctx: PrepareContext, input: Record<string, unknown>): Promise<Prepared> {
  const c = await commitmentIn(ctx, input);
  const ct = input['ciphertext'];
  if (!isObj(ct) || typeof ct['uri'] !== 'string' || typeof ct['sha256'] !== 'string' || !Number.isSafeInteger(ct['bytes'])) bad('ciphertext is {"uri", "sha256", "bytes"} as POST /v1/ciphertext answered', 'ciphertext');
  if (typeof input['plaintextSha256'] !== 'string') bad('plaintextSha256 ("sha256:<hex>" of the plaintext) is required', 'plaintextSha256');
  const keys = input['encryptedKeys'];
  if (!Array.isArray(keys)) bad('encryptedKeys is one envelope per recipient (GET /v1/commitments/{id}/recipients)', 'encryptedKeys');
  const need = [c.adjudication.adjudicator, c.adjudication.fallbackAdjudicator, c.adjudication.appealAdjudicator].map(lc);
  const have = (keys as EncryptedKey[]).map((k) => lc(String(k?.recipient)));
  const missing = need.filter((a) => !have.includes(a));
  if (missing.length) bad(`encryptedKeys has no envelope for ${missing.join(', ')}; seal the content key to every recipient GET /v1/commitments/${c.id}/recipients lists`, 'encryptedKeys');
  const forBuyer = (keys as EncryptedKey[]).find((k) => lc(String(k?.recipient)) === lc(c.buyer));
  if (have.filter((r) => r === lc(c.buyer)).length > 1) bad(`encryptedKeys lists more than one key for the buyer ${c.buyer}; the delivery commits one`, 'encryptedKeys');
  const needsKey = c.settlement.release === 'on_decision_and_key';
  if (!forBuyer && needsKey) bad(`encryptedKeys has no key for the buyer ${c.buyer}: these terms pay an accept only with the key the delivery commits (settlement.release on_decision_and_key), so seal the content key to the buyer as hold.md 8.3 derives it`, 'encryptedKeys');
  const buyerSealedKeyHash = forBuyer ? sealedKeyHash(c.buyer, forBuyer) : NO_SEALED_KEY;
  if (input['buyerSealedKeyHash'] !== undefined && lc(String(input['buyerSealedKeyHash'])) !== buyerSealedKeyHash) bad(`buyerSealedKeyHash is not the hash of the buyer's key in encryptedKeys, which is ${buyerSealedKeyHash}`, 'buyerSealedKeyHash');
  const givenAt = timestamp(input['submittedAt'], 'submittedAt');
  const submittedAt = givenAt ?? ctx.now();
  const body = {
    commitmentId: c.id,
    attempt: Number.isSafeInteger(input['attempt']) ? (input['attempt'] as number) : 1,
    ciphertext: { uri: ct!['uri'] as string, sha256: ct!['sha256'] as Sha256, bytes: ct!['bytes'] as number, cipher: 'aes-256-gcm' as const },
    plaintextSha256: input['plaintextSha256'] as Sha256,
    plaintextMime: (input['plaintextMime'] ?? (isSealed(c) || isPruned(c) ? bad('plaintextMime is required for a private or judgment deal, and for a deal whose terms bodies were deleted at its final state: the operator cannot read the deliverable format', 'plaintextMime') : c.deliverable.format)) as MimeType,
    encryptedKeys: (keys as EncryptedKey[]).map((k) => ({ recipient: k.recipient, scheme: k.scheme, ciphertext: k.ciphertext })),
    buyerSealedKeyHash,
    proofs: [],
    submittedAt,
  };
  return {
    kind: 'delivery',
    commitmentId: c.id,
    sign: [{ slot: 'signature', signer: c.seller, ...forMessage(ctx.domain, { ...body, type: 'Delivery' }) }],
    submit: { method: 'POST', path: `/v1/commitments/${c.id}/deliveries`, body: { ...body, signature: null } },
    check: [
      `you are the seller ${c.seller}`,
      `ciphertext ${body.ciphertext.sha256} (${body.ciphertext.bytes} bytes) at ${body.ciphertext.uri}; plaintext ${body.plaintextSha256}: the hashes you computed`,
      forBuyer
        ? `envelopes for ${[...need, lc(c.buyer)].join(', ')}: the buyer's sealed to buyerEncryptionPublicKey ${c.buyerEncryptionPublicKey} from the terms you signed, not a key from this operator. buyerSealedKeyHash ${buyerSealedKeyHash} commits you to that key: a payment releases no other, and an adjudicator that recomputes another returns or rejects the delivery`
        : `envelopes for the three adjudicators ${need.join(', ')} and none for the buyer ${c.buyer} (a standing delivery, ADR-0040 §2): the buyer gets its key only with an adjudicator's accept, which wraps it to buyerEncryptionPublicKey ${c.buyerEncryptionPublicKey}; the settlement layer refuses an early accept and a settlement that releases the key`,
      "each adjudicator's envelope sealed to its dealKey from /recipients when the adjudicator's signature over it verifies (ADR-0059), otherwise to the encryption key in its registration as a source you trust gives it (a second operator, or the adjudicator itself), not only this operator's /recipients",
    ],
    defaults: givenAt ? {} : { submittedAt },
    ...(forBuyer ? {} : { notices: [`Buyer envelope: none for ${c.buyer}. If you meant a delivery for this buyer only, seal the content key to buyerEncryptionPublicKey too; without it the buyer cannot accept early and gets its key only with an adjudicator's accept`] }),
  };
}

const ifRejectedFirst = (c: Pick<AnyCommitmentTerms, 'timing'>): string => (c.timing?.rejectGraceSec > 0 ? ', unless an adjudicator rejects the work first: the reject ends this message, and a new one is needed during the grace period' : '');

async function rejectGraceEnd(ctx: PrepareContext, id: Hex32): Promise<Timestamp | undefined> {
  const s = await ctx.state(id);
  if (s?.escrowState !== 'Rejected') return undefined;
  const end = s.deadlines['rejectGraceEndsAt'];
  if (!end) throw new PrepareError({ type: 'invalid_state', detail: `commitment ${id} is Rejected, and this operator is behind the chain and does not know when the grace period ends; prepare it at another operator`, state: s.escrowState });
  return end;
}

async function earlyAccept(ctx: PrepareContext, input: Record<string, unknown>): Promise<Prepared> {
  const c = await commitmentIn(ctx, input);
  const nonce = nonceIn(input['nonce'], 'nonce');
  const givenExpiry = timestamp(input['expiresAt'], 'expiresAt');
  const expiresAt = givenExpiry ?? plusSeconds(ctx.now(), 3600);
  const posted = (await ctx.delivery(c.id)) ?? bad(`no delivery is posted for ${c.id}; an early accept names the delivery it accepts`);
  const graceEndsAt = await rejectGraceEnd(ctx, c.id);
  const returned = (await ctx.state(c.id))?.escrowState === 'Held';
  if (returned && Date.parse(ctx.now()) >= Date.parse(c.timing.deliverBy)) throw new PrepareError({ type: 'deadline_passed', detail: RETURNED_ACCEPT_LATE, state: 'Held' });
  const body = { type: 'EarlyAccept', commitmentId: c.id, buyer: c.buyer, attempt: posted.attempt, deliveryHash: posted.deliveryHash, afterReject: graceEndsAt !== undefined, expiresAt } as const;
  const m = { ...body, nonce };
  return {
    kind: 'early-accept',
    commitmentId: c.id,
    sign: [{ slot: 'signature', signer: c.buyer, ...forMessage(ctx.domain, m) }],
    submit: { method: 'POST', path: `/v1/commitments/${c.id}/accept`, body: { ...m, signature: null } },
    check: [
      `you are the buyer ${c.buyer}`,
      `you accept the delivery and release ${amountText(c.price)} to the seller's payout address ${c.sellerPayoutAddress} now; ${graceEndsAt ? `the fee ${amountText(c.adjudication.fee)} stays with the adjudicator that rejected the work` : `the fee ${amountText(c.adjudication.fee)} returns to your payment address ${c.buyerPaymentAddress}${ifRejectedFirst(c)}`}`,
      ...(graceEndsAt ? [`an adjudicator rejected this delivery: your accept overrides the reject, and it must land before ${graceEndsAt}, when the price goes back to you instead (ADR-0048)`] : []),
      ...(returned ? [`the primary adjudicator returned this delivery for cure, so it has a defect: your accept takes it as it is, and it must land before ${c.timing.deliverBy}, when anyone may reclaim the hold instead (D142)`] : []),
      FAILED_KEY_LINE,
      `deliveryHash ${posted.deliveryHash} is the hash of the delivery you opened, computed yourself from the seller-signed delivery (EIP-712 struct hash without its signature); the settlement layer refuses an accept for any other delivery`,
      'open your envelope first: get the signed delivery from the seller, check it is the one the settlement layer holds (its deliveryHash in delivery.submitted, as at least two operators serve it), open your envelope with your own key, decrypt the ciphertext and check the plaintext hash; the key the delivery commits to you is what an early accept releases, and nothing on chain checks that it opens the work',
      'no appeal follows an early accept (D32): if your envelope does not open, do not accept early: an adjudicator checks that key before it accepts, and returns or rejects the delivery when it is wrong',
      "if the delivery holds no envelope for you (a standing delivery, ADR-0040 §2), the settlement layer refuses an early accept: wait for the adjudicator's accept, which carries your key",
    ],
    defaults: givenExpiry ? {} : { expiresAt },
  };
}

function lateDeliveryIn(c: AnyCommitment, v: unknown): Delivery | undefined {
  if (v === undefined) return undefined;
  const r = deliveryIn(v);
  if (!r.ok) return bad(`delivery is the seller-signed delivery you hold (delivery.schema.json): ${r.error.detail}`, 'delivery');
  const d = r.value;
  if (lc(d.commitmentId) !== lc(c.id)) bad(`delivery is for ${d.commitmentId}, not ${c.id}`, 'delivery.commitmentId');
  return d;
}

function payeeLabel(c: Pick<AnyCommitmentTerms, 'sellerPayoutAddress' | 'buyerPaymentAddress'>, to: Address): string {
  const payout = lc(to) === lc(c.sellerPayoutAddress);
  const payment = lc(to) === lc(c.buyerPaymentAddress);
  return payout && payment ? " (the seller's payout address and the buyer's payment address)" : payout ? " (the seller's payout address)" : payment ? " (the buyer's payment address)" : '';
}

async function settlement(ctx: PrepareContext, input: Record<string, unknown>): Promise<Prepared> {
  const c = await commitmentIn(ctx, input);
  const nonce = nonceIn(input['nonce'], 'nonce');
  let payouts: Payout[];
  if (input['payouts'] !== undefined) {
    if (!Array.isArray(input['payouts'])) bad('payouts is a list of {"to", "amount"}', 'payouts');
    payouts = (input['payouts'] as unknown[]).map((p, i) => {
      if (!isObj(p) || !isAddress(p['to'])) return bad(`payouts[${i}].to must be an address`, `payouts.${i}.to`);
      const amount = amountIn(p['amount'], `payouts.${i}.amount`);
      const otherToken = amountTokenRefusal(ctx.token, amount, `payouts.${i}.amount.token`);
      if (otherToken) throw new PrepareError(otherToken);
      return { to: p['to'] as Address, amount };
    });
  } else {
    const bps = input['toSellerBps'];
    if (!Number.isSafeInteger(bps) || (bps as number) < 0 || (bps as number) > 10_000) bad('give payouts, or toSellerBps (0 to 10000): the seller gets that share of the price, the buyer the rest', 'toSellerBps');
    const split = splitBps(c.price, BigInt(bps as number));
    if (!split.ok) return bad('cannot split the price');
    payouts = (
      lc(c.sellerPayoutAddress) === lc(c.buyerPaymentAddress)
        ? [{ to: c.sellerPayoutAddress, amount: c.price }]
        : [
            { to: c.sellerPayoutAddress, amount: split.value.share },
            { to: c.buyerPaymentAddress, amount: split.value.remainder },
          ]
    ).filter((p) => p.amount.amount !== '0');
  }
  if (payouts.length === 0) {
    bad(
      `a settlement with no payout cannot be sent through an operator: a MutualSettlement carries one to eight payouts, each above 0 (common.schema.json, Payouts), and POST /v1/commitments/${c.id}/settlements refuses a list without one. ${
        BigInt(c.price.amount) === 0n
          ? `This deal is priced at 0, so every payout would be 0 and no operator can relay a settlement of it. The limit is this API's message schema: a message both parties sign is equally valid sent straight to the settlement layer (docs/neutrality.md, Escape hatch requirements)`
          : `Give payouts that sum to the price ${amountText(c.price)}, or toSellerBps`
      }. Nothing was prepared and nothing was signed`,
      'payouts',
    );
  }
  if (ctx.phaseOne) {
    const i = payouts.findIndex((p) => lc(p.to) !== lc(c.sellerPayoutAddress) && lc(p.to) !== lc(c.buyerPaymentAddress));
    if (i >= 0) bad(`payouts[${i}].to ${payouts[i]!.to} is neither the buyer's payment address nor the seller's payout address: the phase-one contracts pay a mutual settlement to those two only (ADR-0031 §4, ADR-0033)`, `payouts.${i}.to`);
  }
  const graceEndsAt = await rejectGraceEnd(ctx, c.id);
  const posted = await ctx.delivery(c.id);
  const given = lateDeliveryIn(c, input['delivery']);
  const state = (await ctx.state(c.id))?.escrowState;
  const returned = posted !== undefined && given !== undefined && state === 'Held';
  if (posted && given && !returned) bad(`a delivery is posted for ${c.id} (${posted.deliveryHash}); the settlement names that one, so leave delivery out`, 'delivery');
  if (returned && Date.parse(ctx.now()) < Date.parse(c.timing.deliverBy)) bad(`delivery ${posted.deliveryHash} was returned for cure, and the seller can post this one until ${c.timing.deliverBy}; a settlement takes it only from then on`, 'delivery');
  if (returned && input['releaseKey'] === false) bad('after a return for cure, a settlement for late work releases its key: leave releaseKey out or set it true', 'releaseKey');
  const late = given;
  const named = late ? deliveryHash(late) : (posted?.deliveryHash ?? null);
  const givenExpiry = timestamp(input['expiresAt'], 'expiresAt');
  const expiresAt = givenExpiry ?? plusSeconds(ctx.now(), 3600);
  const givenRelease = typeof input['releaseKey'] === 'boolean';
  const releaseKey = givenRelease ? (input['releaseKey'] as boolean) : named !== null;
  if (releaseKey && named === null) bad('releaseKey needs a delivery: nothing is posted, so give the late delivery you hold as delivery, or set releaseKey false', 'releaseKey');
  if (late && releaseKey && !committedKeyOf(late, c.buyer)) bad(`delivery lists no key for the buyer ${c.buyer} that matches its buyerSealedKeyHash, so there is no key to release`, 'delivery.encryptedKeys');
  const body = { type: 'MutualSettlement', commitmentId: c.id, deliveryHash: named, payouts, releaseKey, afterReject: graceEndsAt !== undefined, expiresAt } as const;
  const m = { ...body, nonce };
  const signed = forMessage(ctx.domain, m);
  return {
    kind: 'settlement',
    commitmentId: c.id,
    sign: [
      { slot: 'buyerSignature', signer: c.buyer, ...signed },
      { slot: 'sellerSignature', signer: c.seller, ...signed },
    ],
    submit: { method: 'POST', path: `/v1/commitments/${c.id}/settlements`, body: { ...m, buyerSignature: null, sellerSignature: null, ...(late && releaseKey ? { delivery: late } : {}) } },
    check: [
      `payouts: ${payouts.map((p) => `${amountText(p.amount)} to ${p.to}${payeeLabel(c, p.to)}`).join('; ')} (they must sum to the price ${amountText(c.price)})`,
      graceEndsAt
        ? `the fee ${amountText(c.adjudication.fee)} stays with the adjudicator that rejected the work, and the settlement must land before ${graceEndsAt}, when the price goes back to the buyer (ADR-0048)`
        : `the fee ${amountText(c.adjudication.fee)} returns to the buyer's payment address ${c.buyerPaymentAddress}${ifRejectedFirst(c)}`,
      releaseKey ? 'the buyer receives the content key' : 'the content key is not released',
      ...(releaseKey && state === 'Held' ? [RECLAIM_RACE] : []),
      ...(posted && releaseKey ? [FAILED_KEY_LINE] : []),
      ...(posted && !late && releaseKey ? ["the key released is the buyer's envelope in the posted delivery: if it holds none (a standing delivery, ADR-0040 §2), the settlement layer refuses releaseKey true, so set it false"] : []),
      'both parties sign the identical typed data; either may submit once both signatures are in',
      ...(late
        ? [
            `deliveryHash ${named} is the hash of the late delivery you gave, which was never posted: compute it yourself from the seller-signed delivery (EIP-712 struct hash without its signature) before you sign. Both signatures over this hash are what endorse that delivery; nothing checks the seller's signature on it`,
            releaseKey
              ? "the settlement layer releases the key that delivery commits to the buyer with the payment, and no appeal follows a settlement. The buyer already holds that envelope in the delivery it was handed, so the exchange rests on the ciphertext: as seller, hand over the delivery but keep the ciphertext at its uri until the settlement lands; as buyer, check the ciphertext's sha256 and the hashes before you sign"
              : 'the key stays with the seller: the settlement names the delivery and pays for it, and the work changes hands outside the protocol',
            ...(releaseKey ? ['submit.body carries that delivery as delivery: the settlement travels with it, and the settlement layer checks that it hashes to deliveryHash and that the key is the one it commits to the buyer'] : []),
          ]
        : []),
    ],
    defaults: { ...(givenExpiry ? {} : { expiresAt }), ...(givenRelease ? {} : { releaseKey }) },
  };
}

const PREPARERS: Record<Exclude<PrepareKind, 'appeal'>, (ctx: PrepareContext, input: Record<string, unknown>) => Promise<Prepared>> = {
  offer,
  'agree-and-fund': agreeAndFund,
  delivery,
  'early-accept': earlyAccept,
  settlement,
};

const SETTLE_STATES = ['Held', 'Delivered', 'FallbackJudging', 'Escalated', 'Rejected'];

const STATE_GATES: Partial<Record<PrepareKind, { needs: string; states: string[]; open(s: CommitmentStateView): boolean }>> = {
  'early-accept': { needs: "early-accept needs Delivered (a delivery no adjudicator has decided yet), Held before deliverBy after a delivery was returned for cure, or Rejected before the reject's grace period ends", states: ['Delivered', 'Rejected'], open: (s) => s.escrowState === 'Delivered' || s.escrowState === 'Rejected' || (s.escrowState === 'Held' && s.deliveryHash !== undefined) },
  settlement: { needs: "a settlement needs Held, Delivered, FallbackJudging, Escalated, or Rejected before the reject's grace period ends", states: SETTLE_STATES, open: (s) => SETTLE_STATES.includes(s.escrowState) },
};

async function stateGate(kind: PrepareKind, ctx: PrepareContext, input: Record<string, unknown>): Promise<void> {
  const gate = STATE_GATES[kind];
  if (!gate || !isHex32(input['commitmentId'])) return;
  const s = await ctx.state(input['commitmentId'] as Hex32);
  if (!s || gate.open(s)) return;
  const why = s.finalAt ? `, final since ${s.finalAt}` : '';
  const needs = gate.states.includes(s.escrowState) ? {} : { needs: gate.states };
  throw new PrepareError({ type: 'invalid_state', detail: `commitment ${s.commitmentId} is ${s.escrowState}${why}; ${gate.needs}`, state: s.escrowState, ...needs });
}

export function prepare(kind: string, ctx: PrepareContext, input: unknown): Promise<Prepared> {
  if (!(PREPARE_KINDS as readonly string[]).includes(kind)) notFound(`nothing to prepare for ${kind}; kinds: ${PREPARE_KINDS.join(', ')}`);
  if (!isObj(input)) bad('the body must be a JSON object');
  const run = async () => {
    if (kind === 'appeal') throw new PrepareError({ type: 'invalid_state', detail: PHASE_ONE_NO_APPEAL });
    await stateGate(kind as PrepareKind, ctx, input as Record<string, unknown>);
    return PREPARERS[kind as Exclude<PrepareKind, 'appeal'>](ctx, input as Record<string, unknown>);
  };
  return run().catch((e: unknown) => {
    if (e instanceof RangeError || e instanceof TypeError) bad(`a value cannot be encoded: ${e.message}`);
    throw e;
  });
}
