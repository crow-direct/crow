import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { LIVE_ABIS, SEPOLIA_PUBLIC_RPCS, type DeploymentFile } from '@holdback/settlement/live';
import { createPublicClient, fallback, http, parseAbiItem, type Address, type Hex } from 'viem';

const STAGES = ['None', 'Held', 'Delivered', 'FallbackJudging', 'Escalated', 'Released', 'Refunded', 'Settled'] as const;
const FINAL = new Set<string>(['Released', 'Refunded', 'Settled']);
const JOB_CREATED = parseAbiItem('event JobCreated(bytes32 indexed jobId, address indexed client, address indexed provider, address evaluator, uint256 expiredAt)');
const RANGE = 10_000n;

export type Finding = 'ok' | 'closed' | 'missing' | 'behind' | 'differs' | 'unread';

export interface CheckedDeal {
  id: Hex;
  buyer: Address;
  seller: Address;
  funded: string;
  stage: string;
  service: string | null;
  finding: Finding;
}

export interface WorldCheck {
  from: string;
  deals: CheckedDeal[];
  judges: { onChain: string[]; served: string[]; changed: boolean } | null;
}

const ACTION: Record<Finding, string> = {
  ok: 'the service agrees with the contract',
  closed: 'the service does not show this deal, and the contract has already paid it out: nothing to do',
  missing: 'the service does not know this deal: the seller or the buyer posts the signed offer again',
  behind: 'the service waits for the delivery: the seller posts the same signed delivery and ciphertext again',
  differs: 'the service shows another state than the contract: wait one minute and check again',
  unread: 'the service did not answer',
};

export async function worldCheck(o: { deployment: DeploymentFile; rpcUrls: readonly string[]; api: string; since: Date }): Promise<WorldCheck> {
  const client = createPublicClient({ transport: fallback(o.rpcUrls.map((u) => http(u, { timeout: 15_000 }))) });
  const id = await client.getChainId();
  if (id !== o.deployment.chainId) throw new Error(`the RPC serves chain ${id}, the deployment record is for chain ${o.deployment.chainId}`);
  const rules = o.deployment.rules as Address;
  const head = await client.getBlock();
  const at = async (n: bigint) => Number((await client.getBlock({ blockNumber: n })).timestamp) * 1000;
  let [low, high] = [BigInt(o.deployment.fromBlock), head.number];
  while (low < high) {
    const mid = (low + high) / 2n;
    if ((await at(mid)) < o.since.getTime()) low = mid + 1n;
    else high = mid;
  }
  const logs = [];
  for (let start = low; start <= head.number; start += RANGE) {
    const end = start + RANGE - 1n < head.number ? start + RANGE - 1n : head.number;
    logs.push(...(await client.getLogs({ address: rules, event: JOB_CREATED, fromBlock: start, toBlock: end })));
  }
  const deals: CheckedDeal[] = [];
  for (const l of logs) {
    const deal = { id: l.args.jobId!, buyer: l.args.client!, seller: l.args.provider! };
    const { stage: n } = (await client.readContract({ address: rules, abi: LIVE_ABIS.rules, functionName: 'dealOf', args: [deal.id], blockNumber: head.number })) as { stage: number };
    const stage = STAGES[n] ?? `stage ${n}`;
    const res = await fetch(new URL(`/v1/commitments/${deal.id}`, o.api)).catch(() => null);
    const view = res?.ok ? ((await res.json()) as { escrowState: string; notices?: string[] }) : null;
    const waits = !FINAL.has(stage) && !!view?.notices?.some((x) => x.startsWith('Behind the chain'));
    const finding: Finding = !view && FINAL.has(stage) ? 'closed' : res?.status === 404 ? 'missing' : !view ? 'unread' : view.escrowState !== stage ? 'differs' : waits ? 'behind' : 'ok';
    deals.push({ ...deal, funded: new Date(await at(l.blockNumber)).toISOString(), stage, service: view?.escrowState ?? null, finding });
  }
  const found = await fetch(new URL('/.well-known/holdback.json', o.api)).catch(() => null);
  const served = found?.ok ? ((await found.json()) as { demo?: { adjudicators?: Array<{ address: string }> } }).demo?.adjudicators?.map((a) => a.address.toLowerCase()) : undefined;
  const onChain = [...new Set(logs.map((l) => l.args.evaluator!.toLowerCase()))];
  return { from: low.toString(), deals, judges: served ? { onChain, served, changed: onChain.length > 0 && !onChain.some((a) => served.includes(a)) } : null };
}

export function printed(r: WorldCheck): string {
  const out = [`${r.deals.length} deals were funded since block ${r.from}.`];
  for (const f of ['missing', 'behind', 'differs', 'unread', 'closed', 'ok'] as const) {
    const of = r.deals.filter((d) => d.finding === f);
    if (of.length === 0) continue;
    out.push('', `${of.length} ${f}: ${ACTION[f]}`);
    if (f !== 'ok' && f !== 'closed') for (const d of of) out.push(`  ${d.id}  contract ${d.stage}, service ${d.service ?? 'none'}, buyer ${d.buyer}, seller ${d.seller}, funded ${d.funded}`);
  }
  if (r.judges?.changed) out.push('', `The judges' addresses changed: no deal since block ${r.from} names ${r.judges.served.join(', ')}. The service made new keys, so its stored data was lost. Stop it (docs/world-recovery.md).`);
  return out.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const flag = (name: string, fallback: string) => {
    const i = process.argv.indexOf(`--${name}`);
    return i === -1 ? fallback : (process.argv[i + 1] ?? '');
  };
  const since = new Date(flag('since', new Date(Date.now() - 7 * 86_400_000).toISOString()));
  if (Number.isNaN(since.getTime())) {
    console.error('usage: node apps/demo-cloud/scripts/world-check.ts [--since 2026-12-10T00:00:00Z] [--api <origin>] [--deployment <file>] [--rpc <url>]');
    process.exit(2);
  }
  const deployment = JSON.parse(readFileSync(flag('deployment', new URL('../../../contracts/deployments/sepolia.json', import.meta.url).pathname), 'utf8')) as DeploymentFile;
  const rpc = flag('rpc', '');
  const r = await worldCheck({ deployment, rpcUrls: rpc ? [rpc] : SEPOLIA_PUBLIC_RPCS, api: flag('api', 'https://api.crow.direct'), since });
  console.log(printed(r));
  process.exit(r.deals.every((d) => d.finding === 'ok' || d.finding === 'closed') && !r.judges?.changed ? 0 : 1);
}
