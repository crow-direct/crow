import vault from '../../../vault/deployments/11155111.json' with { type: 'json' };
import contracts from '../../../contracts/deployments/sepolia.json' with { type: 'json' };
import type { Address } from 'viem';

export const PINNED_FACTORY = vault.factory as Address;
export const PINNED_FACTORY_CHECKED_AT = vault.checkedAtBlock;
export const PINNED_TOKEN = contracts.token.address as Address;
export const PINNED_MODULE = vault.holdbackModule as Address;
export const PINNED_ALLOW_LIST = vault.allowList as Address;
