import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryStorage } from '@holdback/demo-cloud';
import { httpsFileStore } from '@holdback/judgment';
import { startSimWorld, testAccount, type SimWorld } from '@holdback/operator';
import { generatePrivateKey } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Agent } from './agent.ts';
import { makeKeys } from './buyer-signer.ts';
import { HOST, lockedStore, STORE } from './files-store-kit.ts';
import { LEAST_WINDOW_SEC } from './pack-files.ts';
import { loadConfig, startSellerAdapter } from './seller-adapter.ts';
import { startStubSellerApi } from './seller-adapter-stub.ts';
import { knownPins } from './verify.ts';
import { CHANGES, cover, tool as toolIn, type Mark, type Run } from './marker-kit.ts';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
type Party = new (o: object) => { fetch(r: Request, client: string): Promise<Response>; work(): Promise<unknown> };
type Agents = { TestBuyer: Party; TestSeller: Party };
type TestWorld = { urls: readonly string[]; close(): Promise<void> } & Record<string, unknown>;
const { TestBuyer, BUYER_LIMITS } = (await import(here('../apps/test-agents/src/buyer.ts'))) as Pick<Agents, 'TestBuyer'> & { BUYER_LIMITS: Record<string, number> };
const ROOMY_SELLER = { perClientPerHour: 100_000, perClientPerDay: 100_000, perHour: 100_000, perDay: 100_000, open: 100_000, judgedPerDay: 100_000 };
const ROOMY_RATE = { writes: 100_000, reads: 100_000, windowMs: 60_000 };
const ROOMY = { rateLimit: ROOMY_RATE, judgedDealsPerPairPerDay: 100_000, fundedDealsPerClientPerDay: 100_000, fundedDealsPerDay: 100_000, ciphertextBytesPerClientPerDay: 1_000_000_000, verdictCallsPerDay: 100_000, faucetPerClient: 100_000 };
const roomy = Object.fromEntries(Object.keys(BUYER_LIMITS).map((k) => [k, 100_000]));
const { TestSeller } = (await import(here('../apps/test-agents/src/seller.ts'))) as Pick<Agents, 'TestSeller'>;
const { serveWorld } = (await import(here('../apps/test-agents/src/test-world.ts'))) as { serveWorld: (o?: object) => Promise<TestWorld> };
const pin = knownPins()[0]!;
const root = realpathSync(mkdtempSync(join(tmpdir(), 'marker-')));
symlinkSync(here('./node_modules'), join(root, 'node_modules'));
for (const f of ['buy', 'take', 'setup', 'serve', 'files', 'verdict', 'try', 'try-sell', 'try-judged', 'try-reclaim', 'preflight']) cpSync(here(`../site/${f}.mjs`), join(root, `${f}.mjs`));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const tool = (...a: Parameters<typeof toolIn> extends [string, ...infer T] ? T : never) => toolIn(root, ...a);

