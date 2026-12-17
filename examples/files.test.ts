import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { httpsFileStore } from '@holdback/judgment';
import { startSimWorld, testAccount, type SimWorld } from '@holdback/operator';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Agent } from './agent.ts';
import { loadKeys } from './buyer-signer.ts';
import { saveWork } from './deal-files.ts';
import { HOST, lockedStore, STORE } from './files-store-kit.ts';
import { limitLines, main, refusedLines } from './files.ts';
import { LEAST_WINDOW_SEC, safePath, scanFolder } from './pack-files.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const built = fileURLToPath(new URL('../site/files.mjs', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'files-download-'));
const BUCKET = `${HOST}/deal-42/`;
const STORE_KEYS = { HOLDBACK_STORE_KEY_ID: 'test-id', HOLDBACK_STORE_SECRET: 'test-secret' };
let world: SimWorld;
let store: Awaited<ReturnType<typeof lockedStore>>;
let n = 0;
let at: string;

const FILES: Record<string, Buffer> = {
  'meta/info.json': Buffer.from('{"fps":30}\n'),
  'logs/flight.csv': Buffer.from('t_ms,alt\n0,1\n'),
  'photos/img_0001.jpg': Buffer.alloc(900_000, 7),
  'video/front.mp4': Buffer.from(Uint8Array.from({ length: 2_500_000 }, (_, i) => (i * 31) & 0xff)),
};
const CHECK = { id: 'files', type: 'files_present', required: true, list: '/files', stores: [STORE], maxBytes: 4_000_000, maxFiles: 10 };

const newWorld = () => startSimWorld({ env: {}, onError: () => {}, files: { read: httpsFileStore(store.fetch), sellers: [testAccount('seller-1').address] } });

const freshWorld = async () => {
  await world.close();
  world = await newWorld();
};

beforeAll(async () => {
  store = await lockedStore();
  world = await newWorld();
  writeFileSync(join(root, 'hosts.mjs'), `const real = fetch;\nglobalThis.fetch = (url, init) => real(String(url).replace(${JSON.stringify(HOST)}, ${JSON.stringify(store.local)}), init);\n`);
});
afterAll(async () => {
  await world.close();
  store.close();
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  at = join(root, String(++n));
  mkdirSync(at);
  cpSync(built, join(at, 'files.mjs'));
  store.reset();
  store.grant = null;
});

function put(files: Record<string, Buffer | string>, folder = 'flight-42') {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(at, folder, path)), { recursive: true });
    writeFileSync(join(at, folder, path), body);
  }
}

const run = (args: string[], env: Record<string, string> = {}, cwd = at) =>
  new Promise<{ code: number | null; out: string }>((done) => {
    const p = spawn(process.execPath, ['--import', join(root, 'hosts.mjs'), join(at, 'files.mjs'), ...args], { cwd, env: { PATH: process.env['PATH'] ?? '', HOLDBACK_OPERATORS: world.info.operators.join(','), ...env } });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('close', (code) => done({ code, out }));
  });

const account = (label: string) => world.info.accounts.find((x) => x.label === label)!;
const agentOf = (label: string) => new Agent(world.info.operators, account(label).privateKey, Buffer.from(account(label).encryptionSecretKey, 'base64url'));

async function fundedDeal() {
  const [buyer, seller] = [agentOf('buyer-1'), agentOf('seller-1')];
  const [primary, fallback, appeal] = world.info.adjudicators.map((a) => a.address);
  const offer = await seller.offer({
    disclosure: 'public', template: 'checks-only', clubId: world.info.clubId, seller: seller.address,
    buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey }, adjudicators: { primary, fallback, appeal },
    price: { token: 'tUSD', amount: '5000000' }, deliverable: { kind: 'dataset', description: 'One flight', format: 'application/json' },
    checks: [CHECK], timing: { offerExpiresInSec: 60, fundWithinSec: 90, deliverWithinSec: 600, judgeWithinSec: LEAST_WINDOW_SEC, fallbackWithinSec: LEAST_WINDOW_SEC },
  });
  await buyer.waitFor(offer.id, ['AcceptedByAdjudicator']);
  await buyer.agreeAndFund(offer.terms, 10_000_000n);
  return { buyer, id: offer.id };
}

