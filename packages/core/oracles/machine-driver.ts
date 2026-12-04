import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { getAddress, keccak256, type Hex } from 'viem';
import { rulebookHash } from '../src/canonical.js';
import { commitmentId, deliveryHash, termsOf } from '../src/eip712.js';
import type { TokenAmount } from '../src/money/index.js';
import { beaconRoundFor, offer, postedDeliveryHash, step, type EscrowEvent, type EscrowState } from '../src/state.js';
import type { AnyCommitment, AnyCommitmentTerms, Appeal, Commitment, Decision, Delivery, MutualSettlement, PrivateTerms, Rulebook } from '../src/types.js';
import { beaconValue, BIG, GAS, numbers, offerShape, panelSeedOf, REQUIRED_BOND, REQUIRED_FEE, SPENT, type AppealSnap, type Deal, type HoldSnap, type Plan, type PlanStep, type Role, type Snap, type ViaSnap } from './machine-model.js';

const example = (file: string): unknown => JSON.parse(readFileSync(new URL(`../../../spec/examples/${file}`, import.meta.url), 'utf8'));
const EXAMPLE = example('commitment.example.json') as Commitment;
const PRIVATE = (example('commitment.private.example.json') as { privateTerms: PrivateTerms }).privateTerms;
const EXAMPLE_RULEBOOK = (example('club.example.json') as { rulebook: Rulebook }).rulebook;
const BASE_TERMS = termsOf(EXAMPLE);

const { buyer: BUYER, seller: SELLER, buyerPaymentAddress: BUYER_PAY, sellerPayoutAddress: SELLER_PAYOUT } = BASE_TERMS;
const { adjudicator: PRIMARY, fallbackAdjudicator: FALLBACK, appealAdjudicator: APPEAL } = BASE_TERMS.adjudication;
const STRANGER = '0x1111111111111111111111111111111111111111';
const ZERO32: Hex = `0x${'00'.repeat(32)}`;
const OTHER_ID: Hex = `0x${'0e'.repeat(32)}`;
const OTHER_HASH: Hex = `0x${'0d'.repeat(32)}`;
const SEED: Hex = `0x${'5e'.repeat(32)}`;
const OTHER_SEED: Hex = `0x${'5f'.repeat(32)}`;
const SIG: Hex = `0x${'ab'.repeat(65)}`;

const iso = (ms: number): string => new Date(ms).toISOString().replace('.000Z', 'Z');
const tok = (amount: bigint | string, token = 'tUSD'): TokenAmount => ({ token, amount: String(amount) }) as TokenAmount;
const upper = (a: string): string => getAddress(a);
const addressOf = (role: Role): string => (role === 'primary' ? PRIMARY : role === 'fallback' ? FALLBACK : APPEAL);

export interface StepObservation {
  i: number;
  ok: boolean;
  code: string | null;
  snap: Snap | null;
  offered: Snap | null;
  posted: string | null;
  rounds: unknown[];
  foreign: unknown[];
}

function rulebookFor(d: Deal, fault: string): Rulebook {
  const rb = offerShape(d, fault).rulebook;
  return {
    ...EXAMPLE_RULEBOOK,
    minWindowsSec: { judge: 120, fallback: 120, appealWindow: rb.minAppealWindow, appealDecide: rb.minAppealDecide },
    maxSubmissions: rb.maxSubmissions,
    allowedSettlementModes: rb.modes,
    allowedTokens: rb.tokens,
    randomness: { ...EXAMPLE_RULEBOOK.randomness, source: rb.source },
    disclosureMin: rb.disclosureMin,
  } as Rulebook;
}

