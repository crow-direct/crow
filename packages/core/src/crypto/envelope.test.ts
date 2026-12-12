import { readFileSync } from 'node:fs';
import { inspect } from 'node:util';
import nacl from 'tweetnacl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NO_SEALED_KEY, committedKeyOf, sealedKeyHash } from '../eip712.js';
import type { Address } from '../types.js';
import {
  ContentKey,
  CryptoError,
  buyerKeyProblem,
  ENVELOPE_SCHEME,
  decodePublicKey,
  encodePublicKey,
  encryptionKeyPairFromSecretKey,
  generateEncryptionKeyPair,
  keysForDelivery,
  sealForBuyer,
  unwrapKey,
  unwrapKeyFor,
  wrapKey,
  wrapKeyForRecipients,
  type RandomSource,
} from './index.js';

const hex = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, 'hex'));
const toHex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

function scripted(...chunks: Uint8Array[]): RandomSource {
  const queue = [...chunks];
  return (length) => {
    const next = queue.shift();
    if (!next || next.length !== length) throw new Error(`test random: unexpected request for ${length} bytes`);
    return next;
  };
}

function counter(start: number): RandomSource {
  let n = start;
  return (length) => Uint8Array.from({ length }, () => n++ & 0xff);
}

function codeOf(f: () => unknown): string {
  try {
    f();
  } catch (e) {
    expect(e).toBeInstanceOf(CryptoError);
    return (e as CryptoError).code;
  }
  throw new Error('expected a CryptoError, got a value');
}

const ALICE_SK = hex('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a');
const ALICE_PK = hex('8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a');
const BOB_SK = hex('5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb');
const BOB_PK = hex('de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f');
const NACL_NONCE = hex('69696ee955b62b73cd62bda875fc73d68219e0036b7a0b37');
const CONTENT_KEY = hex('feffe9928665731c6d6a8f9467308308feffe9928665731c6d6a8f9467308308');

const FIXED_ENVELOPE =
  'hSDwCYkwp1R0i33ctD73Wg2_Og0mOBr066SpjqqbTmppaW7pVbYrc81ivah1_HPWghngA2t6CzeR0w0xCDCJyCcyU0M2Pcz2zmGNyPKMk7pg6Mw4vif5veTkAh_cSi5sYWOzyjK11J4';

describe('primitive known answers (tweetnacl)', () => {
  it('derives the RFC 7748 public keys', () => {
    expect(toHex(encryptionKeyPairFromSecretKey(ALICE_SK).publicKey)).toBe(toHex(ALICE_PK));
    expect(toHex(encryptionKeyPairFromSecretKey(BOB_SK).publicKey)).toBe(toHex(BOB_PK));
  });
});

