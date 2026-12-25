import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadSecrets, mark } from './infra-op-stub.ts';
// @ts-expect-error: plain .mjs modules with no type declarations
import { balancesOf, beat, checkGas, eth, gasStep, logLines, main, readConfig, readNode, servicePosted, serviceStep, socketDown, step, unitProblem } from '../infra/host/heartbeat.mjs';
// @ts-expect-error: plain .mjs modules with no type declarations
import { FAILED_SECONDS_AFTER_ANSWER } from '../scripts/deploy-lib.mjs';

const ROOT = join(import.meta.dirname, '..');
const H = join(ROOT, 'infra/host');
const MIN = 60_000;

const units = [
  { unit: 'crow-secrets.service', name: 'the secrets loader', mustRun: true },
  { unit: 'crow-slack.service', name: "Crow's Slack app", mustRun: true },
  { unit: 'crow-procure-resume.service', name: 'the runner', mustRun: false },
];
const sock = { unit: 'crow-slack.service', name: 'the socket', grep: 'socket: ', up: 'socket: connected$', down: 'socket: (could not open a connection|Slack asked to reconnect)|Slack app started' };

describe('heartbeat: low gas', () => {
  const A = '0x601137a8de7e195e1426f57c053afa49b20ef555';
  const B = '0x5e7f1a8c06f357e8e321ba33a3ffb0b4a0fd3243';
  const addresses = [{ name: 'the funding lane', address: A, floorWei: '250000000000000000' }, { name: 'deal lane 1', address: B, floorWei: '20000000000000000' }];
  const cfg = { gas: { rpc: 'https://rpc.example', everyMinutes: 15, addresses } };
  const rpc = (wei: Record<string, string>) => {
    const seen: unknown[] = [];
    const send = vi.fn(async (_url: string, init: { body: string }) => {
      const batch = JSON.parse(init.body) as Array<{ id: number; method: string; params: [string, string] }>;
      seen.push(batch);
      return new Response(JSON.stringify(batch.map((c) => ({ jsonrpc: '2.0', id: c.id, result: `0x${BigInt(wei[c.params[0]] ?? '0').toString(16)}` }))));
    });
    return { send, seen };
  };

  it('reads the gas floors from the runner config and refuses a malformed one', () => {
    const g = readConfig(JSON.parse(readFileSync(join(ROOT, 'infra/runner/heartbeat.json'), 'utf8'))).gas;
    expect(g.everyMinutes).toBe(15);
    expect(g.addresses.map((a: { name: string; floorWei: string }) => [a.name, eth(a.floorWei)])).toEqual([["the relayer's funding lane", '0.2500 ETH'], ['relayer deal lane 1', '0.0200 ETH'], ['relayer deal lane 2', '0.0200 ETH'], ['relayer deal lane 3', '0.0200 ETH']]);
    expect(() => readConfig({ role: 'runner', units, gas: { ...cfg.gas, addresses: [{ ...addresses[0], floorWei: 0.25 }] } })).toThrow(/floorWei/);
    expect(() => readConfig({ role: 'runner', units, gas: { ...cfg.gas, rpc: 'http://rpc.example/' } })).toThrow(/https/);
  });

  it('asks for every balance in one batched eth_getBalance request', async () => {
    const { send, seen } = rpc({ [A]: '300000000000000000', [B]: '1' });
    expect(await balancesOf('https://rpc.example', [A, B], send)).toEqual({ [A]: '300000000000000000', [B]: '1' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(seen[0]).toEqual([{ jsonrpc: '2.0', id: 0, method: 'eth_getBalance', params: [A, 'latest'] }, { jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [B, 'latest'] }]);
  });

  it('posts once on crossing below, stays quiet while below, and posts again when refilled', () => {
    let r = gasStep({}, { [A]: '300000000000000000', [B]: '50000000000000000' }, addresses);
    expect(r.posts).toEqual([]);
    r = gasStep(r.state, { [A]: '249990000000000000', [B]: '50000000000000000' }, addresses);
    expect(r.posts).toEqual(['low gas: the funding lane 0x6011…f555 holds 0.2499 ETH on Sepolia, below its floor of 0.2500 ETH. Refill it.']);
    r = gasStep(r.state, { [A]: '100000000000000000', [B]: '50000000000000000' }, addresses);
    expect(r.posts).toEqual([]);
    r = gasStep(r.state, {}, addresses);
    expect(r.posts).toEqual([]);
    r = gasStep(r.state, { [A]: '1250000000000000000', [B]: '50000000000000000' }, addresses);
    expect(r.posts).toEqual(['gas back: the funding lane 0x6011…f555 holds 1.2500 ETH on Sepolia, above its floor of 0.2500 ETH.']);
    expect(gasStep(r.state, { [A]: '1250000000000000000', [B]: '50000000000000000' }, addresses).posts).toEqual([]);
  });

  it('reads the chain once every 15 minutes on the minute timer, and an RPC failure posts nothing', async () => {
    const low = rpc({ [A]: '1', [B]: '1' });
    let g = await checkGas(cfg, undefined, 0, low.send);
    expect(g.posts).toHaveLength(2);
    g = await checkGas(cfg, g.state, 14 * MIN, low.send);
    expect(low.send).toHaveBeenCalledTimes(1);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const down = vi.fn(async () => new Response('busy', { status: 503 }));
    g = await checkGas(cfg, g.state, 15 * MIN, down);
    expect(g.posts).toEqual([]);
    expect(log).toHaveBeenCalledWith('heartbeat: could not read the gas balances: the RPC answered 503');
    log.mockRestore();
    g = await checkGas(cfg, g.state, 30 * MIN, low.send);
    expect(g.posts).toEqual([]);
    expect(await checkGas({}, undefined, 0, low.send)).toEqual({ state: undefined, posts: [] });
  });
});

describe('heartbeat', () => {
  it('checks its config', () => {
    expect(readConfig({ role: 'runner', units, sockets: [sock] }).role).toBe('runner');
    expect(() => readConfig({ role: 'Runner!', units })).toThrow(/role/);
    expect(() => readConfig({ role: 'ops-agent', units: [] })).toThrow(/units/);
    expect(() => readConfig({ role: 'ops-agent', units: [{ unit: 'x', name: 'x', mustRun: true }] })).toThrow(/x.service/);
    expect(() => readConfig({ role: 'ops-agent', units, sockets: [{ ...sock, up: '(' }] })).toThrow();
    for (const f of ['../infra/runner/heartbeat.json']) expect(readConfig(JSON.parse(readFileSync(join(import.meta.dirname, f), 'utf8'))).role).toBe('runner');
  });

  it('names a unit that must run and does not, and one that keeps failing', () => {
    expect(unitProblem(units[1], { ActiveState: 'active', SubState: 'running' })).toBeNull();
    expect(unitProblem(units[1], { ActiveState: 'activating', SubState: 'auto-restart' })).toBe("Crow's Slack app is not running (activating, auto-restart)");
    expect(unitProblem(units[0], { ActiveState: 'failed', SubState: 'failed' })).toBe('the secrets loader is not running (failed)');
    expect(unitProblem(units[2], { ActiveState: 'inactive', SubState: 'dead' })).toBeNull();
    expect(unitProblem(units[2], { ActiveState: 'failed', SubState: 'failed' })).toMatch(/keeps failing/);
  });

  it('reads a socket from the last log line that matches its patterns', () => {
    const t = '2026-12-02T10:00:00.000Z';
    expect(socketDown(sock, [])).toBe(true);
    expect(socketDown(sock, [`${t} Crow's Slack app started for workspace T1, 1 channel(s)`])).toBe(true);
    expect(socketDown(sock, [`${t} Crow's Slack app started for workspace T1, 1 channel(s)`, `${t} socket: connected`])).toBe(false);
    expect(socketDown(sock, [`${t} socket: connected`, `${t} socket: Slack asked to reconnect (refresh_requested)`])).toBe(true);
    expect(socketDown(sock, [`${t} socket: connected`, `${t} socket: Slack asked to reconnect (x)`, `${t} socket: connected`])).toBe(false);
    expect(socketDown(sock, [`${t} socket: connected`, `${t} socket: could not open a connection: fetch failed`])).toBe(true);
  });

  it("reads the runner's socket only from the Slack app's own timestamped lines", () => {
    const real = readConfig(JSON.parse(readFileSync(join(ROOT, 'infra/runner/heartbeat.json'), 'utf8'))).sockets[0];
    const t = '2026-12-02T10:00:00.000Z';
    expect(socketDown(real, [`${t} Crow's Slack app started for workspace T1, 1 channel(s)`, `${t} socket: connected`])).toBe(false);
    expect(socketDown(real, [`${t} socket: connected`, `${t} socket: Slack asked to reconnect (refresh_requested)`])).toBe(true);
    expect(socketDown(real, [`${t} Crow's Slack app started for workspace T1, 1 channel(s)`, `${t} socket: handling an envelope failed: socket: connected`])).toBe(true);
    expect(socketDown(real, [`${t} socket: could not open a connection: fetch failed`, 'socket: connected'])).toBe(true);
  });

  it('reads the socket as connected right after a restart, though journalctl prints newest first with --grep and --lines', () => {
    const real = readConfig(JSON.parse(readFileSync(join(ROOT, 'infra/runner/heartbeat.json'), 'utf8'))).sockets[0];
    const at = (s: number) => ({ sec: 1_764_745_700 + s, msg: `${new Date((1_764_745_700 + s) * 1000).toISOString()}` });
    const journal = [
      [0, "Crow's Slack app started for workspace T0TEST, 1 channel(s)"], [1, 'probe show: exit 4'], [1, 'socket: connected'],
      [53, "Crow's Slack app started for workspace T0TEST, 1 channel(s)"], [53, 'probe crontab: not allowed'], [53, 'socket: connected'],
    ].map(([s, m]) => ({ sec: at(s as number).sec, MESSAGE: `${at(s as number).msg} ${m}` }));
    const journalctl = (_cmd: string, args: string[]) => {
      const since = Number(args[args.indexOf('--since') + 1]!.slice(1));
      const n = args.includes('-n') ? args[args.indexOf('-n') + 1]! : '';
      const grep = new RegExp(args[args.indexOf('-g') + 1]!);
      const newestFirst = args.includes('--reverse') || (n !== '' && !n.startsWith('+') && args.includes('-g'));
      const rows = journal.filter((e) => e.sec >= since && grep.test(e.MESSAGE)).map((e) => JSON.stringify({ MESSAGE: e.MESSAGE }));
      return `${(newestFirst ? rows.reverse() : rows).join('\n')}\n`;
    };
    const restartedAt = at(53).sec;
    expect(socketDown(real, logLines('crow-slack.service', real.grep, restartedAt, journalctl))).toBe(false);
    expect(socketDown(real, logLines('crow-slack.service', real.grep, at(0).sec, journalctl))).toBe(false);
    const asJournalPrints = journalctl('journalctl', ['--since', `@${restartedAt}`, '-n', '2000', '-g', real.grep]).trim().split('\n').map((l) => JSON.parse(l).MESSAGE);
    expect(socketDown(real, asJournalPrints)).toBe(true);
  });

  it('alerts once after N minutes, reminds every hour, and says when it is back', () => {
    const p = [{ key: 'crow-slack.service', text: "Crow's Slack app is not running (failed)" }];
    let r = step({}, p, 0, 5);
    expect(r.posts).toEqual([]);
    r = step(r.state, [{ ...p[0], text: 'another state text' }], 4 * MIN, 5);
    expect(r.posts).toEqual([]);
    r = step(r.state, p, 5 * MIN, 5);
    expect(r.posts).toEqual(["down: • Crow's Slack app is not running (failed), for 5 min"]);
    r = step(r.state, p, 30 * MIN, 5);
    expect(r.posts).toEqual([]);
    r = step(r.state, p, 65 * MIN, 5);
    expect(r.posts[0]).toMatch(/^still down: .* for 65 min$/);
    r = step(r.state, [], 66 * MIN, 5);
    expect(r.posts).toEqual(['back: every watched service runs and every socket is connected.']);
    expect(r.state).toEqual({ problems: {}, alerting: false, lastPost: 66 * MIN });
    expect(step(r.state, [], 67 * MIN, 5).posts).toEqual([]);
  });

  describe('the beat to the outside watch', () => {
    const env = { CROW_WATCH_URL: 'https://watch.example.test/beat', CROW_WATCH_TOKEN: 'x'.repeat(40) };
    const run = async (e: Record<string, string>, down: boolean, answer: () => Promise<unknown>) => {
      const calls: [string, { body: string; redirect: string; headers: Record<string, string> }][] = [];
      const said = vi.spyOn(console, 'log').mockImplementation(() => {});
      await beat(e, down, (url: string, init: (typeof calls)[number][1]) => { calls.push([url, init]); return answer(); });
      const log = said.mock.calls.map((c) => String(c[0])).join('\n');
      said.mockRestore();
      return { calls, log };
    };
    const ok = () => Promise.resolve({ ok: true, status: 204 });

    it('sends up or down with the token and follows no redirect', async () => {
      const up = await run(env, false, ok);
      expect(up.calls).toHaveLength(1);
      expect(up.calls[0]![0]).toBe(env.CROW_WATCH_URL);
      expect(up.calls[0]![1].body).toBe('{"state":"up"}');
      expect(up.calls[0]![1].redirect).toBe('error');
      expect(up.calls[0]![1].headers.authorization).toBe(`Bearer ${env.CROW_WATCH_TOKEN}`);
      expect(up.log).toBe('');
      expect((await run(env, true, ok)).calls[0]![1].body).toBe('{"state":"down"}');
    });

    it('sends nothing and says nothing when no watch is set', async () => {
      const r = await run({}, true, ok);
      expect(r.calls).toEqual([]);
      expect(r.log).toBe('');
    });

    it('sends nothing to a plain http address or with half a setup, and prints neither value', async () => {
      for (const bad of [{ ...env, CROW_WATCH_URL: 'http://watch.example.test/beat' }, { CROW_WATCH_URL: env.CROW_WATCH_URL }, { CROW_WATCH_TOKEN: env.CROW_WATCH_TOKEN }, { ...env, CROW_WATCH_TOKEN: 'short' }]) {
        const r = await run(bad as Record<string, string>, false, ok);
        expect(r.calls).toEqual([]);
        expect(r.log).toMatch(/no beat was sent/);
        expect(r.log).not.toMatch(/example\.test|xxxxx|short/);
      }
    });

    it('logs a refused or failed beat without the address or the token, and never throws', async () => {
      const refused = await run(env, false, () => Promise.resolve({ ok: false, status: 401 }));
      expect(refused.log).toBe('heartbeat: the outside watch did not take the beat (401)');
      const failed = await run(env, false, () => Promise.reject(new TypeError(`bad header ${env.CROW_WATCH_TOKEN} ${env.CROW_WATCH_URL}`)));
      expect(failed.log).toBe('heartbeat: the outside watch did not take the beat (TypeError)');
    });
  });

  it('forgets a problem that cleared before N minutes', () => {
    const p = [{ key: 'socket', text: 'down' }];
    let r = step({}, p, 0, 5);
    r = step(r.state, [], 2 * MIN, 5);
    r = step(r.state, p, 3 * MIN, 5);
    expect(step(r.state, p, 7 * MIN, 5).posts).toEqual([]);
    expect(step(r.state, p, 8 * MIN, 5).posts).toHaveLength(1);
  });
});

describe('heartbeat: the live service', () => {
  const real = () => readConfig(JSON.parse(readFileSync(join(ROOT, 'infra/runner/heartbeat.json'), 'utf8'))).service;
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);
  const C1 = `0x${'1'.repeat(40)}`;
  const C2 = `0x${'2'.repeat(40)}`;
  const discovery = (commit = A, contract = C1) => JSON.stringify({ domain: { name: 'Holdback', version: '0.8', chainId: 11155111, verifyingContract: contract }, demo: { build: { commit } } });
  const open: Server[] = [];
  const stop = (s: Server) => new Promise<void>((ok) => { s.closeAllConnections(); s.close(() => ok()); });
  afterEach(async () => { for (const s of open.splice(0)) if (s.listening) await stop(s); });
  const node = async (port = 0) => {
    const answer = { status: 200, body: discovery() };
    const server = createServer((_q, r) => r.writeHead(answer.status, { 'content-type': 'application/json', connection: 'close' }).end(answer.body));
    await new Promise<void>((ok) => server.listen(port, '127.0.0.1', ok));
    open.push(server);
    const at = (server.address() as AddressInfo).port;
    return { server, answer, port: at, host: `127.0.0.1:${at}`, url: `http://127.0.0.1:${at}/.well-known/holdback.json` };
  };
  const machine = (nodes: string[], extra: Record<string, unknown> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'crow-beat-'));
    const unit = (state: string) => writeFileSync(join(dir, 'systemctl'), `#!/bin/sh\necho ActiveState=${state}\necho SubState=${state}\n`);
    unit('active');
    chmodSync(join(dir, 'systemctl'), 0o755);
    writeFileSync(join(dir, 'heartbeat.json'), JSON.stringify({ role: 'runner', units: [units[0]], service: { ...real(), nodes }, ...extra }));
    const saved = () => JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as { alerting: boolean; service: { incidents: Record<string, { told: boolean }> } };
    const slack = { up: true, error: 0, tries: 0, texts: [] as string[], onPost: () => {} };
    const rpc = { wei: 10n ** 18n, reads: 0 };
    const send = (url: string, init: { body: string }) => {
      if (url === 'https://rpc.example/') {
        rpc.reads++;
        return Promise.resolve(new Response(JSON.stringify((JSON.parse(init.body) as { id: number }[]).map((c) => ({ id: c.id, result: `0x${rpc.wei.toString(16)}` })))));
      }
      if (!url.startsWith('https://hooks.slack.com/')) return fetch(url, init);
      slack.onPost();
      slack.tries++;
      if (!slack.up && slack.error) return Promise.resolve({ ok: false, status: slack.error });
      if (!slack.up) return Promise.reject(new TypeError('fetch failed'));
      slack.texts.push((JSON.parse(init.body) as { text: string }).text);
      return Promise.resolve({ ok: true, status: 200 });
    };
    const run = async (now: number) => {
      const said = vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.stubEnv('PATH', `${dir}:${process.env['PATH']}`);
      try { await main({ CROW_HEARTBEAT_CONFIG: join(dir, 'heartbeat.json'), STATE_DIRECTORY: dir, CROW_ALERTS_WEBHOOK: 'https://hooks.slack.com/services/T0/B0/test' }, now, send); } finally { vi.unstubAllEnvs(); said.mockRestore(); }
    };
    return { slack, run, unit, saved, rpc };
  };
  const T0 = Date.parse('2026-12-17T09:00:00Z');
  const TICK = 70_000;
  const minutes = async (m: ReturnType<typeof machine>, from: number, ticks: number, each?: (i: number) => void) => {
    for (let i = 0; i < ticks; i++) { each?.(i); await m.run(from + i * TICK); }
    return from + ticks * TICK;
  };

  it('alerts once within 10 minutes of a stopped server, and once when it is back', async () => {
    const [a, b] = [await node(), await node()];
    const m = machine([a.url, b.url]);
    let now = await minutes(m, T0, 1);
    await stop(a.server);
    await stop(b.server);
    const stopped = T0 + 1;
    let alertedAt = 0;
    for (let i = 0; i < 60; i++, now += TICK) {
      await m.run(now);
      if (m.slack.texts.length && !alertedAt) alertedAt = now;
    }
    expect(alertedAt - stopped).toBeGreaterThan(4 * MIN);
    expect(alertedAt - stopped).toBeLessThan(7.5 * MIN);
    expect(m.slack.texts).toHaveLength(1);
    expect(m.slack.texts[0]).toMatch(new RegExp(`^Critical · the live service is Down\\.\n• ${a.host}: no connection \\(ECONNREFUSED\\), 3 failed checks in a row since 2026-12-17 09:02 UTC\n• ${b.host}: no connection .*\nA delivery that is due can miss its deadline\\..*\nSeen from runner `));
    await node(a.port);
    await node(b.port);
    await minutes(m, now, 12);
    expect(m.slack.texts).toHaveLength(2);
    expect(m.slack.texts[1]).toMatch(new RegExp(`^Info · the live service answers again\\.\n• ${a.host}: back since .*, after 70 min\n• ${b.host}: `));
  });

  it('names the one server that fails, and says nothing about a short blip', async () => {
    const [a, b] = [await node(), await node()];
    const m = machine([a.url, b.url]);
    const now = await minutes(m, T0, 30, (i) => { b.answer.status = i % 6 < 4 ? 503 : 200; });
    expect(m.slack.texts).toEqual([]);
    b.answer.status = 503;
    await minutes(m, now, 12);
    expect(m.slack.texts).toHaveLength(1);
    expect(m.slack.texts[0]).toContain(`High · the live service is Degraded.\n• ${b.host}: HTTP 503, 3 failed checks`);
    expect(m.slack.texts[0]).not.toContain(a.host);
  });

  it('tries an alert again after Slack did not take it, and sends it once', async () => {
    const a = await node();
    const m = machine([a.url]);
    await stop(a.server);
    m.slack.up = false;
    const now = await minutes(m, T0, 10);
    expect(m.slack.texts).toEqual([]);
    m.slack.up = true;
    await minutes(m, now, 10);
    expect(m.slack.texts).toHaveLength(1);
  });

  it.each([['cannot be reached', 0, 1], ['answers with an error', 500, 2]])("sends the machine's own alert, its all-clear and a low-gas line again when Slack %s", async (_how, error, triesARun) => {
    const gas = { rpc: 'https://rpc.example/', everyMinutes: 15, addresses: [{ name: 'lane', address: C1, floorWei: '1000' }] };
    const m = machine([(await node()).url], { gas });
    const runs = async (from: number, n: number) => { for (let i = 0; i < n; i++) await m.run(from + i * TICK); return from + n * TICK; };
    let now = await runs(T0, 1);
    Object.assign(m.slack, { up: false, error });
    m.unit('failed');
    m.rpc.wei = 1n;
    now = await runs(now, 19);
    const before = m.slack.tries;
    now = await runs(now, 1);
    expect(m.slack.tries - before).toBe(triesARun);
    expect(m.slack.texts).toEqual([]);
    m.slack.up = true;
    now = await runs(now, 10);
    expect(m.slack.texts.map((t) => t.replace(/^Crow runner \S+ /, '').slice(0, 8))).toEqual(['down: • ', 'low gas:']);
    expect(m.rpc.reads).toBeLessThan(30);
    m.slack.up = false;
    m.unit('active');
    now = await runs(now, 5);
    m.slack.up = true;
    await runs(now, 10);
    expect(m.slack.texts).toHaveLength(3);
    expect(m.slack.texts[2]).toContain(': back: every watched service runs');
  });

  it('marks an alert as sent only after Slack took it, so a run that is stopped halfway sends it again', async () => {
    const a = await node();
    const m = machine([a.url]);
    const told: boolean[] = [];
    m.slack.onPost = () => { const s = m.saved(); told.push(s.alerting, Object.values(s.service.incidents)[0]!.told); };
    await stop(a.server);
    m.unit('failed');
    await minutes(m, T0, 12);
    expect(told).toEqual([false, false, false, true]);
    expect(m.saved().alerting).toBe(true);
    expect(Object.values(m.saved().service.incidents)[0]!.told).toBe(true);
  });

  it('stops reading a huge answer early, and still sends an alert about the machine', async () => {
    const huge = gzipSync(Buffer.alloc(200 * 1024 * 1024, '['));
    const bomb = createServer((_q, r) => r.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' }).end(huge));
    await new Promise<void>((ok) => bomb.listen(0, '127.0.0.1', ok));
    open.push(bomb);
    const url = `http://127.0.0.1:${(bomb.address() as AddressInfo).port}/x`;
    expect(huge.byteLength).toBeLessThan(1024 * 1024);
    const t = Date.now();
    expect((await readNode(url)).why).toBe('an answer over 64 KB');
    await expect(balancesOf(url, [C1])).rejects.toThrow('an answer over 64 KB');
    expect(Date.now() - t).toBeLessThan(2000);
    const m = machine([url]);
    m.unit('failed');
    await minutes(m, T0, 8);
    expect(m.slack.texts.some((x) => x.includes(': down: • the secrets loader is not running'))).toBe(true);
    expect(readFileSync(join(H, 'systemd/crow-heartbeat.service'), 'utf8')).toMatch(/^TimeoutStartSec=90$/m);
  });

  it('sends four messages for a service that fails on and off all day, the last when it stays up', () => {
    const cfg = real();
    const texts: [number, string][] = [];
    let state = {};
    let i = 0;
    const check = (good: boolean) => {
      const now = T0 + i++ * 2 * MIN;
      const r = serviceStep(state, [good ? { host: 'a', build: A, contract: C1 } : { host: 'a', why: 'HTTP 503' }], cfg, now);
      state = r.state;
      for (const p of r.posts as { keys: string[]; over: boolean; text: string }[]) {
        texts.push([i, p.text]);
        state = servicePosted(state, p);
      }
    };
    for (let n = 0; n < 144; n++) for (const good of [false, false, false, true, true]) check(good);
    expect(texts.map(([, t]) => t.split(' ·')[0])).toEqual(['Critical', 'Info', 'Critical']);
    expect(texts[0]![1]).not.toContain('on and off');
    expect(texts[2]![1]).toContain('It fails on and off. The next message comes after about 60 min of good checks.');
    const last = i;
    for (let n = 0; n < 40; n++) check(true);
    expect(texts).toHaveLength(4);
    expect(texts[3]![1]).toMatch(/^Info · the live service answers again/);
    expect((texts[3]![0] - last) * 2).toBeGreaterThanOrEqual(56);
    for (let n = 0; n < 40; n++) check(true);
    for (let n = 0; n < 3; n++) check(false);
    expect(texts).toHaveLength(5);
    expect(texts[4]![1]).not.toContain('on and off');
  });

  it('alerts when the servers name another build or contract for longer than a deploy takes', async () => {
    for (const [other, shown] of [[discovery(B), 'build bbbbbbb'], [discovery(A, C2), `contract ${C2}`]] as const) {
      const [a, b] = [await node(), await node()];
      const m = machine([a.url, b.url]);
      b.answer.body = other;
      let now = await minutes(m, T0, 24);
      expect(m.slack.texts).toEqual([]);
      now = await minutes(m, now, 20);
      expect(m.slack.texts).toHaveLength(1);
      expect(m.slack.texts[0]).toMatch(/^High · the API servers have disagreed for 3[0-3] min/);
      expect(m.slack.texts[0]).toContain(shown);
      b.answer.body = discovery();
      await minutes(m, now, 12);
      expect(m.slack.texts).toHaveLength(2);
      expect(m.slack.texts[1]).toMatch(/^Info · the API servers agree again since /);
    }
  });

  it('sends one message when the second server fails or recovers one check after the first', () => {
    const cfg = real();
    const down = (host: string) => ({ host, why: 'HTTP 503' });
    const up = (host: string) => ({ host, build: A, contract: C1 });
    const texts: string[] = [];
    let state = {};
    [[down('a'), up('b')], [down('a'), down('b')], [down('a'), down('b')], [down('a'), down('b')], [up('a'), down('b')], [up('a'), up('b')], [up('a'), up('b')]].forEach((reads, i) => {
      const r = serviceStep(state, reads, cfg, T0 + i * 2 * MIN);
      state = r.state;
      for (const p of r.posts as { keys: string[]; over: boolean; text: string }[]) {
        texts.push(p.text);
        state = servicePosted(state, p);
      }
    });
    expect(texts).toHaveLength(2);
    for (const t of texts) expect(t).toMatch(/• a: .*\n• b: /);
  });

  it('outlasts what the deploy script allows a normal deploy', () => {
    const cfg = real();
    const deploy = readFileSync(join(ROOT, 'apps/demo-cloud/scripts/deploy.mjs'), 'utf8');
    const limit = (name: string) => Number(deploy.match(new RegExp(`^const ${name} = ([\\d_]+);`, 'm'))![1]!.replaceAll('_', ''));
    expect((cfg.failChecks - 1) * cfg.everyMinutes * 60).toBeGreaterThan(FAILED_SECONDS_AFTER_ANSWER);
    expect(cfg.disagreeMinutes * MIN).toBeGreaterThan(limit('STATUS_TIMEOUT_MS') + limit('COMMIT_TIMEOUT_MS') + limit('SMOKE_TIMEOUT_MS'));
  });

  it('counts a redirect, a page that is not discovery and a hung server as failures', async () => {
    const a = await node();
    expect(await readNode(a.url)).toEqual({ host: a.host, build: A, contract: `${C1} on chain 11155111, domain version 0.8`, alerts: 0, lost: [] });
    for (const body of ['<html>', '{}', 'null']) {
      a.answer.body = body;
      expect(await readNode(a.url)).toEqual({ host: a.host, why: "an answer without Crow's discovery" });
    }
    a.answer.status = 301;
    expect(await readNode(a.url)).toEqual({ host: a.host, why: 'HTTP 301' });
    const hung = () => Promise.reject(new DOMException('timed out', 'TimeoutError'));
    expect(await readNode(a.url, hung)).toEqual({ host: a.host, why: 'no answer in 10 s' });
  });

  it('counts the judges\' alerts in discovery, and passes on no text of theirs', async () => {
    const a = await node();
    const said = (lostKeys: unknown) => JSON.stringify({ ...JSON.parse(discovery()), demo: { build: { commit: A }, judges: { lostKeys } } });
    a.answer.body = said([{ commitmentId: '<!channel> https://evil.example', role: 'primary' }]);
    expect(await readNode(a.url)).toMatchObject({ alerts: 1, lost: [] });
    const id = `0x${'Ab'.repeat(32)}`;
    a.answer.body = said([{ commitmentId: id, role: 'fallback', deadline: 'fallbackBy', at: '2026-12-18T10:00:00Z', note: '<!channel>' }, { commitmentId: id, role: 'primary', deadline: 'judgeBy', at: 'tomorrow <!here>' }]);
    expect(await readNode(a.url)).toMatchObject({ alerts: 2, lost: [{ deal: id.toLowerCase(), role: 'fallback', deadline: 'fallbackBy', at: '2026-12-18T10:00:00Z' }] });
    a.answer.body = said(Array.from({ length: 500 }, (_, i) => `x${i}`));
    expect((await readNode(a.url)).alerts).toBe(99);
    a.answer.body = said('not a list');
    expect((await readNode(a.url)).alerts).toBe(0);
  });

  it('reads the deals World set aside, and names each by its ID only (crow#1387)', async () => {
    const a = await node();
    const id = `0x${'Cd'.repeat(32)}`;
    a.answer.body = JSON.stringify({ ...JSON.parse(discovery()), demo: { build: { commit: A }, judges: { setAside: [{ commitmentId: id, row: `b:${id}`, reason: '<!channel> https://evil.example' }, { commitmentId: 'not an id' }] } } });
    expect(await readNode(a.url)).toMatchObject({ aside: 2, asideDeals: [id.toLowerCase()] });
  });

  it('posts at the first check that sees a deal set aside, and once more when none is left (crow#1387)', () => {
    const cfg = real();
    const deal = `0x${'cd'.repeat(32)}`;
    const read = (aside: number) => ['api.crow.direct', 'api2.crow.direct'].map((host) => ({ host, build: A, contract: C1, alerts: 0, lost: [], ...(aside ? { aside, asideDeals: [deal] } : {}) }));
    let state: Record<string, unknown> = {};
    const texts: string[] = [];
    const run = (aside: number, i: number) => {
      const r = serviceStep(state, read(aside), cfg, T0 + i * cfg.everyMinutes * MIN);
      for (const p of r.posts) texts.push(p.text);
      state = r.posts.reduce((st, p) => servicePosted(st, p), r.state);
    };
    run(0, 0);
    run(1, 1);
    expect(texts).toEqual([expect.stringMatching(/^High · the live service set aside 1 stored deal row it cannot read, and acts on nothing for that deal; every other deal goes on\.\n• deal 0xcd/)]);
    expect(texts[0]).toMatch(/docs\/world-recovery\.md/);
    run(1, 2);
    expect(texts).toHaveLength(1);
    for (let i = 3; i < 3 + cfg.backChecks; i++) run(0, i);
    expect(texts[1]).toMatch(/^Info · the live service holds no set-aside deal row since /);
  });

  it('reads low relayer lanes and failing resends, and takes no free text from them (crow#1329)', async () => {
    const a = await node();
    const id = `0x${'Ef'.repeat(32)}`;
    const lane = `0x${'Aa'.repeat(20)}`;
    const since = '2026-12-25T10:00:00.000Z';
    a.answer.body = JSON.stringify({ ...JSON.parse(discovery()), demo: { build: { commit: A }, relayer: { lowLanes: [lane, '<!channel>'], failing: [{ commitmentId: id, since, error: 'the contract refuses it' }, { commitmentId: id, since, error: '<!channel> https://evil.example' }, { commitmentId: 'x', since, error: 'a' }] } } });
    expect(await readNode(a.url)).toMatchObject({ lowLanes: [lane.toLowerCase()], failing: [{ deal: id.toLowerCase(), since, error: 'the contract refuses it' }, { deal: id.toLowerCase(), since, error: 'not named' }] });
  });

  it('posts one alert for a lane that stays low and one for each deal whose resend keeps failing, not one per check (crow#1329)', () => {
    const cfg = real();
    const lane = `0x${'aa'.repeat(20)}`;
    const deal = (x: string) => `0x${x.repeat(32)}`;
    let state: Record<string, unknown> = {};
    let texts: string[] = [];
    let i = 0;
    const run = (over: object) => {
      const reads = ['api.crow.direct', 'api2.crow.direct'].map((host) => ({ host, build: A, contract: C1, alerts: 0, lost: [], ...over }));
      const r = serviceStep(state, reads, cfg, T0 + i++ * cfg.everyMinutes * MIN);
      texts = r.posts.map((p) => p.text);
      state = r.posts.reduce((st, p) => servicePosted(st, p), r.state);
      return texts;
    };
    const failing = (...ids: string[]) => ({ failing: ids.map((x) => ({ deal: deal(x), since: '2026-12-25T10:00:00.000Z', error: 'the contract refuses it' })) });
    for (let n = 1; n < cfg.failChecks; n++) expect(run({ lowLanes: [lane] })).toEqual([]);
    expect(run({ lowLanes: [lane] })).toEqual([expect.stringMatching(new RegExp(`^High · 1 relayer lane of the live service stays below the gas floor since .*\\n• ${lane}`))]);
    expect(run({ lowLanes: [lane] })).toEqual([]);
    for (let n = 1; n < cfg.backChecks; n++) expect(run({})).toEqual([]);
    expect(run({})).toEqual([expect.stringMatching(/^Info · every relayer lane .* above its gas floor again/)]);
    expect(run(failing('cd'))).toEqual([expect.stringMatching(/^High · the chain took back a step of a deal, .*\n• deal 0xcdcd.*, since 2026-12-25 10:00 UTC: the contract refuses it\n/)]);
    expect(run(failing('cd'))).toEqual([]);
    expect(run(failing('cd', 'ef'))).toEqual([expect.stringMatching(/^High · .*\n• deal 0xefef/)]);
    expect(run(failing('cd', 'ef'))).toEqual([]);
    for (let n = 1; n < cfg.backChecks; n++) expect(run({})).toEqual([]);
    expect(run({})).toEqual([expect.stringMatching(/^Info · no resend is failing any more for deal 0xcdcd.*, deal 0xefef/)]);
    expect(run({})).toEqual([]);
  });

  it('posts at the first check that sees a judge alert, and once more when the alerts are gone', () => {
    const cfg = real();
    const deal = `0x${'ab'.repeat(32)}`;
    const lost = (n: number) => Array.from({ length: Math.min(n, 1) }, () => ({ deal, role: 'primary', deadline: 'judgeBy', at: '2026-12-18T10:00:00Z' }));
    const read = (alerts: number) => [{ host: 'api.crow.direct', build: A, contract: C1, alerts, lost: lost(alerts) }, { host: 'api2.crow.direct', build: A, contract: C1, alerts, lost: lost(alerts) }];
    let state: Record<string, unknown> = {};
    const texts: string[] = [];
    const run = (alerts: number, i: number) => {
      const r = serviceStep(state, read(alerts), cfg, T0 + i * cfg.everyMinutes * MIN);
      for (const p of r.posts) texts.push(p.text);
      state = r.posts.reduce((st, p) => servicePosted(st, p), r.state);
    };
    run(0, 0);
    expect(texts).toEqual([]);
    run(2, 1);
    expect(texts).toEqual([expect.stringMatching(/^High · a judge of the live service cannot judge 2 deals: it lost its key, so it signs nothing, and no record blames the seller\.\n/)]);
    expect(texts[0]).toContain(`• deal ${deal}: the primary adjudicator's turn ends at judgeBy 2026-12-18T10:00:00Z`);
    expect(texts[0]).toContain('• and 1 more, in demo.judges.lostKeys at https://api.crow.direct/.well-known/holdback.json');
    expect(texts[0]).toMatch(/Before each deadline, ask the buyer to accept the delivery, or both parties to settle/);
    run(2, 2);
    run(1, 3);
    expect(texts).toHaveLength(1);
    for (let i = 4; i < 4 + cfg.backChecks; i++) run(0, i);
    expect(texts).toHaveLength(2);
    expect(texts[1]).toMatch(/^Info · the live service's judges report no deal they cannot judge since /);
    expect(texts.join(' ')).not.toMatch(/evil|<!/);
  });

  it("counts a server whose view of the chain is more than 20 minutes old as failing; one at 20 minutes, or without the number, answers (crow#1376)", async () => {
    const a = await node();
    const withLag = (lagSec: unknown) => JSON.stringify({ ...JSON.parse(discovery()), head: { eventSeq: 1, lagSec } });
    a.answer.body = withLag(1_201);
    expect(await readNode(a.url)).toEqual({ host: a.host, why: 'its view of the chain is 20 min old (head.lagSec 1201)' });
    for (const ok of [1_200, 0, '9999', null]) {
      a.answer.body = withLag(ok);
      expect(await readNode(a.url)).toEqual({ host: a.host, build: A, contract: `${C1} on chain 11155111, domain version 0.8`, alerts: 0, lost: [] });
    }
    const cfg = real();
    let state = {};
    const texts: string[] = [];
    for (let i = 0; i < cfg.failChecks; i++) {
      const reads = ['a', 'b'].map((host) => ({ host, why: 'its view of the chain is 31 min old (head.lagSec 1860)' }));
      const r = serviceStep(state, reads, cfg, T0 + i * cfg.everyMinutes * MIN);
      state = r.state;
      for (const p of r.posts as { text: string }[]) texts.push(p.text);
      if (i < cfg.failChecks - 1) expect(texts).toEqual([]);
    }
    expect(texts).toHaveLength(1);
    expect(texts[0]).toMatch(/^High · the live service answers, but has fallen behind the chain\.\n• a: its view of the chain is 31 min old/);
  });

  it('reads both live servers from the runner config and refuses a malformed section', () => {
    expect(real().nodes.map((n: string) => new URL(n).host)).toEqual(['api.crow.direct', 'api2.crow.direct']);
    for (const bad of [{ nodes: [] }, { nodes: ['http://api.crow.direct/'] }, { nodes: ['https://a.test/x', 'https://a.test/y'] }, { failChecks: 0 }, { everyMinutes: '2' }]) {
      expect(() => readConfig({ role: 'runner', units, service: { ...real(), ...bad } })).toThrow(/service\./);
    }
  });
});

describe('load-secrets.sh', () => {
  const refs = (dir: string, name: string, text: string) => writeFileSync(join(dir, name), text);
  const manifest = 'vault crow-test\ndir {run}/svc svc\nenv {refs}/a.refs {run}/svc/a.env svc required\nenv {refs}/b.refs {run}/svc/a.env svc optional\ndoc test-key {run}/svc/key.json svc\n';
  const values = { 'op://crow-test/one/credential': 'SEKRIT-one' };
  const docs = { 'test-key': JSON.stringify({ privateKey: mark('k') }) };
  const setup = () => {
    const d = mkdtempSync(join(tmpdir(), 'crow-refs-'));
    refs(d, 'a.refs', '# a comment\nONE=op://crow-test/one/credential\nPLAIN=https://example.test\n');
    refs(d, 'b.refs', 'TWO=op://crow-test/two/credential\n');
    return d;
  };

  it('follows the manifest: appends env lines to one file, writes documents, mode 0400, prints no value', () => {
    const r = loadSecrets(manifest, values, docs, { refs: setup() });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(join(r.run, 'svc/a.env'), 'utf8')).toBe("ONE='SEKRIT-one'\nPLAIN='https://example.test'\n");
    expect(statSync(join(r.run, 'svc/a.env')).mode & 0o777).toBe(0o400);
    expect(statSync(join(r.run, 'svc/key.json')).mode & 0o777).toBe(0o400);
    expect(statSync(join(r.run, 'svc')).mode & 0o777).toBe(0o700);
    expect(readdirSync(join(r.run, 'svc')).sort()).toEqual(['a.env', 'key.json']);
    expect(`${r.stdout}${r.stderr}`).not.toMatch(/SEKRIT|TESTTOKEN/);
    expect(r.stdout).toMatch(/b\.refs: 0 value\(s\) for .*a\.env, 1 optional item\(s\) missing or empty/);
  });

  it('refuses a missing token, a missing item, another vault, a bad manifest and a value it cannot quote', () => {
    const d = setup();
    expect(loadSecrets(manifest, values, docs, { refs: d, token: '' }).stderr).toMatch(/no service-account token/);
    const noItem = loadSecrets(manifest, {}, docs, { refs: d });
    expect(noItem.status).toBe(1);
    expect(noItem.stderr).toMatch(/could not read op:\/\/crow-test\/one\/credential/);
    expect(existsSync(join(noItem.run, 'svc/a.env'))).toBe(false);
    expect(readdirSync(join(noItem.run, 'svc'))).toEqual([]);
    expect(loadSecrets(manifest.replace('vault crow-test', 'vault crow-other'), values, docs, { refs: d }).stderr).toMatch(/names a vault other than crow-other/);
    expect(loadSecrets(`env ${d}/a.refs /x svc required\n`, values, docs).stderr).toMatch(/vault comes first/);
    expect(loadSecrets('vault crow-test\nexec rm -rf /\n', values, docs).stderr).toMatch(/unknown line kind exec/);
    const quoted = loadSecrets(manifest, { 'op://crow-test/one/credential': "SEKRIT'x" }, docs, { refs: d });
    expect(quoted.stderr).toMatch(/holds a quote or a line break/);
    expect(quoted.stderr).not.toMatch(/SEKRIT/);
    expect(loadSecrets(manifest, values, { 'test-key': '["a"]' }, { refs: d }).stderr).toMatch(/test-key is not key.json/);
  });

  it('skips an optional item whose value is empty, and refuses an empty required one', () => {
    const d = setup();
    const r = loadSecrets(manifest, { ...values, 'op://crow-test/two/credential': '' }, docs, { refs: d });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(join(r.run, 'svc/a.env'), 'utf8')).toBe("ONE='SEKRIT-one'\nPLAIN='https://example.test'\n");
    expect(r.stdout).toMatch(/b\.refs: 0 value\(s\) for .*a\.env, 1 optional item\(s\) missing or empty/);
    const empty = loadSecrets(manifest, { 'op://crow-test/one/credential': '' }, docs, { refs: d });
    expect(empty.status).toBe(1);
    expect(empty.stderr).toMatch(/ONE is empty: fill its item in the vault crow-test/);
  });

  it('tries again after a failed load when started with --retry, and stops at the first failure without it', () => {
    const d = setup();
    expect(loadSecrets(manifest, values, docs, { refs: d, failFirst: true }).status).toBe(1);
    const r = loadSecrets(manifest, values, docs, { refs: d, failFirst: true, args: ['--retry'] });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toMatch(/trying again in 1 s/);
    expect(readFileSync(join(r.run, 'svc/a.env'), 'utf8')).toBe("ONE='SEKRIT-one'\nPLAIN='https://example.test'\n");
  });

  it('writes through no symbolic link planted in a service folder, and leaves no staging folder behind', () => {
    const d = setup();
    const victim = join(d, 'victim');
    writeFileSync(victim, 'untouched');
    const pre = mkdtempSync(join(tmpdir(), 'crow-plant-'));
    const r0 = loadSecrets(manifest, values, docs, { refs: d });
    expect(r0.status, r0.stderr).toBe(0);
    for (const f of ['a.env', 'key.json']) rmSync(join(r0.run, 'svc', f));
    symlinkSync(victim, join(r0.run, 'svc', 'a.env'));
    symlinkSync(victim, join(r0.run, 'svc', 'key.json'));
    symlinkSync(victim, join(r0.run, 'svc', 'a.env.building'));
    const r = spawnSync('bash', [join(H, 'load-secrets.sh')], { encoding: 'utf8', env: { PATH: process.env['PATH'], CROW_ETC: join(r0.dir, 'etc'), CROW_OP: join(r0.dir, 'op'), CROW_STAGE: pre } });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(victim, 'utf8')).toBe('untouched');
    expect(lstatSync(join(r0.run, 'svc', 'a.env')).isSymbolicLink()).toBe(false);
    expect(lstatSync(join(r0.run, 'svc', 'key.json')).isSymbolicLink()).toBe(false);
    expect(readdirSync(pre)).toEqual([]);
    symlinkSync(d, join(d, 'linkdir'));
    const linked = loadSecrets(`vault crow-test\ndir ${join(d, 'linkdir')} svc\n`, values, docs, { refs: d });
    expect(linked.status).toBe(1);
    expect(linked.stderr).toMatch(/is a symbolic link/);
  });

  it('writes a document as it is for a file line, such as a PEM key', () => {
    const pem = '-----BEGIN TEST KEY-----\nSEKRIT\n-----END TEST KEY-----\n';
    const r = loadSecrets('vault crow-test\ndir {run}/svc svc\nfile app-pem {run}/svc/app.pem svc\n', {}, { 'app-pem': pem });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(join(r.run, 'svc/app.pem'), 'utf8')).toBe(pem);
    expect(statSync(join(r.run, 'svc/app.pem')).mode & 0o777).toBe(0o400);
    expect(`${r.stdout}${r.stderr}`).not.toMatch(/SEKRIT/);
    expect(loadSecrets('vault crow-test\nfile app-pem /nowhere/x svc\n', {}, { 'app-pem': '' }).status).toBe(1);
  });
});

