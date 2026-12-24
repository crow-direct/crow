import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { concat, hashStruct, keccak256, pad, stringToBytes, toHex, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { canonicalJson, canonicalKeccak } from './canonical.js';
import { commitmentId, deliveryHash, eip712Types, holdbackDomain, messageDigest, sealedKeyHash, signMessage, termsDigest, typedDataOf, typedTermsOf, verifyMessage, type UnsignedMessage } from './eip712.js';
import type { Address, CommitmentTerms, Decision, Delivery, EncryptedKey, Hex32 } from './types.js';

const omit = <T extends object, K extends keyof T>(o: T, ...keys: K[]): Omit<T, K> => {
  const copy = { ...o };
  for (const k of keys) delete copy[k];
  return copy;
};
const root = join(import.meta.dirname, '..', '..', '..');
const example = (name: string): Record<string, unknown> => JSON.parse(readFileSync(join(root, 'spec', 'examples', `${name}.example.json`), 'utf8')) as Record<string, unknown>;
const sol = readFileSync(join(root, 'contracts', 'src', 'HoldbackTypes.sol'), 'utf8');
const rules = readFileSync(join(root, 'contracts', 'src', 'HoldbackRules.sol'), 'utf8');

const VERIFYING: Address = '0x00000000000000000000000000000000000000a1';
const domain = holdbackDomain(31337, VERIFYING);
const fill = (byte: string): Hex32 => `0x${byte.repeat(32)}`;
const KEY: Hex = `0x${'43'.repeat(32)}`;
const JUDGE = privateKeyToAccount(KEY).address.toLowerCase() as Address;

const c = example('commitment');
delete c['id'];
delete c['signatures'];
delete c['adjudicatorAcceptance'];
const terms = c as unknown as CommitmentTerms;
const id = commitmentId(terms);
const delivery = { ...(example('delivery') as unknown as Delivery), commitmentId: id };
const dh = deliveryHash(delivery);

const envelope: EncryptedKey = { recipient: '0x00000000000000000000000000000000000000c3', scheme: 'x25519-xsalsa20poly1305', ciphertext: 'ZW52ZWxvcGUtZm9yLWFwcGVhbA', unlock: { kind: 'drand-round', round: 7 } as never };
const base: Omit<Decision, 'signature'> = {
  type: 'Decision',
  commitmentId: id,
  attempt: 1,
  deliveryHash: dh,
  adjudicator: JUDGE,
  role: 'primary',
  outcome: 'accept',
  seed: fill('31'),
  policyHash: terms.adjudication.policyHash,
  registryHash: terms.adjudication.registryHash,
  judgmentRecordHash: fill('32'),
  keyForBuyer: { scheme: 'x25519-xsalsa20poly1305', ciphertext: 'c2VhbGVkLWtleS1mb3ItYnV5ZXI' },
  nonce: fill('33'),
  expiresAt: '2026-11-01T10:02:00Z',
};
const fallbackEscalate: Omit<Decision, 'signature'> = {
  ...base,
  role: 'fallback',
  outcome: 'escalate',
  keyForBuyer: undefined as never,
  beacon: { source: 'drand-quicknet', round: 123456, value: fill('34'), signature: `0x${'ab'.repeat(48)}` },
  encryptedKeys: [envelope, { recipient: '0x00000000000000000000000000000000000000c4', scheme: 'x25519-xsalsa20poly1305', ciphertext: 'c2Vjb25k' }],
};
delete (fallbackEscalate as { keyForBuyer?: unknown }).keyForBuyer;
const appealReject: Omit<Decision, 'signature'> = { ...fallbackEscalate, role: 'appeal', outcome: 'reject', encryptedKeys: undefined as never, beacon: { source: 'sim', round: 9, value: fill('35') } };
delete (appealReject as { encryptedKeys?: unknown }).encryptedKeys;

const str = (s: string): Hex32 => keccak256(stringToBytes(s));
const word = (v: Hex | bigint | number): Hex => (typeof v === 'string' ? pad(v, { size: 32 }) : pad(toHex(BigInt(v)), { size: 32 }));
const enc = (...words: Array<Hex | bigint | number>): Hex => concat(words.map(word));

function constantBody(name: string): string {
  const at = sol.indexOf(`constant ${name} =`);
  if (at < 0) throw new Error(`no constant ${name}`);
  return sol.slice(at, sol.indexOf(';', at));
}
function typeString(name: string): string {
  const parts = [...constantBody(name).split('=').slice(1).join('=').matchAll(/"((?:[^"\\]|\\.)*)"|\b([A-Z_]+_T)\b/g)];
  return parts.map((m) => (m[1] !== undefined ? m[1] : typeString(m[2]!))).join('');
}
const typeHash = (name: string): Hex32 => keccak256(stringToBytes(typeString(name)));

