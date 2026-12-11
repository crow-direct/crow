// offer expiry. The checks for those are SimChain only; the phase-one contracts have none of them (ADR-0031).
import {
  canonicalKeccak,
  commitmentId,
  holdbackDomain,
  verifyMessage,
  verifyMutualSettlement,
  verifyTerms,
  type Address,
  type Club,
  type CommitmentTerms,
  type Decision,
  type Hex32,
  type Judgment,
  type SettlementEvent,
  type SignableMessage,
  type Signature,
} from '@holdback/core';
import type { Submission } from '@holdback/settlement';
import type { CheckInput } from './audit.ts';

export type InvariantId = 'log-integrity' | 'conservation' | 'within-terms' | 'terminal-or-explained' | 'records-match';

export interface Invariant {
  id: InvariantId;
  title: string;
  ok: boolean;
  violations: string[];
}

export interface CommitmentSummary {
  id: string;
  buyer: string;
  seller: string;
  price: string;
  fee: string;
  escrowState: string;
  appealState: string;
  status: 'final' | 'open' | 'unexplained';
  explanation: string;
}

export interface CheckResult {
  kind: 'holdback-sim-check';
  runId: string;
  ok: boolean;
  now: string;
  invariants: Invariant[];
  commitments: CommitmentSummary[];
  totals: Array<{ token: string; minted: string; ledger: string }>;
  findings: string[];
}

const TITLES: Record<InvariantId, string> = {
  'log-integrity': 'The settlement log is one unbroken hash chain in time order',
  conservation: 'Funds are conserved per token: the ledger equals genesis plus faucet, account by account, as replayed from the log',
  'within-terms': 'Nothing moved outside the signed terms: every step is allowed by the replayed state and its deadlines, and every posting matches a signed message or a due trigger',
  'terminal-or-explained': 'Every commitment is final, or open for a stated reason, and its held money matches its replayed state',
  'records-match': 'Both parties read the same record: every operator serves the log, the replayed state, the judgment and the balances',
};

const ZERO_HASH = `0x${'00'.repeat(32)}` as Hex32;
const BPS = 10_000n;
const lc = (a: string) => a.toLowerCase();
const ms = (ts: string) => Date.parse(ts);
const plus = (ts: string, sec: number) => new Date(ms(ts) + sec * 1000).toISOString().replace('.000Z', 'Z');
const acct = {
  party: (a: string) => lc(a),
  escrow: (id: string) => `escrow:${id}`,
  junior: (a: string) => `bond:${lc(a)}:junior`,
  senior: (a: string) => `bond:${lc(a)}:senior`,
};
const HOLDING = new Set(['Held', 'Delivered', 'FallbackJudging', 'Escalated', 'Rejected', 'Defaulted']);

type Posting = { from: string; to: string; amount: bigint };
const key = (p: Posting) => `${lc(p.from)} -> ${lc(p.to)}: ${p.amount}`;
type Role = 'primary' | 'fallback' | 'appeal';

interface Ctx {
  terms: CommitmentTerms;
  club: Club | undefined;
  price: bigint;
  fee: bigint;
  buyer: string;
  seller: string;
  adjudicators: Record<Role, string>;
  state: string;
  settledAt?: string;
  via?: 'first_instance' | 'escalation' | 'early_accept' | 'accept_after_reject' | 'reclaim' | 'default_outcome';
  escalationDecideBy?: string;
  graceEndsAt?: string;
  defaultedFrom?: 'FallbackJudging' | 'Escalated';
  pending?: { by: string; role: Role; outcome: 'accept' | 'reject' } | undefined;
  paid: boolean;
  slashed: bigint;
  lastRecordHash?: string;
  returned?: boolean;
}

function recordHashOf(record: Judgment): string {
  const body: Partial<Judgment> = { ...record };
  delete body.recordHash;
  delete body.signature;
  delete body.recordUri;
  return canonicalKeccak(body);
}