describe('wrapKey / unwrapKey (x25519-xsalsa20poly1305)', () => {
  it('produces the fixed envelope from fixed randomness (ephemeral key, then nonce)', () => {
    const sealed = wrapKey(ContentKey.fromBytes(CONTENT_KEY), BOB_PK, { random: scripted(ALICE_SK, NACL_NONCE) });
    expect(sealed).toEqual({ scheme: ENVELOPE_SCHEME, ciphertext: FIXED_ENVELOPE });
    expect(ENVELOPE_SCHEME).toBe('x25519-xsalsa20poly1305');
  });

  it('unwraps the fixed envelope with the recipient secret key', () => {
    const key = unwrapKey({ scheme: 'x25519-xsalsa20poly1305', ciphertext: FIXED_ENVELOPE }, BOB_SK);
    expect(toHex(key.exportBytes())).toBe(toHex(CONTENT_KEY));
  });

  it('accepts the recipient public key as base64url', () => {
    const sealed = wrapKey(ContentKey.fromBytes(CONTENT_KEY), encodePublicKey(BOB_PK), { random: scripted(ALICE_SK, NACL_NONCE) });
    expect(sealed.ciphertext).toBe(FIXED_ENVELOPE);
    expect(encodePublicKey(BOB_PK)).toBe('3p7bfXt9wbTTW2HC7OQ1Nz-DQ8hbeGdNrfx-FG-IK08');
    expect(toHex(decodePublicKey('3p7bfXt9wbTTW2HC7OQ1Nz-DQ8hbeGdNrfx-FG-IK08'))).toBe(toHex(BOB_PK));
  });

  it('fails a wrong recipient key with unwrap_failed', () => {
    expect(codeOf(() => unwrapKey({ scheme: 'x25519-xsalsa20poly1305', ciphertext: FIXED_ENVELOPE }, ALICE_SK))).toBe('unwrap_failed');
  });

  it('fails every single-bit tamper of the envelope loudly', () => {
    const bytes = Buffer.from(FIXED_ENVELOPE, 'base64url');
    for (let bit = 0; bit < bytes.length * 8; bit++) {
      const t = Buffer.from(bytes);
      t[bit >> 3]! ^= 1 << (bit & 7);
      const expected = bit === 255 ? 'malformed_envelope' : 'unwrap_failed';
      expect(codeOf(() => unwrapKey({ scheme: 'x25519-xsalsa20poly1305', ciphertext: t.toString('base64url') }, BOB_SK))).toBe(expected);
    }
  });

  it('fails malformed envelopes loudly', () => {
    const scheme = 'x25519-xsalsa20poly1305' as const;
    expect(codeOf(() => unwrapKey({ scheme, ciphertext: FIXED_ENVELOPE.slice(0, -4) }, BOB_SK))).toBe('malformed_envelope');
    expect(codeOf(() => unwrapKey({ scheme, ciphertext: `${FIXED_ENVELOPE}AAAA` }, BOB_SK))).toBe('malformed_envelope');
    expect(codeOf(() => unwrapKey({ scheme, ciphertext: `${FIXED_ENVELOPE.slice(0, -1)}=` }, BOB_SK))).toBe('malformed_envelope');
    expect(codeOf(() => unwrapKey({ scheme, ciphertext: FIXED_ENVELOPE.replace('_', '/') }, BOB_SK))).toBe('malformed_envelope');
    expect(codeOf(() => unwrapKey({ scheme, ciphertext: '' }, BOB_SK))).toBe('malformed_envelope');
    const noncanon = FIXED_ENVELOPE.slice(0, -1) + (FIXED_ENVELOPE.endsWith('4') ? '5' : '4');
    expect(codeOf(() => unwrapKey({ scheme, ciphertext: noncanon }, BOB_SK))).toBe('malformed_envelope');
  });

  it('refuses an unknown scheme', () => {
    const sealed = { scheme: 'rsa-oaep', ciphertext: FIXED_ENVELOPE } as unknown as Parameters<typeof unwrapKey>[0];
    expect(codeOf(() => unwrapKey(sealed, BOB_SK))).toBe('unsupported_scheme');
  });

  it('refuses bad recipient keys', () => {
    const key = ContentKey.fromBytes(CONTENT_KEY);
    expect(codeOf(() => wrapKey(key, new Uint8Array(31), { random: counter(1) }))).toBe('invalid_public_key');
    expect(codeOf(() => wrapKey(key, 'not base64url!', { random: counter(1) }))).toBe('invalid_public_key');
    expect(codeOf(() => wrapKey(key, new Uint8Array(32), { random: counter(1) }))).toBe('invalid_public_key');
    const highBit = Uint8Array.from(BOB_PK);
    highBit[31]! |= 0x80;
    expect(codeOf(() => wrapKey(key, highBit, { random: counter(1) }))).toBe('invalid_public_key');
    expect(codeOf(() => unwrapKey({ scheme: 'x25519-xsalsa20poly1305', ciphertext: FIXED_ENVELOPE }, new Uint8Array(16)))).toBe('invalid_secret_key');
  });

  it('uses a fresh ephemeral key and nonce per envelope by default', () => {
    const key = ContentKey.fromBytes(CONTENT_KEY);
    const a = wrapKey(key, BOB_PK);
    const b = wrapKey(key, BOB_PK);
    expect(a.ciphertext).not.toBe(b.ciphertext);
    expect(unwrapKey(a, BOB_SK).exportBytes()).toEqual(CONTENT_KEY);
    expect(unwrapKey(b, BOB_SK).exportBytes()).toEqual(CONTENT_KEY);
  });

  it('generates key pairs from the injected source', () => {
    const kp = generateEncryptionKeyPair(scripted(ALICE_SK));
    expect(toHex(kp.publicKey)).toBe(toHex(ALICE_PK));
  });
});

