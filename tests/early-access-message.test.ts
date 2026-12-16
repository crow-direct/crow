import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error -- plain ESM Worker without type declarations
import join from '../apps/early-access/worker.js';

type Fetcher = { fetch(request: Request, env: unknown): Promise<Response> };
const kv = () => {
  const store = new Map<string, string>();
  return { store, EMAILS: { get: async (k: string) => store.get(k) ?? null, put: async (k: string, v: string) => void store.set(k, v) } };
};
const send = (env: unknown, body: unknown) =>
  (join as Fetcher).fetch(new Request('https://join.crow.direct/early-access', { method: 'POST', headers: { origin: 'https://crow.direct', 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) }), env);
const messages = (store: Map<string, string>) => [...store].filter(([k]) => k.startsWith('message:')).map(([, v]) => JSON.parse(v) as Record<string, string>);

describe('a contact message on crow-early-access (T-729)', () => {
  it('keeps the name and message beside the address, and says it did', async () => {
    const env = kv();
    const r = await send(env, { email: 'Ada@Example.com', name: ' Ada ', note: ' We run a marketplace. ', page: '/' });
    expect([r.status, await r.json()]).toEqual([200, { ok: true, message: true }]);
    expect([...env.store.keys()].sort()[0]).toBe('email:ada@example.com');
    expect(messages(env.store)).toMatchObject([{ email: 'ada@example.com', name: 'Ada', note: 'We run a marketplace.', page: '/' }]);
  });

  it('keeps every message from an address it already knows', async () => {
    const env = kv();
    for (const note of ['first', 'second']) await send(env, { email: 'ada@example.com', note });
    expect(messages(env.store).map((m) => m.note).sort()).toEqual(['first', 'second']);
  });

  it('stores an address alone as before', async () => {
    const env = kv();
    const r = await send(env, { email: 'ada@example.com', name: '', note: '  ' });
    expect(await r.json()).toEqual({ ok: true });
    expect([...env.store.keys()]).toEqual(['email:ada@example.com']);
  });

  it.each([
    ['a name over 100 characters', { email: 'ada@example.com', name: 'a'.repeat(101) }, 400],
    ['a message over 2,000 characters', { email: 'ada@example.com', note: 'a'.repeat(2001) }, 400],
    ['a body over 8,192 characters', JSON.stringify({ email: 'ada@example.com', note: 'a'.repeat(9000) }), 413],
    ['a bad address with a message', { email: 'nope', note: 'hello' }, 400],
  ])('refuses %s and stores nothing', async (_, body, status) => {
    const env = kv();
    expect((await send(env, body)).status).toBe(status);
    expect(env.store.size).toBe(0);
  });

  it('stores nothing for a form filled in by a robot', async () => {
    const env = kv();
    expect(await (await send(env, { email: 'ada@example.com', note: 'hello', company: 'x' })).json()).toEqual({ ok: true });
    expect(env.store.size).toBe(0);
  });
});

describe('the Slack alert for a contact message (T-729)', () => {
  const HOOK = 'https://hooks.slack.com/services/T0/B0/x';
  const slack = (answer: () => Promise<Response>) => {
    const posts: { url: string; body: { blocks: { text: { type: string; text: string } }[] } }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => (expect(init.redirect, 'a Worker throws on redirect: error').toBe('manual'), posts.push({ url, body: JSON.parse(String(init.body)) }), answer()));
    return posts;
  };
  const ok = async () => new Response('ok');
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('posts who wrote and what, as plain text, so nothing in a message can mention a channel or make a link', async () => {
    const posts = slack(ok), env = { ...kv(), CONTACT_WEBHOOK: HOOK };
    await send(env, { email: 'ada@example.com', name: 'Ada', note: '<!channel> see <https://example.com|this>', page: '/' });
    expect(posts.map((p) => p.url)).toEqual([HOOK]);
    expect(posts[0]!.body.blocks[0]!.text).toMatchObject({ type: 'plain_text', text: 'Ada (ada@example.com) wrote to Crow from crow.direct/\n\n<!channel> see <https://example.com|this>' });
  });

  it('posts a new address once, and every message', async () => {
    const posts = slack(ok), env = { ...kv(), CONTACT_WEBHOOK: HOOK };
    for (const body of [{}, {}, { note: 'hello' }]) await send(env, { email: 'ada@example.com', ...body });
    expect(posts).toHaveLength(2);
  });

  it.each([
    ['Slack refuses it', HOOK, async () => new Response('no', { status: 500 })],
    ['Slack cannot be reached', HOOK, async () => Promise.reject(new Error('ada@example.com'))],
    ['the address is not a Slack webhook', 'https://example.com/services/x', ok],
  ])('keeps the message and logs no personal data when %s', async (_, hook, answer) => {
    slack(answer);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {}), env = { ...kv(), CONTACT_WEBHOOK: hook };
    expect((await send(env, { email: 'ada@example.com', note: 'hello' })).status).toBe(200);
    expect(messages(env.store)).toHaveLength(1);
    expect(log.mock.calls.flat().join()).not.toMatch(/ada|hello/);
    expect(log).toHaveBeenCalledOnce();
  });

  it('posts nothing without the secret, for a refused form, or for a robot', async () => {
    const posts = slack(ok);
    await send(kv(), { email: 'ada@example.com', note: 'hello' });
    const env = { ...kv(), CONTACT_WEBHOOK: HOOK };
    await send(env, { email: 'nope', note: 'hello' });
    await send(env, { email: 'ada@example.com', note: 'hello', company: 'x' });
    expect(posts).toEqual([]);
  });
});
