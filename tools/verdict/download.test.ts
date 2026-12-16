import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startSimWorld, type SimWorld } from '../../apps/operator/dist/index.js';
import { noticeLines, SAMPLE_REQUEST } from './cli.ts';
import { judgeLists } from '../../examples/signed-verdict.ts';

const built = fileURLToPath(new URL('../../site/verdict.mjs', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'verdict-download-'));
let world: SimWorld;
let n = 0;
let at: string;
const REQUEST = { ...SAMPLE_REQUEST, work: 'A one-page summary of a meeting.', criteria: [{ weight: 1, text: 'The summary names every decision.' }] };
const WORK = '# Summary\n\nWe decided to ship on Friday.\n';

beforeAll(async () => {
  world = await startSimWorld({ env: {}, onError: () => {} });
});
afterAll(async () => {
  await world.close();
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  at = join(root, String(++n));
});

function person(name: string, files: Record<string, string | Uint8Array> = {}) {
  const dir = join(at, name);
  mkdirSync(dir, { recursive: true });
  cpSync(built, join(dir, 'verdict.mjs'));
  for (const [f, body] of Object.entries(files)) writeFileSync(join(dir, f), body);
  const run = (args: string[], api = world.info.operators[0]!) =>
    new Promise<{ code: number | null; out: string }>((done) => {
      const p = spawn(process.execPath, ['verdict.mjs', ...args], { cwd: dir, env: { PATH: process.env['PATH'] ?? '', HOLDBACK_OPERATORS: api } });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      p.on('close', (code) => done({ code, out }));
    });
  return { dir, run, give: (file: string, to: { dir: string }) => cpSync(join(dir, file), join(to.dir, file)) };
}
const request = (over: object = {}) => JSON.stringify({ ...REQUEST, ...over });
const verdictIn = (dir: string) => readdirSync(dir).find((f) => /^verdict-[0-9a-f]{8}-attempt-1\.json$/.test(f))!;
const keysIn = (dir: string) => readdirSync(join(dir, 'verdict-keys')).map((f) => JSON.parse(readFileSync(join(dir, 'verdict-keys', f), 'utf8')));

