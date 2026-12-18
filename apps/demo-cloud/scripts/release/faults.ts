import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BuyContext, buyOnce, type Hooks, type RunResult } from './buy-flow.ts';
import { VerdictContext, verdictOnce, type VerdictHooks } from './verdict-flow.ts';
import { BOUNDARY_CASES } from './boundaries.ts';
import { clientFault } from './parties.ts';
import { FEE_ON, sleep, type History, type LocalWorld, type WorldOptions } from './world.ts';

export type Owner = 'buyer' | 'seller' | 'verdict' | 'judges' | 'operators';

export interface Case {
  name: string;
  flow: 'buy' | 'verdict';
  what: string;
  owner: Owner;
  expected: string;
  world?: WorldOptions;
  before?: (c: BuyContext | VerdictContext) => Promise<void>;
  runAs?: number;
  custom?: (c: BuyContext) => Promise<RunResult>;
  customVerdict?: (c: VerdictContext) => Promise<RunResult>;
  buy?: (c: BuyContext) => Hooks;
  verdict?: (c: VerdictContext) => VerdictHooks;
}

export interface CaseResult {
  name: string;
  flow: string;
  owner: Owner;
  ok: boolean;
  expected: string;
  got: string;
  problems: string[];
  warnings: string[];
  run: RunResult | null;
  ms: number;
}

const CLEAN_RELEASE = 'Released, the exact file and receipt with the buyer, the job started under one idempotency key, money reconciled, no human step beyond a restart by the same command';
const CLEAN_VERDICT = 'ACCEPTED on attempt 1, the same verdict with both people and a third-person check, nothing on chain, no human step beyond running send again';
const ID = /0x[0-9a-f]{64}/;

function seenAfter(w: LocalWorld, method: string, path: RegExp, ok = true): Promise<void> {
  const from = w.seen.length;
  return (async () => {
    for (const end = Date.now() + 300_000; Date.now() < end; await sleep(20)) if (w.seen.slice(from).some((s) => s.method === method && path.test(s.path) && (!ok || s.status === 200 || s.status === 'dropped'))) return;
    throw new Error(`no ${method} ${path} within 300 s`);
  })();
}

async function until(what: string, ok: () => boolean | Promise<boolean>, ms = 300_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await ok()) return;
  throw new Error(`no ${what} within ${ms / 1000} s`);
}

function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([p, sleep(ms).then(() => Promise.reject(new Error(`${what} within ${ms / 1000} s`)))]);
}

function lostReply(method: string, path: RegExp): (c: BuyContext) => Hooks {
  return (c) => {
    const hit = c.world.dropReply((m, p) => m === method && path.test(p));
    return { during: () => within(hit, 300_000, `no ${method} ${path} to lose`) };
  };
}

function killBuyer(trigger: (c: BuyContext) => Promise<void>, restart: 'approve' | 'resume' = 'approve'): (c: BuyContext) => Hooks {
  return () => ({
    approve: async (cc, args) => {
      const armed = trigger(cc);
      const first = cc.buyer.run(args);
      await Promise.race([armed, first.then(() => Promise.reject(new Error('buy.mjs ended before the kill point')))]);
      await cc.buyer.kill('SIGKILL');
      const before = (await first).out;
      const again = restart === 'approve' ? args : ['resume', 'deals', ID.exec(args.join(' '))![0]];
      const r = await cc.buyer.run(again);
      return { args: again, code: r.code, out: `${before}\n${r.out}` };
    },
    expect: { outcome: 'Released' },
  });
}

function killSeller(trigger: (c: BuyContext) => Promise<void>): (c: BuyContext) => Hooks {
  return (c) => {
    const armed = within(trigger(c), 300_000, 'no kill point');
    return {
      during: async () => {
        await armed;
        await c.seller.kill('SIGKILL');
        await c.startSeller();
      },
    };
  };
}

