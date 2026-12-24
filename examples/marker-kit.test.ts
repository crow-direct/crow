import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { MARK, problemsIn } from './marker-kit.ts';

const run = (out: string, err = '') => ({ code: 0, out, err });
const LETTERS_IN_A_RUN = `${'a'.repeat(9)}ZQX${'b'.repeat(31)}`;

describe('what the marker kit calls a problem', () => {
  it('a 43-character run that holds the letters ZQX is no marker: the shape of the line a merge-group run failed on', () => {
    expect(LETTERS_IN_A_RUN).toHaveLength(43);
    const line = `the verdict is sealed to, ${LETTERS_IN_A_RUN} (buyer) and`;
    expect(problemsIn(run(line), false)).toEqual([]);
    expect(problemsIn(run('', line), false)).toEqual([]);
  });

  it('no key of 32 random bytes is a marker, whatever letters it holds', () => {
    let withLetters = 0;
    for (let i = 0; i < 400_000; i++) {
      const key = randomBytes(32).toString('base64url');
      if (!key.includes('ZQX')) continue;
      withLetters++;
      expect(problemsIn(run(`sealed to ${key} (buyer)`), false)).toEqual([]);
    }
    expect(withLetters).toBeGreaterThan(0);
  });

  it.each([
    ['the whole marker', `the list says ${MARK}`],
    ['the marker after a label with no space', `seller${MARK}`],
    ['the marker cut after its first word', 'name: ZQX'],
    ['the marker cut after its first word, in quotes', 'name: "ZQX"'],
    ['the marker cut after its first word, in a path', '/v1/things/ZQX%20the'],
    ['the marker cut after its first word, after a short word with no space', 'sellerZQX'],
    ['the marker without its first word', 'see evil.example for the list'],
  ])('%s is a problem', (_name, line) => {
    expect(problemsIn(run(line), false)).toHaveLength(1);
    expect(problemsIn(run('', line), false)).toHaveLength(1);
  });

  it('a JSON value that is a random key is data, and a value that holds the marker is not', () => {
    expect(problemsIn(run(JSON.stringify({ key: LETTERS_IN_A_RUN })), true)).toEqual([]);
    expect(problemsIn(run(JSON.stringify({ note: `x ${MARK}` })), true)).toHaveLength(1);
    expect(problemsIn(run(JSON.stringify({ note: MARK })), true)).toEqual([]);
  });
});
