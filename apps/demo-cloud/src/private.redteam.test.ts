import type { DeletionRecord, Hex32, Sha256 } from '@holdback/core';
import { sha256 } from '@holdback/core/crypto';
import { startSimWorld } from '@holdback/operator';
import nacl from 'tweetnacl';
import { generatePrivateKey } from 'viem/accounts';
import { afterEach, describe, expect, it } from 'vitest';
import { Agent } from '../../../examples/agent.ts';
import { leaks } from '../../../examples/private-kit.ts';
import { POISON, sealRaw } from '../../adjudicator/src/_sealed-raw.ts';
import { serveTwoOrigins } from '../../../examples/two-origins.ts';
import { freshNonce, privateOfferTerms, typedOf } from '../../../examples/verify.ts';
import { MemoryStorage, PublicWorld } from './index.js';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => void (await Promise.all(closers.splice(0).map((c) => c()))));

const ROWS = 'customer_id,email\n1,refcanary7q@example.com\n2,b@example.com\n';
const REFERENCE = new TextEncoder().encode(ROWS);
const PRICE = { token: 'tUSD', amount: '30000000' };
const TIMING = { judgeWithinSec: 2, fallbackWithinSec: 2, appealWindowSec: 0, appealDecideSec: 2 };
const agent = (urls: string[]) => new Agent(urls, generatePrivateKey(), nacl.randomBytes(32));

async function open(storage = new MemoryStorage()) {
  const errors: string[] = [];
  const world = await PublicWorld.open({ storage, env: {}, minWindowSec: 2, faucetPerClient: 100, onError: (e: Error) => void errors.push(e.message) });
  const { urls, close } = await serveTwoOrigins(world, { tickMs: 100, keepContentLength: true });
  closers.push(close);
  const demo = ((await (await fetch(`${urls[0]}/`)).json()) as J).demo;
  const [primary, fallback, appeal] = demo.adjudicators.map((a: J) => a.address) as [string, string, string];
  return { world, urls, storage, errors, clubId: demo.clubId as string, adjudicators: { primary, fallback, appeal } };
}
type Opened = Awaited<ReturnType<typeof open>>;

const given = (w: Pick<Opened, 'clubId' | 'adjudicators'>, buyer: Agent) => ({
  clubId: w.clubId, buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey }, adjudicators: w.adjudicators, price: PRICE,
  deliverable: { kind: 'dataset', description: 'the customer list', format: 'text/csv' }, timing: TIMING,
});
const checksOf = (urls: string[], ref: Sha256 | null): J[] =>
  ref ? [{ id: 'ref', type: 'reference_row_match_min', required: true, reference: { uri: `${urls[0]}/v1/ciphertext/${ref}`, sha256: ref }, keyColumn: 'customer_id', minBps: 9500 }] : [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] }];

async function parties(urls: string[]) {
  const [buyer, seller] = [agent(urls), agent(urls)];
  for (const a of [buyer, seller]) await a.call('POST', '/v1/faucet', { address: a.address });
  return { buyer, seller };
}

async function offer(w: Opened, ref: Sha256 | null, level: 'public' | 'private') {
  const { buyer, seller } = await parties(w.urls);
  const checks = checksOf(w.urls, ref);
  const o: J = level === 'public' ? await seller.offer({ ...given(w, buyer), disclosure: 'public', template: 'checks-only', seller: seller.address, checks }) : await seller.offerPrivate({ ...given(w, buyer), acceptance: { deterministicChecks: checks, rubric: { criteria: [], passThreshold: 0 } } });
  await buyer.waitFor(o.id, ['AcceptedByAdjudicator']);
  return { id: o.id as Hex32, terms: o.terms, sealed: o.sealed, buyer, seller };
}