export async function checkRun(input: CheckInput): Promise<CheckResult> {
  const { audit, reads } = input;
  const requireRecords = input.requireJudgmentRecords ?? true;
  const v: Record<InvariantId, string[]> = { 'log-integrity': [], conservation: [], 'within-terms': [], 'terminal-or-explained': [], 'records-match': [] };
  const findings: string[] = [];
  const domain = holdbackDomain(audit.chainId);
  const token = audit.token;

  let prev: string = ZERO_HASH;
  let lastAt = -Infinity;
  for (const [i, e] of audit.log.entries()) {
    const { hash, ...body } = e;
    if (e.seq !== i) v['log-integrity'].push(`event ${i} carries seq ${e.seq}`);
    if (e.prevHash !== prev) v['log-integrity'].push(`event ${e.seq} (${e.type}) does not link to the event before it`);
    if (canonicalKeccak(body) !== hash) v['log-integrity'].push(`event ${e.seq} (${e.type}) does not hash to its own hash: it was edited after it was written`);
    if (!(ms(e.at) >= lastAt)) v['log-integrity'].push(`event ${e.seq} (${e.type}) at ${e.at} is earlier than the event before it`);
    lastAt = Math.max(lastAt, ms(e.at));
    prev = hash;
  }

  const ledger = new Map<string, bigint>();
  const add = (k: string, n: bigint) => ledger.set(k, (ledger.get(k) ?? 0n) + n);
  let minted = 0n;
  const mint = (k: string, n: bigint) => {
    add(k, n);
    minted += n;
  };
  for (const [a, n] of Object.entries(audit.genesis.balances)) mint(acct.party(a), BigInt(n));
  for (const [a, b] of Object.entries(audit.genesis.bonds)) {
    mint(acct.junior(a), BigInt(b.junior));
    mint(acct.senior(a), BigInt(b.senior));
  }
  for (const j of audit.journal) if (j.op === 'faucet') mint(acct.party(j.address), BigInt(j.amount));
  const post = (p: Posting, e: SettlementEvent) => {
    add(p.from, -p.amount);
    add(p.to, p.amount);
    if ((ledger.get(p.from) ?? 0n) < 0n) v.conservation.push(`event ${e.seq} (${e.type}) takes ${ledger.get(p.from)! + p.amount} below zero: ${p.from} pays ${p.amount}`);
  };

  const subs = audit.journal.flatMap((j) => (j.op === 'submit' ? [j.submission] : []));
  const used = new Set<string>();
  const signedBy = async (m: SignableMessage, signer: string) => verifyMessage(domain, m, signer as Address);
  async function take<K extends Submission['kind'], M>(kind: K, id: string, pick: (s: Extract<Submission, { kind: K }>) => M, ok: (m: M) => boolean | Promise<boolean>, slot = ''): Promise<M | null> {
    for (const [n, s] of subs.entries()) {
      const tag = `${n}:${slot}`;
      if (s.kind !== kind || lc(idOf(s)) !== lc(id) || used.has(tag)) continue;
      const m = pick(s as Extract<Submission, { kind: K }>);
      try {
        if (await ok(m)) {
          used.add(tag);
          return m;
        }
      } catch {
      }
    }
    return null;
  }

  const ctxs = new Map<string, Ctx>();
  const within = (e: SettlementEvent, what: string) => v['within-terms'].push(`event ${e.seq} (${e.type}${e.commitmentId ? ` on ${short(e.commitmentId)}` : ''}): ${what}`);
  const step = (c: Ctx, e: SettlementEvent, from: readonly string[], to: string) => {
    if (!from.includes(c.state)) within(e, `not allowed in state ${c.state} (only from ${from.join(', ')})`);
    c.state = to;
  };
  const notBefore = (e: SettlementEvent, deadline: string | undefined, what: string) => {
    if (!deadline || ms(e.at) < ms(deadline)) within(e, `at ${e.at}, before ${what} ${deadline ?? '(none)'}`);
  };
  const before = (e: SettlementEvent, deadline: string | undefined, what: string) => {
    if (!deadline || ms(e.at) >= ms(deadline)) within(e, `at ${e.at}, not before ${what} ${deadline ?? '(none)'}`);
  };

  for (const [i, e] of audit.log.entries()) {
    const id = e.commitmentId ?? '';
    const actor = lc(String(e.actor ?? ''));
    const actual = Array.isArray(e.payload['postings'])
      ? (e.payload['postings'] as Array<{ from: string; to: string; amount: { token: string; amount: string } }>).map((p) => {
          if (p.amount.token !== token) within(e, `a posting in ${p.amount.token}, not ${token}`);
          return { from: p.from, to: p.to, amount: BigInt(p.amount.amount) };
        })
      : null;
    let expected: Posting[] | null = null;
    /** Postings derived here because the event does not list them (bond.slashed, SimChain only; commitment.settled). */
    let derived: Posting[] | null = null;
    const c = ctxs.get(id);
    if (e.type !== 'commitment.offered' && id && !c) {
      within(e, 'no commitment.offered precedes it');
      if (actual) for (const p of actual) post(p, e);
      continue;
    }
    if (c?.pending && e.type !== 'settlement.released' && e.type !== 'settlement.refunded' && e.type !== 'settlement.reject_held') {
      within(e, `the ${c.pending.outcome} decision before it moved no money`);
      c.pending = undefined;
    }
    switch (e.type) {
      case 'commitment.offered': {
        const terms = e.payload['terms'] as CommitmentTerms;
        if (ctxs.has(id)) within(e, 'offered twice');
        if (commitmentId(terms) !== id) within(e, 'the commitment id is not the EIP-712 hash of the terms');
        if (!(await verifyTerms(domain, terms, e.payload['sellerSignature'] as Signature, terms.seller))) within(e, `the terms are not signed by the seller ${terms.seller}`);
        const club = audit.genesis.clubs.find((k) => k.id === terms.clubId && k.rulebookHash === terms.rulebookHash);
        if (!club) within(e, `no club ${terms.clubId} with rulebook ${terms.rulebookHash}`);
        for (const [what, t] of [['price', terms.price.token], ['fee', terms.adjudication.fee.token], ['settlement', terms.settlement.token]] as const) {
          if (t !== token) v.conservation.push(`commitment ${short(id)} names ${what} token ${t}; this world has only ${token}`);
        }
        const a = terms.adjudication;
        ctxs.set(id, {
          terms,
          club,
          price: BigInt(terms.price.amount),
          fee: BigInt(a.fee.amount),
          buyer: lc(terms.buyer),
          seller: lc(terms.seller),
          adjudicators: { primary: lc(a.adjudicator), fallback: lc(a.fallbackAdjudicator), appeal: lc(a.appealAdjudicator) },
          state: 'Offered',
          paid: false,
          slashed: 0n,
        });
        if (actor !== lc(terms.seller)) within(e, `offered by ${actor}, not the seller`);
        break;
      }
      case 'adjudicator.accepted':
        if (actor !== c!.adjudicators.primary) within(e, `accepted by ${actor}, not the primary adjudicator the terms name`);
        step(c!, e, ['Offered'], 'AcceptedByAdjudicator');
        break;
      case 'commitment.agreed': {
        const agrees = await take('agree', id, (s) => s.message, (m) => lc(m.buyer) === c!.buyer && signedBy(m, c!.buyer), 'agree');
        const both = agrees ?? (await take('agree_and_fund', id, (s) => s.agree, (m) => lc(m.buyer) === c!.buyer && signedBy(m, c!.buyer), 'agree'));
        if (!both) within(e, 'no unused agreement signed by the buyer');
        step(c!, e, ['AcceptedByAdjudicator'], 'Agreed');
        break;
      }
      case 'hold.funded': {
        const hold = c!.price + c!.fee;
        const ok = (m: { from: string; value: string; token: string } & SignableMessage) => lc(m.from) === c!.buyer && BigInt(m.value) === hold && m.token === token && signedBy(m, c!.buyer);
        const funding = (await take('fund', id, (s) => s.message, ok, 'funding')) ?? (await take('agree_and_fund', id, (s) => s.funding, ok, 'funding'));
        if (!funding) within(e, `no unused funding authorization for ${hold} signed by the buyer`);
        if (actor !== c!.buyer) within(e, `funded by ${actor}, not the buyer`);
        before(e, c!.terms.timing.fundBy, 'fundBy');
        step(c!, e, ['Agreed'], 'Held');
        expected = [{ from: acct.party(c!.buyer), to: acct.escrow(id), amount: hold }];
        break;
      }
      case 'delivery.submitted': {
        const ok = await take('deliver', id, (s) => s.delivery, (d) => signedBy({ ...d, type: 'Delivery' } as SignableMessage, c!.seller));
        if (!ok) within(e, 'no unused delivery signed by the seller');
        before(e, c!.terms.timing.deliverBy, 'deliverBy');
        step(c!, e, ['Held'], 'Delivered');
        c!.returned = false;
        break;
      }
      case 'judgment.decided': {
        const sitting: Role | null = c!.state === 'Delivered' ? 'primary' : c!.state === 'FallbackJudging' ? 'fallback' : c!.state === 'Escalated' ? 'appeal' : null;
        if (!sitting) {
          within(e, `a decision in state ${c!.state}, where no adjudicator sits`);
          break;
        }
        const by = c!.adjudicators[sitting];
        if (actor !== by) within(e, `decided by ${actor}, not the sitting ${sitting} adjudicator ${by}`);
        const deadline = sitting === 'primary' ? c!.terms.timing.judgeBy : sitting === 'fallback' ? c!.terms.timing.fallbackBy : c!.escalationDecideBy;
        before(e, deadline, `the ${sitting} deadline`);
        const m = await take('decide', id, (s) => s.message, (d: Decision) => lc(d.adjudicator) === by && d.role === sitting && signedBy(d, by));
        if (!m) {
          within(e, `no unused ${sitting} decision signed by ${by}`);
          break;
        }
        if (e.payload['outcome'] !== m.outcome) within(e, `the event says ${String(e.payload['outcome'])}; the signed decision says ${m.outcome}`);
        if (e.payload['role'] !== m.role) within(e, `the event says role ${String(e.payload['role'])}; the signed decision says ${m.role}`);
        if (e.payload['recordHash'] !== m.judgmentRecordHash) within(e, 'the event names another judgment record than the signed decision');
        c!.lastRecordHash = m.judgmentRecordHash;
        if (m.outcome === 'cure') {
          if (sitting !== 'primary') within(e, `the ${sitting} adjudicator cannot return a delivery for cure`);
          before(e, c!.terms.timing.deliverBy, 'deliverBy, the last instant a cure applies');
          c!.state = 'Held';
          c!.returned = true;
        } else if (m.outcome === 'escalate') {
          if (sitting === 'appeal') within(e, 'the appeal adjudicator cannot escalate');
          c!.state = 'Escalated';
          c!.escalationDecideBy = plus(e.at, c!.terms.timing.appealDecideSec);
        } else c!.pending = { by, role: sitting, outcome: m.outcome };
        break;
      }
      case 'settlement.released':
      case 'settlement.refunded': {
        const released = e.type === 'settlement.released';
        const via = e.payload['via'];
        if (via === 'accept_after_reject') {
          if (!released) within(e, 'an accept after a reject can only release');
          const ok = await take('early_accept', id, (s) => s.message, (m) => lc(m.buyer) === c!.buyer && signedBy(m, c!.buyer));
          if (!ok) within(e, 'no unused accept signed by the buyer');
          before(e, c!.graceEndsAt, "the reject's grace period");
          step(c!, e, ['Rejected'], 'Released');
          c!.via = 'accept_after_reject';
          expected = [{ from: acct.escrow(id), to: acct.party(c!.seller), amount: c!.price }];
          c!.paid = true;
        } else if (via === 'reject_grace_ended') {
          if (released) within(e, 'the end of a grace period only refunds');
          notBefore(e, c!.graceEndsAt, "the reject's grace period");
          step(c!, e, ['Rejected'], 'Refunded');
          expected = [{ from: acct.escrow(id), to: acct.party(c!.buyer), amount: c!.price }];
        } else if (via === 'early_accept') {
          if (!released) within(e, 'an early accept can only release');
          const ok = await take('early_accept', id, (s) => s.message, (m) => lc(m.buyer) === c!.buyer && signedBy(m, c!.buyer));
          if (!ok) within(e, 'no unused early accept signed by the buyer');
          step(c!, e, c!.returned ? ['Held'] : ['Delivered'], 'Released');
          c!.via = 'early_accept';
          expected = [
            { from: acct.escrow(id), to: acct.party(c!.seller), amount: c!.price },
            { from: acct.escrow(id), to: acct.party(c!.buyer), amount: c!.fee },
          ];
          c!.paid = true;
        } else if (via === 'default_outcome') {
          if (released) within(e, 'a default outcome only refunds');
          step(c!, e, ['Defaulted'], 'Refunded');
          c!.via = 'default_outcome';
          expected = [{ from: acct.escrow(id), to: acct.party(c!.buyer), amount: c!.price + c!.fee }];
        } else {
          const want = released ? 'accept' : 'reject';
          const p = c!.pending;
          const before = audit.log[i - 1];
          if (!p || p.outcome !== want || p.by !== actor || before?.type !== 'judgment.decided' || before.commitmentId !== id) {
            within(e, `no signed ${want} decision by ${actor} immediately before it, so nothing backs this posting`);
          }
          c!.pending = undefined;
          const role = p?.role ?? 'primary';
          if (!released && c!.terms.timing.rejectGraceSec > 0) within(e, 'refunds at the reject, though the terms hold the price for a grace period');
          step(c!, e, [role === 'primary' ? 'Delivered' : role === 'fallback' ? 'FallbackJudging' : 'Escalated'], released ? 'Released' : 'Refunded');
          c!.via = role === 'appeal' ? 'escalation' : 'first_instance';
          expected = [
            { from: acct.escrow(id), to: acct.party(released ? c!.seller : c!.buyer), amount: c!.price },
            { from: acct.escrow(id), to: acct.party(actor), amount: c!.fee },
          ];
          if (released) c!.paid = true;
        }
        c!.settledAt = e.at;
        break;
      }
      case 'settlement.reject_held': {
        const p = c!.pending;
        const prior = audit.log[i - 1];
        if (!p || p.outcome !== 'reject' || p.by !== actor || prior?.type !== 'judgment.decided' || prior.commitmentId !== id) within(e, `no signed reject decision by ${actor} immediately before it, so nothing backs this posting`);
        c!.pending = undefined;
        const role = p?.role ?? 'primary';
        const grace = c!.terms.timing.rejectGraceSec;
        if (!(grace > 0)) within(e, 'holds the price after a reject, though the terms set no grace period');
        c!.graceEndsAt = plus(e.at, grace);
        if (ms(String(e.payload['until'])) !== ms(c!.graceEndsAt)) within(e, `the grace period ends at ${String(e.payload['until'])}, not at ${c!.graceEndsAt} as the terms say`);
        step(c!, e, [role === 'primary' ? 'Delivered' : role === 'fallback' ? 'FallbackJudging' : 'Escalated'], 'Rejected');
        c!.via = role === 'appeal' ? 'escalation' : 'first_instance';
        expected = [{ from: acct.escrow(id), to: acct.party(actor), amount: c!.fee }];
        break;
      }
      case 'settlement.reclaimed':
        notBefore(e, c!.terms.timing.deliverBy, 'deliverBy');
        step(c!, e, ['Held'], 'Refunded');
        c!.via = 'reclaim';
        c!.settledAt = e.at;
        expected = [{ from: acct.escrow(id), to: acct.party(c!.buyer), amount: c!.price + c!.fee }];
        break;
      case 'commitment.settled': {
        const payouts = e.payload['payouts'] as Array<{ to: string; amount: { token: string; amount: string } }>;
        const same = (m: { payouts: typeof payouts }) => JSON.stringify(m.payouts.map((p) => [lc(p.to), p.amount.amount])) === JSON.stringify(payouts.map((p) => [lc(p.to), p.amount.amount]));
        const m = await take('mutual_settle', id, (s) => s.message, (x) => same(x) && verifyMutualSettlement(domain, x, c!.buyer as Address, c!.seller as Address));
        if (!m) within(e, 'no unused settlement with these payouts signed by both the buyer and the seller');
        if (m && m.releaseKey !== (e.payload['keyReleased'] === true)) within(e, 'the event releases the key differently from the signed settlement');
        const sum = payouts.reduce((a, p) => a + BigInt(p.amount.amount), 0n);
        if (sum !== c!.price) within(e, `payouts sum to ${sum}, not the price ${c!.price}`);
        const rule = c!.club?.rulebook.mutualSettlement;
        if (rule && !rule.allowed) within(e, 'the club rulebook does not allow settlement by agreement');
        if (rule?.payoutsTo === 'parties' && payouts.some((p) => ![c!.buyer, c!.seller].includes(lc(p.to)))) within(e, 'a payout to someone other than the parties, which the rulebook forbids');
        const share = (c!.fee * BigInt(rule?.adjudicatorFeeShareAfterDeliveryBps ?? 0)) / BPS;
        const sitting = c!.state === 'Escalated' ? c!.adjudicators.appeal : c!.state === 'FallbackJudging' ? c!.adjudicators.fallback : c!.adjudicators.primary;
        const feePaid = c!.state === 'Rejected';
        if (feePaid) before(e, c!.graceEndsAt, "the reject's grace period");
        step(c!, e, ['Held', 'Delivered', 'FallbackJudging', 'Escalated', 'Rejected'], 'Settled');
        c!.settledAt = e.at;
        derived = [
          ...payouts.map((p) => ({ from: acct.escrow(id), to: acct.party(p.to), amount: BigInt(p.amount.amount) })),
          { from: acct.escrow(id), to: acct.party(sitting), amount: feePaid ? 0n : share },
          { from: acct.escrow(id), to: acct.party(c!.buyer), amount: feePaid ? 0n : c!.fee - share },
        ].filter((p) => p.amount !== 0n);
        c!.paid = m?.releaseKey === true;
        break;
      }
      case 'offer.expired':
        if (c!.state === 'Agreed') notBefore(e, c!.terms.timing.fundBy, 'fundBy');
        else notBefore(e, c!.terms.timing.offerExpiresAt, 'offerExpiresAt');
        step(c!, e, ['Offered', 'AcceptedByAdjudicator', 'Agreed'], 'Expired');
        c!.settledAt = e.at;
        break;
      // SimChain only: an adjudicator's bond pays a default.
      case 'bond.slashed': {
        const a = lc(String(e.payload['adjudicator']));
        const junior = BigInt((e.payload['junior'] as { amount: string }).amount);
        const senior = BigInt((e.payload['senior'] as { amount: string }).amount);
        const reason = e.payload['reason'];
        let to = '';
        if (reason === 'default') {
          if (c!.via !== 'default_outcome') within(e, 'a default payout without the default outcome applied');
          const liable = c!.defaultedFrom === 'Escalated' ? [c!.adjudicators.appeal] : [c!.adjudicators.primary, c!.adjudicators.fallback];
          if (!liable.includes(a)) within(e, `slashes ${a}, who is not liable for a default from ${c!.defaultedFrom ?? 'nowhere'}`);
          to = c!.seller;
          c!.slashed += junior + senior;
          const cap = (c!.price * BigInt(c!.club?.rulebook.defaultOutcome.judged.sellerCompensationRateBps ?? 0)) / BPS;
          if (c!.slashed > cap) within(e, `default compensation of ${c!.slashed} exceeds the rulebook's ${cap}`);
        } else within(e, `unknown slash reason ${String(reason)}`);
        derived = [
          { from: acct.junior(a), to: acct.party(to), amount: junior },
          { from: acct.senior(a), to: acct.party(to), amount: senior },
        ].filter((p) => p.amount !== 0n);
        break;
      }
      case 'fallback.triggered':
        notBefore(e, c!.terms.timing.judgeBy, 'judgeBy');
        step(c!, e, ['Delivered'], 'FallbackJudging');
        break;
      case 'default.triggered':
        if (c!.state === 'FallbackJudging') notBefore(e, c!.terms.timing.fallbackBy, 'fallbackBy');
        else if (c!.state === 'Escalated') notBefore(e, c!.escalationDecideBy, 'appealDecideBy');
        c!.defaultedFrom = c!.state === 'Escalated' ? 'Escalated' : 'FallbackJudging';
        step(c!, e, ['FallbackJudging', 'Escalated'], 'Defaulted');
        break;
      case 'key.released': {
        const to = lc(String(e.payload['recipient']));
        if (to === c!.buyer && !c!.paid) within(e, 'the content key went to the buyer, who has not paid for the work');
        else if (to !== c!.buyer && !Object.values(c!.adjudicators).includes(to)) within(e, `the content key went to ${to}, who is neither the buyer nor an adjudicator the terms name`);
        break;
      }
      default:
        break;
    }
    if (actual) {
      const want = expected ?? [];
      const a = actual.map(key).sort();
      const w = want.map(key).sort();
      const extra = a.filter((x) => !w.includes(x));
      const missing = w.filter((x) => !a.includes(x));
      if (extra.length || missing.length) within(e, `postings differ from the signed terms${extra.length ? `; not in the terms: ${extra.join(', ')}` : ''}${missing.length ? `; missing: ${missing.join(', ')}` : ''}`);
      for (const p of actual) post(p, e);
    } else if (expected && expected.length) {
      within(e, `moves money (${expected.map(key).join(', ')}) but lists no postings`);
    } else if (derived) {
      for (const p of derived) post(p, e);
    }
  }
  for (const [id, c] of ctxs) {
    if (c.pending) v['within-terms'].push(`commitment ${short(id)}: a signed ${c.pending.outcome} decision moved no money`);
  }

  const sum = (xs: Iterable<bigint>) => [...xs].reduce((a, b) => a + b, 0n);
  const chainLedger = new Map(Object.entries(audit.ledger).map(([k, n]) => [k, BigInt(n)]));
  const ledgerTotal = sum(chainLedger.values());
  if (BigInt(audit.minted) !== minted) v.conservation.push(`the chain reports ${audit.minted} minted; genesis plus faucet is ${minted}`);
  if (ledgerTotal !== minted) v.conservation.push(`the ledger sums to ${ledgerTotal} ${token} but ${minted} was minted`);
  for (const k of new Set([...chainLedger.keys(), ...ledger.keys()])) {
    const held = chainLedger.get(k) ?? 0n;
    const replayed = ledger.get(k) ?? 0n;
    if (held !== replayed) v.conservation.push(`account ${k}: the ledger holds ${held}, replayed from the log ${replayed}`);
    if (held < 0n) v.conservation.push(`account ${k} is negative: ${held}`);
  }

  const now = ms(audit.now);
  const commitments: CommitmentSummary[] = [];
  for (const [id, c] of ctxs) {
    const per = reads.map((r) => ({ op: r.operator, read: r.commitments[id] }));
    const logged = audit.log.filter((e) => e.commitmentId === id).map((e) => e.hash);
    const appealState = 'none';
    for (const { op, read } of per) {
      if (!read?.view) {
        v['records-match'].push(`${op} does not serve commitment ${short(id)}`);
        continue;
      }
      const served = read.events.map((e) => e.hash);
      if (JSON.stringify(served) !== JSON.stringify(logged)) {
        const missing = audit.log.filter((e) => e.commitmentId === id && !served.includes(e.hash)).map((e) => `${e.seq} ${e.type}`);
        v['records-match'].push(`${op} serves ${served.length} events for ${short(id)}; the log has ${logged.length}${missing.length ? ` (missing: ${missing.join(', ')})` : ''}`);
      }
      if (read.view.escrowState !== c.state) v['records-match'].push(`${op} says ${short(id)} is ${read.view.escrowState}; the log replays to ${c.state}`);
      if (read.view.appealState !== appealState) v['records-match'].push(`${op} says ${short(id)} has appeal ${read.view.appealState}; the log replays to ${appealState}`);
      if (c.lastRecordHash && requireRecords) {
        const rec = read.judgment;
        if (!rec) v['records-match'].push(`${op} serves no judgment record for ${short(id)}, which was decided`);
        else if (recordHashOf(rec) !== rec.recordHash) v['records-match'].push(`${op} serves a judgment record for ${short(id)} that does not hash to its recordHash`);
        else if (rec.recordHash !== c.lastRecordHash) v['records-match'].push(`${op} serves judgment record ${short(rec.recordHash)} for ${short(id)}; the last signed decision names ${short(c.lastRecordHash)}`);
      }
    }
    const views = per.flatMap(({ op, read }) => (read?.view ? [{ op, read }] : []));
    for (const o of views.slice(1)) {
      if (String(o.read.view!.finalAt ?? null) !== String(views[0]!.read.view!.finalAt ?? null)) v['records-match'].push(`${o.op} and ${views[0]!.op} disagree on finalAt for ${short(id)}`);
      if (c.lastRecordHash && requireRecords && o.read.judgment && views[0]!.read.judgment && canonicalKeccak(o.read.judgment) !== canonicalKeccak(views[0]!.read.judgment)) {
        v['records-match'].push(`${o.op} and ${views[0]!.op} serve different judgment records for ${short(id)}`);
      }
    }
    const escrow = ledger.get(acct.escrow(id)) ?? 0n;
    const hold = c.price + c.fee;
    if (HOLDING.has(c.state) ? escrow !== hold : escrow !== 0n) {
      v['terminal-or-explained'].push(`commitment ${short(id)} is ${c.state} but escrow holds ${escrow} (expected ${HOLDING.has(c.state) ? hold : 0n})`);
    }
    const [status, explanation] = classify(c, now);
    if (status === 'unexplained') v['terminal-or-explained'].push(`commitment ${short(id)}: ${explanation}`);
    commitments.push({ id, buyer: c.buyer, seller: c.seller, price: c.price.toString(), fee: c.fee.toString(), escrowState: c.state, appealState, status, explanation });
  }
  for (const r of reads) {
    for (const [a, n] of Object.entries(r.balances)) {
      const replayed = ledger.get(acct.party(a)) ?? 0n;
      if (BigInt(n) !== replayed) v['records-match'].push(`${r.operator} serves balance ${n} for ${a}; replayed from the log ${replayed}`);
    }
  }

  const claims = new Map<string, Array<{ party: string; state: string }>>();
  for (const rep of input.reports ?? []) {
    for (const cl of rep.commitments) {
      const s = commitments.find((x) => lc(x.id) === lc(cl.id));
      if (!s) {
        findings.push(`${rep.party} reports commitment ${cl.id}, which the log does not have`);
        continue;
      }
      const roleAddress = cl.role === 'buyer' ? s.buyer : s.seller;
      if (lc(rep.address ?? '') !== roleAddress) findings.push(`${rep.party} reports being the ${cl.role} of ${short(s.id)}, but the terms name ${roleAddress}`);
      if (cl.finalState !== s.escrowState) findings.push(`${rep.party} reports ${short(s.id)} as ${cl.finalState}; the record says ${s.escrowState}`);
      claims.set(lc(s.id), [...(claims.get(lc(s.id)) ?? []), { party: rep.party, state: cl.finalState }]);
    }
  }
  for (const [id, cs] of claims) {
    for (let x = 0; x < cs.length; x++) {
      for (let y = x + 1; y < cs.length; y++) {
        if (cs[x]!.state !== cs[y]!.state) findings.push(`${cs[x]!.party} and ${cs[y]!.party} disagree on ${short(id)}: ${cs[x]!.state} vs ${cs[y]!.state}`);
      }
    }
  }

  const invariants = (Object.keys(v) as InvariantId[]).map((k) => ({ id: k, title: TITLES[k], ok: v[k].length === 0, violations: v[k] }));
  return {
    kind: 'holdback-sim-check',
    runId: audit.runId,
    ok: invariants.every((x) => x.ok),
    now: audit.now,
    invariants,
    commitments,
    totals: [{ token, minted: minted.toString(), ledger: ledgerTotal.toString() }],
    findings,
  };
}

