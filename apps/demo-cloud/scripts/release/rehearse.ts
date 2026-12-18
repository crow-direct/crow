import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BuyContext, buyOnce, type RunResult } from './buy-flow.ts';
import { CASES, runCase, type CaseResult } from './faults.ts';
import { measureLocal, measureLive } from './freshness.ts';
import { reconcile, summary } from './money.ts';
import { VerdictContext, verdictOnce } from './verdict-flow.ts';
import { chainReady, root, sleep } from './world.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const args = process.argv.slice(2);
const what = args[0];
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const runs = Number(flag('--runs') ?? '10');
const outDir = flag('--out') ?? join(root, 'reports', 'rehearsal');
const keep = args.includes('--keep');
if (args.includes('--lift-daily-caps')) process.env['REHEARSAL_LIFT_CAPS'] = '1';
const started = Date.now();
const log = (s: string) => console.log(`[${((Date.now() - started) / 1000).toFixed(0).padStart(5)} s] ${s}`);
const KNOWN = JSON.parse(readFileSync(new URL('./expected.json', import.meta.url), 'utf8')) as { failures: Array<{ case: string; ticket: string; owner: string; says: string }> };

const USAGE = [
  'rehearse.ts: Crow\'s release rehearsal on a local anvil world, with the served downloads as built. Test tokens only.',
  '  node apps/demo-cloud/scripts/release/rehearse.ts buy [--runs 10]        buy.mjs against serve.mjs, the same order again and again',
  '  node apps/demo-cloud/scripts/release/rehearse.ts verdict [--runs 10]    verdict.mjs, two people, the same partner again and again',
  '  node apps/demo-cloud/scripts/release/rehearse.ts faults [<case> ...] [--shard <i>/<n>]   each fault case once; no case names all of them',
  '  node apps/demo-cloud/scripts/release/rehearse.ts freshness [--live]     how far the operators\' view lags the chain head and finality',
  '  node apps/demo-cloud/scripts/release/rehearse.ts money --live [<deployment.json> ...]   reconciles every deal on the live Sepolia contracts, or on the ones named (read-only)',
  '  node apps/demo-cloud/scripts/release/rehearse.ts matrix [--from <folder>]   the fault matrix from the fault reports in a folder, as markdown',
  '  --out <folder> writes report-<what>.json there (default reports/rehearsal). --keep keeps the parties\' folders.',
  '  --lift-daily-caps lifts the per-client daily caps the deployed operators keep, to see past them.',
  '  Exit 0: clean, or only failures listed in expected.json with their ticket. 1: a new failure. 2: cannot run here.',
].join('\n');

function write(name: string, body: unknown): string {
  mkdirSync(outDir, { recursive: true });
  const path = join(outDir, `report-${name}.json`);
  writeFileSync(path, JSON.stringify(body, null, 2));
  return path;
}

function show(r: RunResult): void {
  log(`run ${r.run}: ${r.clean ? 'CLEAN' : 'UNCLEAN'} ${r.outcome ?? '-'} ${r.id ?? ''} in ${(r.ms / 1000).toFixed(1)} s (${r.steps.join(', ')})`);
  for (const p of r.problems) log(`  problem: ${p.split('\n')[0]}`);
  for (const w of r.warnings.slice(0, 8)) log(`  warning: ${w}`);
  if (r.warnings.length > 8) log(`  and ${r.warnings.length - 8} more warnings`);
}

const known = (name: string) => KNOWN.failures.find((f) => f.case === name);

