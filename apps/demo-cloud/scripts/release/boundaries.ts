import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { rulesCalls, LIVE_ABIS } from '@holdback/settlement/live';
import { createWalletClient, http, type Hex } from 'viem';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { BuyContext, buyOnce, checkReceipt, sha, type Hooks, type RunResult } from './buy-flow.ts';
import type { Case } from './faults.ts';
import { MOST, Program } from './parties.ts';
import type { VerdictContext } from './verdict-flow.ts';
import { buildAt, sleep, type History } from './world.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const ID = /0x[0-9a-f]{64}/;
const AGREE = /^\/v1\/commitments\/0x[0-9a-f]{64}\/agree$/;
const CLEAN_RELEASE = 'Released, the exact file and receipt with the buyer, the job started under one idempotency key, money reconciled, no human step beyond a restart by the same command';
const REFUSED = 'buy.mjs refuses before any funding signature is used: no agree-and-fund accepted, nothing on chain, no job started';

async function until(what: string, ok: () => boolean | Promise<boolean>, ms = 300_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await ok()) return;
  throw new Error(`no ${what} within ${ms / 1000} s`);
}

const seen = (c: BuyContext | VerdictContext, method: string, path: RegExp) => {
  const from = c.world.seen.length;
  return until(`${method} ${path}`, () => c.world.seen.slice(from).some((s) => s.method === method && path.test(s.path) && s.status === 200));
};

const lastJson = (out: string): J | null => {
  for (const line of out.trim().split('\n').reverse()) {
    if (!line.startsWith('{')) continue;
    try {
      const j = JSON.parse(line);
      if (j.outcome !== undefined || j.approval !== undefined || j.funded !== undefined) return j;
    } catch {
      continue;
    }
  }
  return null;
};

function result(name: string, t0: number, problems: string[], o: Partial<RunResult> = {}): RunResult {
  return { run: 1, id: null, outcome: null, warnings: [], steps: [], ...o, clean: problems.length === 0, problems, ms: Date.now() - t0, evidence: { fault: name, ...(o.evidence ?? {}) } };
}

async function quoteOf(c: BuyContext): Promise<{ id: string; approve: string[]; out: string; code: number | string }> {
  const r = await c.buyer.run([c.quoteUrl, 'deals', JSON.stringify(c.order.scope), MOST, c.defaultsUrl]);
  const id = lastJson(r.out)?.commitmentId ?? ID.exec(r.out)?.[0] ?? '';
  if (id) c.deals.push(id);
  const line = r.out.split('\n').find((l) => !l.startsWith('{') && / buy\.mjs approve /.test(l)) ?? '';
  const words = line.trim().split(/\s+/);
  return { id, approve: line ? words.slice(words.indexOf('approve')) : [], out: r.out, code: r.code };
}

async function nothingMoved(c: BuyContext, id: string, from: number, problems: string[]): Promise<void> {
  if (c.world.writes.slice(from).some((w) => AGREE.test(w.path) && w.status === 200)) problems.push('the operators accepted an agree-and-fund');
  if (id) {
    const stage = await c.stage(id).catch(() => 'None');
    if (stage !== 'None') problems.push(`the deal is ${stage} on chain`);
    if (c.api.starts.some((s) => String(s.commitmentId).toLowerCase() === id.toLowerCase())) problems.push("the seller's API was asked to start the job");
  }
}

async function concurrentResume(c: BuyContext): Promise<RunResult> {
  const t0 = Date.now();
  const problems: string[] = [];
  const q = await quoteOf(c);
  if (q.code !== 3 || !q.approve.length) return result('concurrent.buyer.resume', t0, [`the quote exited ${q.code}`]);
  const funded = await c.buyer.run([...q.approve, '--stop-after-funding']);
  if (funded.code !== 0) problems.push(`approve --stop-after-funding exited ${funded.code}`);
  const second = new Program('buy.mjs (second resume)', c.buyer.dir, join(c.buyer.dir, 'buy.mjs'), c.env());
  const [a, b] = await Promise.all([c.buyer.run(['resume', 'deals', q.id]), second.run(['resume', 'deals', q.id])]);
  for (const [n, r] of [['first', a], ['second', b]] as const) {
    const done = lastJson(r.out);
    if (r.code !== 0 || done?.outcome !== 'Released') problems.push(`the ${n} resume exited ${r.code} with ${done?.outcome ?? 'no outcome'}: ${r.out.trim().split('\n').at(-1)!.slice(0, 200)}`);
    else if (done.work !== c.order.result) problems.push(`the ${n} resume opened other bytes than the seller's`);
    const saved = done?.saved?.work as string | undefined;
    const path = saved ? (saved.startsWith('/') ? saved : join(c.buyer.dir, saved)) : null;
    if (done && path && existsSync(path) && sha(readFileSync(path)) !== sha(c.order.result)) problems.push(`the file the ${n} resume saved is not the exact file`);
  }
  const receipt = checkReceipt(c.buyer.dir, `${a.out}\n${b.out}`, q.id);
  problems.push(...receipt.problems);
  const money = await (await import('./money.ts')).reconcile({ client: c.client, file: c.world.deployment, toBlock: await c.client.getBlockNumber({ cacheTime: 0 }), onlyIds: new Set([q.id.toLowerCase()]), fee: await c.feeSchedule(), gas: true });
  problems.push(...money.differences.map((d) => `money: ${d}`), ...money.unread.map((d) => `money unread: ${d}`));
  return result('two buy.mjs resume runs of one funded deal at once', t0, problems, { id: q.id, outcome: 'Released', steps: ['quote', 'approve --stop-after-funding', 'resume x2 at once'], second: second.out.slice(-3000), evidence: { receipt: receipt.redacted, ledger: money.deals[0] ?? null } } as J);
}

