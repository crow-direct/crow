import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryStorage, PublicWorld } from '@holdback/demo-cloud';
import nacl from 'tweetnacl';
import type { Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { wordsIn } from './answers.ts';
import { Agent } from './agent.ts';
import { makeKeys, type BuyerSigner } from './buyer-signer.ts';
import { dealRecord, tokenFor } from './deal-record.ts';
import { everyRead, leaks, scanAsStranger } from './private-kit.ts';
import { startRecordSeller } from './record-seller.ts';
import { config as shipped, startSellerAdapter, type RunningAdapter, type SellerAdapterConfig } from './seller-adapter.ts';
import { termsKeyOf } from './seller-adapter-core.ts';
import { startStubSellerApi, type StubSellerApi } from './seller-adapter-stub.ts';
import { serveTwoOrigins, type TwoOrigins } from './two-origins.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const SAMPLE = JSON.parse(readFileSync(new URL('../fixtures/data/audit-report/report.json', import.meta.url), 'utf8'));
const SCOPE = { commit: SAMPLE.commit as string, files: SAMPLE.filesReviewed as string[], lines: 3000 };
const MARKERS = [SCOPE.commit, ...SCOPE.files];

let demo: TwoOrigins;
let stub: StubSellerApi;
let clubId: string;
let primary: string;
let slate: { primary: string; fallback: string; appeal: string };
const dirs: string[] = [];
const folder = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};
const closers: Array<() => Promise<unknown>> = [];

beforeAll(async () => {
  const world = await PublicWorld.open({ storage: new MemoryStorage(), env: {}, faucetPerClient: 100 });
  demo = await serveTwoOrigins(world, { tickMs: 100 });
  const d = (await (await fetch(`${demo.urls[0]}/.well-known/holdback.json`)).json()) as J;
  clubId = d.demo.clubId;
  const [p, f, a] = d.demo.adjudicators.map((x: J) => x.address);
  slate = { primary: p, fallback: f, appeal: a };
  primary = p;
  stub = await startStubSellerApi({ port: 0 });
}, 60_000);
afterEach(async () => void (await Promise.all(closers.splice(0).map((c) => c()))));
afterAll(async () => {
  await stub.close();
  await demo.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function seller(over: Partial<SellerAdapterConfig> = {}): Promise<{ running: RunningAdapter; key: Hex }> {
  const key = generatePrivateKey();
  const running = await startSellerAdapter({ ...shipped, port: 0, sellerApi: stub.api, journal: join(folder('private-'), 'journal.json'), pollMs: 50, log: () => {}, ...over }, { HOLDBACK_KEY: key, HOLDBACK_OPERATORS: demo.urls.join(',') });
  closers.push(() => running.close());
  return { running, key };
}
const buyer = (expectDisclosure?: string): Promise<BuyerSigner> => makeKeys(folder('private-buyer-'), { operators: [...demo.urls], log: () => {}, ...(expectDisclosure ? { expect: { disclosure: expectDisclosure } } : {}) });

async function buy(b: BuyerSigner, running: RunningAdapter) {
  const q = await b.quote(`${running.url}/quote`, SCOPE);
  const offer = await b.readOffer(q.commitmentId);
  await b.checkOffer(q.commitmentId, offer);
  await b.testFunds(offer.fees.total.amount);
  await b.agreeAndFund(q.commitmentId);
  return { id: q.commitmentId, offer, done: await b.openDelivery(q.commitmentId) };
}
const run = (file: string, args: string[], env: Record<string, string>) =>
  new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL(file, import.meta.url)), ...args], { env: { PATH: process.env['PATH'], HOLDBACK_OPERATORS: demo.urls.join(','), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    child.on('exit', (code) => resolve({ code, out, err }));
  });

