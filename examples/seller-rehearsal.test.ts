import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Hex } from 'viem';
import { startSimWorld, type SimWorld } from '@holdback/operator';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Agent } from './agent.ts';
import type { Journal } from './seller-adapter-core.ts';
import { jobStubSellerApi, startJobStub, type JobStub } from './seller-adapter-job-stub.ts';
import { checkLedger, ledgerOf, startFaultProxy, until, writeLedger, type FaultProxy } from './seller-faults-kit.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const SERVE = fileURLToPath(new URL('../site/serve.mjs', import.meta.url));
const KEY = 'rehearsal-api-credential-7b20';
const SCOPE = { target: 'vault-core', depth: 2 };
const TEMPLATE = {
  deliverable: { kind: 'document', description: 'A review of {{target}} to depth {{depth}}.', format: 'application/json' },
  checks: [{ id: 'report', type: 'json_schema', required: true, schema: { type: 'object', required: ['summary', 'target'], properties: { target: { const: '{{target}}' } } } }],
};
export const TEN = 10;

let world: SimWorld;
let stub: JobStub;
let api: FaultProxy;
let operators: FaultProxy[];
const children: ChildProcessWithoutNullStreams[] = [];

beforeAll(async () => {
  world = await startSimWorld({ env: {}, spareAccounts: 40, onError: () => {} });
  stub = await startJobStub({ key: KEY, readsUntilComplete: 1 });
  api = await startFaultProxy(stub.url);
  operators = await Promise.all(world.info.operators.map(startFaultProxy));
});
afterAll(async () => {
  for (const p of [api, ...operators]) await p?.close();
  await stub?.close();
  await world?.close();
});
afterEach(() => {
  for (const c of children.splice(0)) c.kill('SIGKILL');
  for (const p of [api, ...operators]) p.rule(() => 'pass');
});

interface Seller {
  dir: string;
  key: Hex;
  address: string;
  journal(): Journal;
}
async function seller(): Promise<Seller> {
  const account = (await (await fetch(`${world.url}/accounts`, { method: 'POST' })).json()) as J;
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'crow-rehearsal-')));
  const sellerApi = jobStubSellerApi(`${api.url}/api/v2/`);
  delete sellerApi.result.files;
  writeFileSync(join(dir, 'template.json'), JSON.stringify(TEMPLATE));
  writeFileSync(join(dir, 'good.json'), '{"summary": "Reviewed {{target}}.", "target": "{{target}}"}');
  writeFileSync(join(dir, 'bad.json'), '{"summary": "nothing was reviewed"}');
  writeFileSync(join(dir, 'seller.json'), JSON.stringify({ mode: 'unattended', samples: { good: 'good.json', bad: 'bad.json' }, probe: { scope: SCOPE }, port: 0, pollMs: 100, journal: join(dir, 'journal.json'), template: 'template.json', scope: { target: { type: 'string', pattern: '^[a-z0-9-]{1,40}$' }, depth: { type: 'integer', min: 1, max: 10 } }, redelivery: { refetchEverySec: 0 }, sellerApi }));
  return { dir, key: account.privateKey, address: String(account.address).toLowerCase(), journal: () => JSON.parse(readFileSync(join(dir, 'journal.json'), 'utf8')) as Journal };
}
async function serve(s: Seller): Promise<{ url: string; child: ChildProcessWithoutNullStreams; out: () => string }> {
  const child = spawn(process.execPath, [SERVE, join(s.dir, 'seller.json')], { cwd: s.dir, env: { PATH: process.env['PATH'] ?? '', HOME: s.dir, HOLDBACK_KEY: s.key, HOLDBACK_OPERATORS: operators.map((p) => p.url).join(','), JOBS_API_KEY: KEY } });
  children.push(child);
  let out = '';
  child.stdout.on('data', (d: Buffer) => (out += d.toString()));
  child.stderr.on('data', (d: Buffer) => (out += d.toString()));
  child.stdin.end();
  await until('serve.mjs to serve', () => /serves POST (http:\/\/127\.0\.0\.1:\d+)\/quote/.test(out), 30_000).catch((e: Error) => Promise.reject(new Error(`${e.message}\n${out}`)));
  return { url: /serves POST (http:\/\/127\.0\.0\.1:\d+)\/quote/.exec(out)![1]!, child, out: () => out };
}
const kill = async (c: ChildProcessWithoutNullStreams) => {
  const gone = new Promise((r) => c.once('close', r));
  c.kill('SIGKILL');
  await gone;
};
const buyer = () => {
  const a = world.info.accounts.find((x) => x.label === 'buyer-1')!;
  return new Agent(world.info.operators, a.privateKey as Hex, Buffer.from(a.encryptionSecretKey, 'base64url'));
};
async function order(url: string, b: Agent): Promise<Hex> {
  const res = await fetch(`${url}/quote`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify({ buyer: b.address, buyerEncryptionPublicKey: b.encryptionPublicKey, scope: SCOPE }) });
  const q = (await res.json()) as J;
  expect(res.status, JSON.stringify(q)).toBe(200);
  const id = q.commitmentId as Hex;
  await b.waitFor(id, ['AcceptedByAdjudicator']);
  const terms = await b.call('GET', `/v1/commitments/${id}/terms`);
  delete terms.id;
  delete terms.signatures;
  await b.agreeAndFund(terms, 2_100_000_000n);
  return id;
}
const balance = async (a: string) => BigInt((await world.chain.balances([a as Hex]))[a as Hex]!.amount);
async function once(s: Seller, b: Agent, id: Hex, paid: bigint): Promise<void> {
  expect((await b.waitFor(id, ['Released', 'Refunded', 'Escalated'], 30_000)).escrowState).toBe('Released');
  expect(stub.runs().filter((r) => r.key === id), 'one job').toHaveLength(1);
  expect((await b.call('GET', `/v1/commitments/${id}/events?limit=200`)).items.filter((e: J) => e.type === 'delivery.submitted'), 'one delivery').toHaveLength(1);
  const price = BigInt((await b.call('GET', `/v1/commitments/${id}`)).price?.amount ?? (await b.call('GET', `/v1/commitments/${id}/terms`)).price.amount);
  await until('the payout', async () => (await balance(s.address)) - paid >= price);
  expect((await balance(s.address)) - paid, 'paid once').toBe(price);
  await until('the journal to record the outcome', () => existsSync(join(s.dir, 'journal.json')) && s.journal().deals[id]?.outcome === 'Released', 15_000);
  const terms = await b.call('GET', `/v1/commitments/${id}/terms`);
  const l = ledgerOf((await b.call('GET', `/v1/commitments/${id}/events?limit=200`)).items, terms, 'Released');
  expect(checkLedger(l, terms), 'the ledger in base units').toEqual([]);
  expect(s.journal().deals[id]?.receipts?.end, "the operators' signed receipts for the release, verified").toHaveLength(2);
  writeLedger(expect.getState().currentTestName ?? '', l);
}