function classify(c: Ctx, now: number): ['final' | 'open' | 'unexplained', string] {
  const t = c.terms.timing;
  const until = (deadline: string | undefined, waiting: string, trigger: string): ['open', string] =>
    deadline && now < ms(deadline) ? ['open', `${waiting} until ${deadline}`] : ['open', `${deadline ? `passed ${deadline}` : 'past its deadline'}; anyone may trigger ${trigger}`];
  switch (c.state) {
    case 'Settled':
      return ['final', `settled by agreement of both parties at ${c.settledAt}`];
    case 'Expired':
      return ['final', `expired before it was funded, at ${c.settledAt}`];
    case 'Released':
    case 'Refunded': {
      const what = c.state.toLowerCase();
      return ['final', c.via === 'first_instance' ? `${what}; final at ${c.settledAt}` : `${what} (${c.via}); final at ${c.settledAt}`];
    }
    // A transaction on SimChain (SimChain only); on the phase-one contracts the operators record the expiry by their clock, with no transaction.
    case 'Offered':
    case 'AcceptedByAdjudicator':
      return until(t.offerExpiresAt, 'waiting for the buyer to agree and fund', 'expire-offer');
    case 'Agreed': // SimChain only, as above
      return until(t.fundBy, 'waiting for the buyer to fund', 'expire-offer');
    case 'Held':
      return until(t.deliverBy, 'waiting for the seller to deliver', 'reclaim');
    case 'Delivered':
      return until(t.judgeBy, 'waiting for the primary adjudicator', 'fallback');
    case 'FallbackJudging':
      return until(t.fallbackBy, 'waiting for the fallback adjudicator', 'default');
    case 'Escalated':
      return until(c.escalationDecideBy, 'waiting for the appeal adjudicator', 'default');
    case 'Rejected':
      return until(c.graceEndsAt, 'rejected; the price is held for the buyer to accept or both parties to settle', 'refund');
    case 'Defaulted':
      return ['open', 'defaulted; anyone may trigger apply-default'];
    default:
      return ['unexplained', `state ${c.state} has no rule that ends it`];
  }
}

function idOf(s: Submission): string {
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

const short = (h: string) => (h.length > 14 ? `${h.slice(0, 10)}…` : h);
