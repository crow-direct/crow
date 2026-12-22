import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sendTo, type Send } from '../../examples/signed-verdict.ts';
import { EXIT } from './check.ts';
import { ioFrom, main as cli } from './cli.ts';
import { Person, request, scratch, Service, WORK } from './rehearse.ts';

const { root, drop } = scratch();
let service: Service;
let k = 0;
const ALONE = ['alone', 'request.json', 'work.md', '--yes'];

beforeAll(async () => {
  service = await new Service().start();
}, 60_000);
afterAll(async () => {
  await service?.close();
  drop();
});

async function answered(status: number, type: string, retryAfter: string | null): Promise<{ code: number; said: string }> {
  const p = new Person(root, `r${++k}`, { 'request.json': request(), 'work.md': WORK });
  const real = sendTo(service.url);
  const send: Send = async (path, init) => {
    const work = path === '/v1/verdicts' && typeof init?.body === 'string' && 'work' in (JSON.parse(init.body) as object);
    if (!work) return real(path, init);
    return new Response(JSON.stringify({ type, title: type, status, detail: 'a refusal made for this test' }), { status, headers: { 'content-type': 'application/problem+json', ...(retryAfter === null ? {} : { 'retry-after': retryAfter }) } });
  };
  const lines: string[] = [];
  for (const how of ['log', 'error'] as const) vi.spyOn(console, how).mockImplementation((x: unknown = '') => void lines.push(String(x)));
  const was = process.cwd();
  try {
    process.chdir(p.dir);
    return { code: await cli(ALONE, { ...ioFrom({ HOLDBACK_OPERATORS: service.url }), send }), said: lines.join('\n').replace(/\s+/g, ' ') };
  } finally {
    process.chdir(was);
    vi.restoreAllMocks();
  }
}

describe('Retry-After on a refusal of the work (crow#1407)', () => {
  it.each([
    ['a refusal that will not change, with Retry-After 0', 403, 'invalid_signature', '0'],
    ['a refusal that will not change, with Retry-After 30', 403, 'invalid_signature', '30'],
    ['a refusal that will not change, with Retry-After of a year', 422, 'invalid_terms', '31536000'],
  ])('%s: exit 4, and no word about running it again', async (_name, status, type, header) => {
    const r = await answered(status, type, header);
    expect(r.code).toBe(EXIT.refused);
    expect(r.said).toContain('Running the same command again will not change this');
    expect(r.said).not.toContain('Run it after');
  }, 60_000);

  it.each([
    ['a 429 with Retry-After 120', 429, '120', 'in 120 seconds'],
    ['a 503 with Retry-After 90', 503, '90', 'in 90 seconds'],
    ['a 429 with no header', 429, null, 'in 60 seconds'],
    ['a 429 with Retry-After 0', 429, '0', 'in 60 seconds'],
    ['a 429 with a Retry-After too large to be a date', 429, '1e300', 'in 60 seconds'],
    ['a 429 with a Retry-After that is no number', 429, 'soon', 'in 60 seconds'],
  ])('%s: exit 2, and the same command to run', async (_name, status, header, wait) => {
    const r = await answered(status, 'rate_limited', header);
    expect(r.code).toBe(EXIT.again);
    expect(r.said).toContain(wait);
  }, 60_000);

  it('a 429 that names a wait of more than seven days is read as the default wait, not as a date past the terms', async () => {
    const r = await answered(429, 'rate_limited', String(8 * 86_400));
    expect(r.code).toBe(EXIT.again);
    expect(r.said).toContain('in 60 seconds');
  }, 60_000);
});
