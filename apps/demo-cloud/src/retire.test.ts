import nacl from 'tweetnacl';
import { generatePrivateKey } from 'viem/accounts';
import { afterEach, describe, expect, it } from 'vitest';
import { Agent } from '../../../examples/agent.ts';
import { serveTwoOrigins } from '../../../examples/two-origins.ts';
import { canonicalJson, holdbackDomain, openJudgmentNotes, parseDeletion, verifyMessage, withNotes, type DeletionRecord, type Hex32, type Judgment } from '@holdback/core';
import { SIM_CHAIN_ID } from '@holdback/settlement/sim';
import { MemoryStorage, PublicWorld, type PublicWorldOptions } from './index.js';
import { legacyText, outsideReach, redactLegacy } from '@holdback/operator';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const CHECK_CANARY = 'colcanary2b8x';
const WORK_CANARY = 'workcanary5d1k4m';
const TERMS_CANARY = 'termscanary7q3v';

class ScanStorage extends MemoryStorage {
  readonly firstWithTerms = new Map<string, unknown>();
  failPendingWrites = 0;

  override async put(entries: Record<string, unknown>): Promise<void> {
    if (this.failPendingWrites > 0 && Object.keys(entries).some((k) => k.startsWith('dlp:'))) {
      this.failPendingWrites--;
      throw new Error('storage unavailable');
    }
    for (const [k, v] of Object.entries(entries)) if (k.startsWith('j:') && !this.firstWithTerms.has(k) && JSON.stringify(v).includes(TERMS_CANARY)) this.firstWithTerms.set(k, structuredClone(v));
    return super.put(entries);
  }

  async scan(needle: string): Promise<string[]> {
    const hits: string[] = [];
    for (const [k, v] of await this.list<unknown>({ prefix: '' })) if (JSON.stringify(v, (_k, x) => (x instanceof Uint8Array ? Buffer.from(x).toString('latin1') : x)).includes(needle)) hits.push(k);
    return hits;
  }
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => void (await Promise.all(closers.splice(0).map((c) => c()))));

async function open(storage: ScanStorage, options: Partial<PublicWorldOptions> = {}) {
  const lines: Array<Record<string, unknown>> = [];
  const world = await PublicWorld.open({ storage, env: {}, minWindowSec: 2, telemetryLog: (_l, line) => void lines.push(line), ...options });
  const { urls, close } = await serveTwoOrigins(world, { tickMs: 100, keepContentLength: true });
  closers.push(close);
  return { world, urls, lines, close };
}

const agent = (urls: string[]) => new Agent(urls, generatePrivateKey(), nacl.randomBytes(32));

async function deal(urls: string[], o: { rubric?: boolean; sellerKey?: boolean; appealWindowSec?: number; until?: string[]; description?: string } = {}) {
  const index = ((await (await fetch(`${urls[0]}/`)).json()) as J).demo;
  const [buyer, seller] = [agent(urls), agent(urls)];
  for (const a of [buyer, seller]) await a.call('POST', '/v1/faucet', { address: a.address });
  const [primary, fallback, appeal] = index.adjudicators.map((a: J) => a.address);
  const offer = await seller.offer({
    template: o.rubric ? 'default' : 'checks-only',
    clubId: index.clubId,
    seller: seller.address,
    buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
    adjudicators: { primary, fallback, appeal },
    price: { token: 'tUSD', amount: '30000000' },
    deliverable: { kind: 'dataset', description: o.description ?? 'the customer list', format: 'text/csv', ...(o.sellerKey ? { sellerEncryptionPublicKey: seller.encryptionPublicKey } : {}) },
    checks: [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: o.rubric ? ['customer_id', CHECK_CANARY] : ['customer_id', 'email'] }, ...(o.rubric ? [{ id: 'rows', type: 'row_count_range', required: true, min: 1, max: 5 }] : [])],
    ...(o.rubric ? { rubric: { passThreshold: 300, criteria: [{ id: 'fits', description: 'Fits.', weight: 1, anchors: { '0': 'No', '2': 'Partly', '4': 'Yes' } }] } } : {}),
    timing: { judgeWithinSec: 2, fallbackWithinSec: 2, appealWindowSec: o.appealWindowSec ?? 0, appealDecideSec: 2 },
  });
  await buyer.waitFor(offer.id, ['AcceptedByAdjudicator']);
  await buyer.agreeAndFund(offer.terms, 40_000_000n);
  const work = o.until ? 'customer_id,email\n1,a@example.com\n' : `customer_id,${CHECK_CANARY}\n1,${WORK_CANARY}\n`;
  await seller.deliver(offer.terms, new TextEncoder().encode(work));
  const state = await buyer.waitFor(offer.id, o.until ?? ['Released', 'Refunded']);
  return { id: offer.id as Hex32, state, buyer, seller };
}

