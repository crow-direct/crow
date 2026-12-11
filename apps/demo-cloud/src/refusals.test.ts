import nacl from 'tweetnacl';
import { generatePrivateKey } from 'viem/accounts';
import { afterEach, describe, expect, it } from 'vitest';
import { sha256 } from '@holdback/core/crypto';
import { Agent } from '../../../examples/agent.ts';
import { serveTwoOrigins } from '../../../examples/two-origins.ts';
import { MemoryStorage, PublicWorld } from './index.js';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const closers: Array<() => Promise<void>> = [];
afterEach(async () => void (await Promise.all(closers.splice(0).map((c) => c()))));

class FailingStorage extends MemoryStorage {
  readonly failing = new Set<string>();
  override async get<T = unknown>(key: string): Promise<T | undefined> {
    if (this.failing.has(key)) throw new Error('storage read failed: https://store.example/v1/SECRETKEY');
    return super.get<T>(key);
  }
}

async function serve(storage: MemoryStorage) {
  const logged: string[] = [];
  const world = await PublicWorld.open({ storage, env: {}, minWindowSec: 2, onError: (e) => void logged.push(e.message) });
  const { urls, close } = await serveTwoOrigins(world, { keepContentLength: true });
  closers.push(close);
  return { world, urls, logged };
}

const agent = (urls: string[]) => new Agent(urls, generatePrivateKey(), nacl.randomBytes(32));

async function offerFrom(urls: string[], seller: Agent, buyer: Agent, checks: J[]) {
  const d = (await (await fetch(`${urls[0]}/.well-known/holdback.json`)).json()) as J;
  const [primary, fallback, appeal] = d.demo.adjudicators.map((a: J) => a.address);
  return seller.offer({
    disclosure: 'public',
    template: 'checks-only',
    clubId: d.demo.clubId,
    seller: seller.address,
    buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
    adjudicators: { primary, fallback, appeal },
    price: { token: 'tUSD', amount: '25000000' },
    deliverable: { kind: 'dataset', description: 'customers.csv', format: 'text/csv' },
    checks,
    timing: { judgeWithinSec: 60, fallbackWithinSec: 60, appealWindowSec: 0, appealDecideSec: 2 },
  });
}

const notices = async (a: Agent, id: string): Promise<string> => ((await a.call('GET', `/v1/commitments/${id}`)).notices ?? []).join(' ');
const COLUMNS = { id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] };