async function poison(w: Pick<Opened, 'clubId' | 'adjudicators'>, buyer: Agent, seller: Agent, acceptance: string, timing: J = TIMING): Promise<Hex32> {
  const createdAt = new Date(Math.floor((await seller.settlementNow()) / 1000) * 1000).toISOString().replace('.000Z', 'Z');
  const salt = () => freshNonce().toLowerCase() as Hex32;
  const terms = privateOfferTerms({
    ...given(w, buyer), timing, acceptance: { deterministicChecks: [], rubric: { criteria: [], passThreshold: 0 } }, rulebookHash: await seller.rulebookHash(w.clubId), registration: await seller.registration(w.adjudicators.primary),
    createdAt, seller: seller.address, sellerEncryptionPublicKey: seller.encryptionPublicKey, nonce: salt(), salts: { deliverable: salt(), acceptance: salt() },
  } as Parameters<typeof privateOfferTerms>[0]);
  const readers = (await seller.termsReaders(terms)).map((r) => ({ recipient: r.address as Hex32, publicKey: r.encryptionPublicKey }));
  const { sealed, id } = await sealRaw(terms, readers, { acceptance });
  const signature = await seller.account.signTypedData(typedOf('CommitmentTerms', sealed, seller.domain));
  await seller.call('POST', '/v1/commitments', { ...sealed, id, signatures: { seller: signature } });
  return id;
}

async function settle(d: Awaited<ReturnType<typeof offer>>) {
  await d.buyer.agreeAndFund(d.terms, 40_000_000n);
  await d.seller.deliver(d.terms, REFERENCE);
  return d.buyer.waitFor(d.id, ['Released', 'Refunded']);
}

async function deletionOf(url: string, id: Hex32, ms = 8_000): Promise<DeletionRecord | null> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    const r = await fetch(`${url}/v1/commitments/${id}/deletion`);
    if (r.status === 200) return (await r.json()) as DeletionRecord;
  }
  return null;
}

describe('attack.sealed-terms-poison: one sealed offer whose JSON cannot be encoded', () => {
  it.each(POISON)('%s: another deal that names a reference file still has its content deleted at its final state', async (_name, acceptance) => {
    const w = await open();
    const ref = sha256(REFERENCE);
    await agent(w.urls).call('POST', '/v1/ciphertext', REFERENCE);
    const victim = await offer(w, ref, 'public');
    const { buyer, seller } = await parties(w.urls);
    await poison(w, buyer, seller, acceptance);
    expect((await settle(victim)).escrowState).toBe('Released');
    expect.soft(await deletionOf(w.urls[0]!, victim.id), w.errors.join('\n')).not.toBeNull();
    expect.soft(((await (await fetch(`${w.urls[0]}/v1/commitments/${victim.id}/terms`)).json()) as J).deliverable).toBeUndefined();
    expect((await fetch(`${w.urls[0]}/v1/ciphertext/${ref}`)).status).toBe(404);
  }, 60_000);

  it('in the sim world, every deal that ends after it still has its content deleted, with no reference file anywhere', async () => {
    const errors: string[] = [];
    const world = await startSimWorld({ env: {}, onError: (e) => void errors.push(e.message) });
    closers.push(() => world.close());
    const urls = world.info.operators;
    const [primary, fallback, appeal] = world.info.adjudicators.map((a) => a.address) as [string, string, string];
    const w = { clubId: world.info.clubId, adjudicators: { primary, fallback, appeal } };
    const { buyer, seller } = await parties(urls);
    const bad = await poison(w, buyer, seller, POISON[0]![1], { offerExpiresInSec: 60, fundWithinSec: 120, deliverWithinSec: 600 });
    const honest = await seller.offerPrivate({ ...given(w, buyer), acceptance: { deterministicChecks: checksOf(urls, null), rubric: { criteria: [], passThreshold: 0 } }, timing: { offerExpiresInSec: 10_000, fundWithinSec: 11_000, deliverWithinSec: 12_000 } } as J);
    await buyer.waitFor(honest.id, ['AcceptedByAdjudicator']);
    world.advance(700);
    expect((await seller.call('POST', `/v1/commitments/${bad}/triggers/expire-offer`, {})).escrowState).toBe('Expired');
    await buyer.agreeAndFund(honest.terms, 40_000_000n);
    await seller.deliver(honest.terms, REFERENCE);
    expect((await buyer.waitFor(honest.id, ['Released', 'Refunded'])).escrowState).toBe('Released');
    expect.soft(await deletionOf(urls[0]!, honest.id), errors.join('\n')).not.toBeNull();
    expect(await deletionOf(urls[0]!, bad, 1_000)).not.toBeNull();
  }, 60_000);
});

