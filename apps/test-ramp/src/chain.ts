import { createPublicClient, createWalletClient, http, parseAbi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { chainGuard } from './guards.ts';
import type { Chain } from './ramp.ts';

const FACTORY_ABI = parseAbi(['function isVault(address vault) view returns (bool)']);
const VAULT_ABI = parseAbi(['function token() view returns (address)']);
const TOKEN_ABI = parseAbi(['function mint(address to, uint256 amount)']);

export interface ChainConfig {
  rpcUrl: string;
  gasKey: Hex;
  factory: Address;
  token: Address;
  pinnedChain?: number;
}

export async function connectChain(cfg: ChainConfig): Promise<Chain> {
  const transport = http(cfg.rpcUrl);
  const reader = createPublicClient({ transport });
  const chainId = await reader.getChainId();
  chainGuard(chainId, cfg.pinnedChain);
  const account = privateKeyToAccount(cfg.gasKey);
  const writer = createWalletClient({ account, transport });

  return {
    async isFundableVault(vault) {
      const known = await reader.readContract({ address: cfg.factory, abi: FACTORY_ABI, functionName: 'isVault', args: [vault] });
      if (!known) return false;
      const token = await reader.readContract({ address: vault, abi: VAULT_ABI, functionName: 'token' });
      return token.toLowerCase() === cfg.token.toLowerCase();
    },
    async mint(vault, baseUnits) {
      const live = await reader.getChainId();
      chainGuard(live);
      const hash = await writer.writeContract({ address: cfg.token, abi: TOKEN_ABI, functionName: 'mint', args: [vault, baseUnits], chain: null });
      const receipt = await reader.waitForTransactionReceipt({ hash });
      if (receipt.status !== 'success') throw new Error(`mint reverted: ${hash}`);
      return hash;
    },
  };
}