function encodeTypeOf(primary: string): string {
  const types = eip712Types as Record<string, Array<{ name: string; type: string }>>;
  const seen = new Set<string>();
  const visit = (t: string) => {
    const bare = t.replace(/\[\]$/, '');
    if (!types[bare] || seen.has(bare)) return;
    seen.add(bare);
    for (const f of types[bare]) visit(f.type);
  };
  visit(primary);
  seen.delete(primary);
  const one = (t: string) => `${t}(${types[t]!.map((f) => `${f.type} ${f.name}`).join(',')})`;
  return one(primary) + [...seen].sort().map(one).join('');
}

function solidityKeyHash(k: EncryptedKey): Hex32 {
  const unlock = keccak256(enc(typeHash('KEY_UNLOCK_TYPEHASH'), str(k.unlock?.kind ?? ''), BigInt(k.unlock?.round ?? 0)));
  return keccak256(enc(typeHash('ENCRYPTED_KEY_TYPEHASH'), k.recipient, str(k.scheme), str(k.ciphertext), unlock));
}

function solidityDecisionHash(m: Omit<Decision, 'signature'>): Hex32 {
  const roleHash = str(m.role);
  const outcomeHash = str(m.outcome);
  const sealedKey = keccak256(enc(typeHash('SEALED_KEY_TYPEHASH'), str(m.keyForBuyer?.scheme ?? ''), str(m.keyForBuyer?.ciphertext ?? '')));
  const beacon = keccak256(enc(typeHash('BEACON_TYPEHASH'), str(m.beacon?.source ?? ''), BigInt(m.beacon?.round ?? 0), m.beacon?.value ?? fill('00'), keccak256(m.beacon?.signature ?? '0x')));
  const keys = m.encryptedKeys ?? [];
  const encryptedKeysHash = keccak256(keys.length ? concat(keys.map(solidityKeyHash)) : '0x');
  const head = enc(typeHash('DECISION_TYPEHASH'), m.commitmentId, m.attempt, m.deliveryHash, m.adjudicator, roleHash, outcomeHash, m.seed, m.policyHash, m.registryHash);
  const tail = enc(m.judgmentRecordHash, sealedKey, str(m.appealGround ?? ''), beacon, encryptedKeysHash, m.nonce, BigInt(Date.parse(m.expiresAt) / 1000));
  return keccak256(concat([head, tail]));
}

function solidityDigest(structHash: Hex32, chainId: bigint, contract: Address): Hex32 {
  const separator = keccak256(enc(str('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'), str('Holdback'), str('0.9'), chainId, contract));
  return keccak256(concat(['0x1901', separator, structHash]));
}

const coreStructHash = (m: Omit<Decision, 'signature'>): Hex32 => hashStruct({ primaryType: 'Decision', types: eip712Types, data: typedDataOf(m as UnsignedMessage).message } as Parameters<typeof hashStruct>[0]);

