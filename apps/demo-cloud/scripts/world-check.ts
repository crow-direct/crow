import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { LIVE_ABIS, rulesCalls, SEPOLIA_PUBLIC_RPCS, type Deployment, type DeploymentFile } from '@holdback/settlement/live';
import { createPublicClient, fallback, http, parseAbiItem, type Address, type Hex } from 'viem';

const STAGES = ['None', 'Held', 'Delivered', 'FallbackJudging', 'Escalated', 'Released', 'Refunded', 'Settled'] as const;
const FINAL = new Set<string>(['Released', 'Refunded', 'Settled']);
const JOB_CREATED = parseAbiItem('event JobCreated(bytes32 indexed jobId, address indexed client, address indexed provider, address evaluator, uint256 expiredAt)');
const WIDEST = 10_000n;
const NARROWEST = 250n;
const MINUTE = 60_000;
export const STOP_MINUTES = 45;

export type Finding = 'ok' | 'closed' | 'missing' | 'behind' | 'differs' | 'unread' | 'unfunded';
const FUNDED_STATES = ['Held', 'Delivered', 'FallbackJudging', 'Escalated'] as const;

export interface CheckedDeal {
  id: Hex;
  buyer: Address;
  seller: Address;
  judge: string;
  funded: string;
  stage: string;
  service: string | null;
  finding: Finding;
  deadline: { name: string; at: string } | null;
}

export interface WorldCheck {
  from: string;
  deals: CheckedDeal[];
  lostJudges: string[] | null;
  complete: boolean;
}

const ACTION: Record<Finding, string> = {
  ok: 'the service agrees with the contract',
  closed: 'the service does not show this deal, and the contract has already paid it out: nothing to do',
  missing: 'the service does not know this deal: the seller or the buyer posts the signed offer again',
  behind: 'the service waits for the delivery: the seller posts the same signed delivery and ciphertext again',
  differs: 'the service shows another state than the contract: wait one minute and check again',
  unread: 'the service did not answer',
  unfunded: "the service shows the deal funded, but the contract has no deal: the chain took the funding back, and the buyer's money did not move. On Ethereum Sepolia the service does not notice this by itself (crow#1386): ask the buyer to make a new deal",
};

type Deadline = 'deliverBy' | 'judgeBy' | 'fallbackBy';

export function nextDeadline(stage: string, at: (name: Deadline) => number, now: number): Deadline {
  const names: Deadline[] = stage === 'Held' ? ['deliverBy'] : stage === 'Delivered' ? ['judgeBy', 'fallbackBy'] : ['fallbackBy'];
  return names.find((n) => at(n) > now) ?? names.at(-1)!;
}

export async function inRanges<T>(from: bigint, to: bigint, read: (from: bigint, to: bigint) => Promise<T[]>): Promise<T[]> {
  const out: T[] = [];
  let width = WIDEST;
  for (let start = from; start <= to; ) {
    const end = start + width - 1n < to ? start + width - 1n : to;
    try {
      out.push(...(await read(start, end)));
      start = end + 1n;
    } catch (e) {
      if (width <= NARROWEST) throw e;
      width /= 2n;
    }
  }
  return out;
}

export const RECHECK_MS = 60_000;

export async function lostFundings(onChain: ReadonlySet<string>, service: ReadonlyArray<{ commitmentId: string; escrowState: string }>, stageOf: (id: Hex) => Promise<string>, wait: () => Promise<void> = () => new Promise((ok) => setTimeout(ok, RECHECK_MS))): Promise<Hex[]> {
  const first: Hex[] = [];
  for (const v of service) {
    if (!(FUNDED_STATES as readonly string[]).includes(v.escrowState) || onChain.has(v.commitmentId.toLowerCase())) continue;
    if ((await stageOf(v.commitmentId as Hex)) === 'None') first.push(v.commitmentId as Hex);
  }
  if (first.length === 0) return [];
  await wait();
  const lost: Hex[] = [];
  for (const id of first) if ((await stageOf(id)) === 'None') lost.push(id);
  return lost;
}

export async function serviceFunded(api: string, fetcher: typeof fetch = fetch): Promise<Array<{ commitmentId: string; escrowState: string }>> {
  const out = new Map<string, { commitmentId: string; escrowState: string }>();
  for (const tagged of [false, true]) {
    for (let cursor: string | null = '', pages = 0; cursor !== null && pages < 200; pages++) {
      const url = new URL('/v1/commitments', api);
      for (const s of FUNDED_STATES) url.searchParams.append('escrowState', s);
      url.searchParams.set('limit', '100');
      if (tagged) url.searchParams.set('tag', '*');
      if (cursor) url.searchParams.set('cursor', cursor);
      const res = await fetcher(url);
      if (tagged && res.status === 400) break;
      if (!res.ok) throw new Error(`the service answered ${res.status} to its list of ${tagged ? 'tagged ' : ''}funded deals`);
      const page = (await res.json()) as { items: Array<{ commitmentId: string; escrowState: string }>; nextCursor: string | null };
      for (const d of page.items) out.set(d.commitmentId.toLowerCase(), d);
      cursor = page.nextCursor;
    }
  }
  return [...out.values()];
}