const funded = async (): Promise<Agent> => {
  const s = new Agent([...demo.urls], generatePrivateKey(), nacl.randomBytes(32));
  await s.call('POST', '/v1/faucet', { address: s.address });
  return s;
};
const offersOf = async (s: Agent): Promise<J[]> => (await s.call('GET', `/v1/commitments?party=${s.address}`)).items;
const givenBy = (s: Agent, checks: J[]): J => ({ template: 'checks-only', clubId, seller: s.address, buyer: { address: s.address, encryptionPublicKey: s.encryptionPublicKey }, adjudicators: slate, price: { token: 'tUSD', amount: '1000000' }, deliverable: { kind: 'dataset', description: 'x', format: 'text/csv' }, checks });

describe('the seller adapter and the buyer tool close a private deal (crow#1205)', () => {
  it.each(['standing', 'per-deal'] as const)('a %s selling key: quote to work, the buyer reads every term, a stranger reads none, and both records check', async (signingKey) => {
    const { running, key } = await seller({ signingKey });
    const b = await buyer('private');
    const { id, offer, done } = await buy(b, running);
    expect(offer.disclosure.level).toBe('private');
    expect(offer.deliverable.description).toContain(SCOPE.commit);
    expect(Object.keys(offer.deliverable).sort()).toEqual(['description', 'format', 'kind']);
    expect(done.outcome).toBe('Released');
    expect(done.work).toContain(SCOPE.commit);
    const reads = everyRead({ commitmentId: id, buyer: b.address, seller: offer.seller, adjudicator: primary, clubId });
    expect((await scanAsStranger(demo.urls, reads, MARKERS)).found).toEqual({});

    const mine = await b.record();
    expect(mine.checks.filter((c) => c.ok === false)).toEqual([]);
    expect(mine.disagreements).toEqual([]);
    expect(mine.checks.find((c) => c.check === 'commitment ID')?.ok).toBe(true);
    expect(mine.checks.find((c) => c.check === 'judgment recordHash')?.ok).toBe(true);
    expect(mine.checks.find((c) => c.check === 'judgment notes')?.ok ?? null).not.toBe(false);

    const signing = signingKey === 'standing' ? key : undefined;
    if (signing) {
      const theirs = await dealRecord(id, { operators: [...demo.urls], party: 'seller', encryptionSecretKey: Buffer.from(termsKeyOf(key)).toString('base64url'), readToken: tokenFor(signing, id) });
      expect(theirs.checks.filter((c) => c.ok === false)).toEqual([]);
      const cli = await run('./deal-record.ts', [id, '--as', 'seller'], { HOLDBACK_KEY: signing });
      expect([cli.code, JSON.parse(cli.out).terms.commitmentId], cli.err).toEqual([0, id]);
    }
    const stranger = await dealRecord(id, { operators: [...demo.urls], party: 'buyer' });
    expect(stranger.checks.filter((c) => c.ok === false)).toEqual([]);
    expect(stranger.checks.find((c) => c.check === 'commitment ID')).toMatchObject({ ok: null, why: expect.stringContaining('private deal') });
    expect(leaks(stranger, MARKERS)).toEqual([]);
  }, 60_000);

  it('a buyer that asks for nothing gets a public offer, as before, so a tool from before this change still buys', async () => {
    const { running } = await seller();
    const r = await fetch(`${running.url}/quote`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ buyer: privateKeyToAccount(generatePrivateKey()).address, buyerEncryptionPublicKey: Buffer.from(nacl.box.keyPair().publicKey).toString('base64url'), scope: SCOPE }) });
    const q = (await r.json()) as J;
    expect(Object.keys(q).sort()).toEqual(['commitmentId', 'expiresAt', 'fees', 'price']);
    expect(((await (await fetch(`${demo.urls[0]}/v1/commitments/${q.commitmentId}/terms`)).json()) as J).disclosure).toEqual({ level: 'public' });
    const { done, offer } = await buy(await makeKeys(folder('private-buyer-'), { operators: [...demo.urls], disclosure: 'public', log: () => {} }), running);
    expect([done.outcome, offer.disclosure.level]).toEqual(['Released', 'public']);
  }, 60_000);

  it('a seller that offers public terms only refuses a quote that asks for private ones, and offers nothing; a buyer that does not insist then buys public', async () => {
    const { running } = await seller({ disclosure: 'public' });
    const b = await buyer('private');
    await expect(b.quote(`${running.url}/quote`, SCOPE)).rejects.toSatisfy((e) => /answered 400$/.test((e as Error).message) && /checked: "this seller offers public terms only, so nothing was offered/.test(wordsIn(e) ?? ''));
    expect(running.deals()).toEqual([]);
    const prefers = await makeKeys(folder('private-buyer-'), { operators: [...demo.urls], disclosure: 'private', log: () => {} });
    expect((await prefers.readOffer((await prefers.quote(`${running.url}/quote`, SCOPE)).commitmentId)).disclosure.level).toBe('public');
    const bad = await fetch(`${running.url}/quote`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ buyer: b.address, buyerEncryptionPublicKey: b.encryptionPublicKey, scope: SCOPE, disclosure: 'secret' }) });
    expect(bad.status).toBe(400);
  });

  it('an agent with no encryption key of its own refuses to seal terms to it', async () => {
    const s = new Agent([...demo.urls], generatePrivateKey(), new Uint8Array(32));
    await s.call('POST', '/v1/faucet', { address: s.address });
    const [p, f, a] = ((await (await fetch(`${demo.urls[0]}/.well-known/holdback.json`)).json()) as J).demo.adjudicators.map((x: J) => x.address);
    await expect(s.offer({ disclosure: 'private', template: 'checks-only', clubId, seller: s.address, buyer: { address: s.address, encryptionPublicKey: s.encryptionPublicKey }, adjudicators: { primary: p, fallback: f, appeal: a }, price: { token: 'tUSD', amount: '1000000' }, deliverable: { kind: 'dataset', description: 'x', format: 'text/csv' }, checks: [] })).rejects.toThrow(/no encryption key of its own/);
  });

  it.each(['offer', 'sealOffer', 'offerSealed', 'offerPrivate'] as const)('%s refuses a private offer whose check has the wrong fields, names the field, and posts nothing', async (method) => {
    const s = await funded();
    const before = await offersOf(s);
    const bad = { id: 'rows', type: 'row_count_range', required: true, columns: ['a'] };
    const { checks: _c, template: _t, ...rest } = givenBy(s, []); // eslint-disable-line @typescript-eslint/no-unused-vars
    const made = method === 'offerPrivate' ? s.offerPrivate({ ...rest, acceptance: { deterministicChecks: [bad], rubric: { criteria: [], passThreshold: 0 } } } as J) : s[method]({ ...givenBy(s, [bad]), disclosure: 'private' });
    await expect(made).rejects.toThrow(/not a valid commitment: \/acceptance\/deterministicChecks\/0 must have the property min\. Nothing is sealed, signed or posted/);
    expect(await offersOf(s)).toEqual(before);
  });

  it('waitFor stops at once on a private offer the primary declined, with the notice the operators serve, and still waits for its expiry', async () => {
    const s = await funded();
    const readers = s.termsReaders.bind(s);
    s.termsReaders = async (terms) => (await readers(terms)).filter((r) => r.address !== slate.appeal.toLowerCase());
    const { id } = await s.offer(givenBy(s, []));
    const from = Date.now();
    await expect(s.waitFor(id, ['AcceptedByAdjudicator'], 60_000)).rejects.toSatisfy((e) => /will not reach AcceptedByAdjudicator, and the operator says why$/.test((e as Error).message) && /The primary adjudicator declined this offer: .+/.test(wordsIn(e) ?? ''));
    expect(Date.now() - from).toBeLessThan(20_000);
    await expect(s.waitFor(id, ['Expired'], 300)).rejects.toSatisfy((e) => /did not reach Expired/.test((e as Error).message) && /The primary adjudicator declined/.test(wordsIn(e) ?? ''));
  }, 60_000);

  it('waitFor keeps waiting on a decline the primary says it reconsiders, and gives the notice if time runs out', async () => {
    const s = await funded();
    const none = `sha256:${'0'.repeat(64)}`;
    const { id } = await s.offer(givenBy(s, [{ id: 'ref', type: 'reference_row_match_min', required: true, reference: { uri: `${demo.urls[0]}/v1/ciphertext/${none}`, sha256: none }, keyColumn: 'a', minBps: 9000 }]));
    await expect(s.waitFor(id, ['AcceptedByAdjudicator'], 3000)).rejects.toSatisfy((e) => /did not reach AcceptedByAdjudicator/.test((e as Error).message) && /The primary adjudicator declined this offer: /.test(wordsIn(e) ?? ''));
  }, 60_000);

  it('the seller adapter refuses a quote whose private terms do not fit the schema, names the field in its own log only, and posts nothing', async () => {
    const log: string[] = [];
    const template = join(folder('private-template-'), 'template.json');
    const terms = JSON.parse(readFileSync(shipped.template, 'utf8')) as J;
    writeFileSync(template, JSON.stringify({ ...terms, deliverable: { ...terms.deliverable, pages: 3 } }));
    const { running, key } = await seller({ template, log: (line: string) => void log.push(line) });
    const b = await buyer();
    const res = await fetch(`${running.url}/quote`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ buyer: b.address, buyerEncryptionPublicKey: b.encryptionPublicKey, scope: SCOPE, disclosure: 'private' }) });
    expect([res.status, ((await res.json()) as J).type]).toEqual([502, 'offer_failed']);
    expect(log.join('\n')).toMatch(/Offer failed: .*\/deliverable must not have the property "pages"/);
    expect(running.deals()).toEqual([]);
    expect((await (await fetch(`${demo.urls[0]}/v1/commitments?party=${privateKeyToAccount(key).address}`)).json() as J).items).toEqual([]);
  });

  it('the record seller reads as a stranger, so it refuses a private deal and says who can make its record', async () => {
    const { running } = await seller();
    const b = await buyer('private');
    const q = await b.quote(`${running.url}/quote`, SCOPE);
    const records = await startRecordSeller({ operators: [...demo.urls], port: 0 });
    closers.push(() => records.close());
    const r = await fetch(`${records.url}/quote`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: { deal: q.commitmentId } }) });
    expect([r.status, ((await r.json()) as J).detail]).toEqual([400, expect.stringContaining('that deal is private')]);
  });

  it('a buyer that prefers private still buys from a seller that rejects a field it does not know, and says the contract is public', async () => {
    const { running } = await seller();
    const bodies: J[] = [];
    const strict = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      bodies.push(body);
      if (Object.keys(body).some((k) => !['buyer', 'buyerEncryptionPublicKey', 'scope'].includes(k))) return void res.writeHead(400, { 'content-type': 'application/json' }).end('{"detail":"unknown field"}');
      const r = await fetch(`${running.url}/quote`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': String(req.headers['idempotency-key']) }, body: JSON.stringify(body) });
      res.writeHead(r.status, { 'content-type': 'application/json' }).end(await r.text());
    });
    await new Promise<void>((r) => strict.listen(0, '127.0.0.1', r));
    closers.push(() => new Promise<void>((r) => strict.close(() => r())));
    const url = `http://127.0.0.1:${(strict.address() as AddressInfo).port}/quote`;
    const said: string[] = [];
    const b = await makeKeys(folder('private-buyer-'), { operators: [...demo.urls], disclosure: 'private', log: (l) => said.push(l) });
    const q = await b.quote(url, SCOPE);
    expect(bodies.map((x) => x.disclosure)).toEqual(['private', undefined]);
    expect((await b.readOffer(q.commitmentId)).disclosure.level).toBe('public');
    expect(said.join('\n')).toContain('anyone can read this contract');
    const insists = await makeKeys(folder('private-buyer-'), { operators: [...demo.urls], expect: { disclosure: 'private' }, log: () => {} });
    await expect(insists.quote(url, SCOPE)).rejects.toThrow(/answered 400/);
  });
});