async function serveAgent(path: string, make: (base: string) => { fetch(r: Request, client: string): Promise<Response>; work(): Promise<unknown> }): Promise<{ url: string; close(): Promise<void> }> {
  const held: { agent?: ReturnType<typeof make> } = {};
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = ['GET', 'HEAD'].includes(req.method ?? 'GET') ? undefined : Buffer.concat(chunks);
    const r = await held.agent!.fetch(new Request(`http://${req.headers.host}${req.url}`, { method: req.method ?? 'GET', headers: req.headers as Record<string, string>, ...(body ? { body } : {}) }), req.socket.remoteAddress ?? 'unknown');
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`;
  const agent = (held.agent = make(url));
  let running = true;
  const loop = (async () => {
    while (running) {
      await agent.work().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 100));
    }
  })();
  return { url, close: async () => ((running = false), await loop, await new Promise<void>((r) => server.close(() => r())), server.closeAllConnections()) };
}
const sellerOn = (w: TestWorld) => serveAgent('/agents/test-seller', (base) => new TestSeller({ storage: new MemoryStorage(), operators: [...w.urls], seed: generatePrivateKey(), pin, base, log: () => {}, limits: ROOMY_SELLER }));
const buyerOn = (w: TestWorld) => serveAgent('/agents/test-buyer', (base) => new TestBuyer({ storage: new MemoryStorage(), operators: [...w.urls], seed: generatePrivateKey(), pin, base, log: () => {}, limits: roomy }));
const IDS = '6. "criteria" must contain each of these ids exactly once: ';
const judges = { complete: async (req: { system: string }) => {
  const ids = (req.system.split('\n').find((l) => l.startsWith(IDS)) ?? IDS).slice(IDS.length).replace(/\.$/, '').split(', ').filter((x) => x && x !== '(none)');
  return { kind: 'ok' as const, text: JSON.stringify({ criteria: ids.map((id) => ({ id, score: 4, evidence: 'It states the facts.' })), overall: 'pass', injectionSuspected: false, rationale: 'It meets the criteria.' }), latencyMs: 1 };
} };
const ops = (w: { urls: readonly string[] }) => ({ HOLDBACK_OPERATORS: w.urls.join(',') });

export type Part = 'try' | 'reclaim' | 'serve' | 'setup' | 'files' | 'changes';
const none: Mark = { route: '', mode: 'none' };

export function markerCases(part: Part): void {
  if (part === 'files') return filesCases();
  describe(`a marker in every field of every route: no download prints it as its own words (crow#1328, ${part})`, () => partCases(part));
}

function partCases(part: Exclude<Part, 'files'>): void {
  let world: TestWorld, judged: TestWorld | undefined;
  let seller: Awaited<ReturnType<typeof sellerOn>>, buyer: Awaited<ReturnType<typeof buyerOn>>, judgedSeller: Awaited<ReturnType<typeof sellerOn>> | undefined;
  beforeAll(async () => {
    world = await serveWorld(ROOMY);
    if (part === 'try') judged = await serveWorld({ ...ROOMY, judgeProvider: judges, liveCallsPerDay: 100_000 });
    [seller, buyer, judgedSeller] = await Promise.all([sellerOn(world), buyerOn(world), judged ? sellerOn(judged) : undefined]);
  }, 60_000);
  afterAll(async () => {
    await Promise.all([seller?.close(), buyer?.close(), judgedSeller?.close()]);
    await Promise.all([world?.close(), judged?.close()]);
  });
  const released = (r: Run) => expect(r.out + r.err, r.out + r.err).toMatch(/Released/);

  if (part === 'try') it('try.mjs, both sides played here', () => cover({ name: 'try.mjs', run: (m) => tool('try.mjs', [], ops(world), m), honest: (r) => expect(r.code, r.out + r.err).toBe(0) }), 600_000);
  if (part === 'try') it("try.mjs, with Crow's test seller", () => cover({ name: 'try.mjs --seller', run: (m) => tool('try.mjs', ['--seller', seller.url], ops(world), m), honest: (r) => expect(r.code, r.out + r.err).toBe(0) }), 600_000);
  if (part === 'try') it("try-sell.mjs, with Crow's test buyer", () => cover({ name: 'try-sell.mjs', run: (m) => tool('try-sell.mjs', ['--buyer', buyer.url], ops(world), m), honest: (r) => expect(r.code, r.out + r.err).toBe(0) }), 600_000);
  if (part === 'try') it("try-judged.mjs, with Crow's test seller and judges", () => cover({ name: 'try-judged.mjs', run: (m) => tool('try-judged.mjs', ['--seller', judgedSeller!.url], ops(judged!), m), honest: (r) => expect(r.code, r.out + r.err).toBe(0) }), 600_000);

  if (part === 'reclaim') it('try-reclaim.mjs, with a seller that never delivers', () => cover({
    name: 'try-reclaim.mjs',
    run: async (m) => {
      let skew = 0;
      const own = await serveWorld({ ...ROOMY, now: () => Date.now() + skew });
      const silent = await sellerOn(own);
      let ticking: ReturnType<typeof setInterval> | undefined;
      try {
        return await tool('try-reclaim.mjs', ['--seller', silent.url], ops(own), m, { timeoutMs: 90_000, onLine: (line) => {
          if (/^wait +nothing is delivered/.test(line) && !ticking) ticking = setInterval(() => ((skew = Math.min(310_000, skew + 4_000)), skew >= 310_000 && clearInterval(ticking)), 50);
        } });
      } finally {
        clearInterval(ticking);
        await silent.close();
        await own.close();
      }
    },
    honest: (r) => expect(r.code, r.out + r.err).toBe(0),
  }), 900_000);

  if (part === 'try') it('preflight.mjs, with the test agents where Crow serves them', () => cover({
    name: 'preflight.mjs',
    run: (m) => tool('preflight.mjs', [], { ...ops(world), MARK_HOSTS: JSON.stringify({ 'https://crow.direct/agents/test-seller': seller.url, 'https://crow.direct/agents/test-buyer': buyer.url }) }, m),
    honest: (r) => expect(r.out, r.out + r.err).toMatch(/operators serve the same domain/),
  }), 600_000);

  if (part === 'changes') it('buy.mjs: after funding, a server that adds an event type, a field, a value or a null, or leaves out a field, still leads the buyer to the work', async () => {
    const stub = await startStubSellerApi({ port: 0 });
    const dir = mkdtempSync(join(root, 'changes-seller-'));
    writeFileSync(join(dir, 's.json'), JSON.stringify({ port: 0, sellerApi: stub.api, journal: join(dir, 'j.json') }));
    const adapter = await startSellerAdapter({ ...loadConfig(join(dir, 's.json')), pollMs: 50, log: () => {} }, { HOLDBACK_KEY: generatePrivateKey(), HOLDBACK_OPERATORS: world.urls.join(','), CROW_RELEASES_URL: 'off' });
    const sample = JSON.parse(readFileSync(here('../fixtures/data/audit-report/report.json'), 'utf8'));
    const scope = JSON.stringify({ commit: sample.commit, files: sample.filesReviewed, lines: 3000 });
    try {
      const results = await Promise.all(CHANGES.map(async (what) => {
        const cwd = mkdtempSync(join(root, `changes-${what}-`));
        const q = await tool('buy.mjs', [`${adapter.url}/quote`, 'k', scope, '2100000000'], ops(world), none, { cwd });
        const id = /"commitmentId":"(0x[0-9a-f]{64})"/.exec(q.out)?.[1];
        const funded = await tool('buy.mjs', ['approve', 'k', id ?? '', '2100000000', '--stop-after-funding'], ops(world), none, { cwd, timeoutMs: 90_000 });
        const resumed = await tool('buy.mjs', ['resume', 'k'], { ...ops(world), MARK_CHANGE: what }, none, { cwd, timeoutMs: 120_000 });
        return { what, funded, resumed };
      }));
      for (const { what, funded, resumed } of results) {
        expect(funded.code, `${what}, funding: ${funded.err}`).toBe(0);
        expect(resumed.code, `${what}: ${resumed.out}${resumed.err}`).toBe(0);
        const result = JSON.parse(resumed.out.trim().split('\n').at(-1)!);
        expect(result, what).toMatchObject({ outcome: 'Released' });
        expect(typeof result.work, what).toBe('string');
        if (what === 'hashed') {
          const record = resumed.err.split('\n').map((l) => { try { return JSON.parse(l).record; } catch { return undefined; } }).find(Boolean);
          expect(record?.checks?.failed, `${what}: ${JSON.stringify(record)}`).not.toContain('event hashes');
          expect(record?.checks?.notRun, `${what}: ${JSON.stringify(record)}`).toContain('events this tool reads in full');
        }
      }
    } finally {
      await adapter.close();
      await stub.close();
    }
  }, 600_000);

  if (part === 'try') it('buy.mjs, from a seller adapter: the price, the approval, the deal', async () => {
    const stub = await startStubSellerApi({ port: 0 });
    const dir = mkdtempSync(join(root, 'buy-seller-'));
    writeFileSync(join(dir, 's.json'), JSON.stringify({ port: 0, sellerApi: stub.api, journal: join(dir, 'j.json') }));
    const adapter = await startSellerAdapter({ ...loadConfig(join(dir, 's.json')), pollMs: 50, log: () => {} }, { HOLDBACK_KEY: generatePrivateKey(), HOLDBACK_OPERATORS: world.urls.join(','), CROW_RELEASES_URL: 'off' });
    const sample = JSON.parse(readFileSync(here('../fixtures/data/audit-report/report.json'), 'utf8'));
    const scope = JSON.stringify({ commit: sample.commit, files: sample.filesReviewed, lines: 3000 });
    try {
      await cover({
        name: 'buy.mjs',
        dataOnStdout: true,
        run: async (m) => {
          const cwd = mkdtempSync(join(root, 'buy-'));
          const q = await tool('buy.mjs', [`${adapter.url}/quote`, 'k', scope, '2100000000'], ops(world), m, { cwd });
          const id = /"commitmentId":"(0x[0-9a-f]{64})"/.exec(q.out)?.[1];
          if (q.code !== 3 || !id) return q;
          const a = await tool('buy.mjs', ['approve', 'k', id, '2100000000'], ops(world), m, { cwd, timeoutMs: 90_000 });
          return { code: a.code, out: q.out + a.out, err: q.err + a.err, log: [...q.log, ...a.log] };
        },
        honest: released,
      });
    } finally {
      await adapter.close();
      await stub.close();
    }
  }, 900_000);

  if (part === 'serve') it('serve.mjs, selling to a buyer that funds', async () => {
    const result = JSON.stringify({ rows: 3 });
    let api: Server | undefined;
    let buyerSaid = '';
    const apiUrl = await new Promise<string>((resolve) => {
      api = createServer((q, r) => {
        q.resume();
        const send = (status: number, v: string) => void r.writeHead(status, { 'content-type': 'application/json' }).end(v);
        if (q.url === '/quote') return send(200, JSON.stringify({ quoteId: 'q', price: { token: 'tUSD', amount: '1000000' }, deliverWithinSec: 7200 }));
        if (q.url === '/jobs') return send(200, JSON.stringify({ jobId: 'job' }));
        return send(200, result);
      }).listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(api!.address() as AddressInfo).port}`));
    });
    try {
      await cover({
        name: 'serve.mjs',
        run: async (m) => {
          const cwd = mkdtempSync(join(root, 'serve-'));
          writeFileSync(join(cwd, 't.json'), JSON.stringify({ deliverable: { kind: 'dataset', description: 'Rows for {{name}}.', format: 'application/json' }, checks: [{ id: 'rows', type: 'json_schema', required: true, schema: { type: 'object', required: ['rows'] } }] }));
          writeFileSync(join(cwd, 's.json'), JSON.stringify({ port: 0, template: 't.json', scope: { name: { type: 'string', pattern: '^[a-z]+$' } }, journal: 'j.json', pollMs: 100, sellerApi: { quote: `${apiUrl}/quote`, start: `${apiUrl}/jobs`, result: `${apiUrl}/jobs/{jobId}/result` }, timing: { offerExpiresInSec: 900, fundWithinSec: 1800, deliverWithinSec: 7200, judgeWithinSec: 300, fallbackWithinSec: 300, appealWindowSec: 0, appealDecideSec: 300 } }));
          let served: (url: string) => void;
          let stopServe: (() => void) | undefined;
          const ready = new Promise<string>((r) => (served = r));
          const running = tool('serve.mjs', ['s.json'], { ...ops(world), HOLDBACK_KEY: generatePrivateKey() }, m, { cwd, timeoutMs: 45_000, onLine: (line, stop) => {
            stopServe = stop;
            const at = /serves POST (\S+)\/quote/.exec(line)?.[1];
            if (at) served(at);
            if (/ is delivered: |deal ended|offer failed|Offer failed|waits at/.test(line)) setTimeout(stop, 1500);
          } });
          const url = await Promise.race([ready, running.then(() => null)]);
          if (url) {
            await (async () => {
              const keys = await makeKeys(join(cwd, 'buyer'), { operators: [...world.urls], log: () => {} });
              const quote = await keys.quote(`${url}/quote`, { name: 'sample' });
              await keys.checkOffer(quote.commitmentId, await keys.readOffer(quote.commitmentId));
              await keys.testFunds('100000000');
              await keys.agreeAndFund(quote.commitmentId);
              await keys.openDelivery(quote.commitmentId, { timeoutMs: 30_000, pollMs: 200 });
            })().catch((e: Error) => void (buyerSaid = e.message));
            setTimeout(() => stopServe?.(), 3000);
          }
          return running;
        },
        honest: (r) => expect(r.out, `${r.out}${r.err}\nthe buyer: ${buyerSaid}`).toMatch(/ is delivered: /),
      });
    } finally {
      api?.closeAllConnections();
      api?.close();
    }
  }, 900_000);

  if (part === 'setup') it("setup.mjs, a first deal with Crow's test buyer", () => cover({
    name: 'setup.mjs',
    run: async (m) => {
      const cwd = mkdtempSync(join(root, 'setup-'));
      const where = ['--folder', join(cwd, 'party'), '--test-world', '--operators', world.urls.join(',')];
      const made = await tool('setup.mjs', ['seller', '--sample', '--payout', 'this-key', ...where], {}, { route: '', mode: 'none' }, { cwd });
      if (made.code !== 0) return made;
      return tool('setup.mjs', ['first-deal', ...where, '--buyer', buyer.url], {}, m, { cwd, timeoutMs: 30_000 });
    },
    honest: (r) => expect(r.out, r.out + r.err).toMatch(/"state":"Released"/),
  }), 900_000);
}

function filesCases(): void {
  describe('a marker in every field of every route, on a world with files and signed verdicts (crow#1328)', () => {
    let world: SimWorld;
    let store: Awaited<ReturnType<typeof lockedStore>>;
    let hosts: string;
    beforeAll(async () => {
      store = await lockedStore();
      store.grant = null;
      world = await startSimWorld({ env: {}, onError: () => {}, files: { read: httpsFileStore(store.fetch), sellers: [testAccount('seller-1').address] } });
      hosts = join(root, 'hosts.mjs');
      writeFileSync(hosts, `const real = fetch;\nglobalThis.fetch = (url, init) => real(typeof url === 'string' ? url.replace(${JSON.stringify(HOST)}, ${JSON.stringify(store.local)}) : url, init);\n`);
    }, 60_000);
    afterAll(async () => {
      await world.close();
      store.close();
    });
    const filesWorld = () => startSimWorld({ env: {}, onError: () => {}, files: { read: httpsFileStore(store.fetch), sellers: [testAccount('seller-1').address] } });

    it('files.mjs: pack, deliver and open', () => cover({
      name: 'files.mjs',
      run: async (m) => {
        const own = await filesWorld();
        try {
          return await filesRun(own, m);
        } finally {
          await own.close();
        }
      },
      honest: (r) => expect(r.code, r.out + r.err).toBe(0),
    }, 4), 900_000);

    async function filesRun(world: SimWorld, m: Mark): Promise<Run & { log: string[] }> {
        const account = (label: string) => world.info.accounts.find((x) => x.label === label)!;
        const agentOf = (label: string) => new Agent(world.info.operators, account(label).privateKey, Buffer.from(account(label).encryptionSecretKey, 'base64url'));
        const [buyer, seller] = [agentOf('buyer-1'), agentOf('seller-1')];
        const [primary, fallback, appeal] = world.info.adjudicators.map((a) => a.address);
        const check = { id: 'files', type: 'files_present', required: true, list: '/files', stores: [STORE], maxBytes: 4_000_000, maxFiles: 10 };
        const offer = await seller.offer({ disclosure: 'public', template: 'checks-only', clubId: world.info.clubId, seller: seller.address, buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey }, adjudicators: { primary, fallback, appeal }, price: { token: 'tUSD', amount: '5000000' }, deliverable: { kind: 'dataset', description: 'One flight', format: 'application/json' }, checks: [check], timing: { offerExpiresInSec: 60, fundWithinSec: 90, deliverWithinSec: 600, judgeWithinSec: LEAST_WINDOW_SEC, fallbackWithinSec: LEAST_WINDOW_SEC } });
        try {
          await buyer.waitFor(offer.id, ['AcceptedByAdjudicator'], 120_000);
          await buyer.agreeAndFund(offer.terms, 10_000_000n);
        } catch (e) {
          const state = await buyer.call('GET', `/v1/commitments/${offer.id}`).then((x) => `${x.escrowState} ${JSON.stringify(x.notices ?? [])}`, () => '?');
          return { code: null, out: '', err: `the test's own deal did not start: ${(e as Error).message}; ${state}`, log: [] };
        }
        const cwd = mkdtempSync(join(root, 'files-'));
        for (const [path, body] of Object.entries({ 'meta/info.json': `{"run":"${offer.id}"}\n`, 'logs/flight.csv': 't_ms,alt\n0,1\n' })) {
          mkdirSync(dirname(join(cwd, 'f', path)), { recursive: true });
          writeFileSync(join(cwd, 'f', path), body);
        }
        const env = { HOLDBACK_OPERATORS: world.info.operators.join(','), HOLDBACK_STORE_KEY_ID: 'test-id', HOLDBACK_STORE_SECRET: 'test-secret', HOLDBACK_KEY: account('seller-1').privateKey };
        const steps: Array<Run & { log: string[] }> = [];
        steps.push(await tool('files.mjs', ['pack', offer.id, 'f', 'packed', '--bucket', STORE], env, m, { cwd, imports: [hosts] }));
        steps.push(await tool('files.mjs', ['deliver', offer.id, 'packed'], env, m, { cwd, imports: [hosts] }));
        const done = await buyer.waitFor(offer.id, ['Released', 'Refunded'], 30_000).catch(() => null);
        if (done) {
          writeFileSync(join(cwd, `${offer.id}.work.json`), await buyer.openDelivery(offer.id));
          steps.push(await tool('files.mjs', ['open', `${offer.id}.work.json`, 'bought'], env, m, { cwd, imports: [hosts] }));
        }
        return { code: steps.at(-1)!.code, out: steps.map((s) => s.out).join(''), err: steps.map((s) => s.err).join(''), log: steps.flatMap((s) => s.log) };
    }

    it('verdict.mjs: one person, both keys, a signed verdict', () => cover({
      name: 'verdict.mjs',
      run: async (m) => {
        const cwd = mkdtempSync(join(root, 'verdict-'));
        writeFileSync(join(cwd, 'request.json'), JSON.stringify({ work: 'A one-page summary of a meeting.', format: 'text/markdown', criteria: [{ weight: 1, text: 'The summary names every decision.' }], passMark: 300, checks: [], attempts: 1, hours: 24 }));
        writeFileSync(join(cwd, 'work.md'), '# Summary\n\nWe decided to ship on Friday.\n');
        return tool('verdict.mjs', ['alone', 'request.json', 'work.md', '--yes'], { HOLDBACK_OPERATORS: world.info.operators[0]! }, m, { cwd, timeoutMs: 90_000 });
      },
      honest: (r) => expect(r.code, r.out + r.err).toBe(0),
    }), 900_000);
  });
}
