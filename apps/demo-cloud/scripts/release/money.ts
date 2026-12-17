import { readFileSync } from 'node:fs';
import { deploymentOf, feeLegs, halving, LIVE_ABIS, rulesCalls, type DeploymentFile } from '@holdback/settlement/live';
import { createPublicClient, decodeEventLog, decodeFunctionData, getAddress, http, parseAbiItem, type Address, type Hex, type PublicClient } from 'viem';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const lc = (a: string) => a.toLowerCase();
const TRANSFER = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');
const RULES_EVENTS = ['JobCreated', 'JobFunded', 'SettlementAddresses', 'JobCompleted', 'JobRejected', 'JobExpired', 'Defaulted', 'MutuallySettled', 'PaymentReleased', 'Refunded', 'FeePaid', 'Decided'] as const;
const WIDEST = 10_000n;

export interface FeeSchedule {
  to: string;
  bps: number;
  min: bigint;
  max: bigint | null;
}

export interface DealMoney {
  id: Hex;
  fundedBlock: string;
  closedBlock: string | null;
  outcome: 'accepted' | 'early-accepted' | 'rejected' | 'reclaimed' | 'defaulted' | 'mutual' | 'open';
  terms: { price: string; fee: string; buyerPaymentAddress: Address; sellerPayoutAddress: Address } | null;
  buyerDebit: string;
  operatorFee: string;
  sellerPayout: string;
  judgeFee: string;
  refund: string;
  gasWei?: string;
  txs?: string[];
  decision?: { adjudicator: string; role: number; outcome: number; recordHash: string; tx: string } | null;
  differences: string[];
}

export interface Reconciliation {
  chainId: number;
  rules: Address;
  fromBlock: string;
  finalizedBlock: string;
  headBlock: string;
  deals: DealMoney[];
  escrowHeld: { expected: string; onChain: string | null };
  fundedThrough: Record<string, number>;
  differences: string[];
  unread: string[];
}

export function expectedOperatorFee(price: bigint, s: FeeSchedule | null): bigint {
  if (!s) return 0n;
  const byRate = (price * BigInt(s.bps)) / 10_000n;
  const floor = byRate < s.min ? s.min : byRate;
  return s.max !== null && floor > s.max ? s.max : floor;
}

async function logsOf(client: PublicClient, address: Address, from: bigint, to: bigint, width = WIDEST): Promise<J[]> {
  const out: J[] = [];
  for (let start = from; start <= to; start += width) {
    const end = start + width - 1n < to ? start + width - 1n : to;
    out.push(...(await halving(start, end, (a, b) => client.getLogs({ address, fromBlock: a, toBlock: b }))));
  }
  return out;
}

const decodeRules = (log: J): { eventName: string; args: J } | null => {
  try {
    const d = decodeEventLog({ abi: LIVE_ABIS.rules as J, data: log.data, topics: log.topics });
    return RULES_EVENTS.includes(d.eventName as never) ? { eventName: d.eventName as string, args: d.args } : null;
  } catch {
    return null;
  }
};

const decodeTransfer = (log: J): { from: string; to: string; value: bigint } | null => {
  try {
    const d = decodeEventLog({ abi: [TRANSFER], data: log.data, topics: log.topics });
    return { from: lc(d.args.from), to: lc(d.args.to), value: d.args.value };
  } catch {
    return null;
  }
};

