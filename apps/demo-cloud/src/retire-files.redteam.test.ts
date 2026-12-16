import nacl from 'tweetnacl';
import { generatePrivateKey } from 'viem/accounts';
import { afterEach, describe, expect, it } from 'vitest';
import { Agent } from '../../../examples/agent.ts';
import { serveTwoOrigins } from '../../../examples/two-origins.ts';
import type { DeletionRecord, Hex32, Sha256 } from '@holdback/core';
import { sha256 } from '@holdback/core/crypto';
import { MemoryStorage, PublicWorld } from './index.js';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const closers: Array<() => Promise<void>> = [];
afterEach(async () => void (await Promise.all(closers.splice(0).map((c) => c()))));

const REFERENCE = new TextEncoder().encode('customer_id,email\n1,refcanary7q@example.com\n2,b@example.com\n');
const WORK = REFERENCE;
const COLS = { id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function open(storage: MemoryStorage) {
  const errors: string[] = [];
  const world = await PublicWorld.open({ storage, env: {}, minWindowSec: 2, telemetryLog: () => undefined, onError: (e) => void errors.push(e.message) });
  const { urls, close } = await serveTwoOrigins(world, { tickMs: 100, keepContentLength: true });
  closers.push(close);
  return { world, urls, errors };
}

const agent = (urls: string[]) => new Agent(urls, generatePrivateKey(), nacl.randomBytes(32));

async function funded(urls: string[]) {
  const a = agent(urls);
  await a.call('POST', '/v1/faucet', { address: a.address });
  return a;
}

async function offerFrom(urls: string[], seller: Agent, buyer: Agent, o: { inputs?: Sha256[]; reference?: Sha256; offerExpiresInSec?: number }) {
  const index = ((await (await fetch(`${urls[0]}/`)).json()) as J).demo;
  const [primary, fallback, appeal] = index.adjudicators.map((a: J) => a.address);
  return seller.offer({
    disclosure: 'public',
    template: 'checks-only',
    clubId: index.clubId,
    seller: seller.address,
    buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
    adjudicators: { primary, fallback, appeal },
    price: { token: 'tUSD', amount: '30000000' },
    deliverable: { kind: 'dataset', description: 'the customer list', format: 'text/csv', ...(o.inputs ? { inputs: o.inputs.map((h) => ({ uri: `${urls[0]}/v1/ciphertext/${h}`, sha256: h })) } : {}) },
    checks: o.reference
      ? [{ id: 'ref', type: 'reference_row_match_min', required: true, reference: { uri: `${urls[0]}/v1/ciphertext/${o.reference}`, sha256: o.reference }, keyColumn: 'customer_id', minBps: 9500 }]
      : [COLS],
    timing: { offerExpiresInSec: o.offerExpiresInSec ?? 3, fundWithinSec: (o.offerExpiresInSec ?? 3) + 2, deliverWithinSec: (o.offerExpiresInSec ?? 3) + 4, judgeWithinSec: 2, fallbackWithinSec: 2, appealWindowSec: 0, appealDecideSec: 2 },
  });
}

async function expire(urls: string[], by: Agent, id: Hex32, offerExpiresAt: string) {
  while ((await by.settlementNow()) < Date.parse(offerExpiresAt)) await sleep(200);
  await sleep(1100);
  await by.call('POST', `/v1/commitments/${id}/triggers/expire-offer`, {});
  return by.waitFor(id, ['Expired']);
}

async function deletionOf(urls: string[], id: Hex32, ms = 15_000): Promise<DeletionRecord> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
    const r = await fetch(`${urls[0]}/v1/commitments/${id}/deletion`);
    if (r.status === 200) return (await r.json()) as DeletionRecord;
  }
  throw new Error(`no deletion record for ${id}`);
}

const stored = async (urls: string[], id: Sha256) => (await fetch(`${urls[0]}/v1/ciphertext/${id}`)).status;