describe('wrapKeyForRecipients / unwrapKeyFor (delivery.encryptedKeys)', () => {
  const kp = (seed: number) => encryptionKeyPairFromSecretKey(new Uint8Array(32).fill(seed));
  const primary = kp(1);
  const fallback = kp(2);
  const appeal = kp(3);
  const buyer = kp(4);
  const outsider = kp(5);
  const addr = (n: number): Address => `0x${String(n).repeat(40)}`;
  const recipients = [
    { recipient: addr(1), publicKey: primary.publicKey },
    { recipient: addr(2), publicKey: encodePublicKey(fallback.publicKey) },
    { recipient: addr(3), publicKey: appeal.publicKey },
    { recipient: addr(4), publicKey: buyer.publicKey },
  ];
  const key = ContentKey.fromBytes(CONTENT_KEY);

  it('wraps for the primary, fallback and appeal adjudicators and the buyer, each able to unwrap', () => {
    const encryptedKeys = wrapKeyForRecipients(key, recipients, { random: counter(0) });
    expect(encryptedKeys.map((e) => e.recipient)).toEqual([addr(1), addr(2), addr(3), addr(4)]);
    for (const e of encryptedKeys) {
      expect(e.scheme).toBe('x25519-xsalsa20poly1305');
      expect(e.ciphertext).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(Object.keys(e).sort()).toEqual(['ciphertext', 'recipient', 'scheme']);
    }
    for (const [i, pair] of [primary, fallback, appeal, buyer].entries()) {
      expect(unwrapKeyFor(encryptedKeys, addr(i + 1), pair.secretKey).exportBytes()).toEqual(CONTENT_KEY);
    }
  });

  it('is deterministic for a given random source', () => {
    expect(wrapKeyForRecipients(key, recipients, { random: counter(7) })).toEqual(wrapKeyForRecipients(key, recipients, { random: counter(7) }));
  });

  it('fails a recipient using another recipient\'s secret key, and an address with no envelope', () => {
    const encryptedKeys = wrapKeyForRecipients(key, recipients, { random: counter(0) });
    expect(codeOf(() => unwrapKeyFor(encryptedKeys, addr(1), fallback.secretKey))).toBe('unwrap_failed');
    expect(codeOf(() => unwrapKeyFor(encryptedKeys, addr(5), outsider.secretKey))).toBe('no_envelope_for_recipient');
  });

  it('matches recipient addresses case-insensitively', () => {
    const mixed: Address = '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01';
    const encryptedKeys = wrapKeyForRecipients(key, [{ recipient: mixed, publicKey: primary.publicKey }], { random: counter(0) });
    expect(unwrapKeyFor(encryptedKeys, mixed.toLowerCase() as Address, primary.secretKey).exportBytes()).toEqual(CONTENT_KEY);
  });

  it('refuses duplicate recipients when wrapping and ambiguous entries when unwrapping', () => {
    const dup = [recipients[0]!, { recipient: addr(1).toUpperCase().replace('0X', '0x') as Address, publicKey: buyer.publicKey }];
    expect(codeOf(() => wrapKeyForRecipients(key, dup, { random: counter(0) }))).toBe('duplicate_recipient');
    const one = wrapKeyForRecipients(key, [recipients[0]!], { random: counter(0) });
    expect(codeOf(() => unwrapKeyFor([...one, ...one], addr(1), primary.secretKey))).toBe('duplicate_recipient');
  });

  it('keeps secret keys and the content key out of error output', () => {
    const encryptedKeys = wrapKeyForRecipients(key, recipients, { random: counter(0) });
    const errors: unknown[] = [];
    for (const f of [
      () => unwrapKeyFor(encryptedKeys, addr(1), fallback.secretKey),
      () => unwrapKey({ scheme: 'x25519-xsalsa20poly1305', ciphertext: FIXED_ENVELOPE }, ALICE_SK),
      () => unwrapKey({ scheme: 'x25519-xsalsa20poly1305', ciphertext: FIXED_ENVELOPE }, new Uint8Array(16).fill(0x77)),
    ]) {
      try {
        f();
      } catch (e) {
        errors.push(e);
      }
    }
    expect(errors).toHaveLength(3);
    const secrets = [toHex(ALICE_SK).slice(0, 16), toHex(fallback.secretKey).slice(0, 16), toHex(CONTENT_KEY).slice(0, 16), '77'.repeat(8), '119,119,119'];
    for (const e of errors) {
      const text = [String(e), (e as Error).message, inspect(e, { showHidden: true, depth: 10 }), JSON.stringify(e)].join('\n');
      for (const s of secrets) expect(text).not.toContain(s);
    }
  });
});