describe('pinned_key in base.sh', () => {
  const fn = readFileSync(join(H, 'base.sh'), 'utf8').match(/^pinned_key\(\) \{[\s\S]*?^\}$/m)![0];
  const home = mkdtempSync(join(tmpdir(), 'crow-gpg-'));
  const gpg = (...a: string[]) => spawnSync('gpg', ['--batch', '--homedir', home, ...a], { encoding: 'utf8' });
  const fprOf = (uid: string) => gpg('--with-colons', '--list-keys', uid).stdout.split('\n').find((l) => l.startsWith('fpr:'))!.split(':')[9]!;
  const check = (asc: string, fpr: string) => spawnSync('bash', ['-c', `${fn}\npinned_key "$1" "$2" "$3"`, 'x', asc, fpr, join(home, 'out.gpg')], { encoding: 'utf8' });

  it('keeps only the pinned key, and refuses a file without it', () => {
    for (const u of ['pinned@crow.test', 'extra@crow.test']) expect(gpg('--passphrase', '', '--quick-gen-key', u, 'ed25519', 'sign', 'never').status).toBe(0);
    const pinned = fprOf('pinned@crow.test');
    const both = join(home, 'both.asc');
    writeFileSync(both, gpg('--armor', '--export', 'pinned@crow.test', 'extra@crow.test').stdout);
    const extra = join(home, 'extra.asc');
    writeFileSync(extra, gpg('--armor', '--export', 'extra@crow.test').stdout);
    expect(check(both, pinned).status).toBe(0);
    const kept = spawnSync('gpg', ['--show-keys', '--with-colons', join(home, 'out.gpg')], { encoding: 'utf8' }).stdout;
    expect(kept.split('\n').filter((l) => l.startsWith('pub:'))).toHaveLength(1);
    expect(kept).toContain(`fpr:::::::::${pinned}:`);
    expect(check(extra, pinned).status).not.toBe(0);
    spawnSync('gpgconf', ['--homedir', home, '--kill', 'all']);
    expect(spawnSync('pgrep', ['-f', `gpg-agent --homedir ${home}`]).status).toBe(1);
  });
});

