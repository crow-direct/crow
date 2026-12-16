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
    const out = new Uint8Array(maxBytes);
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > maxBytes) {
        await reader.cancel();
        return null;
      }
      out.set(value, size);
      size += value.length;
    }
    return out.slice(0, size);
  };
}
