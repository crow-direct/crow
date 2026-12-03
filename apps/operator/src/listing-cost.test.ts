import type { Address, CommitmentStateView, Hex32, SettlementEvent } from '@holdback/core';
import type { Settlement, StateOptions } from '@holdback/settlement';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { world, type World } from './_world.js';

const DEALS = 300;
const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address;
const idOf = (n: number) => `0x${(n + 1).toString(16).padStart(64, '0')}` as Hex32;
const BUYER = addr(0xb1);
const SELLER = addr(0x5e);
const ADJ = addr(0xad);
const buyerOf = (i: number) => (i % 3 === 0 ? BUYER : addr(0x1000 + i));
const stateOf = (i: number) => (i % 5 === 0 ? 'Delivered' : 'Held');

class CountingSettlement {
  readonly kind = 'sim' as const;
  stateReads = 0;
  balanceReads = 0;
  private readonly log: SettlementEvent[] = Array.from({ length: DEALS }, (_, i) => ({
    seq: i,
    type: 'commitment.offered',
    commitmentId: idOf(i),
    at: '2026-12-03T00:00:00Z',
    actor: SELLER,
    payload: { terms: { buyer: buyerOf(i), seller: SELLER, adjudication: { adjudicator: ADJ, fallbackAdjudicator: addr(0xfa), appealAdjudicator: addr(0xaa) }, disclosure: { level: 'public' } } },
    prevHash: '0x',
    hash: '0x',
  })) as unknown as SettlementEvent[];
  async *events(from = 0): AsyncIterable<SettlementEvent> {
    for (const e of this.log.slice(from)) yield e;
  }
  async state(id: Hex32, o: StateOptions = {}): Promise<CommitmentStateView | null> {
    this.stateReads++;
    const i = Number(BigInt(id)) - 1;
    const view: CommitmentStateView = { commitmentId: id, escrowState: stateOf(i), appealState: 'none', attempt: 0, deadlines: {}, lastEventSeq: i, updatedAt: '2026-12-03T00:00:00Z' };
    if (o.balances === false) return view;
    this.balanceReads += 2;
    return { ...view, balances: { [buyerOf(i)]: { token: 'sim:USD', amount: '1' }, [SELLER]: { token: 'sim:USD', amount: '1' } } } as CommitmentStateView;
  }
}

let w: World;
let base: string;
let chain: CountingSettlement;

beforeAll(async () => {
  w = await world();
  chain = new CountingSettlement();
  base = (await w.operator('op-listing', { settlement: chain as unknown as Settlement })).url;
});
afterAll(async () => w.close());

type Page = { items: CommitmentStateView[]; nextCursor: string | null };
async function list(qs: string): Promise<Page & { stateReads: number; balanceReads: number }> {
  await fetch(`${base}/v1/status`);
  chain.stateReads = 0;
  chain.balanceReads = 0;
  const r = await fetch(`${base}/v1/commitments?${qs}`);
  expect(r.status).toBe(200);
  const page = (await r.json()) as Page;
  return { ...page, stateReads: chain.stateReads, balanceReads: chain.balanceReads };
}
const seqs = (p: Page) => p.items.map((v) => v.lastEventSeq);

describe(`GET /v1/commitments over ${DEALS} deals`, () => {
  it('reads limit + 1 states and no balances for an unfiltered page, newest first', async () => {
    const p = await list('limit=5');
    expect([seqs(p), p.stateReads, p.balanceReads]).toEqual([[299, 298, 297, 296, 295], 6, 0]);
    expect(p.items.some((v) => 'balances' in v)).toBe(false);
    const next = await list(`limit=5&cursor=${p.nextCursor}`);
    expect([seqs(next), next.stateReads]).toEqual([[294, 293, 292, 291, 290], 6]);
  });

  it("filters a buyer's deals on the index and reads only that page's states", async () => {
    const p = await list(`party=${BUYER}&role=buyer&limit=5`);
    expect([seqs(p), p.stateReads, p.balanceReads]).toEqual([[297, 294, 291, 288, 285], 6, 0]);
  });

  it('stops reading states once a state-filtered page is full', async () => {
    const p = await list(`party=${ADJ}&role=adjudicator&escrowState=Delivered&limit=5`);
    expect([seqs(p), p.stateReads, p.balanceReads]).toEqual([[295, 290, 285, 280, 275], 30, 0]);
  });

  it('walks every page of a filtered listing once, in order, with the same deals a full scan finds', async () => {
    const want = Array.from({ length: DEALS }, (_, i) => DEALS - 1 - i).filter((i) => buyerOf(i) === BUYER && stateOf(i) === 'Delivered');
    const got: number[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const p: Page = await list(`party=${BUYER}&role=buyer&escrowState=Delivered&limit=7${cursor ? `&cursor=${cursor}` : ''}`);
      got.push(...seqs(p));
      cursor = p.nextCursor;
      pages++;
    } while (cursor !== null);
    expect([got, pages]).toEqual([want, Math.ceil(want.length / 7)]);
  });
});
