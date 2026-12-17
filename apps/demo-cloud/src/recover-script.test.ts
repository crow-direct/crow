import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { recover } from '../scripts/recover.mjs';
import { rollback, stoppedForRecovery } from '../../../scripts/deploy-lib.mjs';

interface Version {
  id: string;
  number: number;
  code: string;
  commit?: string;
  key?: string | undefined;
}
interface Ran {
  code: number;
  stdout: string;
  out: string;
}

const GOOD = 'a'.repeat(40);
const BAD = 'b'.repeat(40);
const sorted = (o: object) => JSON.stringify(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)));
const OLD_POLICY = { id: 'demo/p1', screenVersion: 'screen-retired-0', promptTemplateHash: '0x01', appealPromptTemplateHash: '0x02', aggregationVersion: 'agg-retired-0' };
const KEPT = JSON.parse(readFileSync(fileURLToPath(new URL('../../adjudicator/src/kept-policies.json', import.meta.url)), 'utf8')) as { default: object; registries: Array<{ hash: string; status: string }> };
const KEPT_REGISTRY = KEPT.registries.find((r) => r.status === 'kept')!.hash;
const CURRENT_POLICY = { id: 'demo/p1', ...KEPT.default };
const GUARD = (policy: object, registryHash = KEPT_REGISTRY) => ({
  registrations: [{ address: '0xjudge', policy, registryHash }],
  deals: [{ id: '0xdeal', state: 'Delivered', policyHash: sorted(policy), registryHash, primary: '0xjudge' }],
});
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const META = { start: '2026-11-19T17:40:00Z', settlement: 'sepolia', rules: '0xaa' };

class Cloudflare {
  versions: Version[] = [{ id: id(1), number: 1, code: 'good', commit: GOOD }];
  head = GOOD;
  secretsFiles: string[] = [];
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
    if (cmd === 'git' && args[0] === 'rev-parse') return say(`${this.head}\n`);
    if (cmd === 'git') return say('fatal: not in this test', 128);
    if (line.includes('deployments status')) return say(JSON.stringify({ versions: [{ version_id: this.live, percentage: 100 }] }));
    if (line.includes('versions list')) return say(JSON.stringify(this.versions));
    if (line.includes('versions secret put')) return say(`Success! Created version ${this.add({ code: newest.code, key: o.input }).id} with secret RECOVERY_KEY.`);
    if (line.includes('versions secret delete')) return say(`Success! Created version ${this.add({ code: newest.code }).id} with deleted secret RECOVERY_KEY.`);
    const deployed = /versions deploy (\S+)@100%/.exec(line)?.[1];
    if (deployed) return (this.live = deployed), say('');
    if (line.includes('wrangler deploy') && line.includes('op2')) return say('');
    const file = args[args.indexOf('--secrets-file') + 1];
    if (line.includes('wrangler deploy') && line.includes('--secrets-file') && file) {
      this.secretsFiles.push(file);
      const { RECOVERY_KEY } = JSON.parse(readFileSync(file, 'utf8')) as { RECOVERY_KEY: string };
      expect(statSync(file).mode & 0o777).toBe(0o600);
      return (this.live = this.add({ code: this.head === GOOD ? 'good' : 'checked-out', commit: this.head, key: RECOVERY_KEY }).id), say('');
    }
    if (line.includes('wrangler deploy')) return (this.live = this.add({ code: 'fixed', commit: this.head, key: this.dropsSecretOnUpload ? undefined : newest.key }).id), say('');
    return say('');
  };
  fetch = async (url: URL, init?: { headers?: Record<string, string>; body?: string }): Promise<Response> => {
    const { key } = this.current;
    if (url.pathname === '/recovery') {
      if (!key) return new Response('{}', { status: 404 });
      if (init?.headers?.['authorization'] !== `Bearer ${key}`) return new Response('{}', { status: 503 });
      return Response.json(JSON.parse(init.body!).action === 'look' ? { now: 'b', stored: this.stored } : { undo: 'undo-bookmark' });
    }
    if (key) return Response.json({ title: 'Stopped for recovery' }, { status: 503 });
    return Response.json(url.pathname === '/.well-known/holdback.json' ? { demo: { build: { commit: this.current.commit ?? null } } } : {});
  };
}

