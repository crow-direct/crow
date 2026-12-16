import { randomBytes, randomInt } from 'node:crypto';
import { concat, createPublicClient, parseAbiItem, createWalletClient, decodeAbiParameters, encodeAbiParameters, encodeFunctionData, http, keccak256, parseAbi, parseEventLogs, stringToHex, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { entryPoint06Abi, entryPoint06Address, getUserOperationHash } from 'viem/account-abstraction';
import { chainGuard } from './guards.ts';
import { baseUnitsToUsd, BASE_UNITS_PER_CENT, usdToCents } from './money.ts';
import { PAYMENT_ABI, stageOf, type DealOnChain, type DealReads } from './deal-payment.ts';
import { startClockAfter, tick, type SignedPayment } from './deal-book.ts';
import { sellerLines, type SetupRequest } from './request.ts';
import { challengeOf, ownerBytes, verifyAssertion, wrapSignature, type Assertion } from './webauthn.ts';

export const COINBASE_WALLET_FACTORY: Address = '0x0BA5ED0c6AA8c49038F819E587E2633c4A9F428a';
export const PAYOUT_SINK: Address = '0x000000000000000000000000000000000000dEaD';

const WALLET_FACTORY_ABI = parseAbi([
  'function createAccount(bytes[] owners, uint256 nonce) payable returns (address)',
  'function getAddress(bytes[] owners, uint256 nonce) view returns (address)',
  'function implementation() view returns (address)',
]);
const ERC1967_IMPLEMENTATION_SLOT: Hex = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const WALLET_ABI = parseAbi([
  'struct Call { address target; uint256 value; bytes data; }',
  'function execute(address target, uint256 value, bytes data) payable',
  'function executeBatch(Call[] calls) payable',
  'function nextOwnerIndex() view returns (uint256)',
  'function ownerAtIndex(uint256 index) view returns (bytes)',
]);
const VAULT_FACTORY_ABI = parseAbi([
  'function create(address principal, address token, bytes32 salt) returns (address)',
  'function addressOf(address principal, address token, bytes32 salt) view returns (address)',
  'function isVault(address vault) view returns (bool)',
]);
const VAULT_ABI = parseAbi([
  'struct Caps { uint128 perSpend; uint128 perPeriod; uint128 lifetime; uint32 maxOpen; uint32 period; uint40 expiresAt; bool mayDelegate; address list; }',
  'function grant(uint256 parentId, address controller, Caps caps, bytes32 salt, bytes note) returns (uint256)',
  'function withdraw(address to, uint256 amount, bytes note)',
  'function grantOf(address controller) view returns (uint256)',
  'struct Grant { uint256 parent; address controller; bool paused; bool closed; Caps caps; uint128 inPeriod; uint128 spent; uint40 windowEnd; uint32 open; }',
  'function getGrant(uint256 id) view returns (Grant)',
  'function setCaps(uint256 id, Caps caps, bytes note)',
  'function setPaused(uint256 id, bool paused, bytes note)',
  'function close(uint256 id, bytes note)',
  'function principal() view returns (address)',
  'function pendingPrincipal() view returns (address)',
  'function setModule(address module, address payee, bytes note)',
  'function payeeOf(address module) view returns (address)',
  'struct Open { uint256 grant; uint128 amount; address module; }',
  'function getOpen(bytes32 commitment) view returns (Open)',
  'function signsFor(address who, uint256 id) view returns (bool)',
  'function parent() view returns (address)',
]);
const MODULE_ABI = parseAbi(['function payee() view returns (address)', 'function RULES() view returns (address)', 'function approvalOf(address vault, bytes32 commitment) view returns (bytes32 digest, address principal)']);
const RULES_ABI = parseAbi(['struct Deal { uint8 stage; uint8 attempt; uint40 t1; uint144 seedTag; uint8 reason; uint8 decider; }', 'function dealOf(bytes32 id) view returns (Deal)', 'function deliveryHashOf(bytes32 id) view returns (bytes32)', 'function returnedOf(bytes32 id, bytes32 deliveryHash) view returns (bool)']);

export class SentUnknown extends RangeError {}
export class Refused extends RangeError {}

const NODE_REFUSED = /underpriced|insufficient funds|intrinsic gas|exceeds (the )?(block )?gas limit|fee cap|max fee per gas less/i;
const NOT_ACCEPTED = 'Your passkey signature was not accepted. Nothing was sent.';

export interface SubmitSteps {
  signed?(): void;
  sending?(): void;
}
const ALLOW_LIST_ABI = parseAbi(['function set(address vault, uint256 grant, bytes32 counterparty, bool ok, bytes note)']);
const VAULT_CREATED = parseAbiItem('event VaultCreated(address indexed vault, address indexed principal, address indexed token, bytes32 salt)');
const LOG_SPAN = 49_000n;
const LOGS_AGAIN = 300n;
const TOKEN_ABI = parseAbi(['function balanceOf(address) view returns (uint256)']);

const CALL_GAS_FLOOR = 300_000n;
const CALL_GAS_FALLBACK = 1_500_000n;
const VERIFICATION_GAS = 1_200_000n;
const PRE_VERIFICATION_GAS = 100_000n;
const DAY = 86_400;
const ROOT = 1n;
const SETUP_CALL_GAS = 2_500_000n;
const SETUP_VERIFICATION_GAS = 2_500_000n;

export type Action =
  | { kind: 'grant'; perPurchase: string; perDay: string; total: string; days: string }
  | { kind: 'withdraw'; usd: string }
  | { kind: 'setup'; request: SetupRequest }
  | { kind: 'limits'; grant: bigint; perPurchase?: string; perDay?: string; total?: string; days?: string }
  | { kind: 'pause'; grant: bigint; paused: boolean; claim?: true }
  | { kind: 'budget'; agent: Address; rules?: Hex; from?: bigint; limits?: { perPurchase: string; perDay: string; total: string; days: string }; close: boolean; sellers: string[] }
  | { kind: 'sellers'; grant: bigint; add: string[]; remove: string[] }
  | { kind: 'deal-payment'; approval: Hex; display: string[]; baseUnits: bigint; payment: SignedPayment }
  | { kind: 'take-back'; vault: Address; deal: Hex; display: string[] };

type Call = { target: Address; value: bigint; data: Hex };

const counterpartyOf = (entry: string): Hex => {
  if (!entry.includes(',')) return entry as Hex;
  const [payout, adjudicator, fallback, appeal] = entry.split(',') as [Address, Address, Address, Address];
  return keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'address' }], [payout, adjudicator, fallback, appeal]));
};