async function sameKeyChangedBody(c: BuyContext): Promise<RunResult> {
  const t0 = Date.now();
  const run = await buyOnce(c, 1);
  const problems = [...run.problems];
  const agree = c.world.writes.find((w) => AGREE.test(w.path) && w.status === 200 && w.path.includes(String(run.id)));
  const key = agree ? Object.entries(agree.headers).find(([k]) => k.toLowerCase() === 'idempotency-key')?.[1] : undefined;
  if (!agree || !key) return result('replay', t0, [...problems, 'no accepted agree-and-fund with an Idempotency-Key was recorded']);
  const logs = async () => (await c.client.getLogs({ address: c.world.deployment.rules as Hex, fromBlock: BigInt(c.world.deployment.fromBlock), toBlock: 'latest' })).length;
  const before = await logs();
  const send = (body: string) => fetch(`${c.world.urls[0]}${agree.path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key }, body });
  const same = await send(agree.body);
  const sig = /"(0x[0-9a-f]{130})"/.exec(agree.body)?.[1];
  const changedBody = sig ? agree.body.replace(sig, `${sig.slice(0, -2)}${sig.endsWith('00') ? '01' : '00'}`) : agree.body.replace(/"0x([0-9a-f])/, (m, d: string) => `"0x${d === '0' ? '1' : '0'}`);
  if (changedBody === agree.body) return result('replay', t0, [...problems, 'could not change the recorded body']);
  const changed = await send(changedBody);
  await sleep(3_000);
  const after = await logs();
  if (same.status !== 200) problems.push(`the same body under the same key answered ${same.status}, not a replay (200)`);
  if (changed.status !== 409) problems.push(`a changed body under the same key answered ${changed.status}, not 409: ${(await changed.text()).slice(0, 200)}`);
  if (after !== before) problems.push(`the replays moved the chain: ${after - before} new logs on the rules contract`);
  if ((await c.stage(run.id!)) !== 'Released') problems.push('the deal is no longer Released');
  return { ...run, clean: problems.length === 0, problems, ms: Date.now() - t0, evidence: { ...run.evidence, replay: { sameBody: same.status, changedBody: changed.status, newLogs: after - before } } };
}

function rewriting(name: string, change: (path: string, j: J) => J | undefined, when: 'quote' | 'approve'): (c: BuyContext) => Promise<RunResult> {
  return async (c) => {
    const t0 = Date.now();
    const problems: string[] = [];
    const from = c.world.writes.length;
    const set = () =>
      (c.world.rewrite = (method, path, body) => {
        if (method !== 'GET') return undefined;
        try {
          const j = change(path.split('?')[0]!, JSON.parse(body));
          return j === undefined ? undefined : JSON.stringify(j);
        } catch {
          return undefined;
        }
      });
    if (when === 'quote') set();
    const q = await quoteOf(c);
    const steps = [`quote: exit ${q.code}`];
    let refusedAt = q.code === 3 ? null : 'quote';
    let said = q.out.trim().split('\n').at(-1)!;
    if (!refusedAt) {
      if (when === 'approve') set();
      const a = await c.buyer.run(q.approve, 120_000);
      steps.push(`approve: exit ${a.code}`);
      said = a.out.trim().split('\n').at(-1)!;
      if (a.code !== 0 && lastJson(a.out)?.outcome !== 'Released') refusedAt = 'approve';
      else problems.push(`buy.mjs went on: approve exited ${a.code} with ${lastJson(a.out)?.outcome ?? 'no outcome'}`);
    }
    c.world.rewrite = null;
    await nothingMoved(c, q.id, from, problems);
    return result(name, t0, problems, { id: q.id || null, outcome: refusedAt ? `refused at ${refusedAt}` : 'not refused', steps, evidence: { refusal: said.slice(0, 300) } });
  };
}

const terms = (path: string) => /^\/v1\/commitments\/0x[0-9a-f]{64}\/terms$/.test(path);
const discovery = (path: string) => path === '/.well-known/holdback.json' || path === '/v1/status';
const OTHER = '0x000000000000000000000000000000000000beef';

async function termsOnChain(c: BuyContext, id: string): Promise<J> {
  const logs = await c.client.getLogs({ address: c.world.deployment.rules as Hex, fromBlock: BigInt(c.world.deployment.fromBlock), toBlock: 'latest' });
  const fundTx = logs.find((l) => l.topics[1]?.toLowerCase() === id.toLowerCase())!.transactionHash;
  const tx = await c.client.getTransaction({ hash: fundTx });
  const t = (rulesCalls({ deployment: { ...c.world.deployment, rules: c.world.deployment.rules, multicall: c.world.deployment.multicall, token: c.world.deployment.token.address } as J, abis: LIVE_ABIS } as J, { to: tx.to, input: tx.input } as J) ?? []).find((x) => x.fn === 'agreeAndFund')?.args[0] as J;
  if (!t) throw new Error('could not read the terms from the funding transaction');
  return t;
}

async function directReclaim(c: BuyContext): Promise<void> {
  await seen(c, 'POST', AGREE);
  const id = c.deals.at(-1)!;
  await until('Held on chain', async () => (await c.stage(id)) === 'Held');
  const t = await termsOnChain(c, id);
  const deliverBy = Number(t.timing.deliverBy) * 1000;
  for (; Date.now() < deliverBy - 4_000; ) await sleep(500);
  c.world.offline = true;
  await c.world.hold();
  for (; Number((await c.client.getBlock({ blockTag: 'latest' })).timestamp) * 1000 <= deliverBy; ) await sleep(500);
  const wallet = createWalletClient({ account: mnemonicToAccount('test test test test test test test test test test test junk', { addressIndex: 7 }), chain: foundry, transport: http(c.world.rpcUrl) });
  const hash = await wallet.writeContract({ address: c.world.deployment.rules as Hex, abi: LIVE_ABIS.rules as J, functionName: 'reclaim', args: [t] });
  await c.client.waitForTransactionReceipt({ hash });
  await sleep(5_000);
  c.world.release();
  c.world.offline = false;
}

async function replaceFundingBlock(c: BuyContext): Promise<void> {
  await seen(c, 'POST', /^\/v1\/prepare\/agree-and-fund/);
  const snap = await c.world.rpc('evm_snapshot');
  const id = c.deals.at(-1)!;
  await until('Held on chain and at both operators', async () => (await c.stage(id)) === 'Held' && (await c.operatorsSay(id)).every((s) => s === 'Held'));
  await c.world.rpc('evm_revert', [snap]);
  await c.world.rpc('evm_mine');
}

const flags = new WeakMap<BuyContext, string[]>();
const flag = (c: BuyContext, p: string) => flags.set(c, [...(flags.get(c) ?? []), p]);
const flagged = (c: BuyContext) => flags.get(c) ?? [];

async function sepoliaGap(c: BuyContext): Promise<RunResult> {
  const t0 = Date.now();
  const problems: string[] = [];
  const q = await quoteOf(c);
  if (q.code !== 3) return result('sepolia gap', t0, [`the quote exited ${q.code}`]);
  const replaced = replaceFundingBlock(c);
  const approving = c.buyer.run(q.approve, 240_000);
  await replaced;
  await sleep(30_000);
  const chain = await c.stage(q.id).catch(() => 'None');
  const ops = await c.operatorsSay(q.id);
  const { worldCheck } = await import('../world-check.ts');
  const r = (await worldCheck({ deployment: c.world.deployment, rpcUrls: [c.world.rpcUrl], api: c.world.urls[0], since: new Date(0) } as J)) as J;
  const finding = r.deals?.find((d: J) => String(d.id).toLowerCase() === q.id.toLowerCase())?.finding ?? 'not listed';
  if (finding !== 'unfunded') problems.push(`world-check lists the deal as ${finding}, not unfunded (chain ${chain}, operators ${ops.join(', ')})`);
  await c.buyer.kill();
  await approving;
  return result('the funding block replaced at Sepolia pace', t0, problems, { id: q.id, outcome: `chain ${chain}, operators ${ops.join(', ')}`, evidence: { chain, operators: ops, worldCheck: finding } });
}

async function corrupt(c: BuyContext): Promise<void> {
  await seen(c, 'POST', AGREE);
  const id = c.deals.at(-1)!;
  await until('Held on chain', async () => (await c.stage(id)) === 'Held');
  const snap: History = await c.world.snapshot();
  const key = `b:${id}`;
  const row = (await snap.get<J>(key)) ?? null;
  if (!row) throw new Error(`no row ${key} to corrupt`);
  await snap.put({ [key]: { ...row, state: { ...row.state, terms: { corrupted: true } } } });
  await seen(c, 'POST', /^\/v1\/commitments\/0x[0-9a-f]{64}\/deliveries$/);
  const errors = c.world.errors.length;
  try {
    await c.world.recover(snap);
  } catch (e) {
    flag(c, `World would not open from the snapshot with one corrupted deal row, so every deal stops, with no named reason: ${String((e as Error).message).slice(0, 200)}`);
    return;
  }
  await sleep(10_000);
  if (c.world.errors.length === errors) flag(c, 'the operators raised no error after a restart from a snapshot with a corrupted deal row');
}

async function deletedTermsBack(c: BuyContext): Promise<RunResult> {
  const t0 = Date.now();
  const problems: string[] = [];
  let snap: History | null = null;
  const run = await buyOnce(c, 1, {
    during: async () => {
      await seen(c, 'POST', AGREE);
      const id = c.deals.at(-1)!;
      await until('Held on chain', async () => (await c.stage(id)) === 'Held');
      snap = await c.world.snapshot();
    },
  });
  problems.push(...run.problems);
  const id = run.id!;
  const deletion = async () => {
    for (let i = 0; i < 150; i++, await sleep(400)) {
      const r = await fetch(`${c.world.urls[0]}/v1/commitments/${id}/deletion`);
      if (r.status === 200) return (await r.json()) as J;
    }
    return null;
  };
  const readable = async (s: History) => 'deliverable' in (((await s.get<J>(`b:${id}`))?.state?.terms ?? {}) as object);
  const first = await deletion();
  if (!first) return { ...run, clean: false, problems: [...problems, 'no deletion record within 60 s of the end'], ms: Date.now() - t0 };
  await c.world.recover(snap!);
  const back = await readable(c.world.storage);
  if (back) problems.push('the terms a signed deletion covered are readable again after the restore');
  const second = await deletion();
  if (second && second.signature !== first.signature) problems.push(`a second deletion record was signed, at ${second.deletedAt} after ${first.deletedAt}`);
  return { ...run, clean: problems.length === 0, problems, ms: Date.now() - t0, evidence: { ...run.evidence, deletion: { first: first.deletedAt, readableAfterRestore: back, second: second?.deletedAt ?? null } } };
}

function chainReaderDown(): Hooks {
  return {
    extraProblems: flagged,
    approve: async (cc, args) => {
      const from = cc.world.writes.length;
      for (const n of cc.world.rpcNodes) n.faults = { ...n.faults, down: true };
      const first = await cc.buyer.run(args, 90_000);
      const accepted = cc.world.writes.slice(from).some((w) => AGREE.test(w.path) && w.status === 200);
      for (const n of cc.world.rpcNodes) n.faults = { ...n.faults, down: false };
      if (accepted) flag(cc, 'the operators accepted an agree-and-fund while their chain reader was down: new exposure they could not put on chain');
      if (first.code === 0) return { ...first, args };
      const again = await cc.buyer.run(args);
      return { code: again.code, out: `${first.out}\n${again.out}`, args };
    },
  };
}

function verdictPrinted(r: { code: number | string; out: string }): { problems: string[]; args: string[] | null } {
  const m = /node verdict\.mjs (read|send) terms\.json \S+( --yes)?/.exec(r.out);
  return { problems: m ? [] : [`verdict.mjs printed no next command: "${r.out.trim().split('\n').at(-1)!.slice(0, 200)}"`], args: m ? m[0].split(/\s+/).slice(2) : null };
}

async function signedTerms(c: VerdictContext): Promise<string[]> {
  const steps: string[] = [];
  for (const [who, args, give] of [
    [c.buyer, ['card'], () => c.give(c.buyer, 'buyer.card.json', c.seller)],
    [c.seller, ['offer', 'request.json', 'work.md', '--buyer', 'buyer.card.json', '--yes'], () => c.give(c.seller, 'terms.json', c.buyer)],
    [c.buyer, ['sign', 'terms.json', '--yes'], () => c.give(c.buyer, 'terms.json', c.seller)],
  ] as const) {
    const r = await who.run([...args]);
    steps.push(`${who.name} ${args[0]}: exit ${r.code}`);
    if (r.code !== 0) throw new Error(`${who.name} ${args.join(' ')} exited ${r.code}: ${r.out.trim().split('\n').at(-1)}`);
    give();
  }
  return steps;
}

function verdictCase(name: string, act: (c: VerdictContext) => Promise<{ problems: string[]; outcome: string | null; out: string }>): (c: VerdictContext) => Promise<RunResult> {
  return async (c) => {
    const t0 = Date.now();
    const head = await c.client.getBlockNumber({ cacheTime: 0 });
    const from = c.world.seen.length;
    let steps: string[] = [];
    try {
      steps = await signedTerms(c);
      const r = await act(c);
      const writes = [...new Set(c.world.seen.slice(from).filter((s) => s.method !== 'GET').map((s) => s.path.split('?')[0]))];
      if (writes.some((w) => w !== '/v1/verdicts')) r.problems.push(`writes to ${writes.join(', ')}`);
      const logs = await c.client.getLogs({ fromBlock: head + 1n, toBlock: 'latest' });
      if (logs.length) r.problems.push(`${logs.length} logs on chain`);
      return result(name, t0, r.problems, { outcome: r.outcome, steps, evidence: { said: r.out.trim().split('\n').slice(-3).join(' | ').slice(0, 600), writes, logsOnChain: logs.length } });
    } catch (e) {
      return result(name, t0, [(e as Error).message], { steps });
    }
  };
}

function stalledRelay(): Hooks {
  return {
    extraProblems: flagged,
    approve: async (cc, args) => {
      const stall = (async () => {
        await seen(cc, 'POST', /^\/v1\/prepare\/agree-and-fund/);
        for (const n of cc.world.rpcNodes) n.faults = { ...n.faults, refuseSends: true };
        await sleep(60_000);
        for (const n of cc.world.rpcNodes) n.faults = { ...n.faults, refuseSends: false };
      })();
      const first = await cc.buyer.run(args);
      await stall;
      if (first.code === 0) return { ...first, args };
      flag(cc, `buy.mjs exited ${first.code} on the stalled relay and needed a supervisor's rerun: "${first.out.trim().split('\n').at(-1)!.slice(0, 160)}"`);
      const again = await cc.buyer.run(args);
      return { code: again.code, out: `${first.out}\n${again.out}`, args };
    },
  };
}

async function pendingReceipt(c: BuyContext): Promise<void> {
  await seen(c, 'POST', /^\/v1\/prepare\/agree-and-fund/);
  await c.world.rpc('evm_setIntervalMining', [0]);
  try {
    await until('the buyer sending its agree-and-fund', () => c.world.seen.some((s) => s.method === 'POST' && AGREE.test(s.path)) || c.world.writes.some((w) => AGREE.test(w.path)), 60_000).catch(() => undefined);
    const id = c.deals.at(-1)!;
    for (const end = Date.now() + 60_000; Date.now() < end; await sleep(500)) {
      const [chain, ops] = await Promise.all([c.stage(id).catch(() => 'None'), c.operatorsSay(id)]);
      const ahead = ops.filter((s) => ['Held', 'Delivered', 'Released'].includes(s) && chain === 'None');
      if (ahead.length) {
        flag(c, `while the funding was pending, an operator said ${ahead[0]} and the chain had no deal`);
        break;
      }
    }
  } finally {
    await c.world.rpc('evm_setIntervalMining', [1]);
  }
}

async function nearDeadline(c: BuyContext): Promise<void> {
  await seen(c, 'POST', AGREE);
  const id = c.deals.at(-1)!;
  await until('Held on chain', async () => (await c.stage(id)) === 'Held');
  const deliverBy = Number((await termsOnChain(c, id)).timing.deliverBy) * 1000;
  c.world.offline = true;
  await c.world.hold();
  for (; Date.now() < deliverBy - 12_000; ) await sleep(250);
  c.world.release();
  c.world.offline = false;
}

function alertedBefore(kind: RegExp): (c: BuyContext) => string[] {
  return (c) => {
    const id = c.deals.at(-1)?.toLowerCase();
    const mine = c.alerts.filter((a) => String(a.body.commitmentId).toLowerCase() === id);
    const hit = mine.find((a) => kind.test(String(a.body.type)) && a.body.deliverBy && a.at < Date.parse(a.body.deliverBy));
    return hit ? [] : [`no ${kind} alert reached the seller's callback before deliverBy; it received ${mine.map((a) => `${a.body.type} at ${new Date(a.at).toISOString()}`).join(', ') || 'none'}`];
  };
}

async function secondDelivery(c: BuyContext): Promise<RunResult> {
  const t0 = Date.now();
  const run = await buyOnce(c, 1);
  const problems = [...run.problems];
  const first = c.world.writes.find((w) => /\/deliveries$/.test(w.path) && w.status === 200 && w.path.includes(String(run.id)));
  if (!first) return { ...run, clean: false, problems: [...problems, 'no accepted delivery was recorded'], ms: Date.now() - t0 };
  const { signature: _signature, ...m } = JSON.parse(first.body) as J; // eslint-disable-line @typescript-eslint/no-unused-vars
  const next = { ...m, attempt: 2 };
  const discovery = (await (await fetch(`${c.world.urls[0]}/.well-known/holdback.json`)).json()) as J;
  const { typedOf } = await import('../../../../examples/verify.ts');
  const signature = await privateKeyToAccount(c.sellerKey).signTypedData(typedOf('Delivery', next, { ...discovery.domain, chainId: Number(discovery.domain.chainId) }));
  const second = JSON.stringify({ ...next, signature });
  const before = (await c.client.getLogs({ address: c.world.deployment.rules as Hex, fromBlock: BigInt(c.world.deployment.fromBlock), toBlock: 'latest' })).length;
  const r = await fetch(`${c.world.urls[0]}${first.path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': `rehearsal-correction-${Date.now()}` }, body: second });
  const said = await r.text();
  await sleep(3_000);
  const after = (await c.client.getLogs({ address: c.world.deployment.rules as Hex, fromBlock: BigInt(c.world.deployment.fromBlock), toBlock: 'latest' })).length;
  if (r.status < 400 || r.status >= 500) problems.push(`a second delivery (attempt 2) answered ${r.status}, not a refusal: ${said.slice(0, 200)}`);
  else if (/signature/i.test(said)) problems.push(`the second delivery was refused for its signature, not as one delivery too many: ${said.slice(0, 200)}`);
  if (after !== before) problems.push(`the second delivery moved the chain: ${after - before} new logs`);
  if ((await c.stage(run.id!)) !== 'Released') problems.push('the deal is no longer Released');
  return { ...run, clean: problems.length === 0, problems, ms: Date.now() - t0, evidence: { ...run.evidence, correction: { status: r.status, said: said.slice(0, 300), newLogs: after - before } } };
}

async function rollback(c: BuyContext): Promise<void> {
  const to = process.env['REHEARSAL_ROLLBACK_TO'];
  if (!to) throw new Error('set REHEARSAL_ROLLBACK_TO to a built checkout of the release to roll back to');
  const old = await buildAt(to);
  await seen(c, 'POST', AGREE);
  const id = c.deals.at(-1)!;
  await until('Held on chain', async () => (await c.stage(id)) === 'Held');
  await c.world.restart(undefined, old);
  await until('Released on chain', async () => (await c.stage(id)) === 'Released');
  await sleep(5_000);
  await c.world.restart(undefined, null);
}

export const BOUNDARY_CASES: Case[] = [
  { name: 'concurrent.buyer.resume', flow: 'buy', owner: 'buyer', what: 'two buy.mjs resume runs follow one funded deal at once, in one key store', expected: 'both end Released with the exact file; one receipt verifies; one debit', custom: concurrentResume },
  { name: 'replay.agree.changed-body', flow: 'buy', owner: 'operators', what: "after a clean deal, the buyer's agree-and-fund is sent again under its Idempotency-Key: once unchanged, once with a changed body", expected: 'the same body replays (200), a changed body is refused (409), nothing moves on chain', custom: sameKeyChangedBody },
  { name: 'wrong.chain', flow: 'buy', owner: 'buyer', what: "the operators' discovery names chain 1 (mainnet) instead of the local chain", expected: REFUSED, custom: rewriting('the operators claim another chain', (p, j) => (discovery(p) ? { ...j, domain: { ...j.domain, chainId: 1 }, settlement: { ...j.settlement, chainId: '1' } } : undefined), 'quote') },
  { name: 'wrong.token', flow: 'buy', owner: 'buyer', what: 'the served terms name another price token than the one the buyer was quoted', expected: REFUSED, custom: rewriting('the served terms name another token', (p, j) => (terms(p) && j.price ? { ...j, price: { ...j.price, token: OTHER } } : undefined), 'quote') },
  { name: 'wrong.payee', flow: 'buy', owner: 'buyer', what: 'the served terms name another seller payout address', expected: REFUSED, custom: rewriting('the served terms name another payee', (p, j) => (terms(p) && j.sellerPayoutAddress ? { ...j, sellerPayoutAddress: OTHER } : undefined), 'quote') },
  { name: 'wrong.judge', flow: 'buy', owner: 'buyer', what: 'the served terms name another primary judge than discovery does', expected: REFUSED, custom: rewriting('the served terms name another judge', (p, j) => (terms(p) && j.adjudication ? { ...j, adjudication: { ...j.adjudication, adjudicator: OTHER } } : undefined), 'quote') },
  { name: 'changed.fee-after-quote', flow: 'buy', owner: 'buyer', what: "between the quote and the approve, the operators' published fee rises by 500 bps", expected: REFUSED, custom: rewriting('the fee changed after the quote', (p, j) => (discovery(p) && j.fees?.operator ? { ...j, fees: { ...j.fees, operator: { ...j.fees.operator, bps: j.fees.operator.bps + 500, min: String(BigInt(j.fees.operator.min) + 1_000_000n) } } } : undefined), 'approve') },
  { name: 'judge.unavailable', flow: 'buy', owner: 'judges', what: 'a deal that needs a judge panel, and every judge model is down; short deadlines', expected: 'no decision is signed; the deal ends by its terms (refunded at its deadline); the buyer gets price + fee back; money reconciled', world: { rubric: true, verdict: 'down', sellerTiming: { offerExpiresInSec: 50, fundWithinSec: 60, deliverWithinSec: 120, judgeWithinSec: 20, fallbackWithinSec: 20, appealDecideSec: 20 } }, buy: () => ({ expect: { outcome: 'Refunded', work: false } }) },
  { name: 'relay.stalled-60s', flow: 'buy', owner: 'operators', what: "the RPC node refuses every transaction the operators send, for 60 s from the buyer's prepare call; a supervisor runs the same approve again once if it stops", expected: CLEAN_RELEASE, buy: () => stalledRelay() },
  { name: 'direct.reclaim', flow: 'buy', owner: 'operators', what: 'the seller never delivers; while the operators are down past deliverBy, a third account calls reclaim straight on the rules contract; then the operators come back', expected: 'the operators show Refunded from the chain, the buyer gets price + fee back, money reconciled', world: { badWork: true, sellerTiming: { offerExpiresInSec: 25, fundWithinSec: 30, deliverWithinSec: 60, judgeWithinSec: 30, fallbackWithinSec: 30 } }, buy: (c) => ({ during: () => directReclaim(c), expect: { outcome: 'Refunded', work: false } }) },
  { name: 'chain.replaced-block', flow: 'buy', owner: 'operators', what: "at Base's pace (0.2 s blocks, the operators' rewritten-block handling on), once both operators show the deal Held, the block with the funding is replaced (the chain is reverted to before it and mined again)", expected: `${CLEAN_RELEASE}; the operators send the lost funding again`, world: { base: true }, buy: (c) => ({ during: () => replaceFundingBlock(c) }) },
  { name: 'chain.replaced-block.sepolia-pace', flow: 'buy', owner: 'operators', what: "at Ethereum Sepolia's pace (no rewritten-block handling, by design), once both operators show the deal Held, the block with the funding is replaced", expected: 'the known risk, named: the chain has no deal, the operators keep it Held, and world-check lists it as unfunded', custom: sepoliaGap },
  { name: 'restore.corrupted-snapshot', flow: 'buy', owner: 'operators', what: "World is restored from a snapshot whose row for the deal holds corrupted terms, once the work is delivered", expected: 'the operators report the lost trust before serving the deal, and the deal still settles by the chain: Released, file with the buyer', buy: (c) => ({ during: () => corrupt(c), extraProblems: flagged }) },
  { name: 'restore.deleted-terms', flow: 'buy', owner: 'operators', what: 'after the deal ends and its terms are deleted under a signed record, World is restored to just after the funding', expected: 'the terms stay deleted, and no second deletion record is signed', custom: deletedTermsBack },
  { name: 'verdict.inconclusive', flow: 'verdict', owner: 'verdict', what: 'every judge model answers with text the judges cannot use', expected: 'no ACCEPTED or REJECTED; the tool says the verdict is not settled and prints the command to run next; only /v1/verdicts written, nothing on chain', world: { verdict: 'abstain' }, customVerdict: verdictCase('an inconclusive panel', async (cc) => {
    const r = await cc.seller.run(['send', 'terms.json', 'work.md', '--yes']);
    const outcome = /NOT SETTLED|ACCEPTED|REJECTED/.exec(r.out)?.[0] ?? null;
    const problems = outcome === 'ACCEPTED' || outcome === 'REJECTED' ? [`the tool reported ${outcome} for a panel that could not judge`] : [];
    return { problems: [...problems, ...verdictPrinted(r).problems], outcome, out: r.out };
  }) },
  { name: 'verdict.timeout', flow: 'verdict', owner: 'verdict', what: 'the judge models take 330 s to answer, longer than the tool waits (300 s)', expected: 'the tool stops with the exact command to read the verdict later; that command, run after the judges answer, gives ACCEPTED on attempt 1', customVerdict: verdictCase('a slow panel', async (cc) => {
    cc.world.slowMs = 330_000;
    const r = await cc.seller.run(['send', 'terms.json', 'work.md', '--yes'], 420_000);
    cc.world.slowMs = 0;
    if (r.code === 0) return { problems: ['the send did not time out'], outcome: /ACCEPTED|REJECTED/.exec(r.out)?.[0] ?? null, out: r.out };
    const p = verdictPrinted(r);
    await sleep(60_000);
    const args = p.args ?? ['read', 'terms.json', 'work.md'];
    const again = await cc.seller.run(args);
    const outcome = /ACCEPTED|REJECTED|NOT SETTLED/.exec(again.out)?.[0] ?? null;
    return { problems: [...p.problems, ...(again.code === 0 && /attempt 1 of/.test(again.out) ? [] : [`${args.join(' ')} exited ${again.code}: ${again.out.trim().split('\n').at(-1)!.slice(0, 200)}`])], outcome, out: `${r.out}\n${again.out}` };
  }) },
  { name: 'verdict.after-hours', flow: 'verdict', owner: 'verdict', what: "the seller sends the work after the terms' hours have run out", expected: 'the tool refuses and says the terms ran out; no attempt is used and nothing is judged', customVerdict: verdictCase('terms past their hours', async (cc) => {
    cc.world.aheadMs += 73 * 3_600_000;
    const r = await cc.seller.run(['send', 'terms.json', 'work.md', '--yes']);
    const problems = r.code === 0 ? ['the tool sent work after the terms ran out'] : /expire|hours|ran out|past|too late|no longer/i.test(r.out) ? [] : [`the refusal does not say the terms ran out: "${r.out.trim().split('\n').at(-1)!.slice(0, 200)}"`];
    return { problems, outcome: r.code === 0 ? 'sent' : 'refused', out: r.out };
  }) },
  { name: 'outage.service-down.new-order', flow: 'buy', owner: 'operators', what: 'the operators are unreachable while a buyer asks for a new order; then they come back and the buyer asks again', expected: 'the first order is refused with nothing signed or held; the second completes clean', buy: (c) => ({ quote: async (cc, args) => { c.world.offline = true; const r = await cc.buyer.run(args, 60_000); const moved = c.world.writes.some((w) => AGREE.test(w.path)); c.world.offline = false; if (r.code === 3) return { code: 1, out: `${r.out}\nREHEARSAL: the quote went through while the operators were down` }; if (moved) return { code: 1, out: 'REHEARSAL: something was funded while the operators were down' }; return cc.buyer.run(args); } }) },
  { name: 'outage.chain-reader-down.new-order', flow: 'buy', owner: 'operators', what: "the operators' only RPC node is down while a buyer approves a new order; it comes back after the approve gives up", expected: 'the operators take no funding they cannot put on chain (no agree-and-fund accepted while the reader is down); the approve, run again, completes clean', buy: () => chainReaderDown() },
  { name: 'rollback.code.deal-open', flow: 'buy', owner: 'operators', what: 'once the deal is funded, the operators roll back to the release in REHEARSAL_ROLLBACK_TO (the build at 87a674c in CI) over the same stored data; once it is released, they roll forward again', expected: CLEAN_RELEASE, buy: (c) => ({ during: () => rollback(c) }) },
  { name: 'receipt.pending-60s', flow: 'buy', owner: 'operators', what: "the chain mines nothing for 60 s from the buyer's prepare call, so the funding transaction waits unmined", expected: 'no operator shows the deal funded before the chain does; then Released, clean', buy: (c) => ({ during: () => pendingReceipt(c), extraProblems: flagged }) },
  { name: 'restart.operators.near-deliverBy', flow: 'buy', owner: 'operators', what: 'the operators are down from the funding until 12 s before deliverBy (a 60 s window), then come back', expected: 'the seller still delivers in time: Released, clean, and no finding against the seller', world: { sellerTiming: { offerExpiresInSec: 25, fundWithinSec: 30, deliverWithinSec: 60, judgeWithinSec: 30, fallbackWithinSec: 30 } }, buy: (c) => ({ during: () => nearDeadline(c) }) },
  { name: 'notice.refused-file', flow: 'buy', owner: 'seller', what: "the seller's API returns a file that fails the checks; the seller's owner has an alert callback", expected: 'a delivery.refused alert reaches the callback before deliverBy; then Refunded by the deadline', world: { badWork: true, sellerTiming: { offerExpiresInSec: 25, fundWithinSec: 30, deliverWithinSec: 60, judgeWithinSec: 30, fallbackWithinSec: 30 }, sellerConfig: { alerts: 'receiver', redelivery: { refetchEverySec: 10 } } }, buy: () => ({ expect: { outcome: 'Refunded', work: false }, extraProblems: alertedBefore(/^delivery\.refused$/) }) },
  { name: 'notice.stuck-job', flow: 'buy', owner: 'seller', what: "the seller's job never finishes; the seller's owner has an alert callback", expected: 'a job.still_running alert names the deal, the job and deliverBy before deliverBy; then Refunded by the deadline', world: { stuckJob: true, sellerTiming: { offerExpiresInSec: 25, fundWithinSec: 30, deliverWithinSec: 60, judgeWithinSec: 30, fallbackWithinSec: 30 }, sellerConfig: { alerts: 'receiver' } }, buy: () => ({ expect: { outcome: 'Refunded', work: false }, extraProblems: alertedBefore(/^job\.still_running$/) }) },
  { name: 'correction.before-delivery', flow: 'buy', owner: 'seller', what: "the seller's API first returns a file that fails the checks, then a fixed one when the adapter fetches it again", expected: 'the fixed file is delivered (delivery.refused, then delivery.fixed alerts): Released, the exact fixed file with the buyer', world: { badFirst: 1, sellerTiming: { offerExpiresInSec: 25, fundWithinSec: 30, deliverWithinSec: 120, judgeWithinSec: 30, fallbackWithinSec: 30 }, sellerConfig: { alerts: 'receiver', redelivery: { refetchEverySec: 5 } } }, buy: () => ({ extraProblems: (c) => (c.alerts.some((a) => a.body.type === 'delivery.fixed') ? [] : ['no delivery.fixed alert']) }) },
  { name: 'correction.after-delivery', flow: 'buy', owner: 'operators', what: 'after a clean deal, a second delivery (attempt 2) is posted for it; the phase-one contracts take one delivery', expected: 'refused as designed (4xx), nothing on chain, the deal stays Released', custom: secondDelivery },
];

