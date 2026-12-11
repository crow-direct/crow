import { canonicalJson, commitmentId, type AnyCommitmentTerms, type Hex32 } from '@holdback/core';
import { ContentKey, wrapKeyForRecipients, type Recipient } from '@holdback/core/crypto';
import { concat, hexToBytes, keccak256, stringToBytes } from 'viem';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export async function sealRaw(terms: J, readers: readonly Recipient[], raw: { deliverable?: string; acceptance?: string }): Promise<{ sealed: J; id: Hex32 }> {
  const { deliverable, acceptance, ...rest } = terms;
  const text = { deliverable: raw.deliverable ?? canonicalJson(deliverable), acceptance: raw.acceptance ?? canonicalJson(acceptance) };
  const shell = (name: 'deliverable' | 'acceptance') => ({ hash: keccak256(stringToBytes(text[name])), ciphertext: '', envelopes: [] });
  const id = commitmentId({ ...rest, privateTerms: { deliverable: shell('deliverable'), acceptance: shell('acceptance') } } as AnyCommitmentTerms);
  const part = async (name: 'deliverable' | 'acceptance') => {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt']);
    const additionalData = Uint8Array.from(concat([hexToBytes(id), stringToBytes(name)]));
    const body = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, new TextEncoder().encode(text[name]));
    return { ...shell(name), ciphertext: Buffer.concat([iv, Buffer.from(body)]).toString('base64url'), envelopes: wrapKeyForRecipients(ContentKey.fromBytes(bytes), readers) };
  };
  return { sealed: { ...rest, privateTerms: { deliverable: await part('deliverable'), acceptance: await part('acceptance') } }, id };
}

export const POISON: ReadonlyArray<readonly [string, string]> = [
  ['a lone surrogate', '{"deterministicChecks":[],"note":"\\ud800"}'],
  ['a number past the largest double', '{"deterministicChecks":[],"note":1e999}'],
  ['arrays nested 20000 deep', `{"deterministicChecks":[],"note":${'['.repeat(20_000)}${']'.repeat(20_000)}}`],
];
