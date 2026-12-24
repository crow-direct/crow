import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { filesWindowSec, httpsFileStore } from '@holdback/judgment';
import { startSimWorld, testAccount } from '@holdback/operator';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Agent } from './agent.ts';
import { checkDelivery } from './check-delivery.ts';
import { lockedStore, openFrom, packWithOwner, STORE, type PackOver } from './files-store-kit.ts';
import { filesIn, LEAST_WINDOW_SEC, planLines, uploadLinks } from './pack-files.ts';
import { linksFor, main as linksMain, presign } from './upload-links.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const root = mkdtempSync(join(tmpdir(), 'files-commands-'));
let n = 0;
let at: string;
const store = await lockedStore();
const { held, puts } = store;
const viaLocal = store.fetch;
afterAll(() => {
  store.close();
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  at = join(root, String(++n));
  mkdirSync(at);
  store.reset();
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

const pack = (over: PackOver = {}) => packWithOwner(at, store, now, over);
const ready = () => [termsFile(), dataFile(), folder()];
const open = (over: Parameters<typeof openFrom>[2] = {}) => openFrom(at, store, over);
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
    expect(readdirSync(at).sort()).toEqual(['data.json', 'flight', 'got', 'links.txt', 'packed', 'terms.json']);
  });

  it('never says or stores the secret in the upload link', async () => {
    ready();
    store.grant = 'ended';
    const failed = await pack().catch((e: Error) => ({ code: 2, said: e.message }));
    expect(failed.said).toContain('files.example.com refused a piece (status 403)');
    store.grant = 's3cret';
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
    store.failPuts = 3;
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
    const first = await pack({ links: 'none' });
    expect(first.code).toBe(2);
    expect(first.said).toContain('Next: send ');
    expect(puts).toEqual([]);
    for (const hex of readdirSync(join(at, 'packed/pieces'))) held.set(`/deal-42/${hex}`, readFileSync(join(at, 'packed/pieces', hex)));
    expect((await pack({ links: 'none' })).code).toBe(0);
  });

  it('says so when another check in the terms refuses the delivery', async () => {
    termsFile();
    dataFile('{"order":8}');
    folder();
    const { code, said } = await pack();
    expect(code).toBe(1);
    expect(said).toContain('The required check order fails');
    expect(said).toContain('Nothing was uploaded.');
    expect(puts).toEqual([]);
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

  it.each<[string, () => PackOver, RegExp]>([
    ['deliverBy has passed', () => ({ now: () => T }), /deliverBy .* has passed/],
    ['the output is inside the folder', () => ({ out: join(at, 'flight/packed') }), /inside the folder to pack/],
    ['the output is another folder', () => (mkdirSync(join(at, 'packed')), {}), /was not made by this command/],
    ['a file is empty', () => (writeFileSync(join(at, 'flight/none.txt'), ''), {}), /none\.txt is empty/],
    ['a name has a space', () => (writeFileSync(join(at, 'flight/a b.txt'), 'x'), {}), /a b\.txt: a name may hold only letters .* for example to a_b\.txt/],
    ['an entry is a link', () => (symlinkSync('/etc/hosts', join(at, 'flight/hosts')), {}), /hosts is a link/],
    ['the data already holds a list', () => (dataFile('{"order":7,"evidence":{"files":1}}'), {}), /already holds something/],
    ['the data holds a number JSON rounds', () => (dataFile('{"order":7,"t_ns":1797410587123456789}'), {}), /cannot keep the number 1797410587123456789 at "t_ns" exactly/],
    ['an upload link is not https', () => ({ links: (name) => `http://files.example.com/x/${name}` }), /must be https/],
    ['an upload link names no piece', () => ({ links: () => STORE }), /must end in the name of a piece/],
    ['a piece has no upload link', () => ({ links: (name) => `${STORE}${'0'.repeat(56)}${name.slice(0, 8)}` }), /no link to files\.example\.com for 3 of the pieces/],
  ])('refuses when %s', async (_name, change, message) => {
    ready();
    await expect(pack(change())).rejects.toThrow(message);
    expect(puts).toEqual([]);
  });

  it('refuses to send a packed folder for files that changed since', async () => {
    ready();
    await pack({ links: 'none' });
    writeFileSync(join(at, 'flight/log/flight.csv'), 't_ms,alt\n0,2\n');
    await expect(pack()).rejects.toThrow(/are not the ones packed/);
    expect(puts).toEqual([]);
  });

  it('names the files it leaves out', () => {
    const dir = folder({ ...FILES, '.DS_Store': 'x' });
    const found = filesIn(dir);
    expect(found.left).toEqual(['.DS_Store']);
    expect(planLines(found).join('\n')).toContain('judgeWithinSec 120');
    for (const path of Object.keys(FILES)) expect(planLines(found).join('\n')).toContain(path);
  });

  it('signs links as Amazon documents them, one for each name, and refuses any other name', () => {
    const example = { keyId: 'AKIAIOSFODNN7EXAMPLE', secret: ['wJalrXUtnFEMI', 'K7MDENG', 'bPxRfiCYEXAMPLEKEY'].join('/'), region: 'us-east-1', at: new Date('2013-05-24T00:00:00Z'), expiresSec: 86_400 };
    expect(presign('GET', 'https://examplebucket.s3.amazonaws.com/test.txt', {}, example)).toMatch(/X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404$/);
    const name = 'ab'.repeat(32);
    const [link] = linksFor(`${name}\n`, STORE, example);
    expect(uploadLinks(link!)).toMatchObject([{ host: 'files.example.com', target: STORE, hex: name, headers: { 'x-amz-checksum-sha256': Buffer.from(name, 'hex').toString('base64') } }]);
    for (const bad of ['', '../other', `${name}\n${name}`, name.toUpperCase()]) expect(() => linksFor(bad, STORE, example), bad).toThrow(/names file/);
    for (const bad of ['http://a.example/b/', 'https://a.example/b', 'https://a.example/b/../c/', 'https://a.example/b/?x=1/', 'https://a.example/']) expect(() => linksFor(name, bad, example), bad).toThrow(/folder address/);
  });

  it('makes links only with keys from the environment', () => {
    writeFileSync(join(at, 'pieces.txt'), 'ab'.repeat(32));
    const run = (env: Record<string, string>, ...more: string[]) => linksMain([join(at, 'pieces.txt'), STORE, ...more], env);
    expect(run({})).toBe(2);
    expect(run({ HOLDBACK_STORE_KEY_ID: 'id', HOLDBACK_STORE_SECRET: 'k' })).toBe(0);
    expect(run({ HOLDBACK_STORE_KEY_ID: 'id', HOLDBACK_STORE_SECRET: 'k' }, '--hours', '169')).toBe(2);
  });

  it.each([['1.50'], ['1e3'], ['-0.25'], ['0.000001'], ['12345678.125'], ['0']])('keeps the number %s in --data', async (number) => {
    ready();
    dataFile(`{"order":7,"n":${number}}`);
    expect((await pack({ links: 'none' })).said).toContain('Next: send');
    expect(JSON.parse(readFileSync(join(at, 'packed/delivery.json'), 'utf8')).n).toBe(Number(number));
  });

  it('keeps a delivery file the seller signed by hand, when it runs without --data', async () => {
    ready();
    await pack({ links: 'none' });
    const file = join(at, 'packed/delivery.json');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), signature: 'x' }));
    await expect(pack()).rejects.toThrow(/does not hold what .* holds now, so nothing was sent/);
    expect((await pack({ data: undefined as never })).code).toBe(0);
    expect(JSON.parse(readFileSync(file, 'utf8')).signature).toBe('x');
  });

  it('refuses an output folder packed for other terms, so no two deals share a key', async () => {
    ready();
    expect((await pack()).code).toBe(0);
    termsFile({ check: { stores: [STORE, 'https://copy.example.org/'] } });
    await expect(pack()).rejects.toThrow(/was packed for other terms/);
  });

  it('keeps nothing when a file changes while it is packed', async () => {
    termsFile({ check: { maxBytes: 20_000_000 }, primarySec: 200, fallbackSec: 200 });
    dataFile();
    const file = join(folder({ 'a.bin': Buffer.alloc(20_000_000, 1) }), 'a.bin');
    const fd = openSync(file, 'r+');
    let tick = 0;
    const writer = setInterval(() => writeSync(fd, Buffer.from(String(++tick).padStart(8, '0')), 0, 8, 19_999_000), 1);
    try {
      await expect(pack({ links: 'none' })).rejects.toThrow(/a file changed while it was being packed/);
    } finally {
      clearInterval(writer);
      closeSync(fd);
    }
    expect(readdirSync(at).filter((f) => f.startsWith('packed'))).toEqual([]);
  });

  it('cleans up the opened files a stopped run left, and nothing else', async () => {
    ready();
    await pack();
    const mine = ['got.part-Ab12Cd', 'got.part-backup', 'got.part-notes'];
    const left = `part-${'0f'.repeat(16)}`;
    for (const name of [...mine, `got.${left}`, `other.${left}`]) mkdirSync(join(at, name));
    expect((await open()).code).toBe(0);
    expect(readdirSync(at).filter((f) => f.includes('.part-')).sort()).toEqual([...mine, `other.${left}`].sort());
  });

  it('gives the buyer nothing until every piece is there, then fetches only the rest', async () => {
    ready();
    await pack();
    const [path, body] = [...held][1]!;
    held.delete(path);
    const first = await open();
    expect(first.code).toBe(2);
    expect(first.said).toContain('no store holds 1 of them');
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
    await pack({ links: 'none' });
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