describe('recover.mjs against a stand-in for Cloudflare versions', () => {
  let home: string;
  let cf: Cloudflare;
  let said: string[];
  const file = () => join(home, '.holdback-op1-recovery.json');
  const run = (...argv: string[]) => recover(argv, { sh: cf.sh, fetch: cf.fetch, home, hashOf: sorted, log: (s: string) => void said.push(s), sleep: async () => undefined } as never) as Promise<number>;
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

  it('after a rollback, stop uploads the live commit with the key in one step, never the rolled-back code', async () => {
    cf.live = cf.add({ code: 'bad', commit: BAD }).id;
    cf.live = id(1);
    expect(await run('stop')).toBe(0);
    expect(cf.current).toMatchObject({ code: 'good', commit: GOOD, key: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(cf.versions.some((v) => v.code === 'bad' && v.key)).toBe(false);
    expect(cf.calls.some((c) => c.includes('versions secret'))).toBe(false);
    const upload = cf.calls.find((c) => c.includes('--secrets-file'))!;
    expect(upload).toContain('wrangler deploy -c apps/demo-cloud/wrangler.op1.jsonc');
    expect(upload).toContain('--durable-objects-code-update-mode immediate');
    expect(upload).not.toContain(cf.current.key!);
    expect(cf.secretsFiles.map(existsSync)).toEqual([false]);
    expect(await run('start')).toBe(0);
    expect([cf.current.code, cf.current.key]).toEqual(['good', undefined]);
  });

  it('after a rollback, stop refuses another checkout and keeps nothing; with --anyway it uploads it, and start waits for code', async () => {
    cf.live = cf.add({ code: 'bad', commit: BAD }).id;
    cf.live = id(1);
    cf.head = BAD;
    expect(await run('stop')).toBe(1);
    expect(said.at(-1)).toContain(`git switch --detach ${GOOD}`);
    expect([cf.versions.length, existsSync(file())]).toEqual([2, false]);
    expect(await run('stop', '--anyway')).toBe(0);
    expect(cf.current).toMatchObject({ code: 'checked-out', key: expect.any(String) });
    expect(said.at(-1)).toMatch(/run code before start/);
    expect(await run('start')).toBe(1);
    expect(said.at(-1)).toMatch(/may hold the bad code/);
    cf.head = GOOD;
    cf.stored = { meta: META, guard: GUARD(CURRENT_POLICY) };
    expect(await run('code')).toBe(0);
    expect(cf.calls.filter((c) => /wrangler deploy -c \S+ --var/.test(c)).map((c) => /wrangler\.\w+\.jsonc/.exec(c)![0])).toEqual(['wrangler.op1.jsonc', 'wrangler.op2.jsonc']);
    expect(await run('start')).toBe(0);
  });

  it('code refuses a commit that cannot judge an open deal, and names it; --anyway uploads it', async () => {
    await run('stop');
    cf.stored = { meta: META, guard: GUARD(OLD_POLICY) };
    const before = cf.versions.length;
    expect(await run('code')).toBe(1);
    expect(said.at(-1)).toMatch(/^This code could not judge open deals that our judges accepted, so nothing was uploaded:\n {2}0xdeal Delivered: this code does not carry screen-retired-0, /);
    expect(cf.versions).toHaveLength(before);
    expect(await run('code', '--anyway')).toBe(0);
    expect(cf.versions.length).toBeGreaterThan(before);
  });

  it('code passes a commit that carries every open deal\'s policy, and ignores deals of judges it does not run', async () => {
    await run('stop');
    const other = GUARD(OLD_POLICY);
    cf.stored = { meta: META, guard: { ...GUARD(CURRENT_POLICY), deals: [...GUARD(CURRENT_POLICY).deals, { ...other.deals[0]!, id: '0xelse', primary: '0xsomeone' }] } };
    expect(await run('code')).toBe(0);
  });

  it('code refuses when the stopped service cannot list its open deals', async () => {
    await run('stop');
    expect(await run('code')).toBe(1);
    expect(said.at(-1)).toMatch(/cannot list its open deals/);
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
    expect(await run('code', '--anyway')).toBe(1);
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

  it('a rollback takes a code update of at most 60 s; holdback-op1 deploys with 60 s; recover.mjs with immediate', async () => {
    const calls: string[][] = [];
    const run = async (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      return { code: 0, stdout: JSON.stringify({ versions: [{ version_id: 'v1', percentage: 100 }] }), out: '' };
    };
    expect(await rollback('holdback-op1', 'v1', 'test', run as never)).toBe(true);
    expect(calls[0]!.join(' ')).toMatch(/ rollback v1 --name holdback-op1 .*--durable-objects-code-update-mode deferred 60s$/);
    const config = readFileSync(fileURLToPath(new URL('../wrangler.op1.jsonc', import.meta.url)), 'utf8');
    expect(config).toContain('"code_update_strategy": { "mode": "deferred", "max_delay": 60 }');
    expect(readFileSync(fileURLToPath(new URL('../scripts/recover.mjs', import.meta.url)), 'utf8')).toContain("const IMMEDIATE = ['--durable-objects-code-update-mode', 'immediate'];");
  });
});