function operatorRestart(trigger: (c: BuyContext) => Promise<void>, pauseMs = 0): (c: BuyContext) => Hooks {
  return (c) => {
    const armed = within(trigger(c), 300_000, 'no restart point');
    return {
      during: async () => {
        await armed;
        if (pauseMs) await c.world.stopFor(pauseMs);
        else await c.world.restart();
      },
    };
  };
}

function restore(at: (c: BuyContext) => Promise<void>, to: (c: BuyContext) => Promise<void>, bare = false): (c: BuyContext) => Hooks {
  return (c) => {
    const snapped = within(at(c), 300_000, 'no snapshot point').then(() => c.world.snapshot());
    const reached = snapped.then(() => within(to(c), 300_000, 'no restore point'));
    return {
      during: async () => {
        const snap: History = await snapped;
        await reached;
        await (bare ? c.world.restart(snap) : c.world.recover(snap));
      },
    };
  };
}

const offered = (c: BuyContext) => seenAfter(c.world, 'POST', /^\/v1\/commitments$/);
const prepared = (c: BuyContext) => seenAfter(c.world, 'POST', /^\/v1\/prepare\/agree-and-fund/);
const funded = (c: BuyContext) => seenAfter(c.world, 'POST', /^\/v1\/commitments\/0x[0-9a-f]{64}\/agree$/);
const heldOnChain = async (c: BuyContext) => {
  await funded(c);
  await until('Held on chain', async () => ['Held', 'Delivered', 'Released'].includes(await c.stage(c.deals.at(-1)!)));
};
const started = (c: BuyContext) => {
  const n = c.api.starts.length;
  return until('a job start', () => c.api.starts.length > n);
};
const sealed = (c: BuyContext) => seenAfter(c.world, 'POST', /^\/v1\/ciphertext$/);
const delivered = (c: BuyContext) => seenAfter(c.world, 'POST', /^\/v1\/commitments\/0x[0-9a-f]{64}\/deliveries$/);
const keyRead = (c: BuyContext) => seenAfter(c.world, 'GET', /^\/v1\/commitments\/0x[0-9a-f]{64}\/key/);
const released = async (c: BuyContext) => {
  await delivered(c);
  await until('Released on chain', async () => (await c.stage(c.deals.at(-1)!)) === 'Released');
};

const buy = (name: string, owner: Owner, what: string, hooks: (c: BuyContext) => Hooks, o: Partial<Case> = {}): Case => ({ name, flow: 'buy', owner, what, expected: CLEAN_RELEASE, buy: hooks, ...o });
const verdict = (name: string, owner: Owner, what: string, hooks: (c: VerdictContext) => VerdictHooks, o: Partial<Case> = {}): Case => ({ name, flow: 'verdict', owner, what, expected: CLEAN_VERDICT, verdict: hooks, ...o });

const PRINTED = /node verdict\.mjs (read|send) terms\.json \S+( --yes)?/;

async function recoverAsPrinted(cc: VerdictContext, r: { code: number | string; out: string }, before?: () => void): Promise<{ code: number | string; out: string; problems: string[]; recovered: string[] }> {
  if (r.code === 0) return { ...r, problems: [], recovered: [] };
  const printed = /To go on:\s*\n\s*(node verdict\.mjs (read|send) terms\.json \S+( --yes)?)/.exec(r.out)?.slice(1) ?? PRINTED.exec(r.out);
  const problems = printed ? [] : [`verdict.mjs exited ${r.code} and printed no recovery command: "${r.out.trim().split('\n').at(-1)!.slice(0, 200)}"`];
  const args = printed ? printed[0].split(/\s+/).slice(2) : ['send', 'terms.json', 'work.md', '--yes'];
  before?.();
  const again = await cc.seller.run(args);
  return { code: again.code, out: `${r.out}\n${again.out}`, problems, recovered: [`node verdict.mjs ${args.join(' ')}${printed ? ' (printed by the tool)' : ' (not printed: what the harness ran instead)'}`] };
}

