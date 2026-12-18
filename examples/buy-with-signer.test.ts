import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startSimWorld, type SimWorld } from '@holdback/operator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig, startSellerAdapter, type RunningAdapter } from './seller-adapter.ts';
import { startStubSellerApi, type StubSellerApi } from './seller-adapter-stub.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const here = (f: string) => fileURLToPath(new URL(f, import.meta.url));
const root = here('../');
const SAMPLE = JSON.parse(readFileSync(here('../fixtures/data/audit-report/report.json'), 'utf8'));
const SCOPE = JSON.stringify({ commit: SAMPLE.commit, files: SAMPLE.filesReviewed, lines: 3000 });
const BUDGET = '2100000000';

let world: SimWorld;
let stub: StubSellerApi;
let adapter: RunningAdapter;
const dirs: string[] = [];
const dir = () => {
  const d = mkdtempSync(join(tmpdir(), 't368-'));
  dirs.push(d);
  return d;
};

beforeAll(async () => {
  world = await startSimWorld({ env: {}, onError: () => {} });
  stub = await startStubSellerApi({ port: 0 });
  const config = join(dir(), 'seller.json');
  writeFileSync(config, JSON.stringify({ port: 0, sellerApi: stub.api, journal: join(dirname(config), 'journal.json') }));
  const account = (await (await fetch(`${world.url}/accounts`, { method: 'POST' })).json()) as { privateKey: string };
  adapter = await startSellerAdapter({ ...loadConfig(config), pollMs: 50, log: () => {} }, { HOLDBACK_KEY: account.privateKey, HOLDBACK_OPERATORS: world.info.operators.join(',') });
}, 60_000);
afterAll(async () => {
  await adapter?.close();
  await stub?.close();
  await world?.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

type Run = { code: number | null; out: string; err: string };
const collect = (child: ReturnType<typeof spawn>) =>
  new Promise<Run>((resolve) => {
    let out = '', err = '';
    child.stdout!.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr!.on('data', (d: Buffer) => (err += d.toString()));
    child.on('exit', (code) => resolve({ code, out, err }));
  });
const buy = (args: string[], operators = world.info.operators, env: Record<string, string> = {}) =>
  collect(spawn(process.execPath, ['examples/buy-with-signer.ts', ...args], { cwd: root, env: { ...process.env, HOLDBACK_OPERATORS: operators.join(','), ...env } }));
const shell = (line: string) => collect(spawn('sh', ['-c', line], { cwd: root, env: { ...process.env, HOLDBACK_OPERATORS: '', PATH: `${dirname(process.execPath)}:${process.env['PATH']}` } }));
const quoteUrl = () => `${adapter.url}/quote`;
const recordLine = (r: Run) => (JSON.parse(r.err.trimEnd().split('\n').at(-1)!) as J).record as J;
const stopped = (r: Run) => {
  expect(r.code, r.err).toBe(3);
  const shown = JSON.parse(r.out) as J;
  expect(r.err.trimEnd().split('\n').at(-1)).toBe(shown.approve);
  return shown;
};
async function front(target: string, o: { hang?: (path: string) => boolean; answer?: (method: string, path: string) => { status: number; headers: Record<string, string>; body: J } | null; rewrite?: (path: string, body: J) => J }) {
  const server = createServer(async (req, res) => {
    if (o.hang?.(req.url ?? '/')) return;
    const own = o.answer?.(req.method!, req.url ?? '/');
    if (own) return void res.writeHead(own.status, { 'content-type': 'application/problem+json', ...own.headers }).end(JSON.stringify(own.body));
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const r = await fetch(`${target}${req.url}`, { method: req.method!, headers: { 'content-type': String(req.headers['content-type'] ?? 'application/json'), ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}), ...(req.headers['idempotency-key'] ? { 'idempotency-key': String(req.headers['idempotency-key']) } : {}) }, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) });
    const type = r.headers.get('content-type') ?? 'application/json';
    let body: string | Buffer = Buffer.from(await r.arrayBuffer());
    if (o.rewrite && r.ok && type.includes('json')) body = JSON.stringify(o.rewrite(req.url ?? '/', JSON.parse(body.toString())));
    res.writeHead(r.status, { 'content-type': type }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
const events = async (id: string) => ((await (await fetch(`${world.info.operators[0]}/v1/commitments/${id}/events?limit=200`)).json()) as { items: Array<{ type: string }> }).items.map((e) => e.type);
const balance = async (address: string) => ((await (await fetch(`${world.info.operators[1]}/v1/balances/${address}`)).json()) as { amount: string }).amount;

describe('buy-with-signer.ts: the approval stop', () => {
  it('stops before funding and shows every signed term; the approve line it prints funds exactly that offer, and another ID funds nothing', async () => {
    const store = dir();
    const shown = stopped(await buy([quoteUrl(), store, SCOPE, BUDGET, `${adapter.url}/defaults`]));
    const id = shown.commitmentId as string;
    expect(shown).toMatchObject({ approval: 'needed', budget: BUDGET, price: { token: 'tUSD', amount: '2000000000' }, settlement: { mode: expect.any(String) }, disclosure: { level: 'private' }, clubId: world.info.clubId, maxSubmissions: expect.any(Number) });
    for (const k of ['seller', 'fees', 'deliverable', 'checks', 'rubric', 'deadlines', 'windows', 'adjudicators', 'rulebookHash', 'policyId', 'policyHash', 'registryHash', 'differences']) expect(shown, k).toHaveProperty(k);
    expect(shown.fees.total.amount).toBe((2_000_000_000n + BigInt(shown.fees.adjudication.amount) + BigInt(shown.fees.operator.amount)).toString());
    expect(Date.parse(shown.deadlines.deliverBy)).toBeGreaterThan(Date.now());
    expect(shown.approve).toBe(`HOLDBACK_OPERATORS=${world.info.operators.join(',')} node examples/buy-with-signer.ts approve ${store} ${id} ${BUDGET}`);
    const buyer = ((await (await fetch(`${world.info.operators[0]}/v1/commitments/${id}/terms`)).json()) as J).buyer as string;
    expect(await events(id)).not.toContain('hold.funded');
    expect(await balance(buyer)).toBe('0');

    const other = `0x${'ab'.repeat(32)}`;
    const wrong = await buy(['approve', store, other, BUDGET]);
    expect(wrong.code).toBe(1);
    expect(wrong.err).toMatch(new RegExp(`no key in ${store} for ${other}`));
    expect(await events(id)).not.toContain('hold.funded');

    const done = await shell(shown.approve);
    expect(done.code, done.err).toBe(0);
    const result = JSON.parse(done.out) as J;
    expect(result).toMatchObject({ commitmentId: id, buyer, outcome: 'Released', paid: shown.fees.total });
    expect(JSON.parse(result.work)).toMatchObject({ commit: SAMPLE.commit });
    expect(adapter.deals().find((d) => d.id === id)?.stage).toBe('delivered');
    dirs.push(`${store}-files`);
    expect(result.saved).toEqual({ work: `${store}-files/${id}.work.json` });
    const line = recordLine(done);
    expect(line).toMatchObject({ commitmentId: id, file: `${store}-files/${id}.record.json`, checks: { failed: [] }, disagreements: [] });
    expect(line.checks.notRun, 'only the checks that need a handed-over delivery').toEqual(['delivery hash', "seller's delivery signature"]);
    expect(readFileSync(result.saved.work, 'utf8')).toBe(result.work);
    const written = JSON.parse(readFileSync(line.file, 'utf8')) as J;
    expect(written).toMatchObject({ record: 'holdback-deal-record/1', commitmentId: id, party: 'buyer', outcome: { escrowState: 'Released' } });
    expect(written.checks).toContainEqual(expect.objectContaining({ check: 'plaintext sha256', ok: true }));
    for (const name of readdirSync(store).filter((f) => /^0x[0-9a-f]{40}\.json$/.test(f))) {
      const key = JSON.parse(readFileSync(join(store, name), 'utf8')) as J;
      for (const secret of [key.privateKey, key.encryptionSecretKey]) expect(readFileSync(line.file, 'utf8')).not.toContain(String(secret).replace(/^0x/, ''));
    }
  }, 90_000);

  it('refuses an offer that changed between the stop and the approval, naming the field, and funds nothing', async () => {
    let fee = false;
    const fronts: Server[] = [];
    const urls: string[] = [];
    for (const target of world.info.operators) {
      const front = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const r = await fetch(`${target}${req.url}`, { method: req.method!, headers: { 'content-type': 'application/json', ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}), ...(req.headers['idempotency-key'] ? { 'idempotency-key': String(req.headers['idempotency-key']) } : {}) }, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) });
        let body = await r.text();
        if (fee && req.url === '/.well-known/holdback.json') body = JSON.stringify({ ...JSON.parse(body), fees: { operator: { to: world.info.accounts[0]!.address, token: 'tUSD', bps: 1, min: '10000', max: null, appliesAt: 'agree-and-fund', refundable: false } } });
        res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/json' }).end(body);
      });
      await new Promise<void>((resolve) => front.listen(0, '127.0.0.1', resolve));
      fronts.push(front);
      urls.push(`http://127.0.0.1:${(front.address() as AddressInfo).port}`);
    }
    try {
      const store = dir();
      const shown = stopped(await buy([quoteUrl(), store, SCOPE, BUDGET], urls));
      expect(shown.fees.operator.amount).toBe('0');
      fee = true;
      const r = await buy(['approve', store, shown.commitmentId, BUDGET], urls);
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/refusing to sign: fees\.operator is \{"amount":"200000","token":"tUSD"\}, not the shown \{"amount":"0","token":"tUSD"\}/);
      expect(await events(shown.commitmentId)).not.toContain('hold.funded');
    } finally {
      for (const f of fronts) {
        f.closeAllConnections();
        await new Promise<void>((resolve) => f.close(() => resolve()));
      }
    }
  }, 90_000);

  it('an unattended agent approves in one run with its own terms: it funds an offer that matches them, and stops on one that differs', async () => {
    const seen = stopped(await buy([quoteUrl(), dir(), SCOPE, BUDGET]));
    const terms = { deliverable: seen.deliverable, checks: seen.checks, rubric: seen.rubric, timing: seen.windows, fee: seen.fees.adjudication, adjudicators: seen.adjudicators, maxSubmissions: seen.maxSubmissions, price: seen.price };
    const file = join(dir(), 'terms.json');
    writeFileSync(file, JSON.stringify(terms));
    const done = await buy([quoteUrl(), dir(), SCOPE, BUDGET, '--expect-terms', file]);
    expect(done.code, done.err).toBe(0);
    expect(JSON.parse(done.out)).toMatchObject({ outcome: 'Released', paid: seen.fees.total });

    writeFileSync(file, JSON.stringify({ ...terms, maxSubmissions: seen.maxSubmissions + 1, price: { token: 'tUSD', amount: '1900000000' } }));
    const differs = stopped(await buy([quoteUrl(), dir(), SCOPE, BUDGET, '--expect-terms', file]));
    expect(differs.differences.map((d: J) => d.field)).toEqual(['deadlines.maxSubmissions', 'price']);
    expect(await events(differs.commitmentId)).not.toContain('hold.funded');

    const open = { ...terms, adjudicators: undefined };
    writeFileSync(file, JSON.stringify(open));
    const store = dir();
    const refused = await buy([quoteUrl(), store, SCOPE, BUDGET, '--expect-terms', file]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('do not name adjudicators.primary, adjudicators.fallback, adjudicators.appeal');
  }, 120_000);

  it('D101: with CROW_SELLER or a terms file seller, refuses an offer another key signed, naming seller; the named seller stops for approval', async () => {
    const other = `0x${'ab'.repeat(20)}`;
    const refused = await buy([quoteUrl(), dir(), SCOPE, BUDGET], undefined, { CROW_SELLER: other });
    expect(refused.code).toBe(1);
    expect(refused.err).toContain(`refusing to sign: seller is "`);
    expect(refused.err).toContain(`not the expected "${other}": another key signed this offer`);
    expect(refused.out).toBe('');
    const seen = stopped(await buy([quoteUrl(), dir(), SCOPE, BUDGET], undefined, { CROW_SELLER: refused.err.match(/seller is "(0x[0-9a-f]{40})"/)![1]! }));
    const file = join(dir(), 'terms.json');
    writeFileSync(file, JSON.stringify({ deliverable: seen.deliverable, checks: seen.checks, rubric: seen.rubric, timing: seen.windows, fee: seen.fees.adjudication, adjudicators: seen.adjudicators, maxSubmissions: seen.maxSubmissions, seller: other }));
    const two = await buy([quoteUrl(), dir(), SCOPE, BUDGET, '--expect-terms', file], undefined, { CROW_SELLER: seen.seller });
    expect(two.code).toBe(1);
    expect(two.err).toContain(`CROW_SELLER is ${seen.seller} and the terms file's seller is ${other}: name one seller`);
  }, 60_000);

  it('shows an offer above the budget and stops with no approve line; refuses a misspelt term and a missing terms file', async () => {
    const store = dir();
    const over = await buy([quoteUrl(), store, SCOPE, '1']);
    expect(over.code, over.err).toBe(1);
    const shown = JSON.parse(over.out) as J;
    expect(shown).toMatchObject({ approval: 'over-budget', budget: '1', price: { token: 'tUSD', amount: '2000000000' } });
    expect(shown).not.toHaveProperty('approve');
    expect(over.err).toContain('above 1: nothing is signed or paid');
    expect(await events(shown.commitmentId)).not.toContain('hold.funded');
    const file = join(dir(), 'terms.json');
    writeFileSync(file, JSON.stringify({ deliverable: {}, checks: [], timing: {}, Price: { token: 'tUSD', amount: '1' } }));
    const misspelt = await buy([quoteUrl(), dir(), SCOPE, BUDGET, '--expect-terms', file]);
    expect(misspelt.code).toBe(1);
    expect(misspelt.err).toContain('a misspelt term must not be dropped unseen');
    const none = await buy([quoteUrl(), dir(), SCOPE, BUDGET, '--expect-terms']);
    expect(none.code).toBe(1);
    expect(none.err).toContain('--expect-terms takes the path of your terms file');
    const budget = await buy([quoteUrl(), dir(), SCOPE, '0x7d2b7500']);
    expect(budget.code).toBe(1);
    expect(budget.err).toContain('the most you pay is base units as a decimal string');
  }, 60_000);

  it('stops on a faucet 429 with one plain line: the grants are used, the seconds until it grants again, nothing paid (T-399 Finding 2)', async () => {
    const store = dir();
    const shown = stopped(await buy([quoteUrl(), store, SCOPE, BUDGET]));
    const relay = await front(world.info.operators[0]!, {
      answer: (method, path) => (method === 'POST' && path === '/v1/faucet' ? { status: 429, headers: { 'retry-after': '2264' }, body: { type: 'rate_limited', status: 429, detail: 'too many faucet grants from this client; retry later', retryAfterSec: 2264 } } : null),
    });
    try {
      const r = await buy(['approve', store, shown.commitmentId, BUDGET], [relay.url, world.info.operators[1]!]);
      expect(r.code, r.err).toBe(1);
      expect(r.err).not.toMatch(/^\s+at /m);
      expect(r.err.trimEnd().split('\n')).toEqual([`Stopped: the faucet refused a grant (429: this address or this network took its grants for now). It grants again in 2264 s. Nothing is signed or paid. Then, before offerExpiresAt, run: HOLDBACK_OPERATORS=${relay.url},${world.info.operators[1]} node examples/buy-with-signer.ts approve ${store} ${shown.commitmentId} ${BUDGET}`]);
      expect(r.out).toBe('');
      expect(await events(shown.commitmentId)).not.toContain('hold.funded');
    } finally {
      await relay.close();
    }
  }, 60_000);

  it('reads the events again when one operator lags a few seconds behind, and still stops when it stays behind (T-399 Finding 5)', async () => {
    let lies = 0, limit = 3;
    const lag = await front(world.info.operators[1]!, {
      rewrite: (path, body) => {
        if (!/^\/v1\/commitments\/0x[0-9a-f]{64}\/events/.test(path) || !body.items?.some((e: J) => e.type === 'settlement.released') || lies >= limit) return body;
        lies++;
        return { ...body, items: body.items.slice(0, -1) };
      },
    });
    try {
      const operators = [world.info.operators[0]!, lag.url];
      const store = dir();
      const shown = stopped(await buy([quoteUrl(), store, SCOPE, BUDGET], operators));
      const done = await buy(['approve', store, shown.commitmentId, BUDGET], operators);
      expect(done.code, done.err).toBe(0);
      expect(lies).toBe(3);
      expect(JSON.parse(done.out)).toMatchObject({ commitmentId: shown.commitmentId, outcome: 'Released' });

      lies = 0;
      limit = Infinity;
      const second = dir();
      const again = stopped(await buy([quoteUrl(), second, SCOPE, BUDGET], operators));
      const started = Date.now();
      const stuck = await buy(['approve', second, again.commitmentId, BUDGET], operators);
      expect(stuck.code).toBe(1);
      expect(stuck.err).toContain(`operators disagree on /v1/commitments/${again.commitmentId}/events?limit=200; do not proceed`);
      expect(Date.now() - started).toBeGreaterThan(15_000);
    } finally {
      await lag.close();
    }
  }, 150_000);

  it('after the operators disagreed, does not take one operator\'s answer alone when the other stops answering', async () => {
    let down = false, reads = 0;
    const flaky = await front(world.info.operators[1]!, {
      answer: (_method, path) => (down && /\/events/.test(path) ? { status: 503, headers: {}, body: { type: 'unavailable', status: 503, detail: 'down' } } : null),
      rewrite: (path, body) => {
        if (!/^\/v1\/commitments\/0x[0-9a-f]{64}\/events/.test(path) || !body.items?.some((e: J) => e.type === 'settlement.released') || ++reads < 2) return body;
        down = true;
        return { ...body, items: body.items.slice(0, -1) };
      },
    });
    try {
      const operators = [world.info.operators[0]!, flaky.url];
      const store = dir();
      const shown = stopped(await buy([quoteUrl(), store, SCOPE, BUDGET], operators));
      const r = await buy(['approve', store, shown.commitmentId, BUDGET], operators);
      expect(r.code).toBe(1);
      expect(r.err).toContain(`operators disagree on /v1/commitments/${shown.commitmentId}/events?limit=200; do not proceed (after they differed, 1 answered)`);
    } finally {
      await flaky.close();
    }
  }, 90_000);

  it("prints the outcome before it reads the record, and ends within the record's 30 s when an operator never answers (T-617)", async () => {
    const store = dir();
    dirs.push(`${store}-files`);
    const shown = stopped(await buy([quoteUrl(), store, SCOPE, BUDGET, '--stop-after-funding']));
    expect((await buy(['approve', store, shown.commitmentId, BUDGET, '--stop-after-funding'])).code).toBe(0);
    const hung = await front(world.info.operators[1]!, { hang: (path) => path.includes('/receipts') });
    try {
      const started = Date.now();
      const child = spawn(process.execPath, ['examples/buy-with-signer.ts', 'resume', store], { cwd: root, env: { ...process.env, HOLDBACK_OPERATORS: [world.info.operators[0], hung.url].join(',') } });
      let outcomeAt = 0;
      child.stdout.once('data', () => (outcomeAt = Date.now()));
      const r = await collect(child);
      const ended = Date.now();
      expect(r.code, r.err).toBe(5);
      expect(r.err).toContain(`To fetch the record, run: `);
      expect(JSON.parse(r.out)).toMatchObject({ commitmentId: shown.commitmentId, outcome: 'Released' });
      expect(ended - outcomeAt, 'the outcome came well before the end').toBeGreaterThan(20_000);
      expect(ended - started).toBeLessThan(45_000);
      expect(recordLine(r)).toMatchObject({ file: null, problems: ['the record was not saved: not read within 30 s'] });
    } finally { await hung.close(); }
  }, 120_000);

  it('approves and stops after funding; resume, in a later process, opens the delivered work', async () => {
    const store = dir();
    const shown = stopped(await buy([quoteUrl(), store, SCOPE, BUDGET, '--stop-after-funding']));
    expect(shown.approve).toMatch(/ approve .* --stop-after-funding$/);
    const funded = await buy(['approve', store, shown.commitmentId, BUDGET, '--stop-after-funding']);
    expect(funded.code, funded.err).toBe(0);
    expect(funded.out).toBe('');
    dirs.push(`${store}-files`);
    expect(existsSync(`${store}-files`), 'a run that stops after funding has no outcome to save').toBe(false);
    expect(JSON.parse(funded.err.trimEnd().split('\n').at(-1)!)).toEqual({ funded: shown.commitmentId, paid: shown.fees.total });
    const r = await buy(['resume', store]);
    expect(r.code, r.err).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ commitmentId: shown.commitmentId, outcome: 'Released' });
    const again = await buy(['approve', store, shown.commitmentId, BUDGET]);
    expect(again.code, again.err).toBe(0);
    expect(JSON.parse(again.out)).toMatchObject({ commitmentId: shown.commitmentId, outcome: 'Released' });
    expect(JSON.parse(again.out).saved).toEqual(JSON.parse(r.out).saved);
    expect(recordLine(again).file).toBe(`${store}-files/${shown.commitmentId}.record-2.json`);
  }, 120_000);
});