describe('attack.stranger-deletes-unnamed-file: a stranger names a store object it did not upload in an offer of its own and lets that offer expire (T-669)', () => {
  it('a standing delivery\'s ciphertext, stored once at publish and named by no deal until the first take, stays in the store', async () => {
    const storage = new MemoryStorage();
    const { urls, world } = await open(storage);
    const standingSeller = await funded(urls);
    const sealed = nacl.randomBytes(2048);
    const s = sha256(sealed);
    expect(JSON.stringify(await standingSeller.call('POST', '/v1/ciphertext', sealed))).toContain(s);

    const [stranger, sock] = [await funded(urls), await funded(urls)];
    const o = await offerFrom(urls, stranger, sock, { inputs: [s] });
    await expire(urls, stranger, o.id as Hex32, o.terms.timing.offerExpiresAt);
    const record = await deletionOf(urls, o.id as Hex32);
    console.info('attack.stranger-deletes-unnamed-file standing', JSON.stringify({ items: record.items, stored: await stored(urls, s) }));
    expect(record.items).not.toContainEqual({ kind: 'reference_file', sha256: s });
    expect(await stored(urls, s)).toBe(200);
    expect(world.broken).toBe(false);
  }, 60_000);

  it('residual: a stranger who knows a public reference\'s hash can delete it before the buyer\'s offer; the primary declines until the buyer uploads it again, then the deal settles on it', async () => {
    const storage = new MemoryStorage();
    const { urls, world } = await open(storage);
    const [buyer, seller] = [await funded(urls), await funded(urls)];
    const ref = sha256(REFERENCE);
    await buyer.call('POST', '/v1/ciphertext', REFERENCE);

    const [stranger, sock] = [await funded(urls), await funded(urls)];
    const o = await offerFrom(urls, stranger, sock, { reference: ref });
    await expire(urls, stranger, o.id as Hex32, o.terms.timing.offerExpiresAt);
    expect((await deletionOf(urls, o.id as Hex32)).items).toContainEqual({ kind: 'reference_file', sha256: ref });
    expect(await stored(urls, ref)).toBe(404);

    const real = await offerFrom(urls, seller, buyer, { reference: ref, offerExpiresInSec: 30 });
    await world.work();
    expect(((await buyer.call('GET', `/v1/commitments/${real.id}`)) as J).escrowState).toBe('Offered');
    await buyer.call('POST', '/v1/ciphertext', REFERENCE);
    await buyer.waitFor(real.id, ['AcceptedByAdjudicator'], 10_000);
    await buyer.agreeAndFund(real.terms, 40_000_000n);
    await seller.deliver(real.terms, WORK);
    expect((await buyer.waitFor(real.id, ['Released', 'Refunded'])).escrowState).toBe('Released');
  }, 90_000);
});

describe('attack.reference-names-retired-delivery: a stranger names a settled deal\'s delivery ciphertext as a deliverable input (T-669)', () => {
  it('the settled deal\'s delivery ciphertext stays in the store after the stranger\'s offer expires and is deleted', async () => {
    const storage = new MemoryStorage();
    const { urls } = await open(storage);
    const [buyer, seller] = [await funded(urls), await funded(urls)];
    const a = await offerFrom(urls, seller, buyer, { offerExpiresInSec: 30 });
    await buyer.waitFor(a.id, ['AcceptedByAdjudicator']);
    await buyer.agreeAndFund(a.terms, 40_000_000n);
    const { delivery } = await seller.deliverAndShare(a.terms, WORK);
    expect((await buyer.waitFor(a.id, ['Released', 'Refunded'])).escrowState).toBe('Released');
    await deletionOf(urls, a.id as Hex32);
    const d = delivery.ciphertext.sha256 as Sha256;
    expect(await stored(urls, d)).toBe(200);

    const [stranger, sock] = [await funded(urls), await funded(urls)];
    const o = await offerFrom(urls, stranger, sock, { inputs: [d] });
    await expire(urls, stranger, o.id as Hex32, o.terms.timing.offerExpiresAt);
    expect((await deletionOf(urls, o.id as Hex32)).items).not.toContainEqual({ kind: 'reference_file', sha256: d });
    expect(await stored(urls, d)).toBe(200);
    expect(await buyer.openDelivery(a.id)).toContain('refcanary7q');
  }, 90_000);
});

const randomHashes = (n: number) => Array.from({ length: n }, () => `sha256:${Buffer.from(nacl.randomBytes(32)).toString('hex')}` as Sha256);

