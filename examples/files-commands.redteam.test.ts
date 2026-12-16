import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { FilesFetch, filesProblem, filesWindowSec } from '@holdback/judgment';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { lockedStore, openFrom, packWithOwner, STORE, type PackOver } from './files-store-kit.ts';
import { filesIn, planLines } from './pack-files.ts';
import { linksFor } from './upload-links.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const root = mkdtempSync(join(tmpdir(), '1308-attack-'));
let n = 0;
let at: string;
const store = await lockedStore();
const { held, puts } = store;
afterAll(() => {
  store.close();
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  at = join(root, String(++n));
  mkdirSync(at);
  store.reset();
});

const FILES: Record<string, Buffer> = { 'log/flight.csv': Buffer.from('t_ms,alt\n0,1\n'), 'photos/a.jpg': randomBytes(1_500_000) };
const TOTAL = Object.values(FILES).reduce((s, b) => s + b.length, 0);
const T = Date.parse('2026-12-20T10:00:00Z');
const CHECK = { id: 'files', type: 'files_present', required: true, list: '/files', stores: [STORE], maxBytes: TOTAL, maxFiles: 1000 };
const ORDER = { id: 'order', type: 'json_schema', required: true, schema: { type: 'object', required: ['order'], properties: { order: { const: 7 } } } };
function terms(check: object = {}, checks: object[] = [ORDER]): void {
  const c = { ...CHECK, ...check };
  const w = filesWindowSec(c.maxBytes) * 1000;
  writeFileSync(join(at, 'terms.json'), JSON.stringify({
    deliverable: { format: 'application/json' }, acceptance: { deterministicChecks: [...checks, c], rubric: { criteria: [], passThreshold: 0 } },
    timing: { deliverBy: new Date(T).toISOString(), judgeBy: new Date(T + w).toISOString(), fallbackBy: new Date(T + 2 * w).toISOString() },
  }));
}
const data = (text: string) => writeFileSync(join(at, 'data.json'), text);
function folder(files: Record<string, Buffer | string> = FILES) {
  for (const [p, b] of Object.entries(files)) {
    mkdirSync(dirname(join(at, 'flight', p)), { recursive: true });
    writeFileSync(join(at, 'flight', p), b);
  }
}
const pack = (over: PackOver = {}) => packWithOwner(at, store, () => T - 60_000, over);
const open = (over: Parameters<typeof openFrom>[2] = {}) => openFrom(at, store, over);
const delivery = (out = 'packed'): J => JSON.parse(readFileSync(join(at, out, 'delivery.json'), 'utf8'));
const ready = () => (terms(), data('{"order":7}'), folder());

