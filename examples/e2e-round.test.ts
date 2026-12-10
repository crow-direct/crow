import { existsSync, mkdtempSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEPOLIA } from './deployments.ts';
import { roundKey } from './e2e-keys.ts';
import { lockFile } from './e2e-run.ts';
import { ANVIL_SKIP, anvilReady, anvilWorld, driver, ENV, expectNoSecrets, NONZERO_FEE, results, simWorld, type AnvilWorld, type Served } from './e2e-world.ts';
import { pinOf } from './verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

describe('e2e-round.ts', () => {
  it('lists every scenario with what it waits for', async () => {
    const r = await driver(['list'], {});
    expect(r.code, r.out).toBe(0);
    for (const id of ['1', '2', '3a', '3b', '3d', '4', '5a', '5b', '8', '9', '10a', '10b', '11', '12']) expect(r.out).toMatch(new RegExp(`^  ${id} +\\S`, 'm'));
    for (const id of ['3c', '6', '7']) expect(r.out).not.toMatch(new RegExp(`^  ${id} +\\S`, 'm'));
    expect(r.out).toMatch(/^ {2}4 +Fallback when the primary is silent \(API\); waits for T-217, T-221$/m);
  });

  it('refuses to run without the seed, before any network call', async () => {
    const r = await driver(['run', '1'], { HOLDBACK_OPERATORS: 'http://127.0.0.1:9,http://localhost:9' });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/E2E_SEPOLIA_SEED is not set/);
  });

  it("refuses with exit 3 while another run of the round's keys holds the lock, before any network call, and frees its own lock when it stops", async () => {
    const seed = generatePrivateKey();
    const out = mkdtempSync(join(tmpdir(), 'e2e-round-lock-'));
    const lock = lockFile(out, privateKeyToAccount(roundKey(seed, 'master')).address);
    const unreachable = { E2E_SEPOLIA_SEED: seed, HOLDBACK_OPERATORS: 'http://127.0.0.1:9,http://localhost:9', E2E_OUT: out };
    writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: '2026-11-05T19:07:11Z', folder: join(out, '2026-11-05T190711Z') }));
    const refused = await driver(['run', '1'], unreachable);
    expect(refused.code, refused.out).toBe(3);
    expect(refused.out).toMatch(new RegExp(`^refused: refusing to start: another run of the round's keys is in progress \\(process ${process.pid}, started 2026-11-05T19:07:11Z, writing .*2026-11-05T190711Z\\)`, 'm'));
    expect(readdirSync(out)).toEqual([basename(lock)]);
    unlinkSync(lock);
    const stopped = await driver(['run', '1'], unreachable);
    expect(stopped.code, stopped.out).toBe(1);
    expect(stopped.out).toMatch(/^stopped: /m);
    expect(existsSync(lock)).toBe(false);
  });

  describe('against operators pinned to Sepolia and a stand-in RPC', () => {
    let operators: Server;
    let rpc: Server;
    let urls: string;
    let rpcPort: number;
    const asked: string[] = [];
    const posted: string[] = [];
    let answer: (method: string) => { status: number; body: unknown } = () => ({ status: 200, body: { jsonrpc: '2.0', id: 1, result: '0x1' } });
    beforeAll(async () => {
      const pin = pinOf(SEPOLIA!);
      const discovery = { domain: pin.domain, demo: { clubId: 'demo-club', token: { id: pin.token.id }, minWindowSec: 60, adjudicators: ['primary', 'fallback', 'appeal'].map((role, i) => ({ role, address: `0x${String(i + 1).repeat(40)}` })) }, fees: { operator: null }, settlementTime: new Date().toISOString() };
      operators = createServer((req, res) => {
        if (req.method !== 'GET') posted.push(`${req.method} ${req.url}`);
        res.writeHead(req.url === '/.well-known/holdback.json' ? 200 : 404, { 'content-type': 'application/json' });
        res.end(JSON.stringify(req.url === '/.well-known/holdback.json' ? discovery : { type: 'not_found', detail: 'stand-in' }));
      });
      rpc = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const { method } = JSON.parse(Buffer.concat(chunks).toString() || '{}') as { method: string };
        asked.push(method);
        const a = answer(method);
        res.writeHead(a.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(a.body));
      });
      await Promise.all([operators, rpc].map((s) => new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve))));
      const port = (operators.address() as AddressInfo).port;
      urls = `http://127.0.0.1:${port},http://localhost:${port}`;
      rpcPort = (rpc.address() as AddressInfo).port;
    });
    afterAll(async () => {
      await Promise.all([operators, rpc].map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
    });

    it('refuses an RPC on a mainnet with exit 3, after asking it only its chain ID and before any write', async () => {
      asked.length = 0;
      answer = () => ({ status: 200, body: { jsonrpc: '2.0', id: 1, result: '0x1' } });
      const r = await driver(['run', '1'], { E2E_SEPOLIA_SEED: generatePrivateKey(), HOLDBACK_OPERATORS: urls, SEPOLIA_RPC_URL: `http://127.0.0.1:${rpcPort}`, E2E_OUT: mkdtempSync(join(tmpdir(), 'e2e-round-refuse-')) });
      expect(r.code, r.out).toBe(3);
      expect(r.out).toMatch(/^refused: refusing: chain 1 is a mainnet \(hard rule: no real money\)$/m);
      expect(asked).toEqual(['eth_chainId']);
      expect(posted).toEqual([]);
    });

    it('never prints a keyed RPC URL when the RPC fails', async () => {
      answer = () => ({ status: 500, body: { error: 'down' } });
      const planted = 'PLANTED_PROVIDER_KEY_123';
      const out = mkdtempSync(join(tmpdir(), 'e2e-round-url-'));
      const r = await driver(['run', '1'], { E2E_SEPOLIA_SEED: generatePrivateKey(), HOLDBACK_OPERATORS: urls, SEPOLIA_RPC_URL: `http://127.0.0.1:${rpcPort}/v2/${planted}`, E2E_OUT: out });
      expect(r.code, r.out).toBe(1);
      expect(r.out).toMatch(/^stopped: /m);
      expect(r.out).not.toContain(planted);
      for (const d of readdirSync(out)) for (const f of readdirSync(join(out, d))) expect(readFileSync(join(out, d, f), 'utf8')).not.toContain(planted);
    });
  });

  describe('against a demo world on SimChain whose operators charge a fee', () => {
    let demo: Served;
    beforeAll(async () => {
      demo = await simWorld(NONZERO_FEE);
    });
    afterAll(() => demo.close());

    it('runs scenarios 2 and 12 with a non-zero operator fee in every total', async () => {
      const seed = generatePrivateKey();
      const out = mkdtempSync(join(tmpdir(), 'e2e-round-sim-fee-'));
      const r = await driver(['run', '2', '12'], { E2E_SEPOLIA_SEED: seed, HOLDBACK_OPERATORS: demo.urls.join(','), E2E_OUT: out });
      expect(r.out).toMatch(/^results: 2 pass, 12 pass$/m);
      const held = r.out.split('\n').filter((l) => /Held: .* operator fee /.test(l));
      expect(held).toHaveLength(3);
      for (const l of held) expect(l).not.toMatch(/operator fee 0 /);
      const { folder, byId } = results(out);
      for (const id of ['2', '12']) expect(byId[id].checks.filter((c: J) => !c.ok)).toEqual([]);
      expectNoSecrets(seed, r.out, folder);
    }, 300_000);
  });

  describe('against the demo world on SimChain', () => {
    let demo: Served;
    beforeAll(async () => {
      demo = await simWorld();
    });
    afterAll(() => demo.close());

    it('runs scenarios 1, 2, 3a, 3d, 6, 10a and 12, fails 1 only on its scripted panel, and prints no key', async () => {
      const seed = generatePrivateKey();
      const out = mkdtempSync(join(tmpdir(), 'e2e-round-'));
      const r = await driver(['run', '1', '2', '3a', '3d', '6', '10a', '12'], { E2E_SEPOLIA_SEED: seed, HOLDBACK_OPERATORS: demo.urls.join(','), E2E_OUT: out });
      const { folder, byId } = results(out);
      expect(r.out).toMatch(/^results: 1 fail, 2 pass, 3a pass, 3d pass, 6 pass, 10a pass, 12 pass$/m);
      expect(byId['12'].checks.filter((c: J) => !c.ok)).toEqual([]);
      expect(r.code, r.out).toBe(1);
      expect(byId['1'].checks.filter((c: J) => !c.ok).map((c: J) => c.name)).toEqual(['a live panel judged']);
      expect(byId['1'].deals[0].buyerOpened).toBe(true);
      expect(byId['1'].checks.map((c: J) => c.name)).toEqual(expect.arrayContaining(['the homepage command passes relayed by ' + new URL(demo.urls[0]).origin, 'the homepage command passes relayed by ' + new URL(demo.urls[1]).origin]));
      expect(byId['2'].deals[0].relay).toBe(new URL(demo.urls[1]).origin);
      expect(byId['2'].checks.find((c: J) => c.name === 'no key reaches the buyer').ok).toBe(true);
      expect(readFileSync(join(folder, 'summary.md'), 'utf8')).toMatch(/^\| 2\. Refund on reject \(API\) \| pass \| \d+ of \d+ \|/m);
      expectNoSecrets(seed, r.out, folder);
    }, 300_000);
  });

  describe.skipIf(!anvilReady)(`against the demo world on anvil${ANVIL_SKIP}`, () => {
    let demo: AnvilWorld;
    beforeAll(async () => {
      demo = await anvilWorld();
    }, 180_000);
    afterAll(async () => {
      await demo?.close();
    });

    it('runs scenarios 1, 2, 3a (API and direct), 3d, 10a and 12 with every transaction read back from the chain, holds 6 as not in phase one, then re-reads their blocks', async () => {
      const seed = generatePrivateKey();
      const out = mkdtempSync(join(tmpdir(), 'e2e-round-anvil-'));
      const env = { E2E_SEPOLIA_SEED: seed, HOLDBACK_OPERATORS: demo.urls.join(','), E2E_OUT: out, HOLDBACK_DEPLOYMENT: JSON.stringify(demo.deployment), SEPOLIA_RPC_URL: demo.rpcUrl };
      for (const role of ['buyer', 'seller'] as const) await demo.setBalance(privateKeyToAccount(roundKey(seed, role)).address, 10n ** 18n);
      const r = await driver(['run', '1', '2', '3a', '3d', '6', '10a', '12', '--no-homepage'], env);
      expect(r.out).toMatch(/^results: 1 fail, 2 (pass|fail), 3a pass, 3d pass, 6 waits, 10a pass, 12 pass$/m);
      const { folder, byId } = results(out);
      const known = ['a live panel judged'];
      for (const id of ['1', '2']) for (const c of byId[id].checks.filter((x: J) => !x.ok)) expect(known, `${id}: ${c.name}: ${c.detail}`).toContain(c.name);
      // 6 files a party appeal, which the phase-one contracts do not take: it runs on SimChain only (ADR-0031 §8).
      expect(byId['6']).toMatchObject({ status: 'waits', waitsFor: ['ADR-0031'] });
      const steps = (id: string, deal = 0) => byId[id].deals[deal].transactions.map((t: J) => t.steps.join('+'));
      expect(steps('1')).toEqual(expect.arrayContaining([expect.stringContaining('hold.funded'), expect.stringContaining('delivery.submitted'), expect.stringContaining('judgment.decided')]));
      for (const t of byId['1'].deals[0].transactions) expect(Number(t.gasUsed)).toBeGreaterThan(21_000);
      expect(byId['2'].checks.find((c: J) => c.name === 'the decision names the posted delivery (D44)').ok).toBe(true);
      expect(byId['3a'].deals[1].transactions.find((t: J) => t.sentBy === 'round')?.calls[0]?.fn).toBe('reclaim');
      expect(byId['12'].checks.filter((c: J) => !c.ok)).toEqual([]);
      expect(byId['12'].checks.map((c: J) => c.name)).toEqual(expect.arrayContaining(['the price reaches the payout address on chain', 'the price returns to the payment address on chain', 'no token transfer names a signing address on chain']));
      const free = [ENV.OPERATOR_FEE_BPS, ENV.OPERATOR_FEE_MIN, ENV.OPERATOR_FEE_GAS].every((v) => v === undefined || v === '0');
      expect(byId['12'].checks.filter((c: J) => c.name === (free ? 'no operator fee moves: the fee is 0' : 'the operator fee is paid once'))).toHaveLength(2);
      const fin = await driver(['finality', folder], env);
      expect(fin.out).toMatch(/transactions re-read, \d+ in the same block, 0 changed/);
      expect(fin.code, fin.out).toBe(0);
      expectNoSecrets(seed, r.out, folder);
    }, 600_000);
  });

  describe.skipIf(!anvilReady)(`against a demo world on anvil whose operators charge a fee${ANVIL_SKIP}`, () => {
    let demo: AnvilWorld;
    beforeAll(async () => {
      demo = await anvilWorld(NONZERO_FEE);
    }, 180_000);
    afterAll(async () => {
      await demo?.close();
    });

    it('runs scenario 12 with the fee paid once from the payment address on each deal', async () => {
      const seed = generatePrivateKey();
      const out = mkdtempSync(join(tmpdir(), 'e2e-round-fee-'));
      const env = { E2E_SEPOLIA_SEED: seed, HOLDBACK_OPERATORS: demo.urls.join(','), E2E_OUT: out, HOLDBACK_DEPLOYMENT: JSON.stringify(demo.deployment), SEPOLIA_RPC_URL: demo.rpcUrl };
      for (const role of ['buyer', 'seller'] as const) await demo.setBalance(privateKeyToAccount(roundKey(seed, role)).address, 10n ** 18n);
      const r = await driver(['run', '12', '--no-homepage'], env);
      expect(r.out).toMatch(/^results: 12 pass$/m);
      const { folder, byId } = results(out);
      expect(byId['12'].checks.filter((c: J) => !c.ok)).toEqual([]);
      expect(byId['12'].checks.filter((c: J) => c.name === 'the operator fee is paid once')).toHaveLength(2);
      expectNoSecrets(seed, r.out, folder);
    }, 600_000);
  });
});