function termsFor(d: Deal, fault: string, rbHash: Hex): AnyCommitmentTerms {
  const sh = offerShape(d, fault);
  const timing = {
    offerExpiresAt: iso(d.offerExpiresAt),
    fundBy: iso(sh.ordered ? d.fundBy : d.deliverBy + 1000),
    deliverBy: iso(d.deliverBy),
    judgeBy: iso(d.deliverBy + sh.judgeWindowSec * 1000),
    fallbackBy: iso(d.fallbackBy),
    appealWindowSec: sh.appealWindowSec,
    appealDecideSec: sh.appealDecideSec,
    maxSubmissions: sh.maxSubmissions,
  };
  const plain = {
    ...BASE_TERMS,
    rulebookHash: rbHash,
    price: tok(sh.price),
    adjudication: { ...BASE_TERMS.adjudication, fee: tok(sh.fee, sh.feeToken) },
    timing,
    settlement: { mode: sh.mode, token: sh.settlementToken },
    disclosure: { level: sh.level },
  } as AnyCommitmentTerms & { deliverable?: unknown; acceptance?: unknown };
  if (!sh.sealed) return plain;
  const sealed: Record<string, unknown> = { ...plain, privateTerms: PRIVATE };
  delete sealed['deliverable'];
  delete sealed['acceptance'];
  return sealed as unknown as AnyCommitmentTerms;
}

const OFFERED = new Map<string, { rb: Rulebook; terms: AnyCommitmentTerms; id: Hex }>();

function offered(d: Deal, fault: string): { rb: Rulebook; terms: AnyCommitmentTerms; id: Hex } {
  const key = JSON.stringify([d.profile, d.source, d.price.toString(), d.fee.toString(), d.sealed, d.t0, fault]);
  const hit = OFFERED.get(key);
  if (hit) return hit;
  const rb = rulebookFor(d, fault);
  const terms = termsFor(d, fault, fault === 'rulebook_hash' ? rulebookHash({ ...rb, version: 'other' }) : rulebookHash(rb));
  const made = { rb, terms, id: commitmentId(terms) };
  OFFERED.set(key, made);
  return made;
}

interface Adopted {
  index: number;
  id: Hex;
  terms: AnyCommitmentTerms;
}

class Run {
  readonly sent = new Map<unknown, number>();
  readonly labels = new Map<string, string>();
  adopted: Adopted | null = null;
  state: EscrowState | null = null;
  posted: Delivery | null = null;

  constructor(readonly d: Deal) {}

  idx(x: unknown): number {
    return this.sent.get(x) ?? -1;
  }

  get id(): Hex {
    return this.adopted?.id ?? OTHER_ID;
  }

  private postedKey: Delivery | null = null;
  private postedValue: Hex = OTHER_HASH;

  get postedHash(): Hex {
    if (this.posted !== this.postedKey) {
      this.postedKey = this.posted;
      this.postedValue = this.posted ? deliveryHash(this.posted) : OTHER_HASH;
    }
    return this.postedValue;
  }

  offerInput(st: PlanStep) {
    const f = st.fault;
    const n = numbers(this.d, st);
    const { rb, terms, id } = offered(this.d, f);
    const signature = `${SIG}${st.i.toString(16)}` as Hex;
    this.sent.set(signature, st.i);
    const commitment = { ...terms, id: f === 'id_mismatch' ? OTHER_ID : id, signatures: { seller: signature } } as AnyCommitment;
    return {
      commitment,
      input: {
        commitment,
        at: st.at === null ? 'not-a-time' : iso(st.at),
        sellerScope: { roles: [f === 'scope_role' ? 'buyer' : 'seller'] as ('buyer' | 'seller')[], maxPerCommitment: tok(n.cap, f === 'scope_cap_token' ? 'tEUR' : 'tUSD'), maxDaily: tok(BIG), expiresAt: iso(n.scopeExpires) },
        rulebook: f === 'no_rulebook' ? null : rb,
        nonceUsed: f === 'nonce_used',
        profile: this.d.profile,
      },
    };
  }

  delivery(st: PlanStep, tag: string, keys: string[], commitment: Hex = this.id): Delivery {
    return {
      commitmentId: commitment,
      attempt: st.fault === 'attempt' ? 2 : 1,
      ciphertext: { uri: `file:///store/${tag}`, sha256: `sha256:${'a'.repeat(64)}`, bytes: 100, cipher: 'aes-256-gcm' },
      plaintextSha256: `sha256:${'b'.repeat(64)}`,
      plaintextMime: 'text/csv',
      encryptedKeys: keys.map((recipient) => ({ recipient, scheme: 'x25519-xsalsa20poly1305' as const, ciphertext: 'a2V5' })),
      submittedAt: st.at === null ? iso(this.d.t0) : iso(st.at),
      signature: SIG,
    } as Delivery;
  }

