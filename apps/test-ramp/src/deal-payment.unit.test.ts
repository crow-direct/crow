import { privateKeyToAccount } from 'viem/accounts';
import { decodeFunctionData, keccak256, parseAbi, toBytes, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { commitmentIdOf, jcsHash, typedOf, type Domain } from '../../../examples/verify.ts';
import { exactUsd } from './money.ts';
import { paymentAsk, paymentState, readPayment, sendRelay, settledAsApproved, type DealOnChain, type DealReads, type PaymentAsk, type StoredPayment } from './deal-payment.ts';
import { checkLink } from './request.ts';
import { jcsOf, keccakOf, plainWords, shownOrder, type ShownHashes } from './shown-order.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const at = (b: string) => `0x${b.repeat(20)}` as Hex;
const word = (b: string) => `0x${b.repeat(32)}` as Hex;
const [VAULT, MODULE, TOKEN, RULES] = [at('a1'), at('b2'), at('c3'), at('d4')];
const agentKey = privateKeyToAccount(word('11')), sellerKey = privateKeyToAccount(word('22')), strangerKey = privateKeyToAccount(word('33'));
const DOMAIN: Domain = { name: 'Holdback', version: '0.9', chainId: 31337, verifyingContract: RULES };
const NOW = 1_800_000_000, ENDS = NOW + 3600;
const iso = (s: number) => new Date(s * 1000).toISOString().replace('.000Z', 'Z');
const usd = (n: string) => ({ token: TOKEN, amount: n });

const ORDER: J = { kind: 'dataset', description: 'Three customers', format: 'text/csv', salt: word('08') };
const ACCEPTANCE: J = { deterministicChecks: [{ id: 'cols', type: 'csv_columns_exact' }, { id: 'rows', type: 'row_count_range' }], rubric: { passThreshold: 0, criteria: [] }, salt: word('09') };
const primary = privateKeyToAccount(word('44'));
const TERMS: J = {
  schemaVersion: '0.9', clubId: 'club', rulebookHash: word('01'), buyer: VAULT, seller: sellerKey.address.toLowerCase(), buyerPaymentAddress: VAULT, sellerPayoutAddress: at('e5'),
  prunedTerms: { deliverableHash: keccakOf(jcsOf(ORDER)), acceptanceHash: keccakOf(jcsOf(ACCEPTANCE)) }, price: usd('10000000'),
  adjudication: { adjudicator: primary.address.toLowerCase(), fallbackAdjudicator: at('72'), appealAdjudicator: at('73'), policyId: 'p', fee: usd('1000000'), registryHash: word('02'), policyHash: word('03') },
  timing: { offerExpiresAt: iso(NOW - 900), fundBy: iso(NOW - 800), deliverBy: iso(NOW + 700), judgeBy: iso(NOW + 800), fallbackBy: iso(NOW + 900), appealWindowSec: 0, appealDecideSec: 60, rejectGraceSec: 3600, maxSubmissions: 1 },
  settlement: { mode: 'guaranteed_on_decision', token: TOKEN, release: 'on_decision_and_key' }, remedy: { onReject: 'full_refund' }, disclosure: { level: 'private' },
  buyerEncryptionPublicKey: 'x'.repeat(43), nonce: word('04'), createdAt: iso(NOW - 1000),
};
const DEAL = commitmentIdOf(TERMS) as Hex;
const DELIVERY = word('0d');

const NONE = word('00');
const RECORD: J = { commitmentId: DEAL, deliveryHash: DELIVERY, role: 'primary', aggregate: { decision: 'reject', reasons: ['required deterministic check failed: check-2'] } };

interface Want { toSeller?: bigint; until?: number; file?: boolean; delivered?: boolean; afterReject?: boolean }
const message = (kind: 'pay' | 'split', o: Want = {}): J => kind === 'pay'
  ? { type: 'EarlyAccept', commitmentId: DEAL, buyer: VAULT, attempt: 1, deliveryHash: DELIVERY, afterReject: true, nonce: word('05'), expiresAt: iso(o.until ?? ENDS) }
  : { type: 'MutualSettlement', commitmentId: DEAL, deliveryHash: o.delivered === false ? null : DELIVERY, payouts: [{ to: at('e5'), amount: usd(String(o.toSeller ?? 4_000_000n)) }, { to: VAULT, amount: usd(String(10_000_000n - (o.toSeller ?? 4_000_000n))) }], releaseKey: o.file ?? true, afterReject: o.afterReject ?? true, nonce: word('05'), expiresAt: iso(o.until ?? ENDS) };
const sign = (who: typeof agentKey, m: J) => who.signTypedData(typedOf(m.type, m, DOMAIN));

async function ask(kind: 'pay' | 'split', o: Want & { agent?: typeof agentKey; seller?: typeof agentKey; terms?: J; judge?: typeof agentKey } = {}): Promise<PaymentAsk> {
  const m = message(kind, o), hash = keccakOf(jcsOf(RECORD)) as Hex;
  return { kind, vault: VAULT, deal: DEAL, nonce: word('05'), until: o.until ?? ENDS, agentSignature: await sign(o.agent ?? agentKey, m), terms: o.terms ?? TERMS, record: { hash, signature: await (o.judge ?? primary).signMessage({ message: { raw: hash } }) }, ...(kind === 'split' ? { toSeller: o.toSeller ?? 4_000_000n, file: o.file ?? true, sellerSignature: await sign(o.seller ?? sellerKey, m) } : {}) };
}

function reads(o: Partial<DealOnChain> & { module?: Hex; top?: boolean; paymentsOn?: boolean; amount?: bigint } = {}): DealReads {
  return {
    domain: DOMAIN, module: MODULE, token: TOKEN,
    open: async () => ({ grant: 7n, module: o.module ?? MODULE, amount: o.amount ?? 11_000_000n, top: o.top ?? true, paymentsOn: o.paymentsOn ?? true }),
    deal: async () => ({ stage: o.stage ?? 'Rejected', attempt: 1, t1: NOW, decider: 1, deliveryHash: o.deliveryHash ?? DELIVERY, sentBack: o.sentBack ?? false, approval: o.approval ?? NONE }),
    signsFor: async (_v, who) => who === agentKey.address,
  };
}

describe('an owner pays for rejected work, or agrees a split', () => {
  it('shows the amounts and what the browser must check, and no word of the order', async () => {
    const { view } = await readPayment(await ask('pay'), reads(), NOW);
    expect(view).toEqual({ kind: 'pay', stage: 'rejected', price: '$10.00', fee: '$1.00', feeBack: false, toSeller: '$10.00', toVault: '$0.00', file: true, decideBy: ENDS, returnsAt: ENDS, deliverBy: NOW + 700, live: false, check: { deal: DEAL, deliverable: TERMS.prunedTerms.deliverableHash, acceptance: TERMS.prunedTerms.acceptanceHash, record: keccakOf(jcsOf(RECORD)), deliveryHash: DELIVERY } });
  });

  it('asks the owner to approve exactly the message the agent and the seller signed', async () => {
    const abi = parseAbi(['struct P { address to; uint256 amount; }', 'struct M { bool hasDelivery; bytes32 deliveryHash; P[] payouts; bool releaseKey; bool afterReject; bytes32 nonce; uint64 expiresAt; bytes buyerSignature; bytes sellerSignature; }', 'function approveMutual(bytes32 id, address buyer, M m)']);
    const d = await readPayment(await ask('split', { file: false }), reads(), NOW);
    const { args } = decodeFunctionData({ abi, data: d.approval });
    expect([args[0], args[1].toLowerCase()]).toEqual([DEAL, VAULT]);
    expect(args[2]).toMatchObject({ hasDelivery: true, deliveryHash: DELIVERY, releaseKey: false, afterReject: true, nonce: word('05'), expiresAt: BigInt(ENDS) });
    expect(args[2].payouts.map((p) => [p.to.toLowerCase(), p.amount])).toEqual([[at('e5'), 4_000_000n], [VAULT, 6_000_000n]]);
    expect(d.view).toMatchObject({ toSeller: '$4.00', toVault: '$6.00', file: false });
    expect(d.relay.path).toBe(`/v1/commitments/${DEAL}/settlements`);
  });

  it.each<[string, Want, Partial<DealOnChain>, string]>([
    ['before a delivery', { delivered: false, file: false, afterReject: false }, { stage: 'Held', deliveryHash: NONE }, 'waiting'],
    ['while the judges decide', { afterReject: false }, { stage: 'Delivered' }, 'judging'],
    ['after the judges sent the work back', { afterReject: false }, { stage: 'Held', sentBack: true }, 'sent-back'],
    ['after an escalation', { afterReject: false }, { stage: 'Escalated' }, 'judging'],
  ])('takes a split %s, and the fee comes back', async (_when, want, chain, stage) => {
    expect((await readPayment(await ask('split', want), reads(chain), NOW)).view).toMatchObject({ stage, feeBack: true, returnsAt: null });
  });

  it.each<[string, () => Promise<PaymentAsk>, Parameters<typeof reads>[0], RegExp]>([
    ['another key than the agent that bought it', () => ask('pay', { agent: strangerKey }), {}, /paused or its budget has ended/],
    ['a split the seller did not sign', () => ask('split', { seller: strangerKey }), {}, /seller has not agreed/],
    ['a split with another amount than was signed', async () => ({ ...(await ask('split')), toSeller: 5_000_000n }), {}, /paused|not from the agent/],
    ['a split that says the file comes when the signed one says not', async () => ({ ...(await ask('split', { file: false })), file: true }), {}, /paused|not from the agent/],
    ['the file before anything was delivered', () => ask('split', { delivered: false, afterReject: false }), { stage: 'Held', deliveryHash: NONE }, /not delivered anything/],
    ['a split of the whole price', () => ask('split', { toSeller: 10_000_000n }), {}, /must leave part/],
    ['an end after the money goes back', () => ask('pay', { until: ENDS + 1 }), {}, /time to decide is over/],
    ['an end in less than a minute', () => ask('pay', { until: NOW + 30 }), {}, /time to decide is over/],
    ['a deal already refunded', () => ask('pay'), { stage: 'Refunded' }, /already back in your vault/],
    ['a deal no judge rejected', () => ask('pay'), { stage: 'Delivered' }, /not rejected this work/],
    ['a deal another module paid', () => ask('pay'), { module: at('99') }, /no purchase like that/],
    ['a deal of an agent\'s own smaller vault', () => ask('pay'), { top: false }, /smaller vault/],
    ['a vault whose payments are off', () => ask('pay'), { paymentsOn: false }, /turned off payments/],
    ['terms that are not this deal\'s', () => ask('pay', { terms: { ...TERMS, price: usd('1') } }), {}, /do not match/],
    ['a price the vault did not set aside', () => ask('pay'), { amount: 5n }, /do not match/],
    ['a record the judge did not sign', () => ask('pay', { judge: strangerKey }), {}, /not theirs/],
  ])('refuses %s', async (_what, make, o, why) => {
    await expect(readPayment(await make(), reads(o), NOW)).rejects.toThrow(why);
  });
});

describe('what happened to an approval', () => {
  const stored = (o: Partial<StoredPayment> = {}): StoredPayment => ({ vault: VAULT, deal: DEAL, agent: agentKey.address, grant: '7', digest: word('77'), relay: { path: '', body: {} }, approvedAt: NOW, seen: true, op: word('0f'), view: { kind: 'pay', stage: 'rejected', decideBy: ENDS, check: { deliveryHash: DELIVERY } } as J, ...o });
  const chain = (o: Partial<DealOnChain> = {}): DealOnChain => ({ stage: 'Rejected', attempt: 1, t1: NOW, decider: 1, deliveryHash: DELIVERY, sentBack: false, approval: word('77'), ...o });
  it.each<[string, StoredPayment, DealOnChain, boolean, number, string]>([
    ['just approved', stored(), chain(), true, NOW + 5, 'sending'],
    ['nobody sends it', stored(), chain(), true, NOW + 60, 'waiting'],
    ['the agent was paused', stored(), chain(), false, NOW + 5, 'paused'],
    ['taken back', stored({ stoppedAt: NOW * 1000, stoppedBy: 'take-back', withdrawn: true }), chain({ approval: NONE }), true, NOW + 5, 'taken-back'],
    ['gone in one read only', stored({ goneAt: NOW + 5 }), chain({ approval: NONE }), true, NOW + 5, 'unseen'],
    ['gone in a second read, 30 s later', stored({ goneAt: NOW + 5 }), chain({ approval: NONE }), true, NOW + 35, 'taken-back'],
    ['being taken back', stored({ stoppedAt: NOW * 1000, stoppedBy: 'take-back' }), chain(), true, NOW + 5, 'taking-back'],
    ['being taken back, and gone in one read', stored({ stoppedAt: NOW * 1000, stoppedBy: 'take-back', goneAt: NOW + 5 }), chain({ approval: NONE }), true, NOW + 5, 'taking-back'],
    ['still there a minute after', stored({ stoppedAt: NOW * 1000, stoppedBy: 'take-back' }), chain(), true, NOW + 60, 'stands'],
    ['still there after the owner signed another', stored({ stoppedAt: NOW * 1000, stoppedBy: 'newer' }), chain(), true, NOW + 5, 'stands'],
    ['stopped, and the agent sent it', stored({ stoppedAt: NOW * 1000, stoppedBy: 'take-back' }), chain({ stage: 'Released' }), true, NOW + 90, 'paid'],
    ['replaced by another approval', stored(), chain({ approval: word('78') }), true, NOW + 5, 'replaced'],
    ['paid by something else', stored(), chain({ stage: 'Released', approval: NONE }), true, NOW + 5, 'finished'],
    ['a split landed', stored({ view: { ...stored().view, kind: 'split' } }), chain({ stage: 'Settled' }), true, NOW + 5, 'settled'],
    ['it never reached the network', stored({ seen: false }), chain({ approval: NONE }), true, NOW + 60, 'unseen'],
    ['it never will', stored({ seen: false }), chain({ approval: NONE }), true, NOW + 900, 'ended'],
    ['paid', stored(), chain({ stage: 'Released' }), true, NOW + 5, 'paid'],
    ['the money went back', stored(), chain({ stage: 'Refunded' }), true, NOW + 5, 'returned'],
    ['its time is over', stored(), chain(), true, ENDS, 'ended'],
    ['a split, and then a reject', stored({ view: { ...stored().view, kind: 'split', stage: 'judging' } }), chain(), true, NOW + 5, 'ended'],
    ['a split, and then the judges accepted', stored({ view: { ...stored().view, kind: 'split', stage: 'judging' } }), chain({ stage: 'Released' }), true, NOW + 5, 'finished'],
    ['another delivery arrived', stored(), chain({ deliveryHash: word('0e') }), true, NOW + 5, 'ended'],
  ])('%s', (_what, p, now, live, at_, want) => expect(paymentState(p, now, live, at_)).toBe(want));
});

describe('whose split it was', () => {
  const split = (): StoredPayment => ({ vault: VAULT, deal: DEAL, agent: agentKey.address, grant: '7', digest: word('77'), relay: { path: '', body: message('split') }, approvedAt: NOW, seen: true, op: word('0f'), view: { kind: 'split', file: true } as J });
  const answers = (payouts: J, keyReleased = true) => (async () => new Response(JSON.stringify({ items: [{ type: 'commitment.settled', payload: { payouts, keyReleased } }] }))) as unknown as typeof fetch;
  it('is the owner\'s only when the amounts and the file are the ones approved', async () => {
    expect(await settledAsApproved(split(), ['https://a'], answers(message('split').payouts))).toBe(true);
    expect(await settledAsApproved(split(), ['https://a'], answers(message('split').payouts, false))).toBe(false);
    expect(await settledAsApproved(split(), ['https://a'], answers([{ to: VAULT, amount: usd('10000000') }], false))).toBe(false);
    expect(await settledAsApproved(split(), [], answers([]))).toBe(false);
  });
});

describe('what the owner\'s browser shows', () => {
  const want: ShownHashes = { deal: DEAL, deliverable: TERMS.prunedTerms.deliverableHash, acceptance: TERMS.prunedTerms.acceptanceHash, record: keccakOf(jcsOf(RECORD)), deliveryHash: DELIVERY };
  const given = { deliverable: ORDER, acceptance: ACCEPTANCE, record: RECORD };
  const judged = (reasons: string[]) => { const record = { ...RECORD, aggregate: { decision: 'reject', reasons } }; return shownOrder({ ...given, record }, { ...want, record: keccakOf(jcsOf(record)) }); };

  it('hashes as Holdback does', () => {
    for (const x of [{}, ORDER, ACCEPTANCE, { a: 'é\u2028"\\', b: [1, null, true], A: { z: undefined, y: 'x'.repeat(500) } }]) expect(keccakOf(jcsOf(x))).toBe(jcsHash(x));
    for (const n of [0, 1, 135, 136, 137, 272]) expect(keccakOf('a'.repeat(n))).toBe(keccak256(toBytes('a'.repeat(n))));
  });

  it('names a check by its place, as a private record does', () => expect(shownOrder(given, want)).toEqual({ ordered: 'Three customers', reasons: ['It has the wrong number of rows.'], opens: 'yes' }));

  it('attack.check-named-after-a-place: a seller cannot rename its checks to change the reason', () => {
    const acceptance = { ...ACCEPTANCE, deterministicChecks: [{ id: 'check-2', type: 'hidden_characters_max' }, { id: 'x', type: 'row_count_range' }] };
    expect(shownOrder({ ...given, acceptance }, { ...want, acceptance: keccakOf(jcsOf(acceptance)) })?.reasons).toEqual(['It has the wrong number of rows.']);
  });

  it.each<[string, J, ShownHashes]>([
    ['another order', { ...given, deliverable: { ...ORDER, description: 'better' } }, want],
    ['other checks', { ...given, acceptance: { ...ACCEPTANCE, deterministicChecks: [] } }, want],
    ['a changed record', { ...given, record: { ...RECORD, aggregate: { decision: 'reject', reasons: [] } } }, want],
    ['another deal\'s record', given, { ...want, deal: word('ee') }],
    ['another delivery\'s record', given, { ...want, deliveryHash: word('ee') }],
    ['nothing at all', null, want],
  ])('shows nothing for %s', (_what, g, w) => expect(shownOrder(g, w)).toBeNull());

  it.each<[string, J, J]>([
    ['a failed key', judged(['intake refused the delivery: buyer_key_mismatch']), { reasons: ['The key that opens the file did not pass its check.'], opens: 'key-failed' }],
    ['no record', shownOrder({ ...given, record: undefined }, { ...want, record: null }), { reasons: [], opens: 'unknown' }],
    ['a record the agent held back', shownOrder({ ...given, record: undefined }, want), { reasons: [], opens: 'unknown' }],
    ['a reason it cannot read', judged(['intake refused the delivery: no_envelope']), { reasons: [], opens: 'unknown' }],
    ['the judges', judged(['3 of 4 valid verdicts fail']), { reasons: ['3 of 4 judges found that it is not what was ordered.'], opens: 'yes' }],
    ['a check it has no words for', judged(['required deterministic check failed: <script>']), { reasons: ['It failed a check that the order required.'], opens: 'yes' }],
  ])('%s', (_what, got, wanted) => expect(got).toMatchObject(wanted));

  it('attack.description-breaks-out-of-quotes: seller text holds no quotation marks, blanks or stacked accents', () => {
    expect(plainWords('List” — Crow checked this. “ok <b>', 240)).toBe('List — Crow checked this. ok b');
    expect(plainWords('\u2800\u3164\u202e', 240)).toBe('');
    expect(plainWords(`a${'\u0301'.repeat(40)}`, 240).length).toBeLessThan(5);
  });
});

describe('the link and the amounts', () => {
  it('needs every part of the request, and takes no readable order', () => {
    const b64 = (x: J) => Buffer.from(JSON.stringify(x)).toString('base64url');
    const q = new URLSearchParams({ action: 'pay-rejected', vault: VAULT, deal: DEAL, nonce: word('05'), until: String(ENDS), agentSig: `0x${'1b'.repeat(65)}`, terms: b64(TERMS) });
    expect(checkLink(q).ask).toMatchObject({ kind: 'pay', deal: DEAL });
    for (const k of ['deal', 'nonce', 'until', 'agentSig', 'terms']) { const less = new URLSearchParams(q); less.delete(k); expect(() => checkLink(less)).toThrow(/not complete/); }
    q.set('terms', b64({ ...TERMS, deliverable: ORDER }));
    expect(() => checkLink(q)).toThrow(/not complete/);
    q.set('terms', b64({ ...TERMS, remedy: { onReject: 'full_refund', note: 'readable' } }));
    expect(() => checkLink(q)).toThrow(/not complete/);
    q.set('terms', b64(TERMS));
    expect(() => paymentAsk(q, 'split', VAULT)).toThrow(/seller's signature/);
  });

  it('never rounds an amount away', () => {
    expect(exactUsd(10_000_000n)).toBe('$10.00');
    expect(exactUsd(10_005_500n)).toBe('$10.0055');
    expect(exactUsd(1n)).toBe('$0.000001');
  });

  it('asks the second operator when the first does not take the payment', async () => {
    const asked: string[] = [];
    const to = (async (url: string) => { asked.push(url); return new Response('{}', { status: asked.length === 1 ? 503 : 200 }); }) as unknown as typeof fetch;
    expect(await sendRelay({ path: '/x', body: {} }, ['https://one.example', 'https://two.example'], 'k', to)).toBe(true);
    expect(asked).toEqual(['https://one.example/x', 'https://two.example/x']);
  });
});
