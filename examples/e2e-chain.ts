import { readFileSync } from 'node:fs';
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  decodeFunctionData,
  encodeAbiParameters,
  formatGwei,
  getAddress,
  hashStruct,
  http,
  keccak256,
  numberToHex,
  parseAbiParameters,
  toBytes,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia, foundry, sepolia } from 'viem/chains';
import type { DeploymentFile } from './deployments.ts';
import { MAX_FEE_PER_GAS } from './e2e-keys.ts';
import { jcsHash, Refusal, TYPES } from './verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const SEPOLIA_CHAIN_ID = 11155111;
export const BASE_SEPOLIA_CHAIN_ID = 84532;
export const ANVIL_CHAIN_ID = 31337;
const VIEM_CHAINS = { [SEPOLIA_CHAIN_ID]: sepolia, [BASE_SEPOLIA_CHAIN_ID]: baseSepolia, [ANVIL_CHAIN_ID]: foundry } as const;
const MAINNETS = [1, 10, 25, 56, 100, 130, 137, 250, 324, 1101, 5000, 8453, 34443, 42161, 42170, 42220, 43114, 59144, 81457, 534352, 7777777];

export function assertRoundChain(rpcChainId: number, pinnedChainId: number): void {
  if (MAINNETS.includes(rpcChainId)) throw new Refusal(`refusing: chain ${rpcChainId} is a mainnet (hard rule: no real money)`);
  if (!(rpcChainId in VIEM_CHAINS)) throw new Refusal(`refusing: chain ${rpcChainId} is not Sepolia (${SEPOLIA_CHAIN_ID}), Base Sepolia (${BASE_SEPOLIA_CHAIN_ID}) or anvil (${ANVIL_CHAIN_ID})`);
  if (rpcChainId !== pinnedChainId) throw new Refusal(`refusing: the RPC serves chain ${rpcChainId}, but the pinned deployment is on chain ${pinnedChainId}`);
}

const ABIS = JSON.parse(readFileSync(new URL('../packages/settlement/evm/abis.json', import.meta.url), 'utf8')) as Record<'rules' | 'token' | 'escrow' | 'multicall', Abi>;

export const STAGES = ['None', 'Held', 'Delivered', 'FallbackJudging', 'Escalated', 'Released', 'Refunded', 'Settled', 'Rejected'] as const;

const str = (s: string): Hex => keccak256(toBytes(s));
const secs = (ts: string) => BigInt(Date.parse(ts) / 1000);
const ZERO_ADDRESS: Address = '0x0000000000000000000000000000000000000000';

export function termsTuple(t: J) {
  const time = (k: string) => secs(t.timing[k]);
  return {
    schemaVersionHash: str(t.schemaVersion),
    clubIdHash: str(t.clubId),
    rulebookHash: t.rulebookHash as Hex,
    buyer: getAddress(t.buyer),
    seller: getAddress(t.seller),
    buyerPaymentAddress: getAddress(t.buyerPaymentAddress),
    sellerPayoutAddress: getAddress(t.sellerPayoutAddress),
    deliverableHash: jcsHash(t.deliverable),
    acceptanceHash: jcsHash(t.acceptance),
    token: getAddress(t.price.token),
    price: BigInt(t.price.amount),
    adjudicator: getAddress(t.adjudication.adjudicator),
    fallbackAdjudicator: getAddress(t.adjudication.fallbackAdjudicator),
    appealAdjudicator: getAddress(t.adjudication.appealAdjudicator),
    policyIdHash: str(t.adjudication.policyId),
    fee: BigInt(t.adjudication.fee.amount),
    registryHash: t.adjudication.registryHash as Hex,
    policyHash: t.adjudication.policyHash as Hex,
    timing: {
      offerExpiresAt: time('offerExpiresAt'), fundBy: time('fundBy'), deliverBy: time('deliverBy'), judgeBy: time('judgeBy'), fallbackBy: time('fallbackBy'),
      appealWindowSec: BigInt(t.timing.appealWindowSec), appealDecideSec: BigInt(t.timing.appealDecideSec), rejectGraceSec: BigInt(t.timing.rejectGraceSec), maxSubmissions: Number(t.timing.maxSubmissions),
      disputeBy: 0n, disputeJudgeSec: 0n, disputeFallbackSec: 0n,
    },
    releaseHash: str(t.settlement.release),
    remedyHash: hashStruct({ types: TYPES, primaryType: 'Remedy', data: t.remedy }),
    disclosureHash: hashStruct({ types: TYPES, primaryType: 'Disclosure', data: t.disclosure }),
    buyerKeyHash: str(t.buyerEncryptionPublicKey),
    nonce: t.nonce as Hex,
    createdAt: secs(t.createdAt),
  };
}

