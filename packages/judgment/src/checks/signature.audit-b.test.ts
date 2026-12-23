import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { sha256 } from '../_helpers.js';
import type { JudgmentCheck } from '../terms.js';
import { UntrustedData } from '../untrusted.js';
import { runChecks, type CheckOutcome } from './index.js';
import { pemPublicKey, strictBase64 } from './signature.js';

type Alg = 'ed25519' | 'ecdsa-p256-sha256';
interface Signer {
  alg: Alg;
  spki: Buffer;
  format: 'raw' | 'der';
  sign(message: Buffer): string;
}
const signer = (alg: Alg, format: 'raw' | 'der' = alg === 'ed25519' ? 'raw' : 'der'): Signer => {
  const pair = alg === 'ed25519' ? generateKeyPairSync('ed25519') : generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const key: KeyObject = pair.privateKey;
  return {
    alg,
    format,
    spki: pair.publicKey.export({ type: 'spki', format: 'der' }),
    sign: (message) => (alg === 'ed25519' ? sign(null, message, key) : sign('sha256', message, { key, dsaEncoding: format === 'der' ? 'der' : 'ieee-p1363' })).toString('base64'),
  };
};
const check = (s: Signer, over: { alg?: string; pinned?: Buffer; jsonEquals?: string; encoding?: 'utf8' | 'base64' } = {}) => ({
  id: 'sig',
  required: true,
  type: 'signature_valid',
  alg: over.alg ?? s.alg,
  publicKey: { pointer: '/key', format: 'spki-base64', spkiSha256: sha256(new Uint8Array(over.pinned ?? s.spki)) },
  message: { pointer: '/text', encoding: over.encoding ?? 'utf8', ...(over.jsonEquals ? { jsonEquals: over.jsonEquals } : {}) },
  signature: { pointer: '/sig', encoding: 'base64', format: s.format },
});
const judge = (c: Record<string, unknown>, doc: unknown): CheckOutcome => runChecks([c as unknown as JudgmentCheck], { data: UntrustedData.wrap(JSON.stringify(doc)), mime: 'application/json' }).outcomes[0]!;

describe('audit-b signature_valid: what a pass binds', () => {
  const SIGNERS = [signer('ed25519'), signer('ecdsa-p256-sha256', 'der'), signer('ecdsa-p256-sha256', 'raw')];
  const OTHERS = [signer('ed25519'), signer('ecdsa-p256-sha256', 'der'), signer('ecdsa-p256-sha256', 'raw')];

  it('holds: a pass needs the pinned key, the delivered text and a signature by that key over exactly that text (property)', () => {
    const text = fc.string({ unit: fc.constantFrom('a', 'b', ' ', '{', '}', '"', ':', '1', '.', '0', 'é', '\u{1F600}', '\n', '\u0000'), maxLength: 40 });
    fc.assert(
      fc.property(fc.nat(SIGNERS.length - 1), text, text, (i, signed, delivered) => {
        const s = SIGNERS[i]!;
        const other = OTHERS[i]!;
        const sig = s.sign(Buffer.from(signed, 'utf8'));
        const key = s.spki.toString('base64');
        expect(judge(check(s), { key, text: signed, sig })).toEqual({ checkId: 'sig', required: true, passed: true });
        if (delivered !== signed) expect(judge(check(s), { key, text: delivered, sig }).passed).toBe(false);
        expect(judge(check(s), { key, text: signed, sig: other.sign(Buffer.from(signed, 'utf8')) }).passed).toBe(false);
        expect(judge(check(s), { key: other.spki.toString('base64'), text: signed, sig: other.sign(Buffer.from(signed, 'utf8')) })).toMatchObject({ passed: false, detail: 'publicKey: fingerprint differs from the terms' });
        expect(judge(check(s, { pinned: other.spki }), { key, text: signed, sig }).passed).toBe(false);
        expect(judge(check(s, { alg: s.alg === 'ed25519' ? 'ecdsa-p256-sha256' : 'ed25519' }), { key, text: signed, sig }).passed).toBe(false);
        expect(judge(check(s, { encoding: 'base64' }), { key, text: Buffer.from(signed, 'utf8').toString('base64'), sig }).passed).toBe(true);
      }),
      { seed: 6, numRuns: 60 },
    );
  }, 120_000);

  it('holds: with jsonEquals a pass also needs the named value to equal the signed JSON, key order aside (property)', () => {
    const s = SIGNERS[0]!;
    const scalar = fc.constantFrom<unknown>(null, true, 0, 1, -1.5, 'x', '');
    const value = fc.letrec<{ v: unknown }>((tie) => ({ v: fc.oneof({ depthSize: 'small' }, scalar, fc.array(tie('v'), { maxLength: 3 }), fc.uniqueArray(fc.tuple(fc.constantFrom('a', 'b', 'c'), tie('v')), { maxLength: 3, selector: ([k]) => k }).map((e) => Object.fromEntries(e))) })).v;
    fc.assert(
      fc.property(value, value, (signedValue, named) => {
        const text = JSON.stringify(signedValue);
        const sig = s.sign(Buffer.from(text, 'utf8'));
        const same = JSON.stringify(sortKeys(signedValue)) === JSON.stringify(sortKeys(named));
        const out = judge(check(s, { jsonEquals: '/value' }), { key: s.spki.toString('base64'), text, sig, value: named });
        expect(out.passed, `${text} against ${JSON.stringify(named)}`).toBe(same);
      }),
      { seed: 7, numRuns: 150 },
    );
  }, 120_000);
});

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sortKeys(x)]));
  return Object.is(v, -0) ? 0 : v;
}

describe('audit-b signature_valid: one spelling per value', () => {
  it('holds: base64 text is accepted only in the one canonical spelling of its bytes (property)', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 48 }), (bytes) => {
        const text = Buffer.from(bytes).toString('base64');
        expect(Buffer.from(strictBase64(text)!).equals(Buffer.from(bytes))).toBe(true);
      }),
      { seed: 1, numRuns: 2000 },
    );
    fc.assert(
      fc.property(fc.string({ unit: fc.constantFrom('A', 'B', 'Q', 'R', 'z', '0', '9', '+', '/', '=', '-', '_', ' ', '\n'), maxLength: 12 }), (text) => {
        const decoded = strictBase64(text);
        if (decoded) expect(Buffer.from(decoded).toString('base64')).toBe(text);
      }),
      { seed: 2, numRuns: 20_000 },
    );
  });

  it('holds: the lines of a PEM block do not change the key it carries, and text around the block is refused', () => {
    const der = signer('ed25519').spki;
    const b64 = der.toString('base64');
    const pem = (body: string, eol = '\n') => `-----BEGIN PUBLIC KEY-----${eol}${body}${eol}-----END PUBLIC KEY-----${eol}`;
    for (const text of [pem(b64), pem(b64, '\r\n'), pem(`${b64.slice(0, 20)}\n${b64.slice(20)}`), pem(b64).trimEnd()]) expect(Buffer.from(pemPublicKey(text)!).equals(der)).toBe(true);
    for (const text of [` ${pem(b64)}`, `${pem(b64)}x`, `${pem(b64)}${pem(b64)}`, pem(b64).replace('PUBLIC', 'PRIVATE'), pem(`${b64} `), pem(''), b64]) expect(pemPublicKey(text)).toBeUndefined();
    expect(pemPublicKey(`-----BEGIN PUBLIC KEY-----\n${'A'.repeat(200_000)}`)).toBeUndefined();
  });
});
