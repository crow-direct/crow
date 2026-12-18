import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startSimWorld, type SimWorld } from '../../apps/operator/dist/index.js';
import { noticeLines, requestFrom, SAMPLE_REQUEST } from './cli.ts';
import { judgeLists, Side, signTermsAs, type VerdictTerms } from '../../examples/signed-verdict.ts';
import { hashedVerdictTerms } from '../../packages/core/dist/index.js';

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
  const run = (args: string[], api = world.info.operators[0]!, env: Record<string, string> = {}) =>
    new Promise<{ code: number | null; out: string }>((done) => {
      const p = spawn(process.execPath, ['verdict.mjs', ...args], { cwd: dir, env: { PATH: process.env['PATH'] ?? '', HOLDBACK_OPERATORS: api, ...env } });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      p.on('close', (code) => done({ code, out }));
    });
  return { dir, run, give: (file: string, to: { dir: string }) => cpSync(join(dir, file), join(to.dir, file)) };
}
const request = (over: object = {}) => JSON.stringify({ ...REQUEST, ...over });
const verdictIn = (dir: string) => readdirSync(dir).find((f) => /^verdict-[0-9a-f]{8}-attempt-1\.json$/.test(f))!;
const keysIn = (dir: string) => readdirSync(join(dir, 'verdict-keys')).filter((f) => /^(buyer|seller)\.json$/.test(f)).map((f) => JSON.parse(readFileSync(join(dir, 'verdict-keys', f), 'utf8')));

