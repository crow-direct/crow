import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { recover } from '../scripts/recover.mjs';
import { stoppedForRecovery } from '../../../scripts/deploy-lib.mjs';

interface Version {
  id: string;
  number: number;
  code: string;
  key?: string | undefined;
}
interface Ran {
  code: number;
  stdout: string;
  out: string;
}

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const META = { start: '2026-11-19T17:40:00Z', settlement: 'sepolia', rules: '0xaa' };

class Cloudflare {
  versions: Version[] = [{ id: id(1), number: 1, code: 'good' }];
  live = id(1);
  calls: string[] = [];
  stored: unknown = { meta: META };
  running = '';
  fail: RegExp | undefined;
  dropsSecretOnUpload = false;

  get current(): Version {
    return this.versions.find((v) => v.id === this.live)!;
  }
  add(v: Omit<Version, 'id' | 'number'>): Version {
    const n = this.versions.length + 1;
    this.versions.push({ id: id(n), number: n, ...v });
    return this.versions.at(-1)!;
  }
  sh = async (cmd: string, args: string[], o: { input?: string } = {}): Promise<Ran> => {
    const line = [cmd, ...args].join(' ');
    this.calls.push(line);
    const say = (out: string, code = 0): Ran => ({ code, stdout: out, out });
    if (this.fail?.test(line)) return say('refused by the test', 1);
    const newest = this.versions.at(-1)!;
    if (cmd === 'gh') return say(this.running);
    if (cmd === 'git') return say('abcdef0123456789abcdef0123456789abcdef01\n');
    if (line.includes('deployments status')) return say(JSON.stringify({ versions: [{ version_id: this.live, percentage: 100 }] }));
    if (line.includes('versions list')) return say(JSON.stringify(this.versions));
    if (line.includes('versions secret put')) return say(`Success! Created version ${this.add({ code: newest.code, key: o.input }).id} with secret RECOVERY_KEY.`);
    if (line.includes('versions secret delete')) return say(`Success! Created version ${this.add({ code: newest.code }).id} with deleted secret RECOVERY_KEY.`);
    const deployed = /versions deploy (\S+)@100%/.exec(line)?.[1];
    if (deployed) return (this.live = deployed), say('');
    if (line.includes('wrangler deploy') && line.includes('op2')) return say('');
    if (line.includes('wrangler deploy')) return (this.live = this.add({ code: 'fixed', key: this.dropsSecretOnUpload ? undefined : newest.key }).id), say('');
    return say('');
  };
  fetch = async (url: URL, init?: { headers?: Record<string, string>; body?: string }): Promise<Response> => {
    const { key } = this.current;
    if (url.pathname === '/recovery') {
      if (!key) return new Response('{}', { status: 404 });
      if (init?.headers?.['authorization'] !== `Bearer ${key}`) return new Response('{}', { status: 503 });
      return Response.json(JSON.parse(init.body!).action === 'look' ? { now: 'b', stored: this.stored } : { undo: 'undo-bookmark' });
    }
    return key ? Response.json({ title: 'Stopped for recovery' }, { status: 503 }) : Response.json({});
  };
}