const sendWith = (fault: (c: VerdictContext) => Promise<void>, restart: 'printed' | 'same' = 'printed') => (): VerdictHooks => ({
  send: async (cc: VerdictContext) => {
    const faulted = within(fault(cc), 120_000, 'no fault point');
    const first = cc.seller.run(['send', 'terms.json', 'work.md', '--yes']);
    await faulted.catch(() => undefined);
    const r = await first;
    if (restart === 'printed' || r.code === 0) return recoverAsPrinted(cc, r);
    const again = await cc.seller.run(['send', 'terms.json', 'work.md', '--yes']);
    return { code: again.code, out: `${r.out}\n${again.out}`, problems: [], recovered: ['node verdict.mjs send terms.json work.md --yes (the same command, run again by its supervisor)'] };
  },
});

function clientSide(times: number, then: 'throw' | 'exit'): (c: BuyContext) => Hooks {
  return (c) => ({
    approve: async (cc, args) => {
      cc.buyer.preload = clientFault(c.dir, { method: 'POST', path: '/v1/commitments/0x[0-9a-f]{64}/agree$', times, then });
      const r = await cc.buyer.run(args);
      return { ...r, args };
    },
    resumeBoth: times > 1 || then === 'exit',
  });
}
const nthVerdictPost = (c: VerdictContext, n: number) => {
  let seen = 0;
  return c.world.dropReply((m, p) => m === 'POST' && p === '/v1/verdicts' && ++seen === n);
};
const verdictPosts = (c: VerdictContext, n: number) => {
  const from = c.world.seen.length;
  return until(`${n} POST /v1/verdicts`, () => c.world.seen.slice(from).filter((s) => s.method === 'POST' && s.path === '/v1/verdicts').length >= n);
};

async function overBudget(c: BuyContext): Promise<RunResult> {
  const t0 = Date.now();
  const problems: string[] = [];
  const from = c.world.seen.length;
  const head = await c.client.getBlockNumber({ cacheTime: 0 });
  const r = await c.buyer.run([c.quoteUrl, 'deals', JSON.stringify(c.order.scope), '1', c.defaultsUrl]);
  const shown = r.out.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l)).find((j) => j.approval !== undefined);
  if (r.code !== 1 || shown?.approval !== 'over-budget') problems.push(`buy.mjs with a limit of 1 base unit exited ${r.code} with approval ${shown?.approval}, not 1 with over-budget`);
  const writes = c.world.seen.slice(from).filter((s) => s.method !== 'GET').map((s) => s.path.replace(/0x[0-9a-f]{64}/, '<id>'));
  if (writes.some((w) => w !== '/v1/commitments')) problems.push(`the buyer wrote ${writes.join(', ')} over its limit; only the seller's offer may be posted`);
  const logs = await c.client.getLogs({ address: c.world.deployment.rules as `0x${string}`, fromBlock: head + 1n, toBlock: 'latest' });
  if (logs.length) problems.push(`${logs.length} logs on the rules contract after a refused offer`);
  if (c.api.starts.length) problems.push("the seller's API was asked to start a job nobody funded");
  return { run: 1, id: shown?.commitmentId ?? null, outcome: shown?.approval ?? null, clean: problems.length === 0, problems, warnings: [], ms: Date.now() - t0, steps: [`quote with a limit of 1: exit ${r.code}`], evidence: { fault: 'the offer costs more than the buyer allows', commands: ["node buy.mjs <quote URL> deals '<scope>' 1 <defaults URL>"], writes, rulesLogs: logs.length, ledger: { buyerDebit: '0', sellerCredit: '0' } } };
}