async function deletionOf(urls: string[], id: Hex32): Promise<DeletionRecord> {
  for (const end = Date.now() + 10_000; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    const r = await fetch(`${urls[0]}/v1/commitments/${id}/deletion`);
    if (r.status === 200) return (await r.json()) as DeletionRecord;
  }
  throw new Error(`no deletion record for ${id}`);
}

async function eachOperatorsOwn(urls: string[], id: Hex32): Promise<DeletionRecord[]> {
  return Promise.all(urls.map(async (u) => {
    const signer = ((await (await fetch(`${u}/v1/status`)).json()) as J).receiptSigner as string;
    const record = (await (await fetch(`${u}/v1/commitments/${id}/deletion`)).json()) as DeletionRecord;
    expect(parseDeletion(record).ok).toBe(true);
    expect(record.operator.toLowerCase()).toBe(signer.toLowerCase());
    expect(await verifyMessage(holdbackDomain(SIM_CHAIN_ID), record, signer as DeletionRecord['operator'])).toBe(true);
    return record;
  }));
}

describe('the rails keep no readable deal content once a deal settles (ADR-0058, T-667)', () => {
  it('a refunded checks-only deal: the public record has no check detail, the buyer opens it, and a signed deletion record names what the rails deleted', async () => {
    const storage = new ScanStorage();
    const { urls, lines, world } = await open(storage);
    const r = await deal(urls);
    expect(r.state.escrowState).toBe('Refunded');
    const published = (await r.buyer.call('GET', `/v1/commitments/${r.id}/judgment`)) as Judgment;
    expect(canonicalJson(published)).not.toContain(CHECK_CANARY);
    expect(published.deterministic.find((c) => c.checkId === 'cols')).toEqual({ checkId: 'cols', required: true, passed: false });
    const notes = await openJudgmentNotes(published, r.buyer.address, r.buyer.encryptionSecretKey);
    expect(withNotes(published, notes!).deterministic.find((c) => c.checkId === 'cols')?.detail).toContain(CHECK_CANARY);
    await expect(openJudgmentNotes(published, r.seller.address, r.seller.encryptionSecretKey)).rejects.toThrow();

    const record = await deletionOf(urls, r.id);
    expect(record).toMatchObject({ type: 'Deletion', commitmentId: r.id, finalState: 'Refunded', outsideReach: [] });
    expect(await verifyMessage(holdbackDomain(SIM_CHAIN_ID), record, record.operator)).toBe(true);
    expect(await verifyMessage(holdbackDomain(SIM_CHAIN_ID), { ...record, deletedAt: '2030-01-01T00:00:00Z' }, record.operator)).toBe(false);
    expect(new Set(record.items.map((i) => i.kind))).toEqual(new Set(['adjudicator_copy', 'deal_key', 'terms_body']));
    expect(world.chain.terms!(r.id)).toMatchObject({ prunedTerms: expect.any(Object) });
    expect(world.chain.terms!(r.id)).not.toHaveProperty('acceptance');
    expect(record.finalEvent).toEqual({ seq: expect.any(Number), hash: expect.stringMatching(/^0x[0-9a-f]{64}$/) });
    const [own1, own2] = await eachOperatorsOwn(urls, r.id);
    expect(own1).toEqual(record);
    expect(own2!.operator).not.toBe(own1!.operator);
    const { operator: _o1, signature: _s1, ...body1 } = own1!; // eslint-disable-line @typescript-eslint/no-unused-vars
    const { operator: _o2, signature: _s2, ...body2 } = own2!; // eslint-disable-line @typescript-eslint/no-unused-vars
    expect(body2).toEqual(body1);

    expect(await storage.list({ prefix: `jd:` }).then((m) => [...m.keys()].filter((k) => k.includes(r.id)))).toEqual([]);
    expect(await storage.scan(CHECK_CANARY)).toEqual([]);
    expect(await storage.scan(WORK_CANARY)).toEqual([]);
    const state = (await r.buyer.call('GET', `/v1/commitments/${r.id}`)) as J;
    expect(state.notices.join(' ')).toContain(`/v1/commitments/${r.id}/deletion`);
    await world.flushTelemetry();
    expect(JSON.stringify(lines)).not.toContain(CHECK_CANARY);
    expect(JSON.stringify(lines)).not.toContain(r.id);
    expect(world.broken).toBe(false);
  }, 60_000);

  it("crow#1049: the stored SimChain journal keeps no terms body after the final state, and a reopened world replays it to the same state", async () => {
    const storage = new ScanStorage();
    const first = await open(storage);
    const r = await deal(first.urls, { description: `the customer list ${TERMS_CANARY}` });
    const fullOffer = Object.fromEntries(storage.firstWithTerms);
    expect(Object.keys(fullOffer), 'the offer entry held the terms body when first stored').toHaveLength(1);
    const record = await deletionOf(first.urls, r.id);
    expect(record.items.map((i) => i.kind)).toContain('terms_body');
    for (const end = Date.now() + 5_000; Date.now() < end && (await storage.scan(TERMS_CANARY)).length > 0; ) await new Promise((res) => setTimeout(res, 50));
    expect(await storage.scan(TERMS_CANARY)).toEqual([]);
    const log = first.world.chain.log();
    await first.close();
    const again = await open(storage);
    expect(again.world.chain.log().slice(0, log.length)).toEqual(log);
    expect(((await (await fetch(`${again.urls[0]}/v1/commitments/${r.id}`)).json()) as J).escrowState).toBe(r.state.escrowState);
    expect(again.world.chain.terms!(r.id)).toMatchObject({ prunedTerms: expect.any(Object) });
    expect(await storage.scan(TERMS_CANARY)).toEqual([]);
    expect(again.world.broken).toBe(false);

    await again.close();
    const prunes = [...(await storage.list<J>({ prefix: 'j:' }))].filter(([, e]) => e.op === 'prune' && e.commitmentId === r.id).map(([k]) => k);
    await storage.put({ ...fullOffer, ...Object.fromEntries(prunes.map((k) => [k, { op: 'advance', seconds: 0 }])) });
    expect(await storage.scan(TERMS_CANARY)).not.toEqual([]);
    const crashed = await open(storage);
    for (const end = Date.now() + 5_000; Date.now() < end && (await storage.scan(TERMS_CANARY)).length > 0; ) await new Promise((res) => setTimeout(res, 50));
    expect(await storage.scan(TERMS_CANARY), 'a crash between the deletion record and the journal write is finished on reopen').toEqual([]);
    expect(crashed.world.chain.terms!(r.id)).toMatchObject({ prunedTerms: expect.any(Object) });
    expect((await (await fetch(`${crashed.urls[0]}/v1/commitments/${r.id}/deletion`)).json()) as J).toEqual(record);
  }, 60_000);

  it('a rubric deal whose seller names a key: both parties open the judges\' text, and a reopened world serves the same record and deletes nothing twice, and signs a copy for each operator of a record kept from before', async () => {
    const storage = new ScanStorage();
    const first = await open(storage);
    const r = await deal(first.urls, { rubric: true, sellerKey: true });
    const published = (await r.buyer.call('GET', `/v1/commitments/${r.id}/judgment`)) as Judgment;
    expect(published.panel.ran).toBe(true);
    expect(published.notes!.envelopes.map((e) => e.recipient.toLowerCase()).sort()).toEqual([r.buyer.address, r.seller.address].map((a) => a.toLowerCase()).sort());
    const [b, s] = [await openJudgmentNotes(published, r.buyer.address, r.buyer.encryptionSecretKey), await openJudgmentNotes(published, r.seller.address, r.seller.encryptionSecretKey)];
    expect(s).toEqual(b);
    expect(b!.deterministic).toEqual([{ index: 1, checkId: 'rows', detail: '1 rows' }]);
    const record = await deletionOf(first.urls, r.id);
    const own = await eachOperatorsOwn(first.urls, r.id);
    await first.close();
    await storage.delete([...(await storage.list({ prefix: 'dlo:' })).keys()]);
    const again = await open(storage);
    expect((await (await fetch(`${again.urls[0]}/v1/commitments/${r.id}/deletion`)).json()) as J).toEqual(record);
    expect(await eachOperatorsOwn(again.urls, r.id)).toEqual(own);
    await new Promise((res) => setTimeout(res, 500));
    expect((await (await fetch(`${again.urls[0]}/v1/commitments/${r.id}/deletion`)).json()) as J).toEqual(record);
  }, 60_000);

  it('a record written before this change is redacted at the final state when the world reopens, keeping its hash and signature', async () => {
    const storage = new ScanStorage();
    const first = await open(storage);
    const r = await deal(first.urls);
    const sealed = (await r.buyer.call('GET', `/v1/commitments/${r.id}/judgment`)) as Judgment;
    await deletionOf(first.urls, r.id);
    await first.close();
    const notes = (await openJudgmentNotes(sealed, r.buyer.address, r.buyer.encryptionSecretKey))!;
    const { notes: _n, ...legacy } = withNotes(sealed, notes); // eslint-disable-line @typescript-eslint/no-unused-vars
    await storage.put({ [`jr:${r.id}`]: legacy, [`jrr:${r.id}:primary:1`]: legacy });
    await storage.delete([`dl:${r.id}`]);
    expect(await storage.scan(CHECK_CANARY)).not.toEqual([]);
    const again = await open(storage);
    const record = await deletionOf(again.urls, r.id);
    expect(record.items.map((i) => i.kind)).toContain('judge_text');
    expect(await storage.scan(CHECK_CANARY)).toEqual([]);
    const served = (await (await fetch(`${again.urls[0]}/v1/commitments/${r.id}/judgment`)).json()) as Judgment;
    expect(served).toMatchObject({ recordHash: sealed.recordHash, signature: sealed.signature, redacted: { kinds: ['judge_text'] } });
    expect(served.deterministic.every((c) => c.detail === undefined)).toBe(true);
  }, 60_000);
});

