import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FILES, PIN_PATH, buildPin, checkPin, sha256, shapeProblems } from '../scripts/protocol-pin.mjs';

const COMMIT = 'a'.repeat(40);
const texts: Record<string, string> = { 'protocol.md': 'the seed\n', 'lineage.md': 'lineage\n', 'standards.md': 'standards\n' };
const io = (tagCommit: string | null = COMMIT, files = texts) => ({
  resolveTag: async () => tagCommit,
  fetchFile: async (_r: string, _c: string, f: string) => Buffer.from(files[f] ?? ''),
});
const pinFor = (files = texts) => ({
  repository: 'owner/spec',
  tag: 'v0.20013',
  commit: COMMIT,
  files: Object.fromEntries(FILES.map((f) => [f, sha256(Buffer.from(files[f]))])),
});

describe('protocol pin', () => {
  it('the committed pin has the right shape', () => {
    expect(shapeProblems(JSON.parse(readFileSync(PIN_PATH, 'utf8')))).toEqual([]);
  });

  it('passes when the tag names the commit and every file matches', async () => {
    expect(await checkPin(pinFor(), io())).toEqual([]);
  });

  it('fails when a file changed after the pin', async () => {
    const problems = await checkPin(pinFor(), io(COMMIT, { ...texts, 'protocol.md': 'the seed, edited\n' }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^protocol\.md at a{12} has SHA-256 /);
  });

  it('fails when the tag moved or is missing', async () => {
    expect(await checkPin(pinFor(), io('b'.repeat(40)))).toEqual([`tag v0.20013 points to ${'b'.repeat(40)}, the pin names ${COMMIT}`]);
    expect(await checkPin(pinFor(), io(null))).toEqual(['tag v0.20013 does not exist in owner/spec']);
  });

  it('refuses a malformed pin before any fetch', async () => {
    const bad = { ...pinFor(), tag: 'latest', files: { 'protocol.md': 'x', 'extra.md': 'y' } };
    const problems = await checkPin(bad, { resolveTag: async () => { throw new Error('fetched'); }, fetchFile: async () => { throw new Error('fetched'); } });
    expect(problems).toEqual([
      'tag must look like v0.2NNNN',
      'files["protocol.md"] must be a 64-character lowercase hex SHA-256',
      'files["lineage.md"] must be a 64-character lowercase hex SHA-256',
      'files["standards.md"] must be a 64-character lowercase hex SHA-256',
      'files["extra.md"] is not one of protocol.md, lineage.md, standards.md',
    ]);
  });

  it('builds a pin that then passes', async () => {
    const pin = await buildPin('owner/spec', 'v0.20013', io());
    expect(pin).toEqual(pinFor());
    expect(await checkPin(pin, io())).toEqual([]);
  });
});
