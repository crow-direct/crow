import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startSimWorld, type SimWorld } from '@holdback/operator';
import { auditOf } from './audit.ts';

export const RUNS_DIR = fileURLToPath(new URL('./runs/', import.meta.url));
export const DEFAULT_PARTIES = ['buyer-1', 'seller-1', 'buyer-2', 'seller-2'] as const;
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const validRunId = (id: string): boolean => NAME.test(id);

export interface PartyAccount {
  address: string;
  privateKey: string;
  encryptionPublicKey: string;
  encryptionSecretKey: string;
  balance: string;
  workdir: string;
  mailbox: string;
}

export interface WorldFile {
  kind: 'holdback-sim-run';
  runId: string;
  pid: number;
  startedAt: string;
  sim: string;
  operators: string[];
  pinnedDomain: { name: string; version: string; chainId: number; verifyingContract: string };
  clubId: string;
  token: { symbol: string; decimals: number };
  adjudicators: Array<{ role: string; name: string; address: string }>;
  economics: Record<string, string>;
  parties: Record<string, PartyAccount>;
  coordinator: { runDir: string; auditUrl: string; reports: string; check: string };
}

export interface RunWorldOptions {
  runId: string;
  parties?: readonly string[];
  runsDir?: string;
  env?: Readonly<Record<string, string | undefined>>;
  onError?: (e: Error) => void;
}

export interface RunWorld {
  dir: string;
  file: WorldFile;
  world: SimWorld;
  close(): Promise<void>;
}

export async function startRunWorld(o: RunWorldOptions): Promise<RunWorld> {
  if (!validRunId(o.runId)) throw new Error(`run id ${JSON.stringify(o.runId)}: use lowercase letters, digits and dashes (at most 64)`);
  const parties = [...(o.parties ?? DEFAULT_PARTIES)];
  for (const p of parties) if (!validRunId(p)) throw new Error(`party name ${JSON.stringify(p)}: use lowercase letters, digits and dashes`);
  if (new Set(parties).size !== parties.length) throw new Error('party names must be distinct');
  const dir = join(o.runsDir ?? RUNS_DIR, o.runId);
  if (existsSync(join(dir, 'world.json'))) throw new Error(`run ${o.runId} already has a world (${join(dir, 'world.json')}); pick a new run id`);

  const labels = parties.map((p) => `sim-run/${o.runId}/${p}`);
  const world = await startSimWorld({ accounts: labels, spareAccounts: 4, publishSecrets: false, ...(o.env ? { env: o.env } : {}), ...(o.onError ? { onError: o.onError } : {}) });
  try {
    return await withAudit(o.runId, dir, parties, labels, world);
  } catch (e) {
    await world.close();
    throw e;
  }
}

async function withAudit(runId: string, dir: string, parties: readonly string[], labels: readonly string[], world: SimWorld): Promise<RunWorld> {
  const audit: Server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://audit.invalid').pathname;
    if (req.method !== 'GET' || (path !== '/' && path !== '/audit')) return void res.writeHead(404, { 'content-type': 'application/json' }).end('{"type":"not_found"}');
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(auditOf(world.chain, runId)));
  });
  await new Promise<void>((resolve, reject) => {
    audit.once('error', reject);
    audit.listen(0, '127.0.0.1', resolve);
  });
  const closeAudit = () =>
    new Promise<void>((r) => {
      audit.close(() => r());
      audit.closeAllConnections();
    });
  try {
    return writeWorldFile(runId, dir, parties, labels, world, `http://127.0.0.1:${(audit.address() as AddressInfo).port}/audit`, closeAudit);
  } catch (e) {
    await closeAudit();
    throw e;
  }
}

function writeWorldFile(runId: string, dir: string, parties: readonly string[], labels: readonly string[], world: SimWorld, auditUrl: string, closeAudit: () => Promise<void>): RunWorld {
  mkdirSync(join(dir, 'reports'), { recursive: true });
  const info = world.info;
  const file: WorldFile = {
    kind: 'holdback-sim-run',
    runId,
    pid: process.pid,
    startedAt: world.chain.now(),
    sim: world.url,
    operators: info.operators,
    pinnedDomain: info.domain,
    clubId: info.clubId,
    token: info.token,
    adjudicators: info.adjudicators.map((a) => ({ role: a.role, name: a.name, address: a.address })),
    economics: info.economics,
    parties: Object.fromEntries(
      parties.map((p, i) => {
        const a = info.accounts.find((x) => x.label === labels[i])!;
        const workdir = join(dir, 'parties', p);
        const mailbox = join(dir, 'mailbox', p);
        mkdirSync(workdir, { recursive: true });
        mkdirSync(mailbox, { recursive: true });
        return [p, { address: a.address, privateKey: a.privateKey, encryptionPublicKey: a.encryptionPublicKey, encryptionSecretKey: a.encryptionSecretKey, balance: a.balance, workdir, mailbox }];
      }),
    ),
    coordinator: { runDir: dir, auditUrl, reports: join(dir, 'reports'), check: join(dir, 'check.json') },
  };
  writeFileSync(join(dir, 'world.json'), `${JSON.stringify(file, null, 2)}\n`);

  return {
    dir,
    file,
    world,
    close: async () => {
      await closeAudit();
      await world.close();
    },
  };
}