describe('neutrality.deletion-waits-for-final (ADR-0058)', () => {
  it('on SimChain\'s full protocol a Released deal keeps everything while a party may still appeal, then the rails delete, and the payout stands', async () => {
    const storage = new ScanStorage();
    const { urls } = await open(storage, { simProfile: 'full' });
    const r = await deal(urls, { appealWindowSec: 6, until: ['Released'] });
    const id = r.id;
    const view = (await r.buyer.call('GET', `/v1/commitments/${id}`)) as J;
    expect(view.finalAt).toBeNull();
    expect((await fetch(`${urls[0]}/v1/commitments/${id}/deletion`)).status).toBe(404);
    expect([...(await storage.list({ prefix: 'jd:' })).keys()].some((k) => k.includes(id))).toBe(true);
    const record = await deletionOf(urls, id);
    const after = (await r.buyer.call('GET', `/v1/commitments/${id}`)) as J;
    expect(after.escrowState).toBe('Released');
    expect(Date.parse(record.deletedAt)).toBeGreaterThanOrEqual(Date.parse(after.finalAt));
    expect(record.finalAt).toBe(after.finalAt);
    expect([...(await storage.list({ prefix: 'jd:' })).keys()].some((k) => k.includes(id))).toBe(false);
  }, 60_000);

  it('crow#1077: a first pending-record write that fails leaves the terms body in place, so the record written on reopen still lists terms_body', async () => {
    const storage = new ScanStorage();
    storage.failPendingWrites = 1;
    const errors: Error[] = [];
    const first = await open(storage, { onError: (e) => void errors.push(e) });
    const r = await deal(first.urls, { description: `the customer list ${TERMS_CANARY}` });
    for (const end = Date.now() + 10_000; Date.now() < end && storage.failPendingWrites > 0; ) await new Promise((res) => setTimeout(res, 50));
    expect(storage.failPendingWrites, 'the pending record write failed once').toBe(0);
    expect(errors.map((e) => e.message).join(' ')).toContain(`deletion of ${r.id}`);
    expect((await fetch(`${first.urls[0]}/v1/commitments/${r.id}/deletion`)).status).toBe(404);
    await first.close();
    const again = await open(storage);
    const record = await deletionOf(again.urls, r.id);
    expect(record.items.filter((i) => i.kind === 'terms_body')).toHaveLength(1);
    for (const end = Date.now() + 5_000; Date.now() < end && (await storage.scan(TERMS_CANARY)).length > 0; ) await new Promise((res) => setTimeout(res, 50));
    expect(await storage.scan(TERMS_CANARY)).toEqual([]);
  }, 60_000);

  it('a deletion cut short is finished when the world reopens, and keeps the hashes the first run found', async () => {
    const storage = new ScanStorage();
    const first = await open(storage);
    const r = await deal(first.urls);
    const record = await deletionOf(first.urls, r.id);
    await first.close();
    const lost = { kind: 'adjudicator_copy', sha256: `sha256:${'ab'.repeat(32)}` };
    const { signature: _s, ...unsigned } = record; // eslint-disable-line @typescript-eslint/no-unused-vars
    await storage.put({ [`dlp:${r.id}`]: { ...unsigned, items: [...record.items, lost] } });
    await storage.delete([`dl:${r.id}`]);
    const again = await open(storage);
    const redone = await deletionOf(again.urls, r.id);
    expect(redone.items).toContainEqual(lost);
    expect(await storage.list({ prefix: 'dlp:' }).then((m) => m.size)).toBe(0);
  }, 60_000);
});