describe('recover.mjs against a stand-in for Cloudflare versions', () => {
  let home: string;
  let cf: Cloudflare;
  let said: string[];
  const file = () => join(home, '.holdback-op1-recovery.json');
  const run = (...argv: string[]) => recover(argv, { sh: cf.sh, fetch: cf.fetch, home, log: (s: string) => void said.push(s), sleep: async () => undefined } as never) as Promise<number>;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'crow-recover-'));
    cf = new Cloudflare();
    said = [];
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it('stop sets a fresh key on a version that goes live at once; start removes the key and the file', async () => {
    expect(await run('stop')).toBe(0);
    expect(cf.current).toMatchObject({ code: 'good', key: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(cf.calls.find((c) => c.includes('versions deploy'))).toContain('--durable-objects-code-update-mode immediate');
    expect(cf.calls.join(' ')).not.toContain(cf.current.key!);
    expect(said.join(' ')).not.toContain(cf.current.key!);
    expect(await run('start')).toBe(0);
    expect(cf.current.key).toBeUndefined();
    expect(existsSync(file())).toBe(false);
  });

  it('after a rollback: stop works, start waits for good code, code uploads it with the service still stopped', async () => {
    cf.live = cf.add({ code: 'bad' }).id;
    cf.live = id(1);
    expect(await run('stop')).toBe(0);
    expect(cf.current).toMatchObject({ code: 'bad', key: expect.any(String) });
    expect(said.join(' ')).toMatch(/check out good code and run code before start/);
    expect(await run('start')).toBe(1);
    expect(said.at(-1)).toMatch(/may hold the bad code/);
    expect(await run('code')).toBe(0);
    expect(cf.current).toMatchObject({ code: 'fixed', key: expect.any(String) });
    expect(cf.calls.filter((c) => c.includes('wrangler deploy -c')).map((c) => /wrangler\.\w+\.jsonc/.exec(c)![0])).toEqual(['wrangler.op1.jsonc', 'wrangler.op2.jsonc']);
    expect(await run('start')).toBe(0);
    expect([cf.current.code, cf.current.key]).toEqual(['fixed', undefined]);
  });

  it('a second stop keeps the key, also when Wrangler fails in between', async () => {
    await run('stop');
    const { key } = cf.current;
    cf.fail = /versions secret put/;
    expect(await run('stop')).toBe(1);
    expect(JSON.parse(readFileSync(file(), 'utf8')).key).toBe(key);
    cf.fail = undefined;
    expect(await run('stop')).toBe(0);
    expect(cf.current.key).toBe(key);
  });

  it('only the owner can read the key file, also when it was there before with wider access', async () => {
    await run('stop');
    chmodSync(file(), 0o644);
    await run('stop');
    expect(statSync(file()).mode & 0o777).toBe(0o600);
  });

  it('stop refuses while a deploy runs, and names the run to cancel', async () => {
    cf.running = '123\n';
    expect(await run('stop')).toBe(1);
    expect(said.at(-1)).toContain('gh run cancel 123');
    expect(cf.versions).toHaveLength(1);
  });

  it('code says so at once when the upload lost the key and the service runs', async () => {
    await run('stop');
    cf.dropsSecretOnUpload = true;
    expect(await run('code')).toBe(1);
    expect(said.at(-1)).toMatch(/^THE SERVICE IS RUNNING/);
  });

  it.each([
    ['the stored data is gone', { meta: null }, /would make new judges/],
    ['the stored data is a simulation', { meta: { ...META, settlement: 'sim' } }, /a world on sim, not the live one/],
    ['the stored data cannot be read', null, /cannot be read/],
  ])('start refuses when %s, and --anyway overrides it', async (_name, stored, why) => {
    await run('stop');
    cf.stored = stored;
    expect(await run('start')).toBe(1);
    expect(said.at(-1)).toMatch(why);
    expect(cf.current.key).toBeDefined();
    expect(await run('start', '--anyway')).toBe(0);
  });

  it.each([[['stop', '--worker', 'holdback-op']], [['stop', '--url', 'https://example.com']], [['restore']], [['look', '--bookmark', 'b']], [['stop', '--worker', 'crow-recovery-rehearsal']], [['wipe']], [[]]])('refuses %j with the usage and runs nothing', async (argv) => {
    expect(await run(...argv)).toBe(2);
    expect(cf.calls).toEqual([]);
  });

  it('look, restore and code say so when the service runs or no key is here', async () => {
    expect(await run('look')).toBe(1);
    expect(said.at(-1)).toMatch(/Run stop first/);
    writeFileSync(file(), JSON.stringify({ key: 'ab'.repeat(32), needsCode: false }));
    for (const argv of [['look'], ['restore', '--bookmark', 'b'], ['code'], ['start']]) {
      expect(await run(...argv)).toBe(1);
      expect(said.at(-1)).toMatch(/running, not stopped/);
    }
  });
});

describe('the deploy script and a stopped service', () => {
  const answer = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as never;
  it.each([
    [503, { title: 'Stopped for recovery' }, true],
    [503, { title: 'Overloaded' }, false],
    [200, { title: 'Stopped for recovery' }, false],
  ])('reads %s %j as stopped: %s', async (status, body, want) => expect(await stoppedForRecovery('https://op1.test', answer(status, body))).toBe(want));
  it('a node that does not answer is not a stopped one', async () => expect(await stoppedForRecovery('https://op1.test', (async () => Promise.reject(new Error('down'))) as never)).toBe(false));

  it('deploy.mjs refuses before any upload, and does not roll back, while the service is stopped', () => {
    const script = readFileSync(fileURLToPath(new URL('../scripts/deploy.mjs', import.meta.url)), 'utf8');
    expect(script.indexOf('if (await stoppedForRecovery(NODES[0]))')).toBeGreaterThan(0);
    expect(script.indexOf('if (await stoppedForRecovery(NODES[0]))')).toBeLessThan(script.indexOf('uploaded = true'));
    expect(script).toContain('uploaded && !override && !recovering ? [...WORKERS].reverse()');
  });
});
