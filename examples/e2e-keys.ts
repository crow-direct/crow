import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { BaseError, concat, createPublicClient, createWalletClient, formatEther, formatGwei, http, keccak256, parseEther, parseGwei, stringToHex, toBytes, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';

export const SEED_VAR = 'E2E_SEPOLIA_SEED';
export const ROLES = ['master', 'buyer', 'seller', 'adjudicator-1', 'adjudicator-2', 'adjudicator-3'] as const;
export type Role = (typeof ROLES)[number];
export const MONEY_ROLES = ['buyer-payment', 'seller-payout'] as const;
export type MoneyRole = (typeof MONEY_ROLES)[number];

const SEED = /^0x[0-9a-fA-F]{64}$/;
const SETS_SEED = new RegExp(`^\\s*(export\\s+)?${SEED_VAR}\\s*=`, 'm');

export function roundKey(seed: string, role: Role | MoneyRole): Hex {
  if (!SEED.test(seed)) throw new RangeError(`${SEED_VAR} must be 32 bytes of 0x-prefixed hex`);
  return keccak256(concat([seed as Hex, stringToHex(`holdback/e2e/${role}`)]));
}

export function roundEncryptionKey(seed: string, role: Role): Uint8Array {
  roundKey(seed, role);
  return toBytes(keccak256(concat([seed as Hex, stringToHex(`holdback/e2e/${role}/x25519`)])));
}

export function roundAddresses(seed: string): Record<Role, Address> {
  return Object.fromEntries(ROLES.map((r) => [r, privateKeyToAccount(roundKey(seed, r)).address])) as Record<Role, Address>;
}

export const SEPOLIA_CHAIN_ID = 11155111;
export const TOPUP_TARGET = parseEther('0.04');
export const MAX_FEE_PER_GAS = parseGwei('20');
export const MASTER_RESERVE = parseEther('0.01');
const rpcUrl = () => process.env['SEPOLIA_RPC_URL'] || 'https://ethereum-sepolia-rpc.publicnode.com';

export interface TopUp { role: Exclude<Role, 'master'>; address: Address; balance: bigint; send: bigint }

export function assertSepolia(chainId: number): void {
  if (chainId !== SEPOLIA_CHAIN_ID) throw new RangeError(`refusing: chain ${chainId} is not Sepolia (${SEPOLIA_CHAIN_ID})`);
}

export function printable(e: unknown): string {
  const text = e instanceof BaseError ? e.shortMessage : e instanceof Error ? e.message : String(e);
  return text.replace(/https?:\/\/(?!sepolia\.etherscan\.io\/)[^\s"'`]+/g, '<rpc url>');
}

export function planTopUps(addresses: Record<Role, Address>, balances: Record<Role, bigint>, target = TOPUP_TARGET): TopUp[] {
  const plan = ROLES.filter((r): r is TopUp['role'] => r !== 'master')
    .map((role) => ({ role, address: addresses[role], balance: balances[role], send: balances[role] < target ? target - balances[role] : 0n }))
    .filter((t) => t.send > 0n);
  const total = plan.reduce((sum, t) => sum + t.send, 0n);
  if (total > 0n && total + MASTER_RESERVE > balances.master) {
    throw new RangeError(`refusing: the master holds ${formatEther(balances.master)} Sepolia ETH; the top-ups need ${formatEther(total)} Sepolia ETH plus ${formatEther(MASTER_RESERVE)} Sepolia ETH for gas`);
  }
  return plan;
}

async function topUp(seed: string, dryRun: boolean): Promise<void> {
  const transport = http(rpcUrl());
  const client = createPublicClient({ chain: sepolia, transport });
  assertSepolia(await client.getChainId());
  const addresses = roundAddresses(seed);
  const [pending, mined] = await Promise.all(['pending', 'latest'].map((blockTag) => client.getTransactionCount({ address: addresses.master, blockTag: blockTag as 'pending' | 'latest' })));
  if (pending !== mined) throw new Error('refusing: a transfer from the master is still pending (its pending and latest nonces differ); run again once it is mined');
  const fees = await client.estimateFeesPerGas();
  if (fees.maxFeePerGas > MAX_FEE_PER_GAS) throw new Error(`refusing: Sepolia fees are ${formatGwei(fees.maxFeePerGas)} gwei, above the ${formatGwei(MAX_FEE_PER_GAS)} gwei cap; run again later`);
  const balances = Object.fromEntries(await Promise.all(ROLES.map(async (r) => [r, await client.getBalance({ address: addresses[r] })]))) as Record<Role, bigint>;
  const plan = planTopUps(addresses, balances);
  console.log(`master ${addresses.master}: ${formatEther(balances.master)} Sepolia ETH`);
  if (plan.length === 0) {
    console.log(`Every key holds at least ${formatEther(TOPUP_TARGET)} Sepolia ETH; nothing to send.`);
    return;
  }
  for (const t of plan) console.log(`  ${t.role} ${t.address}: holds ${formatEther(t.balance)} Sepolia ETH, to send ${formatEther(t.send)} Sepolia ETH`);
  if (dryRun) return;
  const wallet = createWalletClient({ account: privateKeyToAccount(roundKey(seed, 'master')), chain: sepolia, transport });
  let done = 0;
  for (const t of plan) {
    try {
      const hash = await wallet.sendTransaction({ to: t.address, value: t.send, maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas });
      console.log(`  ${t.role}: sent ${formatEther(t.send)} Sepolia ETH, https://sepolia.etherscan.io/tx/${hash}`);
      const receipt = await client.waitForTransactionReceipt({ hash });
      if (receipt.status !== 'success') throw new Error(`the transfer to ${t.role} reverted: https://sepolia.etherscan.io/tx/${hash}`);
      done++;
    } catch (e) {
      throw new Error(`${done} of ${plan.length} transfers mined, then: ${printable(e)}`);
    }
  }
  console.log(`${done} of ${plan.length} transfers mined.`);
}

function print(seed: string): void {
  const a = roundAddresses(seed);
  console.log('Round keys (Sepolia only):');
  console.log(`  master, fund this one with Sepolia ETH: ${a.master}`);
  console.log(`    https://sepolia.etherscan.io/address/${a.master}`);
  for (const r of ROLES.slice(1)) console.log(`  ${r}: ${a[r]} (topped up from the master)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, file] = process.argv.slice(2);
  const seed = process.env[SEED_VAR];
  if (cmd === 'address' || cmd === 'topup') {
    if (!seed) {
      console.error(`${SEED_VAR} is not set; run under op run --env-file=config/secrets/e2e.refs, or make one with init <file>`);
      process.exit(1);
    }
    if (cmd === 'address') print(seed);
    else if (file !== undefined && file !== '--dry-run') {
      console.error('usage: op run --env-file=config/secrets/e2e.refs -- node examples/e2e-keys.ts topup [--dry-run]');
      process.exit(2);
    } else {
      try {
        await topUp(seed, file === '--dry-run');
      } catch (e) {
        console.error(printable(e));
        process.exit(1);
      }
    }
  } else if (cmd === 'init' && file) {
    if (seed) {
      console.log(`${SEED_VAR} is already set; nothing written.`);
      print(seed);
    } else if (existsSync(file) && SETS_SEED.test(readFileSync(file, 'utf8'))) {
      console.error(`refusing: ${file} already has ${SEED_VAR}; move it to 1Password with node scripts/secrets/copy.mjs --from ${file}, then run address under op run`);
      process.exit(2);
    } else {
      if (existsSync(file) && statSync(file).mode & 0o077) console.error(`warning: ${file} is readable by other users; chmod 600 ${file}`);
      const fresh = generatePrivateKey();
      appendFileSync(file, `\n# T-216: the first EVM end-to-end round's Sepolia-only secret (examples/e2e-keys.ts)\n${SEED_VAR}=${fresh}\n`, { mode: 0o600 });
      console.log(`Wrote ${SEED_VAR} to ${file} (not shown).`);
      print(fresh);
    }
  } else {
    console.error('usage: node examples/e2e-keys.ts <init <file> | address | topup [--dry-run]>; address and topup under op run --env-file=config/secrets/e2e.refs');
    process.exit(2);
  }
}
