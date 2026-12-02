import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { holdbackDomain, readTokenHeader, signMessage, type InboxRequest } from '@holdback/core';
import { generateEncryptionKeyPair, sealProposal } from '@holdback/core/crypto';
import { MemoryStorage, PublicWorld } from './index.js';
import { checkExchange } from '../../../tests/contract/openapi-check.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const ZERO32 = `0x${'00'.repeat(32)}`;
const hex = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;

async function call(world: PublicWorld, node: 0 | 1, path: string, init: RequestInit = {}): Promise<{ status: number; body: J }> {
  const url = new URL(`http://127.0.0.1${path}`);
  const r = await world.fetch(new Request(url, init), { node, origin: 'http://127.0.0.1', client: '127.0.0.1' });
  const bytes = Buffer.from(await r.arrayBuffer());
  expect(checkExchange({ method: init.method ?? 'GET', url, status: r.status, headers: r.headers, body: bytes }).errors).toEqual([]);
  return { status: r.status, body: JSON.parse(bytes.toString('utf8')) as J };
}

describe("the World's request inbox (ADR-0057)", () => {
  it('a request posted through node 1 lists through node 2 and after the World reopens, under each node\'s own list token', async () => {
    const storage = new MemoryStorage();
    let world = await PublicWorld.open({ storage, env: {} });
    const d = (await call(world, 0, '/.well-known/holdback.json')).body;
    expect(d.limits.requests).toEqual({ maxBodyBytes: 24_576, retentionSec: 604_800 });
    const domain = holdbackDomain(d.domain.chainId, d.domain.verifyingContract);
    const later = new Date(Date.parse(d.settlementTime) + 3_600_000).toISOString().replace('.000Z', 'Z');
    const [bk, sk] = [generatePrivateKey(), generatePrivateKey()];
    const [buyer, seller] = [privateKeyToAccount(bk).address, privateKeyToAccount(sk).address];
    const sealed = await sealProposal(new TextEncoder().encode('{"type":"crow-proposal"}'), generateEncryptionKeyPair().publicKey);
    const m = { type: 'Request' as const, from: buyer, to: seller, sealed, nonce: hex(1), expiresAt: later };
    const r: InboxRequest = { ...m, signature: await signMessage(bk, domain, m) } as InboxRequest;
    const posted = await call(world, 0, '/v1/requests', { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 'a' }, body: JSON.stringify(r) });
    expect(posted.status).toBe(200);
    const again = await call(world, 1, '/v1/requests', { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 'b' }, body: JSON.stringify(r) });
    expect(again.body).toEqual(posted.body);
    const tokenFor = async (node: 0 | 1, n: number) => {
      const signer = (await call(world, node, '/v1/status')).body.receiptSigner as `0x${string}`;
      const t = { type: 'ReadToken' as const, viewer: seller, commitmentId: ZERO32 as `0x${string}`, audience: signer, nonce: hex(n), expiresAt: later };
      return readTokenHeader({ ...t, signature: await signMessage(sk, domain, t) } as never);
    };
    const listed = await call(world, 1, '/v1/requests', { headers: { authorization: await tokenFor(1, 2) } });
    expect(listed.body.items.map((x: J) => x.id)).toEqual([posted.body.id]);
    expect(listed.body.items[0].request).toEqual(r);
    world = await PublicWorld.open({ storage, env: {} });
    expect((await call(world, 0, '/v1/requests', { headers: { authorization: await tokenFor(0, 3) } })).body.items).toHaveLength(1);
    expect((await call(world, 0, '/v1/requests', { headers: { authorization: await tokenFor(1, 4) } })).status).toBe(401);
  });
});
