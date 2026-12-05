import type { Address, Base64Url } from '@holdback/core';
import { encodePublicKey, encryptionKeyPairFromSecretKey } from '@holdback/core/crypto';
import { hexToBytes, keccak256, stringToBytes, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

export interface PartyIdentity {
  address: Address;
  encryptionPublicKey: Base64Url;
}

export interface TestAccount {
  label: string;
  privateKey: Hex;
  address: Address;
  encryptionSecretKey: Uint8Array;
  encryptionPublicKey: Base64Url;
  identity: PartyIdentity;
}

const derive = (label: string, purpose: string): Hex => keccak256(stringToBytes(`holdback/test-account/v1/${label}/${purpose}`));

export function testAccount(label: string): TestAccount {
  const privateKey = derive(label, 'signing');
  const encryptionSecretKey = hexToBytes(derive(label, 'encryption'));
  const encryptionPublicKey = encodePublicKey(encryptionKeyPairFromSecretKey(encryptionSecretKey).publicKey);
  const address = privateKeyToAccount(privateKey).address.toLowerCase() as Address;
  return { label, privateKey, address, encryptionSecretKey, encryptionPublicKey, identity: { address, encryptionPublicKey } };
}