  event(st: PlanStep): EscrowEvent {
    const d = this.d;
    const f = st.fault;
    const n = numbers(d, st);
    const at = st.at === null ? 'not-a-time' : iso(st.at);
    const terms = this.adopted!.terms;
    const commitmentIdOf = f === 'other_commitment' ? OTHER_ID : this.id;
    const expiresAt = iso(n.msgExpires);
    const scope = { roles: [f === 'scope_role' ? 'seller' : 'buyer'] as ('buyer' | 'seller')[], maxPerCommitment: tok(n.cap), maxDaily: tok(n.maxDaily, f === 'daily_token' ? 'tEUR' : 'tUSD'), expiresAt: iso(n.scopeExpires) };
    const reg = <T>(x: T): T => (this.sent.set(x, st.i), x);
    switch (st.ev) {
      case 'adjudicator_accept':
        return {
          type: 'adjudicator_accept',
          at,
          message: reg({
            type: 'AdjudicatorAcceptance',
            commitmentId: commitmentIdOf,
            adjudicator: f === 'wrong_adjudicator' ? FALLBACK : f === 'adjudicator_case' ? upper(PRIMARY) : PRIMARY,
            seedCommitment: keccak256(SEED),
            policyHash: f === 'policy' ? OTHER_HASH : terms.adjudication.policyHash,
            registryHash: f === 'registry' ? OTHER_HASH : terms.adjudication.registryHash,
            fee: f === 'fee_amount' ? tok(d.fee + 1n) : f === 'fee_token' ? tok(d.fee, 'tEUR') : terms.adjudication.fee,
            bondReserved: tok(n.bond, f === 'bond_token' ? 'tEUR' : 'tUSD'),
            nonce: ZERO32,
            expiresAt,
            signature: SIG,
          }),
          unencumberedBond: tok(n.unencumbered, f === 'unencumbered_token' ? 'tEUR' : 'tUSD'),
        } as EscrowEvent;
      case 'agree':
        return {
          type: 'agree',
          at,
          message: reg({ type: 'Agree', commitmentId: commitmentIdOf, buyer: f === 'wrong_buyer' ? SELLER : f === 'buyer_case' ? upper(BUYER) : BUYER, nonce: ZERO32, expiresAt, signature: SIG }),
          buyerScope: scope,
          spentToday: tok(SPENT, f === 'spent_token' ? 'tEUR' : 'tUSD'),
          memberAdmitted: f !== 'not_member',
        } as EscrowEvent;
      case 'fund':
        return {
          type: 'fund',
          at,
          message: reg({
            type: 'FundingAuthorization',
            scheme: f === 'permit2' ? 'permit2' : 'erc3009',
            commitmentId: commitmentIdOf,
            from: f === 'wrong_from' ? BUYER : BUYER_PAY,
            value: f === 'value_malformed' ? '1.5' : String(n.value),
            token: f === 'value_token' ? 'tEUR' : 'tUSD',
            validAfter: iso(n.validAfter),
            validBefore: iso(n.validBefore),
            nonce: ZERO32,
            expiresAt,
            signature: SIG,
          }),
          buyerScope: scope,
          balance: tok(n.balance, f === 'balance_token' ? 'tEUR' : 'tUSD'),
          gasBuffer: tok(GAS, f === 'gas_token' ? 'tEUR' : 'tUSD'),
        } as EscrowEvent;
      case 'deliver': {
        const keys = [PRIMARY, FALLBACK, APPEAL, BUYER].filter((k) => !(f === 'no_key_primary' && k === PRIMARY) && !(f === 'no_key_fallback' && k === FALLBACK) && !(f === 'no_key_appeal' && k === APPEAL) && !(f === 'no_key_buyer' && k === BUYER));
        const delivery = reg(this.delivery(st, `posted-${st.i}`, f === 'key_case' ? keys.map(upper) : keys, commitmentIdOf));
        this.labels.set(deliveryHash(delivery), `delivery:${st.i}`);
        return { type: 'deliver', at, delivery };
      }
      case 'early_accept':
        return {
          type: 'early_accept',
          at,
          message: reg({ type: 'EarlyAccept', commitmentId: commitmentIdOf, buyer: f === 'wrong_buyer' ? SELLER : BUYER, attempt: f === 'attempt' ? 2 : 1, deliveryHash: f === 'other_delivery' ? OTHER_HASH : this.postedHash, nonce: ZERO32, expiresAt, signature: SIG }),
        } as EscrowEvent;
      case 'decide': {
        const role = st.role;
        const attempt = f === 'attempt' ? 2 : 1;
        const value = beaconValue(st.round);
        const seed = f === 'seed' ? OTHER_SEED : role === 'primary' ? SEED : panelSeedOf(this.id, role, attempt, value);
        const proof = f === 'signed_beacon' ? { beacon: { source: d.source, round: st.round, value } } : f === 'signed_beacon_differs' ? { beacon: { source: d.source, round: st.round, value: OTHER_HASH } } : {};
        const message = reg({
          type: 'Decision',
          commitmentId: commitmentIdOf,
          attempt,
          deliveryHash: f === 'other_delivery' ? OTHER_HASH : this.postedHash,
          adjudicator: f === 'wrong_adjudicator' ? (role === 'primary' ? FALLBACK : PRIMARY) : addressOf(role),
          role,
          outcome: st.outcome,
          seed,
          policyHash: f === 'policy' ? OTHER_HASH : terms.adjudication.policyHash,
          registryHash: f === 'registry' ? OTHER_HASH : terms.adjudication.registryHash,
          judgmentRecordHash: `0x${'d0'.repeat(32)}`,
          nonce: ZERO32,
          expiresAt,
          signature: SIG,
          ...(f === 'appeal_ground' ? { appealGround: 'wrong-outcome' } : {}),
          ...proof,
        } as Decision);
        return { type: 'decide', at, message, beacon: f === 'no_beacon' ? null : { round: st.round, value } };
      }
      case 'mutual_settle': {
        const held = this.state?.kind === 'Held';
        const half = d.price / 2n;
        const late = (tag: string, keys: string[], commitment: Hex = this.id) => this.delivery({ ...st, fault: 'none' }, tag, keys, commitment);
        const allKeys = [PRIMARY, FALLBACK, APPEAL, BUYER];
        let deliveryHashOf: Hex | null = held ? null : this.postedHash;
        let releaseKey = false;
        let carried: Delivery | undefined;
        if (f === 'named_delivery') deliveryHashOf = OTHER_HASH;
        else if (f === 'release_key') releaseKey = true;
        else if (f === 'release_key_no_dh') {
          deliveryHashOf = null;
          releaseKey = true;
        }
        else if (f.startsWith('late_key')) {
          releaseKey = true;
          carried = f === 'late_key_no_buyer' ? late(`late-${st.i}`, allKeys.slice(0, 3)) : f === 'late_key_other_commitment' ? late(`late-${st.i}`, allKeys, OTHER_ID) : late(`late-${st.i}`, allKeys);
          deliveryHashOf = f === 'late_key_hash' ? OTHER_HASH : deliveryHash(carried);
          if (f === 'late_key_missing') carried = undefined;
        }
        const payouts = [
          { to: f === 'payout_stranger' || f === 'payout_stranger_parties' ? STRANGER : SELLER_PAYOUT, amount: tok(half, f === 'payout_token' ? 'tEUR' : 'tUSD') },
          { to: BUYER_PAY, amount: tok(f === 'payout_malformed' ? '01' : n.payoutTotal - half) },
        ];
        const message = reg({ type: 'MutualSettlement', commitmentId: commitmentIdOf, deliveryHash: deliveryHashOf, payouts, releaseKey, nonce: ZERO32, expiresAt, buyerSignature: SIG, sellerSignature: SIG } as MutualSettlement);
        reg(payouts);
        return { type: 'mutual_settle', at, message, rule: { allowed: f !== 'rule_disallowed', payoutsTo: f === 'payout_stranger_parties' ? 'parties' : 'any' }, ...(carried ? { delivery: carried } : {}) };
      }
      case 'file_appeal': {
        const against = this.state?.kind === 'Released' ? 'buyer' : 'seller';
        const other = against === 'buyer' ? 'seller' : 'buyer';
        const appellant = f === 'wrong_side' ? other : against;
        const party = (p: 'buyer' | 'seller') => (p === 'buyer' ? BUYER : SELLER);
        const appeal = reg({ commitmentId: commitmentIdOf, appellant, appellantAddress: f === 'wrong_address' ? party(appellant === 'buyer' ? 'seller' : 'buyer') : party(appellant), grounds: 'wrong-outcome', bond: tok(n.appealBond, f === 'bond_token' ? 'tEUR' : 'tUSD'), filedAt: at, signature: SIG } as Appeal);
        return { type: 'file_appeal', at, appeal, requiredBond: tok(REQUIRED_BOND), requiredFee: tok(REQUIRED_FEE), feePaid: tok(n.appealFee, f === 'fee_token' ? 'tEUR' : 'tUSD') };
      }
      default:
        return { type: st.ev, at } as EscrowEvent;
    }
  }

