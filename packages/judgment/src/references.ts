import type { Sha256 } from '@holdback/core';
import { sha256 as hash } from '@holdback/core/crypto';
import { JUDGED_MAX_PLAINTEXT_BYTES } from './intake.js';
import type { JudgmentCheck } from './terms.js';

const SHA256 = /^sha256:[0-9a-f]{64}$/;

export interface ReferenceLookup {
  sha256: Sha256;
  uri: string;
}

export function referenceLookups(checks: readonly JudgmentCheck[]): ReferenceLookup[] {
  const out = new Map<string, ReferenceLookup>();
  for (const c of checks) {
    if (c.type !== 'reference_row_match_min') continue;
    const { uri, sha256 } = c.reference ?? {};
    if (typeof uri !== 'string' || typeof sha256 !== 'string' || !SHA256.test(sha256) || !uri.endsWith(sha256)) continue;
    if (!out.has(sha256)) out.set(sha256, { sha256: sha256 as Sha256, uri });
  }
  return [...out.values()];
}

export const REFERENCE_MAX_BYTES = JUDGED_MAX_PLAINTEXT_BYTES;

export type UnavailableReason = 'not_returned' | 'hash_mismatch' | 'too_large';

export interface LoadedReferences {
  references: Map<string, Uint8Array>;
  unavailable: Array<ReferenceLookup & { reason: UnavailableReason }>;
}

export async function loadReferences(checks: readonly JudgmentCheck[], read: (uri: string) => Promise<Uint8Array>): Promise<LoadedReferences> {
  const references = new Map<string, Uint8Array>();
  for (const lookup of referenceLookups(checks)) {
    let bytes: Uint8Array;
    try {
      bytes = await read(lookup.uri);
    } catch {
      return { references, unavailable: [{ ...lookup, reason: 'not_returned' }] };
    }
    if (bytes.length > REFERENCE_MAX_BYTES) return { references, unavailable: [{ ...lookup, reason: 'too_large' }] };
    if (hash(bytes) !== lookup.sha256) return { references, unavailable: [{ ...lookup, reason: 'hash_mismatch' }] };
    references.set(lookup.sha256, bytes);
  }
  return { references, unavailable: [] };
}

const REASON: Record<UnavailableReason, string> = {
  not_returned: 'the store did not return it',
  hash_mismatch: 'the store returned other bytes',
  too_large: `the store returned more than ${REFERENCE_MAX_BYTES} bytes, the judged-intake limit`,
};

export function describeUnavailable(unavailable: LoadedReferences['unavailable']): string {
  return unavailable.map((u) => `${u.sha256} (${REASON[u.reason]})`).join(', ');
}
