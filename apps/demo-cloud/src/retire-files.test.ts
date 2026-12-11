import nacl from 'tweetnacl';
import { generatePrivateKey } from 'viem/accounts';
import { afterEach, describe, expect, it } from 'vitest';
import { Agent } from '../../../examples/agent.ts';
import { serveTwoOrigins } from '../../../examples/two-origins.ts';
import { holdbackDomain, verifyMessage, type DeletionRecord, type Hex32, type Judgment, type Sha256 } from '@holdback/core';
import { sha256 } from '@holdback/core/crypto';
import { SIM_CHAIN_ID } from '@holdback/settlement/sim';
import { MemoryStorage, PublicWorld } from './index.js';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const closers: Array<() => Promise<void>> = [];
afterEach(async () => void (await Promise.all(closers.splice(0).map((c) => c()))));

const REFERENCE = new TextEncoder().encode('customer_id,email\n1,refcanary7q@example.com\n2,b@example.com\n');
const WORK = new TextEncoder().encode('customer_id,email\n1,refcanary7q@example.com\n2,b@example.com\n');

async function open(storage: MemoryStorage) {
  const world = await PublicWorld.open({ storage, env: {}, minWindowSec: 2 });
  const { urls, close } = await serveTwoOrigins(world, { tickMs: 100, keepContentLength: true });
  closers.push(close);
  return { world, urls };
}

const agent = (urls: string[]) => new Agent(urls, generatePrivateKey(), nacl.randomBytes(32));

async function offer(urls: string[], reference: Sha256 | null, level: 'public' | 'private' = 'public') {
  const index = ((await (await fetch(`${urls[0]}/`)).json()) as J).demo;
  const [buyer, seller] = [agent(urls), agent(urls)];
  for (const a of [buyer, seller]) await a.call('POST', '/v1/faucet', { address: a.address });
  const [primary, fallback, appeal] = index.adjudicators.map((a: J) => a.address);
  const given = {
    clubId: index.clubId,
    buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
    adjudicators: { primary, fallback, appeal },
    price: { token: 'tUSD', amount: '30000000' },
    deliverable: { kind: 'dataset', description: 'the customer list', format: 'text/csv' },
    timing: { judgeWithinSec: 2, fallbackWithinSec: 2, appealWindowSec: 0, appealDecideSec: 2 },
  };
  const checks = [reference ? { id: 'ref', type: 'reference_row_match_min', required: true, reference: { uri: `${urls[0]}/v1/ciphertext/${reference}`, sha256: reference }, keyColumn: 'customer_id', minBps: 9500 } : { id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] }];
  const o = level === 'public' ? await seller.offer({ disclosure: 'public', ...given, template: 'checks-only', seller: seller.address, checks }) : await seller.offerPrivate({ ...given, acceptance: { deterministicChecks: checks, rubric: { criteria: [], passThreshold: 0 } } });
  await buyer.waitFor(o.id, ['AcceptedByAdjudicator']);
  return { id: o.id as Hex32, terms: o.terms, buyer, seller };
}

async function settle(d: Awaited<ReturnType<typeof offer>>) {
  await d.buyer.agreeAndFund(d.terms, 40_000_000n);
  await d.seller.deliver(d.terms, WORK);
  return d.buyer.waitFor(d.id, ['Released', 'Refunded']);
}

async function deletionOf(urls: string[], id: Hex32): Promise<DeletionRecord> {
  for (const end = Date.now() + 10_000; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    const r = await fetch(`${urls[0]}/v1/commitments/${id}/deletion`);
    if (r.status === 200) return (await r.json()) as DeletionRecord;
  }
  throw new Error(`no deletion record for ${id}`);
}

const stored = async (urls: string[], id: Sha256) => (await fetch(`${urls[0]}/v1/ciphertext/${id}`)).status;

describe('neutrality.reference-shared-by-open-deal (ADR-0058 amendment, T-669)', () => {
  it('a reference file two deals name stays while one is open; that deal still settles on it; the last deal to close deletes it and lists it', async () => {
    const storage = new MemoryStorage();
    const { urls, world } = await open(storage);
    const uploader = agent(urls);
    await uploader.call('POST', '/v1/faucet', { address: uploader.address });
    const ref = sha256(REFERENCE);
    expect(JSON.stringify(await uploader.call('POST', '/v1/ciphertext', REFERENCE))).toContain(ref);

    const first = await offer(urls, ref);
    const second = await offer(urls, ref);
    expect((await settle(first)).escrowState).toBe('Released');
    const early = await deletionOf(urls, first.id);
    expect(early.items.map((i) => i.kind)).not.toContain('reference_file');
    expect(await stored(urls, ref)).toBe(200);
    expect(await storage.get(`rfp:${ref}`)).toBe(true);

    expect((await settle(second)).escrowState).toBe('Released');
    const judged = (await second.buyer.call('GET', `/v1/commitments/${second.id}/judgment`)) as Judgment;
    expect(judged.deterministic.find((c) => c.checkId === 'ref')).toMatchObject({ passed: true });
    const last = await deletionOf(urls, second.id);
    expect(last.items).toContainEqual({ kind: 'reference_file', sha256: ref });
    expect(await verifyMessage(holdbackDomain(SIM_CHAIN_ID), last, last.operator)).toBe(true);
    expect(await stored(urls, ref)).toBe(404);
    expect(await storage.get(`ct:${ref}`)).toBeUndefined();
    expect(await storage.get(`rfp:${ref}`)).toBeUndefined();
    expect(world.broken).toBe(false);
  }, 60_000);

  it('a reference only one deal names is deleted at its final state, and a re-upload serves a later deal', async () => {
    const storage = new MemoryStorage();
    const { urls } = await open(storage);
    const ref = sha256(REFERENCE);
    const uploader = agent(urls);
    await uploader.call('POST', '/v1/faucet', { address: uploader.address });
    await uploader.call('POST', '/v1/ciphertext', REFERENCE);
    const only = await offer(urls, ref);
    await settle(only);
    expect((await deletionOf(urls, only.id)).items).toContainEqual({ kind: 'reference_file', sha256: ref });
    expect(await stored(urls, ref)).toBe(404);
    await uploader.call('POST', '/v1/ciphertext', REFERENCE);
    const later = await offer(urls, ref);
    expect((await settle(later)).escrowState).toBe('Released');
  }, 60_000);

  it('a private deal: the file its sealed terms name goes at its final state and no public record names it, and an open private deal that names no file holds none (crow#1205)', async () => {
    const storage = new MemoryStorage();
    const { urls } = await open(storage);
    const ref = sha256(REFERENCE);
    const uploader = agent(urls);
    await uploader.call('POST', '/v1/ciphertext', REFERENCE);
    const naming = await offer(urls, ref, 'private');
    const twin = await offer(urls, ref, 'private');
    await offer(urls, null, 'private');
    expect((await settle(naming)).escrowState).toBe('Released');
    expect((await deletionOf(urls, naming.id)).items.map((i) => i.kind)).not.toContain('reference_file');
    expect(await stored(urls, ref)).toBe(200);
    expect((await settle(twin)).escrowState).toBe('Released');
    expect((await deletionOf(urls, twin.id)).items.map((i) => i.kind)).not.toContain('reference_file');
    for (const end = Date.now() + 5_000; Date.now() < end && (await stored(urls, ref)) !== 404; ) await new Promise((r) => setTimeout(r, 100));
    expect(await stored(urls, ref)).toBe(404);
  }, 60_000);
});