  derived(margin: number): Pick<StepObservation, 'posted' | 'rounds' | 'foreign'> {
    const s = this.state;
    if (!s) return { posted: null, rounds: [null, null], foreign: [null, null] };
    const attempt = <T>(f: () => T): T | string => {
      try {
        return f();
      } catch (e) {
        return `threw: ${(e as Error).message}`;
      }
    };
    const unverified = { ...s, beaconSource: 'drand-mainnet' } as unknown as EscrowState;
    const hash = attempt(() => postedDeliveryHash(s));
    return {
      posted: hash === undefined ? null : (this.labels.get(hash) ?? `unknown ${hash}`),
      rounds: [attempt(() => beaconRoundFor(s, 'fallback', margin)), attempt(() => beaconRoundFor(s, 'appeal', margin))],
      foreign: [attempt(() => beaconRoundFor(unverified, 'fallback', margin)), attempt(() => beaconRoundFor(unverified, 'appeal', margin))],
    };
  }

  offerOf(id: Hex, terms: AnyCommitmentTerms, adopted: Adopted | null): number {
    return adopted && id === adopted.id && isDeepStrictEqual(terms, adopted.terms) ? adopted.index : -1;
  }

  snap(s: EscrowState, adopted: Adopted | null = this.adopted): Snap {
    const t = (ts: string): number => Date.parse(ts);
    const hold = (h: { amount: TokenAmount; funding: unknown; heldAt: string }): HoldSnap => ({ amount: h.amount.amount, token: h.amount.token, funding: this.idx(h.funding), heldAt: t(h.heldAt) });
    const appeal = (a: Extract<ViaSnap, { kind: 'first_instance' }>['appeal'] | Record<string, unknown>): AppealSnap => {
      const x = a as { kind: string; appealBy?: string; appealDecideBy?: string; openedAt?: string; appeal?: unknown; decision?: unknown };
      if (x.kind === 'none') return { kind: 'none', appealBy: t(x.appealBy!), appealDecideBy: t(x.appealDecideBy!) };
      if (x.kind === 'open') return { kind: 'open', appeal: this.idx(x.appeal), appealDecideBy: t(x.appealDecideBy!), openedAt: t(x.openedAt!) };
      if (x.kind === 'upheld' || x.kind === 'overturned') return { kind: x.kind, appeal: this.idx(x.appeal), decision: this.idx(x.decision) };
      return { kind: 'expired', appeal: x.appeal === null ? null : this.idx(x.appeal) } as AppealSnap;
    };
    const out: Snap = { kind: s.kind, offer: this.offerOf(s.id, s.terms, adopted), source: s.beaconSource };
    switch (s.kind) {
      case 'Offered':
        return { ...out, sellerSignature: this.idx(s.sellerSignature) };
      case 'AcceptedByAdjudicator':
        return { ...out, sellerSignature: this.idx(s.sellerSignature), acceptance: this.idx(s.acceptance) };
      case 'Agreed':
        return { ...out, acceptance: this.idx(s.acceptance), agree: this.idx(s.agree) };
      case 'Held':
        return { ...out, acceptance: this.idx(s.acceptance), hold: hold(s.hold) };
      case 'Delivered':
        return { ...out, acceptance: this.idx(s.acceptance), hold: hold(s.hold), delivery: this.idx(s.delivery), attempt: s.delivery.attempt };
      case 'FallbackJudging':
        return { ...out, acceptance: this.idx(s.acceptance), hold: hold(s.hold), delivery: this.idx(s.delivery), attempt: s.delivery.attempt, fallbackSince: t(s.fallbackSince) };
      case 'Escalated':
        return { ...out, acceptance: this.idx(s.acceptance), hold: hold(s.hold), delivery: this.idx(s.delivery), attempt: s.delivery.attempt, escalation: { by: s.escalation.by, at: t(s.escalation.at), appealDecideBy: t(s.escalation.appealDecideBy) } };
      case 'Defaulted':
        return { ...out, acceptance: this.idx(s.acceptance), hold: hold(s.hold), from: s.from, defaultedAt: t(s.defaultedAt) };
      case 'Released':
      case 'Refunded': {
        const v = s.via;
        const via: ViaSnap =
          v.kind === 'first_instance'
            ? { kind: 'first_instance', role: v.role, decision: this.idx(v.decision), delivery: this.idx(v.delivery), appeal: appeal(v.appeal) }
            : v.kind === 'early_accept'
              ? { kind: 'early_accept', earlyAccept: this.idx(v.earlyAccept) }
              : v.kind === 'escalation'
                ? { kind: 'escalation', decision: this.idx(v.decision) }
                : v.kind === 'reclaim'
                  ? { kind: 'reclaim' }
                  : { kind: 'default_outcome', from: v.from };
        return { ...out, settledAt: t(s.settledAt), via };
      }
      case 'Expired':
        return { ...out, from: s.from, expiredAt: t(s.expiredAt) };
      case 'Settled':
        return { ...out, settledAt: t(s.settledAt), from: s.from, settlement: this.idx(s.settlement), payouts: this.idx(s.payouts), keyReleased: s.keyReleased };
    }
    return out;
  }
}