export async function worldCheck(o: { deployment: DeploymentFile; rpcUrls: readonly string[]; api: string; since: Date; recheckMs?: number }): Promise<WorldCheck> {
  const client = createPublicClient({ transport: fallback(o.rpcUrls.map((u) => http(u, { timeout: 15_000 }))) });
  const chainId = await client.getChainId();
  if (chainId !== o.deployment.chainId) throw new Error(`the RPC serves chain ${chainId}, the deployment record is for chain ${o.deployment.chainId}`);
  const rules = o.deployment.rules as Address;
  const head = await client.getBlock();
  const at = async (n: bigint) => Number((await client.getBlock({ blockNumber: n })).timestamp) * 1000;
  let [low, high] = [BigInt(o.deployment.fromBlock), head.number];
  while (low < high) {
    const mid = (low + high) / 2n;
    if ((await at(mid)) < o.since.getTime()) low = mid + 1n;
    else high = mid;
  }
  const logs = await inRanges(low, head.number, (fromBlock, toBlock) => client.getLogs({ address: rules, event: JOB_CREATED, fromBlock, toBlock }));

  const deadlineOf = async (tx: Hex, stage: string): Promise<CheckedDeal['deadline']> => {
    const { to, input } = await client.getTransaction({ hash: tx });
    const chain = { deployment: { rules, multicall: o.deployment.multicall, token: o.deployment.token.address } as unknown as Deployment, abis: LIVE_ABIS };
    const timing = (rulesCalls(chain, { to, input })?.find((c) => c.fn === 'agreeAndFund')?.args[0] as { timing: Record<Deadline, bigint | number> } | undefined)?.timing;
    if (!timing || stage === 'Escalated') return null;
    const name = nextDeadline(stage, (n) => Number(timing[n]) * 1000, Number(head.timestamp) * 1000);
    return { name, at: new Date(Number(timing[name]) * 1000).toISOString() };
  };

  const deals: CheckedDeal[] = [];
  const unknown = new Set<Hex>();
  for (const l of logs) {
    const deal = { id: l.args.jobId!, buyer: l.args.client!, seller: l.args.provider!, judge: l.args.evaluator!.toLowerCase() };
    const { stage: n } = (await client.readContract({ address: rules, abi: LIVE_ABIS.rules, functionName: 'dealOf', args: [deal.id], blockNumber: head.number })) as { stage: number };
    const stage = STAGES[n] ?? `stage ${n}`;
    const res = await fetch(new URL(`/v1/commitments/${deal.id}`, o.api)).catch(() => null);
    const view = res?.ok ? ((await res.json()) as { escrowState: string; notices?: string[] }) : null;
    if (res?.status === 404) unknown.add(deal.id);
    const waits = !FINAL.has(stage) && !!view?.notices?.some((x) => x.startsWith('Behind the chain'));
    const finding: Finding = !view && FINAL.has(stage) ? 'closed' : res?.status === 404 ? 'missing' : !view ? 'unread' : view.escrowState !== stage ? 'differs' : waits ? 'behind' : 'ok';
    deals.push({ ...deal, funded: new Date(await at(l.blockNumber)).toISOString(), stage, service: view?.escrowState ?? null, finding, deadline: FINAL.has(stage) ? null : await deadlineOf(l.transactionHash, stage) });
  }

  const stageOf = async (id: Hex) => STAGES[((await client.readContract({ address: rules, abi: LIVE_ABIS.rules, functionName: 'dealOf', args: [id], blockNumber: await client.getBlockNumber({ cacheTime: 0 }) })) as { stage: number }).stage] ?? 'unknown';
  const recheck = () => new Promise<void>((ok) => setTimeout(ok, o.recheckMs ?? RECHECK_MS));
  for (const id of await lostFundings(new Set(deals.map((d) => d.id.toLowerCase())), await serviceFunded(o.api), stageOf, recheck)) {
    type Terms = { buyer?: Address; seller?: Address; adjudication?: { adjudicator?: string } };
    const read = await fetch(new URL(`/v1/commitments/${id}/terms`, o.api)).then((r) => (r.ok ? (r.json() as Promise<Terms & { terms?: Terms }>) : null)).catch(() => null);
    const terms = { terms: read?.terms ?? read ?? undefined };
    const view = await fetch(new URL(`/v1/commitments/${id}`, o.api)).then((r) => (r.ok ? (r.json() as Promise<{ escrowState: string }>) : null)).catch(() => null);
    deals.push({ id, buyer: terms?.terms?.buyer ?? ('unknown' as Address), seller: terms?.terms?.seller ?? ('unknown' as Address), judge: terms?.terms?.adjudication?.adjudicator?.toLowerCase() ?? 'unknown', funded: 'not on chain', stage: 'None', service: view?.escrowState ?? null, finding: 'unfunded', deadline: null });
  }

  const found = await fetch(new URL('/.well-known/holdback.json', o.api)).catch(() => null);
  const served = found?.ok ? ((await found.json()) as { demo?: { adjudicators?: Array<{ address: string }> } }).demo?.adjudicators?.map((a) => a.address.toLowerCase()) : undefined;
  const judges = [...new Set(deals.map((d) => d.judge))];
  const lostJudges = served ? judges.filter((j) => !served.includes(j) && deals.filter((d) => d.judge === j).every((d) => unknown.has(d.id))) : null;
  return { from: low.toString(), deals, lostJudges, complete: low === BigInt(o.deployment.fromBlock) };
}

