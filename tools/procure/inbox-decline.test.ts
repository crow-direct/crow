import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InboxPages } from '../../examples/inbox-pages.ts';
import { sendDecline } from '../../examples/seller-inbox.ts';
import { declined } from './vault-offer.ts';

const CORE = new URL('../../packages/core/', import.meta.url);
const core = await import(new URL('dist/index.js', CORE).href);
const crypto = await import(new URL('dist/crypto/index.js', CORE).href);
const { generatePrivateKey, privateKeyToAccount } = await import(pathToFileURL(createRequire(new URL('package.json', CORE)).resolve('viem/accounts')).href);
const OPERATOR = 'http://op.test';
afterEach(() => void vi.unstubAllGlobals());

describe("the buyer finds a seller's decline past the first 200 requests (crow#1254)", () => {
  it('reads it on the second page', async () => {
    const [buyer, seller] = [generatePrivateKey(), generatePrivateKey()];
    const me = privateKeyToAccount(buyer).address.toLowerCase();
    const from = privateKeyToAccount(seller).address.toLowerCase();
    const deal = crypto.generateEncryptionKeyPair();
    const domain = core.holdbackDomain(31337);
    const requestId = `0x${'ab'.repeat(32)}`;
    let decline: unknown;
    const post = (async (_url: string, init: RequestInit) => {
      decline = JSON.parse(String(init.body));
      return new Response('{}');
    }) as typeof fetch;
    const { id } = await sendDecline({ operators: [OPERATOR], key: seller, domain, from, to: me, buyerEncryptionPublicKey: crypto.encodePublicKey(deal.publicKey), requestId, reason: 'Booked until Friday', expiresAt: '2027-01-01T00:00:00Z', fetch: post });
    const noise = Array.from({ length: 200 }, (_, i) => ({ id: `0x${i.toString(16).padStart(64, '0')}`, request: { type: 'Request', from: me, to: me } }));
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/holdback.json')) return Response.json({ receiptSigner: from });
      return Response.json(new URL(url).searchParams.has('cursor') ? { items: [{ id, request: decline }], nextCursor: null } : { items: noise, nextCursor: 'older' });
    });
    const s = { core, crypto, dealSecret: Buffer.from(deal.secretKey).toString('base64url'), keyFile: { privateKey: buyer }, me, operators: [OPERATOR] };
    expect(await declined(s, domain, requestId, from, new Map(), new InboxPages())).toBe('Booked until Friday');
  });
});
