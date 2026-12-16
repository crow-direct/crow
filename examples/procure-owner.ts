import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicClient, createWalletClient, defineChain, encodeAbiParameters, http, keccak256, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

export { createPublicClient, encodeAbiParameters, http, keccak256, parseAbi } from 'viem';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type Caps = { perSpend: string; perPeriod: string; lifetime: string; maxOpen: number; period: number; expiresAt: number; mayDelegate: boolean; list: string };
type Step = { call: 'setCaps'; grant: string; caps: Caps } | { call: 'grant'; agent: string; caps: Caps; salt: string } | { call: 'list'; grant: string; counterparty: string } | { call: 'close'; grant: string };

const TEST_CHAINS = [31337, 84532];
const VAULT = parseAbi([
  'function principal() view returns (address)',
  'function grantOf(address) view returns (uint256)',
  'function getGrant(uint256) view returns ((uint256 parent, address controller, bool paused, bool closed, (uint128 perSpend, uint128 perPeriod, uint128 lifetime, uint32 maxOpen, uint32 period, uint40 expiresAt, bool mayDelegate, address list) caps, uint128 inPeriod, uint128 spent, uint40 windowEnd, uint32 open))',
  'function setCaps(uint256,(uint128,uint128,uint128,uint32,uint32,uint40,bool,address),bytes)',
  'function grant(uint256,address,(uint128,uint128,uint128,uint32,uint32,uint40,bool,address),bytes32,bytes) returns (uint256)',
  'function close(uint256,bytes)',
]);
const MODULE = parseAbi(['function counterpartyOf(address,address,address,address) view returns (bytes32)']);
const LIST = parseAbi(['function set(address,uint256,bytes32,bool,bytes)']);

export const grantIdHex = (parent: bigint, agent: string, salt: string): string => keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'address' }, { type: 'bytes32' }], [parent, agent as `0x${string}`, salt as `0x${string}`]));
const capsTuple = (c: Caps) => [BigInt(c.perSpend), BigInt(c.perPeriod), BigInt(c.lifetime), c.maxOpen, c.period, c.expiresAt, c.mayDelegate, c.list as `0x${string}`] as const;

export function ownerChain(o: { vault: string; folder: string; rpc?: string }) {
  const agent = JSON.parse(readFileSync(join(o.folder, 'agent.json'), 'utf8'));
  const rpc = o.rpc ?? process.env['CREST_RPC'] ?? agent.rpc;
  const pub = createPublicClient({ transport: http(rpc, { retryCount: 5, retryDelay: 1500 }) });
  const vault = o.vault as `0x${string}`;
  const chainId = async () => {
    const id = await pub.getChainId();
    if (!TEST_CHAINS.includes(id)) throw new Error(`the RPC answers chain ${id}: the owner signer runs only on a local chain or Base Sepolia`);
    return id;
  };
  return {
    chainId,
    async grantOf(a: string) {
      const id = (await pub.readContract({ address: vault, abi: VAULT, functionName: 'grantOf', args: [a as `0x${string}`] })) as bigint;
      if (id === 0n) return null;
      const g = (await pub.readContract({ address: vault, abi: VAULT, functionName: 'getGrant', args: [id] })) as J;
      const c = g.caps;
      return { id: `0x${id.toString(16).padStart(64, '0')}`, parent: String(g.parent), closed: g.closed, open: Number(g.open), caps: { perSpend: String(c.perSpend), perPeriod: String(c.perPeriod), lifetime: String(c.lifetime), maxOpen: Number(c.maxOpen), period: Number(c.period), expiresAt: Number(c.expiresAt), mayDelegate: c.mayDelegate, list: String(c.list).toLowerCase() } };
    },
    async counterpartyOf(payout: string, a: { primary: string; fallback: string; appeal: string }) {
      return String(await pub.readContract({ address: agent.module, abi: MODULE, functionName: 'counterpartyOf', args: [payout, a.primary, a.fallback, a.appeal] as [`0x${string}`, `0x${string}`, `0x${string}`, `0x${string}`] }));
    },
    async send(step: Step, key: `0x${string}`) {
      const id = await chainId();
      const account = privateKeyToAccount(key);
      const principal = String(await pub.readContract({ address: vault, abi: VAULT, functionName: 'principal' })).toLowerCase();
      if (account.address.toLowerCase() !== principal) throw new Error(`the key is ${account.address}, not the vault's principal ${principal}: nothing was sent`);
      const chain = defineChain({ id, name: `chain ${id}`, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
      const wallet = createWalletClient({ account, chain, transport: http(rpc, { retryCount: 5, retryDelay: 1500 }) });
      const req: J = step.call === 'setCaps' ? { address: vault, abi: VAULT, functionName: 'setCaps', args: [BigInt(step.grant), capsTuple(step.caps), '0x'] }
        : step.call === 'grant' ? { address: vault, abi: VAULT, functionName: 'grant', args: [1n, step.agent, capsTuple(step.caps), step.salt, '0x'] }
        : step.call === 'list' ? { address: '0x', abi: LIST, functionName: 'set', args: [vault, BigInt(step.grant), step.counterparty, true, '0x'] }
        : { address: vault, abi: VAULT, functionName: 'close', args: [BigInt(step.grant), '0x'] };
      if (step.call === 'list') {
        const g = (await pub.readContract({ address: vault, abi: VAULT, functionName: 'getGrant', args: [BigInt(step.grant)] })) as J;
        req.address = g.caps.list;
      }
      const est = await pub.estimateContractGas({ ...req, account });
      const tx = await wallet.writeContract({ ...req, gas: (est * 3n) / 2n + 50_000n });
      const r = await pub.waitForTransactionReceipt({ hash: tx });
      if (r.status !== 'success') throw new Error(`${step.call} ${tx} reverted`);
      return tx;
    },
    async principal() {
      return String(await pub.readContract({ address: vault, abi: VAULT, functionName: 'principal' })).toLowerCase();
    },
    async isContract(address: string) {
      return ((await pub.getCode({ address: address as `0x${string}` })) ?? '0x').length > 2;
    },
  };
}

export function messageSigner(privateKey: string) {
  const account = privateKeyToAccount(privateKey as `0x${string}`);
  return { address: account.address.toLowerCase(), sign: (message: string) => account.signMessage({ message }) };
}
