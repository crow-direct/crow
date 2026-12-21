import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, rmSync, mkdtempSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { inspect, newOrder } from '../lib/contract.mjs';
import { serveOrder } from '../lib/jobs.mjs';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const parse = (path) => JSON.parse(readFileSync(path, 'utf8'));
const samples = (name) =>
  JSON.parse(
    execFileSync(process.env.PYTHON || 'python3', ['-m', 'crow_makiina', 'examples/' + name + '.csv'], {
      cwd,
      encoding: 'utf8',
    }),
  );
const cycle = samples('cycle');
const policy = ({ template }) => ({
  deliverable: template.deliverable,
  acceptance: { deterministicChecks: template.checks, rubric: template.rubric },
});
const failed = (order, data) =>
  inspect(policy(order), data)
    .deterministic.filter((c) => !c.passed)
    .map((c) => c.checkId);

test('a valid motion must match the order, signed text and pinned recorder', () => {
  const order = newOrder('replay');
  const bytes = order.seal(cycle);
  assert.deepEqual(failed(order, bytes), []);
  assert.deepEqual(failed(newOrder('replay'), bytes), ['record', 'signature']);
  const modified = JSON.parse(bytes);
  assert.equal(modified.run.made_for_this_order, false);
  modified.run.telemetry.q1_mdeg[1]++;
  assert.deepEqual(failed(order, Buffer.from(JSON.stringify(modified))), ['signature']);
  modified.run_text = JSON.stringify(modified.run);
  assert.deepEqual(failed(order, Buffer.from(JSON.stringify(modified))), ['signature']);
  const weaker = structuredClone(policy(order));
  weaker.acceptance.deterministicChecks.find((c) => c.id === 'route').tolerance++;
  assert.throws(() => inspect(weaker, bytes), /actuator terms/);
});

test('a signature alone cannot pass the route, timing, shape or bounds checks', () => {
  const order = newOrder('replay');
  assert.deepEqual(failed(order, order.seal(samples('stationary'))), ['route']);
  for (const [id, mutate] of [
    ['lengths', (t) => t.q1_mdeg.pop()],
    [
      'clock',
      (t) => {
        t.t_ms[2] = t.t_ms[1];
      },
    ],
    [
      'clock',
      (t) => {
        t.t_ms.splice(3, 25);
        t.q1_mdeg.splice(3, 25);
      },
    ],
    [
      'record',
      (t) => {
        t.q1_mdeg[7] = 3500;
      },
    ],
  ]) {
    const trace = structuredClone(cycle);
    mutate(trace);
    assert.ok(failed(order, order.seal(trace)).includes(id), id);
  }
});

test('only the authorized start can run, even on a retry', async () => {
  let starts = 0;
  let finish;
  const bytes = new Promise((resolve) => {
    finish = resolve;
  });
  const jobs = await serveOrder('example', () => {
    starts++;
    return bytes;
  });
  const id = '0x' + 'b'.repeat(64);
  const post = (patch = {}, key = id) =>
    fetch(jobs.api.start, {
      method: 'POST',
      headers: { 'idempotency-key': key },
      body: JSON.stringify({ scope: { order: 'example' }, commitmentId: id, quoteId: 'example', ...patch }),
    });
  const get = () => fetch(jobs.api.result.replace('{jobId}', 'example'));
  try {
    assert.equal((await post()).status, 403);
    jobs.authorize(id);
    assert.equal((await post({ quoteId: 'other' })).status, 403);
    assert.equal((await post({}, 'other')).status, 403);
    assert.equal(starts, 0);
    const replies = await Promise.all([post(), post()]);
    for (const reply of replies) assert.deepEqual(await reply.json(), { jobId: 'example' });
    assert.equal((await post({ extra: 1 })).status, 409);
    assert.equal((await get()).status, 202);
    finish(Buffer.from('recorded'));
    assert.equal(await (await get()).text(), 'recorded');
    assert.equal(starts, 1);
  } finally {
    finish(Buffer.alloc(0));
    await jobs.close();
  }
});

test('two local deals release or reclaim the hold and save the exact evidence', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'crow-replay-')),
    out = join(tmp, 'orders');
  try {
    execFileSync(process.execPath, ['demo.mjs', '--out', out], { cwd, timeout: 60000 });
    const html = readFileSync(join(out, 'index.html'), 'utf8');
    const data = JSON.parse(html.match(/<script id="data" type="application\/json">([\s\S]*?)<\/script>/)[1]);
    assert.equal(data.length, 2);
    for (const [name, ok] of [
      ['cycle', true],
      ['stationary', false],
    ]) {
      const path = (file) => join(out, name, file + '.json');
      const result = parse(path('result'));
      const recorded = data.find((r) => r.name === name);
      assert.equal(recorded.mode, 'replay');
      assert.equal(result.outcome, ok ? 'Released' : 'Refunded');
      assert.equal(result.sellerReceived, ok ? result.price.amount : '0');
      assert.equal(result.buyerReturned, ok ? '0' : result.hold.amount);
      const events = result.receipt.events.map((e) => e.type);
      assert.ok(events.includes('hold.funded'));
      assert.equal(events.includes('delivery.submitted'), ok);
      assert.ok(events.includes(ok ? 'settlement.released' : 'settlement.reclaimed'));
      assert.equal(existsSync(path(ok ? 'withheld' : 'delivery')), false);
      const file = path(ok ? 'delivery' : 'withheld');
      assert.equal(recorded.file, readFileSync(file, 'utf8'));
      assert.deepEqual(JSON.parse(recorded.terms), parse(path('terms')));
      assert.equal(JSON.parse(recorded.file).run.source, 'simulated');
      assert.deepEqual(inspect(parse(path('terms')), readFileSync(file)), result.checks);
    }
    const duplicate = spawnSync(process.execPath, ['demo.mjs', '--out', out], { cwd, encoding: 'utf8' });
    assert.equal(duplicate.status, 2);
    assert.match(duplicate.stderr, /EEXIST/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
