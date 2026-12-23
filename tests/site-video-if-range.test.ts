import { describe, expect, it } from 'vitest';
// @ts-expect-error -- plain ESM Worker without type declarations
import site from '../apps/site/worker.js';

type Fetcher = { fetch(request: Request, env: unknown): Promise<Response> };
type Fields = Record<string, string>;

const CURRENT = Uint8Array.from([10, 11, 12, 13, 14, 15]);
const TAG = '"release-2"';
const CHANGED = 'Wed, 23 Dec 2026 10:00:00 GMT';
const VALIDATORS: Fields = { etag: TAG, 'last-modified': CHANGED };

const served = (validators: Fields) => ({ ASSETS: { fetch: async () => new Response(CURRENT, { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': '6', ...validators } }) } });
const ask = (headers: Fields, validators: Fields = VALIDATORS) => (site as Fetcher).fetch(new Request('https://crow.direct/og.mp4', { headers }), served(validators));
const read = async (r: Response) => ({ status: r.status, range: r.headers.get('content-range'), etag: r.headers.get('etag'), bytes: [...new Uint8Array(await r.arrayBuffer())] });

const WHOLE = { status: 200, range: null, etag: TAG, bytes: [...CURRENT] };
const REST = { status: 206, range: 'bytes 2-5/6', etag: TAG, bytes: [12, 13, 14, 15] };

describe('the site Worker (crow-site) resumes a video download only from the version the client holds (RFC 9110, section 13.1.5)', () => {
  it.each([
    ['the ETag of an older version', '"release-1"'],
    ['the current ETag marked weak', `W/${TAG}`],
    ['a date one second before Last-Modified', 'Wed, 23 Dec 2026 09:59:59 GMT'],
    ['a date one second after Last-Modified', 'Wed, 23 Dec 2026 10:00:01 GMT'],
  ])('answers 200 with the whole current file and no Content-Range when If-Range carries %s', async (_what, validator) => {
    expect(await read(await ask({ range: 'bytes=2-', 'if-range': validator }))).toEqual(WHOLE);
  });

  it('answers 200 with the whole file when If-Range carries a date and the asset answer has no Last-Modified', async () => {
    expect(await read(await ask({ range: 'bytes=2-', 'if-range': CHANGED }, { etag: TAG }))).toEqual(WHOLE);
  });

  it('answers 200 with the whole file when the current ETag is itself weak, since If-Range compares strongly', async () => {
    const weak = `W/${TAG}`;
    expect(await read(await ask({ range: 'bytes=2-', 'if-range': weak }, { etag: weak }))).toEqual({ ...WHOLE, etag: weak });
  });

  it('answers 200 with the whole file, not 416, when a stale If-Range comes with a range past the end of the current file', async () => {
    expect(await read(await ask({ range: 'bytes=8-', 'if-range': '"release-1"' }))).toEqual(WHOLE);
  });

  it.each([
    ['no If-Range', {}],
    ['the current strong ETag', { 'if-range': TAG }],
    ['a date equal to Last-Modified', { 'if-range': CHANGED }],
  ] as [string, Fields][])('answers 206 with the four bytes asked for, and the current ETag, when the request carries %s', async (_what, condition) => {
    const r = await ask({ range: 'bytes=2-', ...condition });
    expect(r.headers.get('last-modified')).toBe(CHANGED);
    expect(await read(r)).toEqual(REST);
  });
});