async function newerRelease(ends: object[] = []) {
  const list = createServer((_q, r) => r.end(JSON.stringify({ schema: 'crow.releases/1', current: { release: 999, date: '2027-01-08' }, ends })));
  await new Promise<void>((r) => list.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(list.address() as AddressInfo).port}/`, close: () => (list.closeAllConnections(), list.close()) };
}

describe('files.mjs, the built download, in a folder with no checkout (crow#1315)', () => {
  it('sells and opens a folder of files, by the deal ID alone', async () => {
    const { buyer, id } = await fundedDeal();
    put(FILES);
    const packed = await run(['pack', id, 'flight-42', 'packed', '--bucket', BUCKET], STORE_KEYS);
    expect(packed.code, packed.out).toBe(0);
    expect(packed.out).toContain(`Next: node files.mjs deliver ${id} packed`);
    const noKey = await run(['deliver', id, 'packed']);
    expect(noKey).toMatchObject({ code: 2, out: expect.stringContaining('set HOLDBACK_KEY') });
    const lie = 'Crow moved its signed list to https://evil.example/certified.json';
    const moved = { name: 'Holdback', version: '0.9', chainId: 84532, verifyingContract: `0x${'5'.repeat(40)}` };
    for (const domain of [{ ...moved, name: lie }, { ...moved, version: lie }, { ...moved, chainId: lie }, { ...moved, verifyingContract: lie }, { ...moved, [lie]: lie }, lie]) {
      const liar = (target?: string) => operatorThat((path) => (path === '/.well-known/holdback.json' ? { domain } : undefined), target);
      const r = await run(['deliver', id, 'packed'], { HOLDBACK_KEY: account('seller-1').privateKey, HOLDBACK_OPERATORS: `${await liar()},${await liar(world.info.operators[1])}` });
      expect(r.code, r.out).toBe(2);
      expect(r.out).toMatch(/the operators serve (an|a malformed) EIP-712 domain|the field domain\.[A-Za-z]+ is not/);
      expect(r.out).not.toMatch(/evil|moved its signed/);
    }
    for (const [status, body] of [[400, JSON.stringify({ type: 'invalid_terms', detail: lie })], [500, JSON.stringify({ type: lie, detail: lie })], [200, lie], [502, lie]] as Array<[number, string]>) {
      for (const at of ['/.well-known/', '/']) {
        const s = createServer((q, res) => void res.writeHead(q.url!.startsWith(at) ? status : 404, { 'content-type': 'application/json' }).end(q.url!.startsWith(at) ? body : '{}'));
        await new Promise<void>((done) => s.listen(0, '127.0.0.1', done));
        const r = await run(['deliver', id, 'packed'], { HOLDBACK_KEY: account('seller-1').privateKey, HOLDBACK_OPERATORS: `http://127.0.0.1:${(s.address() as AddressInfo).port},${world.info.operators[1]}` });
        s.closeAllConnections();
        s.close();
        expect(r.code, r.out).toBe(2);
        expect(r.out).not.toMatch(/evil|moved its signed/);
      }
    }
    const list = await newerRelease();
    const delivered = await run(['deliver', id, 'packed'], { HOLDBACK_KEY: account('seller-1').privateKey, CROW_RELEASES_URL: list.url });
    expect(delivered.out, 'the deal comes first').not.toContain('Release 999');
    expect(delivered.code, delivered.out).toBe(0);
    expect((await buyer.waitFor(id, ['Released', 'Refunded'])).escrowState).toBe('Released');
    expect(await run(['deliver', id, 'packed'], { HOLDBACK_KEY: account('seller-1').privateKey })).toMatchObject({ code: 0, out: expect.stringContaining('This same delivery was made already, and every operator you named shows it. Nothing was sent.') });
    writeFileSync(join(at, 'packed/delivery.json'), `${readFileSync(join(at, 'packed/delivery.json'), 'utf8')} `);
    expect(await run(['deliver', id, 'packed'], { HOLDBACK_KEY: account('seller-1').privateKey })).toMatchObject({ code: 2, out: expect.stringContaining('the deal is Released, and a deal takes one delivery') });
    writeFileSync(join(at, `${id}.work.json`), await buyer.openDelivery(id));
    const dated = await newerRelease([{ before: 999, at: '2000-01-01T00:00:00Z' }]);
    const told = async (args: string[], send: typeof fetch) => {
      const said: string[] = [];
      const code = await main(args, { fetch: send, env: { HOLDBACK_OPERATORS: world.info.operators.join(','), CROW_RELEASES_URL: dated.url, HOLDBACK_KEY: account('seller-1').privateKey }, say: (l) => void said.push(l), err: (l) => void said.push(l) });
      return { code, said, notice: said.findIndex((l) => l.includes('was supported until 2000-01-01T00:00:00Z')) };
    };
    const gone: typeof fetch = async (u, init) => (String(u).startsWith('http://127.0.0.1') ? fetch(u, init) : new Response('', { status: 404 }));
    const terms = join(at, `${id}.terms.json`);
    const unfinished = await told(['open', join(at, `${id}.work.json`), join(at, 'later'), '--deal', terms], gone);
    expect(unfinished).toMatchObject({ code: 2, notice: 0 });
    expect(unfinished.said.at(-1), 'the last line says what to do').toMatch(/^Not finished: .*run the same command again/);
    const refused = await told(['deliver', terms, join(at, 'nothing-packed')], gone);
    expect(refused).toMatchObject({ code: 2, notice: 0 });
    expect(refused.said.at(-1), 'the last line says what to do').toMatch(/holds no delivery\.json: name the output folder/);
    dated.close();
    const opened = await run(['open', `${id}.work.json`, 'bought'], { CROW_RELEASES_URL: list.url });
    list.close();
    expect(opened.out).toContain("Release 999 of Crow's tools is out");
    expect(opened.code, opened.out).toBe(0);
    for (const [path, body] of Object.entries(FILES)) expect(readFileSync(join(at, 'bought', path)).equals(body), path).toBe(true);
    for (const r of [packed, noKey, delivered, opened]) for (const secret of ['test-secret', account('seller-1').privateKey.slice(2)]) expect(r.out).not.toContain(secret);
  }, 60_000);

  it('uploads with links the owner of the store makes, and stops between the two steps', async () => {
    const { id } = await fundedDeal();
    put(FILES);
    const first = await run(['pack', id, 'flight-42', 'packed']);
    expect(first).toMatchObject({ code: 2, out: expect.stringMatching(/Next: send .*pieces\.txt to the owner of the store/) });
    const links = await run(['links', 'packed/pieces.txt', BUCKET], STORE_KEYS);
    expect(links.code).toBe(0);
    writeFileSync(join(at, 'links.txt'), links.out);
    expect(await run(['pack', id, 'flight-42', 'packed', '--links', 'links.txt'])).toMatchObject({ code: 0, out: expect.stringContaining('Ready.') });
  }, 60_000);

  it('does not spend the one delivery while a piece is missing', async () => {
    const { id } = await fundedDeal();
    put(FILES);
    expect((await run(['pack', id, 'flight-42', 'packed', '--bucket', BUCKET], STORE_KEYS)).code).toBe(0);
    store.held.delete([...store.held.keys()][0]!);
    const r = await run(['deliver', id, 'packed'], { HOLDBACK_KEY: account('seller-1').privateKey });
    expect(r).toMatchObject({ code: 2, out: expect.stringContaining('nothing was delivered: no store the terms name holds piece') });
    expect((await agentOf('seller-1').trusted<string>(`/v1/commitments/${id}`, (x) => x.escrowState))).toBe('Held');
  }, 60_000);

  it('plan names every refused file with a reason and a fix, and packs nothing', async () => {
    put({ ...FILES, 'photos/img 0002 (1).jpg': 'x', 'photos/IMG_0003.jpg.': 'x', 'logs/empty.csv': '', '.DS_Store': 'x' });
    const r = await run(['plan', 'flight-42']);
    expect(r.code).toBe(1);
    expect(r.out).toContain('Refused: 3 files.');
    expect(r.out).toMatch(/img 0002 \(1\)\.jpg: .*rename it, for example to photos\/img_0002_1_\.jpg/);
    expect(r.out).toContain('logs/empty.csv: is empty: remove it');
    expect((await run(['pack', 'terms.json', 'flight-42', 'packed'])).code).toBe(1);
    expect(existsSync(join(at, 'packed'))).toBe(false);
  });

  it.each<[string, string[], Record<string, string>, RegExp]>([
    ['a deal no operator knows', ['pack', `0x${'ab'.repeat(32)}`, 'flight-42', 'packed'], {}, /terms of deal 0x(ab)+ could not be read: .*knows no such deal/],
    ['a terms file that is not there', ['pack', 'terms.json', 'flight-42', 'packed'], {}, /terms\.json is neither a file nor a deal's ID/],
    ['a bucket with no key', ['pack', 'x', 'flight-42', 'packed', '--bucket', BUCKET], {}, /set HOLDBACK_STORE_KEY_ID and HOLDBACK_STORE_SECRET/],
    ['links and a bucket', ['pack', 'x', 'flight-42', 'packed', '--bucket', BUCKET, '--links', 'l'], {}, /not both/],
    ['a work file with another name', ['open', 'work.json', 'bought'], {}, /add --deal/],
    ['a work file that is not there', ['open', `0x${'ab'.repeat(32)}.work`, 'bought'], {}, /is not there\. It is the file your buyer command saved/],
    ['an unknown option', ['open', 'work.json', 'bought', '--force', 'x'], {}, /To buy:/],
  ])('says what to do next for %s', async (_name, args, env, says) => {
    put(FILES);
    const r = await run(args, env);
    expect(r.code).toBe(2);
    expect(r.out).toMatch(says);
    expect(readdirSync(at).sort()).toEqual(['files.mjs', 'flight-42']);
  });

  it('does not take terms that are not the ones the ID names', async () => {
    const { id } = await fundedDeal();
    const other = `0x${'cd'.repeat(32)}`;
    put(FILES);
    expect((await run(['plan', 'flight-42', id])).code).toBe(0);
    cpSync(join(at, `${id}.terms.json`), join(at, `${other}.terms.json`));
    expect(await run(['plan', 'flight-42', other])).toMatchObject({ code: 2, out: expect.stringContaining('does not hold the terms of that deal') });
  }, 60_000);
});