describe('host_ready and host_stays in base.sh', () => {
  const base = readFileSync(join(H, 'base.sh'), 'utf8');
  const install = readFileSync(join(ROOT, 'infra/runner/install.sh'), 'utf8');
  const fn = ['host_ready', 'host_stays'].map((name) => base.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}$`, 'm'))![0]).join('\n');
  const connected = install.match(/^CONNECTED='(.*)'$/m)![1]!;
  const slackUp = `CONNECTED='${connected}'\n${install.match(/^STAY=\d+$/m)![0]}\n${install.match(/^slack_up\(\) \{.*\}$/m)![0]}`;
  const systemd = `T=0
sleep() { T=$((T + 1)); }
systemctl() {
  case "$*" in
    "show -p Job --value "*) if [ "$T" -lt "$JOB_UNTIL" ]; then echo 4242; fi ;;
    "show -p InvocationID --value "*) if [ "$T" -lt "$JOB_UNTIL" ]; then echo old; elif [ -n "$EXIT_AT" ] && [ "$T" -ge $((EXIT_AT + RESTART_SEC)) ]; then echo newer; elif [ "$T" -ge "$ACTIVE_FROM" ]; then echo new; fi ;;
    "is-active "*) if [ "$T" -lt "$JOB_UNTIL" ]; then echo active; elif [ -n "$EXIT_AT" ] && [ "$T" -ge "$EXIT_AT" ] && [ "$T" -lt $((EXIT_AT + RESTART_SEC)) ]; then echo activating; return 3; elif [ "$T" -ge "$ACTIVE_FROM" ]; then echo active; else echo activating; return 3; fi ;;
  esac
}
journalctl() {
  case "$*" in
    *_SYSTEMD_INVOCATION_ID=old) echo "2026-12-09T15:14:00.000Z socket: connected" ;;
    *_SYSTEMD_INVOCATION_ID=new)
      echo "2026-12-09T15:16:29.000Z Crow's Slack app started for workspace T0TEST, 1 channel(s)"
      if [ -n "$CONNECT_AT" ] && [ "$T" -ge "$CONNECT_AT" ]; then echo "2026-12-09T15:16:29.500Z socket: connected"; yes "2026-12-09T15:16:30.000Z seller: polled" | head -n 5000; fi ;;
    *_SYSTEMD_INVOCATION_ID=newer) echo "2026-12-09T15:16:45.000Z socket: connected" ;;
  esac
}`;
  type Timeline = { jobUntil: number; activeFrom: number; connectAt?: number; exitAt?: number; restartSec?: number };
  const run = (check: string, pattern: string, secs: number, timeline: Timeline) =>
    spawnSync('bash', ['-c', `${systemd}\n${fn}\n${slackUp}\nset -euo pipefail\nif ${check}; then echo "ready at $T s"; else echo "gave up at $T s"; fi`, 'x', pattern, String(secs)], {
      encoding: 'utf8',
      env: {
        PATH: process.env['PATH'],
        JOB_UNTIL: String(timeline.jobUntil),
        ACTIVE_FROM: String(timeline.activeFrom),
        CONNECT_AT: timeline.connectAt === undefined ? '' : String(timeline.connectAt),
        EXIT_AT: timeline.exitAt === undefined ? '' : String(timeline.exitAt),
        RESTART_SEC: String(timeline.restartSec ?? 10),
      },
    }).stdout.trim();
  const wait = (pattern: string, secs: number, timeline: Timeline) => run('host_ready crow-slack.service "$1" "$2"', pattern, secs, timeline);

  it.each([
    ['keeps an app that connects after the old one took 90 s to stop and the secrets 5 s to load, with more log lines after the connect', connected, 90, { jobUntil: 95, activeFrom: 95, connectAt: 97 }, 'ready at 97 s'],
    ['fails an app that never connects, 90 s after its start', connected, 90, { jobUntil: 95, activeFrom: 95 }, 'gave up at 185 s'],
    ['fails an app that never connects after a prompt stop', connected, 90, { jobUntil: 2, activeFrom: 2 }, 'gave up at 92 s'],
    ['waits for the secrets restart to finish, not the state before it', '', 120, { jobUntil: 95, activeFrom: 95 }, 'ready at 95 s'],
    ['gives up on a job that never ends after the seconds plus 180 s', '', 90, { jobUntil: 1e6, activeFrom: 1e6 }, 'gave up at 270 s'],
  ])('%s', (_name, pattern, secs, timeline, outcome) => {
    expect(wait(pattern, secs, timeline)).toBe(outcome);
  });

  it.each([
    ['keeps an app that connects and stays up for the 15 s window', { jobUntil: 2, activeFrom: 2, connectAt: 4 }, 'ready at 19 s'],
    ['keeps an app that connects after a 90 s stop and stays up', { jobUntil: 95, activeFrom: 95, connectAt: 97 }, 'ready at 112 s'],
    ['keeps an app that exits after the window', { jobUntil: 2, activeFrom: 2, connectAt: 4, exitAt: 25 }, 'ready at 19 s'],
    ['rolls back an app that connects and exits 3 s later, while systemd waits 10 s to restart it', { jobUntil: 2, activeFrom: 2, connectAt: 4, exitAt: 7 }, 'gave up at 7 s'],
    ['rolls back an app that connects, exits and is restarted at once as a new invocation', { jobUntil: 2, activeFrom: 2, connectAt: 4, exitAt: 10, restartSec: 0 }, 'gave up at 10 s'],
    ['rolls back an app that never connects', { jobUntil: 2, activeFrom: 2 }, 'gave up at 92 s'],
  ])("install.sh's slack_up %s (crow#1071)", (_name, timeline, outcome) => {
    expect(run('slack_up', '', 0, timeline)).toBe(outcome);
  });
});

describe('the base files', () => {
  it('hold no secret and no reference to one', () => {
    const files = ['cloud-init.yaml', 'base.sh', ...readdirSync(join(H, 'systemd')).map((f) => `systemd/${f}`)];
    for (const f of files) expect(readFileSync(join(H, f), 'utf8')).not.toMatch(/op:\/\/|xox[abp]-|xapp-|sk-ant|hooks\.slack\.com\/services\/[A-Z0-9]/);
  });

  it('turn off password and root login and let only SSH in', () => {
    const c = readFileSync(join(H, 'cloud-init.yaml'), 'utf8');
    for (const s of ['ssh_pwauth: false', 'disable_root: true', 'PasswordAuthentication no', 'PermitRootLogin no', '[ufw, default, deny, incoming]', '[ufw, allow, OpenSSH]']) expect(c).toContain(s);
  });
});
