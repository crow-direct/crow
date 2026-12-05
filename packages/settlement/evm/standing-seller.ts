import { standingKeyOf } from '@holdback/core';
import { concat, encodeAbiParameters, getContractAddress, isAddressEqual, keccak256, type Address, type Hex } from 'viem';
import { STANDING_SELLER_CREATION_CODE } from './standing-seller-code.js';

export const CREATE2_DEPLOYER: Address = '0x4e59b44847b379578588920cA78FbF26c0B4956C';
export const STANDING_SALT: Hex = `0x${'00'.repeat(32)}`;
export const STANDING_SELLER_CREATION_CODE_HASH: Hex = keccak256(STANDING_SELLER_CREATION_CODE);

export function standingInitCode(key: Address): Hex {
  return concat([STANDING_SELLER_CREATION_CODE, encodeAbiParameters([{ type: 'address' }], [key])]);
}

export function standingSellerAddress(key: Address): Address {
  return getContractAddress({ opcode: 'CREATE2', from: CREATE2_DEPLOYER, salt: STANDING_SALT, bytecode: standingInitCode(key) });
}

export function standingDeployment(key: Address): { to: Address; data: Hex } {
  return { to: CREATE2_DEPLOYER, data: concat([STANDING_SALT, standingInitCode(key)]) };
}

export async function standingKeyFor(address: Address, signature: Hex, chainId: number): Promise<Address | null> {
  const key = await standingKeyOf(signature, address, chainId);
  return key && isAddressEqual(standingSellerAddress(key), address) ? key : null;
}
