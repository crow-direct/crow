import { encodeAbiParameters, type Hex } from 'viem';

export const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const SPKI_P256_PREFIX = '3059301306072a8648ce3d020106082a8648ce3d03010703420004';

export function b64urlToBytes(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new RangeError('not base64url');
  return new Uint8Array(Buffer.from(s, 'base64url'));
}

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

export function publicKeyFromSpki(spki: Uint8Array): { x: bigint; y: bigint } {
  const h = hex(spki);
  if (h.length !== SPKI_P256_PREFIX.length + 128 || !h.startsWith(SPKI_P256_PREFIX)) throw new RangeError('passkey is not a P-256 key (ES256)');
  return { x: BigInt(`0x${h.slice(SPKI_P256_PREFIX.length, SPKI_P256_PREFIX.length + 64)}`), y: BigInt(`0x${h.slice(-64)}`) };
}

export function ownerBytes(key: { x: bigint; y: bigint }): Hex {
  return encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [key.x, key.y]);
}

export function parseDer(sig: Uint8Array): { r: bigint; s: bigint } {
  let i = 0;
  const take = (): number => {
    if (i >= sig.length) throw new RangeError('DER signature too short');
    return sig[i++]!;
  };
  if (take() !== 0x30) throw new RangeError('DER signature must start with a sequence');
  const total = take();
  if (total !== sig.length - 2) throw new RangeError('DER signature length mismatch');
  const int = (): bigint => {
    if (take() !== 0x02) throw new RangeError('DER signature integer expected');
    const len = take();
    if (len < 1 || len > 33 || i + len > sig.length) throw new RangeError('DER integer length out of range');
    const v = BigInt(`0x${hex(sig.subarray(i, i + len))}`);
    i += len;
    return v;
  };
  const r = int();
  const s = int();
  if (i !== sig.length) throw new RangeError('DER signature has trailing bytes');
  if (r <= 0n || r >= P256_N || s <= 0n || s >= P256_N) throw new RangeError('DER signature values out of range');
  return { r, s };
}

export function lowS(s: bigint): bigint {
  return s > P256_N / 2n ? P256_N - s : s;
}

export interface Assertion {
  authenticatorData: Uint8Array;
  clientDataJSON: string;
  signature: Uint8Array;
}

export function challengeOf(hash: Hex): string {
  return Buffer.from(hash.slice(2), 'hex').toString('base64url');
}

export function wrapSignature(a: Assertion, expectedHash: Hex, ownerIndex = 0n): Hex {
  const typeIndex = a.clientDataJSON.indexOf('"type":"webauthn.get"');
  const challengeIndex = a.clientDataJSON.indexOf(`"challenge":"${challengeOf(expectedHash)}"`);
  if (typeIndex < 0) throw new RangeError('passkey answer is not a webauthn.get assertion');
  if (challengeIndex < 0) throw new RangeError('passkey answer signed a different request');
  if (a.authenticatorData.length < 37 || (a.authenticatorData[32]! & 0x01) === 0) throw new RangeError('passkey answer lacks user presence');
  const { r, s } = parseDer(a.signature);
  const auth = encodeAbiParameters(
    [
      {
        type: 'tuple',
        components: [
          { name: 'authenticatorData', type: 'bytes' },
          { name: 'clientDataJSON', type: 'string' },
          { name: 'challengeIndex', type: 'uint256' },
          { name: 'typeIndex', type: 'uint256' },
          { name: 'r', type: 'uint256' },
          { name: 's', type: 'uint256' },
        ],
      },
    ],
    [{ authenticatorData: `0x${hex(a.authenticatorData)}`, clientDataJSON: a.clientDataJSON, challengeIndex: BigInt(challengeIndex), typeIndex: BigInt(typeIndex), r, s: lowS(s) }],
  );
  return encodeAbiParameters(
    [{ type: 'tuple', components: [{ name: 'ownerIndex', type: 'uint256' }, { name: 'signatureData', type: 'bytes' }] }],
    [{ ownerIndex, signatureData: auth }],
  );
}