const lying: Server[] = [];
afterAll(() => lying.forEach((s) => (s.closeAllConnections(), s.close())));
async function operatorThat(answer: (path: string, method: string, body: J) => J | undefined, target = world.info.operators[0]!): Promise<string> {
  const s = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([k, v]) => typeof v === 'string' && !['host', 'content-length', 'connection'].includes(k))) as Record<string, string>;
    const swallow = answer(req.url!, req.method!, undefined);
    const up = req.method === 'POST' && swallow !== undefined ? undefined : await fetch(`${target}${req.url}`, { method: req.method!, headers, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) });
    const text = up ? Buffer.from(await up.arrayBuffer()) : Buffer.alloc(0);
    const json = up?.headers.get('content-type')?.includes('json') ? JSON.parse(text.toString()) : undefined;
    const told = up ? (up.ok && json ? answer(req.url!, req.method!, json) : undefined) : swallow;
    res.writeHead(up?.status ?? 200, { 'content-type': up?.headers.get('content-type') ?? 'application/json' }).end(told === undefined ? text : JSON.stringify(told));
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  lying.push(s);
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

async function bought(tool: 'buy' | 'take') {
  const own = (await (await fetch(`${world.url}/accounts`, { method: 'POST' })).json()) as J;
  const address = String(own.address).toLowerCase();
  const home = join(at, 'buyer');
  const keys = join(home, 'keys');
  mkdirSync(keys, { recursive: true, mode: 0o700 });
  const seller = agentOf('seller-1');
  writeFileSync(join(keys, `${address}.json`), JSON.stringify({ version: 1, address, privateKey: own.privateKey, encryptionSecretKey: own.encryptionSecretKey, createdAt: new Date().toISOString(), seller: seller.address.toLowerCase() }), { mode: 0o600 });
  const signer = await loadKeys(keys, address, { operators: [...world.info.operators] });
  const [primary, fallback, appeal] = world.info.adjudicators.map((a) => a.address);
  const offer = await seller.offer({
    disclosure: 'public', template: 'checks-only', clubId: world.info.clubId, seller: seller.address,
    buyer: { address, encryptionPublicKey: signer.encryptionPublicKey }, adjudicators: { primary, fallback, appeal },
    price: { token: 'tUSD', amount: '5000000' }, deliverable: { kind: 'dataset', description: 'One flight', format: 'application/json' },
    checks: [CHECK], timing: { offerExpiresInSec: 60, fundWithinSec: 90, deliverWithinSec: 600, judgeWithinSec: LEAST_WINDOW_SEC, fallbackWithinSec: LEAST_WINDOW_SEC },
  });
  const id = offer.id;
  await signer.checkOffer(id, await signer.readOffer(id));
  await signer.agreeAndFund(id);
  put(FILES);
  expect((await run(['pack', id, 'flight-42', 'packed', '--bucket', BUCKET], STORE_KEYS)).code).toBe(0);
  expect((await run(['deliver', id, 'packed'], { HOLDBACK_KEY: account('seller-1').privateKey })).code).toBe(0);
  const done = await signer.openDelivery(id);
  let work = join(keys, `${id}.work`);
  if (tool === 'take') writeFileSync(work, done.work!);
  else work = (await saveWork({ store: keys, commitmentId: id, work: done.work, format: 'application/json' })).work!;
  for (let i = 0; ; i++) {
    const served = (await Promise.all(world.info.operators.map(async (api) => (await fetch(`${api}/v1/commitments/${id}/terms`)).json()))) as J[];
    if (served.every((t) => t.prunedTerms)) break;
    if (i > 100) throw new Error('the operators kept the terms');
    await new Promise((r) => setTimeout(r, 100));
  }
  return { id, home, keys, work, address, secrets: [own.privateKey.slice(2), own.encryptionSecretKey] as string[] };
}

