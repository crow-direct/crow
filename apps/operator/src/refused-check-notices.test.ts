import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseClub, parseCommitment, rulebookHash, type TokenAmount } from '@holdback/core';
import { describe, expect, it } from 'vitest';
import { prepare, REFUSED_CHECK_NOTICE, refusedCheckNotices, type PrepareContext } from './prepare.js';

const examples = join(import.meta.dirname, '..', '..', '..', 'spec', 'examples');
const load = (f: string): unknown => JSON.parse(readFileSync(join(examples, f), 'utf8'));
const parsedCommitment = parseCommitment(load('commitment.example.json'));
const parsedClub = parseClub(load('club.example.json'));
if (!parsedCommitment.ok || !parsedClub.ok) throw new Error('the spec examples must parse');
const example = parsedCommitment.value as unknown as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const club = parsedClub.value;
const tusd = (amount: string) => ({ token: 'tUSD', amount }) as TokenAmount;

const ctx = {
  phaseOne: true,
  domain: { name: 'Holdback', version: '0.8', chainId: 31337, verifyingContract: '0x00000000000000000000000000000000000000f1' },
  now: () => '2026-12-10T00:00:00Z',
  club: (id: string) => (id === club.id ? { ...club, rulebookHash: rulebookHash(club.rulebook) } : undefined),
  registration: async () => ({ policy: { id: 'bench-a/p1' }, policyHash: example['adjudication'].policyHash, registry: { hash: example['adjudication'].registryHash }, fee: { min: tusd('50000000') } }),
  commitment: async () => undefined,
  delivery: async () => undefined,
  attempt: async () => 0,
  state: async () => null,
} as unknown as PrepareContext;

const target = (id: string) => ({ contains: { type: 'object', required: ['target_id', 'base_commit'], properties: { target_id: { const: id }, base_commit: { const: 'a'.repeat(40) } } } });
const requestCheck = (targets: Record<string, unknown>) => ({
  id: 'request',
  type: 'json_schema',
  required: true,
  schema: { type: 'object', required: ['job'], properties: { job: { type: 'object', required: ['request'], properties: { request: { type: 'object', required: ['targets'], properties: { targets: { type: 'array', minItems: 2, maxItems: 2, ...targets } } } } } } },
});
const withContains = requestCheck({ allOf: [target('repo-a'), target('repo-b')] });
const supported = requestCheck({ items: { type: 'object', required: ['target_id', 'base_commit'] } });

const offer = (checks: unknown[]) =>
  prepare('offer', ctx, {
    disclosure: 'public',
    template: 'checks-only',
    seller: example['seller'],
    buyer: { address: example['buyer'], encryptionPublicKey: example['buyerEncryptionPublicKey'] },
    adjudicators: { primary: example['adjudication'].adjudicator, fallback: example['adjudication'].fallbackAdjudicator, appeal: example['adjudication'].appealAdjudicator },
    clubId: club.id,
    deliverable: { kind: 'document', description: 'a diff review', format: 'application/json' },
    checks,
    price: tusd('2000000000'),
    fee: tusd('50000000'),
    nonce: `0x${'01'.repeat(32)}`,
    createdAt: '2026-12-10T00:00:00Z',
  });

describe("prepare offer: a check Crow's checker refuses (crow#1092)", () => {
  it('prepares the offer and adds one advisory notice for a json_schema check that uses contains', async () => {
    const p = await offer([withContains]);
    expect(p.kind).toBe('offer');
    expect(p.notices!.filter((n) => n.includes(REFUSED_CHECK_NOTICE))).toEqual([
      `the check "request" ${REFUSED_CHECK_NOTICE} ("schema refused: keyword contains is not supported"), so no delivery can pass it. You may still choose it`,
    ]);
  });

  it('adds no such notice for the same check written with supported keywords only', async () => {
    const p = await offer([supported]);
    expect((p.notices ?? []).filter((n) => n.includes(REFUSED_CHECK_NOTICE))).toEqual([]);
    expect(refusedCheckNotices({ acceptance: { deterministicChecks: [supported] } })).toEqual([]);
  });
});
