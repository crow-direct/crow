import { problem, type Problem, type ProblemType } from '@holdback/core';

export class Refusal extends Error {
  constructor(
    readonly problem: Problem,
    readonly revert?: string,
  ) {
    super(problem.detail);
  }
}

export const refuse = (type: ProblemType, detail: string): never => {
  throw new Refusal(problem(type, detail));
};

export const toJson = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x)));

export const MAX_PARTY_SIGNATURE_BYTES = 16_384;

export function oversizedPartySignature(s: { kind: string } & Record<string, unknown>): string | null {
  const o = s as Record<string, Record<string, unknown> | undefined>;
  const found: Array<[string, unknown]> = [];
  const commitment = o['commitment'] as { signatures?: Record<string, unknown> } | undefined;
  if (commitment?.signatures) for (const [k, v] of Object.entries(commitment.signatures)) found.push([`signatures.${k}`, v]);
  for (const [field, key] of [['message', 'signature'], ['message', 'buyerSignature'], ['message', 'sellerSignature'], ['agree', 'signature'], ['delivery', 'signature'], ['appeal', 'signature']] as const) {
    const v = o[field]?.[key];
    if (v !== undefined) found.push([`${field}.${key}`, v]);
  }
  for (const [where, v] of found) {
    if (typeof v === 'string' && (v.length - 2) / 2 > MAX_PARTY_SIGNATURE_BYTES) {
      return `${where} is ${Math.ceil((v.length - 2) / 2)} bytes; this node relays a party's signature of at most ${MAX_PARTY_SIGNATURE_BYTES} bytes. A longer one can still go straight to the rules contract`;
    }
  }
  return null;
}