export interface AgentVault {
  vault: Address;
  grant: string;
  balance: bigint;
  total: bigint;
  spent: bigint;
  perPurchase: bigint;
  perDay: bigint;
  expiresAt: number;
  paused: boolean;
  closed: boolean;
  paymentsOn: boolean;
}

export interface UserOp {
  sender: Address;
  nonce: bigint;
  initCode: Hex;
  callData: Hex;
  callGasLimit: bigint;
  verificationGasLimit: bigint;
  preVerificationGas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  paymasterAndData: Hex;
  signature: Hex;
}

export interface Pending {
  op: UserOp;
  vault: Address;
  action: Action;
  display: string[];
  agent?: Address;
  grantId?: bigint;
  baseUnits: bigint;
  expires: number;
  preparedAt?: number;
  ownerKey?: Hex;
}

export interface OwnerConfig {
  pendingOps?: { initial: Array<[Hex, Pending]>; save(hash: Hex, entry: Pending | null): void };
  rpcUrl: string;
  gasKey: Hex;
  vaultFactory: Address;
  token: Address;
  module?: Address;
  allowList?: Address;
  topUpWei: bigint;
  hourlyCapWei?: bigint;
  factoryFromBlock?: bigint;
  vaultIndex?: { initial: Address[]; save(vaults: Address[]): void; scanned?: number; saveScanned?(block: number): void };
  agentIndex?: { initial: Address[]; save(agents: Address[]): void };
  agentGasWei?: bigint;
  gasLog?: { initial: Record<string, number>; save(log: Record<string, number>): void };
}

export interface Prepared {
  hash: Hex;
  display: string[];
  account?: Address;
  vault?: Address;
}

export interface Submitted {
  tx: Hex;
  action: Action;
  baseUnits: bigint;
  vault: Address;
  agent?: Address;
  grantId?: bigint;
}

export interface Budget {
  total: bigint;
  spent: bigint;
  paused: boolean;
  closed: boolean;
}

export interface OwnerChain {
  register(publicKey: { x: bigint; y: bigint }): Promise<{ account: Address; vault: Address }>;
  walletOf(publicKey: { x: bigint; y: bigint }): Promise<Address>;
  prepare(account: Address, vault: Address, action: Action): Promise<Prepared>;
  setup(publicKey: { x: bigint; y: bigint }, request: SetupRequest): Promise<Prepared>;
  submit(hash: Hex, assertion: Assertion, on?: SubmitSteps): Promise<Submitted>;
  balance(vault: Address): Promise<bigint>;
  budget(vault: Address, grantId: bigint): Promise<Budget>;
  principalOf(vault: Address): Promise<Address>;
  claimable(vault: Address): Promise<boolean>;
  holdsBudget(vault: Address, agent: Address): Promise<boolean>;
  findForAgent(agent: Address): Promise<AgentVault[]>;
  gasForAgent(agent: Address): Promise<{ sent: bigint; balance: bigint }>;
  gasAllowed(agent: Address): boolean;
  allowGas(agent: Address): void;
  forget(hash: Hex): void;
  actionOf(hash: Hex): Action | undefined;
  stillGood(hash: Hex): Promise<boolean>;
  preparedAt(hash: Hex): number;
  open: DealReads['open'];
  deal(vault: Address, deal: Hex): Promise<DealOnChain>;
  signsFor(vault: Address, who: Address, grant: bigint): Promise<boolean>;
  rules(): Promise<{ chainId: number; rules: Address }>;
}

export interface WalletReads {
  nextOwnerIndex(account: Address): Promise<bigint>;
  ownerAtIndex(account: Address, index: bigint): Promise<Hex>;
  walletOf(owners: Hex[]): Promise<Address>;
}

export interface VaultReads extends WalletReads {
  principalOf(vault: Address): Promise<Address>;
  pendingPrincipalOf(vault: Address): Promise<Address>;
  rampVaultFor(principal: Address): Promise<Address>;
  implementationOf(account: Address): Promise<Hex | undefined>;
  walletImplementation(): Promise<Address>;
}

export async function claimableVault(vault: Address, read: VaultReads): Promise<boolean> {
  try {
    const principal = await read.principalOf(vault);
    if ((await read.rampVaultFor(principal)).toLowerCase() !== vault.toLowerCase()) return false;
    if (!/^0x0{40}$/i.test(await read.pendingPrincipalOf(vault))) return false;
    const slot = await read.implementationOf(principal);
    if (!slot || !/^0x[0-9a-fA-F]{1,64}$/.test(slot) || BigInt(slot) !== BigInt(await read.walletImplementation())) return false;
    return await soleOwnerOf(principal, read);
  } catch {
    return false;
  }
}

export async function soleOwnerOf(account: Address, read: WalletReads): Promise<boolean> {
  try {
    if ((await read.nextOwnerIndex(account)) !== 1n) return false;
    const key = await read.ownerAtIndex(account, 0n);
    if (!/^0x[0-9a-fA-F]{128}$/.test(key)) return false;
    return (await read.walletOf([key])).toLowerCase() === account.toLowerCase();
  } catch {
    return false;
  }
}

function caps(a: Extract<Action, { kind: 'grant' }>) {
  const units = (usd: string): bigint => usdToCents(usd) * BASE_UNITS_PER_CENT;
  if (!/^[1-9][0-9]{0,4}$/.test(a.days)) throw new RangeError('Enter how many days the budget lasts, such as 90.');
  const days = Number(a.days);
  return {
    perSpend: units(a.perPurchase),
    perPeriod: units(a.perDay),
    lifetime: units(a.total),
    maxOpen: 10,
    period: DAY,
    expiresAt: Math.floor(Date.now() / 1000) + days * DAY,
    mayDelegate: false,
    list: '0x0000000000000000000000000000000000000000' as Address,
  };
}

