import { describe, expect, it } from 'vitest';
import type { AdjudicatorAcceptance } from '@holdback/core';
import type { EvmChain, Mined } from './chain.js';
import { EvmSettlement } from './evm-settlement.js';
import { LIVE_ABIS } from './live.js';
import { evmCast, evmGenesis, EvmDeal } from './testing.js';

const address = (c: string) => `0x${c.repeat(40)}` as `0x${string}`;
const PLENTY = 10n ** 24n;
const WALL = Date.parse('2026-01-01T00:00:00Z');

class HeldChain implements EvmChain {
  readonly clock = 'wall' as const;
  readonly chainId = 31337;
  readonly expiryMargin = 86_400n;
  readonly beaconMarginSec = 0;
  readonly tokenDomain = { name: 'Crow Test USDC', version: '1' };
  readonly abis = LIVE_ABIS;
  readonly deployment = { token: address('a'), escrow: address('e'), erc3009Collector: address('c'), multicall: address('f'), rules: address('b'), beacon: address('8'), fromBlock: 0n };
  balanceReads = 0;
  readonly publicClient = {
    getCode: async () => undefined,
    readContract: async ({ functionName }: { functionName: string }) => {
      if (functionName === 'DOMAIN_SEPARATOR') return `0x${'11'.repeat(32)}`;
      if (functionName === 'balanceOf') return (this.balanceReads++, PLENTY);
      if (functionName === 'dealOf') return { stage: 0 };
      return 0n;
    },
  } as unknown as EvmChain['publicClient'];
  waiting: Promise<void>;
  revert!: () => void;
  private signal!: () => void;
  private readonly gate = new Promise<void>((r) => (this.revert = r));
  constructor() {
    this.waiting = new Promise<void>((r) => (this.signal = r));
  }
  senderFor(): `0x${string}` {
    return address('7');
  }
  async simulate(): Promise<void> {
    this.signal();
    await this.gate;
    throw new Error('execution reverted: ERC20: transfer amount exceeds balance');
  }
  async send(): Promise<Mined> {
    throw new Error('nothing is sent in these tests');
  }
}

async function settlement(chain: HeldChain) {
  const cast = evmCast();
  const { genesis, club } = await evmGenesis({ cast, token: chain.deployment.token, chainId: chain.chainId, rules: chain.deployment.rules, start: new Date(WALL).toISOString().replace('.000Z', 'Z'), buyer: PLENTY });
  const s = await EvmSettlement.restore(chain, genesis, undefined, () => WALL);
  return { s, cast, club, genesis };
}