const PAYMENT_INFO_TYPEHASH = keccak256(toBytes('PaymentInfo(address operator,address payer,address receiver,address token,uint120 maxAmount,uint48 preApprovalExpiry,uint48 authorizationExpiry,uint48 refundExpiry,uint16 minFeeBps,uint16 maxFeeBps,address feeReceiver,uint256 salt)'));

export function paymentHashOf(t: J, id: Hex, d: DeploymentFile, payer: Address = getAddress(t.buyerPaymentAddress)): Hex {
  const expiry = Number(secs(t.timing.fallbackBy)) + Number(t.timing.appealDecideSec) + Number(t.timing.rejectGraceSec) + (d.expiryMarginSec ?? 86_400);
  const inner = keccak256(
    encodeAbiParameters(parseAbiParameters('bytes32, address, address, address, address, uint120, uint48, uint48, uint48, uint16, uint16, address, uint256'), [
      PAYMENT_INFO_TYPEHASH, getAddress(d.rules), payer, getAddress(t.sellerPayoutAddress), getAddress(t.price.token), BigInt(t.price.amount) + BigInt(t.adjudication.fee.amount),
      Number(secs(t.timing.fundBy)), expiry, expiry, 0, 10_000, ZERO_ADDRESS, BigInt(id),
    ]),
  );
  return keccak256(encodeAbiParameters(parseAbiParameters('uint256, address, bytes32'), [BigInt(d.chainId), getAddress(d.escrow), inner]));
}

export interface TxRecord {
  tx: Hex;
  status: 'success' | 'reverted';
  from: Address;
  to: Address | null;
  block: number;
  blockHash: Hex;
  gasUsed: string;
  effectiveGasPrice: string;
  calls: Array<{ fn: string; args: J }>;
  logs: Array<{ contract: string; event: string; args: J }>;
}

const DIRECT_GAS_LIMIT = 1_000_000n;

const tryAgain = (e: unknown): boolean => {
  const reverted = e instanceof BaseError && e.walk((x) => x instanceof ContractFunctionRevertedError && x.raw !== undefined) !== null;
  return !reverted && !/gas floor exceeds the gas limit/.test(String((e as Error)?.message));
};

const plain = (v: J): J => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));

export class RoundChain {
  readonly client: PublicClient;
  readonly rpcUrl: string;
  readonly deployment: DeploymentFile;
  readonly explorer: string | undefined;
  private readonly contracts: Record<string, keyof typeof ABIS>;

  private constructor(rpcUrl: string, deployment: DeploymentFile, explorer: string | undefined) {
    this.rpcUrl = rpcUrl;
    this.deployment = deployment;
    this.explorer = explorer;
    this.client = createPublicClient({ transport: http(rpcUrl) }) as PublicClient;
    const d = deployment;
    this.contracts = { [d.rules.toLowerCase()]: 'rules', [d.token.address.toLowerCase()]: 'token', [d.escrow.toLowerCase()]: 'escrow', [d.multicall.toLowerCase()]: 'multicall' };
  }

  static async open(rpcUrl: string, deployment: DeploymentFile, explorer?: string): Promise<RoundChain> {
    const chain = new RoundChain(rpcUrl, deployment, explorer);
    assertRoundChain(await chain.client.getChainId(), deployment.chainId);
    return chain;
  }

  link = (tx: string) => (this.explorer ? `${this.explorer}/tx/${tx}` : tx);

  pinnedRetry = { tries: 8, gapMs: 2000 };

  private seen = 0n;

