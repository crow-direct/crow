import type { StoreRead } from '@holdback/judgment';

const ABSENT = new Set([404, 410]);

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
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    const out = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.length;
    }
    return out;
  };
}
