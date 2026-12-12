import { startSimWorld, type SimWorld } from '@holdback/operator';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Agent } from './agent.ts';
import { heldView, main, settlementFor } from './held-reject.ts';
import { commitmentIdOf, deliveryHashOf, sealForBuyer } from './verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type Party = { agent: Agent; privateKey: string; encryptionSecretKey: string };
let world: SimWorld;
const servers: Server[] = [];
beforeAll(async () => {
  world = await startSimWorld({ env: {}, onError: () => {} });
  (world.chain as J).genesis.appliesCure = true;
});
afterAll(async () => {
  for (const s of servers) {
    s.close();
    s.closeAllConnections();
  }
  await world.close();
});

const bytes = (s: string) => new TextEncoder().encode(s);
const GOOD = 'a\n1\n';
const BAD = 'a\n1\n2\n';
async function fresh(): Promise<Party> {
  const a = (await (await fetch(`${world.url}/accounts`, { method: 'POST' })).json()) as J;
  return { agent: new Agent([...world.info.operators], a.privateKey, Buffer.from(a.encryptionSecretKey, 'base64url')), privateKey: a.privateKey, encryptionSecretKey: a.encryptionSecretKey };
}
async function funded(cureCap?: number) {
  const [seller, buyer, a] = [await fresh(), await fresh(), world.info.adjudicators];
  const offer = await seller.agent.offer({
    disclosure: 'public', template: 'checks-only', clubId: world.info.clubId, seller: seller.agent.address,
    buyer: { address: buyer.agent.address, encryptionPublicKey: buyer.agent.encryptionPublicKey },
    adjudicators: { primary: a[0]!.address, fallback: a[1]!.address, appeal: a[2]!.address },
    price: { token: 'tUSD', amount: '25000000' }, deliverable: { kind: 'dataset', description: 'rows', format: 'text/csv' },
    checks: [{ id: 'rows', type: 'row_count_range', required: true, min: 1, max: 1 }],
    ...(cureCap === undefined ? {} : { cureCap }), timing: { rejectGraceSec: 86_400 },
  });
  await buyer.agent.waitFor(offer.id, ['AcceptedByAdjudicator']);
  await buyer.agent.agreeAndFund(offer.terms, 100_000_000n);
  return { seller, buyer, offer };
}
async function wrongKey(seller: Agent, terms: J): Promise<J> {
  const { intent } = (await seller.prepareDelivery(terms, bytes(GOOD))) as J;
  const encryptedKeys = [...intent.encryptedKeys.slice(0, 3), await sealForBuyer(new Uint8Array(32).fill(7), terms)];
  const prepared = await seller.call('POST', '/v1/prepare/delivery', { commitmentId: commitmentIdOf(terms), ciphertext: intent.ciphertext, plaintextSha256: intent.plaintextSha256, plaintextMime: terms.deliverable.format, encryptedKeys });
  const { path, body } = await seller.sign(prepared, { ...intent, encryptedKeys });
  await seller.call('POST', path, body);
  return body;
}
async function returned(agent: Agent, id: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const { items } = await agent.call('GET', `/v1/commitments/${id}/events?limit=200`);
    if (items.some((e: J) => e.type === 'judgment.decided' && e.payload?.outcome === 'cure')) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`${id} was not returned for cure`);
}
async function dishonest(rewrite: (record: J) => J): Promise<string[]> {
  const [first, ...rest] = [...world.info.operators] as [string, ...string[]];
  const s = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !['host', 'connection', 'content-length', 'transfer-encoding'].includes(k))) as Record<string, string>;
    const r = await fetch(first + req.url!, { method: req.method!, headers, ...(req.method === 'GET' ? {} : { body: Buffer.concat(chunks) }) });
    const text = await r.text();
    const changed = req.url!.endsWith('/judgment') && r.ok ? rewrite(JSON.parse(text)) : undefined;
    res.writeHead(changed === null ? 404 : r.status, { 'content-type': 'application/json' }).end(changed === undefined ? text : JSON.stringify(changed ?? { type: 'not_found', detail: 'no judgment record' }));
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return [`http://127.0.0.1:${(s.address() as AddressInfo).port}`, ...rest];
}
const as = (p: Party, operators: string[]) => new Agent(operators, p.privateKey as `0x${string}`, Buffer.from(p.encryptionSecretKey, 'base64url'));
async function said(f: () => Promise<number>) {
  const err: string[] = [];
  const [e, l] = [console.error, console.log];
  console.error = (x: string) => void err.push(x);
  console.log = () => {};
  try {
    return { code: await f(), err: err.join('\n') };
  } finally {
    [console.error, console.log] = [e, l];
  }
}