export async function connectOwner(cfg: OwnerConfig): Promise<OwnerChain> {
  const transport = http(cfg.rpcUrl);
  const reader = createPublicClient({ transport });
  const chainId = await reader.getChainId();
  chainGuard(chainId);
  for (const [name, address] of [['Coinbase Smart Wallet factory', COINBASE_WALLET_FACTORY], ['EntryPoint v0.6', entryPoint06Address]] as const) {
    const code = await reader.getCode({ address });
    if (!code || code === '0x') throw new Error(`refusing to start: no ${name} at ${address} on chain ${chainId}`);
  }
  const relayer = privateKeyToAccount(cfg.gasKey);
  const writer = createWalletClient({ account: relayer, transport });
  const pending = new Map<Hex, Pending>(cfg.pendingOps?.initial ?? []);
  startClockAfter([...pending.values()].map((p) => p.preparedAt ?? 0));
  const keep = (hash: Hex, entry: Pending | null): void => {
    if (entry) pending.set(hash, entry);
    else pending.delete(hash);
    cfg.pendingOps?.save(hash, entry);
  };
  const known = { vaults: new Set<Address>(cfg.vaultIndex?.initial ?? []), scanned: BigInt(Math.max(cfg.vaultIndex?.scanned ?? -1, Number(cfg.factoryFromBlock ?? 0n) - 1)) };

  const agents = new Set<string>((cfg.agentIndex?.initial ?? []).map((a) => a.toLowerCase()));
  const lastGas = new Map<string, number>(Object.entries(cfg.gasLog?.initial ?? {}));
  const AGENT_GAS = cfg.agentGasWei ?? 6_000_000_000_000_000n;

  const remember = (vault: Address): void => {
    if (known.vaults.has(vault)) return;
    known.vaults.add(vault);
    cfg.vaultIndex?.save([...known.vaults]);
  };

  const vaultsFromFactory = async (): Promise<Address[]> => {
    const before = known.scanned;
    const head = await reader.getBlockNumber().catch(() => known.scanned);
    const first = BigInt(cfg.factoryFromBlock ?? 0n);
    const again = known.scanned + 1n - LOGS_AGAIN;
    for (let from = again > first ? again : first; from <= head; from += LOG_SPAN) {
      const to = from + LOG_SPAN - 1n > head ? head : from + LOG_SPAN - 1n;
      let logs;
      try {
        logs = await reader.getLogs({ address: cfg.vaultFactory, event: VAULT_CREATED, fromBlock: from, toBlock: to });
      } catch {
        break;
      }
      for (const l of logs) if (l.args.vault && l.args.token?.toLowerCase() === cfg.token.toLowerCase()) remember(l.args.vault);
      if (to > known.scanned) known.scanned = to;
    }
    if (known.scanned > before) cfg.vaultIndex?.saveScanned?.(Number(known.scanned));
    return [...known.vaults];
  };

  const outflow: Array<{ at: number; wei: bigint }> = [];
  const HOURLY_CAP = cfg.hourlyCapWei ?? 30_000_000_000_000_000n;
  const backFunded: Array<{ at: number; account: Address }> = [];
  const send = async (to: Address, data: Hex, value = 0n, capped = true): Promise<Hex> => {
    if (value > 0n && capped) {
      const now = Date.now();
      while (outflow.length && now - outflow[0]!.at > 3_600_000) outflow.shift();
      const used = outflow.reduce((sum, o) => sum + o.wei, 0n);
      if (used + value > HOURLY_CAP) throw new RangeError("Crow's test service has reached its hourly limit for test gas. Nothing was approved, moved or charged. Please try again in an hour.");
      outflow.push({ at: now, wei: value });
    }
    const hash = await writer.sendTransaction({ to, data, value, chain: null });
    const receipt = await reader.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') throw new Error(`transaction reverted: ${hash}`);
    return hash;
  };

  const visible = async (address: Address): Promise<void> => {
    for (let i = 0; i < 30; i++) {
      if ((await reader.getCode({ address })) !== undefined) return;
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(`${address} is still not visible on the network after 60 s; try again shortly`);
  };

  const ensureFunded = async (account: Address, need: bigint, takingBack = false): Promise<void> => {
    const have = await reader.getBalance({ address: account });
    if (have >= need) return;
    const hourAgo = Date.now() - 3_600_000;
    while (backFunded.length && backFunded[0]!.at < hourAgo) backFunded.shift();
    const free = takingBack && backFunded.length < 60 && backFunded.filter((f) => f.account === account).length < 3;
    if (free) backFunded.push({ at: Date.now(), account });
    await send(account, '0x', need - have, !free);
  };

  const passkeyOf = (account: Address): Promise<Hex | undefined> =>
    reader.readContract({ address: account, abi: WALLET_ABI, functionName: 'ownerAtIndex', args: [0n] }).then((k) => (k.length === 130 ? k : undefined), () => undefined);
  const signedBy = (key: Hex, assertion: Assertion, hash: Hex): Promise<boolean> => {
    const [x, y] = decodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], key);
    return verifyAssertion({ x, y }, assertion, challengeOf(hash), null);
  };

  const opFees = async () => {
    const fees = await reader.estimateFeesPerGas();
    return { maxFeePerGas: fees.maxFeePerGas * 2n, maxPriorityFeePerGas: fees.maxPriorityFeePerGas * 2n };
  };

  const hold = (asked: UserOp, entry: Omit<Pending, 'op' | 'expires'>): Hex => {
    const back = entry.action.kind === 'take-back';
    let op = back || entry.action.kind === 'deal-payment' ? { ...asked, callGasLimit: asked.callGasLimit + BigInt(randomInt(50_000)) } : asked;
    const hashOf = () => getUserOperationHash({ chainId, entryPointAddress: entryPoint06Address, entryPointVersion: '0.6', userOperation: op });
    while (op !== asked && pending.has(hashOf())) op = { ...op, callGasLimit: op.callGasLimit + 1n };
    const hash = hashOf();
    const now = Date.now();
    for (const [h, e] of pending) if (e.expires < now) keep(h, null);
    if (pending.size >= 5_000 && !back) throw new RangeError("Crow's test service is busy. Nothing was approved, moved or charged. Please try again in a few minutes.");
    keep(hash, { ...entry, op, expires: now + 15 * 60_000, preparedAt: tick() });
    return hash;
  };

  const paymentsCall = async (vault: Address, exists: boolean): Promise<{ target: Address; value: bigint; data: Hex } | undefined> => {
    if (!cfg.module) return undefined;
    const payee = await reader.readContract({ address: cfg.module, abi: MODULE_ABI, functionName: 'payee' });
    if (exists && (await reader.readContract({ address: vault, abi: VAULT_ABI, functionName: 'payeeOf', args: [cfg.module] })).toLowerCase() === payee.toLowerCase()) return undefined;
    return { target: vault, value: 0n, data: encodeFunctionData({ abi: VAULT_ABI, functionName: 'setModule', args: [cfg.module, payee, '0x'] }) };
  };
  const PAYMENTS_LINE = 'Let the vault pay for Crow purchases, only within the budgets you approve';

  return {
    async setup(publicKey, request) {
      const owners = [ownerBytes(publicKey)];
      const account = await reader.readContract({ address: COINBASE_WALLET_FACTORY, abi: WALLET_FACTORY_ABI, functionName: 'getAddress', args: [owners, 0n] });
      const deployed = (await reader.getCode({ address: account })) !== undefined;
      const salt = keccak256(account);
      const vault = await reader.readContract({ address: cfg.vaultFactory, abi: VAULT_FACTORY_ABI, functionName: 'addressOf', args: [account, cfg.token, salt] });
      const vaultExists = (await reader.getCode({ address: vault })) !== undefined;
      const c = caps({ kind: 'grant', perPurchase: request.perPurchase, perDay: request.perDay, total: request.total, days: request.days });
      const agent = request.agent;
      const grantSalt = (request.rules ?? `0x${randomBytes(32).toString('hex')}`) as Hex;
      if (request.sellers && !cfg.allowList) throw new RangeError('This server has no seller list, so it cannot limit sellers.');
      if (request.sellers) c.list = cfg.allowList!;
      const setupGrantId = BigInt(keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'address' }, { type: 'bytes32' }], [ROOT, agent, grantSalt])));
      const calls: Array<{ target: Address; value: bigint; data: Hex }> = [];
      if (!vaultExists) calls.push({ target: cfg.vaultFactory, value: 0n, data: encodeFunctionData({ abi: VAULT_FACTORY_ABI, functionName: 'create', args: [account, cfg.token, salt] }) });
      const payments = await paymentsCall(vault, vaultExists);
      if (payments) calls.push(payments);
      calls.push({ target: vault, value: 0n, data: encodeFunctionData({ abi: VAULT_ABI, functionName: 'grant', args: [ROOT, agent, c, grantSalt, '0x'] }) });
      for (const [payout, adjudicator, fallback, appeal] of request.sellers ?? []) {
        const counterparty = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'address' }], [payout, adjudicator, fallback, appeal]));
        calls.push({ target: cfg.allowList!, value: 0n, data: encodeFunctionData({ abi: ALLOW_LIST_ABI, functionName: 'set', args: [vault, setupGrantId, counterparty, true, '0x'] }) });
      }
      const op: UserOp = {
        sender: account,
        nonce: await reader.readContract({ address: entryPoint06Address, abi: entryPoint06Abi, functionName: 'getNonce', args: [account, 0n] }),
        initCode: deployed ? '0x' : concat([COINBASE_WALLET_FACTORY, encodeFunctionData({ abi: WALLET_FACTORY_ABI, functionName: 'createAccount', args: [owners, 0n] })]),
        callData: encodeFunctionData({ abi: WALLET_ABI, functionName: 'executeBatch', args: [calls] }),
        callGasLimit: SETUP_CALL_GAS + 80_000n * BigInt(request.sellers?.length ?? 0),
        verificationGasLimit: deployed ? VERIFICATION_GAS : SETUP_VERIFICATION_GAS,
        preVerificationGas: PRE_VERIFICATION_GAS,
        ...(await opFees()),
        paymasterAndData: '0x',
        signature: '0x',
      };
      const grantId = BigInt(keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'address' }, { type: 'bytes32' }], [ROOT, agent, grantSalt])));
      const display = [
        `Create a Crow Vault${request.org ? ` for ${request.org}` : ''} named "${request.vaultName}", controlled only by this passkey`,
        `Give the budget to ${request.agentName || 'your agent'}, key ${agent.slice(0, 6)}…${agent.slice(-4)}`,
        `Let ${request.agentName || 'your agent'} spend up to ${baseUnitsToUsd(c.perSpend)} per purchase and ${baseUnitsToUsd(c.perPeriod)} per day`,
        `Total budget ${baseUnitsToUsd(c.lifetime)}, ending ${new Date(c.expiresAt * 1000).toUTCString().slice(5, 16)}`,
        ...(request.sellers ? [`Only pay ${request.sellers.length === 1 ? 'one approved seller' : `${request.sellers.length} approved sellers`}:`, ...request.sellers.flatMap((x) => sellerLines(x.join(',')))] : []),
        ...(request.rules ? [`Tie the budget to the agent's rules file (${request.rules.slice(0, 10)}…)`] : []),
        ...(payments ? [PAYMENTS_LINE] : []),
      ];
      const entry: Omit<Pending, 'op' | 'expires'> = { vault, action: { kind: 'setup', request }, display, agent, grantId, baseUnits: c.lifetime };
      return { hash: hold(op, entry), display, account, vault };
    },

    async budget(vault, grantId) {
      const g = await reader.readContract({ address: vault, abi: VAULT_ABI, functionName: 'getGrant', args: [grantId] });
      return { total: g.caps.lifetime, spent: g.spent, paused: g.paused, closed: g.closed };
    },

    async walletOf(publicKey) {
      return reader.readContract({ address: COINBASE_WALLET_FACTORY, abi: WALLET_FACTORY_ABI, functionName: 'getAddress', args: [[ownerBytes(publicKey)], 0n] });
    },

    async register(publicKey) {
      const owners = [ownerBytes(publicKey)];
      const account = await reader.readContract({ address: COINBASE_WALLET_FACTORY, abi: WALLET_FACTORY_ABI, functionName: 'getAddress', args: [owners, 0n] });
      if ((await reader.getCode({ address: account })) === undefined) {
        await send(COINBASE_WALLET_FACTORY, encodeFunctionData({ abi: WALLET_FACTORY_ABI, functionName: 'createAccount', args: [owners, 0n] }));
        await visible(account);
      }
      const salt = keccak256(account);
      const vault = await reader.readContract({ address: cfg.vaultFactory, abi: VAULT_FACTORY_ABI, functionName: 'addressOf', args: [account, cfg.token, salt] });
      if ((await reader.getCode({ address: vault })) === undefined) {
        await send(cfg.vaultFactory, encodeFunctionData({ abi: VAULT_FACTORY_ABI, functionName: 'create', args: [account, cfg.token, salt] }));
        await visible(vault);
      }
      return { account, vault };
    },

    async prepare(account, vault, action) {
      let inner: Hex = '0x';
      let extra: Call[] | undefined;
      let display: string[];
      let agent: Address | undefined;
      let baseUnits = 0n;
      if (action.kind === 'grant') {
        const c = caps(action);
        agent = privateKeyToAccount(generatePrivateKey()).address;
        await visible(vault);
        const root = await reader.readContract({ address: vault, abi: VAULT_ABI, functionName: 'grantOf', args: [account] });
        inner = encodeFunctionData({ abi: VAULT_ABI, functionName: 'grant', args: [root, agent, c, `0x${randomBytes(32).toString('hex')}`, '0x'] });
        baseUnits = c.lifetime;
        display = [
          `Let Procurement agent (${agent.slice(0, 6)}…${agent.slice(-4)}) spend from your vault`,
          `Most per purchase: ${baseUnitsToUsd(c.perSpend)}`,
          `Most per day: ${baseUnitsToUsd(c.perPeriod)}`,
          `Total budget: ${baseUnitsToUsd(c.lifetime)}`,
          `Ends: ${new Date(c.expiresAt * 1000).toUTCString().slice(5, 16)}`,
        ];
      } else if (action.kind === 'withdraw') {
        baseUnits = usdToCents(action.usd) * BASE_UNITS_PER_CENT;
        const have = await reader.readContract({ address: cfg.token, abi: TOKEN_ABI, functionName: 'balanceOf', args: [vault] });
        if (baseUnits > have) throw new RangeError(`Only ${baseUnitsToUsd(have)} is in the vault.`);
        inner = encodeFunctionData({ abi: VAULT_ABI, functionName: 'withdraw', args: [PAYOUT_SINK, baseUnits, '0x'] });
        display = [`Withdraw ${baseUnitsToUsd(baseUnits)} from your vault to your bank (Stripe test refund)`];
      } else if (action.kind === 'limits') {
        const g = await reader.readContract({ address: vault, abi: VAULT_ABI, functionName: 'getGrant', args: [action.grant] });
        if (g.controller === '0x0000000000000000000000000000000000000000' || g.parent === 0n) throw new RangeError('That budget does not exist in this vault.');
        const units = (usd: string | undefined, current: bigint): bigint => (usd === undefined ? current : usdToCents(usd) * BASE_UNITS_PER_CENT);
        if (action.days !== undefined && !/^[1-9][0-9]{0,4}$/.test(action.days)) throw new RangeError('days must be a whole number, such as 90.');
        const next = {
          ...g.caps,
          perSpend: units(action.perPurchase, g.caps.perSpend),
          perPeriod: units(action.perDay, g.caps.perPeriod),
          lifetime: units(action.total, g.caps.lifetime),
          expiresAt: action.days === undefined ? g.caps.expiresAt : Math.floor(Date.now() / 1000) + Number(action.days) * DAY,
        };
        inner = encodeFunctionData({ abi: VAULT_ABI, functionName: 'setCaps', args: [action.grant, next, '0x'] });
        const row = (label: string, a: bigint, b: bigint) => `${label}: ${baseUnitsToUsd(a)}${a === b ? ' (unchanged)' : ` → ${baseUnitsToUsd(b)}`}`;
        display = [
          `Change the budget of agent ${g.controller.slice(0, 6)}…${g.controller.slice(-4)}`,
          row('Most per purchase', g.caps.perSpend, next.perSpend),
          row('Most per day', g.caps.perPeriod, next.perPeriod),
          row('Total budget', g.caps.lifetime, next.lifetime),
          `Ends: ${new Date(Number(next.expiresAt) * 1000).toUTCString().slice(5, 16)}`,
        ];
      } else if (action.kind === 'pause') {
        const g = await reader.readContract({ address: vault, abi: VAULT_ABI, functionName: 'getGrant', args: [action.grant] });
        if (g.controller === '0x0000000000000000000000000000000000000000' || g.parent === 0n) throw new RangeError('That budget does not exist in this vault.');
        agent = g.controller;
        inner = encodeFunctionData({ abi: VAULT_ABI, functionName: 'setPaused', args: [action.grant, action.paused, action.claim ? stringToHex('Crow claim') : '0x'] });
        display = action.claim
          ? [`This vault is yours: agent ${g.controller.slice(0, 6)}…${g.controller.slice(-4)} may buy from it, within its current limits.`]
          : [action.paused ? `Pause spending by agent ${g.controller.slice(0, 6)}…${g.controller.slice(-4)}. It can't buy anything until you resume it.` : `Resume spending by agent ${g.controller.slice(0, 6)}…${g.controller.slice(-4)}, within its current limits.`];
      } else if (action.kind === 'budget') {
        const root = await reader.readContract({ address: vault, abi: VAULT_ABI, functionName: 'grantOf', args: [account] });
        if (root === 0n) throw new RangeError('This passkey does not control that vault.');
        if ((await reader.readContract({ address: vault, abi: VAULT_ABI, functionName: 'grantOf', args: [action.agent] })) !== 0n) throw new RangeError('That agent key already holds a budget in this vault. A new budget needs a new key.');
        let c;
        let oldLine = '';
        if (action.from !== undefined) {
          const g = await reader.readContract({ address: vault, abi: VAULT_ABI, functionName: 'getGrant', args: [action.from] });
          if (g.controller === '0x0000000000000000000000000000000000000000' || g.parent === 0n) throw new RangeError('The old budget does not exist in this vault.');
          c = { ...g.caps };
          oldLine = `Same limits as the budget of agent ${g.controller.slice(0, 6)}…${g.controller.slice(-4)}: up to ${baseUnitsToUsd(c.perSpend)} per purchase, ${baseUnitsToUsd(c.perPeriod)} per day, ${baseUnitsToUsd(c.lifetime)} in total, ${c.maxOpen} purchases open at once, ending ${Number(c.expiresAt) === 0 ? 'never' : new Date(Number(c.expiresAt) * 1000).toUTCString().slice(5, 16)}`;
          if (!/^0x0{40}$/i.test(c.list) && action.sellers.length === 0) throw new RangeError("The old budget pays only approved sellers, and the list does not carry over: name them again with seller=….");
        } else if (action.limits) {
          c = caps({ kind: 'grant', ...action.limits });
        } else {
          throw new RangeError('The new budget needs limits: copy them from the old budget or give them.');
        }
        if (action.sellers.length > 0) {
          if (!cfg.allowList) throw new RangeError('This server has no seller list, so it cannot limit sellers.');
          c.list = cfg.allowList;
        }
        const salt = (action.rules ?? `0x${randomBytes(32).toString('hex')}`) as Hex;
        const newId = BigInt(keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'address' }, { type: 'bytes32' }], [root, action.agent, salt])));
        agent = action.agent;
        baseUnits = c.lifetime;
        extra = [{ target: vault, value: 0n, data: encodeFunctionData({ abi: VAULT_ABI, functionName: 'grant', args: [root, action.agent, c, salt, '0x'] }) }];
        for (const e of action.sellers) extra.push({ target: cfg.allowList!, value: 0n, data: encodeFunctionData({ abi: ALLOW_LIST_ABI, functionName: 'set', args: [vault, newId, counterpartyOf(e), true, '0x'] }) });
        if (action.close) extra.push({ target: vault, value: 0n, data: encodeFunctionData({ abi: VAULT_ABI, functionName: 'close', args: [action.from!, '0x'] }) });
        display = [
          `Give a new budget to agent ${action.agent.slice(0, 6)}…${action.agent.slice(-4)}`,
          oldLine || `Up to ${baseUnitsToUsd(c.perSpend)} per purchase, ${baseUnitsToUsd(c.perPeriod)} per day, ${baseUnitsToUsd(c.lifetime)} in total, ending ${new Date(Number(c.expiresAt) * 1000).toUTCString().slice(5, 16)}`,
          ...(action.sellers.length ? [`Only pay ${action.sellers.length === 1 ? 'one approved seller' : `${action.sellers.length} approved sellers`}:`, ...action.sellers.flatMap((e) => sellerLines(e))] : []),
          ...(action.rules ? [`Tie the budget to the agent's rules file (${action.rules.slice(0, 10)}…)`] : []),
          ...(action.close ? ["Close the old budget for good: its key can't buy anything again"] : []),
        ];
      } else if (action.kind === 'sellers') {
        if (!cfg.allowList) throw new RangeError('This server has no seller list, so it cannot limit sellers.');
        const g = await reader.readContract({ address: vault, abi: VAULT_ABI, functionName: 'getGrant', args: [action.grant] });
        if (g.controller === '0x0000000000000000000000000000000000000000' || g.parent === 0n) throw new RangeError('That budget does not exist in this vault.');
        extra = [];
        display = [];
        if (g.caps.list.toLowerCase() !== cfg.allowList.toLowerCase()) {
          if (action.add.length === 0) throw new RangeError('That budget has no approved-seller list to remove sellers from.');
          extra.push({ target: vault, value: 0n, data: encodeFunctionData({ abi: VAULT_ABI, functionName: 'setCaps', args: [action.grant, { ...g.caps, list: cfg.allowList }, '0x'] }) });
          display.push('From now on, the agent can pay only approved sellers');
        }
        for (const e of action.add) extra.push({ target: cfg.allowList, value: 0n, data: encodeFunctionData({ abi: ALLOW_LIST_ABI, functionName: 'set', args: [vault, action.grant, counterpartyOf(e), true, '0x'] }) });
        for (const e of action.remove) extra.push({ target: cfg.allowList, value: 0n, data: encodeFunctionData({ abi: ALLOW_LIST_ABI, functionName: 'set', args: [vault, action.grant, counterpartyOf(e), false, '0x'] }) });
        if (action.add.length) display.push(`Let agent ${g.controller.slice(0, 6)}…${g.controller.slice(-4)} pay ${action.add.length === 1 ? 'a new seller' : `${action.add.length} new sellers`}:`, ...action.add.flatMap((e) => sellerLines(e)));
        if (action.remove.length) display.push(`Stop agent ${g.controller.slice(0, 6)}…${g.controller.slice(-4)} paying ${action.remove.length === 1 ? 'a seller' : `${action.remove.length} sellers`}:`, ...action.remove.flatMap((e) => sellerLines(e)));
      } else if (action.kind === 'deal-payment') {
        if (!cfg.module) throw new RangeError('This server has no payment module, so it cannot approve this.');
        extra = [{ target: cfg.module, value: 0n, data: action.approval }];
        baseUnits = action.baseUnits;
        display = action.display;
      } else if (action.kind === 'take-back') {
        if (!cfg.module) throw new RangeError('This server has no payment module, so it cannot approve this.');
        extra = [{ target: cfg.module, value: 0n, data: encodeFunctionData({ abi: PAYMENT_ABI, functionName: 'withdrawApproval', args: [action.deal, vault] }) }];
        display = action.display;
      } else {
        throw new RangeError('Setup goes through its own request.');
      }
      const payments = action.kind === 'withdraw' || action.kind === 'deal-payment' || action.kind === 'take-back' ? undefined : await paymentsCall(vault, true);
      if (payments) display.push(PAYMENTS_LINE);
      const calls: Call[] = [...(payments ? [payments] : []), ...(extra ?? [{ target: vault, value: 0n, data: inner }])];
      const callData = calls.length > 1
        ? encodeFunctionData({ abi: WALLET_ABI, functionName: 'executeBatch', args: [calls] })
        : encodeFunctionData({ abi: WALLET_ABI, functionName: 'execute', args: [calls[0]!.target, 0n, calls[0]!.data] });
      let callGasLimit = CALL_GAS_FALLBACK;
      try {
        const measured = await reader.estimateGas({ account: entryPoint06Address, to: account, data: callData });
        callGasLimit = (measured * 13n) / 10n + 50_000n;
      } catch {
        throw new RangeError('The vault would refuse this change as it stands. Nothing was sent.');
      }
      if (callGasLimit < CALL_GAS_FLOOR) callGasLimit = CALL_GAS_FLOOR;
      const op: UserOp = {
        sender: account,
        nonce: await reader.readContract({ address: entryPoint06Address, abi: entryPoint06Abi, functionName: 'getNonce', args: [account, 0n] }),
        initCode: '0x',
        callData,
        callGasLimit,
        verificationGasLimit: VERIFICATION_GAS,
        preVerificationGas: PRE_VERIFICATION_GAS,
        ...(await opFees()),
        paymasterAndData: '0x',
        signature: '0x',
      };
      const entry: Omit<Pending, 'op' | 'expires'> = { vault, action, display, baseUnits };
      if (agent) entry.agent = agent;
      if (action.kind === 'deal-payment' || action.kind === 'take-back') {
        const key = await passkeyOf(account);
        if (!key) throw new RangeError("Crow cannot read your vault's passkey at the moment. Nothing was sent. Try again in a minute.");
        entry.ownerKey = key;
      }
      return { hash: hold(op, entry), display };
    },

    async submit(hash, assertion, on = {}) {
      const p = pending.get(hash);
      if (!p) throw new RangeError('This approval is unknown or already used.');
      if (Date.now() > p.expires) {
        keep(hash, null);
        throw new RangeError('This approval expired. Start again.');
      }
      const op = { ...p.op, signature: wrapSignature(assertion, hash) };
      const need = (op.callGasLimit + op.verificationGasLimit + op.preVerificationGas) * op.maxFeePerGas;
      if (p.ownerKey && !(await signedBy(p.ownerKey, assertion, hash))) throw new RangeError(NOT_ACCEPTED);
      const key = await passkeyOf(op.sender);
      if (key && !(await signedBy(key, assertion, hash))) throw new RangeError(NOT_ACCEPTED);
      if (p.action.kind === 'deal-payment' || p.action.kind === 'take-back') {
        const holder = await reader.readContract({ address: p.vault, abi: VAULT_ABI, functionName: 'principal' }).catch(() => op.sender);
        if (holder.toLowerCase() !== op.sender.toLowerCase()) throw new RangeError('This vault has a new owner, so this passkey can no longer decide for it. Nothing was sent.');
      }
      on.signed?.();
      try {
        await reader.simulateContract({ account: relayer, address: entryPoint06Address, abi: entryPoint06Abi, functionName: 'handleOps', args: [[op], relayer.address], stateOverride: [{ address: op.sender, balance: need * 4n + 10n ** 18n }] });
      } catch {
        throw new RangeError(NOT_ACCEPTED);
      }
      if (pending.get(hash) !== p) throw new RangeError('This approval is unknown or already used.');
      keep(hash, null);
      await ensureFunded(op.sender, need, p.action.kind === 'take-back');
      const gas = ((op.callGasLimit + op.verificationGasLimit * 2n + op.preVerificationGas) * 11n) / 10n + 300_000n;
      const data = encodeFunctionData({ abi: entryPoint06Abi, functionName: 'handleOps', args: [[op], relayer.address] });
      const request = await writer.prepareTransactionRequest({ to: entryPoint06Address, data, gas, chain: null });
      const raw = await relayer.signTransaction({ ...request, chainId, type: 'eip1559' } as Parameters<typeof relayer.signTransaction>[0]);
      const tx = keccak256(raw);
      on.sending?.();
      const answered = await writer.sendRawTransaction({ serializedTransaction: raw }).then(() => true, (e: unknown) => {
        if (NODE_REFUSED.test(e instanceof Error ? e.message : String(e))) throw new Refused('The network refused this. Nothing was approved. Try again in a minute.');
        return false;
      });
      const receipt = await reader.waitForTransactionReceipt({ hash: tx, ...(answered ? {} : { timeout: 15_000 }) }).catch(() => { throw new SentUnknown('This was sent, and Crow cannot see yet whether it went through. Do not assume that nothing happened. Check your vault again in a minute, before you approve anything else.'); });
      const event = parseEventLogs({ abi: entryPoint06Abi, logs: receipt.logs, eventName: 'UserOperationEvent' }).find((l) => l.args.userOpHash === hash);
      if (receipt.status !== 'success' || event?.args.success === false) throw new Refused('The network refused this. Nothing was changed. Open the link again, or ask your agent for a new one.');
      if (!event) throw new SentUnknown('This was sent, and Crow cannot see yet whether it went through. Do not assume that nothing happened. Check your vault again in a minute, before you approve anything else.');
      remember(p.vault);
      const out: Submitted = { tx, action: p.action, baseUnits: p.baseUnits, vault: p.vault };
      if (p.agent) out.agent = p.agent;
      if (p.grantId !== undefined) out.grantId = p.grantId;
      return out;
    },

    balance: (vault) => reader.readContract({ address: cfg.token, abi: TOKEN_ABI, functionName: 'balanceOf', args: [vault] }),

    principalOf: (vault) => reader.readContract({ address: vault, abi: VAULT_ABI, functionName: 'principal' }),

    claimable: (vault) => claimableVault(vault, {
      principalOf: (v) => reader.readContract({ address: v, abi: VAULT_ABI, functionName: 'principal' }),
      pendingPrincipalOf: (v) => reader.readContract({ address: v, abi: VAULT_ABI, functionName: 'pendingPrincipal' }),
      rampVaultFor: (p) => reader.readContract({ address: cfg.vaultFactory, abi: VAULT_FACTORY_ABI, functionName: 'addressOf', args: [p, cfg.token, keccak256(p)] }),
      implementationOf: (a) => reader.getStorageAt({ address: a, slot: ERC1967_IMPLEMENTATION_SLOT }),
      walletImplementation: () => reader.readContract({ address: COINBASE_WALLET_FACTORY, abi: WALLET_FACTORY_ABI, functionName: 'implementation' }),
      nextOwnerIndex: (a) => reader.readContract({ address: a, abi: WALLET_ABI, functionName: 'nextOwnerIndex' }),
      ownerAtIndex: (a, i) => reader.readContract({ address: a, abi: WALLET_ABI, functionName: 'ownerAtIndex', args: [i] }),
      walletOf: (owners) => reader.readContract({ address: COINBASE_WALLET_FACTORY, abi: WALLET_FACTORY_ABI, functionName: 'getAddress', args: [owners, 0n] }),
    }),

    async holdsBudget(vault, agent) {
      if (!(await reader.readContract({ address: cfg.vaultFactory, abi: VAULT_FACTORY_ABI, functionName: 'isVault', args: [vault] }).catch(() => false))) return false;
      const id = await reader.readContract({ address: vault, abi: VAULT_ABI, functionName: 'grantOf', args: [agent] }).catch(() => 0n);
      return id !== 0n && id !== ROOT;
    },

    async findForAgent(agent) {
      const out: AgentVault[] = [];
      for (const vault of await vaultsFromFactory()) {
        const id = await reader.readContract({ address: vault, abi: VAULT_ABI, functionName: 'grantOf', args: [agent] });
        if (id === 0n || id === ROOT) continue;
        const g = await reader.readContract({ address: vault, abi: VAULT_ABI, functionName: 'getGrant', args: [id] });
        out.push({
          vault,
          grant: id.toString(),
          balance: await reader.readContract({ address: cfg.token, abi: TOKEN_ABI, functionName: 'balanceOf', args: [vault] }),
          total: g.caps.lifetime,
          spent: g.spent,
          perPurchase: g.caps.perSpend,
          perDay: g.caps.perPeriod,
          expiresAt: Number(g.caps.expiresAt),
          paused: g.paused,
          closed: g.closed,
          paymentsOn: await paymentsCall(vault, true).then((c) => c === undefined).catch(() => false),
        });
      }
      return out;
    },

    actionOf: (hash) => pending.get(hash)?.action,

    async stillGood(hash) {
      const p = pending.get(hash);
      if (!p || p.expires - Date.now() < 5 * 60_000) return false;
      const [nonce, holder] = await Promise.all([
        reader.readContract({ address: entryPoint06Address, abi: entryPoint06Abi, functionName: 'getNonce', args: [p.op.sender, 0n] }),
        reader.readContract({ address: p.vault, abi: VAULT_ABI, functionName: 'principal' }),
      ]);
      return nonce === p.op.nonce && holder.toLowerCase() === p.op.sender.toLowerCase() && pending.has(hash);
    },

    preparedAt: (hash) => pending.get(hash)?.preparedAt ?? 0,

    async open(vault, deal) {
      if (!(await reader.readContract({ address: cfg.vaultFactory, abi: VAULT_FACTORY_ABI, functionName: 'isVault', args: [vault] }).catch(() => false))) throw new RangeError('That address is not a Crow Vault on the test network.');
      const [open, parent, payee] = await Promise.all([
        reader.readContract({ address: vault, abi: VAULT_ABI, functionName: 'getOpen', args: [deal] }), reader.readContract({ address: vault, abi: VAULT_ABI, functionName: 'parent' }),
        reader.readContract({ address: vault, abi: VAULT_ABI, functionName: 'payeeOf', args: [cfg.module!] }),
      ]);
      return { ...open, top: /^0x0{40}$/i.test(parent), paymentsOn: !/^0x0{40}$/i.test(payee) };
    },

    async deal(vault, deal) {
      const rules = await reader.readContract({ address: cfg.module!, abi: MODULE_ABI, functionName: 'RULES' });
      const [d, deliveryHash, [digest, principal], owner] = await Promise.all([
        reader.readContract({ address: rules, abi: RULES_ABI, functionName: 'dealOf', args: [deal] }),
        reader.readContract({ address: rules, abi: RULES_ABI, functionName: 'deliveryHashOf', args: [deal] }),
        reader.readContract({ address: cfg.module!, abi: MODULE_ABI, functionName: 'approvalOf', args: [vault, deal] }),
        reader.readContract({ address: vault, abi: VAULT_ABI, functionName: 'principal' }),
      ]);
      const sentBack = d.stage === 1 && !/^0x0{64}$/.test(deliveryHash) && (await reader.readContract({ address: rules, abi: RULES_ABI, functionName: 'returnedOf', args: [deal, deliveryHash] }));
      return { sentBack, stage: stageOf(d.stage), attempt: d.attempt, t1: Number(d.t1), decider: d.decider, deliveryHash, approval: principal.toLowerCase() === owner.toLowerCase() ? digest : (`0x${'00'.repeat(32)}` as Hex) };
    },

    signsFor: (vault, who, grant) => reader.readContract({ address: vault, abi: VAULT_ABI, functionName: 'signsFor', args: [who, grant] }),

    async rules() {
      if (!cfg.module) throw new RangeError('This server has no payment module.');
      return { chainId, rules: await reader.readContract({ address: cfg.module, abi: MODULE_ABI, functionName: 'RULES' }) };
    },

    gasAllowed: (agent) => agents.has(agent.toLowerCase()),

    allowGas(agent) {
      if (agents.has(agent.toLowerCase())) return;
      agents.add(agent.toLowerCase());
      cfg.agentIndex?.save([...agents] as Address[]);
    },

    forget(hash) {
      keep(hash, null);
    },

    async gasForAgent(agent) {
      const key = agent.toLowerCase();
      const balance = await reader.getBalance({ address: agent });
      if (!agents.has(key)) throw new RangeError('Test gas goes only to agents whose vault received a test deposit, or whose budget was approved through a sentence code.');
      if (balance * 2n >= AGENT_GAS) return { sent: 0n, balance };
      const last = lastGas.get(key) ?? 0;
      if (Date.now() - last < 3_600_000) throw new RangeError('This agent got test gas less than an hour ago. Try again later.');
      lastGas.set(key, Date.now());
      cfg.gasLog?.save(Object.fromEntries(lastGas));
      const hash = await send(agent, '0x', AGENT_GAS - balance);
      await reader.waitForTransactionReceipt({ hash });
      return { sent: AGENT_GAS - balance, balance: AGENT_GAS };
    },
  };
}
