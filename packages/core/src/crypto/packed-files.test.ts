import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { openPackedFiles, packFiles, parsePackedList, sha256, type FileSource, type PackedList } from './index.js';

const LIMITS = { maxBytes: 1_000_000, maxFiles: 50, maxPieceBytes: 4096, maxPieces: 1000 };
const source = (path: string, content: Uint8Array, cut = 7): FileSource => ({
  path,
  bytes: content.length,
  *open() {
    for (let i = 0; i < content.length; i += cut) yield content.subarray(i, i + cut);
  },
});

async function pack(contents: Uint8Array[], pieceBytes = 16) {
  const store = new Map<string, Uint8Array>();
  const list = await packFiles(contents.map((c, i) => source(`run/f${i}.bin`, c)), { pieceBytes, put: async (id, piece) => void store.set(id, piece) });
  return { list, store, get: async (id: string) => store.get(id) ?? null };
}

const bytes = (n: number, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 0xff);

describe('packed files', () => {
  it('gives back every file byte for byte, for any sizes and piece size', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.uint8Array({ minLength: 1, maxLength: 90 }), { minLength: 1, maxLength: 6 }), fc.integer({ min: 1, max: 64 }), async (contents, pieceBytes) => {
        const { list, get } = await pack(contents, pieceBytes);
        const parsed = parsePackedList(JSON.parse(JSON.stringify(list)), LIMITS);
        if (!parsed.ok) throw new Error(parsed.error);
        const out = contents.map(() => [] as number[]);
        const opened = await openPackedFiles(parsed.value, get, (f, chunk) => void out[f]!.push(...chunk));
        expect(opened).toEqual({ ok: true, value: { bytes: contents.reduce((n, c) => n + c.length, 0) } });
        expect(out).toEqual(contents.map((c) => [...c]));
      }),
      { numRuns: 100 },
    );
  });

  it('writes the published test vector and opens it', async () => {
    const v = JSON.parse(readFileSync(new URL('../../../../fixtures/data/packed-files/vector.json', import.meta.url), 'utf8')) as { files: { path: string; utf8: string }[]; noncesHex: string[]; list: PackedList; pieces: { sha256: string; hex: string }[] };
    const drawn = [Buffer.from(v.list.dataKey, 'base64url'), ...v.noncesHex.map((n) => Buffer.from(n, 'hex'))];
    const out: { sha256: string; hex: string }[] = [];
    const list = await packFiles(v.files.map((f) => source(f.path, Buffer.from(f.utf8))), { pieceBytes: v.list.pieceBytes, random: () => drawn.shift()!, put: async (id, piece) => void out.push({ sha256: id, hex: Buffer.from(piece).toString('hex') }) });
    expect(list).toEqual(v.list);
    expect(out).toEqual(v.pieces);
    const text = v.files.map(() => '');
    const opened = await openPackedFiles(v.list, async (id) => Buffer.from(v.pieces.find((p) => p.sha256 === id)!.hex, 'hex'), (f, chunk) => void (text[f] += Buffer.from(chunk).toString('utf8')));
    expect(opened.ok).toBe(true);
    expect(text).toEqual(v.files.map((f) => f.utf8));
  });

  it('never uses a nonce twice and hides equal pieces', async () => {
    const { list, store } = await pack([new Uint8Array(64).fill(5)]);
    expect(new Set(list.pieces).size).toBe(4);
    expect(new Set([...store.values()].map((p) => Buffer.from(p.subarray(0, 12)).toString('hex'))).size).toBe(4);
  });

  it('names the first fault in what the store serves', async () => {
    const { list, store, get } = await pack([bytes(20), bytes(20, 9)]);
    const [first, second] = list.pieces as [string, string];
    const cases: [string, PackedList, (id: string) => Promise<Uint8Array | null>, object][] = [
      ['a missing piece', list, async (id) => (id === second ? null : get(id)), { code: 'piece_missing', piece: 1 }],
      ['another piece under this hash', list, async () => store.get(first)!, { code: 'piece_hash_mismatch', piece: 1 }],
      ['a cut piece', list, async (id) => store.get(id)!.subarray(1), { code: 'piece_hash_mismatch', piece: 0 }],
      ['two pieces swapped in the list', { ...list, pieces: [list.pieces[1]!, list.pieces[0]!, list.pieces[2]!] }, get, { code: 'piece_decrypt_failed', piece: 0 }],
      ['the wrong data key', { ...list, dataKey: Buffer.alloc(32, 1).toString('base64url') }, get, { code: 'piece_decrypt_failed', piece: 0 }],
      ['a file hash that does not match', { ...list, files: [{ ...list.files[0]!, sha256: sha256(bytes(1)) }, list.files[1]!] }, get, { code: 'file_hash_mismatch', file: 0 }],
    ];
    for (const [name, l, fetcher, error] of cases) expect(await openPackedFiles(l, fetcher), name).toEqual({ ok: false, error });
  });

  it('refuses bytes hidden after the last file', async () => {
    const { list, get } = await pack([bytes(20), Uint8Array.of(1)], 16);
    expect(await openPackedFiles({ ...list, files: [list.files[0]!] }, get)).toEqual({ ok: false, error: { code: 'padding_not_zero' } });
  });

  it('refuses a list with a second reading, an unsafe path or a size over the limits', async () => {
    const { list } = await pack([bytes(20), bytes(20)]);
    const named = (...paths: string[]) => ({ ...list, files: list.files.map((f, i) => ({ ...f, path: paths[i] ?? f.path })) });
    const bad: [string, unknown, RegExp][] = [
      ['an extra field', { ...list, note: 'x' }, /exactly/],
      ['another format', { ...list, format: 'packed-files-2' }, /format/],
      ['a fraction of a byte', { ...list, pieceBytes: 1.5 }, /pieceBytes/],
      ['a piece over the limit', { ...list, pieceBytes: 4097 }, /pieceBytes/],
      ['a short key', { ...list, dataKey: 'AAAA' }, /dataKey/],
      ['a key with a second spelling', { ...list, dataKey: `${'A'.repeat(42)}B` }, /dataKey/],
      ['one piece too many', { ...list, pieces: [...list.pieces, list.pieces[0]] }, /3 pieces; the list names 4/],
      ['no file', { ...list, files: [] }, /files/],
      ['an empty file', { ...list, files: [{ ...list.files[0]!, bytes: 0 }] }, /at least 1 byte/],
      ['a path that climbs', named('../x'), /relative/],
      ['an absolute path', named('/x'), /relative/],
      ['a hidden file', named('run/.x'), /relative/],
      ['a backslash', named('a\\b'), /relative/],
      ['a letter outside ASCII', named('é'), /relative/],
      ['one path in two cases', named('A', 'a'), /same path/],
      ['a file that is a folder', named('a', 'A/b'), /file and a folder/],
      ['a list', [], /exactly/],
      ['nothing', null, /exactly/],
    ];
    for (const [name, value, reason] of bad) {
      const r = parsePackedList(value, LIMITS);
      expect(r.ok, name).toBe(false);
      if (!r.ok) expect(r.error, name).toMatch(reason);
    }
    expect(parsePackedList(list, { ...LIMITS, maxBytes: 39 }).ok).toBe(false);
    expect(parsePackedList(list, { ...LIMITS, maxFiles: 1 }).ok).toBe(false);
    expect(parsePackedList(list, { ...LIMITS, maxPieces: 2 }).ok).toBe(false);
    expect(parsePackedList(list, { ...LIMITS, maxBytes: 40, maxFiles: 2 }).ok).toBe(true);
  });

  it('will not pack an empty file, a wrong size or no file', async () => {
    const put = async () => {};
    await expect(packFiles([], { pieceBytes: 16, put })).rejects.toThrow(/no file/);
    await expect(packFiles([source('a', new Uint8Array(0))], { pieceBytes: 16, put })).rejects.toThrow(/empty/);
    await expect(packFiles([{ ...source('a', bytes(5)), bytes: 6 }], { pieceBytes: 16, put })).rejects.toThrow(/announced/);
  });
});
