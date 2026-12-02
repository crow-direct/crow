import nacl from 'tweetnacl';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createPublicClient, encodeAbiParameters, http, keccak256, parseAbi } from 'viem';
export type Binding = { ok: true; grant: string; agent: string } | { ok: false; reason: string };

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const VAULT_ABI = parseAbi([
  'function grantOf(address) view returns (uint256)',
  'function getGrant(uint256) view returns ((uint256 parent, address controller, bool paused, bool closed, (uint128 perSpend, uint128 perPeriod, uint128 lifetime, uint32 maxOpen, uint32 period, uint40 expiresAt, bool mayDelegate, address list) caps, uint128 inPeriod, uint128 spent, uint40 windowEnd, uint32 open))',
]);

export interface GrantReads {
  grantOf(agent: string): Promise<bigint>;
  getGrant(id: bigint): Promise<J>;
}

export const grantId = (parent: bigint, agent: string, salt: `0x${string}`): bigint =>
  BigInt(keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'address' }, { type: 'bytes32' }], [parent, agent as `0x${string}`, salt])));

export async function bindingOf(reads: GrantReads, agent: string, salt: `0x${string}`, nowSec: number): Promise<Binding> {
  let id: bigint;
  let g: J;
  try {
    id = await reads.grantOf(agent);
    if (id === 0n) return { ok: false, reason: `the agent's key ${agent} holds no grant in the vault: the owner signs one with the rules file's SHA-256 as its salt` };
    g = await reads.getGrant(id);
  } catch (e) {
    return { ok: false, reason: `the vault could not be read: ${String((e as Error).message).slice(0, 200)}` };
  }
  if (grantId(BigInt(g.parent), agent, salt) !== id) return { ok: false, reason: 'the rules file on disk does not match the grant: its SHA-256 is not the salt the owner signed. The owner signs a new grant for a changed rules file' };
  if (g.closed) return { ok: false, reason: 'the grant is closed' };
  if (g.paused) return { ok: false, reason: 'the grant is paused' };
  if (/^0x0{40}$/i.test(String(g.caps.list))) return { ok: false, reason: 'the grant has no seller list, so it could pay any address: the owner sets one' };
  const expires = Number(g.caps.expiresAt);
  if (expires !== 0 && expires <= nowSec) return { ok: false, reason: `the grant expired at ${new Date(expires * 1000).toISOString()}` };
  return { ok: true, grant: `0x${id.toString(16).padStart(64, '0')}`, agent };
}

export function viemReads(rpc: string, vault: string): GrantReads {
  const client = createPublicClient({ transport: http(rpc, { retryCount: 4, retryDelay: 1000 }) });
  return {
    grantOf: (agent) => client.readContract({ address: vault as `0x${string}`, abi: VAULT_ABI, functionName: 'grantOf', args: [agent as `0x${string}`] }) as Promise<bigint>,
    getGrant: (id) => client.readContract({ address: vault as `0x${string}`, abi: VAULT_ABI, functionName: 'getGrant', args: [id] }) as Promise<J>,
  };
}

export function newAgentKeys(): { agent: { privateKey: string; encryptionSecretKey: string; address: string }; deal: { encryptionSecretKey: string; encryptionPublicKey: string }; gas: { privateKey: string; address: string } } {
  const privateKey = generatePrivateKey();
  const gasKey = generatePrivateKey();
  const dealSecret = nacl.randomBytes(32);
  return {
    agent: { privateKey, encryptionSecretKey: Buffer.from(nacl.randomBytes(32)).toString('base64url'), address: privateKeyToAccount(privateKey).address.toLowerCase() },
    deal: { encryptionSecretKey: Buffer.from(dealSecret).toString('base64url'), encryptionPublicKey: Buffer.from(nacl.box.keyPair.fromSecretKey(dealSecret).publicKey).toString('base64url') },
    gas: { privateKey: gasKey, address: privateKeyToAccount(gasKey).address.toLowerCase() },
  };
}

export const addressOfKey = (privateKey: string): string => privateKeyToAccount(privateKey as `0x${string}`).address.toLowerCase();

export const TEST_CHAINS = [31337, 11155111] as const;

export function testChainProblem(answered: number, expected: number): string | null {
  if (!(TEST_CHAINS as readonly number[]).includes(answered)) return `the RPC answers chain ${answered}: the procurement agent runs only on a local chain (31337) or Sepolia (11155111)`;
  if (answered !== expected) return `the RPC answers chain ${answered}, but agent.json names chain ${expected}`;
  return null;
}

export async function rpcChainId(rpc: string): Promise<number> {
  return createPublicClient({ transport: http(rpc, { retryCount: 4, retryDelay: 1000 }) }).getChainId();
}