describe('attack.pack: the seller', () => {
  it('attack.pack.stale-data: a corrected --data file is used, or refused, on a second run', async () => {
    ready();
    data('{"order":7,"pilot":"WRONG"}');
    expect((await pack()).code).toBe(0);
    data('{"order":7,"pilot":"corrected"}');
    const second = await pack().catch((e: Error) => ({ code: 2, said: e.message }));
    if (second.code === 0) expect(delivery().pilot, second.said).toBe('corrected');
  });
  it('attack.pack.late-check: data that fails a check is refused before any upload', async () => {
    ready();
    data('{"order":8}');
    expect((await pack()).code).toBe(1);
    expect(puts.length).toBe(0);
  });
  it('attack.pack.big-data: a --data file over the 1 MiB delivery limit is refused before any upload', async () => {
    ready();
    data(JSON.stringify({ order: 7, log: 'x'.repeat(1_100_000) }));
    const r = await pack();
    expect(r.code).toBe(1);
    expect(puts.length, r.said).toBe(0);
  });
  it('attack.pack.key-reuse: the same output folder for a second deal gets a new data key', async () => {
    ready();
    await pack();
    const key = delivery().files.dataKey;
    terms({ stores: ['https://files.example.com/deal-43/'] });
    const r = await pack().catch(() => null);
    if (r?.code === 0) expect(delivery().files.dataKey).not.toBe(key);
  });
  it.each([['bytes', 268_435_457, 1], ['files', 1, 1001]])('attack.pack.plan-over-limit: plan does not advise terms an adjudicator declines (%s)', (_n, size, files) => {
    mkdirSync(join(at, 'flight'));
    for (let i = 0; i < files; i++) {
      writeFileSync(join(at, 'flight', `f${i}`), 'x');
      if (size > 1) truncateSync(join(at, 'flight', `f${i}`), size);
    }
    const found = filesIn(join(at, 'flight'));
    const advised = { ...CHECK, maxBytes: found.bytes, maxFiles: found.files.length };
    expect(filesProblem({ deterministicChecks: [advised] } as J)).toBeDefined();
    expect(planLines(found).join('\n')).toMatch(/at most|more than|limit/);
  });
  it('attack.pack.output-inside: an output folder inside the source is refused through a linked path', async () => {
    ready();
    const alias = join(at, 'alias');
    symlinkSync(join(at, 'flight'), alias);
    await expect(pack({ out: join(alias, 'new', 'packed') })).rejects.toThrow(/inside the folder/);
  });
  it('attack.pack.old-key-swept: an output folder let in through a linked path is not packed and sold in the next deal', async () => {
    ready();
    symlinkSync(join(at, 'flight'), join(at, 'alias'));
    await pack({ out: join(at, 'alias', 'new', 'packed') }).catch(() => null);
    expect(filesIn(join(at, 'flight')).files.map((f) => f.path)).not.toContain('new/packed/delivery.json');
  });
  it('attack.pack.reference: terms with a reference check can reach Ready, or are refused before any upload', async () => {
    const ref = Buffer.from('[{"a":"1"}]');
    const hex = createHash('sha256').update(ref).digest('hex');
    terms({}, [ORDER, { id: 'ref', type: 'reference_row_match_min', required: true, reference: { uri: `https://op.example/v1/ciphertext/sha256:${hex}`, sha256: `sha256:${hex}` }, keyColumn: 'a', minBps: 1 }]);
    data('{"order":7}');
    folder();
    const r = await pack();
    if (r.code !== 0) expect(puts.length, r.said).toBe(0);
  });
  it('attack.pack.torn-file: a file rewritten at the same size during packing is not packed as a mix', async () => {
    terms({ maxBytes: 40_000_000 });
    data('{"order":7}');
    const [a, b] = [Buffer.alloc(40_000_000, 1), Buffer.alloc(40_000_000, 2)];
    folder({ 'a.bin': a });
    const running = pack().catch(() => null);
    for (let i = 0; i < 200 && !readdirSync(at).some((f) => f.startsWith('packed.part-') && readdirSync(join(at, f, 'pieces')).length > 3); i++) await new Promise((r) => setTimeout(r, 1));
    writeFileSync(join(at, 'flight/a.bin'), b);
    const r = await running;
    if (r?.code === 0) {
      const hash = (x: Buffer) => `sha256:${createHash('sha256').update(x).digest('hex')}`;
      expect([hash(a), hash(b)]).toContain(delivery().files.files[0].sha256);
    }
  });
  it.each([['a decimal time', '{"order":7,"t":1797410587.123456789}', '1797410587.123456789'], ['a number past the range', '{"order":7,"t":1e400}', '1e400'], ['a repeated key', '{"order":7,"t":"first","t":"second"}', 'first']])('attack.pack.changed-data: %s is kept or refused, never changed in silence', async (_n, text, want) => {
    ready();
    data(text);
    const r = await pack().catch(() => null);
    if (r?.code === 0) expect(readFileSync(join(at, 'packed/delivery.json'), 'utf8').slice(0, 60)).toContain(want);
  });
  it('attack.pack.presigned: links the bucket owner signs for each name work, and each one only for its own name', async () => {
    ready();
    await pack({ links: 'none' });
    const signer = { keyId: 'id', secret: 'k', region: 'auto', at: new Date(T), expiresSec: 3600 };
    const links = new Map(linksFor(readFileSync(join(at, 'packed/pieces.txt'), 'utf8'), STORE, signer).map((l) => [new URL(l).pathname.slice(-64), l]));
    const asS3 = ((i: string, init?: RequestInit) => {
      if (init?.method !== 'PUT') return store.fetch(i, init);
      const name = new URL(i).pathname.slice(-64);
      const signed = i === links.get(name) && (init.headers as Record<string, string>)['x-amz-checksum-sha256'] === Buffer.from(name, 'hex').toString('base64');
      return signed ? store.fetch(`${STORE}${name}?grant=s3cret-${name.slice(0, 8)}`, init) : Promise.resolve(new Response(null, { status: 403 }));
    }) as typeof fetch;
    const r = await pack({ fetch: asS3, links: (name) => links.get(name)! });
    expect(r.code, r.said).toBe(0);
    expect(new Set([...links.values()].map((l) => new URL(l).searchParams.get('X-Amz-Signature'))).size).toBe(links.size);
  });
  it('attack.pack.blip: a store that is slow to read does not make the next run send everything again', async () => {
    ready();
    let down = true;
    store.get = (_p, res) => down && (res.writeHead(503).end(), true);
    expect((await pack()).code).toBe(2);
    down = false;
    puts.length = 0;
    expect((await pack()).code).toBe(0);
    expect(puts.length).toBe(0);
  });
  it('attack.pack.bad-copy: a store that holds a wrong copy of a piece does not block the command for ever', async () => {
    ready();
    await pack({ links: 'none' });
    const [hex] = readdirSync(join(at, 'packed/pieces'));
    held.set(`/deal-42/${hex}`, Buffer.from('half'));
    const r1 = await pack();
    expect(r1.code).toBe(2);
    expect(r1.said).not.toContain('Ready.');
  });
  it('attack.pack.key-in-terminal: no output holds the data key, even when a check on the list fails', async () => {
    const strict = { id: 's', type: 'json_schema', required: true, schema: { type: 'object', properties: { files: { type: 'object', additionalProperties: false, properties: { format: { const: 'x' }, dataKey: { type: 'string', pattern: '^z{2}$', maxLength: 2 } } } } } };
    terms({}, [strict]);
    data('{}');
    folder();
    const r = await pack();
    expect(r.code).toBe(1);
    expect(r.said).not.toContain(delivery().files.dataKey);
  });
  it('attack.pack.lost-answer: an upload that landed before its answer was lost counts as sent', async () => {
    ready();
    const lost = new Set<string>();
    const flaky = (async (i: string, init?: RequestInit) => {
      const r = await store.fetch(i, init);
      if (init?.method === 'PUT' && !lost.has(i)) {
        lost.add(i);
        throw new Error(`timeout ${i}`);
      }
      return r;
    }) as typeof fetch;
    const r = await pack({ fetch: flaky });
    expect(r.code).toBe(0);
    expect(r.said).not.toContain('s3cret');
  });
  const M = 1_048_576;
  it.each([[[1]], [[M - 1]], [[M]], [[M + 1]], [[M, 2 * M]], [[1, M - 1]], [[200_000_000]], [[268_435_456]], [Array.from({ length: 1000 }, () => 7)]])('attack.agree.sizes: what pack-files takes, the adjudicator takes (%j)', async (sizes) => {
    const total = sizes.reduce((a, b) => a + b, 0);
    terms({ maxBytes: total, maxFiles: sizes.length });
    data('{"order":7}');
    folder(Object.fromEntries(sizes.map((s, i) => [`d/f${i}.bin`, Buffer.alloc(s, i + 1)])));
    const r = await pack();
    expect(r.code, r.said).toBe(0);
    const judge = new FilesFetch([{ ...CHECK, maxBytes: total, maxFiles: sizes.length }] as J, readFileSync(join(at, 'packed/delivery.json'), 'utf8'));
    const step = await judge.advance(async (u) => new Uint8Array(held.get(new URL(u).pathname)!), { readTimeoutMs: 10_000, signal: new AbortController().signal });
    expect(step.kind === 'settled' && step.results.get('files')).toMatchObject({ ok: true, bytes: total });
    expect((await open()).code).toBe(0);
  }, 60_000);
});