export function printed(r: WorldCheck, now = Date.now()): string {
  const out = [`${r.deals.length} deals were funded since block ${r.from}.`];
  if (r.lostJudges?.length) out.push('', `The judges' keys changed: the service knows no deal of ${r.lostJudges.join(', ')} and does not run that judge. Its stored data was lost. Stop it (docs/world-recovery.md).`);
  for (const f of ['unfunded', 'missing', 'behind', 'differs', 'unread', 'closed', 'ok'] as const) {
    const of = r.deals.filter((d) => d.finding === f);
    if (of.length === 0) continue;
    out.push('', `${of.length} ${f}: ${ACTION[f]}`);
    if (f !== 'ok' && f !== 'closed') for (const d of of) out.push(`  ${d.id}  contract ${d.stage}, service ${d.service ?? 'none'}, buyer ${d.buyer}, seller ${d.seller}, funded ${d.funded}`);
  }
  const open = r.deals.filter((d) => !FINAL.has(d.stage) && d.finding !== 'unfunded').sort((a, b) => (a.deadline?.at ?? '').localeCompare(b.deadline?.at ?? ''));
  out.push('', open.length === 0 ? 'No deal is open: a stop hurts nobody.' : `${open.length} open, nearest deadline first. A stop of ${STOP_MINUTES} minutes can turn the marked ones into a refund, also when the work is good:`);
  if (!r.complete) out.push('  Deals funded before this check\'s start are not listed. Before a stop, run it with --since all (about 2 minutes).');
  for (const d of open) {
    const left = d.deadline ? Math.floor((Date.parse(d.deadline.at) - now) / MINUTE) : null;
    out.push(`  ${left === null || left < STOP_MINUTES ? '!' : ' '} ${d.id}  ${d.stage}, ${d.deadline ? `${d.deadline.name} ${d.deadline.at} (${left} minutes)` : 'the appeal deadline is in the deal\'s state'}`);
  }
  return out.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const flag = (name: string, fallback: string) => {
    const i = process.argv.indexOf(`--${name}`);
    return i === -1 ? fallback : (process.argv[i + 1] ?? '');
  };
  const given = flag('since', new Date(Date.now() - 7 * 86_400_000).toISOString());
  const since = given === 'all' ? new Date(0) : new Date(given);
  if (Number.isNaN(since.getTime())) {
    console.error('usage: node apps/demo-cloud/scripts/world-check.ts [--since 2026-12-10T00:00:00Z | --since all] [--api <origin>] [--deployment <file>] [--rpc <url>]\nexit codes: 0 all agree, 1 something differs, 2 wrong usage, 3 the check could not finish');
    process.exit(2);
  }
  try {
    const deployment = JSON.parse(readFileSync(flag('deployment', new URL('../../../contracts/deployments/sepolia.json', import.meta.url).pathname), 'utf8')) as DeploymentFile;
    const rpc = flag('rpc', '');
    const r = await worldCheck({ deployment, rpcUrls: rpc ? [rpc] : SEPOLIA_PUBLIC_RPCS, api: flag('api', 'https://api.crow.direct'), since });
    console.log(printed(r));
    process.exitCode = r.deals.every((d) => d.finding === 'ok' || d.finding === 'closed') && !r.lostJudges?.length ? 0 : 1;
  } catch (e) {
    console.error(`The check could not finish, so it says nothing about the deals: ${(e as Error).message.split('\n')[0]}. Try again, or give another node with --rpc <url>.`);
    process.exitCode = 3;
  }
}