describe('the helpers', () => {
  const base = { commitmentId: `0x${'11'.repeat(32)}`, attempt: 1, deliveryHash: `0x${'22'.repeat(32)}`, adjudicator: `0x${'ad'.repeat(20)}`, role: 'primary', intake: { plaintextHashVerified: true, mime: 'text/csv', bytes: 1, normalized: true }, screen: { flagged: false, signals: [] }, aggregate: { decision: 'reject', reasons: ['x'] }, recordHash: `0x${'33'.repeat(32)}`, decidedAt: '2026-12-03T00:00:00Z', signature: `0x${'44'.repeat(65)}` } as const;
  const member = (model: string, status: string) => ({ judgeId: model, provider: 'p', family: 'f', model, promptTemplateHash: base.recordHash, inputHash: base.recordHash, rubricHash: base.recordHash, status });
  it('names a legacy record\'s text, redacts nothing in a sealed one, and lists only real models that ran', () => {
    const legacy = { ...base, deterministic: [{ checkId: 'c', required: true, passed: false, detail: 'd' }], panel: { ran: false, policyId: 'p', policyHash: base.recordHash, seedSource: 'commit-reveal', members: [] } } as unknown as Judgment;
    expect(legacyText(legacy)).not.toBeNull();
    expect(redactLegacy(legacy, '2026-12-03T00:00:01Z')!.deterministic).toEqual([{ checkId: 'c', required: true, passed: false }]);
    expect(redactLegacy({ ...legacy, deterministic: [{ checkId: 'c', required: true, passed: false }] }, '2026-12-03T00:00:01Z')).toBeNull();
    const ran = { ...legacy, panel: { ...legacy.panel, ran: true, members: [member('placeholder-a', 'ok'), member('claude-x', 'ok'), member('claude-x', 'abstain'), member('gem', 'recorded')] } } as unknown as Judgment;
    expect(outsideReach([ran])).toEqual([{ provider: 'p', family: 'f', model: 'claude-x' }]);
  });
});