export const CASES: Case[] = [
  buy('refuse.over-budget', 'buyer', 'the offer costs more than the most the buyer pays: nothing is signed, funded or started', () => ({}), { expected: 'buy.mjs exits 1 with over-budget; no write but the offer, nothing on chain, no job', custom: overBudget }),
  buy('wrong-file.refund', 'seller', "the seller's API returns a file that fails the agreed checks; short deadlines", () => ({ expect: { outcome: 'Refunded', work: false } }), { expected: 'serve.mjs refuses to deliver; Refunded by the deadline: the buyer gets price + fee back, no file, the job started once, money reconciled', world: { badWork: true, sellerTiming: { offerExpiresInSec: 50, fundWithinSec: 60, deliverWithinSec: 90, judgeWithinSec: 30, fallbackWithinSec: 30 } } }),
  buy('lost-reply.seller.offer', 'seller', "the operators' reply to the seller's offer is lost", lostReply('POST', /^\/v1\/commitments$/)),
  buy('lost-reply.buyer.faucet', 'buyer', "the reply to the buyer's test-funds request is lost", lostReply('POST', /^\/v1\/faucet$/)),
  buy('lost-reply.buyer.prepare', 'buyer', "the reply to the buyer's prepare call is lost", lostReply('POST', /^\/v1\/prepare\/agree-and-fund/)),
  buy('lost-reply.buyer.fund', 'buyer', "the reply to the buyer's signed agree-and-fund is lost", lostReply('POST', /^\/v1\/commitments\/0x[0-9a-f]{64}\/agree$/)),
  buy('lost-reply.buyer.fund.client-1', 'buyer', "the buyer's client loses the first successful reply to its agree-and-fund", clientSide(1, 'throw')),
  buy('lost-reply.buyer.fund.client-3', 'buyer', "the buyer's client loses all three successful replies to its agree-and-fund; then buy.mjs resume, both forms", clientSide(3, 'throw')),
  buy('crash.buyer.fund-reply', 'buyer', 'buy.mjs exits (93) the moment its first agree-and-fund succeeds, before it saves; then buy.mjs resume, both forms', clientSide(1, 'exit')),
  buy('lost-reply.seller.ciphertext', 'seller', "the reply to the seller's ciphertext upload is lost", lostReply('POST', /^\/v1\/ciphertext$/)),
  buy('lost-reply.seller.deliver', 'seller', "the reply to the seller's signed delivery is lost", lostReply('POST', /^\/v1\/commitments\/0x[0-9a-f]{64}\/deliveries$/)),
  buy('lost-reply.buyer.key', 'buyer', "the reply to the buyer's read of its key is lost", lostReply('GET', /^\/v1\/commitments\/0x[0-9a-f]{64}\/key/)),
  buy('lost-reply.seller-api.start', 'seller', "the seller's own API starts the job but its reply to serve.mjs is lost", (c) => ({ during: async () => void (c.api.dropStarts = 1) })),
  buy('lost-reply.seller-api.result', 'seller', "the seller's own API's reply with the result is lost", (c) => ({ during: async () => void (c.api.dropResults = 1) })),
  buy('kill.buyer.prepared', 'buyer', 'buy.mjs is killed after it prepared the funding and before it sent it; its supervisor runs the same approve again', killBuyer(prepared)),
  buy('kill.buyer.funded', 'buyer', 'buy.mjs is killed right after its funding was accepted; its supervisor runs the same approve again', killBuyer(funded)),
  buy('kill.buyer.funded.resume', 'buyer', 'buy.mjs is killed right after its funding was accepted; restarted with resume', killBuyer(funded, 'resume')),
  buy('kill.buyer.waiting', 'buyer', 'buy.mjs is killed while it waits for the delivery; restarted with resume', killBuyer(started, 'resume')),
  buy('kill.buyer.opening', 'buyer', 'buy.mjs is killed while it reads its key after the release; restarted with resume', killBuyer(keyRead, 'resume')),
  buy('kill.seller.offered', 'seller', 'serve.mjs is killed right after it posted the offer, before the buyer funds; restarted', killSeller(offered)),
  buy('kill.seller.held', 'seller', 'serve.mjs is killed once the hold is on chain, before it starts the job; restarted', killSeller(heldOnChain)),
  buy('kill.seller.started', 'seller', "serve.mjs is killed right after it started the job on the seller's API; restarted", killSeller(started)),
  buy('kill.seller.sealed', 'seller', 'serve.mjs is killed after it uploaded the ciphertext, before the signed delivery; restarted', killSeller(sealed)),
  buy('kill.seller.delivered', 'seller', 'serve.mjs is killed right after its delivery was accepted; restarted', killSeller(delivered)),
  buy('restart.operators.offered', 'operators', 'the operators restart from storage after the offer', operatorRestart(offered)),
  buy('restart.operators.funded', 'operators', 'the operators restart from storage right after the funding', operatorRestart(funded)),
  buy('restart.operators.delivered', 'operators', 'the operators restart from storage right after the delivery', operatorRestart(delivered)),
  buy('restart.operators.down-30s', 'operators', 'the operators are down for 30 s after the funding, then start from storage', operatorRestart(funded, 30_000)),
  buy('restore.world.offered-to-funded', 'seller', 'World is restored to just after the offer once the deal is funded', restore(offered, heldOnChain)),
  buy('restore.world.funded-to-delivered', 'operators', 'World is restored to just after the funding once the work is delivered', restore(heldOnChain, delivered)),
  buy('restore.world.funded-to-released', 'operators', 'World is restored to just after the funding once the deal is released', restore(heldOnChain, released)),
  buy('restore.bare.funded-to-delivered', 'operators', "World's data is set back to just after the funding once the work is delivered, and nothing is carried over (the judges' keys and records are lost too)", restore(heldOnChain, delivered, true), { expected: `${CLEAN_RELEASE}; with nothing carried over this is the lost-everything case, kept bare on purpose` }),
  buy('chain.slow-12s', 'operators', 'blocks every 12 s, as on Sepolia', () => ({}), { world: { blockTimeSec: 12 } }),
  buy('rpc.slow-2s', 'operators', 'the only RPC node answers each call 2 s late', () => ({}), { world: { rpc: { delayMs: 2_000 } } }),
  buy('rpc.narrow-ranges.restart', 'operators', 'the only RPC node refuses a log query wider than 5 blocks (-32602, as public nodes do), and the operators are down 30 s after the funding, so they must catch up in narrow ranges', operatorRestart(funded, 30_000), { world: { rpc: { maxLogRange: 5 } } }),
  buy('rpc.pruned-history.down-90s', 'operators', 'the first of two RPC nodes keeps logs for the last 50 blocks only (4444, as a public node does), and the operators are down 90 s after the funding', operatorRestart(funded, 90_000), { world: { rpc: { prunedBelow: 50 }, twoNodes: true } }),
  buy('rpc.lagging', 'operators', 'the only RPC node lags the head by 5 blocks', () => ({}), { world: { rpc: { lagBlocks: 5 } } }),
  buy('rpc.one-of-two-lagging', 'operators', 'the first of two RPC nodes lags the head by 10 blocks; the second is current', () => ({}), { world: { rpc: { lagBlocks: 10 }, twoNodes: true } }),
  buy('fee.operator-on', 'operators', 'the operator fee is switched on (100 bps, at least 10000 base units)', () => ({}), { world: { fee: FEE_ON } }),
  verdict('lost-reply.verdict.send', 'verdict', "the reply to the seller's POST of the work is lost; the seller runs send again", sendWith((c) => nthVerdictPost(c, 2))),
  verdict('lost-reply.verdict.terms', 'verdict', "the reply to the first POST (the signed terms) is lost; the seller runs send again", sendWith((c) => nthVerdictPost(c, 1))),
  verdict('kill.verdict.sent', 'verdict', 'verdict.mjs send is killed right after it posted the work; the seller runs send again', sendWith(async (c) => {
    await verdictPosts(c, 2);
    await c.seller.kill('SIGKILL');
  }, 'same')),
  verdict('restart.operators.verdict', 'operators', 'the operators restart from storage right after the work is posted', sendWith(async (c) => {
    await verdictPosts(c, 2);
    await c.world.restart();
  })),
  verdict('quota.verdict.reset', 'verdict', "the seller's fifth verdict of the day is refused (429); a day later it runs the command the tool printed", () => ({
    send: async (cc) => {
      const r = await cc.seller.run(['send', 'terms.json', 'work.md', '--yes']);
      if (!/429|rate_limited/.test(r.out)) return { ...r, problems: [`the fifth send was not refused: exit ${r.code}`] };
      return recoverAsPrinted(cc, r, () => void (cc.world.aheadMs += 86_400_000));
    },
  }), { before: async (c) => {
    const v = c as VerdictContext;
    for (let i = 1; i <= 4; i++) {
      const r = await verdictOnce(v, i);
      if (!r.clean) throw new Error(`verdict ${i} of 4 before the quota was not clean: ${r.problems[0] ?? r.warnings[0]}`);
    }
  }, runAs: 5 }),
  verdict('verdict.reject', 'verdict', 'the judges reject the work: a signed REJECTED verdict both people read and a third person checks', () => ({ expect: /REJECTED, attempt 1 of 2/ }), { before: async (c) => void (c.world.verdict = 'fail') }),
  verdict('restore.world.verdict', 'operators', 'World is restored to before the terms were posted, after the work was posted; the seller runs send again', sendWith(async (c) => {
    const snap = await c.world.snapshot();
    await verdictPosts(c, 2);
    await sleep(300);
    await c.world.recover(snap);
  })),
  ...BOUNDARY_CASES,
];

