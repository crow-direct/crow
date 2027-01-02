import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error: plain .mjs modules with no type declarations
import { main, step } from '../infra/host/heartbeat.mjs';

const MIN = 60_000;
const BACK = 'back: every watched service runs and every socket is connected.';
const app = { key: 'crow-slack.service', text: "Crow's Slack app is not running (failed)" };
const socket = { key: 'socket:crow-slack.service', text: 'the socket is not connected' };

type Problem = { key: string; text: string };
type State = { problems?: Record<string, number>; alerting?: boolean; lastPost?: number };

const passes = (plan: Problem[][]) => {
  let state: State = {};
  const posted: [number, string][] = [];
  plan.forEach((problems, minute) => {
    const r = step(state, problems, minute * MIN, 5);
    state = r.state;
    for (const p of r.posts as string[]) posted.push([minute, p]);
  });
  return { posted, state };
};

describe('heartbeat: the all-clear waits until every check passes', () => {
  it('keeps the alert open while a second problem is inside its own grace period, and says back once, when nothing fails', () => {
    const { posted, state } = passes([[app], [app], [app], [app], [app], [app], [socket], [], []]);
    expect(posted).toEqual([[5, "down: • Crow's Slack app is not running (failed), for 5 min"], [7, BACK]]);
    expect(state.alerting).toBe(false);
  });

  it('holds the all-clear for as long as any problem is left, also one that comes and goes', () => {
    const { posted } = passes([[app], [app], [app], [app], [app], [app], [socket], [socket], [], [socket], []]);
    expect(posted.filter(([, p]) => p === BACK).map(([minute]) => minute)).toEqual([8]);
    expect(posted.filter(([minute]) => minute === 6 || minute === 7)).toEqual([]);
  });

  it('still says back at once when the one problem clears', () => {
    const { posted, state } = passes([[app], [app], [app], [app], [app], [app], [], []]);
    expect(posted).toEqual([[5, "down: • Crow's Slack app is not running (failed), for 5 min"], [6, BACK]]);
    expect(state).toEqual({ problems: {}, alerting: false, lastPost: 6 * MIN });
  });

  it('still gives a new problem its own grace period when no alert is open', () => {
    const { posted } = passes([[app], [app], [app], [app], [app], [app], [], [socket], [socket], [socket], [socket], [socket], [socket]]);
    expect(posted).toEqual([[5, "down: • Crow's Slack app is not running (failed), for 5 min"], [6, BACK], [12, 'down: • the socket is not connected, for 5 min']]);
  });

  it('names a second problem under the open alert when its own grace period ends, and still says back once', () => {
    const { posted } = passes([[app], [app], [app], [app], [app], [app], [socket], [socket], [socket], [socket], [socket], [socket], [socket], [], []]);
    expect(posted).toEqual([[5, "down: • Crow's Slack app is not running (failed), for 5 min"], [11, 'still down: • the socket is not connected, for 5 min'], [13, BACK]]);
  });

  it('does not repeat the first alert on the next pass, and reminds after an hour as before', () => {
    const { posted } = passes(Array.from({ length: 67 }, () => [app]));
    expect(posted).toEqual([[5, "down: • Crow's Slack app is not running (failed), for 5 min"], [65, "still down: • Crow's Slack app is not running (failed), for 65 min"]]);
  });

  it('names two problems that pass their grace period in the same pass in one message', () => {
    const loader = { key: 'crow-secrets.service', text: 'the secrets loader is not running (failed)' };
    const { posted } = passes([[app], [app], [app], [app], [app], [app], [app, socket, loader], [app, socket, loader], [app, socket, loader], [app, socket, loader], [app, socket, loader], [app, socket, loader], [app, socket, loader], []]);
    expect(posted).toEqual([
      [5, "down: • Crow's Slack app is not running (failed), for 5 min"],
      [11, "still down: • Crow's Slack app is not running (failed), for 11 min\n• the socket is not connected, for 5 min\n• the secrets loader is not running (failed), for 5 min"],
      [13, BACK],
    ]);
  });

  it('takes up a state file that an older heartbeat wrote while its alert was open', () => {
    const old = { problems: { 'crow-slack.service': 0 }, alerting: true, lastPost: 5 * MIN, gas: { low: {}, at: 5 * MIN } };
    let r = step(old, [socket], 6 * MIN, 5);
    expect(r.posts).toEqual([]);
    expect(r.state.alerting).toBe(true);
    r = step(r.state, [], 7 * MIN, 5);
    expect(r.posts).toEqual([BACK]);
  });

  describe('a whole run, with systemctl, journalctl and Slack replaced', () => {
    const dirs: string[] = [];
    afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
    const T0 = Date.parse('2026-12-17T09:00:00Z');
    const stamp = (minute: number) => new Date(T0 + minute * MIN).toISOString();
    const machine = () => {
      const dir = mkdtempSync(join(tmpdir(), 'crow-all-clear-'));
      dirs.push(dir);
      for (const [tool, file] of [['systemctl', 'unit'], ['journalctl', 'journal']]) {
        writeFileSync(join(dir, tool), `#!/bin/sh\ncat "${join(dir, file)}"\n`);
        chmodSync(join(dir, tool), 0o755);
      }
      const unit = (state: string, sinceMinute = 0) => writeFileSync(join(dir, 'unit'), `ActiveState=${state}\nSubState=${state === 'active' ? 'running' : state}\nActiveEnterTimestamp=@${Math.floor((T0 + sinceMinute * MIN) / 1000)}\n`);
      const journal = (lines: string[]) => writeFileSync(join(dir, 'journal'), [...lines].reverse().map((l) => `${JSON.stringify({ MESSAGE: l })}\n`).join(''));
      writeFileSync(join(dir, 'heartbeat.json'), JSON.stringify({
        role: 'runner',
        units: [{ unit: 'crow-slack.service', name: "Crow's Slack app", mustRun: true }],
        sockets: [{ unit: 'crow-slack.service', name: 'the socket', grep: 'socket: |Slack app started', up: 'socket: connected$', down: "socket: could not open a connection|Crow's Slack app started" }],
      }));
      const posted: [number, string][] = [];
      let minute = 0;
      const send = (url: string, init: { body: string }) => {
        if (!url.startsWith('https://hooks.slack.com/')) return Promise.reject(new Error(`the test sends nothing to ${url}`));
        posted.push([minute, (JSON.parse(init.body) as { text: string }).text.replace(/^Crow runner \S+: /, '')]);
        return Promise.resolve({ ok: true, status: 200 });
      };
      const run = async (at: number) => {
        minute = at;
        const said = vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.stubEnv('PATH', `${dir}:${process.env['PATH']}`);
        try { await main({ CROW_HEARTBEAT_CONFIG: join(dir, 'heartbeat.json'), STATE_DIRECTORY: dir, CROW_HEARTBEAT_MINUTES: '5', CROW_ALERTS_WEBHOOK: 'https://hooks.slack.com/services/T0/B0/test' }, T0 + at * MIN, send); } finally { vi.unstubAllEnvs(); said.mockRestore(); }
      };
      return { unit, journal, run, posted };
    };

    it('posts no all-clear in the minute the app restarts with its socket still closed, and one in the minute the socket connects', async () => {
      const m = machine();
      m.unit('failed');
      m.journal([]);
      for (let at = 0; at <= 5; at++) await m.run(at);
      expect(m.posted).toEqual([[5, "down: • Crow's Slack app is not running (failed), for 5 min"]]);
      m.unit('active', 6);
      m.journal([`${stamp(6)} Crow's Slack app started for workspace T0TEST, 1 channel(s)`]);
      await m.run(6);
      m.journal([`${stamp(6)} Crow's Slack app started for workspace T0TEST, 1 channel(s)`, `${stamp(7)} socket: connected`]);
      await m.run(7);
      await m.run(8);
      expect(m.posted.slice(1)).toEqual([[7, BACK]]);
    });

    it('names the closed socket five minutes after the restart, once, and posts one all-clear when it connects', async () => {
      const m = machine();
      m.unit('failed');
      m.journal([]);
      for (let at = 0; at <= 5; at++) await m.run(at);
      m.unit('active', 6);
      m.journal([`${stamp(6)} Crow's Slack app started for workspace T0TEST, 1 channel(s)`]);
      for (let at = 6; at <= 12; at++) await m.run(at);
      m.journal([`${stamp(6)} Crow's Slack app started for workspace T0TEST, 1 channel(s)`, `${stamp(13)} socket: connected`]);
      await m.run(13);
      await m.run(14);
      expect(m.posted.slice(1)).toEqual([[11, 'still down: • the socket is not connected, for 5 min'], [13, BACK]]);
    });

    it('posts the all-clear in the first minute after a restart that connects at once', async () => {
      const m = machine();
      m.unit('failed');
      m.journal([]);
      for (let at = 0; at <= 5; at++) await m.run(at);
      m.unit('active', 6);
      m.journal([`${stamp(6)} Crow's Slack app started for workspace T0TEST, 1 channel(s)`, `${stamp(6)} socket: connected`]);
      await m.run(6);
      await m.run(7);
      expect(m.posted.slice(1)).toEqual([[6, BACK]]);
    });
  });
});