describe('verdict.mjs, the built download (crow#1223)', () => {
  it('two people, each with their own key, get the same verdict', async () => {
    const buyer = person('buyer');
    const seller = person('seller', { 'request.json': request(), 'work.md': WORK });
    const said: string[] = [];
    const ok = async (who: typeof buyer, code: number, ...args: string[]) => {
      const r = await who.run(args);
      expect(r.code, r.out).toBe(code);
      said.push(r.out);
      return r.out;
    };
    await ok(buyer, 0, 'card');
    buyer.give('buyer.card.json', seller);
    expect(await ok(seller, 3, 'offer', 'request.json', 'work.md', '--buyer', 'buyer.card.json')).toMatch(/TWO PEOPLE\. You are the seller[\s\S]*READ THIS FIRST[\s\S]*Nothing was signed or sent/);
    expect(existsSync(join(seller.dir, 'verdict-keys'))).toBe(false);
    await ok(seller, 0, 'offer', 'request.json', 'work.md', '--buyer', 'buyer.card.json', '--yes');
    expect((await seller.run(['send', 'terms.json', 'work.md', '--yes'])).out).toContain('the buyer has not signed terms.json yet');
    seller.give('terms.json', buyer);
    const shown = await ok(buyer, 3, 'sign', 'terms.json');
    for (const line of ['TWO PEOPLE. You are the buyer', 'A one-page summary of a meeting.', 'The summary names every decision.']) expect(shown).toContain(line);
    await ok(buyer, 0, 'sign', 'terms.json', '--yes');
    expect((await buyer.run(['read', 'terms.json'])).code).toBe(2);
    buyer.give('terms.json', seller);
    await ok(seller, 3, 'send', 'terms.json', 'work.md');
    expect(await ok(seller, 0, 'send', 'terms.json', 'work.md', '--yes')).toMatch(/the work you gave is the work that was judged[\s\S]*ACCEPTED, attempt 1 of 3/);
    expect(await ok(buyer, 0, 'read', 'terms.json')).toMatch(/ACCEPTED, attempt 1 of 3[\s\S]*no copy of the file that was judged/);
    expect(await ok(seller, 0, 'send', 'terms.json', 'work.md', '--yes')).toContain('No attempt was used');

    const [a, b] = [buyer, seller].map((p) => JSON.parse(readFileSync(join(p.dir, verdictIn(p.dir)), 'utf8')));
    expect(a.verdict).toEqual(b.verdict);
    expect(await ok(buyer, 0, 'check', verdictIn(buyer.dir))).not.toContain('ONE PERSON');
    expect(keysIn(buyer.dir)).toHaveLength(1);
    expect(keysIn(seller.dir)).toHaveLength(1);
    const shared = ['buyer.card.json', 'terms.json'].map((f) => readFileSync(join(buyer.dir, f), 'utf8'));
    for (const k of [...keysIn(buyer.dir), ...keysIn(seller.dir)]) for (const text of [...said, ...shared, JSON.stringify([a, b])]) for (const secret of [k.key.slice(2), k.encryptionSecretKey]) expect(text).not.toContain(secret);
    expect(statSync(join(buyer.dir, 'verdict-keys/buyer.json')).mode & 0o077).toBe(0);
  }, 60_000);

  it('one person with both keys is told so at each step, and the saved verdict checks offline', async () => {
    const me = person('me', { 'request.json': request(), 'work.md': WORK, 'other.md': 'x' });
    const first = await me.run(['alone', 'request.json', 'work.md']);
    expect(first).toMatchObject({ code: 3, out: expect.stringContaining('ONE PERSON, BOTH KEYS') });
    expect(readdirSync(me.dir).sort()).toEqual(['other.md', 'request.json', 'verdict.mjs', 'work.md']);
    const done = await me.run(['alone', 'request.json', 'work.md', '--yes']);
    expect(done.code, done.out).toBe(0);
    expect((await me.run(['read', 'terms.json'])).out).toContain('ONE PERSON, BOTH KEYS');
    const nowhere = 'http://127.0.0.1:9';
    const file = verdictIn(me.dir);
    expect(await me.run(['check', file, '--work', 'work.md'], nowhere)).toMatchObject({ code: 0, out: expect.stringMatching(/CHECKS OUT\n {3}ONE PERSON {3}held both keys, and the signed terms say so[\s\S]*the work you gave is the work that was judged/) });
    expect((await me.run(['check', file, '--work', 'other.md'], nowhere)).code).toBe(1);
    writeFileSync(join(me.dir, 'forged.json'), readFileSync(join(me.dir, file), 'utf8').replace('"outcome": "accept"', '"outcome": "reject"'));
    expect((await me.run(['check', 'forged.json'], nowhere)).code).toBe(1);
    const unmarked = JSON.parse(readFileSync(join(me.dir, file), 'utf8'));
    delete unmarked.terms.deliverable.notes;
    writeFileSync(join(me.dir, 'unmarked.json'), JSON.stringify(unmarked));
    expect(await me.run(['check', 'unmarked.json'], nowhere)).toMatchObject({ code: 1, out: expect.stringContaining('did not sign these terms') });
  }, 60_000);

  it.each<[string, object, string | Uint8Array, RegExp, number]>([
    ['a file over the limit', {}, 'x'.repeat(524_289), /524,289 bytes, and the judges take one file of at most 524,288 bytes/, 1],
    ['an empty file', {}, '', /the file is empty/, 1],
    ['a photo', {}, Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70]), /does not read as text\/markdown.*no photo, video, PDF or archive/, 1],
    ['a files_present check', { checks: [{ id: 'f', type: 'files_present', required: true, list: '/files', stores: ['https://files.example.com/'], maxBytes: 1, maxFiles: 1 }] }, WORK, /needs a second file, and a signed verdict takes one file/, 2],
    ['a format judges cannot read', { format: 'image/jpeg' }, WORK, /"format" must be one of/, 2],
    ['the example text left in', { work: SAMPLE_REQUEST.work }, WORK, /still holds the example text/, 2],
    ['a pass mark that is not in hundredths', { passMark: 3.5 }, WORK, /300 is 3\.00 of 4/, 2],
    ['an unknown field', { price: 5 }, WORK, /a field this tool does not know, "price"/, 2],
    ['too many attempts', { attempts: 11 }, WORK, /at most 10/, 2],
  ])('refuses %s before anyone signs', async (_name, over, work, says, code) => {
    const me = person('me', { 'request.json': request(over), 'work.md': work });
    for (const name of ['file', 'alone']) {
      const r = await me.run([name, 'request.json', 'work.md', ...(name === 'alone' ? ['--yes'] : [])]);
      expect(r.code, r.out).toBe(code);
      expect(r.out.replace(/\s+/g, ' ')).toMatch(says);
    }
    expect(readdirSync(me.dir).sort()).toEqual(['request.json', 'verdict.mjs', 'work.md']);
  });

  it('warns, and does not refuse, when a required check fails or the judges would see a sample', async () => {
    const me = person('me', { 'request.json': request(), 'work.md': `${WORK}​`, 'long.md': 'A line of the summary.\n'.repeat(6000) });
    const failing = await me.run(['file', 'request.json', 'work.md']);
    expect(failing.code).toBe(0);
    expect(failing.out.replace(/\s+/g, ' ')).toMatch(/no-hidden-text FAILS.*the verdict will be REJECTED before any judge reads the file/);
    expect((await me.run(['file', 'request.json', 'long.md'])).out.replace(/\s+/g, ' ')).toContain('They will see a sample of it');
    expect(await me.run(['file', 'request.json', '.'])).toMatchObject({ code: 2, out: expect.stringContaining('The judges take one file') });
  });

  it('does not let one person pass for two, sign for another, or sign changed terms', async () => {
    const buyer = person('buyer', { 'request.json': request(), 'work.md': WORK });
    const seller = person('seller', { 'request.json': request(), 'work.md': WORK });
    await buyer.run(['card']);
    const offer = ['offer', 'request.json', 'work.md', '--buyer', 'buyer.card.json', '--yes'];
    expect((await buyer.run(offer)).out).toContain('this card is your own');
    expect((await buyer.run(['alone', 'request.json', 'work.md', '--yes'])).out).toContain('in a new folder');
    buyer.give('buyer.card.json', seller);
    expect((await seller.run(offer)).code).toBe(0);
    expect((await seller.run(['sign', 'terms.json', '--yes'])).out).toContain('that key is not in verdict-keys here');
    writeFileSync(join(buyer.dir, 'terms.json'), readFileSync(join(seller.dir, 'terms.json'), 'utf8').replace('every decision', 'no decision'));
    expect((await buyer.run(['sign', 'terms.json', '--yes'])).out).toContain('was changed after the seller signed it');
  });

  it('start writes a request once, and an unreachable service is said plainly', async () => {
    const me = person('me', { 'work.md': WORK });
    expect((await me.run(['start'])).code).toBe(0);
    expect((await me.run(['start'])).out).toContain('is there already, and was left as it is');
    writeFileSync(join(me.dir, 'request.json'), request());
    expect((await me.run(['file', 'request.json', 'work.md'], 'http://127.0.0.1:9')).out).toContain('did not answer. Check your connection');
    expect((await me.run([])).code).toBe(2);
    expect((await me.run(['alone', 'request.json', 'work.md', '--no'])).out).toContain('One person trying it alone');
  });

  it('says who reads the file, on the live list of judges', () => {
    const live = judgeLists()[2]!;
    expect(noticeLines({ registryHash: live.hash, judges: 'live' }).join(' ').replace(/\s+/g, ' ')).toContain('AI models made by Anthropic, DeepSeek, Google. The companies that run them read the terms and the file. Send nothing private or secret');
  });
});