describe('EvmSettlement on a wall-clock chain', () => {
  it('a state read without balances makes no token-balance read, and a full one still carries both balances', async () => {
    const chain = new HeldChain();
    const { s, cast, club } = await settlement(chain);
    const d = new EvmDeal(s, cast, club, 'A');
    expect((await s.submit(await d.offer(), { via: 'op' })).ok).toBe(true);
    s.forgetBalances();
    chain.balanceReads = 0;
    const lean = await s.state(d.id, { balances: false });
    expect([lean?.escrowState, lean && 'balances' in lean, chain.balanceReads]).toEqual(['Offered', false, 0]);
    const full = await s.state(d.id);
    expect([Object.keys(full?.balances ?? {}).length, chain.balanceReads]).toEqual([2, 2]);
  });

  it("a funding that fails while another deal moves takes back only its own agreement, never the other deal's events", async () => {
    const chain = new HeldChain();
    const { s, cast, club } = await settlement(chain);
    const a = new EvmDeal(s, cast, club, 'A');
    const b = new EvmDeal(s, cast, club, 'B');
    for (const d of [a, b]) {
      expect((await s.submit(await d.offer(), { via: 'op' })).ok).toBe(true);
      expect((await s.submit(await d.accept(), { via: 'op' })).ok).toBe(true);
    }
    const failing = s.submit(await a.agreeAndFund(), { via: 'op' });
    await chain.waiting;
    const bAgree = await b.agreeAndFund();
    if (bAgree.kind !== 'agree_and_fund') throw new Error('unreachable');
    const agreed = await s.submit({ kind: 'agree', message: bAgree.agree }, { via: 'op' });
    expect(agreed.ok ? agreed.events.map((e) => e.type) : agreed.problem.type).toEqual(['commitment.agreed']);
    chain.revert();
    const r = await failing;
    expect(r.ok ? 'ok' : r.problem.type).not.toBe('ok');
    const log = s.log();
    expect(log.filter((e) => e.commitmentId === b.id).map((e) => e.type)).toEqual(['commitment.offered', 'adjudicator.accepted', 'commitment.agreed']);
    expect(log.filter((e) => e.commitmentId === a.id).map((e) => e.type)).toEqual(['commitment.offered', 'adjudicator.accepted']);
    for (const [i, e] of log.entries()) {
      expect(e.seq).toBe(i);
      if (i > 0) expect(e.prevHash).toBe(log[i - 1]!.hash);
    }
    expect((await s.state(a.id))?.escrowState).toBe('AcceptedByAdjudicator');
  });

  it('an open deal keeps the minute cadence while recent, and moves to the slow one after a quiet day (T-218, red-team 3)', async () => {
    const chain = new HeldChain();
    const { s, cast, club, genesis } = await settlement(chain);
    const d = new EvmDeal(s, cast, club, 'far-off');
    const far = '9998-01-01T00:00:00Z';
    const terms = { ...d.terms, timing: { ...d.terms.timing, offerExpiresAt: far, fundBy: far } };
    const start = new Date(WALL).toISOString().replace('.000Z', 'Z');
    const accepted = { kind: 'AcceptedByAdjudicator' as const, id: d.id, terms, beaconSource: 'sim' as const, sellerSignature: '0x' as const, acceptance: {} as AdjudicatorAcceptance };
    const book = { state: accepted, club, sellerSignature: '0x' as const, held: [], released: [], nonces: [], lastEventSeq: 0, updatedAt: start };
    const at = async (hours: number, b: object = book) => (await EvmSettlement.restore(chain, genesis, { books: [[d.id, b as typeof book]], events: [], mandates: [] }, () => WALL + hours * 3_600_000)).openDeals();
    expect(await at(0.5)).toEqual({ recent: 1, idle: 0 });
    expect(await at(2)).toEqual({ recent: 0, idle: 1 });
    expect(await at(25)).toEqual({ recent: 0, idle: 1 });
    expect(await at(2, { ...book, state: { kind: 'Offered', id: d.id, terms, beaconSource: 'sim', sellerSignature: '0x' } })).toEqual({ recent: 0, idle: 0 });
    const own = { ...book, state: { ...book.state, terms: d.terms } };
    expect((await EvmSettlement.restore(chain, genesis, { books: [[d.id, own]], events: [], mandates: [] }, () => WALL + 2 * 3_600_000)).openDeals()).toEqual({ recent: 0, idle: 0 });
  });

  it('a retry after a restart replays the first answer; the same key with another body is a conflict', async () => {
    const chain = new HeldChain();
    const { s, cast, club, genesis } = await settlement(chain);
    const d = new EvmDeal(s, cast, club, 'replay');
    const offer = await d.offer();
    const first = await s.submit(offer, { via: 'op', idempotencyKey: 'k-offer' });
    expect(first.ok).toBe(true);
    const restarted = await EvmSettlement.restore(chain, genesis, s.drain(), () => WALL);
    const again = await restarted.submit(offer, { via: 'op', idempotencyKey: 'k-offer' });
    expect(again).toEqual({ ...first, replayed: true });
    expect(restarted.log()).toEqual(s.log());
    const other = await restarted.submit(await d.accept(), { via: 'op', idempotencyKey: 'k-offer' });
    expect(other.ok ? 'ok' : other.problem.type).toBe('idempotency_conflict');
  });
});
