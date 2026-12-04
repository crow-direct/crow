import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { spawnRunner } from '../src/runner.ts';

describe('the runner process', () => {
  it('reads JSON lines as they come, passes stdin, and keeps the Slack tokens out of its environment', async () => {
    process.env['SLACK_BOT_TOKEN'] = 'xoxb-test';
    const seen: unknown[] = [];
    const run = spawnRunner([process.execPath, '-e', 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{console.log("not json");console.log(JSON.stringify({kind:"a",stdin:s}));console.log(JSON.stringify({kind:"b",token:process.env.SLACK_BOT_TOKEN??null}));process.exit(3)})']);
    const r = await run([], { stdin: 'buy\ntask: squares', onLine: (l) => seen.push(l) });
    delete process.env['SLACK_BOT_TOKEN'];
    assert.equal(r.code, 3);
    assert.deepEqual(r.lines, [{ kind: 'a', stdin: 'buy\ntask: squares' }, { kind: 'b', token: null }]);
    assert.deepEqual(seen, r.lines);
  });
});