describe('audit C: the Decision as core signs it is the Decision HoldbackTypes.sol hashes', () => {
  const pairs: Array<[string, string]> = [
    ['Decision', 'DECISION_TYPEHASH'],
    ['Delivery', 'DELIVERY_TYPEHASH'],
    ['CommitmentTerms', 'TERMS_TYPEHASH'],
    ['AdjudicatorAcceptance', 'ACCEPTANCE_TYPEHASH'],
    ['Agree', 'AGREE_TYPEHASH'],
    ['EarlyAccept', 'EARLY_ACCEPT_TYPEHASH'],
    ['MutualSettlement', 'MUTUAL_TYPEHASH'],
    ['EncryptedKey', 'ENCRYPTED_KEY_TYPEHASH'],
    ['KeyUnlock', 'KEY_UNLOCK_TYPEHASH'],
    ['SealedKey', 'SEALED_KEY_TYPEHASH'],
    ['Beacon', 'BEACON_TYPEHASH'],
    ['TokenAmount', 'TOKEN_AMOUNT_TYPEHASH'],
    ['Adjudication', 'ADJUDICATION_TYPEHASH'],
    ['Timing', 'TIMING_TYPEHASH'],
    ['Settlement', 'SETTLEMENT_TYPEHASH'],
    ['Payout', 'PAYOUT_TYPEHASH'],
  ];
  it.each(pairs)('holds: the EIP-712 type string of %s in eip712.ts is the one %s hashes in HoldbackTypes.sol', (primary, constant) => {
    expect(typeString(constant)).toBe(encodeTypeOf(primary));
  });

  it('holds: the contract names the domain core signs under', () => {
    expect(rules).toContain('return ("Holdback", "0.9");');
    expect(domain).toMatchObject({ name: 'Holdback', version: '0.9' });
  });

  const shapes: Array<[string, Omit<Decision, 'signature'>]> = [
    ['a primary accept with the buyer key', base],
    ['a fallback escalation with a drand proof and two envelopes, one with an unlock', fallbackEscalate],
    ['an appeal reject with a beacon that has no proof bytes', appealReject],
    ['a primary reject with every optional field absent', { ...appealReject, role: 'primary', beacon: undefined as never }],
  ];
  it.each(shapes)('holds: %s hashes to the struct hash and digest the Solidity field order gives', (_name, m) => {
    const shape = { ...m };
    for (const k of Object.keys(shape) as Array<keyof typeof shape>) if (shape[k] === undefined) delete shape[k];
    expect(coreStructHash(shape)).toBe(solidityDecisionHash(shape));
    expect(messageDigest(domain, shape as UnsignedMessage)).toBe(solidityDigest(solidityDecisionHash(shape), 31337n, VERIFYING));
  });

  it('holds: the published decision vector is reproduced by the Solidity-order mirror (pin shared with Vectors.t.sol)', () => {
    const TOKEN = '0x000000000000000000000000000000000000beef';
    const rebind = <T>(v: T): T => (Array.isArray(v) ? (v.map(rebind) as T) : v !== null && typeof v === 'object' ? (Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === 'token' ? TOKEN : rebind(x)])) as T) : v);
    const t = rebind(example('commitment'));
    delete t['id'];
    delete t['signatures'];
    delete t['adjudicatorAcceptance'];
    const pinnedId = commitmentId(t as unknown as CommitmentTerms);
    const shipped = example('delivery') as unknown as Delivery;
    const forBuyer = shipped.encryptedKeys.at(-1)!;
    const pinnedDh = deliveryHash({ ...shipped, commitmentId: pinnedId, buyerSealedKeyHash: sealedKeyHash(forBuyer.recipient, forBuyer) });
    const m = { ...example('messages.decision'), commitmentId: pinnedId, deliveryHash: pinnedDh } as unknown as Decision;
    const unsigned = omit(m, 'signature');
    expect(solidityDigest(solidityDecisionHash(unsigned), 31337n, VERIFYING)).toBe('0xae8d793a32384ceddceb916c3fb3e84aecf6603c1b4ed817e123d13e34b5f893');
  });
});

