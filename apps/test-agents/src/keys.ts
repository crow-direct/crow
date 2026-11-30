import nacl from 'tweetnacl';
import { concat, hexToBytes, keccak256, stringToHex, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

export const SEED_VAR = 'TEST_AGENTS_SEED';
const SEED = /^0x[0-9a-fA-F]{64}$/;

function derive(seed: string, label: string): Hex {
  if (!SEED.test(seed)) throw new RangeError(`${SEED_VAR} must be 32 bytes of 0x-prefixed hex`);
  return keccak256(concat([seed as Hex, stringToHex(`holdback/test-agents/${label}`)]));
}

export const signingKey = (seed: string, label: string): Hex => derive(seed, label);

export const encryptionKey = (seed: string, label: string): Uint8Array => hexToBytes(derive(seed, `${label}/x25519`));

export function publicOf(seed: string, label: string): { address: string; encryptionPublicKey: string } {
  return {
    address: privateKeyToAccount(signingKey(seed, label)).address.toLowerCase(),
    encryptionPublicKey: Buffer.from(nacl.box.keyPair.fromSecretKey(encryptionKey(seed, label)).publicKey).toString('base64url'),
  };
}