async function repeated(flow: 'buy' | 'verdict'): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), `crow-rehearsal-${flow}-`));
  const c = flow === 'buy' ? new BuyContext(dir) : new VerdictContext(dir);
  const results: RunResult[] = [];
  let finality: J = null;
  try {
    log(`starting anvil, the operators and the parties in ${dir}`);
    await c.start();
    for (let i = 1; i <= runs; i++) {
      const r = flow === 'buy' ? await buyOnce(c as BuyContext, i) : await verdictOnce(c as VerdictContext, i);
      results.push(r);
      show(r);
      if (!r.clean) break;
    }
    if (flow === 'buy' && (c as BuyContext).deals.length) {
      const b = c as BuyContext;
      const last = await b.client.getBlockNumber({ cacheTime: 0 });
      log(`waiting for block ${last} to be final`);
      for (let fin = 0n; fin < last; await sleep(2_000)) fin = (await b.client.getBlock({ blockTag: 'finalized' })).number!;
      const ids = new Set(b.deals.map((d) => d.toLowerCase()));
      const fee = await b.feeSchedule();
      const m = await reconcile({ client: b.client, file: b.world.deployment, onlyIds: ids, fee });
      const wrong = { to: '0x000000000000000000000000000000000000dead', bps: (fee?.bps ?? 0) + 1, min: (fee?.min ?? 0n) + 1n, max: null };
      const canary = await reconcile({ client: b.client, file: b.world.deployment, onlyIds: ids, fee: wrong, toBlock: BigInt(m.finalizedBlock) });
      const bites = canary.deals.filter((d) => d.differences.length > 0).length;
      if (bites !== m.deals.length) m.differences.push(`the reconciler did not catch a wrong operator fee on ${m.deals.length - bites} of ${m.deals.length} deals: it cannot be trusted`);
      finality = { differences: m.differences, unread: m.unread, deals: m.deals.length, finalizedBlock: m.finalizedBlock, canaryCaught: `${bites} of ${m.deals.length}` };
      log(`money at finality (block ${m.finalizedBlock}): ${m.deals.length} deals, ${m.differences.length} differences, ${m.unread.length} unread`);
      for (const d of [...m.differences, ...m.unread]) log(`  ${d}`);
    }
  } catch (e) {
    log(`stopped: ${(e as Error).message}`);
    results.push({ run: results.length + 1, id: null, outcome: null, clean: false, problems: [(e as Error).message], warnings: [], ms: 0, steps: [] });
  } finally {
    await c.close().catch(() => undefined);
    if (!keep) rmSync(dir, { recursive: true, force: true });
  }
  const clean = results.length === runs && results.every((r) => r.clean) && (!finality || (finality.differences.length === 0 && finality.unread.length === 0));
  const k = known(flow);
  const path = write(flow, { flow, runs, clean, results, finality, expected: k ?? null, ms: Date.now() - started });
  log(`${flow}: ${results.filter((r) => r.clean).length} clean runs in a row of ${runs}; ${clean ? 'CLEAN' : k ? `UNCLEAN, expected (${k.ticket})` : 'UNCLEAN'}; report ${path}`);
  return clean || k ? 0 : 1;
}

async function faults(names: string[]): Promise<number> {
  const shard = flag('--shard');
  const [i, n] = shard ? shard.split('/').map(Number) : [1, 1];
  if (!Number.isInteger(i) || !Number.isInteger(n) || i! < 1 || i! > n!) {
    console.error('--shard takes <i>/<n>, such as 2/3');
    return 2;
  }
  const picked = (names.length ? CASES.filter((c) => names.includes(c.name)) : CASES).filter((_, k) => k % n! === i! - 1);
  const unknownNames = names.filter((n) => !CASES.some((c) => c.name === n));
  if (unknownNames.length) {
    console.error(`no such case: ${unknownNames.join(', ')}. The cases: ${CASES.map((c) => c.name).join(', ')}`);
    return 2;
  }
  const results: CaseResult[] = [];
  for (const c of picked) {
    log(`case ${c.name}: ${c.what}`);
    const r = await runCase(c, keep, log);
    results.push(r);
    const k = known(c.name);
    log(`  ${r.ok ? (k ? `AS EXPECTED, and ${k.ticket} lists it as failing: take it out of expected.json` : 'AS EXPECTED') : k ? `NOT AS EXPECTED, known (${k.ticket}, ${k.owner})` : 'NOT AS EXPECTED'}: expected ${r.expected}; got ${r.got}`);
    for (const p of r.problems.slice(0, 6)) log(`  problem: ${p.split('\n')[0].slice(0, 400)}`);
    for (const w of r.warnings.slice(0, 4)) log(`  warning: ${w.slice(0, 300)}`);
  }
  const fresh = results.filter((r) => !r.ok && !known(r.name));
  const path = write(names.length === 1 ? `fault-${names[0]}` : shard ? `faults-${i}-of-${n}` : 'faults', { results, ms: Date.now() - started });
  log(`faults: ${results.filter((r) => r.ok).length} of ${results.length} as expected, ${results.filter((r) => !r.ok && known(r.name)).length} known failures, ${fresh.length} new; report ${path}`);
  return fresh.length ? 1 : 0;
}

