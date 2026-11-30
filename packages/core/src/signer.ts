import { compactSignatureToSignature, isAddressEqual, parseCompactSignature, recoverAddress, serializeSignature, size, type Hex } from 'viem';
import type { Address, Hex32 } from './types.js';

export const ERC1271_MAGIC = '0x1626ba7e';

export type SignerCheck = (digest: Hex32, signature: Hex, signer: Address) => Promise<boolean>;

export interface SignerReads {
  code(address: Address): Promise<Hex>;
  isValidSignature(address: Address, digest: Hex32, signature: Hex, code?: Hex): Promise<boolean>;
  plannedCode?(address: Address, signature: Hex): Promise<Hex | undefined>;
}

export async function recoversFrom(digest: Hex32, signature: Hex, signer: Address): Promise<boolean> {
  try {
    const n = size(signature);
    const v = n === 65 ? parseInt(signature.slice(130, 132), 16) : 27;
    if (v !== 27 && v !== 28) return false;
    const full = n === 64 ? serializeSignature(compactSignatureToSignature(parseCompactSignature(signature))) : n === 65 ? signature : null;
    if (full === null) return false;
    return isAddressEqual(await recoverAddress({ hash: digest, signature: full }), signer);
  } catch {
    return false;
  }
}

export function contractSignerRule(reads: SignerReads): SignerCheck {
  return async (digest, signature, signer) => {
    if (!/^0x([0-9a-fA-F]{2})+$/.test(signature)) return false;
    const code = await reads.code(signer);
    if (code !== '0x') return reads.isValidSignature(signer, digest, signature);
    const n = size(signature);
    if (n === 64 || n === 65) return recoversFrom(digest, signature, signer);
    const planned = await reads.plannedCode?.(signer, signature);
    return planned !== undefined && planned !== '0x' ? reads.isValidSignature(signer, digest, signature, planned) : false;
  };
}