export async function runCase(k: Case, keep: boolean, log: (s: string) => void): Promise<CaseResult> {
  const t0 = Date.now();
  const dir = mkdtempSync(join(tmpdir(), `crow-fault-${k.name}-`));
  let run: RunResult | null = null;
  const problems: string[] = [];
  const c = k.flow === 'buy' ? new BuyContext(dir, k.world) : new VerdictContext(dir, k.world);
  try {
    await c.start();
    await k.before?.(c);
    if (k.custom) run = await k.custom(c as BuyContext);
    else if (k.customVerdict) run = await k.customVerdict(c as VerdictContext);
    else if (k.flow === 'buy') {
      const hooks = { ...k.buy!(c as BuyContext), fault: k.what };
      run = await buyOnce(c as BuyContext, 1, hooks);
    } else {
      const hooks = { ...k.verdict!(c as VerdictContext), fault: k.what };
      run = await verdictOnce(c as VerdictContext, k.runAs ?? 1, hooks);
    }
    problems.push(...run.problems);
    if (c.world.restores.length) {
      run.evidence = { ...(run.evidence ?? {}), restores: c.world.restores };
      log(`  restored by: ${c.world.restores.join(', ')}`);
    }
    const refused = c.world.rpcNodes.reduce((a, n) => a + n.refused, 0);
    if ((k.world?.rpc?.maxLogRange || k.world?.rpc?.prunedBelow) && refused === 0) problems.push('the fault never fired: the RPC node refused no request');
    if (refused) log(`  the RPC node refused ${refused} of ${c.world.rpcNodes.reduce((a, n) => a + n.calls, 0)} calls`);
  } catch (e) {
    problems.push(`the case did not run: ${(e as Error).message}`);
  } finally {
    await c.close().catch(() => undefined);
    if (!keep) rmSync(dir, { recursive: true, force: true });
    else log(`  kept ${dir}`);
  }
  const warnings = run?.warnings ?? [];
  const ok = problems.length === 0;
  const got = run ? `${run.outcome ?? 'no outcome'}${problems.length ? `; ${problems.length} problems: ${problems[0]!.split('\n')[0]!.slice(0, 200)}` : ''}${ok ? ', clean' : ''}${warnings.length ? `; ${warnings.length} notices, first: ${warnings[0]!.slice(0, 200)}` : ''}` : `did not run: ${problems[0]}`;
  return { name: k.name, flow: k.flow, owner: k.owner, ok, expected: k.expected, got, problems, warnings, run, ms: Date.now() - t0 };
}
