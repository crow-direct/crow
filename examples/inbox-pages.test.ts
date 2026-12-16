import { holdbackDomain, signMessage, type Address } from '@holdback/core';
import { generateEncryptionKeyPair, sealProposal } from '@holdback/core/crypto';
import { startSimWorld } from '@holdback/operator';
import type { Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { InboxPages, INBOX_PAGES_PER_READ } from './inbox-pages.ts';
import { InboxReader } from './seller-inbox.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const API = 'http://op';

function operator(count: number) {
  const rows = Array.from({ length: count }, (_, i) => i);
  const urls: string[] = [];
  const page = async (url: string): Promise<J> => {
    urls.push(url);
    const below = Number(new URL(url).searchParams.get('cursor') ?? Infinity);
    const older = rows.filter((r) => r < below).reverse();
    const items = older.slice(0, 200).map((id) => ({ id }));
    return { items, nextCursor: older.length > 200 ? String(items.at(-1)!.id) : null };
  };
  return { rows, urls, page };
}
const ids = (r: { items: J[] }) => new Set<number>(r.items.map((x) => x.id));

describe('InboxPages', () => {
  it.each([[0, 1], [200, 1], [201, 2], [1000, 5]])('reads %i requests in %i pages, with nothing left', async (count, pages) => {
    const op = operator(count);
    const r = await new InboxPages().read(API, op.page);
    expect([ids(r).size, op.urls.length, r.more, r.error]).toEqual([count, pages, false, undefined]);
  });

  it('reads a longer inbox over several passes, says so, and reads the newest at each pass', async () => {
    const op = operator(2500);
    const pages = new InboxPages();
    const seen = new Set<number>();
    const more: boolean[] = [];
    for (let pass = 0; pass < 3; pass++) {
      op.rows.push(op.rows.length);
      const r = await pages.read(API, op.page);
      expect(ids(r).has(op.rows.length - 1)).toBe(true);
      for (const id of ids(r)) seen.add(id);
      more.push(r.more);
    }
    expect(more).toEqual([true, true, false]);
    expect(op.urls.length).toBeLessThanOrEqual(3 * INBOX_PAGES_PER_READ);
    expect(op.rows.filter((id) => !seen.has(id))).toEqual([]);
  });

  it('keeps the pages it read and reports the failure when a later page fails, then starts again', async () => {
    const op = operator(450);
    const pages = new InboxPages();
    let calls = 0;
    const r = await pages.read(API, (url) => (++calls === 2 ? Promise.reject(new Error('503')) : op.page(url)));
    expect([ids(r).size, r.error?.message]).toEqual([200, '503']);
    expect(ids(await pages.read(API, op.page)).size).toBe(450);
  });

  it.each([
    ['a repeated cursor', { items: [], nextCursor: 'same' }, 'the operator repeats a page'],
    ['no list', { nextCursor: null }, 'the answer holds no list of requests'],
  ])('ends on %s', async (_name, body, message) => {
    expect((await new InboxPages().read(API, async () => body)).error?.message).toBe(message);
  });

  it('stops at its page budget when the operator always names another page', async () => {
    let n = 0;
    const r = await new InboxPages().read(API, async () => ({ items: [], nextCursor: `c${n++}` }));
    expect([n, r.more]).toEqual([INBOX_PAGES_PER_READ, true]);
  });
});

describe('the seller reads past the first 200 requests (crow#1254)', () => {
  it('lists all 201 at one operator, the oldest included', async () => {
    const world = await startSimWorld({ env: {}, onError: () => {} });
    try {
      const api = world.info.operators[0]!;
      const of = (label: string) => world.info.accounts.find((a) => a.label === label)!;
      const [buyer, seller] = [of('buyer-1'), of('seller-1')];
      const d = (await (await fetch(`${api}/.well-known/holdback.json`)).json()) as J;
      const domain = holdbackDomain(d.domain.chainId, d.domain.verifyingContract);
      const sealed = await sealProposal(new TextEncoder().encode('{}'), generateEncryptionKeyPair().publicKey);
      const expiresAt = new Date(Math.floor(Date.now() / 1000) * 1000 + 86_400_000).toISOString().replace('.000Z', 'Z');
      const sent: string[] = [];
      for (let i = 1; i <= 201; i++) {
        const unsigned = { type: 'Request' as const, from: buyer.address.toLowerCase() as Address, to: seller.address.toLowerCase() as Address, sealed, nonce: `0x${i.toString(16).padStart(64, '0')}`, expiresAt };
        const body = JSON.stringify({ ...unsigned, signature: await signMessage(buyer.privateKey as Hex, domain, unsigned as never) });
        const res = await fetch(`${api}/v1/requests`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': `r${i}` }, body });
        sent.push(((await res.json()) as J).id);
      }
      const reader = new InboxReader({ operators: [api], key: seller.privateKey as Hex, domain, to: seller.address, now: async () => Date.now() });
      const { rows, failures, more } = await reader.list();
      expect(rows.map((r) => r.id)).toEqual(sent.reverse());
      expect([failures, more]).toEqual([[], []]);
    } finally {
      await world.close();
    }
  }, 60_000);
});
