import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { RELEASE, SIGNED_LIST_URL } from '../examples/release.ts';
import { CERTIFIED_URL, certifiedChanges, KEY_PLACEHOLDER, releasesProblem, releaseSteps, signatureOwed } from '../site/certified.mjs';

const COMMIT = 'c261852c0123456789abcdef0123456789abcdef';
const base = { commit: COMMIT, folder: '/home/me/crow', date: '2026-12-09' };
const commands = (out: string) => out.split('\n').filter((l) => !l.startsWith('#'));

describe('site/certified.mjs release steps', () => {
  it.each([
    ['a key path from --signing-key or git config', '/home/me/.ssh/id_ed25519.pub', '-c user.signingkey=/home/me/.ssh/id_ed25519.pub tag -s'],
    ['a key path with a space, quoted', '/home/me/my keys/id.pub', "-c user.signingkey='/home/me/my keys/id.pub' tag -s"],
    ['no key: a placeholder to fill in', undefined, `-c user.signingkey=${KEY_PLACEHOLDER} tag -s`],
  ])('signs the tag with SSH, %s', (_, signingKey, expected) => {
    const tag = commands(releaseSteps('{}\n', { ...base, signingKey }))[0];
    expect(tag).toContain('git -c gpg.format=ssh ');
    expect(tag).toContain(expected);
    expect(tag).toMatch(/certified-2026-12-09-c261852 -m "Crow certified set, site\/certified\.json sha256 [0-9a-f]{64}" c261852c0123/);
  });

  it('starts each command in the checkout folder: tag, push, release with the file and --latest, hash check', () => {
    const lines = commands(releaseSteps('{}\n', { ...base, signingKey: 'k.pub' }));
    expect(lines).toHaveLength(4);
    for (const l of lines) expect(l.startsWith('cd /home/me/crow && ')).toBe(true);
    expect(lines[1]).toContain('git push origin refs/tags/certified-2026-12-09-c261852');
    expect(lines[2]).toMatch(/gh release create certified-2026-12-09-c261852 site\/certified\.json .*--latest/);
    expect(lines[3]).toMatch(/\| shasum -a 256 +# expect [0-9a-f]{64}$/);
  });
});

describe('what differs between a build and the signed list', () => {
  const set = { domain: { chainId: 1 }, deployment: { rules: '0x1' }, npm: { viem: '2.0.0' }, bundles: { 'buy.mjs': 'a'.repeat(64), 'try.mjs': 'b'.repeat(64) }, elsewhere: { 'https://x.test/v.mjs': 'c'.repeat(64) } };
  const changes = (built: object, signed: object = set) => certifiedChanges(JSON.stringify(built), JSON.stringify(signed));
  it.each([
    ['nothing, when only the description differs', { ...set, about: 'new words' }, []],
    ['a changed download', { ...set, bundles: { ...set.bundles, 'buy.mjs': 'd'.repeat(64) } }, ['https://crow.direct/buy.mjs: changed (signed aaaaaaaaaaaa, this build dddddddddddd)']],
    ['a new download', { ...set, bundles: { ...set.bundles, 'files.mjs': 'e'.repeat(64) } }, ['https://crow.direct/files.mjs: new, and the signed list does not name it (this build eeeeeeeeeeee)']],
    ['a download that is gone', { ...set, bundles: { 'buy.mjs': 'a'.repeat(64) } }, ['https://crow.direct/try.mjs: the signed list names it, and this build does not serve it']],
    ['a file another origin serves', { ...set, elsewhere: { 'https://x.test/v.mjs': 'd'.repeat(64) } }, ['https://x.test/v.mjs: changed (signed cccccccccccc, this build dddddddddddd)']],
    ['a field this code does not know', { ...set, signers: ['x'] }, ['the field "signers": changed']],
    ['a field that is gone', { domain: set.domain, deployment: set.deployment, bundles: set.bundles, elsewhere: set.elsewhere }, ['the npm packages buy.mjs installs: changed']],
    ['the pins', { ...set, domain: { chainId: 2 }, deployment: {}, npm: {} }, ['the EIP-712 domain: changed', 'the deployment: changed', 'the npm packages buy.mjs installs: changed']],
  ])('names %s', (_, built, expected) => {
    expect(changes(built)).toEqual(expected);
  });
});

describe("the tools' release number in the signed list (crow#1325)", () => {
  it('the notice in the tools names the signed list this file publishes', () => expect(SIGNED_LIST_URL).toBe(CERTIFIED_URL));

  const list = (release: number | undefined, buy: string) => JSON.stringify({ release, bundles: { 'buy.mjs': buy.repeat(64) } });
  it.each([
    ['says so when a download changed and the number did not', list(1, 'a'), list(1, 'b'), true],
    ['is silent when the number went up', list(2, 'a'), list(1, 'b'), false],
    ['is silent against a list from before the number', list(1, 'a'), list(undefined, 'b'), false],
  ])('a deploy that owes a signature %s', (_, text, signed, says) => {
    const lines = signatureOwed({ text, signed: { text: signed }, command: 'pnpm site:deploy', steps: '' })!.lines.join('\n');
    expect(lines.includes('The release number is still 1, so installed tools will not be told about this build.')).toBe(says);
  });
});

describe('the site build refuses a list of releases the tools would throw away (crow#1325)', () => {
  const domain = { name: 'Holdback', version: '0.8', chainId: 11155111, verifyingContract: `0x${'a'.repeat(40)}` };
  const end = { before: RELEASE + 1, at: '2027-02-01T00:00:00Z', domain };
  const list = (o: object = {}) => JSON.stringify({ schema: 'crow.releases/1', current: { release: RELEASE, date: '2026-12-16' }, ends: [], ...o });
  it.each([
    ['the list in this repository', readFileSync(new URL('../site/releases.json', import.meta.url), 'utf8'), null],
    ['an end date set before the next release is out', list({ ends: [end] }), null],
    ['a list that is not JSON', '{', 'the tools would read it as no list'],
    ['another current release than the tools say', list({ current: { release: RELEASE + 1, date: '2026-12-16' } }), `the tools in this build say ${RELEASE}`],
    ['an end date that does not exist', list({ ends: [end, { ...end, at: '2027-02-30T00:00:00Z' }] }), 'the tools would drop 1 of its end dates'],
    ['an end with no domain', list({ ends: [{ before: end.before, at: end.at }] }), 'names no "domain"'],
    ['a list the tools would stop reading', list({ ends: Array.from({ length: 200 }, () => end) }), 'it is larger than the 16384 bytes'],
  ])('%s', async (_, text, problem) => {
    const said = await releasesProblem(text);
    if (problem === null) expect(said).toBeNull();
    else expect(said).toContain(problem);
  });
});