describe("the buyer's tools after a return for cure (crow#982)", () => {
  it('opens the work of the redelivery', async () => {
    const { seller, buyer, offer } = await funded();
    await seller.agent.deliverAndShare(offer.terms, bytes(BAD));
    await returned(buyer.agent, offer.id);
    await seller.agent.deliverAndShare(offer.terms, bytes(GOOD));
    await buyer.agent.waitFor(offer.id, ['Released']);
    expect(await buyer.agent.openDelivery(offer.id)).toBe(GOOD);
  }, 60_000);

  it('settles and accepts the delivery that was rejected, not the one that was returned', async () => {
    const { seller, buyer, offer } = await funded(1);
    await seller.agent.deliverAndShare(offer.terms, bytes(BAD));
    await returned(buyer.agent, offer.id);
    const { delivery } = await seller.agent.deliverAndShare(offer.terms, bytes('a\n1\n2\n3\n'));
    const view = await buyer.agent.waitFor(offer.id, ['Rejected']);
    const m = await settlementFor(buyer.agent, offer.id, 5000, String(view.deadlines?.['rejectGraceEndsAt']), true);
    expect(m.deliveryHash).toBe(deliveryHashOf(delivery).toLowerCase());
    expect((await buyer.agent.earlyAccept(offer.terms, delivery)).escrowState).toBe('Released');
  }, 60_000);
});

describe('why a delivery was rejected, when one operator lies (ADR-0046)', () => {
  const KEY = 'intake refused the delivery: buyer_key_mismatch';

  it('attack.operator-hides-the-failed-key: a record one operator hides or edits still warns the buyer', async () => {
    const { seller, buyer, offer } = await funded(0);
    const delivery = await wrongKey(seller.agent, offer.terms);
    await buyer.agent.waitFor(offer.id, ['Rejected']);
    const lies: Array<(r: J) => J> = [() => null, (r) => ({ ...r, aggregate: { ...r.aggregate, reasons: ['the work fails the rows check'] } })];
    const adapter = createServer((_q, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ commitmentId: offer.id, deliveryHash: deliveryHashOf(delivery), attempt: 1 })));
    servers.push(adapter);
    await new Promise<void>((r) => adapter.listen(0, '127.0.0.1', r));
    for (const lie of lies) {
      const operators = await dishonest(lie);
      const env = { HOLDBACK_KEY: buyer.privateKey, HOLDBACK_ENCRYPTION_KEY: buyer.encryptionSecretKey, HOLDBACK_OPERATORS: operators.join(',') };
      expect((await heldView(as(buyer, operators), offer.id)).keyFailed).toBe(true);
      expect(await said(() => main([offer.id, '--settle', '10000'], env))).toMatchObject({ code: 0, err: expect.stringMatching(/^warning: .*failed its check/) });
      expect(await said(() => main([offer.id, '--accept', `http://127.0.0.1:${(adapter.address() as AddressInfo).port}`], env))).toMatchObject({ code: 3, err: expect.stringMatching(/^refusing: .*failed its check/) });
    }
    expect((await buyer.agent.call('GET', `/v1/commitments/${offer.id}`)).escrowState).toBe('Rejected');
  }, 60_000);

  it('a reason one operator adds is not believed, and no signed record at all warns instead of staying silent', async () => {
    const { seller, buyer, offer } = await funded(0);
    await seller.agent.deliverAndShare(offer.terms, bytes(BAD));
    await buyer.agent.waitFor(offer.id, ['Rejected']);
    const fake = await dishonest((r) => ({ ...r, aggregate: { ...r.aggregate, reasons: [...r.aggregate.reasons, KEY] } }));
    expect((await heldView(as(buyer, fake), offer.id)).keyFailed).toBe(false);
    const agent = as(buyer, [...world.info.operators]);
    agent.readJudgment = async () => null;
    expect(await heldView(agent, offer.id)).toMatchObject({ held: true, reasons: [], keyFailed: null });
  }, 60_000);
});

it('refuses to seal to a buyer key that anyone could open (red team, crow#982)', async () => {
  const { offer } = await funded();
  await expect(sealForBuyer(new Uint8Array(32).fill(9), { ...offer.terms, buyerEncryptionPublicKey: Buffer.alloc(32).toString('base64url') })).rejects.toThrow(/not a usable x25519 key/);
}, 60_000);