const P = (1n << 255n) - 19n;
const uBytes = (u: bigint): Uint8Array => Uint8Array.from(Buffer.from(u.toString(16).padStart(64, '0'), 'hex').reverse());
const envelopeWith = (ephemeralPublicKey: Uint8Array, box: Uint8Array): string =>
  Buffer.from([...ephemeralPublicKey, ...NACL_NONCE, ...box]).toString('base64url');

describe('unwrap refuses low-order and non-reduced ephemeral keys', () => {
  it.each([
    ['0', 0n],
    ['1', 1n],
    ['p - 1', P - 1n],
  ])('ephemeral u = %s: a box anyone can open is refused as malformed_envelope', (_label, u) => {
    const lowOrder = uBytes(u);
    const box = nacl.box(CONTENT_KEY, NACL_NONCE, lowOrder, ALICE_SK);
    expect(nacl.box.open(box, NACL_NONCE, lowOrder, BOB_SK)).not.toBeNull();
    expect(codeOf(() => unwrapKey({ scheme: 'x25519-xsalsa20poly1305', ciphertext: envelopeWith(lowOrder, box) }, BOB_SK))).toBe('malformed_envelope');
  });

  it('refuses a non-reduced ephemeral key (u >= p)', () => {
    const box = nacl.box(CONTENT_KEY, NACL_NONCE, BOB_PK, ALICE_SK);
    for (const u of [P, P + 9n, (1n << 255n) - 1n]) {
      expect(codeOf(() => unwrapKey({ scheme: 'x25519-xsalsa20poly1305', ciphertext: envelopeWith(uBytes(u), box) }, BOB_SK))).toBe('malformed_envelope');
    }
  });

  it('refuses a non-reduced recipient public key when wrapping', () => {
    const key = ContentKey.fromBytes(CONTENT_KEY);
    expect(codeOf(() => wrapKey(key, uBytes(P + 9n), { random: counter(1) }))).toBe('invalid_public_key');
    expect(codeOf(() => decodePublicKey(uBytes(P)))).toBe('invalid_public_key');
  });

  it('accepts a reduced, full-order key such as the base point u = 9', () => {
    const key = ContentKey.fromBytes(CONTENT_KEY);
    expect(wrapKey(key, uBytes(9n), { random: counter(1) }).scheme).toBe('x25519-xsalsa20poly1305');
  });
});

