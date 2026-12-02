import { startSimWorld, type SimWorld } from '@holdback/operator';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hashTypedData, recoverTypedDataAddress, type Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Agent } from './agent.ts';
import { SEPOLIA } from './deployments.ts';
import { heldView, main } from './held-reject.ts';
import { pinOf, typedOf } from './verify.ts';

// N266 regression (T-655 follow-up): on Sepolia, `held-reject.ts --accept` signs under the built-in Sepolia pin, as
// buy.mjs does. Two proxies in front of a SimChain world present it as Sepolia: discovery names Sepolia's domain and
// chain, and the prepared EarlyAccept carries Sepolia's domain. The submit is captured, not forwarded.
type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const sepolia = pinOf(SEPOLIA!).domain;
let world: SimWorld;
const servers: Server[] = [];
const submitted: J[] = [];

beforeAll(async () => {
  world = await startSimWorld({ env: {}, onError: () => {} });
});
afterAll(async () => {
  for (const s of servers) await new Promise((r) => s.close(r));
  await world.close();
});

async function listen(handler: (path: string, method: string, body: string) => Promise<{ status: number; body: string }>): Promise<string> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const out = await handler(req.url ?? '/', req.method ?? 'GET', Buffer.concat(chunks).toString());
    res.writeHead(out.status, { 'content-type': 'application/json' }).end(out.body);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const asSepolia = (upstream: string) =>
  listen(async (path, method, body) => {
    if (method === 'POST' && /^\/v1\/commitments\/0x[0-9a-f]{64}\/(early-)?accept$/.test(path)) {
      submitted.push(JSON.parse(body));
      return { status: 200, body: JSON.stringify({ escrowState: 'Released' }) };
    }
    const res = await fetch(`${upstream}${path}`, { method, headers: { 'content-type': 'application/json' }, ...(method === 'POST' ? { body } : {}) });
    let text = await res.text();
    if (res.ok && path === '/.well-known/holdback.json') text = JSON.stringify({ ...JSON.parse(text), domain: sepolia, settlement: { kind: 'chain', chainId: String(sepolia.chainId) } });
    if (res.ok && path === '/v1/prepare/early-accept') {
      const p = JSON.parse(text);
      for (const s of p.sign) {
        s.typedData.domain = sepolia;
        s.digest = hashTypedData({ ...s.typedData, message: { ...s.typedData.message, attempt: Number(s.typedData.message.attempt), expiresAt: BigInt(s.typedData.message.expiresAt) } });
      }
      text = JSON.stringify(p);
    }
    return { status: res.status, body: text };
  });

async function fresh() {
  const a = (await (await fetch(`${world.url}/accounts`, { method: 'POST' })).json()) as J;
  return { agent: new Agent([...world.info.operators], a.privateKey, Buffer.from(a.encryptionSecretKey, 'base64url')), privateKey: a.privateKey as string, encryptionSecretKey: a.encryptionSecretKey as string };
}

describe('examples/held-reject.ts on Sepolia (N266)', () => {
  it('accepts a held reject under the built-in Sepolia pin, with no environment pin', async () => {
    const seller = await fresh();
    const buyer = await fresh();
    const a = world.info.adjudicators;
    const offer = await seller.agent.offer({
      template: 'default', clubId: world.info.clubId, seller: seller.agent.address,
      buyer: { address: buyer.agent.address, encryptionPublicKey: buyer.agent.encryptionPublicKey },
      adjudicators: { primary: a[0]!.address, fallback: a[1]!.address, appeal: a[2]!.address },
      price: { token: 'tUSD', amount: '25000000' },
      deliverable: { kind: 'document', description: 'a note', format: 'text/plain' },
      checks: [],
      rubric: { passThreshold: 300, criteria: [{ id: 'ok', description: 'Fine.', weight: 1, anchors: { '0': 'No', '2': 'Partly', '4': 'Yes' } }] },
      timing: { judgeWithinSec: 87_000, appealDecideSec: 87_000 },
    });
    await buyer.agent.waitFor(offer.id, ['AcceptedByAdjudicator']);
    await buyer.agent.agreeAndFund(offer.terms, 100_000_000n);
    const { delivery } = await seller.agent.deliverAndShare(offer.terms, new TextEncoder().encode('a note that says FAIL-ME'));
    for (const end = Date.now() + 15_000; !(await heldView(buyer.agent, offer.id)).held && Date.now() < end; ) await new Promise((r) => setTimeout(r, 100));
    const adapter = await listen(async () => ({ status: 200, body: JSON.stringify({ commitmentId: offer.id, deliveryHash: delivery.deliveryHash ?? (await posted(buyer.agent, offer.id)).deliveryHash, attempt: 1 }) }));
    const operators = [await asSepolia(world.info.operators[0]!), await asSepolia(world.info.operators[1]!)];
    const env = { HOLDBACK_KEY: buyer.privateKey, HOLDBACK_ENCRYPTION_KEY: buyer.encryptionSecretKey, HOLDBACK_OPERATORS: operators.join(',') };

    expect(await main([offer.id, '--accept', adapter], env)).toBe(0);
    expect(submitted).toHaveLength(1);
    const body = submitted[0]!;
    const message = { commitmentId: offer.id, buyer: buyer.agent.address, attempt: 1, deliveryHash: body.deliveryHash, nonce: body.nonce, expiresAt: body.expiresAt };
    const signer = await recoverTypedDataAddress({ ...typedOf('EarlyAccept', message, sepolia), signature: body.signature as Hex });
    expect(signer.toLowerCase()).toBe(buyer.agent.address);
  }, 60_000);
});

async function posted(agent: Agent, id: string): Promise<J> {
  return (await agent.call('GET', `/v1/commitments/${id}/events?limit=200`)).items.filter((e: J) => e.type === 'delivery.submitted').at(-1).payload;
}