  private async behind<T>(call: () => Promise<T>, again: (e: unknown) => boolean = () => true): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await call();
      } catch (e) {
        if (attempt >= this.pinnedRetry.tries || !again(e)) throw e;
        await new Promise((r) => setTimeout(r, this.pinnedRetry.gapMs));
      }
    }
  }

  private read = async <T>(contract: keyof typeof ABIS, address: string, functionName: string, args: unknown[], at?: bigint): Promise<T> => {
    const call = () => this.client.readContract({ address: getAddress(address), abi: ABIS[contract], functionName, args, ...(at === undefined ? {} : { blockNumber: at }) }) as Promise<T>;
    return at === undefined ? call() : this.behind(call);
  };

  async fresh(): Promise<bigint> {
    const latest = await this.client.getBlockNumber({ cacheTime: 0 });
    return latest > this.seen ? latest : this.seen;
  }
  private get token() {
    return getAddress(this.deployment.token.address);
  }

  async beaconMarginSec(): Promise<number> {
    return Number(await this.read<bigint>('rules', this.deployment.rules, 'BEACON_MARGIN', []));
  }

  async deal(id: Hex, at?: bigint): Promise<{ stage: string; attempt: number }> {
    const d = await this.read<{ stage: number; attempt: number }>('rules', this.deployment.rules, 'dealOf', [id], at);
    return { stage: STAGES[d.stage] ?? `stage ${d.stage}`, attempt: d.attempt };
  }

  async payment(terms: J, id: Hex, at?: bigint): Promise<{ collected: boolean; capturable: string; refundable: string }> {
    const [collected, capturable, refundable] = await this.read<readonly [boolean, bigint, bigint]>('escrow', this.deployment.escrow, 'paymentState', [paymentHashOf(terms, id, this.deployment)], at);
    return { collected, capturable: capturable.toString(), refundable: refundable.toString() };
  }

  async deliveryHashOf(id: Hex, at?: bigint): Promise<Hex> {
    return this.read<Hex>('rules', this.deployment.rules, 'deliveryHashOf', [id], at);
  }

  async dealTransactions(id: Hex, from: bigint, to: bigint, known: readonly Hex[]): Promise<Hex[]> {
    const ask = async () => {
      const logs = (await this.client.request({ method: 'eth_getLogs', params: [{ address: getAddress(this.deployment.rules), fromBlock: numberToHex(from), toBlock: numberToHex(to), topics: [null, id] }] } as never)) as Array<{ transactionHash: Hex }>;
      const txs = [...new Set(logs.map((l) => l.transactionHash.toLowerCase() as Hex))];
      const missing = known.filter((k) => !txs.includes(k.toLowerCase() as Hex));
      if (missing.length) throw new Error(`the node's logs for ${id} from block ${from} to ${to} lack ${missing.join(', ')}: it is behind`);
      return txs;
    };
    return this.behind(ask);
  }

  async holdings(addresses: readonly string[], at?: bigint): Promise<Record<string, { token: string; bond: string; free: string }>> {
    const out: Record<string, { token: string; bond: string; free: string }> = {};
    for (const a of addresses) {
      const token = await this.read<bigint>('token', this.token, 'balanceOf', [getAddress(a)], at);
      out[a.toLowerCase()] = { token: token.toString(), bond: '0', free: '0' };
    }
    return out;
  }

  async ethBalance(a: string): Promise<bigint> {
    return this.client.getBalance({ address: getAddress(a) });
  }

  async nonceAfter(address: string, atLeast: bigint): Promise<number> {
    const at = await this.fresh();
    const blockNumber = at > atLeast ? at : atLeast;
    return this.behind(() => this.client.getTransactionCount({ address: getAddress(address), blockNumber }));
  }

  async transaction(tx: Hex): Promise<TxRecord> {
    const notYet = (e: unknown) => e instanceof TransactionReceiptNotFoundError || e instanceof TransactionNotFoundError;
    const [receipt, sent] = await this.behind(() => Promise.all([this.client.getTransactionReceipt({ hash: tx }), this.client.getTransaction({ hash: tx })]), notYet);
    if (receipt.blockNumber > this.seen) this.seen = receipt.blockNumber;
    const logs: TxRecord['logs'] = [];
    for (const log of receipt.logs) {
      const contract = this.contracts[log.address.toLowerCase()];
      if (!contract) continue;
      try {
        const e = decodeEventLog({ abi: ABIS[contract], data: log.data, topics: log.topics }) as { eventName: string; args: J };
        logs.push({ contract, event: e.eventName, args: plain(e.args) });
      } catch {
      }
    }
    return {
      tx, status: receipt.status, from: receipt.from, to: receipt.to, block: Number(receipt.blockNumber), blockHash: receipt.blockHash,
      gasUsed: receipt.gasUsed.toString(), effectiveGasPrice: receipt.effectiveGasPrice.toString(), calls: this.rulesCalls(sent.to, sent.input), logs,
    };
  }

  private rulesCalls(to: Address | null, input: Hex): TxRecord['calls'] {
    const rules = this.deployment.rules.toLowerCase();
    const one = (data: Hex) => {
      const c = decodeFunctionData({ abi: ABIS.rules, data }) as { functionName: string; args: readonly unknown[] };
      return { fn: c.functionName, args: plain(c.args) };
    };
    try {
      if (to?.toLowerCase() === rules) return [one(input)];
      if (to?.toLowerCase() === this.deployment.multicall.toLowerCase()) {
        const m = decodeFunctionData({ abi: ABIS.multicall, data: input }) as unknown as { args: readonly [ReadonlyArray<{ target: Address; callData: Hex }>] };
        return m.args[0].filter((c) => c.target.toLowerCase() === rules).map((c) => one(c.callData));
      }
    } catch {
    }
    return [];
  }

  async blockHashOf(tx: Hex): Promise<Hex | null> {
    for (let attempt = 1; ; attempt++) {
      try {
        return (await this.client.getTransactionReceipt({ hash: tx })).blockHash;
      } catch (e) {
        if (e instanceof TransactionReceiptNotFoundError) return null;
        if (attempt === 4) throw e;
        await new Promise((r) => setTimeout(r, 2000 * attempt));
      }
    }
  }

  private readonly nonces = new Map<string, number>();

  async send(key: Hex, contract: keyof typeof ABIS, functionName: string, args: unknown[]): Promise<TxRecord> {
    const account = privateKeyToAccount(key);
    const chain = VIEM_CHAINS[this.deployment.chainId as keyof typeof VIEM_CHAINS];
    const address = getAddress(contract === 'token' ? this.deployment.token.address : (this.deployment as J)[contract]);
    const abi = ABIS[contract];
    const at = await this.fresh();
    const call = { account: account.address, address, abi, functionName, args, blockNumber: at };
    await this.behind(() => this.client.simulateContract(call), tryAgain);
    const fees = await this.client.estimateFeesPerGas({ chain });
    if (fees.maxFeePerGas > MAX_FEE_PER_GAS) throw new Refusal(`refusing to send ${functionName}: the network asks ${formatGwei(fees.maxFeePerGas)} gwei per gas, above the ${formatGwei(MAX_FEE_PER_GAS)} gwei cap; run the scenario again once fees fall`);
    let gas: bigint;
    try {
      gas = ((await this.behind(() => this.client.estimateContractGas(call), tryAgain)) * 6n) / 5n;
    } catch (e) {
      if (!/gas floor exceeds the gas limit/.test(String((e as Error).message))) throw e;
      gas = DIRECT_GAS_LIMIT;
    }
    const pending = await this.client.getTransactionCount({ address: account.address, blockTag: 'pending' });
    const nonce = Math.max(pending, this.nonces.get(account.address) ?? 0);
    const wallet = createWalletClient({ account, chain, transport: http(this.rpcUrl) });
    const hash = await wallet.writeContract({ address, abi, functionName, args, chain, gas, nonce, maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas });
    this.nonces.set(account.address, nonce + 1);
    await this.client.waitForTransactionReceipt({ hash });
    return this.transaction(hash);
  }

  async untilIdle(keys: Record<string, string>, o: { waitMs: number; gapMs: number } = { waitMs: 60_000, gapMs: 5000 }): Promise<void> {
    for (const end = Date.now() + o.waitMs; ; await new Promise((r) => setTimeout(r, o.gapMs))) {
      const busy: string[] = [];
      for (const [role, address] of Object.entries(keys)) {
        const [mined, pending] = await Promise.all([this.client.getTransactionCount({ address: getAddress(address), blockTag: 'latest' }), this.client.getTransactionCount({ address: getAddress(address), blockTag: 'pending' })]);
        if (pending > mined) busy.push(`the ${role} ${address} has ${pending - mined} transaction(s) pending (nonce ${mined} mined, ${pending} pending)`);
      }
      if (!busy.length) return;
      if (Date.now() >= end) throw new Refusal(`refusing to start: ${busy.join('; ')}, and still after ${Math.round(o.waitMs / 1000)} s; another run may be sending from the round's keys. Run again once it ends`);
    }
  }

  async trigger(key: Hex, fn: 'reclaim' | 'triggerFallback' | 'triggerDefault', terms: J, timeoutMs = 120_000): Promise<TxRecord> {
    for (const end = Date.now() + timeoutMs; ; await new Promise((r) => setTimeout(r, 3000))) {
      try {
        return await this.send(key, 'rules', fn, [termsTuple(terms)]);
      } catch (e) {
        if (!/TooEarly/.test(String((e as Error).message)) || Date.now() > end) throw e;
      }
    }
  }

  mint(key: Hex, to: string, amount: bigint): Promise<TxRecord> {
    return this.send(key, 'token', 'mint', [getAddress(to), amount]);
  }
}
