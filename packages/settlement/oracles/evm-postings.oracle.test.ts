import { differs, oracleProperty, pass, type Observation, type Verdict } from '@tanstack/oracles';
import fc from 'fast-check';
import type { AnyCommitmentTerms, Hex32 } from '@holdback/core';
import { outPostings, type DecodedLog } from '../evm/evm-settlement.js';

type Call = 'decide' | 'earlyAccept' | 'reclaim' | 'triggerDefault' | 'triggerFallback' | 'mutualSettle' | 'deliver' | 'agreeAndFund';
type Role = 'primary' | 'fallback' | 'appeal';
interface PostingHistory {
  call: Call;
  outcome: 'accept' | 'reject';
  role: Role;
  price: bigint;
  fee: bigint;
  noise: string[];
  order: number;
}
interface Line {
  to: string;
  amount: string;
}

const ID = `0x${'ab'.repeat(32)}` as Hex32;
const ADDR = {
  buyer: '0x1111111111111111111111111111111111111111',
  seller: '0x2222222222222222222222222222222222222222',
  pay: '0x3333333333333333333333333333333333333333',
  payout: '0x4444444444444444444444444444444444444444',
  primary: '0x5555555555555555555555555555555555555555',
  fallback: '0x6666666666666666666666666666666666666666',
  appeal: '0x7777777777777777777777777777777777777777',
  rules: '0x8888888888888888888888888888888888888888',
} as const;
const TERMS = { buyer: ADDR.buyer, seller: ADDR.seller, buyerPaymentAddress: ADDR.pay, sellerPayoutAddress: ADDR.payout } as unknown as AnyCommitmentTerms;

const arbitrary: fc.Arbitrary<PostingHistory> = fc.record({
  call: fc.constantFrom<Call>('decide', 'earlyAccept', 'reclaim', 'triggerDefault', 'triggerFallback', 'mutualSettle', 'deliver', 'agreeAndFund'),
  outcome: fc.constantFrom('accept' as const, 'reject' as const),
  role: fc.constantFrom<Role>('primary', 'fallback', 'appeal'),
  price: fc.bigInt({ min: 0n, max: 2n ** 120n - 1n }),
  fee: fc.bigInt({ min: 0n, max: 10n ** 12n }),
  noise: fc.array(fc.constantFrom('StageChanged', 'Delivered', 'KeyReleased', 'Funded', 'AdjudicatorAccepted'), { maxLength: 3 }),
  order: fc.nat(),
});

function chainLogs(h: PostingHistory): DecodedLog[] {
  const log = (eventName: string, args: Record<string, unknown>): DecodedLog => ({ address: ADDR.rules, eventName, args });
  const decider = ADDR[h.role];
  const money: DecodedLog[] =
    h.call === 'decide'
      ? [h.outcome === 'accept' ? log('PaymentReleased', { amount: h.price }) : log('Refunded', { amount: h.price }), log('FeePaid', { adjudicator: decider, amount: h.fee })]
      : h.call === 'earlyAccept'
        ? [log('PaymentReleased', { amount: h.price }), log('Refunded', { amount: h.fee })]
        : h.call === 'reclaim' || h.call === 'triggerDefault'
          ? [log('Refunded', { amount: h.price + h.fee })]
          : [];
  const all = [...money, ...h.noise.map((n) => log(n, { commitmentId: ID }))];
  const k = all.length ? h.order % all.length : 0;
  return [...all.slice(k), ...all.slice(0, k)];
}

function paidAsClosed(h: PostingHistory): Line[] {
  const lines: Array<[string, bigint]> =
    h.call === 'decide'
      ? [[h.outcome === 'accept' ? ADDR.payout : ADDR.pay, h.price], [ADDR[h.role], h.fee]]
      : h.call === 'earlyAccept'
        ? [[ADDR.payout, h.price], [ADDR.pay, h.fee]]
        : h.call === 'reclaim' || h.call === 'triggerDefault'
          ? [[ADDR.pay, h.price + h.fee]]
          : [];
  return sortLines(lines.filter(([, a]) => a > 0n).map(([to, amount]) => ({ to, amount: amount.toString() })));
}

