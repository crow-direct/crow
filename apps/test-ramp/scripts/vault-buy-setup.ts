import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicClient, createWalletClient, http, keccak256, parseAbi, parseEther, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { PINNED_FACTORY, PINNED_MODULE, PINNED_TOKEN } from '../src/pins.ts';

const out = process.argv[2];
if (!out) throw new Error('usage: node scripts/vault-buy-setup.ts <folder>');
const rpc = process.env['RAMP_RPC_URL'];
const gasKey = process.env['RAMP_GAS_KEY'] as Hex | undefined;
if (!rpc || !gasKey) throw new Error('RAMP_RPC_URL and RAMP_GAS_KEY come from the environment');

const reader = createPublicClient({ transport: http(rpc) });
const chainId = await reader.getChainId();
if (chainId !== 84532 && chainId !== 31337) throw new Error(`chain ${chainId} is not Base Sepolia or a local chain`);
const chain = { id: chainId, name: 'test', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } } as const;
const wallet = (key: Hex) => createWalletClient({ account: privateKeyToAccount(key), chain, transport: http(rpc) });

const FACTORY = parseAbi([
  'function create(address principal, address token, bytes32 salt) returns (address)',
  'function addressOf(address principal, address token, bytes32 salt) view returns (address)',
]);
const VAULT = parseAbi([
  'struct Caps { uint128 perSpend; uint128 perPeriod; uint128 lifetime; uint32 maxOpen; uint32 period; uint40 expiresAt; bool mayDelegate; address list; }',
  'function grant(uint256 parentId, address controller, Caps caps, bytes32 salt, bytes note) returns (uint256)',
  'function setModule(address module, address payee, bytes note)',
]);
const MODULE = parseAbi(['function payee() view returns (address)']);
const TOKEN = parseAbi(['function mint(address to, uint256 amount)']);

const principalKey = generatePrivateKey();
const agentKey = generatePrivateKey();
const principal = privateKeyToAccount(principalKey).address;
const agent = privateKeyToAccount(agentKey).address;
const funder = wallet(gasKey);
const done = async (hash: Hex, what: string) => {
  const r = await reader.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`${what} reverted: ${hash}`);
  console.log(`${what}: ${hash}`);
};

await done(await funder.sendTransaction({ to: principal, value: parseEther('0.003') }), 'gas to the principal');
await done(await funder.sendTransaction({ to: agent, value: parseEther('0.004') }), 'gas to the agent');

const owner = wallet(principalKey);
const salt = keccak256(principal);
await done(await owner.writeContract({ address: PINNED_FACTORY, abi: FACTORY, functionName: 'create', args: [principal, PINNED_TOKEN, salt] }), 'vault created');
const vault = (await reader.readContract({ address: PINNED_FACTORY, abi: FACTORY, functionName: 'addressOf', args: [principal, PINNED_TOKEN, salt] })) as Address;
const payee = await reader.readContract({ address: PINNED_MODULE, abi: MODULE, functionName: 'payee' });
await done(await owner.writeContract({ address: vault, abi: VAULT, functionName: 'setModule', args: [PINNED_MODULE, payee, '0x'] }), 'payments module on');
const usd = (n: number) => BigInt(n) * 1_000_000n;
const caps = { perSpend: usd(10), perPeriod: usd(20), lifetime: usd(50), maxOpen: 3, period: 86400, expiresAt: 0, mayDelegate: false, list: '0x0000000000000000000000000000000000000000' as Address };
await done(await owner.writeContract({ address: vault, abi: VAULT, functionName: 'grant', args: [1n, agent, caps, `0x${randomBytes(32).toString('hex')}`, '0x'] }), 'agent budget set');
await done(await owner.writeContract({ address: PINNED_TOKEN, abi: TOKEN, functionName: 'mint', args: [vault, usd(20)] }), '20 tUSDC added');

mkdirSync(out, { recursive: true, mode: 0o700 });
const secret = () => randomBytes(32).toString('base64url');
writeFileSync(join(out, 'agent-key.json'), JSON.stringify({ privateKey: agentKey, encryptionSecretKey: secret() }), { mode: 0o600 });
writeFileSync(join(out, 'deal-key.json'), JSON.stringify({ encryptionSecretKey: secret() }), { mode: 0o600 });
writeFileSync(join(out, 'vault.json'), JSON.stringify({ vault, agent, principal, module: PINNED_MODULE }, null, 2), { mode: 0o600 });
console.log(JSON.stringify({ vault, agent, principal, module: PINNED_MODULE }));