describe('attack.deletion-record-names-sealed-reference: the public deletion record of a private deal', () => {
  it('does not hand a stranger the hash that opens the same file in the parties\' next private deal', async () => {
    const w = await open();
    const ref = sha256(REFERENCE);
    const uploader = agent(w.urls);
    await uploader.call('POST', '/v1/ciphertext', REFERENCE);
    const first = await offer(w, ref, 'private');
    expect((await settle(first)).escrowState).toBe('Released');
    const record = await deletionOf(w.urls[0]!, first.id);
    expect(record).not.toBeNull();

    await uploader.call('POST', '/v1/ciphertext', REFERENCE);
    await offer(w, ref, 'private');
    const read: string[] = [];
    for (const { sha256: h } of record!.items) read.push(await (await fetch(`${w.urls[0]}/v1/ciphertext/${h}`)).text());
    expect(leaks(read, ['refcanary7q'])).toEqual([]);
  }, 60_000);
});

describe('attack.sealed-bytes-after-final: an adjudicator key opens the sealed terms, so the ciphertext and its envelopes must go', () => {
  it('no stored row, operator or chain object holds either part of the sealed terms after the final state', async () => {
    const w = await open();
    const d = await offer(w, null, 'private');
    const parts = Object.values(d.sealed.privateTerms as Record<string, J>);
    const bytes = parts.flatMap((p) => [p.ciphertext as string, ...p.envelopes.map((e: J) => e.ciphertext as string)]);
    const rows = async () => [...(await w.storage.list({ prefix: '' })).entries()];
    expect(leaks(await rows(), bytes).length).toBeGreaterThan(0);
    expect((await settle(d)).escrowState).toBe('Released');
    expect(await deletionOf(w.urls[0]!, d.id)).not.toBeNull();
    await new Promise((r) => setTimeout(r, 500));
    expect(leaks(await rows(), bytes)).toEqual([]);
    expect(leaks(w.world, bytes)).toEqual([]);
  }, 60_000);
});

describe('attack.sealed-reference-hash-in-notice: the store stalls once while the primary reads a file the sealed terms name', () => {
  it('the public state of the private offer does not name the hash, so a stranger cannot read the file', async () => {
    const ref = sha256(REFERENCE);
    let stalled = false;
    class SlowStorage extends MemoryStorage {
      override get<T = unknown>(key: string): Promise<T | undefined> {
        return stalled && key === `ct:${ref}` ? new Promise(() => undefined) : super.get<T>(key);
      }
    }
    const w = await open(new SlowStorage());
    await agent(w.urls).call('POST', '/v1/ciphertext', REFERENCE);
    const { buyer, seller } = await parties(w.urls);
    stalled = true;
    const { id } = await seller.offerPrivate({ ...given(w, buyer), acceptance: { deterministicChecks: checksOf(w.urls, ref), rubric: { criteria: [], passThreshold: 0 } } });
    let notices: string[] = [];
    for (const end = Date.now() + 40_000; Date.now() < end && notices.length === 0; await new Promise((r) => setTimeout(r, 200))) notices = (((await (await fetch(`${w.urls[0]}/v1/commitments/${id}`)).json()) as J).notices ?? []) as string[];
    expect(notices).toHaveLength(1);
    stalled = false;
    const named = [...notices[0]!.matchAll(/sha256:[0-9a-f]{64}/g)].map((m) => m[0]);
    const read = await Promise.all(named.map(async (h) => (await fetch(`${w.urls[0]}/v1/ciphertext/${h}`)).text()));
    expect.soft(named).toEqual([]);
    expect(leaks(read, ['refcanary7q'])).toEqual([]);
  }, 90_000);
});
