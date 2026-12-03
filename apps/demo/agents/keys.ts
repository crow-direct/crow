import { encodePublicKey, encryptionKeyPairFromSecretKey, type EncryptionKeyPair, type RandomSource } from '@holdback/core/crypto';
import type { Address, Base64Url } from '@holdback/core';
import type { Rng } from '@holdback/testkit';
import { hexToBytes, keccak256, stringToBytes, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

export interface AgentKeys {
  name: string;
  signingKey: Hex;
  address: Address;
  encryption: EncryptionKeyPair;
  encryptionPublicKey: Base64Url;
}

const derive = (seed: number, name: string, purpose: string): Hex => keccak256(stringToBytes(`holdback/demo-agents/v0/${seed}/${name}/${purpose}`));

export function agentKeys(seed: number, name: string): AgentKeys {
  const signingKey = derive(seed, name, 'signing');
  const encryption = encryptionKeyPairFromSecretKey(hexToBytes(derive(seed, name, 'encryption')));
  return { name, signingKey, address: privateKeyToAccount(signingKey).address, encryption, encryptionPublicKey: encodePublicKey(encryption.publicKey) };
}

export function keyedRandom(key: Hex): RandomSource {
  let counter = 0;
  return (length) => {
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i += 32) out.set(hexToBytes(keccak256(stringToBytes(`${key}/${counter++}`))).subarray(0, Math.min(32, length - i)), i);
    return out;
  };
}

export function rngSource(rng: Rng): RandomSource {
  return (length) => {
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i += 8) {
      let v = rng.nextU64();
      for (let j = 0; j < 8 && i + j < length; j++) {
        out[i + j] = Number(v & 0xffn);
        v >>= 8n;
      }
    }
    return out;
  };
}
