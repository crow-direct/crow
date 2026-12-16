import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStorage, PublicWorld } from '@holdback/demo-cloud';
import nacl from 'tweetnacl';
import type { Hex } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Agent } from './agent.ts';
import { makeKeys, type BuyerSigner } from './buyer-signer.ts';
import { everyRead, leaks, scanAsStranger } from './private-kit.ts';
import { config as shipped, startSellerAdapter, type RunningAdapter, type SellerAdapterConfig } from './seller-adapter.ts';
import { startStubSellerApi, type StubSellerApi } from './seller-adapter-stub.ts';
import { serveTwoOrigins, type TwoOrigins } from './two-origins.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const SAMPLE = JSON.parse(readFileSync(new URL('../fixtures/data/audit-report/report.json', import.meta.url), 'utf8'));
const SCOPE = { commit: SAMPLE.commit as string, files: SAMPLE.filesReviewed as string[], lines: 3000 };

let demo: TwoOrigins;
let stub: StubSellerApi;
let found: J;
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
  found = ((await (await fetch(`${demo.urls[0]}/.well-known/holdback.json`)).json()) as J).demo;
  stub = await startStubSellerApi({ port: 0, report: 'missing-file', pollsUntilComplete: 0 });
}, 60_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(closers.splice(0).map((c) => c()));
});
afterAll(async () => {
  await stub.close();
  await demo.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function adapter(over: Partial<SellerAdapterConfig> = {}): Promise<RunningAdapter> {
  const running = await startSellerAdapter({ ...shipped, port: 0, sellerApi: stub.api, journal: join(folder('rt-'), 'journal.json'), pollMs: 50, log: () => {}, ...over }, { HOLDBACK_KEY: generatePrivateKey(), HOLDBACK_OPERATORS: demo.urls.join(',') });
  closers.push(() => running.close());
  return running;
}
const insists = (): Promise<BuyerSigner> => makeKeys(folder('rt-buyer-'), { operators: [...demo.urls], log: () => {}, expect: { disclosure: 'private' } });

describe('attack.adapter-status-quotes-sealed-checks: a stranger asks the seller adapter about a private deal by its public ID', () => {
  it('learns the stage, and neither the check IDs nor the field names the sealed terms hold', async () => {
    const running = await adapter();
    const b = await insists();
    const q = await b.quote(`${running.url}/quote`, SCOPE);
    const offer = await b.readOffer(q.commitmentId);
    await b.checkOffer(q.commitmentId, offer);
    await b.testFunds(offer.fees.total.amount);
    await b.agreeAndFund(q.commitmentId);
    for (const end = Date.now() + 20_000; Date.now() < end && running.deals().find((d) => d.id === q.commitmentId)?.stage !== 'refused'; ) await new Promise((r) => setTimeout(r, 50));
    const said = await (await fetch(`${running.url}/deals/${q.commitmentId}`)).text();
    expect(JSON.parse(said).stage).toBe('refused');
    const ids = (offer.checks as J[]).map((c) => c.id as string);
    expect(leaks(said, [...ids, 'filesReviewed'])).toEqual([]);
  }, 60_000);
});

describe('attack.seller-publishes-scope-asked-private: the buyer asks for a private quote and the seller offers public terms only', () => {
  it('the seller refuses the quote rather than publish the scope the buyer asked to keep private', async () => {
    const running = await adapter({ disclosure: 'public' });
    const b = await insists();
    const q = await b.quote(`${running.url}/quote`, SCOPE).catch(() => null);
    const listed = ((await (await fetch(`${demo.urls[0]}/v1/commitments?party=${b.address}`)).json()) as J).items as J[];
    for (const { commitmentId } of listed) {
      const reads = everyRead({ commitmentId, buyer: b.address, seller: b.address, adjudicator: found.adjudicators[0].address, clubId: found.clubId });
      expect((await scanAsStranger(demo.urls, reads, [SCOPE.commit, ...SCOPE.files])).found, q ? 'the seller answered with a public offer' : '').toEqual({});
    }
  }, 60_000);
});

describe('neutrality.relay-mangles-sealed-offer: one operator changes the fallback and appeal envelopes as it relays a sealed offer', () => {
  it('the seller agent notices that the operators hold other envelopes than it sent', async () => {
    const real = globalThis.fetch;
    const others = [found.adjudicators[1].address, found.adjudicators[2].address].map((a: string) => a.toLowerCase());
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method !== 'POST' || !String(input).endsWith('/v1/commitments')) return real(input, init);
      const body = JSON.parse(String(init.body)) as J;
      for (const part of Object.values(body.privateTerms) as J[]) part.envelopes = part.envelopes.map((e: J) => (others.includes(e.recipient.toLowerCase()) ? { ...e, ciphertext: part.envelopes[0].ciphertext } : e));
      return real(input, { ...init, body: JSON.stringify(body) });
    });
    const seller = new Agent([...demo.urls], generatePrivateKey(), nacl.randomBytes(32));
    const buyer = new Agent([...demo.urls], generatePrivateKey(), nacl.randomBytes(32));
    for (const a of [seller, buyer]) await a.call('POST', '/v1/faucet', { address: a.address });
    const [primary, fallback, appeal] = found.adjudicators.map((a: J) => a.address);
    const offered = seller.offer({
      disclosure: 'private', template: 'checks-only', clubId: found.clubId, buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey }, adjudicators: { primary, fallback, appeal },
      price: { token: 'tUSD', amount: '30000000' }, deliverable: { kind: 'dataset', description: 'x', format: 'text/csv' }, checks: [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['a'] }],
    });
    const id = await offered.then((o) => o.id as Hex, () => null);
    if (id) await buyer.waitFor(id, ['AcceptedByAdjudicator']);
    expect(id, 'the offer was accepted with envelopes no fallback or appeal adjudicator can open, and nobody was told').toBeNull();
  }, 60_000);
});
