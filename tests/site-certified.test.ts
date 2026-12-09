import { describe, expect, it } from 'vitest';
import { KEY_PLACEHOLDER, releaseSteps } from '../site/certified.mjs';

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
