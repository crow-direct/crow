import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DOCUMENTS, PIN_PATH, checkPin, documentForTag, sha256, shapeProblems, updatePin } from '../scripts/protocol-pin.mjs';

const COMMIT = 'a'.repeat(40);
const TAGS = { hold: 'v0.20016', adjudication: 'adjudication-v0.10005', vault: 'vault-v0.10003' } as const;
const texts: Record<string, string> = {
  'hold.md': 'the hold\n',
  'lineage.md': 'lineage\n',
  'standards.md': 'standards\n',
  'adjudication.md': 'adjudication\n',
  'vault.md': 'vault\n',
};
const io = (tagCommit: string | null = COMMIT, files = texts) => ({
  resolveTag: async () => tagCommit,
  fetchFile: async (_r: string, _c: string, f: string) => Buffer.from(files[f] ?? ''),
});
const pinFor = (files = texts) => ({
  repository: 'owner/spec',
  documents: Object.fromEntries(
    Object.entries(DOCUMENTS).map(([name, spec]) => [
      name,
      { tag: TAGS[name as keyof typeof TAGS], commit: COMMIT, files: Object.fromEntries(spec.files.map((f) => [f, sha256(Buffer.from(files[f]))])) },
    ]),
  ),
});
type Pin = { repository: string; documents: Record<string, { tag?: string; files: Record<string, string> } | Record<string, never>> };
const noFetch = { resolveTag: async () => { throw new Error('fetched'); }, fetchFile: async () => { throw new Error('fetched'); } };

describe('protocol pin', () => {
  it('the committed pin has the right shape', () => {
    expect(shapeProblems(JSON.parse(readFileSync(PIN_PATH, 'utf8')))).toEqual([]);
  });

  it('passes when each tag names its commit and every file matches', async () => {
    expect(await checkPin(pinFor(), io())).toEqual([]);
  });

  it('fails when a file changed after the pin', async () => {
    const problems = await checkPin(pinFor(), io(COMMIT, { ...texts, 'adjudication.md': 'adjudication, edited\n' }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^adjudication\.md at a{12} has SHA-256 /);
  });

  it('fails when a tag moved or is missing', async () => {
    const moved = await checkPin(pinFor(), io('b'.repeat(40)));
    expect(moved).toContain(`tag v0.20016 points to ${'b'.repeat(40)}, the pin names ${COMMIT}`);
    expect(moved).toContain(`tag vault-v0.10003 points to ${'b'.repeat(40)}, the pin names ${COMMIT}`);
    expect(await checkPin(pinFor(), io(null))).toContain('tag adjudication-v0.10005 does not exist in owner/spec');
  });

  it.each([
    ['a hold tag of no known series', (p: Pin) => { (p.documents.hold as { tag: string }).tag = 'latest'; }, 'hold: tag must look like v0.2NNNN, v0.3NNNN or v0.4NNNN'],
    ['the old file name', (p: Pin) => { (p.documents.hold as { files: Record<string, string> }).files['protocol.md'] = 'x'; }, 'hold: files["protocol.md"] is not one of hold.md, lineage.md, standards.md'],
    ['a missing hash', (p: Pin) => { delete (p.documents.vault as { files: Record<string, string> }).files['vault.md']; }, 'vault: files["vault.md"] must be a 64-character lowercase hex SHA-256'],
    ['a missing document', (p: Pin) => { delete p.documents.adjudication; }, 'documents["adjudication"] is missing'],
    ['an unknown document', (p: Pin) => { p.documents.extra = {}; }, 'documents["extra"] is not one of hold, adjudication, vault'],
  ])('refuses %s before any fetch', async (_label, mutate, problem) => {
    const pin = structuredClone(pinFor()) as Pin;
    mutate(pin);
    expect(await checkPin(pin, noFetch)).toContain(problem);
  });

  it('finds the document a tag names', () => {
    expect([TAGS.hold, 'v0.30001', 'v0.40003', TAGS.adjudication, TAGS.vault, 'v0.10001', 'v0.4003', 'v0.400031', 'v0.50001', 'latest'].map(documentForTag)).toEqual(['hold', 'hold', 'hold', 'adjudication', 'vault', null, null, null, null, null]);
  });

  it('updates the documents its tags name and keeps the others', async () => {
    const before = structuredClone(pinFor());
    before.documents.vault.tag = 'vault-v0.10002';
    const pin = await updatePin(before, [TAGS.hold, TAGS.adjudication], io());
    expect(pin.documents.vault.tag).toBe('vault-v0.10002');
    const after = await updatePin(pin, [TAGS.vault], io());
    expect(after).toEqual(pinFor());
    expect(await checkPin(after, io())).toEqual([]);
  });

  it('refuses a tag that names no document', async () => {
    await expect(updatePin(pinFor(), ['v0.10001'], io())).rejects.toThrow(/names no pinned document/);
  });
});
