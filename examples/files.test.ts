import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { httpsFileStore } from '@holdback/judgment';
import { startSimWorld, testAccount, type SimWorld } from '@holdback/operator';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Agent } from './agent.ts';
import { HOST, lockedStore, STORE } from './files-store-kit.ts';
import { limitLines, refusedLines } from './files.ts';
import { LEAST_WINDOW_SEC, safePath, scanFolder } from './pack-files.ts';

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

beforeAll(async () => {
  store = await lockedStore();
  world = await startSimWorld({ env: {}, onError: () => {}, files: { read: httpsFileStore(store.fetch), sellers: [testAccount('seller-1').address] } });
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

const run = (args: string[], env: Record<string, string> = {}) =>
  new Promise<{ code: number | null; out: string }>((done) => {
    const p = spawn(process.execPath, ['--import', join(root, 'hosts.mjs'), 'files.mjs', ...args], { cwd: at, env: { PATH: process.env['PATH'] ?? '', HOLDBACK_OPERATORS: world.info.operators.join(','), ...env } });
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

describe('files.mjs, the built download, in a folder with no checkout (crow#1315)', () => {
  it('sells and opens a folder of files, by the deal ID alone', async () => {
    const { buyer, id } = await fundedDeal();
    put(FILES);
    const packed = await run(['pack', id, 'flight-42', 'packed', '--bucket', BUCKET], STORE_KEYS);
    expect(packed.code, packed.out).toBe(0);
    expect(packed.out).toContain(`Next: node files.mjs deliver ${id} packed`);
    const noKey = await run(['deliver', id, 'packed']);
    expect(noKey).toMatchObject({ code: 2, out: expect.stringContaining('set HOLDBACK_KEY') });
    const delivered = await run(['deliver', id, 'packed'], { HOLDBACK_KEY: account('seller-1').privateKey });
    expect(delivered.code, delivered.out).toBe(0);
    expect((await buyer.waitFor(id, ['Released', 'Refunded'])).escrowState).toBe('Released');
    expect(await run(['deliver', id, 'packed'], { HOLDBACK_KEY: account('seller-1').privateKey })).toMatchObject({ code: 2, out: expect.stringContaining('the deal is Released, and a deal takes one delivery') });
    writeFileSync(join(at, `${id}.work.json`), await buyer.openDelivery(id));
    const opened = await run(['open', `${id}.work.json`, 'bought']);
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