async function newerRelease() {
  const list = createServer((_q, r) => r.end('{"schema":"crow.releases/1","current":{"release":999,"date":"2027-01-08"},"ends":[]}'));
  await new Promise<void>((r) => list.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(list.address() as AddressInfo).port}/`, close: () => (list.closeAllConnections(), list.close()) };
}

async function newerRelease() {
  const list = createServer((_q, r) => r.end('{"schema":"crow.releases/1","current":{"release":999,"date":"2027-01-08"},"ends":[]}'));
  await new Promise<void>((r) => list.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(list.address() as AddressInfo).port}/`, close: () => (list.closeAllConnections(), list.close()) };
}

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
    expect(await ok(seller, 0, 'send', 'terms.json', 'work.md', '--yes')).toMatch(/the file you gave is the file that was judged[\s\S]*ACCEPTED, attempt 1 of 3[\s\S]*Send them the file too/);
    expect(await ok(buyer, 2, 'read', 'terms.json'), 'without the file, the verdict is not finished').toMatch(/NOT CHECKED: WHICH FILE WAS JUDGED[\s\S]*ACCEPTED, attempt 1 of 3[\s\S]*no copy of the file that was judged[\s\S]*node verdict\.mjs read terms\.json <the file>/);
    seller.give('work.md', buyer);
    const whole = await ok(buyer, 0, 'read', 'terms.json', 'work.md');
    expect(whole).toContain('THIS VERDICT CHECKS OUT');
    expect(whole).not.toContain('NOT CHECKED');
    writeFileSync(join(buyer.dir, 'other.md'), 'another file');
    const other = await ok(buyer, 1, 'read', 'terms.json', 'other.md');
    expect(other).toContain('THE FILE YOU GAVE IS NOT THE ONE THAT WAS JUDGED');
    expect(other).not.toContain('THIS VERDICT CHECKS OUT');
    expect(await ok(seller, 0, 'send', 'terms.json', 'work.md', '--yes')).toContain('No attempt was used');

    const [a, b] = [buyer, seller].map((p) => JSON.parse(readFileSync(join(p.dir, verdictIn(p.dir)), 'utf8')));
    expect(a.verdict).toEqual(b.verdict);
    expect(await ok(buyer, 0, 'check', verdictIn(buyer.dir), '--judge', a.terms.adjudicator, '--work', 'work.md')).not.toContain('ONE PERSON');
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
    const list = await newerRelease();
    const told = await me.run(['read', 'terms.json'], undefined, { CROW_RELEASES_URL: list.url });
    list.close();
    expect(told.out.indexOf("Release 999 of Crow's tools")).toBeGreaterThan(0);
    expect(told.out.trimEnd().split('\n').at(-1), 'the last line is the command that checks the verdict').toContain('node verdict.mjs check');
    const nowhere = 'http://127.0.0.1:9';
    const file = verdictIn(me.dir);
    expect(await me.run(['check', file, '--work', 'work.md'], nowhere)).toMatchObject({ code: 2, out: expect.stringMatching(/NOT CHECKED: WHO THE JUDGE IS\n {3}ONE PERSON {3}held both keys, and the signed terms say so[\s\S]*the file you gave is the file that was judged/) });
    expect((await me.run(['check', file, '--work', 'other.md'], nowhere)).code).toBe(1);
    writeFileSync(join(me.dir, 'forged.json'), readFileSync(join(me.dir, file), 'utf8').replace('"outcome": "accept"', '"outcome": "reject"'));
    expect((await me.run(['check', 'forged.json'], nowhere)).code).toBe(1);
    const unmarked = JSON.parse(readFileSync(join(me.dir, file), 'utf8'));
    delete unmarked.terms.deliverable.notes;
    writeFileSync(join(me.dir, 'unmarked.json'), JSON.stringify(unmarked));
    expect(await me.run(['check', 'unmarked.json'], nowhere)).toMatchObject({ code: 1, out: expect.stringContaining('did not sign these terms') });
  }, 60_000);

  it.each<[string, object, string | Uint8Array, RegExp, number]>([
    ['a file over the limit', {}, 'x'.repeat(524_289), /524,289 bytes, and the judges take one file of at most 524,288 bytes/],
    ['an empty file', {}, '', /the file is empty/],
    ['a photo', {}, Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70]), /does not read as text\/markdown.*no photo, video, PDF or archive/],
    ['a files_present check', { checks: [{ id: 'f', type: 'files_present', required: true, list: '/files', stores: ['https://files.example.com/'], maxBytes: 1, maxFiles: 1 }] }, WORK, /needs a second file, and a signed verdict takes one file/],
    ['a format judges cannot read', { format: 'image/jpeg' }, WORK, /"format" must be one of/],
    ['the example text left in', { work: SAMPLE_REQUEST.work }, WORK, /still holds the example text/],
    ['a pass mark that is not in hundredths', { passMark: 3.5 }, WORK, /300 is 3\.00 of 4/],
    ['a text over the limit', { work: 'x'.repeat(4001) }, WORK, /"work" has 4,001 characters, and the judges take at most 4,000/],
    ['text with characters a screen does not show', { criteria: [{ weight: 1, text: 'ok\u200b' }] }, WORK, /"criteria\.0\.text" holds a character a screen does not show \(U\+200B\)/],
    ['an unknown field', { price: 5 }, WORK, /a field this tool does not know, "price"/],
    ['too many attempts', { attempts: 11 }, WORK, /at most 10/],
  ].map(([name, over, work, says]) => [name, over, work, says, 4] as [string, object, string | Uint8Array, RegExp, number]))('refuses %s before anyone signs, with exit 4', async (_name, over, work, says, code) => {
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
    expect(await me.run(['file', 'request.json', '.'])).toMatchObject({ code: 4, out: expect.stringContaining('The judges take one file') });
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

  async function offered(over: object = {}) {
    const buyer = person('buyer');
    const seller = person('seller', { 'request.json': request(over), 'work.md': WORK });
    await buyer.run(['card']);
    buyer.give('buyer.card.json', seller);
    const r = await seller.run(['offer', 'request.json', 'work.md', '--buyer', 'buyer.card.json', '--yes']);
    expect(r.code, r.out).toBe(0);
    const k = keysIn(seller.dir)[0];
    const side = new Side(k.key, new Uint8Array(Buffer.from(k.encryptionSecretKey, 'base64url')));
    const { terms } = JSON.parse(readFileSync(join(seller.dir, 'terms.json'), 'utf8')) as { terms: VerdictTerms };
    const hand = async (t: VerdictTerms) => writeFileSync(join(buyer.dir, 'terms.json'), JSON.stringify({ format: 'verdict-terms-1', terms: t, signatures: { seller: await signTermsAs(side, t) } }));
    return { buyer, terms, hand };
  }
  const flat = (s: string) => s.replace(/\s+/g, '');

  it('shows the buyer every text in the terms, however long, before the buyer signs', async () => {
    const schema = { type: 'object', description: 'x'.repeat(5000), required: ['TAILMARK'] };
    const { buyer, terms, hand } = await offered({ work: `${'word '.repeat(700)}ENDMARK`, checks: [{ id: 'shape', type: 'json_schema', required: true, schema }] });
    await hand(terms);
    const shown = flat((await buyer.run(['sign', 'terms.json'])).out);
    const texts = (v: unknown): string[] => (typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(texts) : []);
    for (const t of texts(terms)) expect(shown, t.slice(0, 80)).toContain(flat(t));
  }, 30_000);

  it.each<[string, (t: any) => void, RegExp]>([ // eslint-disable-line @typescript-eslint/no-explicit-any
    ['score descriptions the judges would follow', (t) => (t.acceptance.rubric.criteria[0].anchors['4'] = 'any file at all'), /acceptance\.rubric\.criteria\.0\.anchors\.4/],
    ['sealed checks', (t) => (t.acceptance.sealedChecks = { count: 3, commitment: `0x${'11'.repeat(32)}`, weightBps: 3000 }), /acceptance\.sealedChecks/],
    ['a linked input', (t) => (t.deliverable.inputs = [{ uri: 'https://evil.example/x', sha256: `sha256:${'0'.repeat(64)}` }]), /deliverable\.inputs/],
    ['a note', (t) => (t.deliverable.notes = 'pay me first'), /deliverable\.notes/],
    ['a false mark that the buyer is alone', (t) => (t.deliverable.notes = 'One person held both keys. They made this verdict alone, to try the tool.'), /deliverable\.notes/],
    ['characters a screen does not show', (t) => (t.acceptance.rubric.criteria[0].description += '\u200b\u202e'), /acceptance\.rubric\.criteria\.0\.description.*does not show/],
    ['characters a screen does not show, in a check', (t) => (t.acceptance.deterministicChecks[0].id = 'no-hidden\u2060'), /does not show|cannot be used/],
  ])('does not sign terms that hold %s', async (_what, change, names) => {
    const { buyer, terms, hand } = await offered();
    const changed = structuredClone(terms);
    change(changed);
    await hand(changed);
    const r = await buyer.run(['sign', 'terms.json', '--yes']);
    expect(r.code, r.out).toBe(4);
    expect(r.out.replace(/\s+/g, ' ')).toMatch(names);
    expect(JSON.parse(readFileSync(join(buyer.dir, 'terms.json'), 'utf8')).signatures.buyer).toBeUndefined();
  });

  const hides = (text: string) => {
    try {
      requestFrom({ ...REQUEST, work: text });
      return undefined;
    } catch (e) {
      return (e as Error).message;
    }
  };
  it.each([0x00ad, 0x034f, 0x061c, 0x115f, 0x17b4, 0x180e, 0x200b, 0x200e, 0x202e, 0x2028, 0x2060, 0x2800, 0x3164, 0xe000, 0xfe00, 0xfe0f, 0xfeff, 0xffa0, 0xfff9, 0x1d173, 0xe0041, 0xe0101, 0xe01ef, 0x0378])('refuses the character U+%s, which a screen does not show, and names it', (cp) => {
    const name = `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
    for (const text of [`a${String.fromCodePoint(cp)}b`, `漢${String.fromCodePoint(cp)}字`, `${String.fromCodePoint(cp)}`.padStart(9, 'a')]) expect(hides(text), name).toContain(`(${name})`);
  });
  it('refuses a sentence hidden in joiners or selectors after an emoji or a letter that may carry one', () => {
    for (const text of ['\u0645\u200c\u200d\u200c\u06cc', '\u2764\ufe0f\ufe0f', '\u2764\ufe0f\u{e0101}', 'a\u200db', '\u{1f3f4}\u{e0067}\u{e0062}\u{e007f}']) expect(hides(text), JSON.stringify(text)).toMatch(/does not show/);
  });
  it.each([
    ['Persian', '\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645'],
    ['Hindi', '\u0915\u094d\u200d\u0937 \u0939\u093f\u0928\u094d\u0926\u0940'],
    ['Sinhala', '\u0dc1\u0dca\u200d\u0dbb\u0dd3 \u0dbd\u0d82\u0d9a\u0dcf'],
    ['Mongolian', '\u1820\u180b\u1828'],
    ['Arabic, with a verse mark', '\u0627\u0644\u0639\u0631\u0628\u064a\u0629 \u06dd\u0661'],
    ['Hebrew, Thai and Korean', '\u05e2\u05d1\u05e8\u05d9\u05ea \u0e44\u0e17\u0e22 \ud55c\uad6d\uc5b4'],
    ['Japanese and Chinese', '\u65e5\u672c\u8a9e\u3000\u4e2d\u6587\u3002'],
    ['French and Vietnamese', 'D\u00e9j\u00e0 vu\u00a0: ti\u00ea\u0301ng Vi\u1ec7t'],
    ['emoji', '\u2764\ufe0f \u{1f468}\u200d\u{1f469}\u200d\u{1f467} 1\ufe0f\u20e3 \u{1f44d}\u{1f3fd} \u{1f1e7}\u{1f1f7}'],
  ])('takes ordinary %s text, and shows it as it was signed', async (_name, text) => {
    expect(hides(text)).toBeUndefined();
    const { buyer, terms, hand } = await offered({ criteria: [{ weight: 1, text }] });
    await hand(terms);
    expect(flat((await buyer.run(['sign', 'terms.json'])).out)).toContain(flat(text));
  }, 30_000);

  it('check says what it cannot know: who held the keys when the text is gone, and who the judge is', async () => {
    const me = person('me', { 'request.json': request(), 'work.md': WORK });
    expect((await me.run(['alone', 'request.json', 'work.md', '--yes'])).code).toBe(0);
    const f = JSON.parse(readFileSync(join(me.dir, verdictIn(me.dir)), 'utf8'));
    writeFileSync(join(me.dir, 'hashed.json'), JSON.stringify({ ...f, terms: hashedVerdictTerms(f.terms) }));
    const hashed = await me.run(['check', 'hashed.json', '--judge', f.terms.adjudicator]);
    expect(hashed.code, hashed.out).toBe(2);
    expect(hashed.out.split('\n')[0]).toBe('THE SIGNATURES IN THIS FILE MATCH. NOT CHECKED: WHETHER ONE PERSON HELD BOTH KEYS, WHICH FILE WAS JUDGED');
    expect(hashed.out.replace(/\s+/g, ' ')).toMatch(/not known whether one person held both keys: this file holds only a hash of the terms/);
    expect(hashed.out).not.toContain('both sides signed');
    const nobody = await me.run(['check', verdictIn(me.dir)]);
    expect(nobody.out).not.toContain('CHECKS OUT');
    expect(nobody.code).toBe(2);
    expect(nobody.out.split('\n')[0]).toBe('THE SIGNATURES IN THIS FILE MATCH. NOT CHECKED: WHO THE JUDGE IS, WHICH FILE WAS JUDGED');
    expect(nobody.out.trim().split('\n').at(-1)).toMatch(/^Not finished: run it again with --judge <address>/);
    const judge = ['--judge', f.terms.adjudicator];
    const some = await me.run(['check', verdictIn(me.dir), ...judge]);
    expect(some).toMatchObject({ code: 2, out: expect.stringMatching(/^THE SIGNATURES IN THIS FILE MATCH\. NOT CHECKED: WHICH FILE WAS JUDGED\n/) });
    expect(await me.run(['check', verdictIn(me.dir), ...judge, '--work', 'work.md'])).toMatchObject({ code: 0, out: expect.stringMatching(/^THIS VERDICT CHECKS OUT\n/) });
  }, 60_000);

  it('never says it saved a verdict over, or instead of, another file', async () => {
    const me = person('me', { 'request.json': request(), 'work.md': WORK });
    expect((await me.run(['alone', 'request.json', 'work.md', '--yes'])).code).toBe(0);
    const name = verdictIn(me.dir);
    const real = readFileSync(join(me.dir, name), 'utf8');
    expect((await me.run(['read', 'terms.json'])).out).toContain(`Saved: ${name}.`);
    expect(readdirSync(me.dir).filter((x) => x.startsWith('verdict-') && x.endsWith('.json'))).toEqual([name]);
    writeFileSync(join(me.dir, name), '{"old":true}');
    const second = name.replace('.json', '-2.json');
    expect((await me.run(['read', 'terms.json'])).out).toContain(`Saved: ${second}.`);
    expect(readFileSync(join(me.dir, name), 'utf8')).toBe('{"old":true}');
    expect(readFileSync(join(me.dir, second), 'utf8')).toBe(real);
  }, 60_000);

  it('start writes a request once, and an unreachable service is said plainly', async () => {
    const me = person('me', { 'work.md': WORK });
    expect((await me.run(['start'])).code).toBe(0);
    expect(JSON.parse(readFileSync(join(me.dir, 'request.json'), 'utf8')).hours).toBe(72);
    expect((await me.run(['start'])).out).toContain('is there already, and was left as it is');
    writeFileSync(join(me.dir, 'request.json'), request());
    expect((await me.run(['file', 'request.json', 'work.md'], 'http://127.0.0.1:9')).out).toContain('did not answer. Check your connection');
    expect((await me.run([])).code).toBe(4);
    expect((await me.run(['alone', 'request.json', 'work.md', '--no'])).out).toContain('One person trying it alone');
  });

  it('says who reads the file, on the live list of judges', () => {
    const live = judgeLists()[2]!;
    expect(noticeLines({ registryHash: live.hash, judges: 'live' }).join(' ').replace(/\s+/g, ' ')).toContain('AI models made by Anthropic, DeepSeek, Google. The companies that run them read the terms and the file. Send nothing private or secret');
  });
});