export function reachOf(s: EscrowState, prev: EscrowState | null): string | null {
  switch (s.kind) {
    case 'Released':
    case 'Refunded': {
      if (prev && (prev.kind === 'Released' || prev.kind === 'Refunded') && s.via.kind === 'first_instance') return `appeal-${s.via.appeal.kind}`;
      return `${s.kind}-${s.via.kind}${s.via.kind === 'first_instance' ? `-${s.via.role}` : ''}`;
    }
    case 'Escalated':
      return 'escalated';
    case 'FallbackJudging':
      return 'fallback-judging';
    case 'Defaulted':
      return 'defaulted';
    case 'Expired':
      return `expired-${s.from}`;
    case 'Settled':
      return `settled-${s.from}`;
    default:
      return null;
  }
}

export type Corruption = (st: PlanStep, r: { ok: boolean; code: string | null }) => { ok: boolean; code: string | null } | undefined;

export async function drive(p: Plan, observe: (checkpoint: string, value: unknown) => void, marginShift = 0): Promise<void> {
  const run = new Run(p.deal);
  for (const st of p.steps) {
    let ok = false;
    let code: string | null = null;
    let offered: Snap | null = null;
    try {
      if (st.ev === 'offer') {
        const { input, commitment } = run.offerInput(st);
        const r = offer(input);
        ok = r.ok;
        code = r.ok ? null : r.error.type;
        if (r.ok) {
          const mine = { index: st.i, id: commitment.id, terms: termsOf(commitment) };
          if (st.adopt && run.state === null) {
            run.adopted = mine;
            run.state = r.value;
          } else offered = run.snap(r.value, mine);
        }
      } else if (run.state) {
        const prev = run.state;
        const r = step(prev, run.event(st), p.deal.profile, p.deal.margin + marginShift);
        ok = r.ok;
        code = r.ok ? null : r.error.type;
        if (r.ok) {
          run.state = r.value;
          if (st.ev === 'deliver') run.posted = (r.value as Extract<EscrowState, { kind: 'Delivered' }>).delivery ?? null;
          const reach = reachOf(r.value, prev);
          if (reach) observe('reach', reach);
        }
      } else return;
    } catch (e) {
      ok = false;
      code = `threw: ${(e as Error).message}`;
    }
    if (!ok && code && !code.startsWith('threw')) observe('reach', `refused-${code}`);
    observe('step', { i: st.i, ok, code, snap: run.state ? run.snap(run.state) : null, offered, ...run.derived(p.deal.margin + marginShift) } satisfies StepObservation);
  }
}
