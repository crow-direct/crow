import assert from 'node:assert/strict';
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
});