describe('attack.open: the buyer', () => {
  it.each<[string, (l: J) => void]>([
    ['dot-dot', (l) => void (l.files[0].path = 'a/../../x')], ['backslash', (l) => void (l.files[0].path = '..\\x')], ['drive', (l) => void (l.files[0].path = 'C:/x')],
    ['case clash', (l) => void (l.files[0].path = 'PHOTOS/A.JPG')], ['file and folder', (l) => void (l.files[0].path = 'Photos')], ['unicode', (l) => void (l.files[0].path = 'phot\u00f3')], ['tag', (l) => void (l.files[0].path = 'a\u{E0041}')],
    ['NUL', (l) => void (l.files[0].path = 'a\0b')], ['dotfile', (l) => void (l.files[0].path = '.zshrc')], ['double slash', (l) => void (l.files[0].path = 'a//b')],
    ['huge size', (l) => void (l.files[0].bytes = 2 ** 50)], ['huge piece', (l) => void (l.pieceBytes = 2 ** 31)],
  ])('attack.open.path: refuses %s and writes nothing', async (_n, change) => {
    ready();
    await pack();
    const d = delivery();
    change(d.files);
    writeFileSync(join(at, 'bad.json'), JSON.stringify(d));
    await expect(open({ delivery: join(at, 'bad.json') })).rejects.toThrow();
    expect(readdirSync(at).sort()).toEqual(['bad.json', 'data.json', 'flight', 'links.txt', 'packed', 'terms.json']);
  });
  it.each<[string, (p: string, res: ServerResponse) => boolean]>([
    ['endless', (_p, res) => { res.writeHead(200); const go = (): void => { while (!res.destroyed && res.write(Buffer.alloc(65536))); if (!res.destroyed) res.once('drain', go); }; go(); return true; }],
    ['gzip bomb', (_p, res) => (res.writeHead(200, { 'content-encoding': 'gzip' }).end(gzipSync(Buffer.alloc(100_000_000))), true)],
    ['redirect inside', (_p, res) => (res.writeHead(302, { location: `${store.local}/private` }).end(), true)],
  ])('attack.open.store: %s is cut off, nothing written', async (_n, answer) => {
    ready();
    await pack();
    const seen: string[] = [];
    store.get = (p, res) => (seen.push(p), answer(p, res));
    expect((await open()).code).toBe(2);
    expect(seen).not.toContain('/private');
    expect(existsSync(join(at, 'got'))).toBe(false);
  });
  it('attack.open.dead-store: it stops after a few silent pieces instead of trying every one', async () => {
    terms({ maxBytes: 30 * 1_048_576 });
    data('{"order":7}');
    folder({ 'a.bin': randomBytes(30 * 1_048_576) });
    await pack();
    let reads = 0;
    const dead = (async () => (reads++, Promise.reject(new Error('x')))) as unknown as typeof fetch;
    expect((await open({ fetch: dead })).code).toBe(2);
    expect(reads).toBeLessThan(30);
  });
});

describe('attack.cli', () => {
  it('attack.cli.json: check-delivery --json does not say reject when the files are not known', async () => {
    ready();
    await pack({ links: 'none' });
    const r = spawnSync(process.execPath, [fileURLToPath(new URL('./check-delivery.ts', import.meta.url)), 'terms.json', 'packed/delivery.json', '--json'], { encoding: 'utf8', cwd: at });
    expect(r.status).toBe(2);
    expect(JSON.parse(r.stdout).result).not.toBe('reject');
  });
  it('attack.cli.linked-clone: the command run through a linked path does not exit 0 without doing anything', () => {
    symlinkSync(dirname(fileURLToPath(import.meta.url)), join(at, 'ex'));
    const r = spawnSync(process.execPath, [join(at, 'ex/pack-files.ts'), 'terms.json', 'nope', 'out'], { encoding: 'utf8', cwd: at });
    expect(r.status, `printed: ${JSON.stringify(r.stdout + r.stderr)}`).toBe(2);
  });
});
