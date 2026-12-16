import vault from '../../../vault/deployments/11155111.json' with { type: 'json' };
import contracts from '../../../contracts/deployments/sepolia.json' with { type: 'json' };
import type { Address } from 'viem';

if (vault.chainId !== contracts.chainId || vault.rules.toLowerCase() !== contracts.rules.toLowerCase()) throw new Error("the Crow Vault record and the Holdback record name different chains or rules contracts");

export const PINNED_CHAIN = vault.chainId;
export const PINNED_FACTORY = vault.factory as Address;
export const PINNED_FACTORY_CHECKED_AT = vault.checkedAtBlock;
export const PINNED_TOKEN = contracts.token.address as Address;
export const PINNED_MODULE = vault.holdbackModule as Address;
export const PINNED_ALLOW_LIST = vault.allowList as Address;
