import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT } from '../../scripts/metrics/lib.mjs';
import { buyerCheck, firstDealAtOf } from './bench-record.mjs';
import { readCalls, writeFetchProbe } from './probes.mjs';

const src = (p) => join(ROOT, p);

async function serveAgent(path, make) {
  let agent = null;
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = ['GET', 'HEAD'].includes(req.method ?? 'GET') ? undefined : Buffer.concat(chunks);
      const r = await agent.fetch(new Request(`http://${req.headers.host}${req.url}`, { method: req.method ?? 'GET', headers: req.headers, ...(body ? { body } : {}) }), req.socket.remoteAddress ?? 'unknown');
      res.writeHead(r.status, Object.fromEntries(r.headers));
      res.end(Buffer.from(await r.arrayBuffer()));
    } catch (e) {
      res.writeHead(500, { 'content-type': 'text/plain' }).end(String(e?.message ?? e));
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}${path}`;
  agent = make(url);
  let running = true;
  const loop = (async () => {
    while (running) {
      await agent.work().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 50));
    }
  })();
  return {
    url,
    close: async () => {
      running = false;
      await loop;
      await new Promise((r) => server.close(() => r()));
      server.closeAllConnections();
    },
  };
}

export async function startLocal(needs) {
  const [{ serveWorld }, { MemoryStorage }, { knownPins }] = await Promise.all([
    import(src('apps/test-agents/src/test-world.ts')),
    import(src('apps/demo-cloud/dist/index.js')),
    import(src('examples/verify.ts')),
  ]);
  const generatePrivateKey = () => `0x${randomBytes(32).toString('hex')}`;
  const pin = knownPins()[0];
  const demo = await serveWorld();
  const closers = [() => demo.close()];
  let party;
  try {
    if (needs === 'seller') {
      const { TestSeller } = await import(src('apps/test-agents/src/seller.ts'));
      party = await serveAgent('/agents/test-seller', (base) => new TestSeller({ storage: new MemoryStorage(), operators: [...demo.urls], seed: generatePrivateKey(), pin, base, log: () => {} }));
    } else {
      const { TestBuyer } = await import(src('apps/test-agents/src/buyer.ts'));
      party = await serveAgent('/agents/test-buyer', (base) => new TestBuyer({ storage: new MemoryStorage(), operators: [...demo.urls], seed: generatePrivateKey(), pin, base, log: () => {} }));
    }
    closers.unshift(() => party.close());
  } catch (e) {
    await demo.close();
    throw e;
  }
  return {
    operators: [...demo.urls],
    party: party.url,
    crowOrigins: [...new Set([...demo.urls, party.url].map((u) => new URL(u).origin))],
    close: async () => {
      for (const c of closers) await c().catch(() => undefined);
    },
  };
}

export async function startJobApi() {
  const { startJobStub } = await import(src('examples/seller-adapter-job-stub.ts'));
  const key = randomBytes(16).toString('hex');
  const stub = await startJobStub({ key });
  return { url: stub.base, key, close: () => stub.close() };
}

export async function buyerOf(operator, id) {
  try {
    const r = await fetch(`${operator}/v1/commitments/${id}/terms`, { signal: AbortSignal.timeout(10_000) });
    const j = r.ok ? await r.json() : null;
    return typeof j?.buyer === 'string' ? j.buyer : null;
  } catch {
    return null;
  }
}

export async function testBuyerAddress(base) {
  try {
    const r = await fetch(`${base}/agent.json`, { signal: AbortSignal.timeout(10_000) });
    const j = r.ok ? await r.json() : null;
    return typeof j?.buyer === 'string' ? j.buyer : null;
  } catch {
    return null;
  }
}

export function runScripted({ script, args, operators, party, needs, probe, values = {}, extraEnv = {}, timeoutMs = 120_000 }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const fill = { seller: party, ...values };
    const argv = args.map((a) => a.replace(/\{(\w+)\}/g, (m, k) => fill[k] ?? m));
    const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', HOLDBACK_OPERATORS: operators.join(','), ...(needs === 'buyer' ? { CROW_TEST_BUYER: party } : {}), ...extraEnv };
    const child = spawn(process.execPath, ['--experimental-transform-types', '--no-warnings', `--import=${probe}`, src(script), ...argv], { env, cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => {
      out += d.toString();
      if (err.length < 2_000_000) err += d.toString();
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      const ended = Date.now();
      const mark = firstDealAtOf([err]);
      resolve({ code, timedOut: signal === 'SIGKILL', out: out.slice(-20_000), firstDealAtMs: mark !== null && mark >= started && mark <= ended ? mark : null, wallMs: ended - started });
    });
  });
}

export async function playScripted(scenario, { payout }) {
  const { script, args, needs, jobApi: wantsJobApi } = scenario.scripted;
  const probeDir = mkdtempSync(join(tmpdir(), 'crow-bench-scripted-'));
  const probe = writeFetchProbe(probeDir);
  const world = await startLocal(needs);
  let jobApi = null;
  let run;
  let outcome;
  try {
    jobApi = wantsJobApi ? await startJobApi() : null;
    const values = { payout, ...(jobApi ? { jobApi: jobApi.url } : {}) };
    const extraEnv = jobApi ? { CROW_BENCH_JOB_API: jobApi.url, CROW_BENCH_JOB_API_KEY: jobApi.key, CROW_BENCH_PAYOUT: payout } : {};
    run = await runScripted({ script, args, operators: world.operators, party: world.party, needs, probe: probe.path, values, extraEnv });
    outcome = scriptedOutcome(run, scenario);
    if (outcome.commitmentId && ['Released', 'Refunded'].includes(outcome.state)) {
      const seen = await operatorState(world.operators[0], outcome.commitmentId);
      if (seen !== outcome.state) {
        outcome.errors.push(`the script said ${outcome.state}, the operator reports ${seen ?? 'nothing'}`);
        outcome.stoppedAt = 'the operator does not report the end state the script printed';
        outcome.state = 'stopped';
      }
    }
    if (scenario.buyerMustBe === 'test-buyer' && outcome.commitmentId) {
      outcome = buyerCheck(outcome, { buyer: await buyerOf(world.operators[0], outcome.commitmentId), testBuyer: await testBuyerAddress(world.party) });
    }
  } finally {
    await jobApi?.close().catch(() => undefined);
    await world.close();
  }
  const calls = readCalls({ fetchLog: probe.log });
  rmSync(probeDir, { recursive: true, force: true });
  return { run, outcome, calls, crowOrigins: world.crowOrigins };
}

export async function operatorState(operator, id) {
  try {
    const r = await fetch(`${operator}/v1/commitments/${id}`, { signal: AbortSignal.timeout(10_000) });
    const j = r.ok ? await r.json() : null;
    return typeof j?.escrowState === 'string' ? j.escrowState : null;
  } catch {
    return null;
  }
}

export function scriptedOutcome(run, scenario) {
  const done = [...run.out.matchAll(/^done +commitment (0x[0-9a-fA-F]{64}) (Released|Refunded)$/gm)].pop();
  const errors = [];
  const selfPlayed = !!done && scenario.party === 'test-seller' && !/with Crow's test seller as the other party/.test(run.out);
  if (selfPlayed) errors.push('the test seller did not take part: the script played both sides');
  if (run.timedOut) errors.push('the scripted agent ran out of time');
  else if (run.code !== 0) errors.push(`the scripted agent exited ${run.code}`);
  const stoppedAt = /^(?:stopped|refused) at:? ?(.*)$/m.exec(run.out)?.[0] ?? (run.code !== 0 ? run.out.trim().split('\n').pop() : null);
  const state = run.timedOut ? 'timedOut' : done && run.code === 0 && !selfPlayed ? done[2] : 'stopped';
  return { state, commitmentId: done?.[1] ?? null, stoppedAt, errors };
}