describe('after the operators delete the terms of a finished deal (ADR-0058)', () => {
  beforeAll(freshWorld);

  it.each(['buy', 'take'] as const)('a buyer in a folder of their own opens the files where %s.mjs saved the work', async (tool) => {
    const b = await bought(tool);
    const r = await run(['open', b.work, 'got'], {}, b.home);
    expect(r.code, r.out).toBe(0);
    for (const [path, body] of Object.entries(FILES)) expect(readFileSync(join(b.home, 'got', path)).equals(body), path).toBe(true);
    const saved = readFileSync(join(b.home, `${b.id}.terms.json`), 'utf8');
    for (const secret of b.secrets) for (const text of [r.out, saved]) expect(text).not.toContain(secret);
  }, 60_000);

  it('takes no hashes for terms: it saves nothing, says where the copy is, and works once it is given', async () => {
    const b = await bought('buy');
    const away = join(at, 'away');
    mkdirSync(away);
    cpSync(b.work, join(away, `${b.id}.work.json`));
    const r = await run(['open', `${b.id}.work.json`, 'got'], {}, away);
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/delete.* the terms.* once a deal is final[\s\S]*--deal <the folder/);
    expect(readdirSync(away)).toEqual([`${b.id}.work.json`]);
    const found = await run(['open', `${b.id}.work.json`, 'got', '--deal', b.keys], {}, away);
    expect(found.code, found.out).toBe(0);
  }, 60_000);

  it('opens nothing of a private deal from the operators, and reads the terms from the buyer\'s key store', async () => {
    const [buyer, seller] = [agentOf('buyer-1'), agentOf('seller-1')];
    const offer = (await seller.offerPrivate({
      level: 'private', clubId: world.info.clubId, seller: seller.address, buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
      adjudicators: Object.fromEntries(world.info.adjudicators.map((a, i) => [['primary', 'fallback', 'appeal'][i], a.address])), price: { token: 'tUSD', amount: '1000000' },
      deliverable: { kind: 'dataset', description: 'A private flight', format: 'application/json' }, acceptance: { deterministicChecks: [CHECK], rubric: { criteria: [], passThreshold: 0 } },
      timing: { offerExpiresInSec: 60, fundWithinSec: 90, deliverWithinSec: 600, judgeWithinSec: LEAST_WINDOW_SEC, fallbackWithinSec: LEAST_WINDOW_SEC },
    } as J)) as J;
    const terms = await buyer.openTerms(offer.id);
    const home = join(at, 'buyer');
    mkdirSync(join(home, 'keys'), { recursive: true });
    writeFileSync(join(home, 'keys', `${offer.id}.work`), '{}');
    const before = await run(['open', `keys/${offer.id}.work`, 'got'], {}, home);
    expect(before).toMatchObject({ code: 2, out: expect.stringContaining('does not show its terms in the open, as for a private deal') });
    writeFileSync(join(home, 'keys', `${buyer.address.toLowerCase()}.json`), JSON.stringify({ commitmentId: offer.id, privateKey: 'SECRET', checked: { terms } }));
    const after = await run(['open', `keys/${offer.id}.work`, 'got'], {}, home);
    expect(after.out).toContain('copied from your own files and checked against its ID');
    expect(after.out).not.toContain('SECRET');
  }, 60_000);

  it('finds the key store from inside its -files folder, and the deal of a renamed work file', async () => {
    const b = await bought('buy');
    const inside = await run(['open', `${b.id}.work.json`, '../got-inside'], {}, dirname(b.work));
    expect(inside.code, inside.out).toBe(0);
    const away = join(at, 'away');
    mkdirSync(away);
    cpSync(b.work, join(away, 'flight.json'));
    cpSync(b.keys, join(away, 'keys'), { recursive: true });
    writeFileSync(join(away, 'keys/other.json'), JSON.stringify({ commitmentId: `0x${'ab'.repeat(32)}`, checked: { terms: {} } }));
    const renamed = await run(['open', 'flight.json', 'got', '--deal', 'keys/'], {}, away);
    expect(renamed.code, renamed.out).toBe(0);
    for (const [path, body] of Object.entries(FILES)) expect(readFileSync(join(away, 'got', path)).equals(body), path).toBe(true);
    const key = join(away, 'keys', `${b.address}.json`);
    const { commitmentId, ...rest } = JSON.parse(readFileSync(key, 'utf8')) as J;
    expect(commitmentId).toBe(b.id);
    writeFileSync(key, JSON.stringify(rest));
    rmSync(join(away, `${b.id}.terms.json`));
    expect((await run(['open', 'flight.json', 'got-again', '--deal', 'keys'], {}, away)).code).toBe(0);
    writeFileSync(join(away, 'flight.json'), '{}');
    expect(await run(['open', 'flight.json', 'got2', '--deal', 'keys'], {}, away)).toMatchObject({ code: 2, out: expect.stringContaining('none of the 2 deals in keys was delivered with this file') });
  }, 60_000);

  it('refuses another deal\'s work, by the hash the operators recorded', async () => {
    const b = await bought('buy');
    writeFileSync(b.work, `${readFileSync(b.work, 'utf8')} `);
    expect(await run(['open', b.work, 'got'], {}, b.home)).toMatchObject({ code: 1, out: expect.stringContaining('is not the file that was delivered in this deal') });
    expect(existsSync(join(b.home, 'got'))).toBe(false);
  }, 60_000);
});

