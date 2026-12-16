import type { StoreRead } from './files.js';

const ABSENT = new Set([404, 410]);
const ownReads = new WeakSet<Uint8Array>();

export function freeBuffer(buffer: ArrayBufferLike): void {
  if (buffer instanceof ArrayBuffer && buffer.byteLength > 0) (buffer as ArrayBuffer & { transfer(bytes: number): ArrayBuffer }).transfer(0);
}

export function freeRead(bytes: Uint8Array): void {
  if (ownReads.delete(bytes)) freeBuffer(bytes.buffer);
}

export function httpsFileStore(fetcher: typeof fetch = fetch): StoreRead {
  return async (url, { maxBytes, signal }) => {
    const res = await fetcher(url, { redirect: 'manual', signal, headers: { accept: 'application/octet-stream' } });
    if (ABSENT.has(res.status)) {
      await res.body?.cancel();
      return null;
    }
    if (res.status !== 200 || !res.body) {
      await res.body?.cancel();
      throw new Error(`the store answered ${res.status}`);
    }
    const reader = res.body.getReader();
    const out = new Uint8Array(maxBytes);
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > maxBytes) {
        await reader.cancel();
        throw new Error('the store sent more bytes than a piece holds');
      }
      out.set(value, size);
      size += value.length;
      if (value.byteLength === value.buffer.byteLength) freeBuffer(value.buffer);
    }
    const bytes = size === maxBytes ? out : out.slice(0, size);
    ownReads.add(bytes);
    return bytes;
  };
}
