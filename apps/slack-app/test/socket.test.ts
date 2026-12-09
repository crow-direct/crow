import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { SlackApi } from '../src/slack.ts';
import { runSocket } from '../src/socket.ts';
import { startStandIn } from './standin.ts';

const until = async (ok: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe('Socket Mode', () => {
  it('acknowledges each envelope before handling it, and reconnects when Slack asks', async () => {
    const s = await startStandIn();
    const api = new SlackApi({ botToken: 'xoxb-test', appToken: 'xapp-test', base: s.base });
    const stop = new AbortController();
    const seen: string[] = [];
    const running = runSocket(api, async (env) => { seen.push(env.envelope_id); await new Promise(() => {}); }, { signal: stop.signal, retryMs: 10 });
    await until(() => s.sockets === 1);
    await new Promise((r) => setTimeout(r, 50));
    s.push({ envelope_id: 'env-1', type: 'events_api', payload: {} });
    await until(() => s.acks.includes('env-1') && seen.includes('env-1'));
    assert.equal(s.calls.find((c) => c.method === 'apps.connections.open')!.auth, 'Bearer xapp-test');
    s.disconnect();
    await until(() => s.sockets === 2);
    await new Promise((r) => setTimeout(r, 50));
    s.push({ envelope_id: 'env-2', type: 'events_api', payload: {} });
    await until(() => s.acks.includes('env-2'));
    stop.abort();
    await running;
    await s.close();
  });

  const outsider = { type: 'events_api', envelope_id: 'env-out', payload: { team_id: 'T0TEST', event_id: 'EvOut', event: { type: 'app_mention', channel: 'C0TEST', ts: '1764669600.000100', text: '<@UCROW> buy', user: 'U0OTHER' } } };
  for (const [name, delayMs, envelope] of [
    ['exits within seconds of SIGTERM, though its timers wait minutes', {}, undefined],
    ['finishes a post already under way at SIGTERM, then exits', { 'chat.postEphemeral': 1000 }, outsider],
  ] as const) it(name, async () => {
    const s = await startStandIn({ teamId: 'T0TEST', delayMs });
    const dir = mkdtempSync(join(tmpdir(), 'crow-slack-main-'));
    const config = join(dir, 'config.json');
    const ran = join(dir, 'notices-ran');
    writeFileSync(config, JSON.stringify({ teamId: 'T0TEST', channels: ['C0TEST'], requesters: ['U0TEST'], approvers: ['U0TEST'], folder: join(dir, 'agent'), runner: [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(ran)}, '')`] }));
    const main = new URL('../src/main.ts', import.meta.url).href;
    const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', `import { main } from ${JSON.stringify(main)}; await main({ base: process.env.B });`], { env: { PATH: process.env['PATH'], SLACK_BOT_TOKEN: 'xoxb-test', SLACK_APP_TOKEN: 'xapp-test', CROW_SLACK_CONFIG: config, B: s.base } });
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    const exited = new Promise<number | null>((ok) => child.on('exit', (code) => ok(code)));
    try {
      await until(() => /Z socket: connected$/m.test(err) || child.exitCode !== null, 10_000);
      assert.match(err, /Z socket: connected$/m);
      await until(() => existsSync(ran), 10_000);
      await new Promise((r) => setTimeout(r, 300));
      if (envelope) {
        s.push(envelope);
        await until(() => s.calls.some((c) => c.method === 'chat.postEphemeral'));
      }
      const sent = Date.now();
      child.kill('SIGTERM');
      const code = await Promise.race([exited, new Promise<string>((ok) => setTimeout(() => ok('still running after 5 s'), 5000).unref())]);
      assert.equal(code, 0, err);
      assert.ok(Date.now() - sent < 5000, `exit took ${Date.now() - sent} ms`);
      assert.match(err, /Z stopped on a signal$/m);
      assert.deepEqual(s.cut, []);
      assert.deepEqual(s.answered, Object.keys(delayMs));
    } finally {
      child.kill('SIGKILL');
      await s.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