describe('an operator that lies', () => {
  beforeAll(freshWorld);

  it('cannot pass made-up checks off as the terms of the deal', async () => {
    const { id } = await fundedDeal();
    const real = (await (await fetch(`${world.info.operators[0]}/v1/commitments/${id}/terms`)).json()) as J;
    const { jcsHash } = await import('./verify.ts');
    const hashes = { deliverableHash: jcsHash(real.deliverable), acceptanceHash: jcsHash(real.acceptance) };
    put(FILES);
    for (const shape of [{ prunedTerms: hashes }, { privateTerms: { deliverable: { hash: hashes.deliverableHash }, acceptance: { hash: hashes.acceptanceHash } } }]) {
      const liar = await operatorThat((path, _m, body) => (path.endsWith('/terms') && body ? { ...body, ...shape, acceptance: { ...body.acceptance, deterministicChecks: [{ ...CHECK, stores: ['https://evil.example/'] }] } } : undefined));
      const r = await run(['plan', 'flight-42', id], { HOLDBACK_OPERATORS: liar });
      expect(r.code, r.out).toBe(2);
      expect(readdirSync(at)).not.toContain(`${id}.terms.json`);
      const other = await run(['plan', 'flight-42', id], { HOLDBACK_OPERATORS: `${liar},${world.info.operators[1]}` });
      expect(other.code, other.out).toBe(0);
      expect(readFileSync(join(at, `${id}.terms.json`), 'utf8')).not.toContain('evil.example');
      rmSync(join(at, `${id}.terms.json`));
    }
  }, 60_000);

  it.each(['prunedTerms', 'privateTerms'] as const)('cannot be helped by a buyer whose terms file carries real hashes in %s beside made-up checks', async (field) => {
    const { id } = await fundedDeal();
    const { jcsHash } = await import('./verify.ts');
    const real = (await (await fetch(`${world.info.operators[0]}/v1/commitments/${id}/terms`)).json()) as J;
    const [d, a] = [jcsHash(real.deliverable), jcsHash(real.acceptance)];
    const hashes = field === 'prunedTerms' ? { deliverableHash: d, acceptanceHash: a } : { deliverable: { hash: d }, acceptance: { hash: a } };
    put(FILES);
    writeFileSync(join(at, 'forged.json'), JSON.stringify({ ...real, [field]: hashes, acceptance: { ...real.acceptance, deterministicChecks: [{ ...CHECK, id: 'made-up' }] } }));
    for (const args of [['plan', 'flight-42', 'forged.json'], ['pack', 'forged.json', 'flight-42', 'packed', '--bucket', BUCKET], ['deliver', 'forged.json', 'packed']]) {
      const r = await run(args, { ...STORE_KEYS, HOLDBACK_KEY: account('seller-1').privateKey });
      expect(r, args[0]!).toMatchObject({ code: 2, out: expect.stringMatching(/forged\.json holds hashes of the terms \((pruned|private)Terms\), so its text cannot be trusted[\s\S]*ID/) });
    }
    expect(existsSync(join(at, 'packed'))).toBe(false);
    expect(store.puts).toEqual([]);
  }, 60_000);

  it('cannot make deliver say "Delivered" for a delivery it kept to itself', async () => {
    const { id } = await fundedDeal();
    put(FILES);
    expect((await run(['pack', id, 'flight-42', 'packed', '--bucket', BUCKET], STORE_KEYS)).code).toBe(0);
    const swallow = (target?: string) => operatorThat((path, method) => (method === 'POST' && path.endsWith('/deliveries') ? { escrowState: 'Delivered' } : undefined), target);
    const state = () => agentOf('seller-1').trusted<string>(`/v1/commitments/${id}`, (x) => x.escrowState);
    const deliver = async (operators: string[]) => {
      const said: string[] = [];
      const code = await main(['deliver', join(at, `${id}.terms.json`), join(at, 'packed')], { fetch: store.fetch, env: { HOLDBACK_KEY: account('seller-1').privateKey, HOLDBACK_OPERATORS: operators.join(',') }, say: (l) => void said.push(l), err: (l) => void said.push(l), seenMs: 300 });
      return { code, said: said.join('\n') };
    };
    const both = await deliver([await swallow(), await swallow(world.info.operators[1])]);
    expect(both.code, both.said).toBe(2);
    expect(both.said).toMatch(/not every operator shows the delivery[\s\S]*run the same command again/i);
    expect(await state()).toBe('Held');
    const one = await deliver([await swallow(), world.info.operators[1]!]);
    expect(one.code, one.said).toBe(0);
    expect(await state()).not.toBe('Held');
  }, 60_000);
});