describe('no logging in envelopes', () => {
  afterEach(() => vi.restoreAllMocks());

  it('wrap and unwrap, including failure paths, never write to the console', () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug', 'trace'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const sealed = wrapKey(ContentKey.fromBytes(CONTENT_KEY), BOB_PK, { random: counter(3) });
    unwrapKey(sealed, BOB_SK);
    codeOf(() => unwrapKey(sealed, ALICE_SK));
    codeOf(() => unwrapKey({ scheme: 'x25519-xsalsa20poly1305', ciphertext: 'AAAA' }, BOB_SK));
    codeOf(() => wrapKey(ContentKey.fromBytes(CONTENT_KEY), new Uint8Array(32), { random: counter(3) }));
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});

describe('the key sealed to the buyer is a function of the deal and the content key (ADR-0046)', () => {
  const key = () => ContentKey.fromBytes(CONTENT_KEY);
  const deal = { id: `0x${'5a'.repeat(32)}` as const, buyer: '0x04D6c65223896Ba94e731bc9eB765C19Bd289b0d' as Address, buyerEncryptionPublicKey: encodePublicKey(BOB_PK), settlement: { release: 'on_decision_and_key' as const } };
  const adjudicators = [{ recipient: '0x5d10FecaB9242E66cb134b77309a3566eD75e3dd' as Address, publicKey: ALICE_PK }];

  it('anyone who holds the content key gets the same sealed key, and the buyer opens it', () => {
    const a = sealForBuyer(key(), deal);
    expect(sealForBuyer(ContentKey.fromBytes(CONTENT_KEY), { ...deal, buyer: deal.buyer.toLowerCase() as Address })).toEqual(a);
    expect(a.ciphertext).toHaveLength(139);
    expect(toHex(unwrapKey(a, BOB_SK).exportBytes())).toBe(toHex(CONTENT_KEY));
  });

  it('matches the published vectors, which a second implementation in Python made', () => {
    const { vectors } = JSON.parse(readFileSync(new URL('../../../../spec/test-vectors/derived-seal/vectors.json', import.meta.url), 'utf8')) as { vectors: Array<Record<'content' | 'commitment' | 'buyer' | 'sealedHash', `0x${string}`> & Record<'buyerX25519' | 'sealed', string>> };
    expect(vectors).toHaveLength(2);
    for (const v of vectors) {
      const sealed = sealForBuyer(ContentKey.fromBytes(hex(v.content.slice(2))), { id: v.commitment, buyer: v.buyer, buyerEncryptionPublicKey: v.buyerX25519 });
      expect(sealed).toEqual({ scheme: ENVELOPE_SCHEME, ciphertext: v.sealed });
      expect(sealedKeyHash(v.buyer, sealed)).toBe(v.sealedHash);
    }
  });

  it('another content key, deal, buyer address or buyer key gives another sealed key', () => {
    const base = sealForBuyer(key(), deal).ciphertext;
    const others = [
      sealForBuyer(ContentKey.fromBytes(new Uint8Array(32).fill(7)), deal),
      sealForBuyer(key(), { ...deal, id: `0x${'5b'.repeat(32)}` }),
      sealForBuyer(key(), { ...deal, buyer: adjudicators[0]!.recipient }),
      sealForBuyer(key(), { ...deal, buyerEncryptionPublicKey: ALICE_PK }),
    ].map((k) => k.ciphertext);
    expect(new Set([base, ...others]).size).toBe(5);
  });

  it('refuses a buyer key on a low-order point, which would give the content key away', () => {
    expect(codeOf(() => sealForBuyer(key(), { ...deal, buyerEncryptionPublicKey: new Uint8Array(32) }))).toBe('invalid_public_key');
    expect(codeOf(() => sealForBuyer(key(), { ...deal, id: '0x5a' }))).toBe('invalid_key');
  });

  it('a delivery made for the deal commits the key it lists, and passes the check', () => {
    const d = keysForDelivery(key(), deal, adjudicators);
    expect(d.encryptedKeys.map((k) => k.recipient)).toEqual([adjudicators[0]!.recipient, deal.buyer]);
    expect(committedKeyOf(d, deal.buyer)).toMatchObject(sealForBuyer(key(), deal));
    expect([d.proofs, buyerKeyProblem(key(), deal, d)]).toEqual([[], undefined]);
  });

  it('names what is wrong with the key', () => {
    const d = keysForDelivery(key(), deal, adjudicators);
    const other = wrapKey(ContentKey.fromBytes(new Uint8Array(32).fill(7)), BOB_PK);
    const fresh = wrapKey(key(), BOB_PK);
    const mine = d.encryptedKeys.at(-1)!;
    expect(buyerKeyProblem(key(), deal, { ...d, buyerSealedKeyHash: NO_SEALED_KEY })).toMatch(/commits no key/);
    const standing = { ...deal, settlement: { release: 'on_decision' as const } };
    expect(buyerKeyProblem(key(), standing, { ...d, buyerSealedKeyHash: NO_SEALED_KEY })).toBeUndefined();
    expect(buyerKeyProblem(key(), standing, { ...d, buyerSealedKeyHash: sealedKeyHash(deal.buyer, other) })).toMatch(/is not the work's content key/);
    for (const k of [other, fresh]) expect(buyerKeyProblem(key(), deal, { encryptedKeys: [{ recipient: deal.buyer, ...k }], buyerSealedKeyHash: sealedKeyHash(deal.buyer, k) })).toMatch(/is not the work's content key/);
    expect(buyerKeyProblem(key(), deal, { ...d, encryptedKeys: [...d.encryptedKeys, mine] })).toMatch(/more than one key/);
    expect(buyerKeyProblem(key(), deal, { ...d, encryptedKeys: [{ ...mine, ...other }] })).toMatch(/not the one it commits/);
    expect(buyerKeyProblem(key(), deal, { ...d, encryptedKeys: [] })).toBeUndefined();
  });
});