describe('audit C: what a Decision signature binds', () => {
  const digest = (m: Omit<Decision, 'signature'>, d = domain) => messageDigest(d, m as UnsignedMessage);
  const changes: Array<[string, (m: Omit<Decision, 'signature'>) => Omit<Decision, 'signature'>]> = [
    ['the commitment', (m) => ({ ...m, commitmentId: fill('aa') })],
    ['the attempt', (m) => ({ ...m, attempt: 2 })],
    ['the delivery hash', (m) => ({ ...m, deliveryHash: fill('ab') })],
    ['the adjudicator', (m) => ({ ...m, adjudicator: '0x00000000000000000000000000000000000000d1' })],
    ['the role', (m) => ({ ...m, role: 'fallback' })],
    ['the outcome', (m) => ({ ...m, outcome: 'reject' })],
    ['the seed', (m) => ({ ...m, seed: fill('ac') })],
    ['the policy hash', (m) => ({ ...m, policyHash: fill('ad') })],
    ['the registry hash', (m) => ({ ...m, registryHash: fill('ae') })],
    ['the record hash', (m) => ({ ...m, judgmentRecordHash: fill('af') })],
    ['the buyer key scheme', (m) => ({ ...m, keyForBuyer: { ...m.keyForBuyer!, scheme: 'other' as never } })],
    ['the buyer key ciphertext', (m) => ({ ...m, keyForBuyer: { ...m.keyForBuyer!, ciphertext: 'b3RoZXI' } })],
    ['the appeal ground', (m) => ({ ...m, appealGround: 'wrong_outcome' as never })],
    ['the beacon source', (m) => ({ ...m, beacon: { source: 'sim', round: 0, value: fill('00') } })],
    ['the beacon round', (m) => ({ ...m, beacon: { source: '' as never, round: 1, value: fill('00') } })],
    ['the beacon value', (m) => ({ ...m, beacon: { source: '' as never, round: 0, value: fill('01') } })],
    ['the beacon proof', (m) => ({ ...m, beacon: { source: '' as never, round: 0, value: fill('00'), signature: '0x01' } })],
    ['an envelope', (m) => ({ ...m, encryptedKeys: [envelope] })],
    ['the nonce', (m) => ({ ...m, nonce: fill('b0') })],
    ['the expiry', (m) => ({ ...m, expiresAt: '2026-11-01T10:02:01Z' })],
  ];
  it.each(changes)('holds: a change to %s changes the digest', (_name, change) => {
    expect(digest(change(base))).not.toBe(digest(base));
  });

  it.each([
    ['another chain', holdbackDomain(11155111, VERIFYING)],
    ['another contract on the same chain', holdbackDomain(31337, '0x00000000000000000000000000000000000000a2')],
  ])('holds: %s gives another digest, and the signature does not verify there', async (_name, other) => {
    const signature = await signMessage(KEY, domain, base);
    expect(digest(base, other)).not.toBe(digest(base));
    expect(await verifyMessage(domain, { ...base, signature }, JUDGE)).toBe(true);
    expect(await verifyMessage(other, { ...base, signature }, JUDGE)).toBe(false);
  });

  it('holds: the commitment ID carries no chain and no contract, so one set of terms has one ID on every deployment', () => {
    expect(id).toBe(hashStruct({ primaryType: 'CommitmentTerms', types: eip712Types, data: typedTermsOf(terms) } as Parameters<typeof hashStruct>[0]));
    expect(commitmentId).toHaveLength(1);
    expect(termsDigest(holdbackDomain(11155111, VERIFYING), terms)).not.toBe(termsDigest(domain, terms));
  });

  it('holds: an absent optional field and its empty form share one digest', () => {
    const bare: Omit<Decision, 'signature'> = { ...base };
    delete bare.keyForBuyer;
    const spelled: Omit<Decision, 'signature'> = { ...bare, keyForBuyer: { scheme: '' as never, ciphertext: '' }, appealGround: '' as never, beacon: { source: '' as never, round: 0, value: fill('00'), signature: '0x' }, encryptedKeys: [] };
    expect(digest(spelled)).toBe(digest(bare));
    const noUnlock: EncryptedKey = { recipient: envelope.recipient, scheme: envelope.scheme, ciphertext: envelope.ciphertext };
    expect(digest({ ...bare, encryptedKeys: [{ ...noUnlock, unlock: { kind: '' as never, round: 0 } }] })).toBe(digest({ ...bare, encryptedKeys: [noUnlock] }));
  });

  it('holds: a timestamp is bound as its instant in seconds, so another spelling of the same instant keeps the digest', () => {
    for (const spelling of ['2026-11-01T10:02:00.000Z', '2026-11-01T10:02:00+00:00', '2026-11-01T11:02:00+01:00']) expect(digest({ ...base, expiresAt: spelling })).toBe(digest(base));
  });

  it('holds: an address is bound as 20 bytes, so its checksum spelling keeps the digest', () => {
    expect(digest({ ...base, adjudicator: privateKeyToAccount(KEY).address })).toBe(digest(base));
  });

  it('holds: the delivery hash covers the body the seller signed and not the signature bytes', () => {
    expect(deliveryHash({ ...delivery, signature: `0x${'cd'.repeat(65)}` })).toBe(dh);
    const body = delivery as Delivery;
    const bodies: Delivery[] = [
      { ...body, attempt: 2 },
      { ...body, plaintextSha256: `sha256:${'0'.repeat(64)}` },
      { ...body, plaintextMime: 'text/plain' },
      { ...body, ciphertext: { ...body.ciphertext, uri: `${body.ciphertext.uri}x` } },
      { ...body, ciphertext: { ...body.ciphertext, sha256: `sha256:${'1'.repeat(64)}` } },
      { ...body, ciphertext: { ...body.ciphertext, bytes: body.ciphertext.bytes + 1 } },
      { ...body, encryptedKeys: body.encryptedKeys.slice(1) },
      { ...body, encryptedKeys: [...body.encryptedKeys].reverse() },
      { ...body, submittedAt: '2026-11-01T09:59:59Z' },
      { ...body, commitmentId: fill('aa') },
    ];
    for (const b of bodies) expect(deliveryHash(b)).not.toBe(dh);
    expect(body.encryptedKeys.length).toBeGreaterThan(1);
  });
});