export async function reconcile(o: { client: PublicClient; file: DeploymentFile; fromBlock?: bigint; toBlock?: bigint; fee?: FeeSchedule | null; onlyIds?: ReadonlySet<string>; width?: bigint; gas?: boolean; log?: (s: string) => void }): Promise<Reconciliation> {
  const { client, file } = o;
  const say = o.log ?? (() => {});
  const deployment = deploymentOf(file);
  const chain = { deployment, abis: LIVE_ABIS } as J;
  const rules = getAddress(file.rules);
  const token = lc(file.token.address);
  const head = await client.getBlockNumber({ cacheTime: 0 });
  const finalized = o.toBlock ?? (await client.getBlock({ blockTag: 'finalized' })).number!;
  const from = o.fromBlock ?? BigInt(file.fromBlock);
  say(`reading the rules contract's events, blocks ${from} to ${finalized} (finalized; head ${head})`);
  const raw = await logsOf(client, rules, from, finalized, o.width);
  const byDeal = new Map<string, Array<{ log: J; ev: { eventName: string; args: J } }>>();
  for (const log of raw) {
    const ev = decodeRules(log);
    if (!ev) continue;
    const id = lc(String(ev.args.jobId ?? ev.args.id));
    if (o.onlyIds && !o.onlyIds.has(id)) continue;
    if (!byDeal.has(id)) byDeal.set(id, []);
    byDeal.get(id)!.push({ log, ev });
  }
  say(`${raw.length} logs, ${byDeal.size} deals`);
  const store = lc((await client.readContract({ address: getAddress(file.escrow), abi: LIVE_ABIS.escrow as J, functionName: 'getTokenStore', args: [rules] })) as string);
  const receipts = new Map<string, J>();
  const txs = new Map<string, J>();
  const unread: string[] = [];
  const receipt = async (hash: string) => {
    if (!receipts.has(hash)) receipts.set(hash, await client.getTransactionReceipt({ hash: hash as Hex }));
    return receipts.get(hash);
  };
  const tx = async (hash: string) => {
    if (!txs.has(hash)) txs.set(hash, await client.getTransaction({ hash: hash as Hex }));
    return txs.get(hash);
  };
  const deals: DealMoney[] = [];
  const forwarded = new Map<string, number>();
  const differences: string[] = [];
  let held = 0n;
  let n = 0;
  for (const [id, events] of byDeal) {
    if (++n % 25 === 0) say(`${n} of ${byDeal.size} deals`);
    const diff: string[] = [];
    const named = (name: string) => events.filter((e) => e.ev.eventName === name);
    const funded = named('JobFunded')[0];
    if (!funded) {
      if (named('JobCreated').length === 0) continue;
      diff.push('JobCreated without JobFunded');
    }
    const created = named('JobCreated')[0]?.ev.args;
    const addrs = named('SettlementAddresses')[0]?.ev.args ?? (created ? { buyerPaymentAddress: created.client, sellerPayoutAddress: created.provider, fromJobCreated: true } : undefined);
    let terms: DealMoney['terms'] = null;
    let operatorFee = 0n;
    let buyerDebit = 0n;
    try {
      const fundTx = await tx(funded!.log.transactionHash);
      const calls = rulesCalls(chain, { to: fundTx.to, input: fundTx.input });
      let t = calls?.find((c) => c.fn === 'agreeAndFund')?.args[0] as J;
      let via = '';
      if (!t) {
        try {
          const d = decodeFunctionData({ abi: LIVE_ABIS.rules as J, data: fundTx.input });
          if (d.functionName === 'agreeAndFund') {
            t = (d.args as J)[0];
            via = lc(fundTx.to);
          }
        } catch {
          t = undefined;
        }
      }
      if (via) forwarded.set(via, (forwarded.get(via) ?? 0) + 1);
      if (t) terms = { price: String(t.price), fee: String(t.fee), buyerPaymentAddress: getAddress(t.buyerPaymentAddress), sellerPayoutAddress: getAddress(t.sellerPayoutAddress) };
      else unread.push(`${id}: the funding transaction ${funded!.log.transactionHash} goes to ${fundTx.to}, not to the rules contract or Multicall3: terms not read`);
      const legs = feeLegs(chain, { to: fundTx.to, input: fundTx.input });
      const r = await receipt(funded!.log.transactionHash);
      const payer = lc(String(addrs?.buyerPaymentAddress ?? terms?.buyerPaymentAddress ?? ''));
      const transfers = r.logs.filter((l: J) => lc(l.address) === token).map(decodeTransfer).filter(Boolean) as Array<{ from: string; to: string; value: bigint }>;
      for (const t2 of transfers) if (t2.from === payer) buyerDebit += t2.value;
      const intoStore = transfers.filter((t2) => t2.to === store).reduce((a, t2) => a + t2.value, 0n);
      operatorFee = legs.filter((l) => lc(l.from) === payer).reduce((a, l) => a + l.value, 0n);
      const fundedAmount = BigInt(funded!.ev.args.amount);
      if (intoStore !== fundedAmount) diff.push(`the hold received ${intoStore}, JobFunded says ${fundedAmount}`);
      if (terms && fundedAmount !== BigInt(terms.price) + BigInt(terms.fee)) diff.push(`JobFunded ${fundedAmount} is not price ${terms.price} + fee ${terms.fee}`);
      if (buyerDebit !== fundedAmount + operatorFee) diff.push(`the buyer paid ${buyerDebit}, not the hold ${fundedAmount} + the operator fee ${operatorFee}`);
      if (o.fee !== undefined && terms) {
        const want = expectedOperatorFee(BigInt(terms.price), o.fee);
        if (operatorFee !== want) diff.push(`operator fee ${operatorFee}, the published schedule gives ${want}`);
        if (want > 0n && !legs.some((l) => lc(l.to) === lc(o.fee!.to))) diff.push(`no operator fee to ${o.fee.to}`);
      }
      if (addrs && !addrs.fromJobCreated && terms && (lc(addrs.buyerPaymentAddress) !== lc(terms.buyerPaymentAddress) || lc(addrs.sellerPayoutAddress) !== lc(terms.sellerPayoutAddress))) diff.push('SettlementAddresses differs from the terms');
    } catch (e) {
      unread.push(`${id}: ${String((e as Error).message).split('\n')[0]}`);
    }
    const sum = (name: string) => named(name).reduce((a, e) => a + BigInt(e.ev.args.amount), 0n);
    const sellerPayout = sum('PaymentReleased');
    const refund = sum('Refunded');
    const judgeFee = sum('FeePaid');
    const completed = named('JobCompleted')[0];
    const buyer = lc(String(named('JobCreated')[0]?.ev.args.client ?? ''));
    const outcome: DealMoney['outcome'] = named('MutuallySettled').length
      ? 'mutual'
      : completed
        ? lc(completed.ev.args.evaluator) === buyer && /^0x0+$/.test(completed.ev.args.reason)
          ? 'early-accepted'
          : 'accepted'
        : named('JobRejected').length
          ? 'rejected'
          : named('JobExpired').length
            ? 'reclaimed'
            : named('Defaulted').length
              ? 'defaulted'
              : 'open';
    const closing = events.filter((e) => ['PaymentReleased', 'Refunded', 'FeePaid'].includes(e.ev.eventName));
    const closedBlock = outcome === 'open' ? null : String(closing.at(-1)?.log.blockNumber ?? events.at(-1)!.log.blockNumber);
    if (terms && funded) {
      const price = BigInt(terms.price);
      const fee = BigInt(terms.fee);
      const want: Record<string, [bigint, bigint, bigint] | null> = { accepted: [price, 0n, fee], 'early-accepted': [price, fee, 0n], rejected: [0n, price, fee], reclaimed: [0n, price + fee, 0n], defaulted: [0n, price + fee, 0n], mutual: null, open: [0n, 0n, 0n] };
      const w = want[outcome];
      if (w && (sellerPayout !== w[0] || refund !== w[1] || judgeFee !== w[2])) diff.push(`${outcome}: paid seller ${sellerPayout}, refund ${refund}, judge ${judgeFee}; the terms give ${w[0]}, ${w[1]}, ${w[2]}`);
      if (outcome === 'mutual' && sellerPayout + refund + judgeFee !== price + fee) diff.push(`mutual: ${sellerPayout} + ${refund} + ${judgeFee} is not the hold ${price + fee}`);
      if (outcome === 'defaulted' && refund === 0n) diff.push('defaulted with no Refunded event: the hold left the escrow another way (a direct reclaim on the escrow)');
      if (outcome === 'open') held += price + fee;
    }
    for (const hash of new Set(closing.map((e) => String(e.log.transactionHash)))) {
      try {
        const r = await receipt(hash);
        const out = new Map<string, bigint>();
        for (const l of r.logs) {
          if (lc(l.address) !== token) continue;
          const t2 = decodeTransfer(l);
          if (t2 && t2.from === store) out.set(t2.to, (out.get(t2.to) ?? 0n) + t2.value);
        }
        const want = new Map<string, bigint>();
        const add = (to: string, v: bigint) => want.set(lc(to), (want.get(lc(to)) ?? 0n) + v);
        for (const r2 of r.logs) {
          if (lc(r2.address) !== lc(rules)) continue;
          const ev = decodeRules(r2);
          if (!ev || lc(String(ev.args.jobId ?? ev.args.id)) !== id) continue;
          if (ev.eventName === 'PaymentReleased') add(String(addrs?.sellerPayoutAddress ?? terms?.sellerPayoutAddress), BigInt(ev.args.amount));
          if (ev.eventName === 'Refunded') add(String(addrs?.buyerPaymentAddress ?? terms?.buyerPaymentAddress), BigInt(ev.args.amount));
          if (ev.eventName === 'FeePaid') add(String(ev.args.adjudicator), BigInt(ev.args.amount));
        }
        const others = new Set([...r.logs].filter((l: J) => lc(l.address) === lc(rules)).map((l: J) => decodeRules(l)).filter((e: J) => e && ['PaymentReleased', 'Refunded', 'FeePaid'].includes(e.eventName) && lc(String(e.args.jobId ?? e.args.id)) !== id));
        if (others.size === 0) {
          for (const k of new Set([...want.keys(), ...out.keys()])) if ((want.get(k) ?? 0n) !== (out.get(k) ?? 0n)) diff.push(`transaction ${hash}: ${k} received ${out.get(k) ?? 0n} from the escrow, the events say ${want.get(k) ?? 0n}`);
        }
      } catch (e) {
        unread.push(`${id} ${hash}: ${String((e as Error).message).split('\n')[0]}`);
      }
    }
    for (const d of diff) differences.push(`${id}: ${d}`);
    const decided = named('Decided').at(-1);
    const extra: Partial<DealMoney> = {};
    if (o.gas) {
      const hashes = [...new Set(events.map((e) => String(e.log.transactionHash)))];
      let gas = 0n;
      for (const h of hashes) {
        const r = await receipt(h);
        gas += BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice ?? 0n);
      }
      extra.gasWei = String(gas);
      extra.txs = hashes;
      extra.decision = decided ? { adjudicator: lc(decided.ev.args.adjudicator), role: Number(decided.ev.args.role), outcome: Number(decided.ev.args.outcome), recordHash: String(decided.ev.args.judgmentRecordHash), tx: String(decided.log.transactionHash) } : null;
    }
    deals.push({
      ...extra, id: id as Hex, fundedBlock: String(funded?.log.blockNumber ?? ''), closedBlock, outcome, terms, buyerDebit: String(buyerDebit), operatorFee: String(operatorFee), sellerPayout: String(sellerPayout), judgeFee: String(judgeFee), refund: String(refund), differences: diff });
  }
  let onChain: string | null = null;
  if (!o.onlyIds) {
    try {
      const bal = (await client.readContract({ address: getAddress(file.token.address), abi: LIVE_ABIS.token as J, functionName: 'balanceOf', args: [getAddress(store)], blockNumber: finalized })) as bigint;
      onChain = String(bal);
      if (bal !== held) differences.push(`the escrow's token store ${store} holds ${bal} at block ${finalized}; the open deals hold ${held}`);
    } catch (e) {
      unread.push(`the token store's balance at block ${finalized}: ${String((e as Error).message).split('\n')[0]}`);
    }
  }
  return { chainId: file.chainId, rules, fromBlock: String(from), finalizedBlock: String(finalized), headBlock: String(head), deals, escrowHeld: { expected: String(held), onChain }, fundedThrough: Object.fromEntries(forwarded), differences, unread };
}

