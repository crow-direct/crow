import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryStorage } from '@holdback/demo-cloud';
import { recoverTypedDataAddress, type Hex } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { knownPins, pinOf, type Pin } from '../../../examples/verify.ts';
import { protocolsWork } from './protocols.ts';
import { TestSeller } from './seller.ts';
import { serveWorld, type TestWorld } from './test-world.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const RECEIPT_TYPES = { Receipt: ['operator:address', 'eventSeq:uint64', 'eventHash:bytes32', 'hasCommitment:bool', 'commitmentId:bytes32'].map((x) => ({ name: x.split(':')[0]!, type: x.split(':')[1]! })) };
const BUY = new URL('../../../site/buy.mjs', import.meta.url);
const PRELOAD = fileURLToPath(new URL('./test-crash-preload.ts', import.meta.url));
export const BUDGET = '5000000';
export const sha = (text: string | Buffer): string => createHash('sha256').update(text).digest('hex');
export const WORK_SHA256 = sha(protocolsWork());

export const POINTS: Array<[string, string]> = [
  ['the faucet grant', '^POST /v1/faucet$'],
  ['the funding prepared', '^POST /v1/prepare/agree-and-fund$'],
  ['the agree and funding', '^POST /v1/commitments/0x[0-9a-f]{64}/agree$'],
  ['the first read of events after funding', '^GET /v1/commitments/0x[0-9a-f]{64}/events$'],
  ['the released key', '^GET /v1/commitments/0x[0-9a-f]{64}/key$'],
  ['the work', '^GET /v1/ciphertext/'],
  ['the receipts, for the record', '^GET /v1/commitments/0x[0-9a-f]{64}/receipts$'],
];
export const FORMS: Array<[string, (id: string) => string[]]> = [['approve again', (id) => ['approve', 'deal-1', id, BUDGET]], ['resume deal-1', () => ['resume', 'deal-1']], ['resume deal-1 <id>', (id) => ['resume', 'deal-1', id]]];

export type Run = { code: number | null; signal: string | null; stdout: string; stderr: string; log: string[] };
export type Crash = { at?: string; mode?: 'kill' | 'drop' | 'before' | 'slow'; delayMs?: number; nth?: number; forge?: string; swap?: [string, string]; host?: string; until?: string };