describe("the demo world's state read and refusals (T-372)", () => {
  it('says why a delivered deal is not judged when the store does not return its ciphertext, names no store error, logs it once, and clears it once judged', async () => {
    const storage = new FailingStorage();
    const { world, urls, logged } = await serve(storage);
    const [seller, buyer] = [agent(urls), agent(urls)];
    for (const a of [seller, buyer]) await a.call('POST', '/v1/faucet', { address: a.address });
    const offer = await offerFrom(urls, seller, buyer, [COLUMNS]);
    await world.work();
    await buyer.waitFor(offer.id, ['AcceptedByAdjudicator']);
    await buyer.agreeAndFund(offer.terms, 40_000_000n);
    const { delivery } = await seller.deliverAndShare(offer.terms, new TextEncoder().encode('customer_id,email\n1,a@example.com\n'));
    storage.failing.add(`ct:${delivery.ciphertext.sha256}`);
    await world.work();
    await world.work();
    const said = await notices(buyer, offer.id);
    expect(said).toMatch(/primary adjudicator cannot judge this deal yet/i);
    expect(said).toContain(delivery.ciphertext.sha256);
    expect(said).not.toContain('SECRETKEY');
    expect(said).not.toContain(delivery.ciphertext.uri);
    expect(said).toMatch(/If no store returns it by .*the fallback or the default outcome/);
    const lines = logged.filter((l) => l.includes(offer.id));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(delivery.ciphertext.sha256);
    expect(lines.join(' ')).not.toContain('SECRETKEY');
    expect(lines.join(' ')).not.toContain(delivery.ciphertext.uri);
    storage.failing.clear();
    await world.work();
    expect((await buyer.waitFor(offer.id, ['Released', 'Refunded'])).escrowState).toBe('Released');
    expect(await notices(buyer, offer.id)).not.toMatch(/cannot judge/i);
  });

  it('returns the delivery for cure, a notice and not a verdict, when the seller signed a delivery whose envelope for the primary does not open', async () => {
    const { world, urls, logged } = await serve(new MemoryStorage());
    const [seller, buyer] = [agent(urls), agent(urls)];
    for (const a of [seller, buyer]) await a.call('POST', '/v1/faucet', { address: a.address });
    const offer = await offerFrom(urls, seller, buyer, [COLUMNS]);
    await world.work();
    await buyer.waitFor(offer.id, ['AcceptedByAdjudicator']);
    await buyer.agreeAndFund(offer.terms, 40_000_000n);
    const { intent } = await seller.prepareDelivery(offer.terms, new TextEncoder().encode('customer_id,email\n1,a@example.com\n'));
    const primary = String(offer.terms.adjudication.adjudicator).toLowerCase();
    const buyers = intent.encryptedKeys.find((k: J) => k.recipient.toLowerCase() === buyer.address.toLowerCase());
    const encryptedKeys = intent.encryptedKeys.map((k: J) => (k.recipient.toLowerCase() === primary ? { ...k, ciphertext: buyers.ciphertext } : k));
    const bad = { ...intent, encryptedKeys };
    const prepared = await seller.call('POST', '/v1/prepare/delivery', { commitmentId: offer.id, ciphertext: bad.ciphertext, plaintextSha256: bad.plaintextSha256, plaintextMime: 'text/csv', encryptedKeys });
    const { path, body } = await seller.sign(prepared, bad);
    await seller.call('POST', path, body);
    await world.work();
    await world.work();
    const said = await notices(buyer, offer.id);
    expect(said).toBe(`The primary adjudicator returned the delivery for cure, a notice and not a verdict: the delivery has a defect (envelope: key_unwrap_failed), which this adjudicator treats as a mistake, not a verdict. A posted delivery cannot be replaced until settlement applies cure (ADR-0062), so the seller cannot fix this one yet. It signs no decision before deliverBy ${offer.terms.timing.deliverBy} and checks again on each pass; if the defect is still there at deliverBy, it rejects and the buyer is refunded (adjudication.md 8.4).`);
    expect((await buyer.call('GET', `/v1/commitments/${offer.id}/judgment`)).aggregate.decision).toBe('cure');
    expect(await notices(seller, offer.id)).toBe(said);
    expect((await buyer.call('GET', `/v1/commitments/${offer.id}`)).escrowState).toBe('Delivered');
    expect(logged.filter((l) => l.includes(offer.id) && l.includes('returned') && l.includes('for cure'))).toHaveLength(1);
  });

  it('clears a decline the primary reverses: a reference uploaded after the offer, then the offer is accepted and reads accepted, not declined', async () => {
    const { world, urls } = await serve(new MemoryStorage());
    const [seller, buyer] = [agent(urls), agent(urls)];
    for (const a of [seller, buyer]) await a.call('POST', '/v1/faucet', { address: a.address });
    const reference = new TextEncoder().encode('customer_id,email\n1,a@example.com\n');
    const id = sha256(reference);
    const check = { id: 'ref', type: 'reference_row_match_min', required: true, reference: { uri: `${urls[0]}/v1/ciphertext/${id}`, sha256: id }, keyColumn: 'customer_id', minBps: 9500 };
    const offer = await offerFrom(urls, seller, buyer, [COLUMNS, check]);
    await world.work();
    expect(await notices(buyer, offer.id)).toMatch(/primary adjudicator declined this offer/);
    await seller.call('POST', '/v1/ciphertext', reference);
    await world.work();
    expect((await buyer.waitFor(offer.id, ['AcceptedByAdjudicator'])).escrowState).toBe('AcceptedByAdjudicator');
    expect(await notices(buyer, offer.id)).not.toMatch(/declined/);
  });
});