export function summary(r: Reconciliation): string {
  const by = new Map<string, number>();
  for (const d of r.deals) by.set(d.outcome, (by.get(d.outcome) ?? 0) + 1);
  const total = (k: keyof DealMoney) => r.deals.reduce((a, d) => a + BigInt(String(d[k]) || '0'), 0n);
  return [
    `chain ${r.chainId}, rules ${r.rules}, blocks ${r.fromBlock} to ${r.finalizedBlock} (finalized; head ${r.headBlock})`,
    `${r.deals.length} deals: ${[...by].map(([k, v]) => `${v} ${k}`).join(', ')}`,
    `buyers paid ${total('buyerDebit')}, sellers received ${total('sellerPayout')}, judges ${total('judgeFee')}, refunds ${total('refund')}, operator fees ${total('operatorFee')} (base units)`,
    `escrow holds ${r.escrowHeld.onChain ?? 'unread'} at finality; open deals hold ${r.escrowHeld.expected}`,
    ...Object.entries(r.fundedThrough).map(([a, n]) => `${n} deals funded by a call from ${a} that carries agreeAndFund itself (terms read from its input)`),
    r.differences.length ? `${r.differences.length} DIFFERENCES:\n  ${r.differences.join('\n  ')}` : 'no difference',
    r.unread.length ? `${r.unread.length} not read:\n  ${r.unread.join('\n  ')}` : 'everything read',
  ].join('\n');
}

export function clientFor(urls: readonly string[]): PublicClient {
  return createPublicClient({ transport: http(urls[0], { retryCount: 4, retryDelay: 1_000 }) }) as PublicClient;
}

export function deploymentFile(path: string): DeploymentFile {
  return JSON.parse(readFileSync(path, 'utf8')) as DeploymentFile;
}