async function serveSeller(operators: readonly string[], pin: Pin): Promise<{ url: string; close(): Promise<void> }> {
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

export function crowBuy(): string {
  const dir = mkdtempSync(join(tmpdir(), 'crow-buy-crash-'));
  mkdirSync(join(dir, 'node_modules'));
  for (const p of ['viem', 'tweetnacl']) symlinkSync(realpathSync(new URL(`../../../examples/node_modules/${p}`, import.meta.url)), join(dir, 'node_modules', p));
  copyFileSync(BUY, join(dir, 'buy.mjs'));
  return dir;
}

export const keyFileIn = (dir: string): string => join(dir, 'deal-1', readdirSync(join(dir, 'deal-1')).find((f) => /^0x[0-9a-f]{40}\.json$/.test(f))!);

export type Chain = { urls: readonly string[]; deployment: J; close(): Promise<void> };

export type Rig = {
  world: TestWorld | Chain;
  sellerUrl: string;
  buy(dir: string, args: string[], crash?: Crash, extra?: Record<string, string>): Promise<Run>;
  offer(dir: string, env?: Record<string, string>): Promise<string>;
  fundings(id: string): Promise<J[]>;
  checkedReceipt(id: string, receipt: J): Promise<string | null>;
  settled(dir: string, id: string): Promise<string | null>;
  close(): Promise<void>;
};

export async function rig(chain?: Chain): Promise<Rig> {
  const world = chain ?? (await serveWorld({ rateLimit: { writes: 100_000, reads: 100_000, windowMs: 60_000 }, faucetPerClient: 100_000, fundedDealsPerClientPerDay: 100_000, fundedDealsPerDay: 100_000 }));
  const pin = chain ? pinOf(chain.deployment) : knownPins()[0]!;
  const seller = await serveSeller(world.urls, pin);
  const deployment: Record<string, string> = chain ? { HOLDBACK_DEPLOYMENT: JSON.stringify(chain.deployment) } : {};
  let runs = 0;
  const buy = (dir: string, args: string[], crash: Crash = {}, extra: Record<string, string> = {}): Promise<Run> => {
    const log = join(dir, `requests-${++runs}.log`);
    writeFileSync(log, '');
    return new Promise((resolve) => {
      const env: Record<string, string> = { PATH: process.env['PATH'] ?? '', HOME: dir, HOLDBACK_OPERATORS: world.urls.join(','), CROW_RELEASES_URL: 'off', CRASH_LOG: log, ...deployment, ...extra };
      if (crash.at) Object.assign(env, { CRASH_AT: crash.at, CRASH_MODE: crash.mode ?? 'kill', CRASH_NTH: String(crash.nth ?? 1), CRASH_DELAY_MS: String(crash.delayMs ?? 0) });
      if (crash.forge) env['CRASH_FORGE'] = crash.forge;
      if (crash.swap) env['CRASH_SWAP'] = JSON.stringify(crash.swap);
      if (crash.host) env['CRASH_HOST'] = crash.host;
      if (crash.until) env['CRASH_UNTIL'] = crash.until;
      const child = spawn(process.execPath, ['--import', PRELOAD, 'buy.mjs', ...args], { cwd: dir, env });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
      child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
      child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr, log: readFileSync(log, 'utf8').split('\n').filter(Boolean) }));
    });
  };
  let quoting: Promise<unknown> = Promise.resolve();
  const offer = async (dir: string, env: Record<string, string> = {}): Promise<string> => {
    const turn = quoting.then(() => buy(dir, [`${seller.url}/protocols/quote`, 'deal-1', '{}', BUDGET, `${seller.url}/protocols/defaults`], {}, env));
    quoting = turn.catch(() => undefined);
    const stop = await turn;
    if (stop.code !== 3) throw new Error(`the quote did not stop for approval (exit ${stop.code}): ${stop.stderr}`);
    return /approve deal-1 (0x[0-9a-f]{64})/.exec(stop.stderr)![1]!;
  };
  const events = async (id: string): Promise<J[]> => (await (await fetch(`${world.urls[0]}/v1/commitments/${id}/events?limit=200`)).json()).items as J[];
  const fundings = async (id: string): Promise<J[]> => (await events(id)).filter((e) => e.type === 'hold.funded');
  const checkedReceipt = async (id: string, receipt: J): Promise<string | null> => {
    if (!receipt) return 'no receipt';
    const signers = await Promise.all(world.urls.map(async (u) => String((await (await fetch(`${u}/.well-known/holdback.json`)).json()).receiptSigner).toLowerCase()));
    const by = String(await recoverTypedDataAddress({ domain: pin.domain, types: RECEIPT_TYPES, primaryType: 'Receipt', message: { operator: receipt.operator, eventSeq: BigInt(receipt.eventSeq), eventHash: receipt.eventHash, hasCommitment: true, commitmentId: id as Hex }, signature: receipt.signature })).toLowerCase();
    if (by !== String(receipt.operator).toLowerCase() || !signers.includes(by)) return `the receipt recovers to ${by}, not an operator's receipt signer`;
    const e = (await events(id)).find((x) => x.seq === receipt.eventSeq);
    if (!e || e.hash !== receipt.eventHash || !['hold.funded', 'fee.operator'].includes(e.type)) return `the receipt names event ${receipt.eventSeq}, not this deal's funding`;
    return null;
  };
  const settled = async (dir: string, id: string): Promise<string | null> => {
    const files = join(dir, 'deal-1-files');
    const work = existsSync(files) ? readdirSync(files).filter((f) => f.startsWith(`${id}.work.`) && !f.includes('.part-')) : [];
    if (work.length !== 1) return `${work.length} work files`;
    if (sha(readFileSync(join(files, work[0]!))) !== WORK_SHA256) return 'the work is not the delivered file';
    if (!readdirSync(files).some((f) => f.startsWith(`${id}.record`) && f.endsWith('.json'))) return 'no deal record';
    const receipt = await checkedReceipt(id, JSON.parse(readFileSync(keyFileIn(dir), 'utf8')).paid?.receipt);
    if (receipt) return receipt;
    const n = (await fundings(id)).length;
    if (n !== 1) return `${n} hold.funded events`;
    const state = (await (await fetch(`${world.urls[0]}/v1/commitments/${id}`)).json()).escrowState;
    return state === 'Released' ? null : `the deal is ${state}`;
  };
  return {
    world, sellerUrl: seller.url, buy, offer, fundings, checkedReceipt, settled,
    close: async () => {
      await seller.close();
      await world.close();
    },
  };
}
