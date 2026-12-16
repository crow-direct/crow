import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { filesWindowSec, httpsFileStore } from '@holdback/judgment';
import { startSimWorld, testAccount } from '@holdback/operator';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Agent } from './agent.ts';
import { checkDelivery } from './check-delivery.ts';
import { openFiles } from './open-files.ts';
import { filesIn, LEAST_WINDOW_SEC, packFolder, planLines, uploadLink } from './pack-files.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const STORE = 'https://files.example.com/deal-42/';
const LINK = 'https://files.example.com/deal-42/?grant=s3cret';
const root = mkdtempSync(join(tmpdir(), 'files-commands-'));
let n = 0;
let at: string;
beforeEach(() => {
  at = join(root, String(++n));
  mkdirSync(at);
});

const held = new Map<string, Buffer>();
const puts: string[] = [];
let failPuts = 0;
let grant = 's3cret';
const server: Server = createServer(async (req, res) => {
  const url = new URL(req.url!, 'http://store');
  const answer = (status: number, body?: Buffer) => void res.writeHead(status).end(body);
  if (req.method === 'GET') return held.has(url.pathname) ? answer(200, held.get(url.pathname)) : answer(404);
  if (req.method !== 'PUT') return answer(405);
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = Buffer.concat(chunks);
  puts.push(url.pathname);
  if (url.searchParams.get('grant') !== grant) return answer(403);
  if (failPuts > 0) return (failPuts--, answer(503));
  if (held.has(url.pathname)) return answer(409);
  if (createHash('sha256').update(body).digest('hex') !== url.pathname.split('/').at(-1)) return answer(400);
  held.set(url.pathname, body);
  answer(201);
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const viaLocal = ((input: string, init?: RequestInit) => fetch(input.replace('https://files.example.com', local), init)) as typeof fetch;
afterAll(() => {
  server.close();
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  held.clear();
  puts.length = 0;
  failPuts = 0;
  grant = 's3cret';
});

const PHOTO = Buffer.from(Uint8Array.from({ length: 1_500_000 }, (_, i) => (i * i) & 0xff));
const FILES: Record<string, Buffer> = { 'log/flight.csv': Buffer.from('t_ms,alt\n0,1\n'), 'photos/a.jpg': PHOTO, 'photos/b.jpg': PHOTO.subarray(7) };
const TOTAL = Object.values(FILES).reduce((sum, b) => sum + b.length, 0);

function folder(files: Record<string, Buffer | string> = FILES): string {
  const dir = join(at, 'flight');
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  return dir;
}

const CHECK = { id: 'files', type: 'files_present', required: true, list: '/evidence/files', stores: [STORE], maxBytes: TOTAL, maxFiles: 3 };
const ORDER = { id: 'order', type: 'json_schema', required: true, schema: { type: 'object', required: ['order'], properties: { order: { const: 7 } } } };
const WINDOW = filesWindowSec(TOTAL);
const T = Date.parse('2026-12-20T10:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const now = () => T - 60_000;

function termsFile(over: { check?: object; primarySec?: number; fallbackSec?: number; format?: string; rubric?: object } = {}): string {
  const judgeBy = T + (over.primarySec ?? WINDOW) * 1000;
  const terms = {
    deliverable: { format: over.format ?? 'application/json' },
    acceptance: { deterministicChecks: [ORDER, { ...CHECK, ...over.check }], rubric: over.rubric ?? { criteria: [], passThreshold: 0 } },
    timing: { deliverBy: iso(T), judgeBy: iso(judgeBy), fallbackBy: iso(judgeBy + (over.fallbackSec ?? WINDOW) * 1000) },
  };
  const path = join(at, 'terms.json');
  writeFileSync(path, JSON.stringify(terms));
  return path;
}
function dataFile(text = '{"order":7,"evidence":{"drone":"x"}}'): string {
  const path = join(at, 'data.json');
  writeFileSync(path, text);
  return path;
}

async function pack(over: Partial<Parameters<typeof packFolder>[0]> = {}) {
  const said: string[] = [];
  const o = { terms: join(at, 'terms.json'), folder: join(at, 'flight'), out: join(at, 'packed'), data: join(at, 'data.json'), links: [LINK], fetch: viaLocal, say: (l: string) => void said.push(l), now, waitMs: 1, ...over };
  return { code: await packFolder(o), said: said.join('\n') };
}
const ready = () => [termsFile(), dataFile(), folder()];
async function open(over: Partial<Parameters<typeof openFiles>[0]> = {}) {
  const said: string[] = [];
  const code = await openFiles({ terms: join(at, 'terms.json'), delivery: join(at, 'packed/delivery.json'), folder: join(at, 'got'), fetch: viaLocal, say: (l) => void said.push(l), waitMs: 1, ...over });
  return { code, said: said.join('\n') };
}
const sameAsSent = (dir: string) => {
  for (const [path, body] of Object.entries(FILES)) expect(readFileSync(join(dir, path)).equals(body), path).toBe(true);
};

describe('pack-files and open-files on a local store (crow#1286)', () => {
  it('packs, uploads, checks and opens a folder of files', async () => {
    ready();
    const { code, said } = await pack();
    expect(code, said).toBe(0);
    expect(said).toContain('Ready. Deliver this file before 2026-12-20T10:00:00.000Z');
    const delivery = JSON.parse(readFileSync(join(at, 'packed/delivery.json'), 'utf8'));
    expect(delivery).toMatchObject({ order: 7, evidence: { drone: 'x', files: { format: 'packed-files-1' } } });
    expect([...held.keys()].sort()).toEqual(delivery.evidence.files.pieces.map((p: string) => `/deal-42/${p.slice(7)}`).sort());
    expect(statSync(join(at, 'packed')).mode & 0o077).toBe(0);
    expect(statSync(join(at, 'packed/delivery.json')).mode & 0o077).toBe(0);
    expect((await open()).code).toBe(0);
    sameAsSent(join(at, 'got'));
    expect(readdirSync(at).sort()).toEqual(['data.json', 'flight', 'got', 'packed', 'terms.json']);
  });

  it('never says or stores the secret in the upload link', async () => {
    ready();
    grant = 'ended';
    const failed = await pack().catch((e: Error) => ({ code: 2, said: e.message }));
    expect(failed.said).toContain('files.example.com refused a piece (status 403)');
    grant = 's3cret';
    const { said } = await pack();
    for (const text of [failed.said, said, readFileSync(join(at, 'packed/uploaded.txt'), 'utf8'), readFileSync(join(at, 'packed/delivery.json'), 'utf8')]) expect(text).not.toContain('s3cret');
  });

  it('carries on after a stop, sends only what is missing and keeps the same pieces', async () => {
    ready();
    let sends = 0;
    const refuseThird = ((input: string, init?: RequestInit) => (init?.method === 'PUT' && ++sends > 2 ? Promise.resolve(new Response(null, { status: 403 })) : viaLocal(input, init))) as typeof fetch;
    await expect(pack({ fetch: refuseThird })).rejects.toThrow(/run the same command again/);
    const first = readFileSync(join(at, 'packed/delivery.json'), 'utf8');
    const before = held.size;
    expect(before).toBeGreaterThan(0);
    puts.length = 0;
    expect((await pack()).code).toBe(0);
    expect(puts.length).toBe(held.size - before);
    expect(readFileSync(join(at, 'packed/delivery.json'), 'utf8')).toBe(first);
  });

  it('tries again when the store is busy, and takes "already held" as sent', async () => {
    ready();
    failPuts = 3;
    expect((await pack()).code).toBe(0);
    rmSync(join(at, 'packed/uploaded.txt'));
    expect((await pack()).code).toBe(0);
  });

  it('does not call a delivery ready while a piece is missing, and sends it again', async () => {
    ready();
    await pack();
    held.delete([...held.keys()][0]!);
    const missing = await pack();
    expect(missing.code).toBe(2);
    expect(missing.said).toMatch(/Do not deliver yet: no store the terms name holds piece \d of 3/);
    expect((await pack()).code).toBe(0);
  });

  it('is not ready when a store is slower than an adjudicator waits, or deliverBy passes on the way', async () => {
    ready();
    const slow = ((input: string, init?: RequestInit) => (init?.method === 'PUT' ? viaLocal(input, init) : new Promise<Response>((_, reject) => init!.signal!.addEventListener('abort', () => reject(new Error('late')))))) as typeof fetch;
    const late = await pack({ fetch: slow, readMs: 20 });
    expect(late.code).toBe(2);
    expect(late.said).toContain('does not serve a piece within 0.02 s');
    let reads = 0;
    const passed = await pack({ now: () => (reads++ === 0 ? now() : T) });
    expect(passed.code).toBe(2);
    expect(passed.said).toContain('Too late: deliverBy');
    expect(passed.said).not.toContain('Ready.');
  });

  it('leaves the upload to the seller when it has no link, then checks it', async () => {
    ready();
    const first = await pack({ links: [] });
    expect(first.code).toBe(2);
    expect(first.said).toContain('No upload link is set');
    expect(puts).toEqual([]);
    for (const hex of readdirSync(join(at, 'packed/pieces'))) held.set(`/deal-42/${hex}`, readFileSync(join(at, 'packed/pieces', hex)));
    expect((await pack({ links: [] })).code).toBe(0);
  });

  it('says so when another check in the terms refuses the delivery', async () => {
    termsFile();
    dataFile('{"order":8}');
    folder();
    const { code, said } = await pack();
    expect(code).toBe(1);
    expect(said).toContain('The required check order fails');
    expect(said).not.toContain('Ready.');
  });

  it.each<[string, Parameters<typeof termsFile>[0], RegExp]>([
    ['the primary has one second too few', { primarySec: WINDOW - 1 }, new RegExp(`the primary adjudicator needs ${WINDOW} s .* from deliverBy to judgeBy: agree a later judgeBy`)],
    ['the fallback has one second too few', { fallbackSec: WINDOW - 1 }, new RegExp(`the fallback adjudicator needs ${WINDOW} s .* agree a later fallbackBy`)],
    ['maxBytes is far above the files', { check: { maxBytes: 200_000_000 } }, /or lower maxBytes to the [\d,]+ bytes these files hold, which need \d+ s/],
    ['there are too many bytes', { check: { maxBytes: TOTAL - 1 } }, /the files hold [\d,]+ bytes, and the terms take/],
    ['there are too many files', { check: { maxFiles: 2 } }, /the folder holds 3 files, and the terms take 2/],
    ['the delivery is not JSON', { format: 'text/csv' }, /the terms ask for text\/csv/],
    ['a rubric would send the key to the judges', { rubric: { criteria: [{}], passThreshold: 1 } }, /needs terms with no rubric/],
  ])('refuses before packing when %s', async (_name, over, message) => {
    ready();
    termsFile(over);
    await expect(pack()).rejects.toThrow(message);
    expect(existsSync(join(at, 'packed'))).toBe(false);
    expect(puts).toEqual([]);
  });

  it.each<[string, () => Partial<Parameters<typeof packFolder>[0]>, RegExp]>([
    ['deliverBy has passed', () => ({ now: () => T }), /deliverBy .* has passed/],
    ['the output is inside the folder', () => ({ out: join(at, 'flight/packed') }), /inside the folder to pack/],
    ['the output is another folder', () => (mkdirSync(join(at, 'packed')), {}), /was not made by this command/],
    ['a file is empty', () => (writeFileSync(join(at, 'flight/none.txt'), ''), {}), /none\.txt is empty/],
    ['a name has a space', () => (writeFileSync(join(at, 'flight/a b.txt'), 'x'), {}), /a b\.txt: a path is relative/],
    ['an entry is a link', () => (symlinkSync('/etc/hosts', join(at, 'flight/hosts')), {}), /hosts is a link/],
    ['the data already holds a list', () => (dataFile('{"order":7,"evidence":{"files":1}}'), {}), /already holds something/],
    ['the data holds a number JSON rounds', () => (dataFile('{"order":7,"t_ns":1797410587123456789}'), {}), /t_ns.*write it as a string/],
    ['the upload link is not https', () => ({ links: ['http://files.example.com/x/'] }), /must be https/],
  ])('refuses when %s', async (_name, change, message) => {
    ready();
    await expect(pack(change())).rejects.toThrow(message);
    expect(puts).toEqual([]);
  });

  it('refuses to send a packed folder for files that changed since', async () => {
    ready();
    await pack({ links: [] });
    writeFileSync(join(at, 'flight/log/flight.csv'), 't_ms,alt\n0,2\n');
    await expect(pack()).rejects.toThrow(/are not the ones packed/);
    expect(puts).toEqual([]);
  });

  it('names the files it leaves out', () => {
    const dir = folder({ ...FILES, '.DS_Store': 'x' });
    const found = filesIn(dir);
    expect(found.left).toEqual(['.DS_Store']);
    expect(planLines(found).join('\n')).toContain('judgeWithinSec 120');
  });

  it('keeps the query of an upload link after the piece name', () => {
    expect(uploadLink(LINK).url('ab')).toBe('https://files.example.com/deal-42/ab?grant=s3cret');
    for (const bad of ['x', 'https://u:p@files.example.com/a/', 'https://files.example.com/a', 'https://files.example.com/a/#b']) expect(() => uploadLink(bad), bad).toThrow();
  });

  it('gives the buyer nothing until every piece is there, then fetches only the rest', async () => {
    ready();
    await pack();
    const [path, body] = [...held][1]!;
    held.delete(path);
    const first = await open();
    expect(first.code).toBe(2);
    expect(first.said).toContain('1 of 3 pieces did not arrive (no store holds a piece)');
    expect(existsSync(join(at, 'got'))).toBe(false);
    held.clear();
    held.set(path, body);
    expect((await open()).code).toBe(0);
    sameAsSent(join(at, 'got'));
  });

  it.each<[string, (list: J) => void, number | RegExp]>([
    ['a file hash is another one', (l) => void (l.files[1].sha256 = `sha256:${'0'.repeat(64)}`), 1],
    ['the key is another one', (l) => void (l.dataKey = 'A'.repeat(43)), 1],
    ['a path climbs out of the folder', (l) => void (l.files[0].path = '../../x'), /a path is relative/],
    ['a path starts at the root', (l) => void (l.files[0].path = '/etc/x'), /a path is relative/],
  ])('writes no file for the buyer when %s', async (_name, change, want) => {
    ready();
    await pack();
    const delivery = JSON.parse(readFileSync(join(at, 'packed/delivery.json'), 'utf8'));
    change(delivery.evidence.files);
    writeFileSync(join(at, 'changed.json'), JSON.stringify(delivery));
    const run = open({ delivery: join(at, 'changed.json') });
    if (typeof want === 'number') expect((await run).code).toBe(want);
    else await expect(run).rejects.toThrow(want);
    expect(readdirSync(at).filter((f) => f === 'got' || f.includes('.part-'))).toEqual([]);
  });

  it('never writes into a folder that is there, or through a link', async () => {
    ready();
    await pack();
    mkdirSync(join(at, 'got'));
    await expect(open()).rejects.toThrow(/is there already/);
    rmSync(join(at, 'got'), { recursive: true });
    symlinkSync(join(at, 'flight'), join(at, 'got'));
    await expect(open()).rejects.toThrow(/is there already/);
    rmSync(join(at, 'got'));
    symlinkSync(join(at, 'flight'), join(at, 'got.pieces'));
    await expect(open()).rejects.toThrow(/is a link/);
  });

  it('check-delivery says the files are not known instead of calling the delivery rejected', async () => {
    ready();
    await pack({ links: [] });
    const r = checkDelivery({ terms: join(at, 'terms.json'), file: join(at, 'packed/delivery.json') });
    expect(r.exitCode).toBe(2);
    expect(r.lines[0]).toContain('Result: not known');
  });

  it('runs from the command line', () => {
    const run = (name: string, args: string[]) => spawnSync(process.execPath, [fileURLToPath(new URL(`./${name}.ts`, import.meta.url)), ...args], { encoding: 'utf8', cwd: at });
    ready();
    expect(run('pack-files', ['plan', 'flight', 'terms.json'])).toMatchObject({ status: 0, stdout: expect.stringContaining('These terms fit these files.') });
    termsFile({ primarySec: 60 });
    expect(run('pack-files', ['plan', 'flight', 'terms.json'])).toMatchObject({ status: 1, stdout: expect.stringContaining('Do not sign these terms') });
    for (const name of ['pack-files', 'open-files']) {
      expect(run(name, ['--help'])).toMatchObject({ status: 0, stdout: expect.stringContaining(`${name}: `) });
      expect(run(name, []).status).toBe(2);
    }
  });
});

describe('one deal with files on SimChain, with both commands (crow#1286)', () => {
  it('is accepted on the smallest windows, paid, and opened by the buyer', async () => {
    const errors: string[] = [];
    const world = await startSimWorld({ env: {}, onError: (e) => void errors.push(e.message), files: { read: httpsFileStore(viaLocal), sellers: [testAccount('seller-1').address] } });
    try {
      const agent = (label: string) => {
        const a = world.info.accounts.find((x) => x.label === label)!;
        return new Agent(world.info.operators, a.privateKey, Buffer.from(a.encryptionSecretKey, 'base64url'));
      };
      const [buyer, seller] = [agent('buyer-1'), agent('seller-1')];
      const [primary, fallback, appeal] = world.info.adjudicators.map((a) => a.address);
      const offer = await seller.offer({
        disclosure: 'public', template: 'checks-only', clubId: world.info.clubId, seller: seller.address,
        buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey }, adjudicators: { primary, fallback, appeal },
        price: { token: 'tUSD', amount: '5000000' }, deliverable: { kind: 'dataset', description: 'One flight: photos and a log', format: 'application/json' },
        checks: [ORDER, CHECK], timing: { offerExpiresInSec: 60, fundWithinSec: 90, deliverWithinSec: 600, judgeWithinSec: LEAST_WINDOW_SEC, fallbackWithinSec: LEAST_WINDOW_SEC },
      });
      await buyer.waitFor(offer.id, ['AcceptedByAdjudicator']);
      expect((await buyer.agreeAndFund(offer.terms, 10_000_000n)).escrowState).toBe('Held');

      writeFileSync(join(at, 'terms.json'), JSON.stringify(offer.terms));
      dataFile();
      folder();
      const packed = await pack({ now: Date.now });
      expect(packed.code, packed.said).toBe(0);
      await seller.deliver(offer.terms, new Uint8Array(readFileSync(join(at, 'packed/delivery.json'))));
      expect((await buyer.waitFor(offer.id, ['Released', 'Refunded'])).escrowState).toBe('Released');

      writeFileSync(join(at, 'work.json'), await buyer.openDelivery(offer.id));
      const opened = await open({ delivery: join(at, 'work.json') });
      expect(opened.code, opened.said).toBe(0);
      sameAsSent(join(at, 'got'));
      expect(errors.filter((e) => !e.includes('are being fetched and checked'))).toEqual([]);
    } finally {
      await world.close();
    }
  }, 60_000);
});
