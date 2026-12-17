import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryStorage } from '@holdback/demo-cloud';
import { recoverTypedDataAddress, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RECEIPT_TYPES } from '../../../examples/deal-record.ts';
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
type Crash = { at?: string; mode?: 'kill' | 'drop' | 'before'; nth?: number; forge?: string };
let runs = 0;
function buy(dir: string, operators: readonly string[], args: string[], crash: Crash = {}, extra: Record<string, string> = {}): Promise<Run> {
  const log = join(dir, `requests-${++runs}.log`);
  writeFileSync(log, '');
  return new Promise((resolve) => {
    const env: Record<string, string> = { PATH: process.env['PATH'] ?? '', HOME: dir, HOLDBACK_OPERATORS: operators.join(','), CROW_RELEASES_URL: 'off', CRASH_LOG: log, ...extra };
    if (crash.at) Object.assign(env, { CRASH_AT: crash.at, CRASH_MODE: crash.mode ?? 'kill', CRASH_NTH: String(crash.nth ?? 1) });
    if (crash.forge) env['CRASH_FORGE'] = crash.forge;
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
async function offer(dir: string, sellerUrl: string, env: Record<string, string> = {}): Promise<string> {
  const turn = quoting.then(() => buy(dir, world.urls, [`${sellerUrl}/protocols/quote`, 'deal-1', '{}', BUDGET, `${sellerUrl}/protocols/defaults`], {}, env));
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
      const keyFile = readdirSync(join(dir, 'deal-1')).find((f) => /^0x[0-9a-f]{40}\.json$/.test(f))!;
      const receipts = await (await fetch(`${world.urls[0]}/v1/commitments/${id}/receipts`)).json();
      writeFileSync(join(tmpdir(), 'crow-buy-honest-shapes.json'), JSON.stringify({ funded: await fundings(id), paid: JSON.parse(readFileSync(join(dir, 'deal-1', keyFile), 'utf8')).paid, receipts }, null, 1));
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

const AGREE = '^POST /v1/commitments/0x[0-9a-f]{64}/agree$';
type Row = { name: string; at: string; mode?: 'kill' | 'drop' | 'before'; form: string; wallet?: 'apart'; old?: true; twice?: true; stale?: true; record?: true };
const REGRESSIONS: Row[] = [
  { name: 'killed once the agree and funding is accepted, then approved again', at: AGREE, form: 'approve again' },
  { name: 'killed once the agree and funding is accepted, then resumed by its key store', at: AGREE, form: 'resume deal-1' },
  { name: 'killed once the agree and funding is accepted, then resumed by its deal', at: AGREE, form: 'resume deal-1 <id>' },
  { name: 'killed before the agree and funding is sent, with the intent saved, then resumed by its key store', at: AGREE, mode: 'before', form: 'resume deal-1' },
  { name: 'killed before the agree and funding is sent, then approved again', at: AGREE, mode: 'before', form: 'approve again' },
  { name: 'killed once the faucet grants, then approved again', at: '^POST /v1/faucet$', form: 'approve again' },
  { name: 'the faucet answer lost, then approved again', at: '^POST /v1/faucet$', mode: 'drop', form: 'approve again' },
  { name: 'killed once the funding is prepared, then approved again', at: '^POST /v1/prepare/agree-and-fund$', form: 'approve again' },
  { name: 'killed once the released key is read, before the work is saved, then resumed by its key store', at: '^GET /v1/commitments/0x[0-9a-f]{64}/key$', form: 'resume deal-1' },
  { name: 'killed once the work is read, with a part file of it and of the key file left, then resumed by its key store', at: '^GET /v1/ciphertext/', form: 'resume deal-1', stale: true },
  { name: 'killed while the deal record is read, then resumed by its key store', at: '^GET /v1/commitments/0x[0-9a-f]{64}/receipts$', form: 'resume deal-1', record: true },
  { name: 'an old store (no intent saved) killed once the agree and funding is accepted, then resumed by its key store', at: AGREE, form: 'resume deal-1', old: true },
  { name: 'killed once the agree and funding is accepted, then resumed twice at once by its key store', at: AGREE, form: 'resume deal-1', twice: true },
  { name: 'paid from a separate wallet, killed once the agree and funding is accepted, then resumed by its key store', at: AGREE, form: 'resume deal-1', wallet: 'apart' },
  { name: 'paid from a separate wallet, killed once the agree and funding is accepted, then resumed by its deal', at: AGREE, form: 'resume deal-1 <id>', wallet: 'apart' },
  { name: 'paid from a separate wallet, killed once the agree and funding is accepted, then funded again with the same signatures', at: AGREE, form: 'pay fund again', wallet: 'apart' },
];
const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
const WORK_SHA256 = sha(protocolsWork());

async function checkedReceipt(id: string, receipt: J): Promise<string | null> {
  if (!receipt) return 'no receipt';
  const signers = await Promise.all(world.urls.map(async (u) => String((await (await fetch(`${u}/.well-known/holdback.json`)).json()).receiptSigner).toLowerCase()));
  const by = String(await recoverTypedDataAddress({ domain: pin.domain, types: RECEIPT_TYPES, primaryType: 'Receipt', message: { operator: receipt.operator, eventSeq: BigInt(receipt.eventSeq), eventHash: receipt.eventHash, hasCommitment: true, commitmentId: id as Hex }, signature: receipt.signature })).toLowerCase();
  if (by !== String(receipt.operator).toLowerCase() || !signers.includes(by)) return `the receipt recovers to ${by}, not an operator's receipt signer`;
  const events = (await (await fetch(`${world.urls[0]}/v1/commitments/${id}/events?limit=200`)).json()).items as J[];
  const e = events.find((x) => x.seq === receipt.eventSeq);
  if (!e || e.hash !== receipt.eventHash || !['hold.funded', 'fee.operator'].includes(e.type)) return `the receipt names event ${receipt.eventSeq}, not this deal's funding`;
  return null;
}

describe('buy.mjs, killed or cut off at a step, then run again: the deal ends with the exact work, its receipt, and one funding (Buyer P0)', () => {
  let s: Awaited<ReturnType<typeof serveSeller>>;
  beforeAll(async () => {
    s = await serveSeller(world.urls);
  });
  afterAll(() => s?.close());

  it('killed once the agree and funding is accepted, then resumed while the receipts are forged: pending, nothing sent again; then resumed with honest answers', async () => {
    const dir = crowBuy();
    try {
      const id = await offer(dir, s.url);
      await buy(dir, world.urls, ['approve', 'deal-1', id, BUDGET], { at: AGREE });
      const forged = await buy(dir, world.urls, ['resume', 'deal-1'], { forge: '^GET /v1/commitments/0x[0-9a-f]{64}/receipts$' });
      expect(forged.code, forged.stderr).toBe(5);
      expect(forged.stderr).toMatch(/"pending":"0x[0-9a-f]{64}".*no operator serves a receipt for its funding event signed by that operator's receipt signer/);
      expect(forged.log.filter((l) => /^POST /.test(l)), 'nothing is sent while the evidence does not add up').toEqual([]);
      const honest = await buy(dir, world.urls, ['resume', 'deal-1']);
      expect(honest.code, honest.stderr).toBe(0);
      expect(await settled(dir, id)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240_000);

  it.each(REGRESSIONS)('$name', async (row) => {
    const dir = crowBuy();
    const wallet = privateKeyToAccount(generatePrivateKey());
    const env = row.wallet === 'apart' ? { CROW_PAYMENT_ADDRESS: wallet.address } : {};
    try {
      const id = await offer(dir, s.url, env);
      const crash = { at: row.at, mode: row.mode ?? 'kill' } as const;
      let sigs: string[] = [];
      if (row.wallet === 'apart') {
        const stopped = await buy(dir, world.urls, ['approve', 'deal-1', id, BUDGET], {}, env);
        expect(stopped.code, stopped.stderr).toBe(4);
        const files = stopped.stderr.split('\n').flatMap((l) => { try { const x = JSON.parse(l); return x.sign ? [x] : []; } catch { return []; } });
        sigs = await Promise.all(files.sort((a, b) => (a.sign.includes('.funding.') ? -1 : b.sign.includes('.funding.') ? 1 : 0)).map((f) => wallet.sign({ hash: f.digest as Hex })));
        await buy(dir, world.urls, ['pay', 'fund', 'deal-1', id, ...sigs], crash, env);
      } else {
        await buy(dir, world.urls, ['approve', 'deal-1', id, BUDGET], crash, env);
      }
      const keyFile = readdirSync(join(dir, 'deal-1')).find((f) => /^0x[0-9a-f]{40}\.json$/.test(f))!;
      if (row.old) {
        const saved = JSON.parse(readFileSync(join(dir, 'deal-1', keyFile), 'utf8'));
        delete saved.pending;
        writeFileSync(join(dir, 'deal-1', keyFile), `${JSON.stringify(saved, null, 2)}\n`);
      }
      const files = join(dir, 'deal-1-files');
      if (row.stale) {
        mkdirSync(files, { recursive: true, mode: 0o700 });
        writeFileSync(join(files, `${id}.work.txt.part-zz`), protocolsWork().slice(0, 7));
        writeFileSync(join(dir, 'deal-1', `${keyFile}.99999.tmp`), '{"half":');
      }
      const args = row.form === 'pay fund again' ? ['pay', 'fund', 'deal-1', id, ...sigs] : FORMS.find(([f]) => f === row.form)![1](id);
      const runs = await Promise.all((row.twice ? [1, 2] : [1]).map(() => buy(dir, world.urls, args, {}, env)));
      let after = runs[0]!;
      for (const r of runs) expect(r.code, r.stderr).toBe(0);
      if (row.form === 'pay fund again') after = await buy(dir, world.urls, ['resume', 'deal-1', id], {}, env);
      expect(after.code, after.stderr).toBe(0);
      const work = existsSync(files) ? readdirSync(files).filter((f) => f.startsWith(`${id}.work.`) && !f.includes('.part-')) : [];
      expect(work, after.stderr).toHaveLength(1);
      expect(sha(readFileSync(join(files, work[0]!))), 'the work is the delivered file, byte for byte').toBe(WORK_SHA256);
      const saved = JSON.parse(readFileSync(join(dir, 'deal-1', keyFile), 'utf8'));
      expect(await checkedReceipt(id, saved.paid?.receipt), 'the funding receipt').toBeNull();
      if (row.record) expect(readdirSync(files).some((f) => f.startsWith(`${id}.record`) && f.endsWith('.json')), after.stderr).toBe(true);
      expect(await fundings(id), 'one hold.funded event: one debit').toHaveLength(1);
      expect((await (await fetch(`${world.urls[0]}/v1/commitments/${id}`)).json()).escrowState).toBe('Released');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240_000);
});

async function settled(dir: string, id: string): Promise<string | null> {
  const files = join(dir, 'deal-1-files');
  const work = existsSync(files) ? readdirSync(files).filter((f) => f.startsWith(`${id}.work.`) && !f.includes('.part-')) : [];
  if (work.length !== 1) return `${work.length} work files`;
  if (sha(readFileSync(join(files, work[0]!))) !== WORK_SHA256) return 'the work is not the delivered file';
  if (!readdirSync(files).some((f) => f.startsWith(`${id}.record`) && f.endsWith('.json'))) return 'no deal record';
  const keyFile = readdirSync(join(dir, 'deal-1')).find((f) => /^0x[0-9a-f]{40}\.json$/.test(f))!;
  const receipt = await checkedReceipt(id, JSON.parse(readFileSync(join(dir, 'deal-1', keyFile), 'utf8')).paid?.receipt);
  if (receipt) return receipt;
  const n = (await fundings(id)).length;
  if (n !== 1) return `${n} hold.funded events`;
  const state = (await (await fetch(`${world.urls[0]}/v1/commitments/${id}`)).json()).escrowState;
  return state === 'Released' ? null : `the deal is ${state}`;
}

describe.runIf(process.env['REHEARSAL'])('rehearsal: the buyer, with nobody watching', () => {
  const report: string[] = [];
  let s: Awaited<ReturnType<typeof serveSeller>>;
  beforeAll(async () => {
    s = await serveSeller(world.urls);
  });
  afterAll(async () => {
    await s?.close();
    const out = process.env['REHEARSAL_OUT'] ?? join(tmpdir(), 'crow-buyer-rehearsal.md');
    writeFileSync(out, `# Buyer rehearsal\n\n| Run | Restarts | Result |\n| --- | --- | --- |\n${report.join('\n')}\n`);
    console.log(`buyer rehearsal: ${report.length} runs, report in ${out}`);
  });

  it('ten clean orders in a row, each from a fresh directory', async () => {
    for (let n = 1; n <= 10; n++) {
      const dir = crowBuy();
      try {
        const id = await offer(dir, s.url);
        const done = await buy(dir, world.urls, ['approve', 'deal-1', id, BUDGET]);
        const wrong = done.code === 0 ? await settled(dir, id) : `exit ${done.code}: ${done.stderr.trim().split('\n').at(-1)}`;
        report.push(`| clean order ${n} | 0 | ${wrong ?? 'Released, exact file, receipt, one funding'} |`);
        expect(wrong, `clean order ${n}`).toBeNull();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 1_200_000);

  const faults = POINTS.flatMap(([point, at]) => [...(['kill', 'drop'] as const).map((mode) => ({ point, at, mode })), ...(point === 'the agree and funding' ? [{ point, at, mode: 'before' as const }] : [])]);
  it.each(faults)('$mode at $point, then restarted the documented way until done', async ({ point, at, mode }) => {
    const dir = crowBuy();
    try {
      const id = await offer(dir, s.url);
      await buy(dir, world.urls, ['approve', 'deal-1', id, BUDGET], { at, mode });
      let restarts = 0;
      let wrong = await settled(dir, id).catch((e: Error) => e.message);
      while (wrong && restarts < 3) {
        restarts++;
        const resumed = await buy(dir, world.urls, ['resume', 'deal-1']);
        if (/"funded":false/.test(resumed.stderr)) await buy(dir, world.urls, ['approve', 'deal-1', id, BUDGET]);
        wrong = await settled(dir, id).catch((e: Error) => e.message);
      }
      report.push(`| ${mode} at ${point} | ${restarts} | ${wrong ?? 'Released, exact file, receipt, one funding'} |`);
      expect(wrong).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 600_000);
});