describe('audit C: the canonical JSON under recordHash', () => {
  it('holds: key order does not change the bytes, and nested keys sort too', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[1,{"y":2,"z":1}]},"b":1}');
    expect(canonicalKeccak({ b: 1, a: 2 })).toBe(canonicalKeccak({ a: 2, b: 1 }));
  });

  it('holds: keys sort by UTF-16 code unit, as RFC 8785 says', () => {
    expect(canonicalJson({ '\u{1f600}': 1, '\uffff': 2, a: 3, B: 4 })).toBe(`{"B":4,"a":3,"\u{1f600}":1,"\uffff":2}`);
  });

  it('holds: undefined, a non-finite number, a lone surrogate and a non-plain object are refused, not dropped', () => {
    for (const bad of [{ a: undefined }, [undefined], { a: NaN }, { a: Infinity }, { a: '\ud800' }, { '\udc00': 1 }, { a: new Date(0) }, { a: new Map() }, { a: 1n }, { a: () => 1 }, { a: Object.create(null) as object }]) {
      expect(() => canonicalJson(bad)).toThrow(TypeError);
    }
  });

  it('holds: a missing key and a null value hash differently', () => {
    expect(canonicalKeccak({ a: null })).not.toBe(canonicalKeccak({}));
    expect(canonicalKeccak({ a: [] })).not.toBe(canonicalKeccak({ a: {} }));
    expect(canonicalKeccak({ a: '1' })).not.toBe(canonicalKeccak({ a: 1 }));
    expect(canonicalKeccak({ a: 'true' })).not.toBe(canonicalKeccak({ a: true }));
  });

  it('holds: no Unicode normalisation runs, so two spellings of one visible string are two records', () => {
    const composed = '\u00e9';
    const decomposed = 'e\u0301';
    expect(composed.normalize('NFC')).toBe(decomposed.normalize('NFC'));
    expect(canonicalKeccak({ a: composed })).not.toBe(canonicalKeccak({ a: decomposed }));
  });

  it('holds: an own key named __proto__ that JSON.parse makes is hashed like any other', () => {
    const parsed = JSON.parse('{"a":1,"__proto__":{"x":1}}') as object;
    expect(canonicalJson(parsed)).toBe('{"__proto__":{"x":1},"a":1}');
    expect(canonicalKeccak(parsed)).not.toBe(canonicalKeccak({ a: 1 }));
  });

  it('holds: number forms that JSON.parse reads as one value hash as one value (-0, 1.0, 1e0, and integers past 2^53)', () => {
    const same = (a: string, b: string) => expect(canonicalKeccak(JSON.parse(a))).toBe(canonicalKeccak(JSON.parse(b)));
    same('{"n":-0}', '{"n":0}');
    same('{"n":1.0}', '{"n":1}');
    same('{"n":1e0}', '{"n":1}');
    same('{"n":9007199254740993}', '{"n":9007199254740992}');
    same('{"n":0.1000000000000000055511151231257827}', '{"n":0.1}');
    expect(canonicalJson(JSON.parse('{"n":1e21}'))).toBe('{"n":1e+21}');
  });

  it('holds: a JSON text with a repeated key hashes as its last value, the reading JSON.parse gives every reader of the file', () => {
    expect(canonicalKeccak(JSON.parse('{"outcome":"accept","outcome":"reject"}'))).toBe(canonicalKeccak({ outcome: 'reject' }));
  });

  it('holds: canonical JSON does not refuse a fraction; ADR-0022 (no float in a hashed body) rests on the schemas, not on this encoder', () => {
    expect(canonicalJson({ score: 0.1 + 0.2 })).toBe('{"score":0.30000000000000004}');
  });

  it('holds: two different values never share bytes across the container kinds a record uses', () => {
    const values: unknown[] = [null, false, true, 0, 1, '', '0', 'null', [], [[]], [null], {}, { '': null }, { a: [] }, { a: {} }, ['a'], { a: 'a' }, 'a,b', ['a', 'b'], ['a,b'], '"', '\\', '\n', ' '];
    const seen = new Map<string, unknown>();
    for (const v of values) {
      const s = canonicalJson(v);
      expect(seen.has(s)).toBe(false);
      seen.set(s, v);
      expect(JSON.parse(s)).toEqual(v);
    }
  });
});
