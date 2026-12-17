import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryStorage } from '@holdback/demo-cloud';
import { generatePrivateKey } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { knownPins } from '../../../examples/verify.ts';
import { PROTOCOLS_PRICE_UNITS, protocolsWork } from './protocols.ts';
import { TestSeller } from './seller.ts';
import { serveWorld, type TestWorld } from './test-world.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const pin = knownPins()[0]!;
const BUY = new URL('../../../site/buy.mjs', import.meta.url);
const PRELOAD = fileURLToPath(new URL('./crash-preload.ts', import.meta.url));
const BUDGET = '5000000';

async function serveSeller(operators: readonly string[]): Promise<{ url: string; close(): Promise<void> }> {
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = ['GET', 'HEAD'].includes(req.method ?? 'GET') ? undefined : Buffer.concat(chunks);
    const r = await seller.fetch(new Request(`http://${req.headers.host}${req.url}`, { method: req.method ?? 'GET', headers: req.headers as Record<string, string>, ...(body ? { body } : {}) }), req.socket.remoteAddress ?? 'unknown');
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/agents/test-seller`;
  const seller = new TestSeller({ storage: new MemoryStorage(), operators: [...operators], seed: generatePrivateKey(), pin, base: url, log: () => {}, limits: { perClientPerHour: 100_000, perClientPerDay: 100_000, perHour: 100_000, perDay: 100_000, open: 100_000 }, quoteLimits: { waiting: 1000, inLine: 1000, perHour: 100_000, perDay: 100_000 } });
  let running = true;
  const loop = (async () => {
    while (running) {
      await seller.work();
      await new Promise((r) => setTimeout(r, 100));
    }
  })();
  return {
    url,
    close: async () => {
      running = false;
      await loop;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
    },
  };
}

function crowBuy(): string {
  const dir = mkdtempSync(join(tmpdir(), 'crow-buy-crash-'));
  mkdirSync(join(dir, 'node_modules'));
  for (const p of ['viem', 'tweetnacl']) symlinkSync(realpathSync(new URL(`../../../examples/node_modules/${p}`, import.meta.url)), join(dir, 'node_modules', p));
  copyFileSync(BUY, join(dir, 'buy.mjs'));
  return dir;
}

type Run = { code: number | null; signal: string | null; stdout: string; stderr: string; log: string[] };
type Crash = { at?: string; mode?: 'kill' | 'drop'; nth?: number };
let runs = 0;
function buy(dir: string, operators: readonly string[], args: string[], crash: Crash = {}): Promise<Run> {
  const log = join(dir, `requests-${++runs}.log`);
  writeFileSync(log, '');
  return new Promise((resolve) => {
    const env: Record<string, string> = { PATH: process.env['PATH'] ?? '', HOME: dir, HOLDBACK_OPERATORS: operators.join(','), CROW_RELEASES_URL: 'off', CRASH_LOG: log };
    if (crash.at) Object.assign(env, { CRASH_AT: crash.at, CRASH_MODE: crash.mode ?? 'kill', CRASH_NTH: String(crash.nth ?? 1) });
    const child = spawn(process.execPath, ['--import', PRELOAD, 'buy.mjs', ...args], { cwd: dir, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('exit', (code, signal) => resolve({ code, signal, stdout, stderr, log: readFileSync(log, 'utf8').split('\n').filter(Boolean) }));
  });
}

let world: TestWorld;
beforeAll(async () => {
  world = await serveWorld({ rateLimit: { writes: 100_000, reads: 100_000, windowMs: 60_000 }, faucetPerClient: 100_000, fundedDealsPerClientPerDay: 100_000, fundedDealsPerDay: 100_000 });
}, 60_000);
afterAll(() => world?.close());

let quoting: Promise<unknown> = Promise.resolve();
async function offer(dir: string, sellerUrl: string): Promise<string> {
  const turn = quoting.then(() => buy(dir, world.urls, [`${sellerUrl}/protocols/quote`, 'deal-1', '{}', BUDGET, `${sellerUrl}/protocols/defaults`]));
  quoting = turn.catch(() => undefined);
  const stop = await turn;
  expect(stop.code, stop.stderr).toBe(3);
  return /approve deal-1 (0x[0-9a-f]{64})/.exec(stop.stderr)![1]!;
}
export const fundings = async (id: string): Promise<J[]> => ((await (await fetch(`${world.urls[0]}/v1/commitments/${id}/events?limit=200`)).json()).items as J[]).filter((e) => e.type === 'hold.funded');

describe('buy.mjs: the requests of one honest deal', () => {
  it('lists them in order', async () => {
    const s = await serveSeller(world.urls);
    const dir = crowBuy();
    try {
      const id = await offer(dir, s.url);
      const end = await buy(dir, world.urls, ['approve', 'deal-1', id, BUDGET]);
      expect(end.code, end.stderr).toBe(0);
      expect(JSON.parse(end.stdout.trim().split('\n').pop()!)).toMatchObject({ commitmentId: id, outcome: 'Released', work: protocolsWork() });
      expect(await fundings(id)).toHaveLength(1);
      writeFileSync(join(tmpdir(), 'crow-buy-honest-requests.txt'), `${PROTOCOLS_PRICE_UNITS}\n${end.log.join('\n')}\n`);
    } finally {
      await s.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

export const POINTS: Array<[string, string]> = [
  ['the faucet grant', '^POST /v1/faucet$'],
  ['the funding prepared', '^POST /v1/prepare/agree-and-fund$'],
  ['the agree and funding', '^POST /v1/commitments/0x[0-9a-f]{64}/agree$'],
  ['the first read of events after funding', '^GET /v1/commitments/0x[0-9a-f]{64}/events$'],
  ['the released key', '^GET /v1/commitments/0x[0-9a-f]{64}/key$'],
  ['the work', '^GET /v1/ciphertext/'],
  ['the receipts, for the record', '^GET /v1/commitments/0x[0-9a-f]{64}/receipts$'],
];
const FORMS: Array<[string, (id: string) => string[]]> = [['approve again', (id) => ['approve', 'deal-1', id, BUDGET]], ['resume deal-1', () => ['resume', 'deal-1']], ['resume deal-1 <id>', (id) => ['resume', 'deal-1', id]]];
const last = (t: string) => { const lines = t.trim().split('\n').filter(Boolean); return (lines.find((l) => /^(\w*Error|Refusal)\b|Stopped|No open deal|"error"/.test(l)) ?? lines.filter((l) => !/^Node\.js v|^\s+at /.test(l)).at(-1) ?? '').slice(0, 220); };
const resultOf = (t: string): J => { try { return JSON.parse(t.trim().split('\n').filter(Boolean).at(-1) ?? ''); } catch { return null; } };

describe.runIf(process.env['CRASH_TABLE'])('buy.mjs: the reproduction table', () => {
  it('kills or drops each step, then recovers each way', async () => {
    const s = await serveSeller(world.urls);
    const cases = POINTS.flatMap(([point, at]) => (['kill', 'drop'] as const).flatMap((mode) => FORMS.map(([form, args]) => ({ point, at, mode, form, args }))));
    const rows: J[] = [];
    try {
      for (let i = 0; i < cases.length; i += 6) {
        rows.push(...(await Promise.all(cases.slice(i, i + 6).map(async (c) => {
          const dir = crowBuy();
          try {
            const id = await offer(dir, s.url);
            const crashed = await buy(dir, world.urls, ['approve', 'deal-1', id, BUDGET], { at: c.at, mode: c.mode });
            const after = await buy(dir, world.urls, c.args(id));
            const result = resultOf(after.stdout);
            const files = join(dir, 'deal-1-files');
            const workFile = result?.saved?.work ?? (existsSync(files) ? readdirSync(files).filter((f) => f.startsWith(`${id}.work.`)).map((f) => join(files, f))[0] : undefined) ?? '';
            const keyFile = readdirSync(join(dir, 'deal-1')).find((f) => /^0x[0-9a-f]{40}\.json$/.test(f));
            const saved = keyFile ? JSON.parse(readFileSync(join(dir, 'deal-1', keyFile), 'utf8')) : null;
            return {
              point: c.point, mode: c.mode, form: c.form,
              crashed: `${crashed.signal ?? crashed.code}: ${last(crashed.stderr)}`,
              recovered: `${after.code}: ${last(after.stderr)}`,
              outcome: result?.outcome ?? null,
              work: Boolean(workFile) && existsSync(workFile) && readFileSync(workFile, 'utf8') === protocolsWork(),
              receipt: Boolean(saved?.paid?.receipt),
              fundings: (await fundings(id)).length,
            };
          } finally {
            rmSync(dir, { recursive: true, force: true });
          }
        }))));
      }
    } finally {
      await s.close();
    }
    writeFileSync(join(tmpdir(), 'crow-buy-crash-table.json'), JSON.stringify(rows, null, 1));
  }, 1_800_000);
});

const AGREE = '^POST /v1/commitments/0x[0-9a-f]{64}/agree$';
const REGRESSIONS: Array<{ name: string; at: string; mode?: 'kill' | 'drop'; form: string; record?: boolean }> = [
  { name: 'killed once the agree and funding is accepted, then approved again', at: AGREE, form: 'approve again' },
  { name: 'killed once the agree and funding is accepted, then resumed by its key store', at: AGREE, form: 'resume deal-1' },
  { name: 'killed once the agree and funding is accepted, then resumed by its deal', at: AGREE, form: 'resume deal-1 <id>' },
  { name: 'killed once the faucet grants, then approved again', at: '^POST /v1/faucet$', form: 'approve again' },
  { name: 'the faucet answer lost, then approved again', at: '^POST /v1/faucet$', mode: 'drop', form: 'approve again' },
  { name: 'killed once the funding is prepared, then approved again', at: '^POST /v1/prepare/agree-and-fund$', form: 'approve again' },
  { name: 'killed once the released key is read, before the work is saved, then resumed by its key store', at: '^GET /v1/commitments/0x[0-9a-f]{64}/key$', form: 'resume deal-1' },
  { name: 'killed once the work is read, before it is saved, then resumed by its key store', at: '^GET /v1/ciphertext/', form: 'resume deal-1' },
  { name: 'killed while the deal record is read, then resumed by its key store', at: '^GET /v1/commitments/0x[0-9a-f]{64}/receipts$', form: 'resume deal-1', record: true },
];

describe('buy.mjs, killed or cut off at a step, then run again: the deal ends with the exact work, its receipt, and one funding (Buyer P0)', () => {
  let s: Awaited<ReturnType<typeof serveSeller>>;
  beforeAll(async () => {
    s = await serveSeller(world.urls);
  });
  afterAll(() => s?.close());

  it.each(REGRESSIONS)('$name', async (row) => {
    const dir = crowBuy();
    try {
      const id = await offer(dir, s.url);
      await buy(dir, world.urls, ['approve', 'deal-1', id, BUDGET], { at: row.at, mode: row.mode ?? 'kill' });
      const after = await buy(dir, world.urls, FORMS.find(([f]) => f === row.form)![1](id));
      expect(after.code, after.stderr).toBe(0);
      const files = join(dir, 'deal-1-files');
      const work = existsSync(files) ? readdirSync(files).filter((f) => f.startsWith(`${id}.work.`)) : [];
      expect(work, after.stderr).toHaveLength(1);
      expect(readFileSync(join(files, work[0]!), 'utf8')).toBe(protocolsWork());
      const keyFile = readdirSync(join(dir, 'deal-1')).find((f) => /^0x[0-9a-f]{40}\.json$/.test(f))!;
      expect(JSON.parse(readFileSync(join(dir, 'deal-1', keyFile), 'utf8')).paid?.receipt, 'the funding receipt').toBeTruthy();
      if (row.record) expect(readdirSync(files).some((f) => f.startsWith(id) && f.includes('record')), after.stderr).toBe(true);
      expect(await fundings(id), 'one hold.funded event: one debit').toHaveLength(1);
      expect((await (await fetch(`${world.urls[0]}/v1/commitments/${id}`)).json()).escrowState).toBe('Released');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);
});