const sortLines = (l: Line[]) => [...l].sort((a, b) => (a.to + a.amount < b.to + b.amount ? -1 : 1));

function drive(h: PostingHistory, observe: (checkpoint: string, value: unknown) => void): void {
  const out = outPostings(h.call, ID, TERMS, chainLogs(h), h.call === 'decide' ? h.role : undefined);
  observe('postings', { from: [...new Set(out.map((p) => p.from))], lines: sortLines(out.map((p) => ({ to: p.to, amount: p.amount.toString() }))) });
}

function check(_h: PostingHistory, trace: ReadonlyArray<Observation>, expected: Line[]): Verdict {
  const v = trace.find((o) => o.checkpoint === 'postings')?.value as { from: string[]; lines: Line[] } | undefined;
  if (!v) return differs('postings', 'paid as closed', undefined, expected) ?? pass;
  return (
    differs('postings', 'paid as closed', v.lines, expected, 'the book records money leaving the escrow to other addresses or amounts than the closing call paid') ??
    differs('postings', 'from the escrow', v.from, expected.length ? [`escrow:${ID}`] : [], 'a posting does not come from this deal\'s escrow') ??
    pass
  );
}

const fixed = (name: string, h: Partial<PostingHistory>) => ({ name, history: { call: 'decide', outcome: 'accept', role: 'primary', price: 2_000_000n, fee: 50_000n, noise: [], order: 0, ...h } as PostingHistory });

oracleProperty<PostingHistory, Line[]>({
  id: 'evm.postings-paid-as-closed',
  law: {
    statement:
      "For a call that closes a deal on the phase-one rules contract, the operator's book records exactly the money the contract moved out of the deal's escrow: a decision pays the price to the seller's payout address (accept) or the buyer's payment address (reject) and the fee to the deciding adjudicator; an early accept pays the price to the payout address and the fee back to the payment address; a reclaim or a default returns price plus fee to the payment address. Zero amounts are left out, and other calls record nothing.",
    authority: 'formal/Holdback.tla PaidAsClosed (phase_one); ADR-0033 (the two money addresses)',
    limits: "Covers outPostings only, with distinct payment and payout addresses and adjudicators who are not parties. It does not cover the follower, the retry path (T-677) or mutual settlements, whose postings the book records elsewhere. It owns the whole file so the gap report judges every mutant in evm-settlement.ts against this law and the existing tests.",
  },
  owns: ['evm/evm-settlement.ts'],
  histories: {
    arbitrary,
    runs: 200,
    fixedSeeds: [20261203],
    fixed: [fixed('accept', {}), fixed('reject by the fallback', { outcome: 'reject', role: 'fallback' }), fixed('early accept', { call: 'earlyAccept' }), fixed('reclaim', { call: 'reclaim' }), fixed('zero fee', { fee: 0n }), fixed('largest hold', { call: 'triggerDefault', price: 2n ** 120n - 1n - 50_000n })],
  },
  model: paidAsClosed,
  driver: drive,
  check,
  calibrations: [
    { name: 'the fee is booked to the seller', law: 'paid as closed', history: { fixed: 'accept' }, corrupt: (t) => t.map((o) => ({ ...o, value: { ...(o.value as object), lines: [{ to: ADDR.payout, amount: '2050000' }] } })) },
    { name: 'a refund is booked twice', law: 'paid as closed', history: { fixed: 'reclaim' }, corrupt: (t) => t.map((o) => { const v = o.value as { from: string[]; lines: Line[] }; return { ...o, value: { ...v, lines: [...v.lines, ...v.lines] } }; }) },
    { name: 'the posting names another escrow', law: 'from the escrow', history: { fixed: 'early accept' }, corrupt: (t) => t.map((o) => ({ ...o, value: { ...(o.value as object), from: ['escrow:0x00'] } })) },
  ],
});
