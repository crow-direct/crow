import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startSimWorld, type SimWorld } from '@holdback/operator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RELEASE } from './release.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const NEWER = { current: { release: RELEASE + 1, date: '2027-01-08' }, ends: [] as J[] };
const UPDATE = `Release ${RELEASE + 1} of Crow's tools is out (2027-01-08), and this is release ${RELEASE}.`;
const WORK = JSON.stringify({ rows: 3 });
const TEMPLATE = {
  deliverable: { kind: 'dataset', description: 'Rows for {{name}}.', format: 'application/json' },
  checks: [{ id: 'rows', type: 'json_schema', required: true, schema: { type: 'object', required: ['rows'], properties: { rows: { type: 'integer' } } } }],
};
const SCOPE = JSON.stringify({ name: 'sample' });
const transcript = (who: string, text: string) => {
  if (process.env['RELEASE_TRANSCRIPT']) process.stdout.write(text.split('\n').filter(Boolean).map((l) => `${who} | ${l.slice(0, 700)}\n`).join(''));
};

describe('a newer release is published while a deal is under way, on the built serve.mjs and buy.mjs (crow#1325)', () => {
  let world: SimWorld, home: string, releasesUrl: string, apiUrl: string;
  let published: object | 'silent' = { ...NEWER, current: { release: RELEASE, date: '2026-12-16' } };
  let workReady = false;
  const servers: Server[] = [], children: ChildProcess[] = [];
  const listen = async (f: RequestListener) => {
    const s = createServer(f);
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  };

  beforeAll(async () => {
    world = await startSimWorld({ env: {}, onError: () => {} });
    home = mkdtempSync(join(tmpdir(), 'release-deal-'));
    for (const f of ['serve.mjs', 'buy.mjs']) copyFileSync(here(`../site/${f}`), join(home, f));
    symlinkSync(here('./node_modules'), join(home, 'node_modules'));
    writeFileSync(join(home, 'clock.mjs'), `import { existsSync } from 'node:fs';\nconst now = Date.now;\nDate.now = () => now() + (existsSync(${JSON.stringify(join(home, 'later'))}) ? 10_800_000 : 0);\n`);
    releasesUrl = `${await listen((_q, r) => void (published === 'silent' || r.end(JSON.stringify({ schema: 'crow.releases/1', ...published }))))}/releases.json`;
    apiUrl = await listen((q, r) => {
      const send = (status: number, v: string) => void r.writeHead(status, { 'content-type': 'application/json' }).end(v);
      q.resume();
      if (q.url === '/quote') return send(200, JSON.stringify({ quoteId: 'q', price: { token: 'tUSD', amount: '1000000' }, deliverWithinSec: 7200 }));
      if (q.url === '/jobs') return send(200, JSON.stringify({ jobId: `job-${String(q.headers['idempotency-key']).slice(2, 14)}` }));
      return workReady ? send(200, WORK) : send(202, '{"status":"running"}');
    });
    writeFileSync(join(home, 'template.json'), JSON.stringify(TEMPLATE));
    writeFileSync(join(home, 'seller.json'), JSON.stringify({
      port: 0, template: 'template.json', scope: { name: { type: 'string', pattern: '^[a-z]+$' } }, journal: 'journal.json', pollMs: 100,
      sellerApi: { quote: `${apiUrl}/quote`, start: `${apiUrl}/jobs`, result: `${apiUrl}/jobs/{jobId}/result` },
      timing: { offerExpiresInSec: 900, fundWithinSec: 1800, deliverWithinSec: 7200, judgeWithinSec: 300, fallbackWithinSec: 300, appealWindowSec: 0, appealDecideSec: 300 },
    }));
  }, 60_000);
  afterAll(async () => {
    for (const c of children) c.kill('SIGKILL');
    for (const s of servers) {
      s.closeAllConnections();
      s.close();
    }
    await world?.close();
    rmSync(home, { recursive: true, force: true });
  });

  function start(file: string, args: string[], env: Record<string, string>) {
    const child = spawn(process.execPath, [...(file === 'serve.mjs' ? ['--import', join(home, 'clock.mjs')] : []), join(home, file), ...args], { cwd: home, env: { PATH: process.env['PATH'] ?? '', HOME: home, HOLDBACK_OPERATORS: world.info.operators.join(','), CROW_RELEASES_URL: releasesUrl, ...env } });
    children.push(child);
    let out = '', err = '';
    child.stdout!.on('data', (d) => ((out += d), file === 'serve.mjs' && transcript('seller adapter', String(d))));
    child.stderr!.on('data', (d) => ((err += d), transcript(file === 'serve.mjs' ? 'seller adapter' : 'buyer', String(d))));
    return { child, out: () => out, err: () => err, done: new Promise<number | null>((r) => child.on('close', r)) };
  }
  async function until(what: string, ok: () => boolean, said: () => string, ms = 40_000) {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) if (ok()) return;
    throw new Error(`timed out waiting for ${what}:\n${said()}`);
  }
  async function adapter(key: string) {
    const a = start('serve.mjs', ['seller.json'], { HOLDBACK_KEY: key });
    await until('the adapter', () => /release \d+\. This adapter reads/.test(a.out()), () => a.out() + a.err());
    return { ...a, quote: /serves POST (\S+\/quote)/.exec(a.out())![1]! };
  }
  const journal = () => Object.values((JSON.parse(readFileSync(join(home, 'journal.json'), 'utf8')) as J).deals) as J[];

  it('the deal finishes first, then each side is told; a date is told at once; a silent list changes nothing', async () => {
    const { privateKey } = (await (await fetch(`${world.url}/accounts`, { method: 'POST' })).json()) as { privateKey: string };
    const first = await adapter(privateKey);
    expect(first.out()).toContain(`Crow's tools, release ${RELEASE}.`);

    published = NEWER;
    transcript('---', `The list now names release ${RELEASE + 1}. The buyer asks for a price.`);
    const shown = start('buy.mjs', [first.quote, 'keys', SCOPE, '5000000'], {});
    expect(await shown.done, shown.err()).toBe(3);
    expect(shown.err(), 'an offer waits for approval').not.toContain(UPDATE);
    const id = JSON.parse(shown.out()).commitmentId as string;

    transcript('---', 'The seller restarts its adapter with the deal open.');
    first.child.kill('SIGTERM');
    expect(await first.done).toBe(0);
    const second = await adapter(privateKey);
    const bought = start('buy.mjs', ['approve', 'keys', id, '5000000'], {});
    await until('the job', () => journal().some((d) => d.id === id && d.stage === 'started'), () => bought.err() + second.out());
    expect(second.out(), 'a funded deal is open').not.toContain(UPDATE);
    transcript('---', "The seller's work is ready.");
    workReady = true;
    expect(await bought.done, bought.err()).toBe(0);
    expect(JSON.parse(bought.out()).outcome).toBe('Released');
    expect(bought.err().trimEnd().split('\n').at(-1)).toContain(UPDATE);

    await until('the delivery in the journal', () => journal().find((d) => d.id === id).stage === 'delivered', second.out);
    await new Promise((r) => setTimeout(r, 500));
    expect(second.out(), 'the last judging deadline is ahead').not.toContain(UPDATE);
    transcript('---', "The adapter's clock moves 3 hours on, past the deal's last judging deadline.");
    mkdirSync(join(home, 'later'));
    await until('the notice in the adapter', () => second.out().includes(UPDATE), second.out);
    expect(second.out().split('\n').filter((l) => l.includes(UPDATE))).toHaveLength(1);
    rmSync(join(home, 'later'), { recursive: true });

    published = { ...NEWER, ends: [{ before: RELEASE + 1, at: '2000-01-01T00:00:00Z' }] };
    transcript('---', 'The list now claims that release 1 stopped working in 2000. A new deal still runs.');
    const asked = start('buy.mjs', [second.quote, 'keys-2', SCOPE, '5000000'], {});
    expect(await asked.done, asked.err()).toBe(3);
    const said = asked.err().trimEnd().split('\n');
    expect(said.at(-1), 'the last line is the command to run').toBe(JSON.parse(asked.out()).approve);
    expect(said.at(-3)).toContain('2000-01-01T00:00:00Z');
    published = 'silent';
    transcript('---', 'The list now takes the request and never answers.');
    const again = start('buy.mjs', ['approve', 'keys-2', JSON.parse(asked.out()).commitmentId, '5000000'], {});
    expect(await again.done, again.err()).toBe(0);
    expect(JSON.parse(again.out()).outcome).toBe('Released');
    expect(again.err()).not.toContain("Crow's tools");
  }, 150_000);
});