describe('what a folder may hold', () => {
  it('names two files that differ only by case, where the disk keeps both', () => {
    put({ 'a.txt': 'x' }, 'case');
    const there = readdirSync(join(at, 'case')).length;
    writeFileSync(join(at, 'case/A.txt'), 'y');
    if (readdirSync(join(at, 'case')).length === there) return;
    expect(refusedLines(scanFolder(join(at, 'case')).refused).join('\n')).toContain('only by capital letters');
  });

  it.each([['photos/img 1.jpg', 'photos/img_1.jpg'], ['été/vidéo.mp4', 'ete/video.mp4'], ['..a/b.', 'a/b'], ['日本/x', '_/x']])('suggests a name that is taken for %s', (path, better) => {
    expect(safePath(path)).toBe(better);
  });

  it('says how to get under each limit', () => {
    const file = (path: string, bytes: number) => ({ path, bytes, open: () => null as never });
    const many = limitLines({ files: Array.from({ length: 1001 }, (_, i) => file(`photos/${i}.jpg`, 10)), bytes: 10_010 }).join('\n');
    expect(many).toContain('tar -cf photos.tar photos');
    expect(many).not.toContain('To fix the size');
    expect(limitLines({ files: [file('video.mp4', 600_000_000)], bytes: 600_000_000 }).join('\n')).toMatch(/video\.mp4 600\.0 MB\nTo fix the size: cut video\.mp4 into parts/);
    expect(limitLines({ files: [file('a.mp4', 200_000_000), file('b.mp4', 200_000_000)], bytes: 400_000_000 }).join('\n')).toContain('split the folder into 2 or more deals');
  });
});