describe('attack.many-shared-files-block-deletion: a stranger names every file of a victim deal in a far-future offer of its own (T-669)', () => {
  it('a final deal whose terms name 130 input hashes that another open deal also names still gets its deletion record', async () => {
    const storage = new MemoryStorage();
    const { urls, errors } = await open(storage);
    const [buyer, seller, stranger, sock] = [await funded(urls), await funded(urls), await funded(urls), await funded(urls)];
    const files = randomHashes(130);
    const victim = await offerFrom(urls, seller, buyer, { inputs: files });
    await offerFrom(urls, stranger, sock, { inputs: files, offerExpiresInSec: 100_000_000 });
    await expire(urls, buyer, victim.id as Hex32, victim.terms.timing.offerExpiresAt);
    let record: DeletionRecord | null = null;
    try {
      record = await deletionOf(urls, victim.id as Hex32);
    } finally {
      console.info('attack.many-shared-files-block-deletion', JSON.stringify({ record: record !== null, errors: errors.slice(0, 2) }));
    }
    expect(record?.finalState).toBe('Expired');
  }, 60_000);
});

describe('attack.inputs-flood-stalls-passes: each waiting file costs one scan that serializes every deal before the first that names it, on every pass (T-669)', () => {
  it('padding offers a stranger posts before its far-future keeper do not make each later pass\'s sweep of 19 waiting files take a second', async () => {
    const storage = new MemoryStorage();
    const world = await PublicWorld.open({ storage, env: {}, minWindowSec: 2, telemetryLog: () => undefined, rateLimit: { writes: 100_000, reads: 100_000, windowMs: 60_000 } });
    const { urls, close } = await serveTwoOrigins(world, { tickMs: 100, keepContentLength: true });
    closers.push(close);
    const [stranger, sock] = [await funded(urls), await funded(urls)];
    const retirement = (world as unknown as { retirement: { waitingFiles(): number; sweepFiles(): Promise<number> } }).retirement;
    const index = ((await (await fetch(`${urls[0]}/`)).json()) as J).demo;
    const [primary, fallback, appeal] = index.adjudicators.map((a: J) => a.address);
    const pad = (inputs: Sha256[], offerExpiresInSec: number, references: Sha256[] = []) =>
      stranger.offer({
        disclosure: 'public',
        template: 'checks-only', clubId: index.clubId, seller: stranger.address,
        buyer: { address: sock.address, encryptionPublicKey: sock.encryptionPublicKey },
        adjudicators: { primary, fallback, appeal }, price: { token: 'tUSD', amount: '1' },
        deliverable: { kind: 'dataset', description: 'x', format: 'text/csv', inputs: inputs.map((h) => ({ uri: 'a:b', sha256: h })) },
        checks: [COLS, ...references.map((h, i) => ({ id: `ref${i}`, type: 'reference_row_match_min', required: true, reference: { uri: `${urls[0]}/v1/ciphertext/${h}`, sha256: h }, keyColumn: 'customer_id', minBps: 9500 }))],
        timing: { offerExpiresInSec, fundWithinSec: offerExpiresInSec + 2, deliverWithinSec: offerExpiresInSec + 4, judgeWithinSec: 2, fallbackWithinSec: 2, appealWindowSec: 0, appealDecideSec: 2 },
      });
    const shared = randomHashes(19);
    const t0 = Date.now();
    for (let i = 0; i < 40; i++) await pad(randomHashes(4000), 100_000_000);
    const padMs = Date.now() - t0;
    await pad(shared, 100_000_000);
    const twin = await pad([], 3, shared);
    await expire(urls, stranger, twin.id as Hex32, twin.terms.timing.offerExpiresAt);
    await deletionOf(urls, twin.id as Hex32, 120_000);
    const waiting = retirement.waitingFiles();
    const t1 = Date.now();
    await retirement.sweepFiles();
    const sweepMs = Date.now() - t1;
    console.info('attack.inputs-flood-stalls-passes', JSON.stringify({ padOffers: 40, padInputsEach: 4000, padMs, waiting, sweepMs }));
    expect(waiting).toBe(19);
    expect(sweepMs).toBeLessThan(1_000);
  }, 400_000);
});
