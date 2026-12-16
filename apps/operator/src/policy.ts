import { problem, type Appeal, type Problem } from '@holdback/core';
import type { Operation } from '@holdback/sdk';

export interface PolicyContext {
  parties?: { buyer: string; seller: string; adjudicators: string[] };
  signer?: string;
}

// A party appeal is not in phase one, nor on SimChain (crow-spec ADR-0072): the policy still sees one, as it did, before the route refuses it.
export type PolicyOperation = Operation | { kind: 'appeal'; appeal: Appeal };

export type RelayPolicy = (op: PolicyOperation, ctx: PolicyContext) => Problem | undefined;

export function refuseParties(addresses: readonly string[], detail?: string): RelayPolicy {
  const refused = new Set(addresses.map((a) => a.toLowerCase()));
  return (_op, ctx) => {
    const hit = [ctx.parties?.buyer, ctx.parties?.seller, ctx.signer].find((a) => a !== undefined && refused.has(a.toLowerCase()));
    if (!hit) return undefined;
    return problem('relay_refused', detail ?? `operator policy: this node does not relay for ${hit}; the signed message is still valid at any other operator or the settlement layer`);
  };
}
