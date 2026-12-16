import { privateKeyToAccount } from 'viem/accounts';
import { decodeFunctionData, parseAbi, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import type { Agent } from '../../../examples/agent.ts';
import { commitmentIdOf, typedOf, type Domain } from '../../../examples/verify.ts';
import { exactUsd } from './money.ts';
import { readRejected, reasonsInWords, rejectedAsk, sendRelay, type RejectedAsk, type RejectedReads } from './rejected.ts';
import { checkLink } from './request.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const at = (b: string) => `0x${b.repeat(20)}` as Hex;
const word = (b: string) => `0x${b.repeat(32)}` as Hex;
const [VAULT, MODULE, TOKEN, RULES] = [at('a1'), at('b2'), at('c3'), at('d4')];
const agentKey = privateKeyToAccount(word('11')), sellerKey = privateKeyToAccount(word('22')), strangerKey = privateKeyToAccount(word('33'));
const DOMAIN: Domain = { name: 'Holdback', version: '0.9', chainId: 31337, verifyingContract: RULES };
const NOW = 1_800_000_000, ENDS = NOW + 3600;
const iso = (s: number) => new Date(s * 1000).toISOString().replace('.000Z', 'Z');
const usd = (n: string) => ({ token: TOKEN, amount: n });

const TERMS: J = {
  type: 'CommitmentTerms', schemaVersion: '0.9', clubId: 'club', rulebookHash: word('01'), buyer: VAULT, seller: sellerKey.address.toLowerCase(), buyerPaymentAddress: VAULT, sellerPayoutAddress: at('e5'),
  deliverable: { kind: 'dataset', description: 'Three customers <b>now</b>‮', format: 'text/csv' },
  acceptance: { deterministicChecks: [{ id: 'rows', type: 'row_count_range', required: true, min: 3, max: 3 }], rubric: { passThreshold: 0, criteria: [] }, cureCap: 0 },
  price: usd('10000000'),
  adjudication: { adjudicator: at('71'), fallbackAdjudicator: at('72'), appealAdjudicator: at('73'), policyId: 'p', fee: usd('1000000'), registryHash: word('02'), policyHash: word('03') },
  timing: { offerExpiresAt: iso(NOW - 900), fundBy: iso(NOW - 800), deliverBy: iso(NOW - 700), judgeBy: iso(NOW - 600), fallbackBy: iso(NOW - 500), appealWindowSec: 0, appealDecideSec: 60, rejectGraceSec: 3600, maxSubmissions: 1 },
  settlement: { mode: 'guaranteed_on_decision', token: TOKEN, release: 'on_decision_and_key' }, remedy: { onReject: 'full_refund' }, disclosure: { level: 'public' },
  buyerEncryptionPublicKey: 'x'.repeat(43), nonce: word('04'), createdAt: iso(NOW - 1000),
};
const DEAL = commitmentIdOf(TERMS) as Hex;
const DELIVERY = word('0d');

const message = (kind: 'pay' | 'split', toSeller = 4_000_000n, until = ENDS): J => kind === 'pay'
  ? { type: 'EarlyAccept', commitmentId: DEAL, buyer: VAULT, attempt: 1, deliveryHash: DELIVERY, afterReject: true, nonce: word('05'), expiresAt: iso(until) }
  : { type: 'MutualSettlement', commitmentId: DEAL, deliveryHash: DELIVERY, payouts: [{ to: at('e5'), amount: usd(String(toSeller)) }, { to: VAULT, amount: usd(String(10_000_000n - toSeller)) }], releaseKey: true, afterReject: true, nonce: word('05'), expiresAt: iso(until) };
const sign = (who: typeof agentKey, m: J) => who.signTypedData(typedOf(m.type, m, DOMAIN));

async function ask(kind: 'pay' | 'split', o: { agent?: typeof agentKey; seller?: typeof agentKey; toSeller?: bigint; until?: number } = {}): Promise<RejectedAsk> {
  const m = message(kind, o.toSeller, o.until);
  return { kind, vault: VAULT, deal: DEAL, nonce: word('05'), until: o.until ?? ENDS, agentSignature: await sign(o.agent ?? agentKey, m), ...(kind === 'split' ? { toSeller: o.toSeller ?? 4_000_000n, sellerSignature: await sign(o.seller ?? sellerKey, m) } : {}) };
}

function reads(o: { state?: string; terms?: J; records?: J[]; module?: Hex } = {}): RejectedReads {
  const served: Record<string, J> = {
    '': { escrowState: o.state ?? 'Rejected', deadlines: { rejectGraceEndsAt: iso(ENDS) } },
    '/terms': o.terms ?? { id: DEAL, signatures: {}, ...TERMS },
    '/events?limit=200': { items: [{ type: 'delivery.submitted', seq: 1, payload: { attempt: 1, deliveryHash: DELIVERY } }] },
  };
  const fake = { trusted: async (path: string, pick: (x: J) => J = (x) => x) => pick(served[path.slice(`/v1/commitments/${DEAL}`.length)]), signedRecords: async () => o.records ?? [{ aggregate: { decision: 'reject', reasons: ['required deterministic check failed: rows'] } }] };
  return { operators: [], domain: DOMAIN, module: MODULE, token: TOKEN, openDeal: async () => ({ grant: 7n, module: o.module ?? MODULE }), signsFor: async (_v, who) => who === agentKey.address, fetchAgent: fake as unknown as Agent };
}

describe('paying for rejected work', () => {
  it('shows the purchase in plain words, with no address', async () => {
    const { view } = await readRejected(await ask('pay'), reads(), NOW);
    expect(view).toEqual({ kind: 'pay', ordered: 'Three customers bnow/b', reasons: ['It has the wrong number of rows.'], opens: 'yes', price: '$10.00', fee: '$1.00', toSeller: '$10.00', toVault: '$0.00', decideBy: ENDS, returnsAt: ENDS });
    expect(JSON.stringify(view)).not.toMatch(/0x/);
  });

  it('asks the owner to approve exactly the message the agent and the seller signed', async () => {
    const abi = parseAbi(['struct P { address to; uint256 amount; }', 'struct M { bool hasDelivery; bytes32 deliveryHash; P[] payouts; bool releaseKey; bool afterReject; bytes32 nonce; uint64 expiresAt; bytes buyerSignature; bytes sellerSignature; }', 'function approveMutual(bytes32 id, address buyer, M m)']);
    const d = await readRejected(await ask('split'), reads(), NOW);
    const { args } = decodeFunctionData({ abi, data: d.approval });
    expect(args[0]).toBe(DEAL);
    expect(args[1].toLowerCase()).toBe(VAULT);
    expect(args[2]).toMatchObject({ deliveryHash: DELIVERY, afterReject: true, nonce: word('05'), expiresAt: BigInt(ENDS) });
    expect(args[2].payouts.map((p) => [p.to.toLowerCase(), p.amount])).toEqual([[at('e5'), 4_000_000n], [VAULT, 6_000_000n]]);
    expect(d.view).toMatchObject({ toSeller: '$4.00', toVault: '$6.00' });
    expect(d.relay.path).toBe(`/v1/commitments/${DEAL}/settlements`);
  });

  it.each<[string, () => Promise<RejectedAsk>, Parameters<typeof reads>[0], RegExp]>([
    ['another key than the agent that bought it', () => ask('pay', { agent: strangerKey }), {}, /paused, or this request is not from the agent/],
    ['a split the seller did not sign', () => ask('split', { seller: strangerKey }), {}, /seller has not agreed/],
    ['a split with another amount than the seller signed', async () => ({ ...(await ask('split')), toSeller: 5_000_000n }), {}, /paused|not from the agent/],
    ['a split of the whole price', () => ask('split', { toSeller: 10_000_000n }), {}, /must leave part/],
    ['an end after the money goes back', () => ask('pay', { until: ENDS + 1 }), {}, /time to decide is over/],
    ['an end in less than a minute', () => ask('pay', { until: NOW + 30 }), {}, /time to decide is over/],
    ['a deal already refunded', () => ask('pay'), { state: 'Refunded' }, /already back in your vault/],
    ['a deal no judge rejected', () => ask('pay'), { state: 'Delivered' }, /nothing to decide/],
    ['a deal another module paid', () => ask('pay'), { module: at('99') }, /no purchase like that/],
    ['terms that are not this deal\'s', () => ask('pay'), { terms: { ...TERMS, price: usd('1') } }, /do not match/],
    ['a private deal', () => ask('pay'), { terms: { commitmentId: DEAL, hashes: { deliverableHash: word('06') } } }, /private/],
  ])('refuses %s', async (_what, make, o, why) => {
    await expect(readRejected(await make(), reads(o), NOW)).rejects.toThrow(why);
  });
});

describe('what the judges said', () => {
  const said = (...reasons: string[]) => reasonsInWords([{ aggregate: { decision: 'reject', reasons } }], TERMS);
  it.each<[string, ReturnType<typeof said>, ReturnType<typeof said>]>([
    ['a failed key', said('intake refused the delivery: buyer_key_mismatch'), { reasons: ["The seller's key did not pass its check."], opens: 'key-failed' }],
    ['no record', reasonsInWords([], TERMS), { reasons: [], opens: 'unknown' }],
    ['a reason it cannot read', said('intake refused the delivery: no_envelope'), { reasons: [], opens: 'unknown' }],
    ['the judges', said('3 of 4 valid verdicts fail'), { reasons: ['3 of 4 judges found that it is not what was ordered.'], opens: 'yes' }],
    ['a check it has no words for', said('required deterministic check failed: <script>'), { reasons: ['It failed a required check: “script”.'], opens: 'yes' }],
  ])('%s', (_what, got, want) => expect(got).toEqual(want));
});

describe('the link and the amounts', () => {
  it('needs every part of the request', () => {
    const q = new URLSearchParams({ action: 'pay-rejected', vault: VAULT, deal: DEAL, nonce: word('05'), until: String(ENDS), agentSig: `0x${'1b'.repeat(65)}` });
    expect(checkLink(q).ask).toMatchObject({ kind: 'pay', deal: DEAL });
    for (const k of ['deal', 'nonce', 'until', 'agentSig']) { const less = new URLSearchParams(q); less.delete(k); expect(() => checkLink(less)).toThrow(/not complete/); }
    expect(() => rejectedAsk(q, 'split', VAULT)).toThrow(/seller's signature/);
  });

  it('never rounds an amount away', () => {
    expect(exactUsd(10_000_000n)).toBe('$10.00');
    expect(exactUsd(10_005_500n)).toBe('$10.0055');
    expect(exactUsd(1n)).toBe('$0.000001');
  });

  it('asks the second operator when the first does not take the payment', async () => {
    const asked: string[] = [];
    const to = (async (url: string) => { asked.push(url); return new Response('{}', { status: asked.length === 1 ? 503 : 200 }); }) as unknown as typeof fetch;
    expect(await sendRelay({ path: '/x', body: {}, until: ENDS }, ['https://one.example', 'https://two.example'], 'k', to)).toBe(true);
    expect(asked).toEqual(['https://one.example/x', 'https://two.example/x']);
  });
});