describe('the built serve.mjs repeats one order', () => {
  it(`${TEN} orders in a row: each one job, one delivery, paid once`, async () => {
    const s = await seller();
    const run = await serve(s);
    expect(run.out()).toContain('The job API check passed');
    expect(run.out()).toContain('Mode: unattended');
    const b = buyer();
    for (let i = 0; i < TEN; i++) {
      const paid = await balance(s.address);
      const id = await order(run.url, b);
      await once(s, b, id, paid);
    }
    expect(Object.values(s.journal().deals).map((d) => [d.stage, d.outcome])).toEqual(Array.from({ length: TEN }, () => ['delivered', 'Released']));
    expect(statSync(join(s.dir, 'journal.json')).mode & 0o777, 'the journal is readable by its owner only').toBe(0o600);
  }, 180_000);

  const steps: Array<[string, () => void, (j: Journal, id: string) => boolean]> = [
    ['after its start made the job, before it hears back', () => api.rule((m, p) => (m === 'POST' && p.endsWith('/runs') ? 'hold-reply' : 'pass')), (j, id) => j.deals[id]?.stage === 'starting' && stub.runs().some((r) => r.key === id)],
    ['while the job runs', () => api.rule((m, p) => (m === 'GET' && /\/runs\/[^/]+$/.test(p) ? 'hold' : 'pass')), (j, id) => j.deals[id]?.stage === 'started'],
    ['after it signs the delivery, before the operators take it', () => operators.forEach((o) => o.rule((m, p) => (m === 'POST' && /\/deliveries$/.test(p) ? 'hold' : 'pass'))), (j, id) => j.deals[id]?.signedDelivery !== undefined],
    ['after the operators take the delivery, before it hears back', () => operators.forEach((o) => o.rule((m, p) => (m === 'POST' && /\/deliveries$/.test(p) ? 'hold-reply' : 'pass'))), (j, id) => j.deals[id]?.signedDelivery !== undefined && operators.some((o) => o.seen.some((x) => /\/deliveries$/.test(x.path) && x.status === 200))],
  ];
  for (const [name, fault, at] of steps) {
    it(`killed ${name}: the next start delivers once and is paid once`, async () => {
      const s = await seller();
      const one = await serve(s);
      const b = buyer();
      const paid = await balance(s.address);
      fault();
      const id = await order(one.url, b);
      await until('the step', () => existsSync(join(s.dir, 'journal.json')) && at(s.journal(), id), 30_000);
      await kill(one.child);
      chmodSync(join(s.dir, 'journal.json'), 0o644);
      for (const p of [api, ...operators]) p.rule(() => 'pass');
      await serve(s);
      await once(s, b, id, paid);
      expect(statSync(join(s.dir, 'journal.json')).mode & 0o777, 'a journal left readable by others is written back at 0600').toBe(0o600);
    }, 120_000);
  }
});
