import { packFiles } from '@holdback/core/crypto';
import { describe, expect, it } from 'vitest';
import { httpsFileStore } from './file-store.js';
import { FilesFetch, type StoreRead } from './files.js';

const STORE = 'https://files.example.com/deal/';

async function deal() {
  const pieces = new Map<string, Uint8Array>();
  const content = Uint8Array.from({ length: 1500 }, (_, i) => i & 0xff);
  const list = await packFiles([{ path: 'a.bin', bytes: 700, open: () => [content.subarray(0, 700)] }, { path: 'b.bin', bytes: 800, open: () => [content.subarray(700)] }], { pieceBytes: 512, put: async (id, p) => void pieces.set(`${STORE}${id.slice(7)}`, p) });
  const check = { id: 'files', type: 'files_present', required: true, list: '/files', stores: [STORE], maxBytes: 10_000, maxFiles: 5 } as const;
  return { pieces, run: (read: StoreRead) => new FilesFetch([{ ...check, stores: [STORE] }], JSON.stringify({ files: list })).advance(read, { readTimeoutMs: 1000, signal: new AbortController().signal }) };
}
const PASS = { kind: 'settled', results: new Map([['files', { ok: true, files: 2, bytes: 1500 }]]) };

describe('the buffers of a checked piece (crow#1309)', () => {
  it('frees what the https store read, piece by piece', async () => {
    const { pieces, run } = await deal();
    const store = httpsFileStore(async (url) => new Response(Uint8Array.from(pieces.get(String(url))!)));
    const reads: Uint8Array[] = [];
    const left: number[] = [];
    const read: StoreRead = async (url, o) => {
      left.push(reads.filter((r) => r.byteLength > 0).length);
      const bytes = await store(url, o);
      reads.push(bytes!);
      return bytes;
    };
    expect(await run(read)).toEqual(PASS);
    expect(left).toEqual([0, 0, 0]);
    expect(reads.map((r) => r.byteLength)).toEqual([0, 0, 0]);
  });

  it('never frees bytes another store still holds, nor a chunk that is part of a larger buffer', async () => {
    const { pieces, run } = await deal();
    expect(await run(async (url) => pieces.get(url)!)).toEqual(PASS);
    const pool = new Uint8Array(4096);
    const sliced = httpsFileStore(async (url) => {
      const piece = pieces.get(String(url))!;
      pool.set(piece, 100);
      return new Response(new ReadableStream({ start: (c) => (c.enqueue(pool.subarray(100, 100 + piece.length)), c.close()) }));
    });
    expect(await run(sliced)).toEqual(PASS);
    expect(pool.byteLength).toBe(4096);
    expect([...pieces.values()].every((p) => p.byteLength > 0)).toBe(true);
  });
});