async function main(): Promise<number> {
  if (!what || args.includes('--help') || args.includes('-h')) {
    console.log(USAGE);
    return what ? 0 : 2;
  }
  if (what === 'money') {
    if (!args.includes('--live')) {
      console.error('money runs over the live contracts with --live; the local runs reconcile their own deals');
      return 2;
    }
    const { SEPOLIA_PUBLIC_RPCS } = await import('@holdback/settlement/live');
    const { clientFor, deploymentFile } = await import('./money.ts');
    const live = join(root, 'contracts/deployments/sepolia.json');
    const files = args.filter((a, k) => a.endsWith('.json') && !args[k - 1]?.startsWith('--'));
    const discovery = (await (await fetch('https://api.crow.direct/.well-known/holdback.json')).json()) as J;
    const f = discovery.fees?.operator;
    const fee = f ? { to: f.to, bps: f.bps, min: BigInt(f.min), max: f.max === null ? null : BigInt(f.max) } : null;
    log(`read-only: the chain through ${flag('--rpc') ?? SEPOLIA_PUBLIC_RPCS[1]!}; today's operator fee from https://api.crow.direct (${fee ? `${fee.bps} bps, at least ${fee.min}` : 'none'}), checked on the live contracts only`);
    const out = [];
    let failed = false;
    for (const path of files.length ? files : [live]) {
      const file = deploymentFile(path);
      const current = file.rules.toLowerCase() === deploymentFile(live).rules.toLowerCase();
      const r = await reconcile({ client: clientFor([flag('--rpc') ?? SEPOLIA_PUBLIC_RPCS[1]!]), file, width: BigInt(flag('--width') ?? '1400'), ...(current ? { fee } : {}), log });
      console.log(`\n${path.replace(root, '')}\n${summary(r)}\n`);
      failed ||= r.differences.length > 0;
      out.push({ deployment: path.replace(root, ''), ...r });
    }
    write('money-live', out);
    return failed ? 1 : 0;
  }
  if (what === 'matrix') {
    const { matrix } = await import('./matrix.ts');
    const text = matrix(flag('--from') ?? outDir);
    console.log(text);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'matrix.md'), text);
    return 0;
  }
  if (what === 'freshness') {
    const r = args.includes('--live') ? await measureLive(Number(flag('--minutes') ?? '10'), log) : await measureLocal(log);
    write(args.includes('--live') ? 'freshness-live' : 'freshness-local', r);
    const lag = (r as J).lagSec;
    if (!lag) return 0;
    if (lag.publishedSec.max === 0) {
      log('head.lagSec reads 0 throughout: this build does not report it yet (crow#1376)');
      return 0;
    }
    const [agree, total] = String(lag.agreeWithin3s).split(' of ').map(Number);
    if (agree! < 0.9 * total!) {
      log(`head.lagSec disagrees with the age of the newest block World has read in ${total! - agree!} of ${total} samples`);
      return 1;
    }
    return 0;
  }
  if (!chainReady()) {
    console.error('rehearse: needs contracts/out (cd contracts && forge build) and anvil on PATH');
    return 2;
  }
  if (what === 'buy' || what === 'verdict') return repeated(what);
  if (what === 'faults') return faults(args.slice(1).filter((a, i, all) => !a.startsWith('--') && !all[i - 1]?.startsWith('--')));
  console.error(USAGE);
  return 2;
}

process.exitCode = await main();
process.exit();
